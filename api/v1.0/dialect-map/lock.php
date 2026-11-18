<?php
/**
 * POST /api/v1.0/dialect-map/lock
 * { action: acquire|heartbeat|release|force, layer_id?, session_key, active? }
 *
 * One browser tab (session_key) may hold a layer at a time. Locks expire when
 * heartbeats stop (tab closed/crashed) or after a long idle period; an
 * admin may also take a lock over with action=force.
 * heartbeat without layer_id refreshes every lock held by the tab.
 */

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

require_once __DIR__ . '/../../core/db.php';
require_once __DIR__ . '/../../core/helpers.php';
require_once __DIR__ . '/../../core/DialectMap.php';
require_once __DIR__ . '/../../middleware/csrf.php';

[$userId] = dialectMapRequireEditor();
validateCsrf();
session_write_close();

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    outputJson(['error' => 'Method not allowed'], 405);
}

$body = dialectMapJsonBody();
$action = (string)($body['action'] ?? '');
$sessionKey = dialectMapSessionKey($body['session_key'] ?? null);
$active = !empty($body['active']);

if ($action === 'heartbeat') {
    $sql = 'UPDATE `dialect_map_locks` SET `heartbeat_at` = NOW()' . ($active ? ', `activity_at` = NOW()' : '')
        . ' WHERE `user_id` = ? AND `session_key` = ?';
    $dbh->prepare($sql)->execute([$userId, $sessionKey]);
    $stmt = $dbh->prepare('SELECT * FROM `dialect_map_locks` WHERE `user_id` = ? AND `session_key` = ?');
    $stmt->execute([$userId, $sessionKey]);
    $held = [];
    foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $lock) {
        if (dialectMapLockIsLive($lock)) {
            $held[] = (int)$lock['layer_id'];
        }
    }
    outputJson(['ok' => true, 'held' => $held, 'locks' => dialectMapLiveLocks($dbh)]);
}

$layerId = (int)($body['layer_id'] ?? 0);
$dbh->beginTransaction();
$layer = dialectMapLayerRow($dbh, $layerId, true);
$stmt = $dbh->prepare('SELECT * FROM `dialect_map_locks` WHERE `layer_id` = ? FOR UPDATE');
$stmt->execute([$layerId]);
$lock = $stmt->fetch(PDO::FETCH_ASSOC);
$mine = $lock && (int)$lock['user_id'] === $userId && hash_equals($lock['session_key'], $sessionKey);

if ($action === 'acquire' || $action === 'force') {
    if ($lock && !$mine && dialectMapLockIsLive($lock) && $action !== 'force') {
        $dbh->rollBack();
        outputJson(['error' => 'Layer is being edited by someone else', 'code' => 'LOCKED', 'locks' => dialectMapLiveLocks($dbh)], 409);
    }
    if ($lock && !$mine) {
        // Previous holder's merged autosave revision ends here.
        dialectMapCloseOpenRevisions($dbh, $layerId);
    }
    $dbh->prepare(
        'INSERT INTO `dialect_map_locks` (`layer_id`, `user_id`, `session_key`, `acquired_at`, `heartbeat_at`, `activity_at`)
         VALUES (?, ?, ?, NOW(), NOW(), NOW())
         ON DUPLICATE KEY UPDATE
            `acquired_at` = IF(`session_key` = VALUES(`session_key`), `acquired_at`, NOW()),
            `user_id` = VALUES(`user_id`), `session_key` = VALUES(`session_key`),
            `heartbeat_at` = NOW(), `activity_at` = NOW()'
    )->execute([$layerId, $userId, $sessionKey]);
    $dbh->commit();
    outputJson(['ok' => true, 'layer_id' => $layerId, 'forced' => $action === 'force' && $lock && !$mine, 'locks' => dialectMapLiveLocks($dbh)]);
}

if ($action === 'release') {
    if ($mine) {
        $dbh->prepare('DELETE FROM `dialect_map_locks` WHERE `layer_id` = ?')->execute([$layerId]);
        dialectMapCloseOpenRevisions($dbh, $layerId, $sessionKey);
    }
    $dbh->commit();
    outputJson(['ok' => true, 'locks' => dialectMapLiveLocks($dbh)]);
}

$dbh->rollBack();
outputJson(['error' => 'Unknown action'], 400);
