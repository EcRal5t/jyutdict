<?php
/**
 * Dialect map housekeeping. Prints the plan by default.
 *
 * 1. History compaction: unimportant, closed paint/meta/labels revisions older
 *    than N days are merged in consecutive runs within a layer, kind and day.
 *    Important revisions, structural revisions (create/delete/import/revert/
 *    restore/...) and anything within N days are kept as they are.
 * 2. Blob GC: tile/composite PNGs and composite previews
 *    with no current reference and older than one day are deleted.
 * 3. Abandoned composite uploads older than one hour are removed.
 *
 * Usage:
 *   php api/scripts/dialect_map_maintenance.php [--older-than-days=30]
 *   php api/scripts/dialect_map_maintenance.php [--older-than-days=30] --apply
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
$days = 30;
foreach ($argv as $arg) {
    if (preg_match('/^--older-than-days=(\d+)$/', $arg, $m)) {
        $days = max(1, (int)$m[1]);
    }
}
echo 'Mode: ' . ($apply ? 'apply' : 'dry-run') . ", compact history older than {$days} days" . PHP_EOL;

// ---------------------------------------------------------------------------
// 1. History compaction
// ---------------------------------------------------------------------------

if ($apply) {
    $dbh->beginTransaction();
    dialectMapClock($dbh, 'changes', true);
}
$stmt = $dbh->prepare(
    "SELECT *, DATE(`created_at`) AS `day`, `created_at` < NOW() - INTERVAL ? DAY AS `old`
     FROM `dialect_map_revisions` ORDER BY `layer_id`, `id`" . ($apply ? ' FOR UPDATE' : '')
);
$stmt->execute([$days]);
$buckets = [];
$run = [];
$runKey = null;
while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
    $eligible = $row['old'] && !$row['important'] && !$row['open'] &&
        in_array($row['kind'], ['paint', 'meta', 'labels'], true);
    if ($eligible && $row['kind'] === 'meta') {
        $before = json_decode((string)$row['meta_before'], true) ?: [];
        $after = json_decode((string)$row['meta_after'], true) ?: [];
        foreach (['parent_id', 'position', 'has_mask', 'mask_default'] as $field) {
            if (($before[$field] ?? null) !== ($after[$field] ?? null)) $eligible = false;
        }
        if ($row['tile_count']) $eligible = false;
    }
    $key = $eligible ? "{$row['layer_id']}|{$row['kind']}|{$row['day']}" : null;
    if ($key === null || $key !== $runKey) {
        if (count($run) > 1) $buckets[] = $run;
        $run = [];
    }
    if ($eligible) $run[] = $row;
    $runKey = $key;
}
if (count($run) > 1) $buckets[] = $run;

$mergedAway = array_sum(array_map(function ($rows) {
    return count($rows) - 1;
}, $buckets));
echo 'History: ' . count($buckets) . " day bucket(s), {$mergedAway} revision(s) to merge" . PHP_EOL;

if ($apply) {
    foreach ($buckets as $rows) {
        $first = $rows[0];
        $last = $rows[count($rows) - 1];
        $ids = array_map(function ($r) {
            return (int)$r['id'];
        }, $rows);
        $others = array_slice($ids, 0, -1);
        $in = implode(',', array_fill(0, count($ids), '?'));
        try {
            if ($first['kind'] === 'paint') {
                // Per tile: old hash of the earliest change, new hash of the latest.
                $t = $dbh->prepare(
                    "SELECT `revision_id`, `plane`, `x`, `y`, `old_hash`, `new_hash`
                     FROM `dialect_map_tile_history` WHERE `revision_id` IN ({$in}) ORDER BY `revision_id`"
                );
                $t->execute($ids);
                $tiles = [];
                foreach ($t->fetchAll(PDO::FETCH_ASSOC) as $h) {
                    $key = "{$h['plane']}|{$h['x']}|{$h['y']}";
                    if (!isset($tiles[$key])) {
                        $tiles[$key] = $h;
                    } else {
                        $tiles[$key]['new_hash'] = $h['new_hash'];
                    }
                }
                $dbh->prepare("DELETE FROM `dialect_map_tile_history` WHERE `revision_id` IN ({$in})")->execute($ids);
                $ins = $dbh->prepare(
                    'INSERT INTO `dialect_map_tile_history` (`revision_id`, `layer_id`, `plane`, `x`, `y`, `old_hash`, `new_hash`)
                     VALUES (?, ?, ?, ?, ?, ?, ?)'
                );
                foreach ($tiles as $h) {
                    if ($h['old_hash'] === $h['new_hash']) {
                        continue;
                    }
                    $ins->execute([(int)$last['id'], (int)$last['layer_id'], (int)$h['plane'], (int)$h['x'], (int)$h['y'], $h['old_hash'], $h['new_hash']]);
                }
            } else {
                $dbh->prepare('UPDATE `dialect_map_revisions` SET `meta_before` = ? WHERE `id` = ?')
                    ->execute([$first['meta_before'], (int)$last['id']]);
            }
            $messages = array_values(array_unique(array_filter(array_map(function ($r) {
                return trim((string)$r['message']);
            }, $rows))));
            $message = $messages ? mb_substr(implode('；', $messages), 0, 500) : null;
            $dbh->prepare(
                "UPDATE `dialect_map_revisions` SET `message` = ?,
                    `created_at` = (SELECT `c` FROM (SELECT MIN(`created_at`) AS `c` FROM `dialect_map_revisions` WHERE `id` IN ({$in})) AS `m`)
                 WHERE `id` = ?"
            )->execute(array_merge([$message], $ids, [(int)$last['id']]));
            $inOthers = implode(',', array_fill(0, count($others), '?'));
            $dbh->prepare("DELETE FROM `dialect_map_revisions` WHERE `id` IN ({$inOthers})")->execute($others);
            dialectMapRefreshRevisionStats($dbh, (int)$last['id']);
        } catch (Throwable $e) {
            $dbh->rollBack();
            fwrite(STDERR, "Merge failed for revisions " . implode(',', $ids) . ': ' . $e->getMessage() . PHP_EOL);
            exit(1);
        }
    }
    $dbh->commit();
}

// ---------------------------------------------------------------------------
// 2. Blob GC
// ---------------------------------------------------------------------------

$root = dialectMapStorageDir() . '/blobs';
$cutoff = time() - 86400;
$candidates = [];
if (is_dir($root)) {
    foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS)) as $file) {
        $name = $file->getFilename();
        if ($file->getMTime() >= $cutoff) continue;
        if (preg_match('/^([0-9a-f]{40})(?:\.png|\.preview-v[0-9]+-[0-9]+\.(?:png|webp))\z/', $name, $m)
            || substr($name, -4) === '.tmp') {
            $candidates[$file->getPathname()] = $m[1] ?? null;
        }
    }
}

$orphans = 0;
$bytes = 0;
$referenced = [];
if ($candidates || !$apply) {
    if ($apply) {
        $blobLock = dialectMapBlobLock(LOCK_EX);
        $dbh->beginTransaction();
        dialectMapClock($dbh, 'changes', true);
    }
    try {
        foreach ($dbh->query(
            "SELECT `hash` FROM `dialect_map_tiles` WHERE `hash` <> ''
             UNION SELECT `old_hash` FROM `dialect_map_tile_history` WHERE `old_hash` IS NOT NULL
             UNION SELECT `new_hash` FROM `dialect_map_tile_history` WHERE `new_hash` IS NOT NULL",
            PDO::FETCH_COLUMN,
            0
        ) as $hash) {
            $referenced[$hash] = true;
        }
        $composite = dialectMapGetMeta($dbh, 'composite');
        if (!empty($composite['hash'])) $referenced[$composite['hash']] = true;

        foreach ($candidates as $path => $hash) {
            clearstatcache(true, $path);
            if (($hash !== null && isset($referenced[$hash])) || !is_file($path) || filemtime($path) >= $cutoff) {
                continue;
            }
            $size = filesize($path);
            if (!$apply || @unlink($path)) {
                $orphans++;
                $bytes += $size;
            }
        }
        if ($apply) $dbh->commit();
    } finally {
        if ($apply) {
            if ($dbh->inTransaction()) $dbh->rollBack();
            fclose($blobLock);
        }
    }
}
printf("Blobs: %d unreferenced (%.1f MB)%s\n", $orphans, $bytes / 1048576, $apply ? ' deleted' : '');

// ---------------------------------------------------------------------------
// 3. Abandoned composite uploads
// ---------------------------------------------------------------------------

$old = $dbh->query("SELECT `id` FROM `dialect_map_uploads` WHERE `created_at` < NOW() - INTERVAL 1 HOUR")->fetchAll(PDO::FETCH_COLUMN);
echo 'Uploads: ' . count($old) . ' abandoned' . PHP_EOL;
if ($apply && $old) {
    $dir = dialectMapStorageDir() . '/uploads';
    foreach ($old as $id) {
        if (preg_match('/^[0-9a-f]+$/', $id)) {
            @unlink("{$dir}/{$id}.part");
        }
    }
    $dbh->exec("DELETE FROM `dialect_map_uploads` WHERE `created_at` < NOW() - INTERVAL 1 HOUR");
}
