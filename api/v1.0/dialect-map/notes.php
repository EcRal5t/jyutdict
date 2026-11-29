<?php
/**
 * POST /api/v1.0/dialect-map/notes   (map notes: references, to-dos, disputes, remarks)
 *   { action: create, kind, status?, title, source?, year?, pages?, body?, geometry? }
 *   { action: update, id, version, ...fields }      protects edits to geometry
 *   { action: update, id, base_fields, ...fields }   protects each changed text field
 *   { action: delete, id, version }
 *   { action: import, notes: [ {...create fields} ] }   up to 500 at once
 *   { action: label_styles, changes: [[id, base, style], ...] }  shared label class styles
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
        $rows = [];
        foreach ($list as $note) {
            if (!is_array($note)) outputJson(['error' => 'Invalid note in import'], 400);
            $rows[] = dialectMapNoteFields($note);
        }
        $seq = dialectMapBeginChange($dbh);
        foreach ($rows as $fields) {
            dialectMapNoteInsert($dbh, $fields, $userId, $seq);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'count' => count($rows), 'seq' => $seq]);

    case 'update':
        $fields = dialectMapNoteFields($body, true);
        if (!$fields) {
            outputJson(['error' => 'Nothing to update'], 400);
        }
        $id = (int)($body['id'] ?? 0);
        $version = (int)($body['version'] ?? 0);
        $base = null;
        if (array_key_exists('base_fields', $body)) {
            if (!is_array($body['base_fields']) || isset($fields['geometry_json'])) {
                outputJson(['error' => 'Invalid base fields'], 400);
            }
            $base = dialectMapNoteFields($body['base_fields'], true);
            if (array_diff_key($fields, $base) || array_diff_key($base, $fields)) {
                outputJson(['error' => 'Base fields do not match changed fields'], 400);
            }
        }
        $seq = dialectMapBeginChange($dbh);
        if ($base !== null) {
            $stmt = $dbh->prepare('SELECT * FROM `dialect_map_notes` WHERE `id` = ? AND `deleted_at` IS NULL');
            $stmt->execute([$id]);
            $note = $stmt->fetch(PDO::FETCH_ASSOC);
            if (!$note) outputJson(['error' => 'Note not found', 'code' => 'STALE_NOTE'], 409);
            foreach ($fields as $key => $value) {
                if ($note[$key] !== $base[$key] && $note[$key] !== $value) {
                    outputJson(['error' => 'This note field was changed by someone else', 'code' => 'STALE_NOTE'], 409);
                }
            }
            $version = (int)$note['version'];
        }
        $sets = implode(', ', array_map(fn($c) => "`{$c}` = ?", array_keys($fields)));
        $stmt = $dbh->prepare(
            "UPDATE `dialect_map_notes` SET {$sets}, `version` = `version` + 1, `updated_by` = ?, `updated_at` = NOW(), `changed_seq` = ?
             WHERE `id` = ? AND `deleted_at` IS NULL AND `version` = ?"
        );
        $stmt->execute(array_merge(array_values($fields), [$userId, $seq, $id, $version]));
        if ($stmt->rowCount() === 0) {
            outputJson(['error' => 'This note was changed by someone else; reload it first', 'code' => 'STALE_NOTE'], 409);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'delete':
        $seq = dialectMapBeginChange($dbh);
        $stmt = $dbh->prepare('UPDATE `dialect_map_notes` SET `deleted_at` = NOW(), `updated_by` = ?, `changed_seq` = ?
            WHERE `id` = ? AND `deleted_at` IS NULL AND `version` = ?');
        $stmt->execute([$userId, $seq, (int)($body['id'] ?? 0), (int)($body['version'] ?? 0)]);
        if ($stmt->rowCount() === 0) {
            outputJson(['error' => 'This note was changed or deleted by someone else', 'code' => 'STALE_NOTE'], 409);
        }
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq]);

    case 'label_styles':
        $changes = $body['changes'] ?? null;
        if (!is_array($changes) || !$changes || count($changes) > 80) {
            outputJson(['error' => 'Invalid label style changes'], 400);
        }
        $seq = dialectMapBeginChange($dbh);
        $current = dialectMapLabelStyles($dbh);
        $classes = $current['classes'];
        $seen = [];
        foreach ($changes as $change) {
            if (!is_array($change) || !array_is_list($change) || count($change) !== 3) {
                outputJson(['error' => 'Invalid label style change'], 400);
            }
            [$id, $base, $style] = $change;
            if (!is_string($id) || !preg_match('/^[a-z0-9_-]{1,24}$/', $id) || isset($seen[$id])) {
                outputJson(['error' => 'Invalid label class'], 400);
            }
            $seen[$id] = true;
            $style = $style === null ? null : dialectMapCleanLabelStyles([$id => $style])[$id];
            $previous = json_encode($classes[$id] ?? null);
            if ($previous !== json_encode($base) && $previous !== json_encode($style)) {
                $dbh->rollBack();
                outputJson(['error' => 'Label style changed on the server', 'code' => 'STALE_LABEL_STYLES', ...$current], 409);
            }
            if ($style === null) unset($classes[$id]);
            else $classes[$id] = $style;
        }
        if (!$classes || count($classes) > 40) outputJson(['error' => 'Invalid label styles'], 400);
        if (json_encode($classes) === json_encode($current['classes'])) {
            $dbh->rollBack();
            outputJson(['ok' => true, ...$current]);
        }
        dialectMapSetMeta($dbh, 'label_styles', ['seq' => $seq, 'classes' => $classes]);
        $dbh->commit();
        outputJson(['ok' => true, 'seq' => $seq, 'classes' => $classes]);
}

outputJson(['error' => 'Unknown action'], 400);
