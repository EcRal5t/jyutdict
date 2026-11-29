<?php
/**
 * POST /api/v1.0/dialect-map/layers
 *   { action: create, kind, name, parent_id?, index?, session_key }
 *   { action: update, layer_id, session_key, props: {name, visible, opacity, blend_mode,
 *     has_mask, mask_default, note, content}, message? }
 *   { action: move, layer_id, session_key, parent_id, index }   (index 0 = bottom)
 *   { action: delete, layer_id, session_key }
 *   { action: duplicate, layer_id, session_key }   copies props, labels and tile pointers (no lock needed)
 *   { action: merge, layer_id, source_id, target_seq, source_seq, session_key, tiles }
 *
 * Updates, moves, deletions and merges require the affected layers' edit locks.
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

try {
    if ($action === 'create') {
        $kind = (string)($body['kind'] ?? '');
        $name = trim((string)($body['name'] ?? ''));
        if (!in_array($kind, ['group', 'paint', 'doubt', 'labels'], true) || $name === '' || mb_strlen($name) > 255) {
            outputJson(['error' => 'Invalid kind or name'], 400);
        }
        $seq = dialectMapBeginChange($dbh);
        $parentId = dialectMapLayerParent($dbh, $body['parent_id'] ?? null);
        $dbh->prepare(
            'INSERT INTO `dialect_map_layers` (`kind`, `name`, `blend_mode`, `content_json`, `created_by`, `changed_seq`)
             VALUES (?, ?, ?, ?, ?, ?)'
        )->execute([$kind, $name, $kind === 'group' ? 'pass-through' : 'normal', $kind === 'labels' ? '[]' : null, $userId, $seq]);
        $layerId = (int)$dbh->lastInsertId();
        dialectMapLayersPlace($dbh, $layerId, $parentId, $body['index'] ?? null, $seq, $userId, $sessionKey);
        dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'create', null, null,
            dialectMapLayerCheckpoint(dialectMapLayerRow($dbh, $layerId)));
        $dbh->prepare(
            'INSERT INTO `dialect_map_locks` (`layer_id`, `user_id`, `session_key`, `acquired_at`, `heartbeat_at`, `activity_at`)
             VALUES (?, ?, ?, NOW(), NOW(), NOW())'
        )->execute([$layerId, $userId, $sessionKey]);
        dialectMapNextSeq($dbh, 'locks');
        $dbh->commit();
        outputJson(['ok' => true, 'layer' => dialectMapLayerOut(dialectMapLayerRow($dbh, $layerId)), 'seq' => $seq]);
    }

    if ($action === 'duplicate') {
        $seq = dialectMapBeginChange($dbh);
        $src = dialectMapLayerRow($dbh, (int)($body['layer_id'] ?? 0));
        if ($src['kind'] === 'group') {
            outputJson(['error' => 'Groups cannot be duplicated'], 400);
        }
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
        dialectMapLayersPlace($dbh, $layerId, $src['parent_id'] === null ? null : (int)$src['parent_id'],
            $index === false ? null : $index + 1, $seq, $userId, $sessionKey);
        dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'create', '複製自「' . $src['name'] . '」', null,
            dialectMapLayerCheckpoint(dialectMapLayerRow($dbh, $layerId)) + ['copied_from' => (int)$src['id']]);
        $dbh->prepare(
            'INSERT INTO `dialect_map_locks` (`layer_id`, `user_id`, `session_key`, `acquired_at`, `heartbeat_at`, `activity_at`)
             VALUES (?, ?, ?, NOW(), NOW(), NOW())'
        )->execute([$layerId, $userId, $sessionKey]);
        dialectMapNextSeq($dbh, 'locks');
        $dbh->commit();
        outputJson(['ok' => true, 'layer' => dialectMapLayerOut(dialectMapLayerRow($dbh, $layerId)), 'seq' => $seq]);
    }

    $layerId = (int)($body['layer_id'] ?? 0);
    if ($action === 'merge') {
        $blobLock = dialectMapBlobLock(LOCK_SH);
        $sourceId = (int)($body['source_id'] ?? 0);
        $tiles = $body['tiles'] ?? null;
        if ($sourceId === $layerId || !is_array($tiles) || count($tiles) > dialectMapTilesX() * dialectMapTilesY()) {
            outputJson(['error' => 'Invalid merge'], 400);
        }
        dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey, false);
        dialectMapRequireLock($dbh, $sourceId, $userId, $sessionKey, false);
        dialectMapBeginSnapshot($dbh);
        $layer = dialectMapLayerRow($dbh, $layerId);
        $source = dialectMapLayerRow($dbh, $sourceId);
        if ((int)$source['changed_seq'] !== ($body['source_seq'] ?? null) ||
            (int)$layer['changed_seq'] !== ($body['target_seq'] ?? null)) {
            outputJson(['error' => 'Layers changed during merge', 'code' => 'STALE_MERGE'], 409);
        }
        $parent = $source['parent_id'] === null ? null : (int)$source['parent_id'];
        $siblings = dialectMapLayersSiblings($dbh, $parent);
        $index = array_search($sourceId, $siblings, true);
        $sourceStyle = json_decode((string)$source['style_json'], true);
        $targetStyle = json_decode((string)$layer['style_json'], true);
        if ($index === false || $index === 0 || $siblings[$index - 1] !== $layerId ||
            $source['kind'] !== 'paint' || $layer['kind'] !== 'paint' || !$source['visible'] || !$layer['visible'] ||
            $source['blend_mode'] !== 'normal' || $layer['blend_mode'] !== 'normal' ||
            !empty($sourceStyle['hatch']) || !empty($targetStyle['hatch']) || $layer['has_mask'] || (int)$layer['opacity'] !== 1000) {
            outputJson(['error' => 'This merge cannot preserve the layers’ appearance', 'code' => 'UNSAFE_MERGE'], 409);
        }
        $changes = [];
        foreach ($tiles as $tile) {
            if (!is_array($tile) || !array_is_list($tile) || count($tile) !== 3) {
                outputJson(['error' => 'Invalid merge tile'], 400);
            }
            [$x, $y, $hash] = $tile;
            if (!is_int($x) || !is_int($y) || $x < 0 || $x >= dialectMapTilesX() ||
                $y < 0 || $y >= dialectMapTilesY() || isset($changes["{$x},{$y}"]) ||
                ($hash !== null && (!dialectMapIsHash($hash) || !dialectMapValidTilePng(dialectMapReadBlob($hash))))) {
                outputJson(['error' => 'Invalid merge tile'], 400);
            }
            $changes["{$x},{$y}"] = [$x, $y, $hash];
        }
        $pyramid = dialectMapPrepareTileChanges($dbh, $layer, 0, $changes);
        $dbh->commit();

        $seq = dialectMapBeginChange($dbh);
        $targetNow = dialectMapLayerRow($dbh, $layerId, true);
        $sourceNow = dialectMapLayerRow($dbh, $sourceId, true);
        dialectMapRequireLock($dbh, $layerId, $userId, $sessionKey);
        dialectMapRequireLock($dbh, $sourceId, $userId, $sessionKey);
        if ($sourceNow['changed_seq'] !== $source['changed_seq'] || $targetNow['changed_seq'] !== $layer['changed_seq']) {
            outputJson(['error' => 'Layers changed during merge', 'code' => 'STALE_MERGE'], 409);
        }
        $changed = 0;
        if ($changes) {
            dialectMapCloseOpenRevisions($dbh, $layerId);
            $revision = dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'paint',
                mb_substr('合併「' . $source['name'] . '」', 0, 500));
            $changed = dialectMapApplyTiles($dbh, $layer, 0, array_values($changes), $revision, $seq, $pyramid);
            dialectMapTouchLayer($dbh, $layerId, $seq);
        }
        dialectMapDeleteLayer($dbh, $source, $userId, $sessionKey, $seq);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq, 'changed' => $changed]);
    }

    $seq = dialectMapBeginChange($dbh);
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
            $encodedBefore = json_encode($labelsBefore, JSON_UNESCAPED_UNICODE);
            $encodedAfter = json_encode($labelsAfter, JSON_UNESCAPED_UNICODE);
            $contentChanged = $encodedBefore !== $encodedAfter;
            if ($contentChanged && array_key_exists('base_content', $body) &&
                $encodedBefore !== json_encode(dialectMapCleanLabels($body['base_content']), JSON_UNESCAPED_UNICODE)) {
                outputJson(['error' => 'Labels changed on the server', 'code' => 'STALE_LABELS'], 409);
            }
            if ($contentChanged) {
                $set[] = '`content_json` = ?';
                $args[] = $encodedAfter;
            } else {
                $labelsAfter = null;
            }
        }
        if (!$set) {
            $dbh->rollBack();
            outputJson(['ok' => true, 'layer' => dialectMapLayerOut($layer)]);
        }
        $set[] = '`changed_seq` = ?';
        $args[] = $seq;
        $args[] = $layerId;
        $dbh->prepare('UPDATE `dialect_map_layers` SET ' . implode(', ', $set) . ' WHERE `id` = ?')->execute($args);
        $after = dialectMapLayerRow($dbh, $layerId);
        $message = isset($body['message']) ? (string)$body['message'] : null;
        if ($labelsAfter !== null) {
            dialectMapMetaRevision($dbh, $layerId, $userId, $sessionKey, 'labels', $labelsBefore, $labelsAfter, $message);
        }
        if ($clearMask) {
            $rev = dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'mask-clear', '刪除蒙版',
                dialectMapLayerCheckpoint($layer), dialectMapLayerCheckpoint($after));
            $tiles = dialectMapLayerTiles($dbh, $layerId, 1);
            dialectMapApplyTiles($dbh, $after, 1, array_map(fn($t) => [(int)$t['x'], (int)$t['y'], null], $tiles), $rev, $seq);
        } elseif (dialectMapLayerProps($after) !== $before) {
            dialectMapMetaRevision($dbh, $layerId, $userId, $sessionKey, 'meta', $before, dialectMapLayerProps($after), $message);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'layer' => dialectMapLayerOut(dialectMapLayerRow($dbh, $layerId)), 'seq' => $seq]);
    }

    if ($action === 'move') {
        $parentId = dialectMapLayerParent($dbh, $body['parent_id'] ?? null, $layerId);
        if ($before['parent_id'] !== $parentId) {
            $old = dialectMapLayersSiblings($dbh, $before['parent_id'], $layerId);
            dialectMapLayersOrder($dbh, $old, $before['parent_id'], $layerId, $seq, $userId, $sessionKey);
        }
        dialectMapLayersPlace($dbh, $layerId, $parentId, $body['index'] ?? null, $seq, $userId, $sessionKey);
        $after = dialectMapLayerProps(dialectMapLayerRow($dbh, $layerId));
        dialectMapCreateRevision($dbh, $layerId, $userId, $sessionKey, 'meta', '移動圖層', $before, $after);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
    }

    if ($action === 'delete') {
        if ($layer['kind'] === 'group' && dialectMapLayersSiblings($dbh, $layerId)) {
            outputJson(['error' => 'Group is not empty'], 400);
        }
        dialectMapDeleteLayer($dbh, $layer, $userId, $sessionKey, $seq);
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
