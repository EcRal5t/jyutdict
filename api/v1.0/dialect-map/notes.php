<?php
/**
 * POST /api/v1.0/dialect-map/notes   (map notes: references, to-dos, disputes, remarks)
 *   { action: create, kind, status?, title, source?, year?, pages?, body?, geometry? }
 *   { action: update, id, version, ...fields }      version guards against overwriting a newer edit
 *   { action: delete, id }
 *   { action: import, notes: [ {...create fields} ] }   up to 500 at once
 *   { action: label_styles, classes: {id: {...}} }      shared label class styles
 * geometry = {points: [[x,y]...], areas: [[[x,y]...]...]} in z0 canvas pixels.
 * Changes are delivered by the state feed. No layer lock is needed.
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

/** Validated column values from a payload; $partial skips absent keys. */
function dialectMapNoteFields(array $in, $partial = false) {
    $out = [];
    if (!$partial || array_key_exists('kind', $in)) {
        $kind = (string)($in['kind'] ?? 'reference');
        if (!in_array($kind, DIALECT_MAP_NOTE_KINDS, true)) {
            outputJson(['error' => 'Invalid note kind'], 400);
        }
        $out['kind'] = $kind;
    }
    if (!$partial || array_key_exists('status', $in)) {
        $status = (string)($in['status'] ?? 'open');
        if (!in_array($status, DIALECT_MAP_NOTE_STATUSES, true)) {
            outputJson(['error' => 'Invalid note status'], 400);
        }
        $out['status'] = $status;
    }
    if (!$partial || array_key_exists('title', $in)) {
        $title = trim((string)($in['title'] ?? ''));
        if ($title === '' || mb_strlen($title) > 255) {
            outputJson(['error' => 'Title must be 1-255 characters'], 400);
        }
        $out['title'] = $title;
    }
    foreach (['source' => 500, 'year' => 32, 'pages' => 64, 'body' => 20000] as $key => $max) {
        if (!$partial || array_key_exists($key, $in)) {
            $v = trim((string)($in[$key] ?? ''));
            $out[$key] = $v === '' ? null : mb_substr($v, 0, $max);
        }
    }
    if (!$partial || array_key_exists('geometry', $in)) {
        $out['geometry_json'] = json_encode(dialectMapCleanGeometry($in['geometry'] ?? null));
    }
    return $out;
}

function dialectMapNoteInsert(PDO $dbh, array $fields, $userId, $seq) {
    $cols = array_keys($fields);
    $dbh->prepare(
        'INSERT INTO `dialect_map_notes` (`' . implode('`, `', $cols) . '`, `created_by`, `updated_by`, `changed_seq`)
         VALUES (' . implode(', ', array_fill(0, count($cols), '?')) . ', ?, ?, ?)'
    )->execute(array_merge(array_values($fields), [$userId, $userId, $seq]));
    return (int)$dbh->lastInsertId();
}

switch ($action) {
    case 'create':
        $seq = dialectMapBeginChange($dbh);
        $id = dialectMapNoteInsert($dbh, dialectMapNoteFields($body), $userId, $seq);
        $dbh->commit();
        outputJson(['ok' => true, 'id' => $id, 'seq' => $seq]);

    case 'import':
        $list = $body['notes'] ?? null;
        if (!is_array($list) || !$list || count($list) > 500) {
            outputJson(['error' => 'Import 1-500 notes at a time'], 400);
        }
        $rows = array_map('dialectMapNoteFields', array_values($list));
        $seq = dialectMapBeginChange($dbh);
        foreach ($rows as $fields) {
            dialectMapNoteInsert($dbh, $fields, $userId, $seq);
        }
        $dbh->commit();        outputJson(['ok' => true, 'count' => count($rows), 'seq' => $seq]);

    case 'update':
        $fields = dialectMapNoteFields($body, true);
        if (!$fields) {
            outputJson(['error' => 'Nothing to update'], 400);
        }
        $seq = dialectMapBeginChange($dbh);
        $sets = implode(', ', array_map(fn($c) => "`{$c}` = ?", array_keys($fields)));
        $stmt = $dbh->prepare(
            "UPDATE `dialect_map_notes` SET {$sets}, `version` = `version` + 1, `updated_by` = ?, `updated_at` = NOW(), `changed_seq` = ?
             WHERE `id` = ? AND `deleted_at` IS NULL AND `version` = ?"
        );
        $stmt->execute(array_merge(array_values($fields), [$userId, $seq, (int)($body['id'] ?? 0), (int)($body['version'] ?? 0)]));
        if ($stmt->rowCount() === 0) {
            outputJson(['error' => 'This note was changed by someone else; reload it first', 'code' => 'STALE_NOTE'], 409);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'delete':
        $seq = dialectMapBeginChange($dbh);
        $stmt = $dbh->prepare('UPDATE `dialect_map_notes` SET `deleted_at` = NOW(), `updated_by` = ?, `changed_seq` = ? WHERE `id` = ? AND `deleted_at` IS NULL');
        $stmt->execute([$userId, $seq, (int)($body['id'] ?? 0)]);
        if ($stmt->rowCount() === 0) {
            outputJson(['error' => 'Note not found'], 404);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'label_styles':
        $classes = dialectMapCleanLabelStyles($body['classes'] ?? null);
        $seq = dialectMapBeginChange($dbh);
        dialectMapSetMeta($dbh, 'label_styles', ['seq' => $seq, 'classes' => $classes]);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);
}

outputJson(['error' => 'Unknown action'], 400);
