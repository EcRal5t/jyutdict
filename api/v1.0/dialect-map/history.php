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

/** Read both the checkpoint and current pointers for every tile changed since it. */
function dialectMapHistoryChangedTiles(PDO $dbh, $layerId, $revId) {
    $stmt = $dbh->prepare(
        "SELECT later.plane, later.x, later.y,
                CASE WHEN prior.revision_id IS NULL THEN later.old_hash ELSE prior.new_hash END,
                NULLIF(current_tile.hash, '')
         FROM (
             SELECT plane, x, y,
                    MIN(CASE WHEN revision_id > ? THEN revision_id END) AS next_id,
                    MAX(CASE WHEN revision_id <= ? THEN revision_id END) AS prior_id
             FROM dialect_map_tile_history WHERE layer_id = ?
             GROUP BY plane, x, y HAVING next_id IS NOT NULL
         ) AS h
         JOIN dialect_map_tile_history AS later ON later.revision_id = h.next_id
             AND later.plane = h.plane AND later.x = h.x AND later.y = h.y
         LEFT JOIN dialect_map_tile_history AS prior ON prior.revision_id = h.prior_id
             AND prior.plane = h.plane AND prior.x = h.x AND prior.y = h.y
         LEFT JOIN dialect_map_tiles AS current_tile ON current_tile.layer_id = ? AND current_tile.z = 0
             AND current_tile.plane = h.plane AND current_tile.x = h.x AND current_tile.y = h.y"
    );
    $stmt->execute([$revId, $revId, $layerId, $layerId]);
    return $stmt->fetchAll(PDO::FETCH_NUM);
}

function dialectMapRevisionPart(array $rev, $side, $part) {
    $data = json_decode((string)$rev['meta_' . $side], true);
    if (!is_array($data)) {
        return null;
    }
    if (($part === 'props' && $rev['kind'] === 'meta') || ($part === 'labels' && $rev['kind'] === 'labels')) {
        return $data;
    }
    if ($part === 'props' && $side === 'before' && $rev['kind'] === 'delete') {
        return $data;
    }
    return $data[$part] ?? null;
}

function dialectMapHistoryPartAt(PDO $dbh, $layerId, $revId, $part) {
    // New checkpoints store both parts; older drafts recorded them separately.
    foreach ([['<=', 'DESC', 'after'], ['>', 'ASC', 'before']] as [$op, $order, $side]) {
        $stmt = $dbh->prepare(
            "SELECT `kind`, `meta_{$side}` FROM `dialect_map_revisions`
             WHERE `layer_id` = ? AND `id` {$op} ? AND `meta_{$side}` IS NOT NULL ORDER BY `id` {$order}"
        );
        $stmt->execute([$layerId, $revId]);
        while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
            $value = dialectMapRevisionPart($row, $side, $part);
            if ($value !== null) return $value;
        }
    }
    return null;
}

/** Reverse the affected labels, keeping independent later edits and their relative order. */
function dialectMapRevertLabels(array $current, array $before, array $after, array &$skipped) {
    if ($current === $after) return $before;
    $old = array_column($before, null, 'id');
    $new = array_column($after, null, 'id');
    $labels = array_column($current, null, 'id');
    foreach (array_keys($old + $new) as $id) {
        $previous = $old[$id] ?? null;
        $written = $new[$id] ?? null;
        if ($previous === $written) continue;
        if (($labels[$id] ?? null) !== $written) {
            $skipped[] = (string)$id;
        } elseif ($previous === null) {
            unset($labels[$id]);
        } elseif ($written !== null) {
            $labels[$id] = $previous;
        } else {
            $position = array_search($id, array_keys($old), true);
            $labels = array_slice($labels, 0, $position, true) + [$id => $previous] + array_slice($labels, $position, null, true);
        }
    }
    return array_values($labels);
}

function dialectMapHistoryWriteLayer(PDO $dbh, $layerId, array $checkpoint, array $previous, $seq, $userId, $sessionKey) {
    $p = $checkpoint['props'];
    $parentId = dialectMapLayerParent($dbh, $p['parent_id'], $layerId);
    if ($parentId !== $previous['parent_id'] || $p['position'] !== $previous['position']) {
        if ($parentId !== $previous['parent_id']) {
            $old = dialectMapLayersSiblings($dbh, $previous['parent_id'], $layerId);
            dialectMapLayersOrder($dbh, $old, $previous['parent_id'], $layerId, $seq, $userId, $sessionKey);
        }
        // Position is the ordinal slot (10, 20, ...), even if a current sibling occupies it.
        dialectMapLayersPlace($dbh, $layerId, $parentId, intdiv($p['position'], 10) - 1, $seq, $userId, $sessionKey);
        $p['position'] = (int)dialectMapLayerRow($dbh, $layerId)['position'];
    }
    $dbh->prepare(
        'UPDATE `dialect_map_layers` SET `name` = ?, `visible` = ?, `opacity` = ?, `blend_mode` = ?,
            `has_mask` = ?, `mask_default` = ?, `note` = ?, `style_json` = ?, `parent_id` = ?,
            `position` = ?, `content_json` = ?, `changed_seq` = ? WHERE `id` = ?'
    )->execute([
        $p['name'], $p['visible'], $p['opacity'], $p['blend_mode'], $p['has_mask'], $p['mask_default'],
        $p['note'], $p['style'], $parentId, $p['position'],
        isset($checkpoint['labels']) ? json_encode($checkpoint['labels'], JSON_UNESCAPED_UNICODE) : null,
        $seq, $layerId,
    ]);
    return dialectMapLayerRow($dbh, $layerId);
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
        $dbh->beginTransaction();
        $id = (int)($body['revision_id'] ?? 0);
        $stmt = $dbh->prepare('SELECT `id` FROM `dialect_map_revisions` WHERE `id` = ? FOR UPDATE');
        $stmt->execute([$id]);
        if (!$stmt->fetchColumn()) outputJson(['error' => 'Revision not found'], 404);
        $important = !empty($body['important']) ? 1 : 0;
        $dbh->prepare('UPDATE `dialect_map_revisions` SET `important` = ?, `open` = IF(? = 1, 0, `open`) WHERE `id` = ?')
            ->execute([$important, $important, $id]);
        $dbh->commit();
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
        $seq = dialectMapBeginChange($dbh);
        $row = dialectMapHistoryRevision($dbh, (int)($body['revision_id'] ?? 0));
        if ($row['kind'] !== 'delete' || $row['layer_deleted_at'] === null) {
            outputJson(['error' => 'Not a deletion of a currently deleted layer'], 400);
        }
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
        $position = (int)dialectMapLayerRow($dbh, $layerId)['position'];
        dialectMapLayersPlace($dbh, $layerId, $parentId === null ? null : (int)$parentId,
            intdiv($position, 10) - 1, $seq, $userId, null);
        // Tile rows must be re-announced to clients that dropped the layer.
        $dbh->prepare('UPDATE `dialect_map_tiles` SET `changed_seq` = ? WHERE `layer_id` = ?')->execute([$seq, $layerId]);
        dialectMapCreateRevision($dbh, $layerId, $userId, null, 'undelete', null, null,
            dialectMapLayerCheckpoint(dialectMapLayerRow($dbh, $layerId)));
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
    }

    if ($action === 'revert' || $action === 'restore_to') {
        $sessionKey = dialectMapSessionKey($body['session_key'] ?? null);
        $revId = (int)($body['revision_id'] ?? 0);
        $seq = dialectMapBeginChange($dbh);
        // The same change clock also protects history from being compacted mid-read.
        $row = dialectMapHistoryRevision($dbh, $revId);
        $layer = dialectMapLayerRow($dbh, (int)$row['layer_id'], true);
        $layerId = (int)$layer['id'];
        dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey);
        if ($action === 'restore_to' && $row['kind'] === 'delete') {
            outputJson(['error' => 'Choose a revision when the layer was present'], 409);
        }
        $before = dialectMapLayerCheckpoint($layer);
        $after = $before;
        $byPlane = [0 => [], 1 => []];
        $result = ['ok' => true, 'skipped' => [], 'skipped_fields' => [], 'skipped_labels' => [], 'changed' => 0];

        if ($action === 'revert') {
            $message = '撤銷 #' . $revId;
            $oldProps = dialectMapRevisionPart($row, 'before', 'props') ?? [];
            $newProps = dialectMapRevisionPart($row, 'after', 'props') ?? [];
            foreach ($oldProps as $key => $value) {
                if (!array_key_exists($key, $before['props']) || !array_key_exists($key, $newProps) || $value === $newProps[$key]) continue;
                if ($before['props'][$key] === $newProps[$key]) $after['props'][$key] = $value;
                else $result['skipped_fields'][] = $key;
            }
            $oldLabels = dialectMapRevisionPart($row, 'before', 'labels');
            $newLabels = dialectMapRevisionPart($row, 'after', 'labels');
            if (isset($before['labels']) && $oldLabels !== null && $newLabels !== null) {
                $after['labels'] = dialectMapRevertLabels($before['labels'], $oldLabels, $newLabels, $result['skipped_labels']);
            }
            $stmt = $dbh->prepare(
                "SELECT h.plane, h.x, h.y, h.old_hash, h.new_hash, NULLIF(t.hash, '')
                 FROM dialect_map_tile_history AS h
                 LEFT JOIN dialect_map_tiles AS t ON t.layer_id = h.layer_id
                     AND t.plane = h.plane AND t.z = 0 AND t.x = h.x AND t.y = h.y
                 WHERE h.revision_id = ?"
            );
            $stmt->execute([$revId]);
            foreach ($stmt->fetchAll(PDO::FETCH_NUM) as [$plane, $x, $y, $old, $new, $current]) {
                if ($current !== $new) {
                    $result['skipped'][] = [(int)$plane, (int)$x, (int)$y];
                } else {
                    $byPlane[(int)$plane][] = [(int)$x, (int)$y, $old];
                }
            }
            // An older draft's mask-clear record had no accompanying props.
            if ($row['kind'] === 'mask-clear' && !$oldProps && $byPlane[1] && !$before['props']['has_mask']) {
                $after['props']['has_mask'] = 1;
            }
        } else {
            $message = '回到 #' . $revId . ' 之後的狀態';
            $historical = dialectMapHistoryPartAt($dbh, $layerId, $revId, 'props');
            if ($historical !== null) $after['props'] = array_replace($before['props'], $historical);
            if (isset($before['labels'])) {
                $after['labels'] = dialectMapHistoryPartAt($dbh, $layerId, $revId, 'labels') ?? $before['labels'];
            }
            foreach (dialectMapHistoryChangedTiles($dbh, $layerId, $revId) as [$plane, $x, $y, $hash, $current]) {
                if ($current !== $hash) {
                    $byPlane[(int)$plane][] = [(int)$x, (int)$y, $hash];
                }
            }
        }

        if ($action === 'revert' && $before['props']['has_mask'] && !$after['props']['has_mask']) {
            // Disabling a mask would hide newer mask edits that survived the inverse.
            $remaining = [];
            foreach (dialectMapLayerTiles($dbh, $layerId, 1) as $tile) $remaining[$tile['x'] . ',' . $tile['y']] = true;
            foreach ($byPlane[1] as [$x, $y, $hash]) {
                if ($hash === null) unset($remaining["{$x},{$y}"]);
                else $remaining["{$x},{$y}"] = true;
            }
            if ($remaining) {
                $after['props']['has_mask'] = $before['props']['has_mask'];
                $after['props']['mask_default'] = $before['props']['mask_default'];
                $result['skipped_fields'][] = 'has_mask';
            }
        }

        if ($before === $after && !$byPlane[0] && !$byPlane[1]) {
            $dbh->rollBack();
            outputJson($result);
        }
        dialectMapCloseOpenRevisions($dbh, $layerId, $sessionKey);
        $updated = dialectMapHistoryWriteLayer($dbh, $layerId, $after, $before['props'], $seq, $userId, $sessionKey);
        $after = dialectMapLayerCheckpoint($updated);
        $kind = $action === 'revert' ? 'revert' : 'restore';
        $id = dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, $kind, $message, $before, $after);
        foreach ($byPlane as $plane => $changes) {
            if ($changes) $result['changed'] += dialectMapApplyTiles($dbh, $updated, $plane, $changes, $id, $seq);
        }
        if ($before['props']['mask_default'] !== $after['props']['mask_default']) {
            $tiles = dialectMapLayerTiles($dbh, $layerId, 1);
            dialectMapRebuildPyramid($dbh, $updated, 1, array_map(fn($t) => [(int)$t['x'], (int)$t['y']], $tiles), $seq);
        }
        $dbh->commit();
        outputJson($result + ['seq' => $seq, 'revision_id' => $id]);
    }

    outputJson(['error' => 'Unknown action'], 400);
} catch (Throwable $error) {
    if ($dbh->inTransaction()) {
        $dbh->rollBack();
    }
    error_log('dialect-map/history: ' . $error->getMessage());
    outputJson(['error' => 'History operation failed'], 500);
}
