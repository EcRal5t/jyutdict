<?php

const DIALECT_MAP_PREVIEW_WIDTHS = [960, 1600, 3200];
// Bump this when the resize or encoding recipe changes.
const DIALECT_MAP_PREVIEW_VERSION = 1;

function dialectMapPreviewFormat() {
    if (!function_exists('imagecreatefrompng') || !function_exists('imagepng')) return null;
    return defined('IMG_WEBP_LOSSLESS') && function_exists('imagewebp') ? 'webp' : 'png';
}

function dialectMapPreviewUrl($hash, $width, $format) {
    return '/api/v1.0/dialect-map/composite?v=' . $hash
        . '&preview=' . DIALECT_MAP_PREVIEW_VERSION . '-' . $width . '.' . $format;
}

function dialectMapPreviewPath($hash, $width, $format) {
    return substr(dialectMapBlobPath($hash), 0, -4)
        . '.preview-v' . DIALECT_MAP_PREVIEW_VERSION . '-' . $width . '.' . $format;
}

function dialectMapCreatePreview($originalPath, $previewPath, $width, $format) {
    // Limit the source to one cold resize at a time, across sizes and publications.
    $lock = @fopen(dialectMapStorageDir() . '/.composite-preview-lock', 'c+b');
    if (!$lock) return false;
    $tmp = null;
    $memoryLimit = false;
    try {
        if (!flock($lock, LOCK_EX | LOCK_NB)) return false;
        clearstatcache(true, $previewPath);
        if (is_file($previewPath)) return true;

        // GD can hold two full RGBA buffers while decoding the PNG.
        if (!function_exists('ini_set') || ($memoryLimit = @ini_set('memory_limit', '256M')) === false) return false;
        $height = (int)round($width * DIALECT_MAP_COMPOSITE_H / DIALECT_MAP_COMPOSITE_W);
        $source = @imagecreatefrompng($originalPath);
        if (!$source) return false;
        $preview = @imagecreatetruecolor($width, $height);
        if (!$preview) return false;
        imagealphablending($preview, false);
        imagesavealpha($preview, true);
        if (!imagecopyresampled($preview, $source, 0, 0, 0, 0, $width, $height, imagesx($source), imagesy($source))) {
            return false;
        }
        unset($source);

        $tmp = $previewPath . '.' . bin2hex(random_bytes(6)) . '.tmp';
        $written = $format === 'webp'
            ? @imagewebp($preview, $tmp, IMG_WEBP_LOSSLESS)
            : @imagepng($preview, $tmp, 6);
        $size = $written ? @getimagesize($tmp) : false;
        return $size && $size[0] === $width && $size[1] === $height && @rename($tmp, $previewPath);
    } finally {
        unset($source, $preview);
        if ($tmp !== null && is_file($tmp)) @unlink($tmp);
        if ($memoryLimit !== false) ini_set('memory_limit', $memoryLimit);
        fclose($lock);
    }
}
