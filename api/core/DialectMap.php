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
const DIALECT_MAP_LABEL_CLASSES = ['major', 'county', 'town', 'note'];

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
    if (!is_dir($dir) && !@mkdir($dir, 0775, true)) {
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

function dialectMapPutBlob($bytes) {
    $hash = sha1($bytes);
    $path = dialectMapBlobPath($hash);
    if (is_file($path)) {
        return $hash;
    }
    $dir = dirname($path);
    if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
        throw new RuntimeException('Cannot create blob directory');
    }
    $tmp = $path . '.' . bin2hex(random_bytes(6)) . '.tmp';
    if (file_put_contents($tmp, $bytes) !== strlen($bytes) || !rename($tmp, $path)) {
        @unlink($tmp);
        throw new RuntimeException('Cannot write blob');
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

function dialectMapNextSeq(PDO $dbh) {
    $dbh->exec('INSERT INTO `dialect_map_seq` () VALUES ()');
    return (int)$dbh->lastInsertId();
}

function dialectMapCurrentSeq(PDO $dbh) {
    return (int)$dbh->query('SELECT COALESCE(MAX(`id`), 0) FROM `dialect_map_seq`')->fetchColumn();
}

/** Latest sequence that changed anything drawn in the composite. */
function dialectMapContentSeq(PDO $dbh) {
    return (int)$dbh->query(
        'SELECT GREATEST(
            (SELECT COALESCE(MAX(`changed_seq`), 0) FROM `dialect_map_layers`),
            (SELECT COALESCE(MAX(`changed_seq`), 0) FROM `dialect_map_tiles`))'
    )->fetchColumn();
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
        'parent_id' => $row['parent_id'] === null ? null : (int)$row['parent_id'],
        'position' => (int)$row['position'],
    ];
}

/** Validate and sanitise a labels payload. Coordinates are z0 canvas pixels. */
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
        $x = $label['x'] ?? null;
        $y = $label['y'] ?? null;
        if ($text === '' || mb_strlen($text) > 500 || !in_array($class, DIALECT_MAP_LABEL_CLASSES, true)
            || !is_numeric($x) || !is_numeric($y)) {
            outputJson(['error' => 'Invalid label fields'], 400);
        }
        $item = [
            'id' => preg_match('/^[A-Za-z0-9_-]{1,40}$/', (string)($label['id'] ?? '')) ? (string)$label['id'] : bin2hex(random_bytes(6)),
            'text' => $text,
            'class' => $class,
            'x' => max(-2000, min(DIALECT_MAP_CANVAS_W + 2000, round((float)$x, 1))),
            'y' => max(-2000, min(DIALECT_MAP_CANVAS_H + 2000, round((float)$y, 1))),
        ];
        if (isset($label['group']) && is_string($label['group']) && $label['group'] !== '') {
            $item['group'] = mb_substr($label['group'], 0, 80);
        }
        if (isset($label['vertical'])) {
            $item['vertical'] = (bool)$label['vertical'];
        }
        if (isset($label['color']) && is_string($label['color']) && preg_match('/^#[0-9a-fA-F]{6}$/', $label['color'])) {
            $item['color'] = strtolower($label['color']);
        }
        $out[] = $item;
    }
    return $out;
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

function dialectMapLockIsLive(array $lock) {
    $now = time();
    return $now - strtotime($lock['heartbeat_at']) <= DIALECT_MAP_LOCK_HEARTBEAT_TTL
        && $now - strtotime($lock['activity_at']) <= DIALECT_MAP_LOCK_IDLE_TTL;
}

function dialectMapLiveLocks(PDO $dbh) {
    $rows = $dbh->query(
        'SELECT l.*, u.`nickname`, u.`email` FROM `dialect_map_locks` AS l
         LEFT JOIN `users` AS u ON u.`id` = l.`user_id`'
    )->fetchAll(PDO::FETCH_ASSOC);
    $out = [];
    foreach ($rows as $row) {
        if (!dialectMapLockIsLive($row)) {
            continue;
        }
        $out[] = [
            'layer_id' => (int)$row['layer_id'],
            'user_id' => (int)$row['user_id'],
            'user_name' => dialectMapDisplayName($row),
            'session_key_hint' => substr($row['session_key'], 0, 6),
            'acquired_at' => $row['acquired_at'],
            'heartbeat_at' => $row['heartbeat_at'],
            'activity_at' => $row['activity_at'],
        ];
    }
    return $out;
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
    $stmt = $dbh->prepare('SELECT * FROM `dialect_map_locks` WHERE `layer_id` = ? FOR UPDATE');
    $stmt->execute([(int)$layerId]);
    $lock = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$lock || (int)$lock['user_id'] !== (int)$userId || !hash_equals($lock['session_key'], $sessionKey)
        || !dialectMapLockIsLive($lock)) {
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
function dialectMapMetaRevision(PDO $dbh, $layerId, $userId, $sessionKey, $kind, $before, $after, $message = null) {
    if ($message === null || $message === '') {
        $stmt = $dbh->prepare(
            'SELECT `id` FROM `dialect_map_revisions`
             WHERE `layer_id` = ? AND `session_key` = ? AND `kind` = ? AND `open` = 1
               AND `created_at` >= NOW() - INTERVAL ' . DIALECT_MAP_REVISION_MERGE_WINDOW . ' SECOND
             ORDER BY `id` DESC LIMIT 1'
        );
        $stmt->execute([(int)$layerId, $sessionKey, $kind]);
        $id = $stmt->fetchColumn();
        if ($id !== false) {
            $dbh->prepare('UPDATE `dialect_map_revisions` SET `meta_after` = ?, `updated_at` = NOW() WHERE `id` = ?')
                ->execute([json_encode($after, JSON_UNESCAPED_UNICODE), (int)$id]);
            return (int)$id;
        }
    }
    return dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, $kind, $message, $before, $after);
}

/** Reuse the tab's recent open paint revision so that autosaves merge. */
function dialectMapPaintRevision(PDO $dbh, $layerId, $userId, $sessionKey) {
    $stmt = $dbh->prepare(
        'SELECT `id` FROM `dialect_map_revisions`
         WHERE `layer_id` = ? AND `session_key` = ? AND `kind` = \'paint\' AND `open` = 1
           AND `created_at` >= NOW() - INTERVAL ' . DIALECT_MAP_REVISION_MERGE_WINDOW . ' SECOND
         ORDER BY `id` DESC LIMIT 1'
    );
    $stmt->execute([(int)$layerId, $sessionKey]);
    $id = $stmt->fetchColumn();
    if ($id !== false) {
        $dbh->prepare('UPDATE `dialect_map_revisions` SET `updated_at` = NOW() WHERE `id` = ?')->execute([(int)$id]);
        return (int)$id;
    }
    dialectMapCloseOpenRevisions($dbh, $layerId, $sessionKey);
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
function dialectMapApplyTiles(PDO $dbh, array $layer, $plane, array $changes, $revisionId, $seq) {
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
        dialectMapRebuildPyramid($dbh, $layer, $plane, $touched, $seq);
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
    if (!function_exists('imagecreatetruecolor')) {
        throw new RuntimeException('GD is required for the dialect map');
    }
    $layerId = (int)$layer['id'];
    $fillDefault = (int)$plane === 1 && (int)$layer['mask_default'] === 1;
    $level = [];
    foreach ($touched as [$x, $y]) {
        $level["{$x},{$y}"] = [$x, $y];
    }
    for ($z = 1; $z <= DIALECT_MAP_MAX_Z; $z++) {
        $parents = [];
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
                    $hash = dialectMapCurrentTileHash($dbh, $layerId, $plane, $z - 1, $px * 2 + $i, $py * 2 + $j);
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
                dialectMapWriteTile($dbh, $layerId, $plane, $z, $px, $py, null, $seq);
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
            dialectMapWriteTile($dbh, $layerId, $plane, $z, $px, $py, $hash, $seq);
        }
        $level = $parents;
    }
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

/** Require login + admin/owner, then release the session lock for concurrency. */
function dialectMapRequireEditor() {
    global $dbh, $currentUserId, $currentUserRole;
    require_once __DIR__ . '/../middleware/auth.php';
    require_once __DIR__ . '/../middleware/role.php';
    requireRole('admin');
    return [(int)$currentUserId, (string)$currentUserRole];
}
