<?php
/**
 * GET  /api/v1.0/dialect-map/history?layer_id=&before_id=&limit=
 * GET  /api/v1.0/dialect-map/history?revision={id}
 * POST /api/v1.0/dialect-map/history
 *   { action: commit, layer_id, session_key, message, important? }   name the current autosave revision
 *   { action: important, revision_id, important }
 *   { action: revert, revision_id, session_key }       undo just that revision
 *   { action: restore_to, revision_id, session_key }   put the layer back to how it was after it
 *   { action: undelete, revision_id }                  bring a deleted layer back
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

function dialectMapHistoryRevision(PDO $dbh, $id) {
    $stmt = $dbh->prepare(
        'SELECT r.*, u.`nickname`, u.`email`, l.`name` AS layer_name, l.`kind` AS layer_kind, l.`deleted_at` AS layer_deleted_at
         FROM `dialect_map_revisions` AS r
         LEFT JOIN `users` AS u ON u.`id` = r.`user_id`
         LEFT JOIN `dialect_map_layers` AS l ON l.`id` = r.`layer_id`
         WHERE r.`id` = ?'
    );
    $stmt->execute([(int)$id]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        outputJson(['error' => 'Revision not found'], 404);
    }
    return $row;
}

function dialectMapHistoryOut(array $row) {
    return [
        'id' => (int)$row['id'],
        'layer_id' => (int)$row['layer_id'],
        'layer_name' => $row['layer_name'],
        'layer_kind' => $row['layer_kind'],
        'layer_deleted' => $row['layer_deleted_at'] !== null,
        'user_id' => $row['user_id'] === null ? null : (int)$row['user_id'],
        'user_name' => dialectMapDisplayName($row),
        'kind' => $row['kind'],
        'message' => $row['message'],
        'tile_count' => (int)$row['tile_count'],
        'bbox' => $row['bbox'] ? array_map('intval', explode(',', $row['bbox'])) : null,
        'important' => (bool)$row['important'],
        'open' => (bool)$row['open'],
        'created_at' => $row['created_at'],
        'updated_at' => $row['updated_at'],
    ];
}

/** Tile hash of a layer plane right after revision $revId. */
function dialectMapHistoryTileAt(PDO $dbh, $layerId, $plane, $x, $y, $revId) {
    $stmt = $dbh->prepare(
        'SELECT `new_hash` FROM `dialect_map_tile_history`
         WHERE `layer_id` = ? AND `plane` = ? AND `x` = ? AND `y` = ? AND `revision_id` <= ?
         ORDER BY `revision_id` DESC LIMIT 1'
    );
    $stmt->execute([(int)$layerId, (int)$plane, (int)$x, (int)$y, (int)$revId]);
    $row = $stmt->fetch(PDO::FETCH_NUM);
    if ($row) {
        return $row[0];
    }
    $stmt = $dbh->prepare(
        'SELECT `old_hash` FROM `dialect_map_tile_history`
         WHERE `layer_id` = ? AND `plane` = ? AND `x` = ? AND `y` = ? AND `revision_id` > ?
         ORDER BY `revision_id` ASC LIMIT 1'
    );
    $stmt->execute([(int)$layerId, (int)$plane, (int)$x, (int)$y, (int)$revId]);
    $row = $stmt->fetch(PDO::FETCH_NUM);
    return $row ? $row[0] : null;
}

function dialectMapHistoryApply(PDO $dbh, array $layer, array $byPlane, $userId, $sessionKey, $kind, $message, $seq) {
    $total = 0;
    $rev = dialectMapCreateRevision($dbh, (int)$layer['id'], $userId, $sessionKey, $kind, $message);
    foreach ($byPlane as $plane => $changes) {
        if ($changes) {
            $total += dialectMapApplyTiles($dbh, $layer, $plane, $changes, $rev, $seq);
        }
    }
    return [$rev, $total];
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET') {
    if (isset($_GET['revision'])) {
        $row = dialectMapHistoryRevision($dbh, (int)$_GET['revision']);
        $stmt = $dbh->prepare(
            'SELECT `plane`, `x`, `y`, `old_hash`, `new_hash` FROM `dialect_map_tile_history` WHERE `revision_id` = ? ORDER BY `plane`, `y`, `x`'
        );
        $stmt->execute([(int)$row['id']]);
        $tiles = [];
        while ($t = $stmt->fetch(PDO::FETCH_NUM)) {
            $tiles[] = [(int)$t[0], (int)$t[1], (int)$t[2], $t[3], $t[4]];
        }
        outputJson([
            'revision' => dialectMapHistoryOut($row),
            'tiles' => $tiles,
            'meta_before' => $row['meta_before'] === null ? null : json_decode($row['meta_before'], true),
            'meta_after' => $row['meta_after'] === null ? null : json_decode($row['meta_after'], true),
        ]);
    }
    $limit = max(1, min(200, (int)($_GET['limit'] ?? 50)));
    $where = ['1 = 1'];
    $args = [];
    if (!empty($_GET['layer_id'])) {
        $where[] = 'r.`layer_id` = ?';
        $args[] = (int)$_GET['layer_id'];
    }
    if (!empty($_GET['before_id'])) {
        $where[] = 'r.`id` < ?';
        $args[] = (int)$_GET['before_id'];
    }
    if (!empty($_GET['important'])) {
        $where[] = 'r.`important` = 1';
    }
    $stmt = $dbh->prepare(
        'SELECT r.*, u.`nickname`, u.`email`, l.`name` AS layer_name, l.`kind` AS layer_kind, l.`deleted_at` AS layer_deleted_at
         FROM `dialect_map_revisions` AS r
         LEFT JOIN `users` AS u ON u.`id` = r.`user_id`
         LEFT JOIN `dialect_map_layers` AS l ON l.`id` = r.`layer_id`
         WHERE ' . implode(' AND ', $where) . '
           AND NOT (r.`kind` IN (\'paint\', \'mask-clear\') AND r.`tile_count` = 0)
         ORDER BY r.`id` DESC LIMIT ' . $limit
    );
    $stmt->execute($args);
    outputJson(['revisions' => array_map('dialectMapHistoryOut', $stmt->fetchAll(PDO::FETCH_ASSOC))]);
}

if ($method !== 'POST') {
    outputJson(['error' => 'Method not allowed'], 405);
}

$body = dialectMapJsonBody();
$action = (string)($body['action'] ?? '');

try {
    if ($action === 'important') {
        $row = dialectMapHistoryRevision($dbh, (int)($body['revision_id'] ?? 0));
        $dbh->prepare('UPDATE `dialect_map_revisions` SET `important` = ? WHERE `id` = ?')
            ->execute([!empty($body['important']) ? 1 : 0, (int)$row['id']]);
        outputJson(['ok' => true]);
    }

    if ($action === 'commit') {
        $sessionKey = dialectMapSessionKey($body['session_key'] ?? null);
        $layerId = (int)($body['layer_id'] ?? 0);
        $message = trim((string)($body['message'] ?? ''));
        if ($message === '') {
            outputJson(['error' => 'Message is required'], 400);
        }
        $dbh->beginTransaction();
        dialectMapLayerRow($dbh, $layerId, true);
        dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey);
        $stmt = $dbh->prepare(
            'SELECT `id` FROM `dialect_map_revisions` WHERE `layer_id` = ? AND `session_key` = ? AND `open` = 1 ORDER BY `id`'
        );
        $stmt->execute([$layerId, $sessionKey]);
        $ids = array_map('intval', $stmt->fetchAll(PDO::FETCH_COLUMN));
        if (!$ids) {
            $dbh->rollBack();
            outputJson(['error' => 'No unsaved changes to describe', 'code' => 'NOTHING_OPEN'], 409);
        }
        $update = $dbh->prepare('UPDATE `dialect_map_revisions` SET `message` = ?, `important` = GREATEST(`important`, ?), `open` = 0 WHERE `id` = ?');
        foreach ($ids as $id) {
            $update->execute([mb_substr($message, 0, 500), !empty($body['important']) ? 1 : 0, $id]);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'revision_ids' => $ids]);
    }

    if ($action === 'undelete') {
        $row = dialectMapHistoryRevision($dbh, (int)($body['revision_id'] ?? 0));
        if ($row['kind'] !== 'delete' || $row['layer_deleted_at'] === null) {
            outputJson(['error' => 'Not a deletion of a currently deleted layer'], 400);
        }
        $dbh->beginTransaction();
        $seq = dialectMapNextSeq($dbh);
        $layerId = (int)$row['layer_id'];
        $stmt = $dbh->prepare('SELECT `parent_id` FROM `dialect_map_layers` WHERE `id` = ?');
        $stmt->execute([$layerId]);
        $parentId = $stmt->fetchColumn();
        if ($parentId !== null) {
            $stmt = $dbh->prepare('SELECT COUNT(*) FROM `dialect_map_layers` WHERE `id` = ? AND `deleted_at` IS NULL');
            $stmt->execute([(int)$parentId]);
            if (!(int)$stmt->fetchColumn()) {
                $parentId = null; // parent group is gone: restore at the top level
            }
        }
        $dbh->prepare('UPDATE `dialect_map_layers` SET `deleted_at` = NULL, `deleted_by` = NULL, `parent_id` = ?, `changed_seq` = ? WHERE `id` = ?')
            ->execute([$parentId === null ? null : (int)$parentId, $seq, $layerId]);
        // Tile rows must be re-announced to clients that dropped the layer.
        $dbh->prepare('UPDATE `dialect_map_tiles` SET `changed_seq` = ? WHERE `layer_id` = ?')->execute([$seq, $layerId]);
        dialectMapCreateRevision($dbh, $layerId, $userId, null, 'undelete');
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
    }

    if ($action === 'revert' || $action === 'restore_to') {
        $sessionKey = dialectMapSessionKey($body['session_key'] ?? null);
        $row = dialectMapHistoryRevision($dbh, (int)($body['revision_id'] ?? 0));
        $revId = (int)$row['id'];
        $dbh->beginTransaction();
        $layer = dialectMapLayerRow($dbh, (int)$row['layer_id'], true);
        $layerId = (int)$layer['id'];
        dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey);
        dialectMapCloseOpenRevisions($dbh, $layerId, $sessionKey);
        $seq = dialectMapNextSeq($dbh);
        $result = ['ok' => true, 'seq' => $seq, 'skipped' => []];

        if ($action === 'revert') {
            $label = '撤銷 #' . $revId;
            if (in_array($row['kind'], ['meta', 'labels'], true)) {
                $beforeMeta = json_decode((string)$row['meta_before'], true);
                if ($row['kind'] === 'labels') {
                    $current = json_decode($layer['content_json'] ?: '[]', true) ?: [];
                    $dbh->prepare('UPDATE `dialect_map_layers` SET `content_json` = ?, `changed_seq` = ? WHERE `id` = ?')
                        ->execute([json_encode($beforeMeta ?: [], JSON_UNESCAPED_UNICODE), $seq, $layerId]);
                    dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'labels', $label, $current, $beforeMeta ?: []);
                } else {
                    $props = dialectMapLayerProps($layer);
                    $dbh->prepare(
                        'UPDATE `dialect_map_layers` SET `name` = ?, `visible` = ?, `opacity` = ?, `blend_mode` = ?, `note` = ?, `style_json` = ?, `changed_seq` = ? WHERE `id` = ?'
                    )->execute([
                        $beforeMeta['name'], (int)$beforeMeta['visible'], (int)$beforeMeta['opacity'],
                        $beforeMeta['blend_mode'], $beforeMeta['note'],
                        array_key_exists('style', $beforeMeta) ? $beforeMeta['style'] : $layer['style_json'], $seq, $layerId,
                    ]);
                    dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'meta', $label, $props,
                        dialectMapLayerProps(dialectMapLayerRow($dbh, $layerId)));
                }
            } else {
                $stmt = $dbh->prepare('SELECT `plane`, `x`, `y`, `old_hash`, `new_hash` FROM `dialect_map_tile_history` WHERE `revision_id` = ?');
                $stmt->execute([$revId]);
                $byPlane = [0 => [], 1 => []];
                foreach ($stmt->fetchAll(PDO::FETCH_NUM) as [$plane, $x, $y, $old, $new]) {
                    $current = dialectMapCurrentTileHash($dbh, $layerId, (int)$plane, 0, (int)$x, (int)$y);
                    if ($current !== $new) {
                        // Changed again later; leave it rather than clobber newer work.
                        $result['skipped'][] = [(int)$plane, (int)$x, (int)$y];
                        continue;
                    }
                    $byPlane[(int)$plane][] = [(int)$x, (int)$y, $old];
                }
                if ($byPlane[1] && !(int)$layer['has_mask']) {
                    $dbh->prepare('UPDATE `dialect_map_layers` SET `has_mask` = 1 WHERE `id` = ?')->execute([$layerId]);
                    $layer['has_mask'] = 1;
                }
                [$newRev, $count] = dialectMapHistoryApply($dbh, $layer, $byPlane, $userId, $sessionKey, 'revert', $label, $seq);
                $result['revision_id'] = $newRev;
                $result['changed'] = $count;
            }
        } else {
            $label = '回到 #' . $revId . ' 之後的狀態';
            $stmt = $dbh->prepare(
                'SELECT DISTINCT `plane`, `x`, `y` FROM `dialect_map_tile_history` WHERE `layer_id` = ? AND `revision_id` > ?'
            );
            $stmt->execute([$layerId, $revId]);
            $byPlane = [0 => [], 1 => []];
            foreach ($stmt->fetchAll(PDO::FETCH_NUM) as [$plane, $x, $y]) {
                $byPlane[(int)$plane][] = [(int)$x, (int)$y, dialectMapHistoryTileAt($dbh, $layerId, $plane, $x, $y, $revId)];
            }
            if ($byPlane[1] && !(int)$layer['has_mask']) {
                $dbh->prepare('UPDATE `dialect_map_layers` SET `has_mask` = 1 WHERE `id` = ?')->execute([$layerId]);
                $layer['has_mask'] = 1;
            }
            [$newRev, $count] = dialectMapHistoryApply($dbh, $layer, $byPlane, $userId, $sessionKey, 'restore', $label, $seq);
            $result['revision_id'] = $newRev;
            $result['changed'] = $count;
            if ($layer['kind'] === 'labels') {
                $stmt = $dbh->prepare(
                    "SELECT `meta_after` FROM `dialect_map_revisions` WHERE `layer_id` = ? AND `kind` = 'labels' AND `id` <= ? ORDER BY `id` DESC LIMIT 1"
                );
                $stmt->execute([$layerId, $revId]);
                $at = $stmt->fetchColumn();
                if ($at === false) {
                    $stmt = $dbh->prepare(
                        "SELECT `meta_before` FROM `dialect_map_revisions` WHERE `layer_id` = ? AND `kind` = 'labels' AND `id` > ? ORDER BY `id` ASC LIMIT 1"
                    );
                    $stmt->execute([$layerId, $revId]);
                    $at = $stmt->fetchColumn();
                }
                if ($at !== false && $at !== null) {
                    $current = json_decode($layer['content_json'] ?: '[]', true) ?: [];
                    $dbh->prepare('UPDATE `dialect_map_layers` SET `content_json` = ? WHERE `id` = ?')->execute([$at, $layerId]);
                    dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'labels', $label, $current, json_decode($at, true));
                }
            }
        }
        dialectMapTouchLayer($dbh, $layerId, $seq);
        $dbh->commit();
        outputJson($result);
    }

    outputJson(['error' => 'Unknown action'], 400);
} catch (Throwable $error) {
    if ($dbh->inTransaction()) {
        $dbh->rollBack();
    }
    error_log('dialect-map/history: ' . $error->getMessage());
    outputJson(['error' => 'History operation failed'], 500);
}
