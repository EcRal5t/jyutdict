<?php
/**
 * Public composite image of the dialect map.
 *
 * GET  /api/v1.0/dialect-map/composite            latest PNG (public)
 * GET  /api/v1.0/dialect-map/composite?info=1     JSON {updated_at, width, height, url}
 * POST /api/v1.0/dialect-map/composite?action=start    {based_on_seq}  -> {upload_id}
 * POST /api/v1.0/dialect-map/composite?action=chunk&id=&index=   raw bytes (<= 4 MB)
 * POST /api/v1.0/dialect-map/composite?action=finish&id=
 *
 * Editors' browsers render the composite and upload it in chunks so the
 * server never composites large images itself.
 */

require_once __DIR__ . '/../../core/db.php';
require_once __DIR__ . '/../../core/helpers.php';
require_once __DIR__ . '/../../core/DialectMap.php';
require_once __DIR__ . '/../../middleware/csrf.php';

const DIALECT_MAP_COMPOSITE_CHUNK = 4 * 1024 * 1024;
const DIALECT_MAP_COMPOSITE_MAX = 64 * 1024 * 1024;

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET') {
    $composite = dialectMapGetMeta($dbh, 'composite');
    if (isset($_GET['info'])) {
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: public, max-age=30');
        outputJson($composite ? [
            'updated_at' => $composite['updated_at'],
            'width' => DIALECT_MAP_COMPOSITE_W,
            'height' => DIALECT_MAP_COMPOSITE_H,
            'url' => '/api/v1.0/dialect-map/composite?v=' . substr($composite['hash'], 0, 12),
        ] : ['updated_at' => null]);
    }
    if (!$composite || !is_file($path = dialectMapBlobPath($composite['hash']))) {
        header('Content-Type: application/json; charset=utf-8');
        outputJson(['error' => 'No composite has been published yet'], 404);
    }
    $etag = '"' . $composite['hash'] . '"';
    header('Content-Type: image/png');
    header('ETag: ' . $etag);
    // Versioned URLs never change; the bare URL is revalidated.
    header(isset($_GET['v']) ? 'Cache-Control: public, max-age=31536000, immutable' : 'Cache-Control: public, max-age=60');
    header('Content-Disposition: inline; filename="jyutdict-dialect-map.png"');
    if (trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) {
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

$uploadDir = dialectMapStorageDir() . '/uploads';
if (!is_dir($uploadDir)) {
    @mkdir($uploadDir, 0775, true);
}

function dialectMapCompositeUpload(PDO $dbh, $id, $userId) {
    if (!is_string($id) || !preg_match('/^[0-9a-f]{32}$/', $id)) {
        outputJson(['error' => 'Invalid upload id'], 400);
    }
    $stmt = $dbh->prepare('SELECT * FROM `dialect_map_uploads` WHERE `id` = ? AND `user_id` = ?');
    $stmt->execute([$id, $userId]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        outputJson(['error' => 'Upload not found'], 404);
    }
    return $row;
}

$action = (string)($_GET['action'] ?? '');

if ($action === 'start') {
    $body = dialectMapJsonBody();
    // Drop abandoned uploads.
    foreach ($dbh->query("SELECT `id` FROM `dialect_map_uploads` WHERE `created_at` < NOW() - INTERVAL 1 HOUR")->fetchAll(PDO::FETCH_COLUMN) as $old) {
        @unlink("{$uploadDir}/{$old}.part");
    }
    $dbh->exec('DELETE FROM `dialect_map_uploads` WHERE `created_at` < NOW() - INTERVAL 1 HOUR');
    $id = bin2hex(random_bytes(16));
    $dbh->prepare('INSERT INTO `dialect_map_uploads` (`id`, `user_id`, `based_on_seq`) VALUES (?, ?, ?)')
        ->execute([$id, $userId, max(0, (int)($body['based_on_seq'] ?? 0))]);
    outputJson(['ok' => true, 'upload_id' => $id, 'chunk_size' => DIALECT_MAP_COMPOSITE_CHUNK]);
}

if ($action === 'chunk') {
    $row = dialectMapCompositeUpload($dbh, $_GET['id'] ?? '', $userId);
    if ((int)($_GET['index'] ?? -1) !== (int)$row['chunks']) {
        outputJson(['error' => 'Unexpected chunk index', 'expected' => (int)$row['chunks']], 409);
    }
    $bytes = file_get_contents('php://input');
    if ($bytes === false || $bytes === '' || strlen($bytes) > DIALECT_MAP_COMPOSITE_CHUNK
        || (int)$row['bytes'] + strlen($bytes) > DIALECT_MAP_COMPOSITE_MAX) {
        outputJson(['error' => 'Invalid chunk'], 400);
    }
    file_put_contents("{$uploadDir}/{$row['id']}.part", $bytes, FILE_APPEND | LOCK_EX);
    $dbh->prepare('UPDATE `dialect_map_uploads` SET `chunks` = `chunks` + 1, `bytes` = `bytes` + ? WHERE `id` = ?')
        ->execute([strlen($bytes), $row['id']]);
    outputJson(['ok' => true]);
}

if ($action === 'finish') {
    $row = dialectMapCompositeUpload($dbh, $_GET['id'] ?? '', $userId);
    $path = "{$uploadDir}/{$row['id']}.part";
    $bytes = is_file($path) ? file_get_contents($path) : '';
    @unlink($path);
    $dbh->prepare('DELETE FROM `dialect_map_uploads` WHERE `id` = ?')->execute([$row['id']]);
    $info = $bytes !== '' ? @getimagesizefromstring($bytes) : false;
    if (substr((string)$bytes, 0, 8) !== "\x89PNG\r\n\x1a\n" || !$info
        || $info[0] !== DIALECT_MAP_COMPOSITE_W || $info[1] !== DIALECT_MAP_COMPOSITE_H) {
        outputJson(['error' => 'Composite must be a ' . DIALECT_MAP_COMPOSITE_W . 'x' . DIALECT_MAP_COMPOSITE_H . ' PNG'], 400);
    }
    $current = dialectMapGetMeta($dbh, 'composite');
    if ($current && (int)$current['seq'] > (int)$row['based_on_seq']) {
        outputJson(['ok' => true, 'ignored' => 'A newer composite is already published']);
    }
    $hash = dialectMapPutBlob($bytes);
    $stmt = $dbh->prepare('SELECT `nickname`, `email` FROM `users` WHERE `id` = ?');
    $stmt->execute([$userId]);
    dialectMapSetMeta($dbh, 'composite', [
        'hash' => $hash,
        'seq' => (int)$row['based_on_seq'],
        'updated_at' => (string)$dbh->query('SELECT NOW()')->fetchColumn(),
        'by' => dialectMapDisplayName($stmt->fetch(PDO::FETCH_ASSOC) ?: []),
        'bytes' => strlen($bytes),
    ]);
    outputJson(['ok' => true, 'hash' => $hash]);
}

outputJson(['error' => 'Unknown action'], 400);
