<?php
/**
 * 説明文章 API
 *
 * GET /api/v1.0/articles/about
 *     → 返回所有説明文章列表（about_pages.json）
 *
 * GET /api/v1.0/articles/about?id={id}
 *     → 返回指定文章的 Markdown 內容
 *
 * 圖片路徑：Markdown 中的 img/ 路徑需拼接 images_base 成完整 URL
 */

header('Content-Type: application/json; charset=utf-8');

// 配置
define('ABOUT_PAGES_JSON', __DIR__ . '/../../../frontend/src/data/about_pages.json');
define('MARKDOWN_DIR', __DIR__ . '/../../../frontend/src/data/markdown/');
define('ABOUT_BUILD_JSON', __DIR__ . '/../../../data/about-pages.json');

include_once(__DIR__ . '/../../core/helpers.php');


// 只允許 GET
if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    outputJson(['error' => 'Method not allowed'], 405);
}

// 構建圖片基礎 URL
$protocol = (isset($_SERVER['HTTPS']) && $_SERVER['HTTPS'] === 'on') ? 'https' : 'http';
$host = $_SERVER['HTTP_HOST'];
$imagesBase = $protocol . '://' . $host . '/img/';

// 讀取 about_pages.json
if (!file_exists(ABOUT_BUILD_JSON) && !file_exists(ABOUT_PAGES_JSON)) {
    outputJson(['error' => 'About pages config not found'], 500);
}

$pagesJson = file_get_contents(file_exists(ABOUT_BUILD_JSON) ? ABOUT_BUILD_JSON : ABOUT_PAGES_JSON);
$pages = json_decode($pagesJson, true);

if ($pages === null) {
    outputJson(['error' => 'Invalid about_pages.json'], 500);
}

// 無 id 參數：返回文章列表
$articleId = $_GET['id'] ?? null;

if (!$articleId) {
    outputPublicJson([
        'pages' => array_map(function ($page) { unset($page['content']); return $page; }, $pages),
        'images_base' => $imagesBase
    ]);
}

// 有 id 參數：返回指定文章
$page = null;
foreach ($pages as $p) {
    if ($p['id'] === $articleId) {
        $page = $p;
        break;
    }
}

if (!$page) {
    outputJson(['error' => 'Article not found'], 404);
}

// 讀取 Markdown 文件
$markdownFile = MARKDOWN_DIR . $page['file'];

if (!array_key_exists('content', $page) && !file_exists($markdownFile)) {
    outputJson(['error' => 'Markdown file not found'], 404);
}

$markdownContent = array_key_exists('content', $page) ? $page['content'] : file_get_contents($markdownFile);

// 處理圖片路徑：將 ./img/ 或 img/ 替換為說明
// Android 端可根據 images_base 自行拼接完整 URL
$markdownContent = preg_replace('/\]\((?:\.\/)?img\//', '](_IMG_BASE_/', $markdownContent);
$markdownContent = preg_replace('/src=["\'](?:\.\/)?img\//', 'src="_IMG_BASE_/', $markdownContent);

outputPublicJson([
    'id' => $page['id'],
    'title' => $page['title'],
    'file' => $page['file'],
    'content' => $markdownContent,
    'images_base' => $imagesBase
]);
