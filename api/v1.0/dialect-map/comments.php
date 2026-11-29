<?php
/**
 * POST /api/v1.0/dialect-map/comments  (team-only discussion pinned on the map)
 *   { action: create, x, y, radius?, layer_id?, body }   new thread at z0 canvas pixels
 *   { action: reply, parent_id, body }
 *   { action: edit, id, body, base_body }                 own comments only
 *   { action: resolve, id, resolved }                     threads only
 *   { action: move, id, x, y, radius? }                   threads only
 *   { action: delete, id }                                own comments only
 * Changes are delivered by the state feed.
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

function dialectMapCommentRow(PDO $dbh, $id) {
    $stmt = $dbh->prepare('SELECT * FROM `dialect_map_comments` WHERE `id` = ? AND `deleted_at` IS NULL');
    $stmt->execute([(int)$id]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        outputJson(['error' => 'Comment not found'], 404);
    }
    return $row;
}

function dialectMapCommentBody($body) {
    $text = trim((string)($body['body'] ?? ''));
    if ($text === '' || mb_strlen($text) > 5000) {
        outputJson(['error' => 'Comment must be 1-5000 characters'], 400);
    }
    return $text;
}

function dialectMapCommentPoint($body) {
    $x = $body['x'] ?? null;
    $y = $body['y'] ?? null;
    if (!is_numeric($x) || !is_numeric($y) || $x < 0 || $y < 0 || $x > DIALECT_MAP_CANVAS_W || $y > DIALECT_MAP_CANVAS_H) {
        outputJson(['error' => 'Invalid position'], 400);
    }
    $radius = isset($body['radius']) && is_numeric($body['radius']) ? max(0, min(20000, (int)$body['radius'])) : null;
    return [(int)round($x), (int)round($y), $radius ?: null];
}

$seq = dialectMapBeginChange($dbh);

switch ($action) {
    case 'create':
        [$x, $y, $radius] = dialectMapCommentPoint($body);
        $layerId = !empty($body['layer_id']) ? (int)$body['layer_id'] : null;
        $dbh->prepare(
            'INSERT INTO `dialect_map_comments` (`x`, `y`, `radius`, `layer_id`, `body`, `user_id`, `changed_seq`)
             VALUES (?, ?, ?, ?, ?, ?, ?)'
        )->execute([$x, $y, $radius, $layerId, dialectMapCommentBody($body), $userId, $seq]);
        $id = (int)$dbh->lastInsertId();
        $dbh->commit();
        outputJson(['ok' => true, 'id' => $id, 'seq' => $seq]);

    case 'reply':
        $parent = dialectMapCommentRow($dbh, (int)($body['parent_id'] ?? 0));
        if ($parent['parent_id'] !== null) {
            outputJson(['error' => 'Replies attach to threads'], 400);
        }
        $dbh->prepare(
            'INSERT INTO `dialect_map_comments` (`parent_id`, `body`, `user_id`, `changed_seq`) VALUES (?, ?, ?, ?)'
        )->execute([(int)$parent['id'], dialectMapCommentBody($body), $userId, $seq]);
        $id = (int)$dbh->lastInsertId();
        // Bump the thread so lists sort by activity.
        $dbh->prepare('UPDATE `dialect_map_comments` SET `updated_at` = NOW(), `changed_seq` = ? WHERE `id` = ?')
            ->execute([$seq, (int)$parent['id']]);
        $dbh->commit();
        outputJson(['ok' => true, 'id' => $id, 'seq' => $seq]);

    case 'edit':
        $row = dialectMapCommentRow($dbh, (int)($body['id'] ?? 0));
        if ((int)$row['user_id'] !== $userId) {
            outputJson(['error' => 'You can only edit your own comments'], 403);
        }
        $text = dialectMapCommentBody($body);
        if (isset($body['base_body']) && $row['body'] !== $body['base_body'] && $row['body'] !== $text) {
            outputJson(['error' => 'This comment was changed in another session', 'code' => 'STALE_COMMENT'], 409);
        }
        $dbh->prepare('UPDATE `dialect_map_comments` SET `body` = ?, `updated_at` = NOW(), `changed_seq` = ? WHERE `id` = ?')
            ->execute([$text, $seq, (int)$row['id']]);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'resolve':
        $row = dialectMapCommentRow($dbh, (int)($body['id'] ?? 0));
        if ($row['parent_id'] !== null) {
            outputJson(['error' => 'Only threads can be resolved'], 400);
        }
        $resolved = !empty($body['resolved']);
        $dbh->prepare(
            'UPDATE `dialect_map_comments` SET `resolved_at` = ' . ($resolved ? 'NOW()' : 'NULL') . ', `resolved_by` = ?,
                `updated_at` = NOW(), `changed_seq` = ? WHERE `id` = ?'
        )->execute([$resolved ? $userId : null, $seq, (int)$row['id']]);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'move':
        $row = dialectMapCommentRow($dbh, (int)($body['id'] ?? 0));
        if ($row['parent_id'] !== null) {
            outputJson(['error' => 'Only threads have a position'], 400);
        }
        [$x, $y, $radius] = dialectMapCommentPoint($body);
        $dbh->prepare('UPDATE `dialect_map_comments` SET `x` = ?, `y` = ?, `radius` = ?, `changed_seq` = ? WHERE `id` = ?')
            ->execute([$x, $y, $radius, $seq, (int)$row['id']]);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'delete':
        $row = dialectMapCommentRow($dbh, (int)($body['id'] ?? 0));
        // Deleting a thread also hides its replies.
        if ((int)$row['user_id'] !== $userId) {
            outputJson(['error' => 'You can only delete your own comments'], 403);
        }
        $dbh->prepare('UPDATE `dialect_map_comments` SET `deleted_at` = NOW(), `changed_seq` = ? WHERE `id` = ? OR `parent_id` = ?')
            ->execute([$seq, (int)$row['id'], $row['parent_id'] === null ? (int)$row['id'] : -1]);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
}

outputJson(['error' => 'Unknown action'], 400);
