<?php
/**
 * POST /api/v1.0/dialect-map/layers
 *   { action: create, kind, name, parent_id?, index?, session_key }
 *   { action: update, layer_id, session_key, props: {name, visible, opacity, blend_mode,
 *     has_mask, mask_default, note, content}, message? }
 *   { action: move, layer_id, session_key, parent_id, index }   (index 0 = bottom)
 *   { action: delete, layer_id, session_key }
 *   { action: duplicate, layer_id, session_key }   copies props, labels and tile pointers (no lock needed)
 *
 * Every change except create needs the caller's lock on that layer.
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
function dialectMapLayersPlace(PDO $dbh, $layerId, $parentId, $index, $seq) {
    $ids = dialectMapLayersSiblings($dbh, $parentId, $layerId);
    $index = $index === null ? count($ids) : max(0, min(count($ids), (int)$index));
    array_splice($ids, $index, 0, [(int)$layerId]);
    $update = $dbh->prepare(
        'UPDATE `dialect_map_layers` SET `parent_id` = ?, `position` = ?, `changed_seq` = ? WHERE `id` = ?'
    );
    foreach ($ids as $i => $id) {
        $update->execute([$parentId, ($i + 1) * 10, $seq, $id]);
    }
}

function dialectMapLayersParent(PDO $dbh, $parentId, $movingId = 0) {
    if ($parentId === null || $parentId === '' || (int)$parentId === 0) {
        return null;
    }
    $parent = dialectMapLayerRow($dbh, (int)$parentId);
    if ($parent['kind'] !== 'group') {
        outputJson(['error' => 'Parent must be a group'], 400);
    }
    // Refuse to move a group into its own subtree.
    for ($p = $parent; $movingId && $p; ) {
        if ((int)$p['id'] === (int)$movingId) {
            outputJson(['error' => 'Cannot move a group into itself'], 400);
        }
        if ($p['parent_id'] === null) {
            break;
        }
        $stmt = $dbh->prepare('SELECT * FROM `dialect_map_layers` WHERE `id` = ?');
        $stmt->execute([(int)$p['parent_id']]);
        $p = $stmt->fetch(PDO::FETCH_ASSOC);
    }
    return (int)$parent['id'];
}

try {
    if ($action === 'create') {
        $kind = (string)($body['kind'] ?? '');
        $name = trim((string)($body['name'] ?? ''));
        if (!in_array($kind, ['group', 'paint', 'doubt', 'labels'], true) || $name === '' || mb_strlen($name) > 255) {
            outputJson(['error' => 'Invalid kind or name'], 400);
        }
        $dbh->beginTransaction();
        $parentId = dialectMapLayersParent($dbh, $body['parent_id'] ?? null);
        $seq = dialectMapNextSeq($dbh);
        $dbh->prepare(
            'INSERT INTO `dialect_map_layers` (`kind`, `name`, `blend_mode`, `content_json`, `created_by`, `changed_seq`)
             VALUES (?, ?, ?, ?, ?, ?)'
        )->execute([$kind, $name, $kind === 'group' ? 'pass-through' : 'normal', $kind === 'labels' ? '[]' : null, $userId, $seq]);
        $layerId = (int)$dbh->lastInsertId();
        dialectMapLayersPlace($dbh, $layerId, $parentId, $body['index'] ?? null, $seq);
        dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'create', null, null, ['name' => $name, 'kind' => $kind]);
        $dbh->prepare(
            'INSERT INTO `dialect_map_locks` (`layer_id`, `user_id`, `session_key`, `acquired_at`, `heartbeat_at`, `activity_at`)
             VALUES (?, ?, ?, NOW(), NOW(), NOW())'
        )->execute([$layerId, $userId, $sessionKey]);
        $dbh->commit();
        outputJson(['ok' => true, 'layer' => dialectMapLayerOut(dialectMapLayerRow($dbh, $layerId)), 'seq' => $seq]);
    }

    if ($action === 'duplicate') {
        $dbh->beginTransaction();
        $src = dialectMapLayerRow($dbh, (int)($body['layer_id'] ?? 0));
        if ($src['kind'] === 'group') {
            outputJson(['error' => 'Groups cannot be duplicated'], 400);
        }
        $seq = dialectMapNextSeq($dbh);
        $name = mb_substr($src['name'] . ' 副本', 0, 255);
        $dbh->prepare(
            'INSERT INTO `dialect_map_layers` (`parent_id`, `kind`, `name`, `visible`, `opacity`, `blend_mode`, `has_mask`, `mask_default`,
                `content_json`, `style_json`, `note`, `created_by`, `changed_seq`)
             SELECT `parent_id`, `kind`, ?, `visible`, `opacity`, `blend_mode`, `has_mask`, `mask_default`,
                `content_json`, `style_json`, `note`, ?, ? FROM `dialect_map_layers` WHERE `id` = ?'
        )->execute([$name, $userId, $seq, (int)$src['id']]);
        $layerId = (int)$dbh->lastInsertId();
        // Tiles are content addressed: copying the pointers copies the pixels.
        $dbh->prepare(
            "INSERT INTO `dialect_map_tiles` (`layer_id`, `plane`, `z`, `x`, `y`, `hash`, `changed_seq`)
             SELECT ?, `plane`, `z`, `x`, `y`, `hash`, ? FROM `dialect_map_tiles` WHERE `layer_id` = ? AND `hash` <> ''"
        )->execute([$layerId, $seq, (int)$src['id']]);
        // Directly above the source.
        $siblings = dialectMapLayersSiblings($dbh, $src['parent_id'] === null ? null : (int)$src['parent_id'], $layerId);
        $index = array_search((int)$src['id'], $siblings, true);
        dialectMapLayersPlace($dbh, $layerId, $src['parent_id'] === null ? null : (int)$src['parent_id'], $index === false ? null : $index + 1, $seq);
        dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'create', '複製自「' . $src['name'] . '」', null,
            ['name' => $name, 'kind' => $src['kind'], 'copied_from' => (int)$src['id']]);
        $dbh->prepare(
            'INSERT INTO `dialect_map_locks` (`layer_id`, `user_id`, `session_key`, `acquired_at`, `heartbeat_at`, `activity_at`)
             VALUES (?, ?, ?, NOW(), NOW(), NOW())'
        )->execute([$layerId, $userId, $sessionKey]);
        $dbh->commit();
        outputJson(['ok' => true, 'layer' => dialectMapLayerOut(dialectMapLayerRow($dbh, $layerId)), 'seq' => $seq]);
    }

    $layerId = (int)($body['layer_id'] ?? 0);
    $dbh->beginTransaction();
    $layer = dialectMapLayerRow($dbh, $layerId, true);
    dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey);
    $before = dialectMapLayerProps($layer);

    if ($action === 'update') {
        $props = is_array($body['props'] ?? null) ? $body['props'] : [];
        $set = [];
        $args = [];
        if (array_key_exists('name', $props)) {
            $name = trim((string)$props['name']);
            if ($name === '' || mb_strlen($name) > 255) {
                outputJson(['error' => 'Invalid name'], 400);
            }
            $set[] = '`name` = ?';
            $args[] = $name;
        }
        if (array_key_exists('visible', $props)) {
            $set[] = '`visible` = ?';
            $args[] = $props['visible'] ? 1 : 0;
        }
        if (array_key_exists('opacity', $props)) {
            $set[] = '`opacity` = ?';
            $args[] = (int)round(max(0, min(1, (float)$props['opacity'])) * 1000);
        }
        if (array_key_exists('blend_mode', $props)) {
            $mode = (string)$props['blend_mode'];
            if (!in_array($mode, DIALECT_MAP_BLEND_MODES, true) || ($mode === 'pass-through' && $layer['kind'] !== 'group')) {
                outputJson(['error' => 'Invalid blend mode'], 400);
            }
            $set[] = '`blend_mode` = ?';
            $args[] = $mode;
        }
        if (array_key_exists('note', $props)) {
            $set[] = '`note` = ?';
            $args[] = mb_substr((string)$props['note'], 0, 5000);
        }
        if (array_key_exists('style', $props)) {
            if (!in_array($layer['kind'], ['paint', 'doubt'], true)) {
                outputJson(['error' => 'Only paint layers have a style'], 400);
            }
            $set[] = '`style_json` = ?';
            $args[] = dialectMapCleanStyle($props['style']);
        }
        $clearMask = false;
        if (array_key_exists('has_mask', $props)) {
            $hasMask = $props['has_mask'] ? 1 : 0;
            if ($layer['kind'] === 'labels' && $hasMask) {
                outputJson(['error' => 'Label layers cannot have masks'], 400);
            }
            $clearMask = !$hasMask && (int)$layer['has_mask'] === 1;
            $set[] = '`has_mask` = ?';
            $args[] = $hasMask;
            if ($hasMask && !(int)$layer['has_mask']) {
                $set[] = '`mask_default` = ?';
                $args[] = (int)($props['mask_default'] ?? 1) ? 1 : 0;
            }
        }
        $labelsBefore = null;
        $labelsAfter = null;
        if (array_key_exists('content', $props)) {
            if ($layer['kind'] !== 'labels') {
                outputJson(['error' => 'Only label layers have content'], 400);
            }
            $labelsBefore = json_decode($layer['content_json'] ?: '[]', true) ?: [];
            $labelsAfter = dialectMapCleanLabels($props['content']);
            $set[] = '`content_json` = ?';
            $args[] = json_encode($labelsAfter, JSON_UNESCAPED_UNICODE);
        }
        if (!$set) {
            $dbh->rollBack();
            outputJson(['ok' => true, 'layer' => dialectMapLayerOut($layer)]);
        }
        $seq = dialectMapNextSeq($dbh);
        $set[] = '`changed_seq` = ?';
        $args[] = $seq;
        $args[] = $layerId;
        $dbh->prepare('UPDATE `dialect_map_layers` SET ' . implode(', ', $set) . ' WHERE `id` = ?')->execute($args);
        $after = dialectMapLayerRow($dbh, $layerId);
        $message = isset($body['message']) ? (string)$body['message'] : null;
        if ($labelsAfter !== null) {
            dialectMapMetaRevision($dbh, $layerId, $userId, $sessionKey, 'labels', $labelsBefore, $labelsAfter, $message);
        }
        if (dialectMapLayerProps($after) !== $before) {
            dialectMapMetaRevision($dbh, $layerId, $userId, $sessionKey, 'meta', $before, dialectMapLayerProps($after), $message);
        }
        if ($clearMask) {
            $tiles = dialectMapLayerTiles($dbh, $layerId, 1);
            if ($tiles) {
                $rev = dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'mask-clear', '刪除蒙版');
                dialectMapApplyTiles($dbh, $after, 1, array_map(fn($t) => [(int)$t['x'], (int)$t['y'], null], $tiles), $rev, $seq);
            }
        }
        $dbh->commit();
        outputJson(['ok' => true, 'layer' => dialectMapLayerOut(dialectMapLayerRow($dbh, $layerId)), 'seq' => $seq]);
    }

    if ($action === 'move') {
        $parentId = dialectMapLayersParent($dbh, $body['parent_id'] ?? null, $layerId);
        $seq = dialectMapNextSeq($dbh);
        if ($layer['parent_id'] !== null && (int)$layer['parent_id'] !== (int)$parentId) {
            // Close the gap in the old parent.
            $old = dialectMapLayersSiblings($dbh, (int)$layer['parent_id'], $layerId);
            foreach ($old as $i => $id) {
                $dbh->prepare('UPDATE `dialect_map_layers` SET `position` = ?, `changed_seq` = ? WHERE `id` = ?')
                    ->execute([($i + 1) * 10, $seq, $id]);
            }
        }
        dialectMapLayersPlace($dbh, $layerId, $parentId, $body['index'] ?? null, $seq);
        $after = dialectMapLayerProps(dialectMapLayerRow($dbh, $layerId));
        dialectMapMetaRevision($dbh, $layerId, $userId, $sessionKey, 'meta', $before, $after);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
    }

    if ($action === 'delete') {
        if ($layer['kind'] === 'group' && dialectMapLayersSiblings($dbh, $layerId)) {
            outputJson(['error' => 'Group is not empty'], 400);
        }
        $seq = dialectMapNextSeq($dbh);
        $dbh->prepare('UPDATE `dialect_map_layers` SET `deleted_at` = NOW(), `deleted_by` = ?, `changed_seq` = ? WHERE `id` = ?')
            ->execute([$userId, $seq, $layerId]);
        $dbh->prepare('DELETE FROM `dialect_map_locks` WHERE `layer_id` = ?')->execute([$layerId]);
        dialectMapCloseOpenRevisions($dbh, $layerId);
        dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'delete', null, $before, null);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
    }

    $dbh->rollBack();
    outputJson(['error' => 'Unknown action'], 400);
} catch (Throwable $error) {
    if ($dbh->inTransaction()) {
        $dbh->rollBack();
    }
    error_log('dialect-map/layers: ' . $error->getMessage());
    outputJson(['error' => 'Layer operation failed'], 500);
}
