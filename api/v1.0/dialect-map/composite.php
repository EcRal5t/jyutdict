<?php
/**
 * Public composite image of the dialect map.
 *
 * GET  /api/v1.0/dialect-map/composite            latest PNG (public)
 * GET  /api/v1.0/dialect-map/composite?info=1     JSON with the original URL and responsive previews
 * GET  /api/v1.0/dialect-map/composite?v=<hash>&preview=1-960.webp  versioned preview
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
require_once __DIR__ . '/../../core/DialectMapPreview.php';
require_once __DIR__ . '/../../middleware/csrf.php';

const DIALECT_MAP_COMPOSITE_CHUNK = 4 * 1024 * 1024;
const DIALECT_MAP_COMPOSITE_MAX = 64 * 1024 * 1024;

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET' || $method === 'HEAD') {
    $composite = dialectMapGetMeta($dbh, 'composite');
    $hash = $composite['hash'] ?? null;
    $originalUrl = '/api/v1.0/dialect-map/composite?v=' . substr((string)$hash, 0, 12);
    $previewFormat = dialectMapPreviewFormat();
    if (isset($_GET['info'])) {
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: public, max-age=30');
        if ($method === 'HEAD') exit;
        outputJson($composite ? [
            'updated_at' => $composite['updated_at'],
            'width' => DIALECT_MAP_COMPOSITE_W,
            'height' => DIALECT_MAP_COMPOSITE_H,
            'url' => $originalUrl,
            'previews' => $previewFormat ? array_map(static function ($width) use ($hash, $previewFormat) {
                return ['width' => $width, 'url' => dialectMapPreviewUrl($hash, $width, $previewFormat)];
            }, DIALECT_MAP_PREVIEW_WIDTHS) : [],
            'preview_type' => $previewFormat ? 'image/' . $previewFormat : null,
        ] : ['updated_at' => null]);
    }

    if (isset($_GET['preview'])) {
        $version = $_GET['v'] ?? '';
        $variant = $_GET['preview'];
        if (!dialectMapIsHash($version) || !is_string($variant)
            || !preg_match('/^' . DIALECT_MAP_PREVIEW_VERSION . '-([0-9]{3,4})\.(png|webp)\z/', $variant, $match)
            || !in_array((int)$match[1], DIALECT_MAP_PREVIEW_WIDTHS, true)) {
            header('Cache-Control: no-store');
            header('Content-Type: application/json; charset=utf-8');
            outputJson(['error' => 'Invalid composite preview'], 400);
        }
        $width = (int)$match[1];
        $format = $match[2];
        $path = dialectMapPreviewPath($version, $width, $format);
        if (!is_file($path)) {
            if ($version !== $hash) {
                header('Cache-Control: no-store');
                header('Content-Type: application/json; charset=utf-8');
                outputJson(['error' => 'Composite preview not found'], 404);
            }
            if ($format !== $previewFormat || !is_file($original = dialectMapBlobPath($version))
                || !dialectMapCreatePreview($original, $path, $width, $format)) {
                // A preview is optional. Keep the original available during a cache or encoder failure.
                header('Cache-Control: no-store');
                header('Location: ' . $originalUrl, true, 302);
                exit;
            }
        }
        $etag = 'W/"' . $version . '-preview-' . $variant . '"';
        header('Content-Type: image/' . $format);
        header('Cache-Control: public, max-age=604800, immutable');
        header('ETag: ' . $etag);
        if (trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) {
            http_response_code(304);
            exit;
        }
        header('Content-Length: ' . filesize($path));
        if ($method === 'GET') readfile($path);
        exit;
    }

    if (!$composite || !is_file($path = dialectMapBlobPath($hash))) {
        header('Content-Type: application/json; charset=utf-8');
        outputJson(['error' => 'No composite has been published yet'], 404);
    }
    $etag = '"' . $hash . '"';
    header('Content-Type: image/png');
    header('ETag: ' . $etag);
    // The v parameter busts the browser cache; this endpoint always serves the current pin.
    header('Cache-Control: public, max-age=0, must-revalidate');
    header('Content-Disposition: inline; filename="jyutdict-dialect-map.png"');
    if (trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) {
        http_response_code(304);
        exit;
    }
    header('Content-Length: ' . filesize($path));
    if ($method === 'GET') readfile($path);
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

function dialectMapCompositeUpload(PDO $dbh, $id, $userId, $forUpdate = false) {
    if (!is_string($id) || !preg_match('/^[0-9a-f]{32}$/', $id)) {
        outputJson(['error' => 'Invalid upload id'], 400);
    }
    $stmt = $dbh->prepare('SELECT * FROM `dialect_map_uploads` WHERE `id` = ? AND `user_id` = ?' . ($forUpdate ? ' FOR UPDATE' : ''));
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
    $dbh->beginTransaction();
    $row = dialectMapCompositeUpload($dbh, $_GET['id'] ?? '', $userId, true);
    if ((int)($_GET['index'] ?? -1) !== (int)$row['chunks']) {
        outputJson(['error' => 'Unexpected chunk index', 'expected' => (int)$row['chunks']], 409);
    }
    $bytes = file_get_contents('php://input');
    if ($bytes === false || $bytes === '' || strlen($bytes) > DIALECT_MAP_COMPOSITE_CHUNK
        || (int)$row['bytes'] + strlen($bytes) > DIALECT_MAP_COMPOSITE_MAX) {
        outputJson(['error' => 'Invalid chunk'], 400);
    }
    $part = fopen("{$uploadDir}/{$row['id']}.part", 'c+b');
    $offset = (int)$row['bytes'];
    if (!$part || fstat($part)['size'] < $offset || !ftruncate($part, $offset) ||
        fseek($part, $offset) !== 0 || fwrite($part, $bytes) !== strlen($bytes) || !fflush($part)) {
        if ($part) fclose($part);
        outputJson(['error' => 'Could not write upload chunk'], 503);
    }
    fclose($part);
    $dbh->prepare('UPDATE `dialect_map_uploads` SET `chunks` = `chunks` + 1, `bytes` = `bytes` + ? WHERE `id` = ?')
        ->execute([strlen($bytes), $row['id']]);
    $dbh->commit();
    outputJson(['ok' => true]);
}

if ($action === 'finish') {
    $dbh->beginTransaction();
    $row = dialectMapCompositeUpload($dbh, $_GET['id'] ?? '', $userId, true);
    $path = "{$uploadDir}/{$row['id']}.part";
    $bytes = is_file($path) ? file_get_contents($path) : '';
    $info = $bytes !== '' ? @getimagesizefromstring($bytes) : false;
    if (!is_string($bytes) || strlen($bytes) !== (int)$row['bytes'] ||
        substr($bytes, 0, 8) !== "\x89PNG\r\n\x1a\n" || !$info
        || $info[0] !== DIALECT_MAP_COMPOSITE_W || $info[1] !== DIALECT_MAP_COMPOSITE_H) {
        outputJson(['error' => 'Composite must be a ' . DIALECT_MAP_COMPOSITE_W . 'x' . DIALECT_MAP_COMPOSITE_H . ' PNG'], 400);
    }
    // Check and publish against a locked content version, including concurrent publishers.
    dialectMapClock($dbh, 'changes', true);
    if (dialectMapContentSeq($dbh) !== (int)$row['based_on_seq']) {
        $dbh->prepare('DELETE FROM `dialect_map_uploads` WHERE `id` = ?')->execute([$row['id']]);
        $dbh->commit();
        @unlink($path);
        outputJson(['error' => 'Map changed during export; render a new snapshot', 'code' => 'STALE_COMPOSITE'], 409);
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
    $dbh->prepare('DELETE FROM `dialect_map_uploads` WHERE `id` = ?')->execute([$row['id']]);
    $dbh->commit();
    @unlink($path);
    outputJson(['ok' => true, 'hash' => $hash]);
}

outputJson(['error' => 'Unknown action'], 400);
