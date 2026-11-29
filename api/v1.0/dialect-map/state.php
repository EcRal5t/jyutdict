<?php
/**
 * GET /api/v1.0/dialect-map/state?since=N
 *
 * Editor bootstrap (since=0) and polling feed: layers, tile pointers,
 * live locks, comments, notes, label styles and composite status changed
 * after sequence N.
 */

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

require_once __DIR__ . '/../../core/db.php';
require_once __DIR__ . '/../../core/helpers.php';
require_once __DIR__ . '/../../core/DialectMap.php';

[$userId] = dialectMapRequireEditor();
session_write_close();

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'GET') {
    outputJson(['error' => 'Method not allowed'], 405);
}

$since = max(0, (int)($_GET['since'] ?? 0));
dialectMapBeginSnapshot($dbh);
$lockSnapshot = dialectMapLockSnapshot($dbh);
$seq = dialectMapClock($dbh, 'changes');
$published = dialectMapGetMeta($dbh, 'composite');
$composite = $published ? [
    'seq' => (int)$published['seq'],
    'updated_at' => $published['updated_at'],
    'by' => $published['by'] ?? null,
] : null;

// Locks can expire and the public composite can be published without a content change.
if ($since > 0 && $since === $seq && ($_GET['compact'] ?? '') === '1') {
    $dbh->commit();
    outputJson(['seq' => $seq, ...$lockSnapshot, 'composite' => $composite]);
}

$stmt = $dbh->prepare('SELECT * FROM `dialect_map_layers` WHERE `changed_seq` > ? AND (`deleted_at` IS NULL OR ? > 0)');
$stmt->execute([$since, $since]);
$layers = array_map('dialectMapLayerOut', $stmt->fetchAll(PDO::FETCH_ASSOC));

// Tiles: [layer, plane, z, x, y, hash] ('' = cleared). Bootstrap skips empties.
$stmt = $dbh->prepare(
    'SELECT t.`layer_id`, t.`plane`, t.`z`, t.`x`, t.`y`, t.`hash`
     FROM `dialect_map_tiles` AS t
     JOIN `dialect_map_layers` AS l ON l.`id` = t.`layer_id` AND l.`deleted_at` IS NULL
     WHERE t.`changed_seq` > ? AND t.`changed_seq` <= ?' . ($since === 0 ? " AND t.`hash` <> ''" : '')
);
$stmt->execute([$since, $seq]);
$tiles = [];
while ($row = $stmt->fetch(PDO::FETCH_NUM)) {
    $tiles[] = [(int)$row[0], (int)$row[1], (int)$row[2], (int)$row[3], (int)$row[4], $row[5]];
}

$stmt = $dbh->prepare(
    'SELECT c.*, u.`nickname`, u.`email`, r.`nickname` AS r_nickname, r.`email` AS r_email
     FROM `dialect_map_comments` AS c
     LEFT JOIN `users` AS u ON u.`id` = c.`user_id`
     LEFT JOIN `users` AS r ON r.`id` = c.`resolved_by`
     WHERE c.`changed_seq` > ?'
);
$stmt->execute([$since]);
$comments = [];
foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
    $comments[] = [
        'id' => (int)$row['id'],
        'parent_id' => $row['parent_id'] === null ? null : (int)$row['parent_id'],
        'x' => $row['x'] === null ? null : (int)$row['x'],
        'y' => $row['y'] === null ? null : (int)$row['y'],
        'radius' => $row['radius'] === null ? null : (int)$row['radius'],
        'layer_id' => $row['layer_id'] === null ? null : (int)$row['layer_id'],
        'body' => $row['deleted_at'] === null ? $row['body'] : '',
        'user_id' => (int)$row['user_id'],
        'user_name' => dialectMapDisplayName($row),
        'created_at' => $row['created_at'],
        'updated_at' => $row['updated_at'],
        'resolved_at' => $row['resolved_at'],
        'resolved_by_name' => $row['resolved_by'] ? dialectMapDisplayName(['nickname' => $row['r_nickname'], 'email' => $row['r_email']]) : null,
        'deleted' => $row['deleted_at'] !== null,
    ];
}

$stmt = $dbh->prepare(
    'SELECT n.*, c.`nickname` AS c_nickname, c.`email` AS c_email, u.`nickname` AS u_nickname, u.`email` AS u_email
     FROM `dialect_map_notes` AS n
     LEFT JOIN `users` AS c ON c.`id` = n.`created_by`
     LEFT JOIN `users` AS u ON u.`id` = n.`updated_by`
     WHERE n.`changed_seq` > ?' . ($since === 0 ? ' AND n.`deleted_at` IS NULL' : '')
);
$stmt->execute([$since]);
$notes = array_map('dialectMapNoteOut', $stmt->fetchAll(PDO::FETCH_ASSOC));

$labelStyles = dialectMapLabelStyles($dbh);

$contentSeq = dialectMapContentSeq($dbh);

$dbh->commit();

outputJson([
    'seq' => $seq,
    'content_seq' => $contentSeq,
    'since' => $since,
    'me' => ['user_id' => $userId],
    'canvas' => $since === 0 ? [
        'width' => DIALECT_MAP_CANVAS_W,
        'height' => DIALECT_MAP_CANVAS_H,
        'tile' => DIALECT_MAP_TILE,
        'max_z' => DIALECT_MAP_MAX_Z,
        'tiles_x' => dialectMapTilesX(0),
        'tiles_y' => dialectMapTilesY(0),
        'composite' => [DIALECT_MAP_COMPOSITE_W, DIALECT_MAP_COMPOSITE_H],
        'blend_modes' => DIALECT_MAP_BLEND_MODES,
        'lock_heartbeat_ttl' => DIALECT_MAP_LOCK_HEARTBEAT_TTL,
        'lock_idle_ttl' => DIALECT_MAP_LOCK_IDLE_TTL,
    ] : null,
    'layers' => $layers,
    'tiles' => $tiles,
    ...$lockSnapshot,
    'comments' => $comments,
    'notes' => $notes,
    'label_styles' => $since === 0 || $labelStyles['seq'] > $since ? $labelStyles['classes'] : null,
    'label_styles_seq' => $labelStyles['seq'],
    'composite' => $composite,
]);
