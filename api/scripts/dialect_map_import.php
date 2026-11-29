<?php
/**
 * Import a bundle produced by frontend/scripts/dialect-map/prepare_import.py
 * into an empty dialect map. Prints the plan by default.
 *
 * Usage:
 *   php api/scripts/dialect_map_import.php --bundle=/path/to/bundle
 *   php api/scripts/dialect_map_import.php --bundle=/path/to/bundle --apply
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require_once __DIR__ . '/../core/db.php';
require_once __DIR__ . '/../core/helpers.php';
require_once __DIR__ . '/../core/DialectMap.php';

ini_set('memory_limit', '512M');
$apply = in_array('--apply', $argv, true);
$bundle = null;
foreach ($argv as $arg) {
    if (strpos($arg, '--bundle=') === 0) {
        $bundle = rtrim(substr($arg, 9), '/\\');
    }
}
if (!$bundle || !is_file("{$bundle}/manifest.json")) {
    fwrite(STDERR, "Missing --bundle=<dir> containing manifest.json\n");
    exit(1);
}
$manifest = json_decode(file_get_contents("{$bundle}/manifest.json"), true);
if (!is_array($manifest) || empty($manifest['layers'])) {
    fwrite(STDERR, "Invalid manifest\n");
    exit(1);
}
if ((int)$manifest['tile'] !== DIALECT_MAP_TILE || (int)$manifest['tiles_x'] !== dialectMapTilesX(0)) {
    fwrite(STDERR, "Bundle grid does not match the canvas\n");
    exit(1);
}

$existing = (int)$dbh->query('SELECT COUNT(*) FROM `dialect_map_layers` WHERE `deleted_at` IS NULL')->fetchColumn();
echo 'Mode: ' . ($apply ? 'apply' : 'dry-run') . PHP_EOL;
if ($existing > 0) {
    fwrite(STDERR, "The dialect map already has {$existing} layer(s); import only runs on an empty map.\n");
    exit(1);
}

function dialectMapImportPlan(array $entries, $depth = 0) {
    foreach ($entries as $e) {
        printf("%s%s [%s] %s tiles, %s mask tiles, %s labels\n", str_repeat('  ', $depth), $e['name'], $e['kind'],
            count($e['tiles'] ?? []), count($e['mask_tiles'] ?? []), count($e['content'] ?? []));
        dialectMapImportPlan($e['children'] ?? [], $depth + 1);
    }
}

// Manifest lists siblings bottom-first; the top-level list is [paint group, label layers...].
dialectMapImportPlan($manifest['layers']);
if (!$apply) {
    echo "Re-run with --apply to import.\n";
    exit(0);
}

$message = '從 ' . ($manifest['source'] ?? 'XCF') . ' 匯入';

function dialectMapImportEntry(PDO $dbh, array $e, $parentId, $position, $bundle, $message) {
    $seq = dialectMapNextSeq($dbh);
    $dbh->prepare(
        'INSERT INTO `dialect_map_layers`
            (`parent_id`, `position`, `kind`, `name`, `visible`, `opacity`, `blend_mode`, `has_mask`, `mask_default`,
             `content_json`, `note`, `changed_seq`)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )->execute([
        $parentId, $position, $e['kind'], $e['name'], !empty($e['visible']) ? 1 : 0,
        (int)round(($e['opacity'] ?? 1) * 1000),
        in_array($e['blend_mode'] ?? 'normal', DIALECT_MAP_BLEND_MODES, true) ? $e['blend_mode'] : 'normal',
        !empty($e['has_mask']) ? 1 : 0, (int)($e['mask_default'] ?? 1),
        $e['kind'] === 'labels' ? json_encode(dialectMapCleanLabels($e['content'] ?? []), JSON_UNESCAPED_UNICODE) : null,
        $e['note'] ?? null, $seq,
    ]);
    $layerId = (int)$dbh->lastInsertId();
    $layer = dialectMapLayerRow($dbh, $layerId);
    $revision = dialectMapCreateRevision($dbh, $layerId, null, null, 'import', $message, null, dialectMapLayerCheckpoint($layer));
    $dbh->prepare('UPDATE `dialect_map_revisions` SET `important` = 1 WHERE `id` = ?')->execute([$revision]);
    foreach ([0 => 'tiles', 1 => 'mask_tiles'] as $plane => $field) {
        $changes = [];
        foreach ($e[$field] ?? [] as [$x, $y]) {
            $bytes = file_get_contents("{$bundle}/tiles/{$e['key']}/{$plane}/{$x}_{$y}.png");
            if (!dialectMapValidTilePng($bytes)) {
                throw new RuntimeException("Bad tile {$e['key']}/{$plane}/{$x}_{$y}");
            }
            $changes[] = [(int)$x, (int)$y, dialectMapPutBlob($bytes)];
        }
        if ($changes) {
            dialectMapApplyTiles($dbh, $layer, $plane, $changes, $revision, $seq);
        }
    }
    echo "  imported {$e['name']} (#{$layerId})\n";
    foreach (array_values($e['children'] ?? []) as $i => $child) {
        dialectMapImportEntry($dbh, $child, $layerId, ($i + 1) * 10, $bundle, $message);
    }
}

try {
    $dbh->beginTransaction();
    dialectMapClock($dbh, 'changes', true);
    if ((int)$dbh->query('SELECT COUNT(*) FROM `dialect_map_layers` WHERE `deleted_at` IS NULL')->fetchColumn() > 0) {
        throw new RuntimeException('The dialect map is no longer empty');
    }
    foreach (array_values($manifest['layers']) as $i => $entry) {
        dialectMapImportEntry($dbh, $entry, null, ($i + 1) * 10, $bundle, $message);
    }
    $dbh->commit();
    echo "Done.\n";
} catch (Throwable $error) {
    if ($dbh->inTransaction()) {
        $dbh->rollBack();
    }
    fwrite(STDERR, 'Import failed: ' . $error->getMessage() . PHP_EOL);
    exit(1);
}
