<?php
/**
 * 文章 API
 *
 * GET    /api/v1.0/articles/?list=1[&search={keyword}][&type=location|phonology]
 *        → 获取所有有文章的地点列表（公开，无需登录）
 *
 * GET    /api/v1.0/articles/?location_name={name}[&type=location|phonology][&exists=1]
 *        → 获取某地点的文章（公开，无需登录）
 *
 * POST   /api/v1.0/articles/
 *        → 创建或更新文章（编纂者：限已分配地点；管理员+：任意地点）
 *        Body: { "location_name": "廣州", "type": "location", "content": "# 标题...", "edit_summary": "初稿" }
 *
 * GET    /api/v1.0/articles/?location_name={}&versions=1
 *        → 获取文章版本历史列表
 *
 * GET    /api/v1.0/articles/?version_id={id}
 *        → 获取某个版本的完整内容
 *
 * POST   /api/v1.0/articles/?action=rollback
 *        → 回滚到指定版本（管理员+）
 *        Body: { "article_id": 1, "version_id": 5 }
 *
 * DELETE /api/v1.0/articles/?location_name={name}
 *        → 删除文章及其所有版本历史（管理员+）
 */

header('Content-Type: application/json; charset=utf-8');

include_once(__DIR__ . '/../../core/db.php');
include_once(__DIR__ . '/../../core/helpers.php');
include_once(__DIR__ . '/../../core/LocationArticleIdentity.php');

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';
$articleType = $_GET['type'] ?? 'location';

if (!in_array($articleType, ['location', 'phonology'], true)) {
    outputJson(['error' => 'Invalid article type'], 400);
}

function articleLocationMeta(PDO $dbh, $requestedName, $articleType) {
    if ($articleType !== 'location') {
        return [
            'requested_location_name' => (string)$requestedName,
            'resolved_location_name' => (string)$requestedName,
            'redirected' => false,
        ];
    }
    return jyutdictLocationIdentityMeta($dbh, $requestedName);
}

// ========== GET：公开读取 ==========
if ($method === 'GET') {

    // --- 获取所有有文章的地点列表 ---
    if (isset($_GET['list'])) {
        $search = $_GET['search'] ?? '';
        try {
            $sql = "
                SELECT a.`location_name`, a.`updated_at`,
                       u.`nickname` AS author_nickname,
                       LEFT(a.`content`, 200) AS excerpt
                FROM `articles` a
                JOIN `users` u ON a.`author_id` = u.`id`
                WHERE a.`article_type` = :article_type
            ";
            $params = [':article_type' => $articleType];

            if ($search && $articleType === 'location' && jyutdictLocationRedirectTableExists($dbh)) {
                $sql .= " AND (
                    a.`location_name` LIKE :search
                    OR EXISTS (
                        SELECT 1 FROM `location_name_redirects` r
                        WHERE r.`canonical_name` = a.`location_name`
                          AND r.`alias_name` LIKE :alias_search
                    )
                )";
                $params[':search'] = '%' . $search . '%';
                $params[':alias_search'] = '%' . $search . '%';
            } elseif ($search) {
                $sql .= " AND a.`location_name` LIKE :search";
                $params[':search'] = '%' . $search . '%';
            }

            $sql .= " ORDER BY a.`updated_at` DESC";

            $stmt = $dbh->prepare($sql);
            $stmt->execute($params);
            $articles = $stmt->fetchAll(PDO::FETCH_ASSOC);

            $aliasesByCanonical = $articleType === 'location'
                ? jyutdictLocationAliasesByCanonical($dbh)
                : [];

            // 清理 excerpt：去掉 Markdown 标记的前 200 字符
            foreach ($articles as &$art) {
                $art['excerpt'] = mb_substr(
                    preg_replace('/[#*\[\]`>_~]/', '', $art['excerpt']),
                    0, 100
                );
                $art['aliases'] = $aliasesByCanonical[$art['location_name']] ?? [];
            }

            if ($search === '') outputPublicJson(['articles' => $articles], 200, 0);
            outputJson(['articles' => $articles]);
        } catch (PDOException $e) {
            outputJson(['error' => 'Database error'], 500);
        }
    }

    // --- 获取单个版本内容 ---
    if (isset($_GET['version_id'])) {
        $versionId = (int) $_GET['version_id'];
        try {
            $stmt = $dbh->prepare("
                SELECT av.`id`, av.`article_id`, av.`content`, av.`edit_summary`, av.`created_at`,
                       u.`nickname`, u.`role`
                FROM `article_versions` av
                JOIN `users` u ON av.`editor_id` = u.`id`
                WHERE av.`id` = :vid
            ");
            $stmt->execute([':vid' => $versionId]);
            $version = $stmt->fetch(PDO::FETCH_ASSOC);

            if (!$version) {
                outputJson(['error' => 'Version not found'], 404);
            }
            outputJson(['version' => $version]);
        } catch (PDOException $e) {
            outputJson(['error' => 'Database error'], 500);
        }
    }

    // --- 需要 location_name ---
    $requestedLocationName = $_GET['location_name'] ?? '';

    if (!$requestedLocationName) {
        outputJson(['error' => 'Missing location_name parameter'], 400);
    }
    $locationMeta = articleLocationMeta($dbh, $requestedLocationName, $articleType);
    $locationName = $locationMeta['resolved_location_name'];

    // --- 获取版本历史 ---
    if (isset($_GET['versions'])) {
        try {
            // 先找文章
            $stmt = $dbh->prepare("SELECT `id` FROM `articles` WHERE `location_name` = :lname AND `article_type` = :type");
            $stmt->execute([':lname' => $locationName, ':type' => $articleType]);
            $article = $stmt->fetch(PDO::FETCH_ASSOC);

            if (!$article) {
                outputJson(array_merge(['versions' => []], $locationMeta));
            }

            $stmt = $dbh->prepare("
                SELECT av.`id`, av.`edit_summary`, av.`created_at`,
                       u.`nickname`, u.`role`
                FROM `article_versions` av
                JOIN `users` u ON av.`editor_id` = u.`id`
                WHERE av.`article_id` = :aid
                ORDER BY av.`created_at` DESC
            ");
            $stmt->execute([':aid' => $article['id']]);
            $versions = $stmt->fetchAll(PDO::FETCH_ASSOC);

            outputJson(array_merge(
                ['article_id' => (int)$article['id'], 'versions' => $versions],
                $locationMeta
            ));
        } catch (PDOException $e) {
            outputJson(['error' => 'Database error'], 500);
        }
    }

    // --- 仅检查文章是否存在（悬浮卡片使用，不传输正文） ---
    if (isset($_GET['exists'])) {
        try {
            $stmt = $dbh->prepare("SELECT 1 FROM `articles` WHERE `location_name` = :lname AND `article_type` = :type LIMIT 1");
            $stmt->execute([':lname' => $locationName, ':type' => $articleType]);
            outputPublicJson(array_merge(
                ['exists' => (bool)$stmt->fetchColumn()],
                $locationMeta
            ));
        } catch (PDOException $e) {
            outputJson(['error' => 'Database error'], 500);
        }
    }

    // --- 获取文章内容 ---
    try {
        $stmt = $dbh->prepare("
            SELECT a.`id`, a.`location_name`, a.`content`, a.`updated_at`,
                   u.`nickname`, u.`role`
            FROM `articles` a
            JOIN `users` u ON a.`author_id` = u.`id`
            WHERE a.`location_name` = :lname AND a.`article_type` = :type
        ");
        $stmt->execute([':lname' => $locationName, ':type' => $articleType]);
        $article = $stmt->fetch(PDO::FETCH_ASSOC);

        if (!$article) {
            outputJson(array_merge(['article' => null], $locationMeta)); // 该地点暂无文章
        }

        outputJson(array_merge(['article' => $article], $locationMeta));
    } catch (PDOException $e) {
        outputJson(['error' => 'Database error'], 500);
    }
}

// ========== POST：创建/更新/回滚 ==========
if ($method === 'POST') {
    include_once(__DIR__ . '/../../middleware/auth.php');
    include_once(__DIR__ . '/../../middleware/role.php');
    include_once(__DIR__ . '/../../middleware/csrf.php');
    validateCsrf();

    // --- 回滚操作 ---
    if ($action === 'rollback') {
        requireRole('admin');

        $input = json_decode(file_get_contents('php://input'), true);
        $articleId = (int) ($input['article_id'] ?? 0);
        $versionId = (int) ($input['version_id'] ?? 0);

        if (!$articleId || !$versionId) {
            outputJson(['error' => 'Missing article_id or version_id'], 400);
        }

        try {
            // 获取目标版本内容
            $stmt = $dbh->prepare("SELECT `content` FROM `article_versions` WHERE `id` = :vid AND `article_id` = :aid");
            $stmt->execute([':vid' => $versionId, ':aid' => $articleId]);
            $version = $stmt->fetch(PDO::FETCH_ASSOC);

            if (!$version) {
                outputJson(['error' => 'Version not found for this article'], 404);
            }

            $dbh->beginTransaction();

            // 更新文章内容
            $stmt = $dbh->prepare("UPDATE `articles` SET `content` = :content, `author_id` = :uid WHERE `id` = :aid");
            $stmt->execute([':content' => $version['content'], ':uid' => $currentUserId, ':aid' => $articleId]);

            // 记录回滚为新版本
            $stmt = $dbh->prepare("
                INSERT INTO `article_versions` (`article_id`, `content`, `editor_id`, `edit_summary`)
                VALUES (:aid, :content, :uid, :summary)
            ");
            $stmt->execute([
                ':aid' => $articleId,
                ':content' => $version['content'],
                ':uid' => $currentUserId,
                ':summary' => "回滚至版本 #$versionId",
            ]);

            $dbh->commit();
            outputJson(['success' => true]);
        } catch (PDOException $e) {
            $dbh->rollBack();
            outputJson(['error' => 'Database error during rollback'], 500);
        }
    }

    // --- 创建/更新文章 ---
    requireRole('editor'); // 至少是编纂者

    $input = json_decode(file_get_contents('php://input'), true);
    $requestedLocName = $input['location_name'] ?? '';
    $articleType = $input['type'] ?? $articleType;
    $content = $input['content'] ?? '';
    $editSummary = $input['edit_summary'] ?? null;

    if (!$requestedLocName) {
        outputJson(['error' => 'Missing location_name'], 400);
    }
    if (!in_array($articleType, ['location', 'phonology'], true)) {
        outputJson(['error' => 'Invalid article type'], 400);
    }
    $locationMeta = articleLocationMeta($dbh, $requestedLocName, $articleType);
    $locName = $locationMeta['resolved_location_name'];

    // 权限检查：编纂者只能编辑已分配地点，管理员+可以编辑任意地点
    if (getRoleLevel($currentUserRole) < getRoleLevel('admin')) {
        $stmt = $dbh->prepare("
            SELECT COUNT(*) FROM `editor_locations`
            WHERE `editor_id` = :eid AND `location_name` = :lname
        ");
        $stmt->execute([':eid' => $currentUserId, ':lname' => $locName]);
        $assigned = $stmt->fetchColumn();

        if (!$assigned) {
            outputJson(['error' => 'You are not assigned to this location'], 403);
        }
    }

    try {
        $dbh->beginTransaction();

        // 查找已有文章
        $stmt = $dbh->prepare("SELECT `id` FROM `articles` WHERE `location_name` = :lname AND `article_type` = :type");
        $stmt->execute([':lname' => $locName, ':type' => $articleType]);
        $existing = $stmt->fetch(PDO::FETCH_ASSOC);

        if ($existing) {
            // 更新
            $articleId = $existing['id'];
            $stmt = $dbh->prepare("UPDATE `articles` SET `content` = :content, `author_id` = :uid WHERE `id` = :aid");
            $stmt->execute([':content' => $content, ':uid' => $currentUserId, ':aid' => $articleId]);
        } else {
            // 新建
            $stmt = $dbh->prepare("
                INSERT INTO `articles` (`location_name`, `article_type`, `content`, `author_id`)
                VALUES (:lname, :type, :content, :uid)
            ");
            $stmt->execute([':lname' => $locName, ':type' => $articleType, ':content' => $content, ':uid' => $currentUserId]);
            $articleId = $dbh->lastInsertId();
        }

        // 记录版本
        $stmt = $dbh->prepare("
            INSERT INTO `article_versions` (`article_id`, `content`, `editor_id`, `edit_summary`)
            VALUES (:aid, :content, :uid, :summary)
        ");
        $stmt->execute([
            ':aid' => $articleId,
            ':content' => $content,
            ':uid' => $currentUserId,
            ':summary' => $editSummary,
        ]);

        $dbh->commit();
        outputJson(array_merge(
            ['success' => true, 'article_id' => (int)$articleId],
            $locationMeta
        ));
    } catch (PDOException $e) {
        $dbh->rollBack();
        outputJson(['error' => 'Database error'], 500);
    }
}

// ========== DELETE：删除文章（管理员+） ==========
if ($method === 'DELETE') {
    include_once(__DIR__ . '/../../middleware/auth.php');
    include_once(__DIR__ . '/../../middleware/role.php');
    include_once(__DIR__ . '/../../middleware/csrf.php');
    validateCsrf();

    requireRole('admin');

    $requestedLocationName = $_GET['location_name'] ?? '';
    if (!$requestedLocationName) {
        outputJson(['error' => 'Missing location_name parameter'], 400);
    }
    $locationMeta = articleLocationMeta($dbh, $requestedLocationName, $articleType);
    $locationName = $locationMeta['resolved_location_name'];

    try {
        // 查找文章
        $stmt = $dbh->prepare("SELECT `id` FROM `articles` WHERE `location_name` = :lname AND `article_type` = :type");
        $stmt->execute([':lname' => $locationName, ':type' => $articleType]);
        $article = $stmt->fetch(PDO::FETCH_ASSOC);

        if (!$article) {
            outputJson(['error' => 'Article not found'], 404);
        }

        $articleId = $article['id'];

        $dbh->beginTransaction();

        // 删除版本历史
        $stmt = $dbh->prepare("DELETE FROM `article_versions` WHERE `article_id` = :aid");
        $stmt->execute([':aid' => $articleId]);

        // 删除文章
        $stmt = $dbh->prepare("DELETE FROM `articles` WHERE `id` = :aid");
        $stmt->execute([':aid' => $articleId]);

        $dbh->commit();
        outputJson(array_merge(['success' => true], $locationMeta));
    } catch (PDOException $e) {
        $dbh->rollBack();
        outputJson(['error' => 'Database error during deletion'], 500);
    }
}

outputJson(['error' => 'Method not allowed'], 405);
