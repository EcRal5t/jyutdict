/**
 * 泛粵方音地圖投影與自適應視口算法
 * 採用雙標準緯線蘭伯特等角圓錐投影（Lambert Conformal Conic, 21°N / 25°N, 中央經線 110.5°E）
 * 兩廣區域幾乎零形變，與學術《中國語言地圖集》一致。
 */

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const UNIT_SCALE = 1000;

const PHI1 = 21.0 * DEG2RAD;
const PHI2 = 25.0 * DEG2RAD;
const PHI0 = 22.8 * DEG2RAD;
const LAM0 = 110.5 * DEG2RAD;

const LCC_N =
    Math.log(Math.cos(PHI1) / Math.cos(PHI2)) /
    Math.log(Math.tan(Math.PI / 4 + PHI2 / 2) / Math.tan(Math.PI / 4 + PHI1 / 2));

const LCC_F = (Math.cos(PHI1) * Math.pow(Math.tan(Math.PI / 4 + PHI1 / 2), LCC_N)) / LCC_N;
const LCC_RHO0 = LCC_F / Math.pow(Math.tan(Math.PI / 4 + PHI0 / 2), LCC_N);

/**
 * 預設純地理區域視角（不使用方言片區名稱，僅以自然地理方位劃分）
 */
export const PRESET_REGIONS = [
    { id: 'all', label: '全圖', bounds: null },
    { id: 'prd', label: '珠江口·江門', bounds: { minLon: 112.15, maxLon: 114.3, minLat: 21.85, maxLat: 23.4 } },
    { id: 'guangxi_east', label: '桂東南·西江', bounds: { minLon: 109.7, maxLon: 112.1, minLat: 22.15, maxLat: 24.4 } },
    { id: 'west_gulf', label: '粵西·北部灣', bounds: { minLon: 107.9, maxLon: 111.35, minLat: 21.0, maxLat: 22.6 } },
];

export const DEFAULT_LIANGGUANG_BOUNDS = {
    minLon: 106.4,
    maxLon: 114.2,
    minLat: 21.1,
    maxLat: 25.3,
};

/**
 * 檢查地點座標是否有效（自動排除 lat=0, lng=0 的歷史文獻音）
 */
export function isValidGeoLocation(loc) {
    if (!loc) return false;
    const lat = Number(loc.latitude);
    const lng = Number(loc.longitude);
    return Number.isFinite(lat) && Number.isFinite(lng) && (Math.abs(lat) > 0.01 || Math.abs(lng) > 0.01);
}

/**
 * WGS84 經緯度 -> 投影平面座標（x 右為正，y 下為正，適配 Canvas/SVG 屏幕方向）
 */
export function projectLonLat(lon, lat) {
    const clampedLat = Math.max(-80, Math.min(80, lat));
    const phi = clampedLat * DEG2RAD;
    const lam = lon * DEG2RAD;
    const rho = LCC_F / Math.pow(Math.tan(Math.PI / 4 + phi / 2), LCC_N);
    const theta = LCC_N * (lam - LAM0);
    return [
        rho * Math.sin(theta) * UNIT_SCALE,
        (rho * Math.cos(theta) - LCC_RHO0) * UNIT_SCALE,
    ];
}

/**
 * 投影平面座標 -> WGS84 經緯度
 */
export function unprojectXY(x, y) {
    const xp = x / UNIT_SCALE;
    const yp = -y / UNIT_SCALE;
    const dy = LCC_RHO0 - yp;
    const rho = Math.sign(LCC_N) * Math.hypot(xp, dy);
    if (Math.abs(rho) < 1e-12) {
        return [LAM0 * RAD2DEG, 90 * Math.sign(LCC_N)];
    }
    const theta = Math.atan2(xp, dy);
    const lam = LAM0 + theta / LCC_N;
    const phi = 2 * Math.atan(Math.pow(LCC_F / rho, 1 / LCC_N)) - Math.PI / 2;
    return [lam * RAD2DEG, phi * RAD2DEG];
}

/**
 * 投影點轉屏幕像素
 */
export function projectedToScreen(px, py, transform) {
    return [px * transform.scale + transform.tx, py * transform.scale + transform.ty];
}

/**
 * 屏幕像素轉投影座標
 */
export function screenToProjected(sx, sy, transform) {
    return [(sx - transform.tx) / transform.scale, (sy - transform.ty) / transform.scale];
}

/**
 * 根據傳入投影點列表與當前容器尺寸，自動計算無裁切的最佳縮放與居中變換。
 * 支持任意寬高比容器（桌面寬屏、平板、窄屏手機、全屏彈窗）。
 */
export function computeFitTransform(projectedPoints, width, height, options = {}) {
    const w = Math.max(120, Number(width) || 480);
    const h = Math.max(120, Number(height) || 380);
    const {
        padX = Math.max(30, Math.min(64, w * 0.11)),
        padTop = Math.max(26, Math.min(48, h * 0.10)),
        padBottom = Math.max(28, Math.min(54, h * 0.11)),
        minScale = 1.6,
        maxFitScale = 24,
        singlePointScale = Math.min(14, Math.max(7, Math.min(w, h) / 48)),
    } = options;

    const innerW = Math.max(40, w - padX * 2);
    const innerH = Math.max(40, h - padTop - padBottom);

    let pts = projectedPoints;
    if (!pts || pts.length === 0) {
        const [x0, y0] = projectLonLat(DEFAULT_LIANGGUANG_BOUNDS.minLon, DEFAULT_LIANGGUANG_BOUNDS.maxLat);
        const [x1, y1] = projectLonLat(DEFAULT_LIANGGUANG_BOUNDS.maxLon, DEFAULT_LIANGGUANG_BOUNDS.minLat);
        pts = [[x0, y0], [x1, y1]];
    }

    if (pts.length === 1) {
        const [px, py] = pts[0];
        const scale = Math.max(minScale, Math.min(maxFitScale, singlePointScale));
        return {
            scale,
            tx: w / 2 - px * scale,
            ty: h / 2 - py * scale,
        };
    }

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [px, py] of pts) {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
    }

    const spanX = Math.max(8, maxX - minX);
    const spanY = Math.max(8, maxY - minY);
    const rawScale = Math.min(innerW / spanX, innerH / spanY);
    const scale = Math.max(minScale, Math.min(maxFitScale, rawScale));

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const centerScreenX = padX + innerW / 2;
    const centerScreenY = padTop + innerH / 2;

    return {
        scale,
        tx: centerScreenX - cx * scale,
        ty: centerScreenY - cy * scale,
    };
}

/**
 * 根據經緯度包圍盒計算視圖變換（用於區域快跳按鈕）
 */
export function computeBoundsTransform(bounds, width, height, paddingRatio = 0.06) {
    const corners = [
        projectLonLat(bounds.minLon, bounds.minLat),
        projectLonLat(bounds.maxLon, bounds.minLat),
        projectLonLat(bounds.minLon, bounds.maxLat),
        projectLonLat(bounds.maxLon, bounds.maxLat),
    ];
    const padX = Math.max(18, width * paddingRatio);
    const padY = Math.max(18, height * paddingRatio);
    return computeFitTransform(corners, width, height, {
        padX,
        padTop: padY,
        padBottom: padY,
        maxFitScale: 120,
    });
}

/**
 * 以屏幕座標 (anchorX, anchorY) 為焦點縮放變換
 */
export function zoomTransformAt(transform, factor, anchorX, anchorY, minScale = 1.6, maxScale = 480) {
    const nextScale = Math.max(minScale, Math.min(maxScale, transform.scale * factor));
    const ratio = nextScale / transform.scale;
    return {
        scale: nextScale,
        tx: anchorX - (anchorX - transform.tx) * ratio,
        ty: anchorY - (anchorY - transform.ty) * ratio,
    };
}

/**
 * 夾緊平移範圍，防止用戶把畫布拖出兩廣視野外找不到
 */
export function clampTransform(transform, width, height) {
    const [bx0, by0] = projectLonLat(102.5, 28.2);
    const [bx1, by1] = projectLonLat(119.5, 17.2);
    const minSx = Math.min(bx0, bx1) * transform.scale + transform.tx;
    const maxSx = Math.max(bx0, bx1) * transform.scale + transform.tx;
    const minSy = Math.min(by0, by1) * transform.scale + transform.ty;
    const maxSy = Math.max(by0, by1) * transform.scale + transform.ty;

    let { tx, ty } = transform;
    const margin = 80;
    if (maxSx < margin) tx += margin - maxSx;
    if (minSx > width - margin) tx -= minSx - (width - margin);
    if (maxSy < margin) ty += margin - maxSy;
    if (minSy > height - margin) ty -= minSy - (height - margin);

    return { scale: transform.scale, tx, ty };
}
