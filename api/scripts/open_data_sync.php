<?php
/**
 * Build or backfill the CC BY-SA 4.0 open-data repository.
 * Default is dry-run. Use --apply to write and commit, optionally pushing to the configured remote.
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require_once __DIR__ . '/../core/db.php';
require_once __DIR__ . '/../core/OpenDataExport.php';

try {
    $options = getopt('', ['apply', 'area-id:', 'message:']);
    $apply = isset($options['apply']);
    $areaId = isset($options['area-id'])
        ? filter_var($options['area-id'], FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]) : null;
    if ($areaId === false) {
        throw new RuntimeException('--area-id must be a positive integer');
    }

    $config = jyutdictOpenDataLoadConfig();
    $repoDir = $config['repo_dir'];
    if ($repoDir === '') {
        throw new RuntimeException('OPEN_DATA_REPO_DIR is not configured');
    }
    if ($apply && $areaId === null && !is_dir($repoDir . '/.git')) {
        if (!is_dir($repoDir) && !mkdir($repoDir, 0775, true) && !is_dir($repoDir)) {
            throw new RuntimeException('Unable to create the open-data repository');
        }
        jyutdictOpenDataRunGit($config, ['init', '-b', 'main']);
    }

    $result = jyutdictOpenDataSync($dbh, $config, $areaId, $apply, trim((string)($options['message'] ?? '')));
    echo json_encode($result, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . PHP_EOL;
} catch (Throwable $error) {
    fwrite(STDERR, $error->getMessage() . PHP_EOL);
    exit(1);
}
