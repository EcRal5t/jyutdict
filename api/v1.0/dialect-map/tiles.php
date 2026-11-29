<?php
/**
 * GET  /api/v1.0/dialect-map/tiles?h={sha1}      immutable tile PNG
 * POST /api/v1.0/dialect-map/tiles               multipart upload of z0 tiles
 *   fields: layer_id, plane (0 pixels | 1 mask), session_key,
 *           base  JSON {"x,y": "hash or ''"} — what the client edited from,
 *           empty JSON ["x,y", ...] — tiles that became empty,
 *           files t_{x}_{y} — 512x512 PNG
 * The upload merges into the tab's open autosave revision.
 * action=stage_merge stores the PNGs and returns [x,y,hash] without changing the map.
 */

require_once __DIR__ . '/../../core/db.php';
require_once __DIR__ . '/../../core/helpers.php';
require_once __DIR__ . '/../../core/DialectMap.php';
require_once __DIR__ . '/../../middleware/csrf.php';

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET') {
    header('Cache-Control: private, no-cache');
    header('Content-Type: application/json; charset=utf-8');
    dialectMapRequireEditor();
    session_write_close();
    header('Cache-Control: private, no-cache');
    $hash = (string)($_GET['h'] ?? '');
    if (!dialectMapIsHash($hash) || !is_file($path = dialectMapBlobPath($hash))) {
        outputJson(['error' => 'Tile not found'], 404);
    }
    header('Content-Type: image/png');
    header('ETag: "' . $hash . '"');
    if (trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? ''), '"') === $hash) {
        http_response_code(304);
        exit;
    }
    header('Content-Length: ' . filesize($path));
    readfile($path);
    exit;
}

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

[$userId] = dialectMapRequireEditor();
validateCsrf();
session_write_close();

if ($method !== 'POST') {
    outputJson(['error' => 'Method not allowed'], 405);
}

$layerId = (int)($_POST['layer_id'] ?? 0);
$plane = (int)($_POST['plane'] ?? 0);
$sessionKey = dialectMapSessionKey($_POST['session_key'] ?? null);
$base = json_decode((string)($_POST['base'] ?? '{}'), true);
$empty = json_decode((string)($_POST['empty'] ?? '[]'), true);
$stageMerge = ($_POST['action'] ?? '') === 'stage_merge';
if (!in_array($plane, [0, 1], true) || !is_array($base) || !is_array($empty)) {
    outputJson(['error' => 'Invalid upload fields'], 400);
}

$maxX = dialectMapTilesX(0);
$maxY = dialectMapTilesY(0);
$parseKey = function ($key) use ($maxX, $maxY) {
    if (!is_string($key) || !preg_match('/^(\d{1,3})[,_](\d{1,3})$/', $key, $m)) {
        outputJson(['error' => 'Invalid tile key'], 400);
    }
    $x = (int)$m[1];
    $y = (int)$m[2];
    if ($x >= $maxX || $y >= $maxY) {
        outputJson(['error' => 'Tile out of range'], 400);
    }
    return [$x, $y];
};

// Both accepted wire formats must resolve to the same base hash for each changed tile.
$expectedByTile = [];
foreach ($base as $key => $hash) {
    [$x, $y] = $parseKey((string)$key);
    $tileKey = "{$x},{$y}";
    if (array_key_exists($tileKey, $expectedByTile) ||
        ($hash !== null && $hash !== '' && !dialectMapIsHash($hash))) {
        outputJson(['error' => 'Invalid base tile hash'], 400);
    }
    $expectedByTile[$tileKey] = $hash === '' ? null : $hash;
}

// Keep prepared blobs live until their pointers commit, or until the staging response.
$blobLock = dialectMapBlobLock(LOCK_SH);
$changes = [];
foreach ($_FILES as $field => $file) {
    if (!preg_match('/^t_\d+_\d+$/', $field)) {
        continue;
    }
    [$x, $y] = $parseKey(substr($field, 2));
    if (($file['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
        outputJson(['error' => "Upload failed for tile {$x},{$y}"], 400);
    }
    $bytes = file_get_contents($file['tmp_name']);
    if (!dialectMapValidTilePng($bytes)) {
        outputJson(['error' => "Tile {$x},{$y} is not a 512x512 PNG"], 400);
    }
    $changes["{$x},{$y}"] = [$x, $y, dialectMapPutBlob($bytes, $stageMerge)];
}
foreach ($empty as $key) {
    [$x, $y] = $parseKey($key);
    $changes["{$x},{$y}"] = [$x, $y, null];
}
if (!$changes) {
    outputJson(['error' => 'Nothing to upload'], 400);
}
if (count($changes) > 64) {
    outputJson(['error' => 'Too many tiles in one upload'], 400);
}
// PHP silently drops files beyond max_file_uploads; every tile named in
// `base` must have arrived, otherwise the client would mark it clean.
if (array_diff_key($expectedByTile, $changes) || array_diff_key($changes, $expectedByTile)) {
    outputJson(['error' => 'Every changed tile must match one base hash', 'code' => 'MISSING_TILES'], 400);
}

try {
    if ($stageMerge) {
        dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey, false);
        outputJson(['ok' => true, 'tiles' => array_values($changes)]);
    }
    dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey, false);
    dialectMapBeginSnapshot($dbh);
    $layer = dialectMapLayerRow($dbh, $layerId);
    if (!in_array($layer['kind'], ['paint', 'doubt'], true) && $plane === 0) {
        outputJson(['error' => 'This layer has no pixels'], 400);
    }
    if ($plane === 1 && !(int)$layer['has_mask']) {
        outputJson(['error' => 'This layer has no mask'], 400);
    }
    // The lock makes conflicts unlikely; a mismatch means the client is stale
    // (e.g. the lock was taken over and given back meanwhile).
    $conflicts = [];
    foreach ($changes as $key => [$x, $y, $newHash]) {
        $current = dialectMapCurrentTileHash($dbh, $layerId, $plane, 0, $x, $y);
        $expected = $expectedByTile[$key];
        if ($expected !== $current && $newHash !== $current) {
            $conflicts[$key] = $current ?? '';
        }
    }
    if ($conflicts) {
        $dbh->rollBack();
        outputJson(['error' => 'Tiles changed on the server', 'code' => 'STALE_TILES', 'current' => $conflicts], 409);
    }
    $pyramid = dialectMapPrepareTileChanges($dbh, $layer, $plane, $changes);
    $dbh->commit();

    $seq = dialectMapBeginChange($dbh);
    $currentLayer = dialectMapLayerRow($dbh, $layerId, true);
    dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey);
    if ($currentLayer['changed_seq'] !== $layer['changed_seq']) {
        $dbh->rollBack();
        outputJson(['error' => 'Layer changed during tile preparation', 'code' => 'TILES_RETRY'], 409);
    }
    $revisionId = dialectMapPaintRevision($dbh, $layerId, $userId, $sessionKey);
    $count = dialectMapApplyTiles($dbh, $layer, $plane, array_values($changes), $revisionId, $seq, $pyramid);
    dialectMapTouchLayer($dbh, $layerId, $seq);
    $stmt = $dbh->prepare(
        "SELECT `plane`, `z`, `x`, `y`, `hash` FROM `dialect_map_tiles` WHERE `layer_id` = ? AND `changed_seq` = ?"
    );
    $stmt->execute([$layerId, $seq]);
    $written = [];
    foreach ($changes as [$x, $y, $hash]) {
        $written[] = [$layerId, $plane, 0, $x, $y, $hash ?? ''];
    }
    while ($row = $stmt->fetch(PDO::FETCH_NUM)) {
        if ((int)$row[1] !== 0) {
            $written[] = [$layerId, (int)$row[0], (int)$row[1], (int)$row[2], (int)$row[3], $row[4]];
        }
    }
    $dbh->commit();
    outputJson(['ok' => true, 'seq' => $seq, 'revision_id' => $revisionId, 'changed' => $count, 'tiles' => $written]);
} catch (Throwable $error) {
    if ($dbh->inTransaction()) {
        $dbh->rollBack();
    }
    error_log('dialect-map/tiles: ' . $error->getMessage());
    outputJson(['error' => 'Tile upload failed'], 500);
}
