<?php
/**
 * Collaborative dialect map: storage, change sequence, layer locks, tiles,
 * pyramid generation and revisions. Endpoints live in api/v1.0/dialect-map/.
 *
 * Canvas: Lambert conformal conic (lat_1=25, lat_2=47, lon_0=105, WGS84)
 * followed by an affine transform fitted to the 2024 XCF map, at 4x its size.
 * Tiles are 512 px; z = 0 is full resolution, z = 1..MAX_Z halve each step.
 */

if (is_file(__DIR__ . '/../config/common.php')) {
    require_once __DIR__ . '/../config/common.php';
}

const DIALECT_MAP_CANVAS_W = 22108;
const DIALECT_MAP_CANVAS_H = 14640;
const DIALECT_MAP_TILE = 512;
const DIALECT_MAP_MAX_Z = 5;
const DIALECT_MAP_LOCK_HEARTBEAT_TTL = 60;   // seconds without heartbeat
const DIALECT_MAP_LOCK_IDLE_TTL = 900;       // seconds without edits
const DIALECT_MAP_REVISION_MERGE_WINDOW = 300;
const DIALECT_MAP_COMPOSITE_W = 5527;
const DIALECT_MAP_COMPOSITE_H = 3660;
const DIALECT_MAP_BLEND_MODES = [
    'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
    'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity',
    'pass-through',
];
const DIALECT_MAP_NOTE_KINDS = ['reference', 'todo', 'dispute', 'note'];
const DIALECT_MAP_NOTE_STATUSES = ['open', 'verified', 'resolved'];

function dialectMapTilesX($z = 0) {
    return (int)ceil(ceil(DIALECT_MAP_CANVAS_W / DIALECT_MAP_TILE) / (1 << $z));
}

function dialectMapTilesY($z = 0) {
    return (int)ceil(ceil(DIALECT_MAP_CANVAS_H / DIALECT_MAP_TILE) / (1 << $z));
}

function dialectMapStorageDir() {
    if (!defined('DIALECT_MAP_STORAGE_DIR') || DIALECT_MAP_STORAGE_DIR === '') {
        outputJson(['error' => 'Dialect map storage is not configured (DIALECT_MAP_STORAGE_DIR)'], 503);
    }
    $dir = rtrim(DIALECT_MAP_STORAGE_DIR, '/\\');
    if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
        outputJson(['error' => 'Dialect map storage is unavailable'], 503);
    }
    return $dir;
}

function dialectMapIsHash($hash) {
    return is_string($hash) && preg_match('/^[0-9a-f]{40}$/', $hash) === 1;
}

function dialectMapBlobPath($hash) {
    return dialectMapStorageDir() . '/blobs/' . substr($hash, 0, 2) . '/' . $hash . '.png';
}

/** Acquire before the change clock if work on blobs starts outside a change transaction. */
function dialectMapBlobLock($mode) {
    $path = dialectMapStorageDir() . '/.blob-lock';
    $handle = @fopen($path, 'c+b') ?: fopen($path, 'rb');
    if (!$handle || !flock($handle, $mode)) {
        if ($handle) fclose($handle);
        throw new RuntimeException('Cannot lock dialect map blob storage');
    }
    return $handle;
}

function dialectMapPutBlob($bytes, $staged = false) {
    $hash = sha1($bytes);
    $path = dialectMapBlobPath($hash);
    if (is_file($path)) {
        if ($staged && !touch($path)) {
            throw new RuntimeException('Cannot renew staged blob');
        }
        return $hash;
    }
    $dir = dirname($path);
    if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
        throw new RuntimeException('Cannot create blob directory');
    }
    $tmp = $path . '.' . bin2hex(random_bytes(6)) . '.tmp';
    if (file_put_contents($tmp, $bytes) !== strlen($bytes)) {
        @unlink($tmp);
        throw new RuntimeException('Cannot write blob');
    }
    if (!@rename($tmp, $path)) {
        @unlink($tmp);
        clearstatcache(true, $path);
        if (!is_file($path)) throw new RuntimeException('Cannot publish blob');
    }
    return $hash;
}

function dialectMapReadBlob($hash) {
    $path = dialectMapBlobPath($hash);
    $bytes = is_file($path) ? file_get_contents($path) : false;
    if ($bytes === false) {
        throw new RuntimeException("Missing blob {$hash}");
    }
    return $bytes;
}

/** Accept only 512x512 PNG files. */
function dialectMapValidTilePng($bytes) {
    if (!is_string($bytes) || strlen($bytes) < 60 || strlen($bytes) > 3 * 1024 * 1024) {
        return false;
    }
    if (substr($bytes, 0, 8) !== "\x89PNG\r\n\x1a\n") {
        return false;
    }
    $info = @getimagesizefromstring($bytes);
    return $info && $info[0] === DIALECT_MAP_TILE && $info[1] === DIALECT_MAP_TILE && $info[2] === IMAGETYPE_PNG;
}

/** Each writer holds the same row until commit, so poll cursors cannot cross pending writes. */
function dialectMapClock(PDO $dbh, $name, $forUpdate = false) {
    $stmt = $dbh->prepare('SELECT `seq` FROM `dialect_map_clock` WHERE `name` = ?' . ($forUpdate ? ' FOR UPDATE' : ''));
    $stmt->execute([$name]);
    $seq = $stmt->fetchColumn();
    if ($seq === false) {
        throw new RuntimeException("Dialect map clock is not initialized: {$name}");
    }
    return (int)$seq;
}

function dialectMapNextSeq(PDO $dbh, $name = 'changes') {
    if (!$dbh->inTransaction()) {
        throw new LogicException('Dialect map changes require a transaction');
    }
    $dbh->prepare('UPDATE `dialect_map_clock` SET `seq` = `seq` + 1 WHERE `name` = ?')->execute([$name]);
    return dialectMapClock($dbh, $name, true);
}

function dialectMapBeginChange(PDO $dbh) {
    $dbh->beginTransaction();
    return dialectMapNextSeq($dbh);
}

function dialectMapBeginSnapshot(PDO $dbh) {
    $dbh->exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    $dbh->beginTransaction();
}

/** Latest sequence that changed anything drawn in the composite. */
function dialectMapContentSeq(PDO $dbh) {
    $styles = dialectMapGetMeta($dbh, 'label_styles');
    return max((int)($styles['seq'] ?? 0), (int)$dbh->query(
        'SELECT GREATEST(
            (SELECT COALESCE(MAX(`changed_seq`), 0) FROM `dialect_map_layers`),
            (SELECT COALESCE(MAX(`changed_seq`), 0) FROM `dialect_map_tiles`))'
    )->fetchColumn());
}

function dialectMapGetMeta(PDO $dbh, $key, $default = null) {
    $stmt = $dbh->prepare('SELECT `v` FROM `dialect_map_meta` WHERE `k` = ?');
    $stmt->execute([$key]);
    $value = $stmt->fetchColumn();
    return $value === false ? $default : json_decode($value, true);
}

function dialectMapSetMeta(PDO $dbh, $key, $value) {
    $stmt = $dbh->prepare(
        'INSERT INTO `dialect_map_meta` (`k`, `v`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `v` = VALUES(`v`)'
    );
    $stmt->execute([$key, json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
}

function dialectMapJsonBody() {
    $raw = file_get_contents('php://input');
    $data = json_decode($raw ?: '[]', true);
    if (!is_array($data)) {
        outputJson(['error' => 'Invalid JSON body'], 400);
    }
    return $data;
}

function dialectMapSessionKey($value) {
    if (!is_string($value) || preg_match('/^[0-9a-f]{32}$/', $value) !== 1) {
        outputJson(['error' => 'Missing or invalid session_key'], 400);
    }
    return $value;
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

function dialectMapLayerRow(PDO $dbh, $layerId, $forUpdate = false) {
    $stmt = $dbh->prepare(
        'SELECT * FROM `dialect_map_layers` WHERE `id` = ? AND `deleted_at` IS NULL' . ($forUpdate ? ' FOR UPDATE' : '')
    );
    $stmt->execute([(int)$layerId]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        outputJson(['error' => 'Layer not found'], 404);
    }
    return $row;
}

function dialectMapLayerOut(array $row) {
    return [
        'id' => (int)$row['id'],
        'parent_id' => $row['parent_id'] === null ? null : (int)$row['parent_id'],
        'position' => (int)$row['position'],
        'kind' => $row['kind'],
        'name' => $row['name'],
        'visible' => (bool)$row['visible'],
        'opacity' => (int)$row['opacity'] / 1000,
        'blend_mode' => $row['blend_mode'],
        'has_mask' => (bool)$row['has_mask'],
        'mask_default' => (int)$row['mask_default'],
        'content' => $row['kind'] === 'labels' ? (json_decode($row['content_json'] ?: '[]', true) ?: []) : null,
        'style' => isset($row['style_json']) && $row['style_json'] !== null ? (json_decode($row['style_json'], true) ?: null) : null,
        'note' => $row['note'],
        'changed_seq' => (int)$row['changed_seq'],
        'deleted' => $row['deleted_at'] !== null,
    ];
}

/** Props that a "meta" revision snapshots (and can restore). */
function dialectMapLayerProps(array $row) {
    return [
        'name' => $row['name'],
        'visible' => (int)$row['visible'],
        'opacity' => (int)$row['opacity'],
        'blend_mode' => $row['blend_mode'],
        'has_mask' => (int)$row['has_mask'],
        'mask_default' => (int)$row['mask_default'],
        'note' => $row['note'],
        'style' => $row['style_json'] ?? null,
        'parent_id' => $row['parent_id'] === null ? null : (int)$row['parent_id'],
        'position' => (int)$row['position'],
    ];
}

/** Layer checkpoint used by creation and historical changes. */
function dialectMapLayerCheckpoint(array $layer) {
    $data = ['props' => dialectMapLayerProps($layer)];
    if ($layer['kind'] === 'labels') {
        $data['labels'] = json_decode($layer['content_json'] ?: '[]', true) ?: [];
    }
    return $data;
}

function dialectMapLayersSiblings(PDO $dbh, $parentId, $excludeId = 0) {
    $stmt = $dbh->prepare(
        'SELECT `id` FROM `dialect_map_layers`
         WHERE `deleted_at` IS NULL AND `id` <> ? AND ' . ($parentId === null ? '`parent_id` IS NULL' : '`parent_id` = ?') . '
         ORDER BY `position`, `id`'
    );
    $stmt->execute($parentId === null ? [(int)$excludeId] : [(int)$excludeId, (int)$parentId]);
    return array_map('intval', $stmt->fetchAll(PDO::FETCH_COLUMN));
}

/** Insert $layerId at $index among the parent's children and renumber. */
function dialectMapLayersPlace(PDO $dbh, $layerId, $parentId, $index, $seq, $userId, $sessionKey) {
    $ids = dialectMapLayersSiblings($dbh, $parentId, $layerId);
    $index = $index === null ? count($ids) : max(0, min(count($ids), (int)$index));
    array_splice($ids, $index, 0, [(int)$layerId]);
    dialectMapLayersOrder($dbh, $ids, $parentId, $layerId, $seq, $userId, $sessionKey);
}

function dialectMapLayersOrder(PDO $dbh, array $ids, $parentId, $primaryId, $seq, $userId, $sessionKey) {
    $update = $dbh->prepare(
        'UPDATE `dialect_map_layers` SET `parent_id` = ?, `position` = ?, `changed_seq` = ? WHERE `id` = ?'
    );
    foreach ($ids as $i => $id) {
        $before = dialectMapLayerProps(dialectMapLayerRow($dbh, $id));
        $position = ($i + 1) * 10;
        if ($before['parent_id'] === $parentId && $before['position'] === $position) continue;
        $update->execute([$parentId, $position, $seq, $id]);
        if ($id !== $primaryId) {
            $after = array_replace($before, ['position' => $position, 'parent_id' => $parentId]);
            dialectMapCreateRevision($dbh, $id, $userId, $sessionKey, 'meta', '同級圖層順序調整', $before, $after);
        }
    }
}

function dialectMapLayerParent(PDO $dbh, $parentId, $movingId = 0) {
    if ($parentId === null || $parentId === '' || (int)$parentId === 0) {
        return null;
    }
    $parentId = (int)$parentId;
    $seen = [(int)$movingId => true];
    for ($id = $parentId; $id !== null; ) {
        if (isset($seen[$id])) {
            outputJson(['error' => 'Cannot move a group into its own subtree'], 409);
        }
        $seen[$id] = true;
        $parent = dialectMapLayerRow($dbh, $id);
        if ($parent['kind'] !== 'group') {
            outputJson(['error' => 'Parent must be a group'], 409);
        }
        $id = $parent['parent_id'] === null ? null : (int)$parent['parent_id'];
    }
    return $parentId;
}

/** Validate a layer style: {hatch: {angle, spacing, width}} (spacing/width in screen px). */
function dialectMapCleanStyle($style) {
    if ($style === null) {
        return null;
    }
    if (!is_array($style)) {
        outputJson(['error' => 'Invalid style'], 400);
    }
    $out = [];
    if (isset($style['hatch']) && is_array($style['hatch'])) {
        $h = $style['hatch'];
        $out['hatch'] = [
            'angle' => round(fmod((float)($h['angle'] ?? 45) + 360, 180), 1),
            'spacing' => max(2, min(200, round((float)($h['spacing'] ?? 8), 1))),
            'width' => max(0.5, min(100, round((float)($h['width'] ?? 2), 1))),
        ];
    }
    return $out ? json_encode($out) : null;
}

/** Clamp a z0 point; returns [x, y] or null. */
function dialectMapCleanPoint($p, $margin = 2000) {
    if (!is_array($p) || count($p) < 2 || !is_numeric($p[0]) || !is_numeric($p[1])) {
        return null;
    }
    return [
        max(-$margin, min(DIALECT_MAP_CANVAS_W + $margin, round((float)$p[0], 1))),
        max(-$margin, min(DIALECT_MAP_CANVAS_H + $margin, round((float)$p[1], 1))),
    ];
}

/**
 * Validate and sanitise a labels payload. Coordinates are z0 canvas pixels.
 * Optional per-label fields: vertical, color, group, rotation (deg), spacing
 * (extra letter spacing in em), size (multiplier), path (polyline the text
 * follows), anchor (leader line target) and area_id (bound i_area_list row).
 */
function dialectMapCleanLabels($labels) {
    if (!is_array($labels) || count($labels) > 5000) {
        outputJson(['error' => 'Invalid labels'], 400);
    }
    $out = [];
    foreach ($labels as $label) {
        if (!is_array($label)) {
            outputJson(['error' => 'Invalid label'], 400);
        }
        $text = trim((string)($label['text'] ?? ''));
        $class = (string)($label['class'] ?? 'town');
        $point = dialectMapCleanPoint([$label['x'] ?? null, $label['y'] ?? null]);
        if ($text === '' || mb_strlen($text) > 500 || !preg_match('/^[a-z0-9_-]{1,24}$/', $class) || !$point) {
            outputJson(['error' => 'Invalid label fields'], 400);
        }
        $item = [
            'id' => preg_match('/^[A-Za-z0-9_-]{1,40}$/', (string)($label['id'] ?? '')) ? (string)$label['id'] : bin2hex(random_bytes(6)),
            'text' => $text,
            'class' => $class,
            'x' => $point[0],
            'y' => $point[1],
        ];
        if (isset($label['group']) && is_string($label['group']) && $label['group'] !== '') {
            $item['group'] = mb_substr($label['group'], 0, 80);
        }
        if (!empty($label['vertical'])) {
            $item['vertical'] = true;
        }
        if (isset($label['color']) && is_string($label['color']) && preg_match('/^#[0-9a-fA-F]{6}$/', $label['color'])) {
            $item['color'] = strtolower($label['color']);
        }
        if (isset($label['rotation']) && is_numeric($label['rotation']) && (float)$label['rotation'] != 0) {
            $item['rotation'] = round(fmod((float)$label['rotation'], 360), 1);
        }
        if (isset($label['spacing']) && is_numeric($label['spacing']) && (float)$label['spacing'] != 0) {
            $item['spacing'] = max(-0.5, min(10, round((float)$label['spacing'], 2)));
        }
        if (isset($label['size']) && is_numeric($label['size']) && (float)$label['size'] != 1) {
            $item['size'] = max(0.2, min(5, round((float)$label['size'], 2)));
        }
        if (isset($label['path']) && is_array($label['path'])) {
            $path = array_values(array_filter(array_map('dialectMapCleanPoint', array_slice($label['path'], 0, 200))));
            if (count($path) >= 2) {
                $item['path'] = $path;
            }
        }
        if (isset($label['anchor'])) {
            $anchor = dialectMapCleanPoint($label['anchor']);
            if ($anchor) {
                $item['anchor'] = $anchor;
            }
        }
        if (isset($label['area_id']) && is_numeric($label['area_id']) && (int)$label['area_id'] > 0) {
            $item['area_id'] = (int)$label['area_id'];
        }
        $out[] = $item;
    }
    return $out;
}

/**
 * Shared label class styles. Font size on screen follows
 * minPx + (maxPx - minPx) * (1 + tanh((log2(zoom) - center) / width)) / 2.
 */
function dialectMapDefaultLabelStyles() {
    $base = ['center' => -1.9, 'width' => 1.3, 'spread' => false, 'halo' => null, 'minZoom' => -9, 'maxZoom' => 9];
    return [
        'major' => ['name' => '片區大字', 'size' => 300, 'weight' => 900, 'minPx' => 8, 'maxPx' => 150, 'priority' => 40, 'spread' => true] + $base,
        'county' => ['name' => '縣/區/大鎮', 'size' => 120, 'weight' => 700, 'minPx' => 4, 'maxPx' => 60, 'priority' => 30] + $base,
        'town' => ['name' => '鎮/村', 'size' => 60, 'weight' => 700, 'minPx' => 3, 'maxPx' => 30, 'priority' => 20] + $base,
        'note' => ['name' => '來源註', 'size' => 40, 'weight' => 700, 'minPx' => 2, 'maxPx' => 20, 'priority' => 10] + $base,
    ];
}

function dialectMapLabelStyles(PDO $dbh) {
    $meta = dialectMapGetMeta($dbh, 'label_styles');
    return [
        'seq' => (int)($meta['seq'] ?? 0),
        'classes' => is_array($meta['classes'] ?? null) && $meta['classes'] ? $meta['classes'] : dialectMapDefaultLabelStyles(),
    ];
}

function dialectMapCleanLabelStyles($classes) {
    if (!is_array($classes) || !$classes || count($classes) > 40) {
        outputJson(['error' => 'Invalid label styles'], 400);
    }
    $num = function ($v, $min, $max, $def) {
        return is_numeric($v) ? max($min, min($max, round((float)$v, 2))) : $def;
    };
    $out = [];
    foreach ($classes as $id => $c) {
        if (!is_string($id) || !preg_match('/^[a-z0-9_-]{1,24}$/', $id) || !is_array($c)) {
            outputJson(['error' => 'Invalid label class'], 400);
        }
        $name = trim((string)($c['name'] ?? ''));
        if ($name === '' || mb_strlen($name) > 40) {
            outputJson(['error' => 'Invalid label class name'], 400);
        }
        $minPx = $num($c['minPx'] ?? null, 0, 400, 4);
        $halo = null;
        if (isset($c['halo']) && is_array($c['halo']) && preg_match('/^#[0-9a-fA-F]{6}$/', (string)($c['halo']['color'] ?? ''))) {
            $halo = ['color' => strtolower($c['halo']['color']), 'width' => $num($c['halo']['width'] ?? null, 0.5, 20, 2)];
        }
        $out[$id] = [
            'name' => $name,
            'size' => $num($c['size'] ?? null, 4, 4000, 60),
            'weight' => in_array((int)($c['weight'] ?? 700), [300, 400, 500, 700, 900], true) ? (int)$c['weight'] : 700,
            'minPx' => $minPx,
            'maxPx' => max($minPx, $num($c['maxPx'] ?? null, 0, 600, 40)),
            'center' => $num($c['center'] ?? null, -8, 4, -1.9),
            'width' => $num($c['width'] ?? null, 0.1, 10, 1.3),
            'spread' => !empty($c['spread']),
            'halo' => $halo,
            'minZoom' => $num($c['minZoom'] ?? null, -9, 9, -9),
            'maxZoom' => $num($c['maxZoom'] ?? null, -9, 9, 9),
            'priority' => (int)$num($c['priority'] ?? null, 0, 100, 20),
        ];
    }
    return $out;
}

// ---------------------------------------------------------------------------
// Notes (references, to-dos, disputes, remarks)
// ---------------------------------------------------------------------------

/** {points: [[x,y]...], areas: [[[x,y]...]...]} in z0 px. */
function dialectMapCleanGeometry($g) {
    if ($g === null) {
        return ['points' => [], 'areas' => []];
    }
    if (!is_array($g)) {
        outputJson(['error' => 'Invalid geometry'], 400);
    }
    $points = [];
    foreach (array_slice(is_array($g['points'] ?? null) ? $g['points'] : [], 0, 200) as $p) {
        $c = dialectMapCleanPoint($p, 0);
        if ($c) {
            $points[] = $c;
        }
    }
    $areas = [];
    $total = 0;
    foreach (array_slice(is_array($g['areas'] ?? null) ? $g['areas'] : [], 0, 200) as $ring) {
        if (!is_array($ring)) {
            continue;
        }
        $clean = [];
        foreach ($ring as $p) {
            $c = dialectMapCleanPoint($p, 0);
            if ($c) {
                $clean[] = [round($c[0]), round($c[1])];
            }
        }
        if (count($clean) >= 3) {
            $total += count($clean);
            $areas[] = $clean;
        }
    }
    if ($total > 50000) {
        outputJson(['error' => 'Area outlines are too detailed'], 400);
    }
    return ['points' => $points, 'areas' => $areas];
}

function dialectMapNoteOut(array $row) {
    return [
        'id' => (int)$row['id'],
        'kind' => $row['kind'],
        'status' => $row['status'],
        'title' => $row['title'],
        'source' => $row['source'],
        'year' => $row['year'],
        'pages' => $row['pages'],
        'body' => $row['body'],
        'geometry' => json_decode($row['geometry_json'] ?: 'null', true) ?: ['points' => [], 'areas' => []],
        'version' => (int)$row['version'],
        'created_by_name' => isset($row['c_nickname']) || isset($row['c_email']) ? dialectMapDisplayName(['nickname' => $row['c_nickname'] ?? null, 'email' => $row['c_email'] ?? null]) : null,
        'updated_by_name' => isset($row['u_nickname']) || isset($row['u_email']) ? dialectMapDisplayName(['nickname' => $row['u_nickname'] ?? null, 'email' => $row['u_email'] ?? null]) : null,
        'created_at' => $row['created_at'],
        'updated_at' => $row['updated_at'],
        'deleted' => $row['deleted_at'] !== null,
    ];
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

function dialectMapLockLiveSql($now = 'NOW()') {
    $heartbeat = DIALECT_MAP_LOCK_HEARTBEAT_TTL;
    $idle = DIALECT_MAP_LOCK_IDLE_TTL;
    return "`heartbeat_at` >= {$now} - INTERVAL {$heartbeat} SECOND AND `activity_at` >= {$now} - INTERVAL {$idle} SECOND";
}

function dialectMapLayerLock(PDO $dbh, $layerId) {
    $stmt = $dbh->prepare('SELECT *, (' . dialectMapLockLiveSql() . ') AS `live`
        FROM `dialect_map_locks` WHERE `layer_id` = ? FOR UPDATE');
    $stmt->execute([(int)$layerId]);
    return $stmt->fetch(PDO::FETCH_ASSOC);
}

/** Version and visibility are read from one snapshot, including time-based expiry. */
function dialectMapLockSnapshot(PDO $dbh) {
    $ownsTransaction = !$dbh->inTransaction();
    if ($ownsTransaction) {
        dialectMapBeginSnapshot($dbh);
    }
    $clock = $dbh->query("SELECT `seq`, NOW(6) AS `observed`
        FROM `dialect_map_clock` WHERE `name` = 'locks'")->fetch(PDO::FETCH_ASSOC);
    if (!$clock) {
        throw new RuntimeException('Dialect map lock clock is not initialized');
    }
    $observed = $dbh->quote($clock['observed']);
    $rows = $dbh->query(
        'SELECT l.*, u.`nickname`, u.`email` FROM `dialect_map_locks` AS l
         LEFT JOIN `users` AS u ON u.`id` = l.`user_id` WHERE ' . dialectMapLockLiveSql($observed)
    )->fetchAll(PDO::FETCH_ASSOC);
    $locks = [];
    foreach ($rows as $row) {
        $locks[] = [
            'layer_id' => (int)$row['layer_id'],
            'user_id' => (int)$row['user_id'],
            'user_name' => dialectMapDisplayName($row),
            'session_key_hint' => substr($row['session_key'], 0, 6),
            'acquired_at' => $row['acquired_at'],
            'heartbeat_at' => $row['heartbeat_at'],
            'activity_at' => $row['activity_at'],
        ];
    }
    if ($ownsTransaction) {
        $dbh->commit();
    }
    return ['locks' => $locks, 'lock_seq' => (int)$clock['seq'], 'lock_observed' => $clock['observed']];
}

function dialectMapDisplayName($row) {
    $nick = trim((string)($row['nickname'] ?? ''));
    if ($nick !== '') {
        return $nick;
    }
    $email = (string)($row['email'] ?? '');
    return $email !== '' ? explode('@', $email)[0] : '?';
}

/** Ensure the caller's tab holds a live lock on the layer; refreshes activity. */
function dialectMapRequireLock(PDO $dbh, $layerId, $userId, $sessionKey, $touchActivity = true) {
    $lock = dialectMapLayerLock($dbh, $layerId);
    if (!$lock || (int)$lock['user_id'] !== (int)$userId || !hash_equals($lock['session_key'], $sessionKey)
        || !$lock['live']) {
        if ($dbh->inTransaction()) {
            $dbh->rollBack();
        }
        outputJson(['error' => 'You do not hold the edit lock for this layer', 'code' => 'LOCK_REQUIRED'], 409);
    }
    if ($touchActivity) {
        $dbh->prepare('UPDATE `dialect_map_locks` SET `activity_at` = NOW(), `heartbeat_at` = NOW() WHERE `layer_id` = ?')
            ->execute([(int)$layerId]);
    }
}

function dialectMapCloseOpenRevisions(PDO $dbh, $layerId, $sessionKey = null) {
    if ($sessionKey === null) {
        $dbh->prepare('UPDATE `dialect_map_revisions` SET `open` = 0 WHERE `layer_id` = ? AND `open` = 1')
            ->execute([(int)$layerId]);
        return;
    }
    $dbh->prepare('UPDATE `dialect_map_revisions` SET `open` = 0 WHERE `layer_id` = ? AND `session_key` = ? AND `open` = 1')
        ->execute([(int)$layerId, $sessionKey]);
}

// ---------------------------------------------------------------------------
// Revisions
// ---------------------------------------------------------------------------

function dialectMapCreateRevision(PDO $dbh, $layerId, $userId, $sessionKey, $kind, $message = null, $before = null, $after = null) {
    $stmt = $dbh->prepare(
        'INSERT INTO `dialect_map_revisions`
            (`layer_id`, `user_id`, `session_key`, `kind`, `message`, `meta_before`, `meta_after`, `open`, `created_at`, `updated_at`)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())'
    );
    $stmt->execute([
        (int)$layerId, $userId === null ? null : (int)$userId, $sessionKey, $kind,
        $message === null || $message === '' ? null : mb_substr($message, 0, 500),
        $before === null ? null : json_encode($before, JSON_UNESCAPED_UNICODE),
        $after === null ? null : json_encode($after, JSON_UNESCAPED_UNICODE),
        in_array($kind, ['paint', 'meta', 'labels'], true) && ($message === null || $message === '') ? 1 : 0,
    ]);
    return (int)$dbh->lastInsertId();
}

/**
 * Record a props/labels change, merging rapid successive edits (slider drags,
 * label nudges) from the same tab into one revision.
 */
function dialectMapCoalescibleRevision(PDO $dbh, $layerId, $sessionKey, $kind) {
    $stmt = $dbh->prepare(
        'SELECT `id`, `session_key`, `kind`, `open`, `important`,
            `created_at` >= NOW() - INTERVAL ' . DIALECT_MAP_REVISION_MERGE_WINDOW . ' SECOND AS recent
         FROM `dialect_map_revisions` WHERE `layer_id` = ? ORDER BY `id` DESC LIMIT 1'
    );
    $stmt->execute([(int)$layerId]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    return $row && $row['kind'] === $kind && $row['session_key'] === $sessionKey
        && $row['open'] && !$row['important'] && $row['recent'] ? (int)$row['id'] : null;
}

function dialectMapMetaRevision(PDO $dbh, $layerId, $userId, $sessionKey, $kind, $before, $after, $message = null) {
    if (($message === null || $message === '') && ($id = dialectMapCoalescibleRevision($dbh, $layerId, $sessionKey, $kind))) {
        $dbh->prepare('UPDATE `dialect_map_revisions` SET `meta_after` = ?, `updated_at` = NOW() WHERE `id` = ?')
            ->execute([json_encode($after, JSON_UNESCAPED_UNICODE), $id]);
        return $id;
    }
    return dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, $kind, $message, $before, $after);
}

/** Reuse an open paint revision only until another revision becomes a checkpoint. */
function dialectMapPaintRevision(PDO $dbh, $layerId, $userId, $sessionKey) {
    $id = dialectMapCoalescibleRevision($dbh, $layerId, $sessionKey, 'paint');
    if ($id !== null) {
        $dbh->prepare('UPDATE `dialect_map_revisions` SET `updated_at` = NOW() WHERE `id` = ?')->execute([$id]);
        return $id;
    }
    return dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'paint');
}

function dialectMapRefreshRevisionStats(PDO $dbh, $revisionId) {
    $stmt = $dbh->prepare(
        'SELECT COUNT(*) AS n, MIN(`x`) AS x0, MIN(`y`) AS y0, MAX(`x`) AS x1, MAX(`y`) AS y1
         FROM `dialect_map_tile_history` WHERE `revision_id` = ?'
    );
    $stmt->execute([(int)$revisionId]);
    $s = $stmt->fetch(PDO::FETCH_ASSOC);
    $bbox = (int)$s['n'] > 0 ? "{$s['x0']},{$s['y0']},{$s['x1']},{$s['y1']}" : null;
    $dbh->prepare('UPDATE `dialect_map_revisions` SET `tile_count` = ?, `bbox` = ? WHERE `id` = ?')
        ->execute([(int)$s['n'], $bbox, (int)$revisionId]);
}

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

function dialectMapCurrentTileHash(PDO $dbh, $layerId, $plane, $z, $x, $y) {
    $stmt = $dbh->prepare(
        'SELECT `hash` FROM `dialect_map_tiles` WHERE `layer_id` = ? AND `plane` = ? AND `z` = ? AND `x` = ? AND `y` = ?'
    );
    $stmt->execute([(int)$layerId, (int)$plane, (int)$z, (int)$x, (int)$y]);
    $hash = $stmt->fetchColumn();
    return $hash === false || $hash === '' ? null : $hash;
}

/** An empty hash marks a cleared tile, so pollers still see the change. */
function dialectMapWriteTile(PDO $dbh, $layerId, $plane, $z, $x, $y, $hash, $seq) {
    $dbh->prepare(
        'INSERT INTO `dialect_map_tiles` (`layer_id`, `plane`, `z`, `x`, `y`, `hash`, `changed_seq`)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE `hash` = VALUES(`hash`), `changed_seq` = VALUES(`changed_seq`)'
    )->execute([(int)$layerId, (int)$plane, (int)$z, (int)$x, (int)$y, $hash === null ? '' : $hash, (int)$seq]);
}

/**
 * Apply full-resolution tile changes inside an open transaction.
 * $changes: list of [x, y, newHash|null]. Records history and rebuilds pyramids.
 */
function dialectMapApplyTiles(PDO $dbh, array $layer, $plane, array $changes, $revisionId, $seq, ?array $pyramid = null) {
    $layerId = (int)$layer['id'];
    $touched = [];
    foreach ($changes as [$x, $y, $newHash]) {
        $old = dialectMapCurrentTileHash($dbh, $layerId, $plane, 0, $x, $y);
        if ($old === $newHash) {
            continue;
        }
        $stmt = $dbh->prepare(
            'SELECT `old_hash` FROM `dialect_map_tile_history`
             WHERE `revision_id` = ? AND `plane` = ? AND `x` = ? AND `y` = ?'
        );
        $stmt->execute([(int)$revisionId, (int)$plane, (int)$x, (int)$y]);
        $existing = $stmt->fetch(PDO::FETCH_ASSOC);
        if ($existing) {
            if ($existing['old_hash'] === $newHash) {
                // Edit returned the tile to its pre-revision state.
                $dbh->prepare(
                    'DELETE FROM `dialect_map_tile_history` WHERE `revision_id` = ? AND `plane` = ? AND `x` = ? AND `y` = ?'
                )->execute([(int)$revisionId, (int)$plane, (int)$x, (int)$y]);
            } else {
                $dbh->prepare(
                    'UPDATE `dialect_map_tile_history` SET `new_hash` = ?
                     WHERE `revision_id` = ? AND `plane` = ? AND `x` = ? AND `y` = ?'
                )->execute([$newHash, (int)$revisionId, (int)$plane, (int)$x, (int)$y]);
            }
        } else {
            $dbh->prepare(
                'INSERT INTO `dialect_map_tile_history`
                    (`revision_id`, `layer_id`, `plane`, `x`, `y`, `old_hash`, `new_hash`)
                 VALUES (?, ?, ?, ?, ?, ?, ?)'
            )->execute([(int)$revisionId, $layerId, (int)$plane, (int)$x, (int)$y, $old, $newHash]);
        }
        dialectMapWriteTile($dbh, $layerId, $plane, 0, $x, $y, $newHash, $seq);
        $touched[] = [$x, $y];
    }
    if ($touched) {
        if ($pyramid === null) dialectMapRebuildPyramid($dbh, $layer, $plane, $touched, $seq);
        else dialectMapWritePyramid($dbh, $layerId, $plane, $pyramid, $seq);
        dialectMapRefreshRevisionStats($dbh, $revisionId);
    }
    return count($touched);
}

function dialectMapGdFromHash($hash) {
    $img = @imagecreatefromstring(dialectMapReadBlob($hash));
    if (!$img) {
        throw new RuntimeException("Unreadable tile {$hash}");
    }
    return $img;
}

function dialectMapGdEncode($img) {
    imagesavealpha($img, true);
    ob_start();
    imagepng($img, null, 6);
    return ob_get_clean();
}

/**
 * Rebuild parent tiles for the touched z0 tiles. A missing child counts as
 * transparent for pixels and as the layer's mask default for masks.
 */
function dialectMapRebuildPyramid(PDO $dbh, array $layer, $plane, array $touched, $seq) {
    $pyramid = dialectMapPreparePyramid($dbh, $layer, $plane, $touched);
    dialectMapWritePyramid($dbh, (int)$layer['id'], $plane, $pyramid, $seq);
}

function dialectMapPrepareTileChanges(PDO $dbh, array $layer, $plane, array $changes) {
    $touched = array_filter($changes, fn($tile) =>
        dialectMapCurrentTileHash($dbh, (int)$layer['id'], $plane, 0, $tile[0], $tile[1]) !== $tile[2]);
    return dialectMapPreparePyramid($dbh, $layer, $plane, $touched, $changes);
}

/**
 * Prepare parent pointers using the supplied z0 changes overlaid on a database snapshot.
 * A caller preparing outside the change transaction must recheck the layer sequence.
 */
function dialectMapPreparePyramid(PDO $dbh, array $layer, $plane, array $touched, array $changes = []) {
    if (!$touched) return [];
    if (!function_exists('imagecreatetruecolor')) {
        throw new RuntimeException('GD is required for the dialect map');
    }
    $layerId = (int)$layer['id'];
    $fillDefault = (int)$plane === 1 && (int)$layer['mask_default'] === 1;
    $level = [];
    $overrides = [];
    $result = [];
    foreach ($changes as [$x, $y, $hash]) $overrides["{$x},{$y}"] = $hash;
    foreach ($touched as [$x, $y]) {
        $level["{$x},{$y}"] = [$x, $y];
    }
    for ($z = 1; $z <= DIALECT_MAP_MAX_Z; $z++) {
        $parents = [];
        $next = [];
        foreach ($level as [$x, $y]) {
            $parents[($x >> 1) . ',' . ($y >> 1)] = [$x >> 1, $y >> 1];
        }
        foreach ($parents as [$px, $py]) {
            $big = imagecreatetruecolor(DIALECT_MAP_TILE * 2, DIALECT_MAP_TILE * 2);
            imagealphablending($big, false);
            imagesavealpha($big, true);
            $clear = imagecolorallocatealpha($big, 255, 255, 255, 127);
            $solid = imagecolorallocatealpha($big, 255, 255, 255, 0);
            imagefilledrectangle($big, 0, 0, DIALECT_MAP_TILE * 2 - 1, DIALECT_MAP_TILE * 2 - 1, $fillDefault ? $solid : $clear);
            $children = 0;
            for ($j = 0; $j < 2; $j++) {
                for ($i = 0; $i < 2; $i++) {
                    $cx = $px * 2 + $i;
                    $cy = $py * 2 + $j;
                    $key = "{$cx},{$cy}";
                    $hash = array_key_exists($key, $overrides) ? $overrides[$key]
                        : dialectMapCurrentTileHash($dbh, $layerId, $plane, $z - 1, $cx, $cy);
                    if ($hash === null) {
                        continue;
                    }
                    $child = dialectMapGdFromHash($hash);
                    imagecopy($big, $child, $i * DIALECT_MAP_TILE, $j * DIALECT_MAP_TILE, 0, 0, DIALECT_MAP_TILE, DIALECT_MAP_TILE);
                    imagedestroy($child);
                    $children++;
                }
            }
            if ($children === 0) {
                imagedestroy($big);
                $result[] = [$z, $px, $py, null];
                $next["{$px},{$py}"] = null;
                continue;
            }
            $small = imagecreatetruecolor(DIALECT_MAP_TILE, DIALECT_MAP_TILE);
            imagealphablending($small, false);
            imagesavealpha($small, true);
            imagefilledrectangle($small, 0, 0, DIALECT_MAP_TILE - 1, DIALECT_MAP_TILE - 1, imagecolorallocatealpha($small, 0, 0, 0, 127));
            imagecopyresampled($small, $big, 0, 0, 0, 0, DIALECT_MAP_TILE, DIALECT_MAP_TILE, DIALECT_MAP_TILE * 2, DIALECT_MAP_TILE * 2);
            imagedestroy($big);
            $hash = dialectMapPutBlob(dialectMapGdEncode($small));
            imagedestroy($small);
            $result[] = [$z, $px, $py, $hash];
            $next["{$px},{$py}"] = $hash;
        }
        $level = $parents;
        $overrides = $next;
    }
    return $result;
}

function dialectMapWritePyramid(PDO $dbh, $layerId, $plane, array $pyramid, $seq) {
    foreach ($pyramid as [$z, $x, $y, $hash]) dialectMapWriteTile($dbh, $layerId, $plane, $z, $x, $y, $hash, $seq);
}

/** All z0 tile coordinates of a layer plane (used when clearing a mask etc.). */
function dialectMapLayerTiles(PDO $dbh, $layerId, $plane) {
    $stmt = $dbh->prepare(
        "SELECT `x`, `y`, `hash` FROM `dialect_map_tiles` WHERE `layer_id` = ? AND `plane` = ? AND `z` = 0 AND `hash` <> ''"
    );
    $stmt->execute([(int)$layerId, (int)$plane]);
    return $stmt->fetchAll(PDO::FETCH_ASSOC);
}

function dialectMapTouchLayer(PDO $dbh, $layerId, $seq) {
    $dbh->prepare('UPDATE `dialect_map_layers` SET `changed_seq` = ? WHERE `id` = ?')->execute([(int)$seq, (int)$layerId]);
}

function dialectMapDeleteLayer(PDO $dbh, array $layer, $userId, $sessionKey, $seq) {
    $layerId = (int)$layer['id'];
    $before = dialectMapLayerProps($layer);
    $dbh->prepare('UPDATE `dialect_map_layers` SET `deleted_at` = NOW(), `deleted_by` = ?, `changed_seq` = ? WHERE `id` = ?')
        ->execute([$userId, $seq, $layerId]);
    $dbh->prepare('DELETE FROM `dialect_map_locks` WHERE `layer_id` = ?')->execute([$layerId]);
    dialectMapNextSeq($dbh, 'locks');
    dialectMapCloseOpenRevisions($dbh, $layerId);
    dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'delete', null, $before, null);
    $siblings = dialectMapLayersSiblings($dbh, $before['parent_id']);
    dialectMapLayersOrder($dbh, $siblings, $before['parent_id'], $layerId, $seq, $userId, $sessionKey);
}

/** Require login + admin/owner, then release the session lock for concurrency. */
function dialectMapRequireEditor() {
    global $dbh, $currentUserId, $currentUserRole;
    require_once __DIR__ . '/../middleware/auth.php';
    require_once __DIR__ . '/../middleware/role.php';
    requireRole('admin');
    return [(int)$currentUserId, (string)$currentUserRole];
}
