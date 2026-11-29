<?php
/**
 * Collaborative dialect-map tables (layers, tiles, revisions, locks, comments).
 * Re-runnable; prints the plan by default.
 *
 * Usage:
 *   php api/scripts/dialect_map_schema.php
 *   php api/scripts/dialect_map_schema.php --apply
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require_once __DIR__ . '/../core/db.php';

$apply = in_array('--apply', $argv, true);

function dialectMapSchemaColumnExists(PDO $dbh, $table, $column) {
    $stmt = $dbh->prepare(
        'SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?'
    );
    $stmt->execute([$table, $column]);
    return (int)$stmt->fetchColumn() > 0;
}

function dialectMapSchemaTableExists(PDO $dbh, $table) {
    $stmt = $dbh->prepare(
        'SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?'
    );
    $stmt->execute([$table]);
    return (int)$stmt->fetchColumn() > 0;
}

$tables = [
    // Global change counter: every visible change takes one value so that
    // polling clients can ask for "everything after N".
    'dialect_map_seq' => "CREATE TABLE `dialect_map_seq` (
        `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (`id`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    'dialect_map_clock' => "CREATE TABLE `dialect_map_clock` (
        `name` VARCHAR(16) NOT NULL,
        `seq` BIGINT UNSIGNED NOT NULL,
        PRIMARY KEY (`name`)
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin",

    'dialect_map_layers' => "CREATE TABLE `dialect_map_layers` (
        `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
        `parent_id` INT UNSIGNED NULL,
        `position` INT NOT NULL DEFAULT 0 COMMENT 'Ascending = drawn later (higher in stack)',
        `kind` ENUM('group','paint','doubt','labels') NOT NULL,
        `name` VARCHAR(255) NOT NULL,
        `visible` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'Included in the public composite',
        `opacity` SMALLINT UNSIGNED NOT NULL DEFAULT 1000 COMMENT '0..1000',
        `blend_mode` VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'normal',
        `has_mask` TINYINT(1) NOT NULL DEFAULT 0,
        `mask_default` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1 = untouched mask reveals, 0 = hides',
        `content_json` MEDIUMTEXT NULL COMMENT 'Label objects for kind=labels',
        `style_json` TEXT NULL COMMENT 'Rendering style, e.g. {\"hatch\":{angle,spacing,width}}',
        `note` TEXT NULL,
        `changed_seq` BIGINT UNSIGNED NOT NULL DEFAULT 0,
        `created_by` INT UNSIGNED NULL,
        `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        `deleted_at` DATETIME NULL,
        `deleted_by` INT UNSIGNED NULL,
        PRIMARY KEY (`id`),
        KEY `idx_parent_position` (`parent_id`, `position`),
        KEY `idx_changed_seq` (`changed_seq`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    // Current tile pointers. plane 0 = pixels, 1 = mask. z 0 = full resolution,
    // z > 0 = server-generated pyramid levels.
    'dialect_map_tiles' => "CREATE TABLE `dialect_map_tiles` (
        `layer_id` INT UNSIGNED NOT NULL,
        `plane` TINYINT UNSIGNED NOT NULL,
        `z` TINYINT UNSIGNED NOT NULL,
        `x` SMALLINT UNSIGNED NOT NULL,
        `y` SMALLINT UNSIGNED NOT NULL,
        `hash` CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        `changed_seq` BIGINT UNSIGNED NOT NULL,
        PRIMARY KEY (`layer_id`, `plane`, `z`, `x`, `y`),
        KEY `idx_changed_seq` (`changed_seq`)
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin",

    'dialect_map_revisions' => "CREATE TABLE `dialect_map_revisions` (
        `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        `layer_id` INT UNSIGNED NOT NULL,
        `user_id` INT UNSIGNED NULL,
        `session_key` CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
        `kind` VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        `message` VARCHAR(500) NULL,
        `tile_count` INT UNSIGNED NOT NULL DEFAULT 0,
        `bbox` VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'x0,y0,x1,y1 in z0 tiles',
        `meta_before` MEDIUMTEXT NULL,
        `meta_after` MEDIUMTEXT NULL,
        `important` TINYINT(1) NOT NULL DEFAULT 0,
        `open` TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Still accepting merged autosaves',
        `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (`id`),
        KEY `idx_layer_created` (`layer_id`, `id`),
        KEY `idx_created` (`created_at`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    // Full-resolution tile changes per revision; pyramid levels are derived.
    'dialect_map_tile_history' => "CREATE TABLE `dialect_map_tile_history` (
        `revision_id` BIGINT UNSIGNED NOT NULL,
        `layer_id` INT UNSIGNED NOT NULL,
        `plane` TINYINT UNSIGNED NOT NULL,
        `x` SMALLINT UNSIGNED NOT NULL,
        `y` SMALLINT UNSIGNED NOT NULL,
        `old_hash` CHAR(40) NULL,
        `new_hash` CHAR(40) NULL,
        PRIMARY KEY (`revision_id`, `plane`, `x`, `y`),
        KEY `idx_tile_revision` (`layer_id`, `plane`, `x`, `y`, `revision_id`)
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin",

    'dialect_map_locks' => "CREATE TABLE `dialect_map_locks` (
        `layer_id` INT UNSIGNED NOT NULL,
        `user_id` INT UNSIGNED NOT NULL,
        `session_key` CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        `acquired_at` DATETIME NOT NULL,
        `heartbeat_at` DATETIME NOT NULL,
        `activity_at` DATETIME NOT NULL,
        PRIMARY KEY (`layer_id`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    'dialect_map_comments' => "CREATE TABLE `dialect_map_comments` (
        `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
        `parent_id` INT UNSIGNED NULL,
        `x` INT NULL COMMENT 'z0 canvas pixels; threads only',
        `y` INT NULL,
        `radius` INT UNSIGNED NULL,
        `layer_id` INT UNSIGNED NULL,
        `body` TEXT NOT NULL,
        `user_id` INT UNSIGNED NOT NULL,
        `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        `resolved_at` DATETIME NULL,
        `resolved_by` INT UNSIGNED NULL,
        `deleted_at` DATETIME NULL,
        `changed_seq` BIGINT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (`id`),
        KEY `idx_parent` (`parent_id`),
        KEY `idx_changed_seq` (`changed_seq`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    'dialect_map_meta' => "CREATE TABLE `dialect_map_meta` (
        `k` VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        `v` MEDIUMTEXT NULL,
        PRIMARY KEY (`k`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    // Map notes: references, survey to-dos, disputes and remarks. Each note
    // has optional points and areas (polygons) in z0 canvas pixels.
    'dialect_map_notes' => "CREATE TABLE `dialect_map_notes` (
        `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
        `kind` VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'reference',
        `status` VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'open',
        `title` VARCHAR(255) NOT NULL,
        `source` VARCHAR(500) NULL COMMENT 'Author / publication',
        `year` VARCHAR(32) NULL,
        `pages` VARCHAR(64) NULL,
        `body` TEXT NULL,
        `geometry_json` MEDIUMTEXT NULL COMMENT '{points:[[x,y]], areas:[[[x,y],...],...]}',
        `version` INT UNSIGNED NOT NULL DEFAULT 1,
        `created_by` INT UNSIGNED NULL,
        `updated_by` INT UNSIGNED NULL,
        `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        `deleted_at` DATETIME NULL,
        `changed_seq` BIGINT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (`id`),
        KEY `idx_changed_seq` (`changed_seq`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",

    // Chunked uploads of the public composite image.
    'dialect_map_uploads' => "CREATE TABLE `dialect_map_uploads` (
        `id` CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        `user_id` INT UNSIGNED NOT NULL,
        `based_on_seq` BIGINT UNSIGNED NOT NULL,
        `chunks` INT UNSIGNED NOT NULL DEFAULT 0,
        `bytes` BIGINT UNSIGNED NOT NULL DEFAULT 0,
        `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (`id`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
];

echo 'Mode: ' . ($apply ? 'apply' : 'dry-run') . PHP_EOL;
$changes = 0;
foreach ($tables as $name => $sql) {
    if (dialectMapSchemaTableExists($dbh, $name)) {
        continue;
    }
    echo $sql . ";\n\n";
    if ($apply) {
        $dbh->exec($sql);
    }
    $changes++;
}

// Preserve existing change cursors when upgrading an installed draft.
if ($apply) {
    $dbh->exec("INSERT IGNORE INTO `dialect_map_clock` (`name`, `seq`)
        SELECT 'changes', COALESCE(MAX(`id`), 0) FROM `dialect_map_seq`");
    $dbh->exec("INSERT IGNORE INTO `dialect_map_clock` (`name`, `seq`) VALUES ('locks', 0)");
}

// Columns added after the first release.
$columns = [
    ['dialect_map_layers', 'style_json', "ALTER TABLE `dialect_map_layers` ADD COLUMN `style_json` TEXT NULL AFTER `content_json`"],
];
foreach ($columns as [$table, $column, $sql]) {
    if (!dialectMapSchemaTableExists($dbh, $table) || dialectMapSchemaColumnExists($dbh, $table, $column)) {
        continue;
    }
    echo $sql . ";

";
    if ($apply) {
        $dbh->exec($sql);
    }
    $changes++;
}

echo $changes === 0 ? "Nothing to do.\n" : ($apply ? "Applied {$changes} change(s).\n" : "{$changes} change(s) pending; re-run with --apply.\n");
