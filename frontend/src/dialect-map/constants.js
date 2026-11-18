export const TILE = 512;
export const MAX_Z = 5;
/** Painting needs full-resolution tiles; allow it down to this display level. */
export const MAX_PAINT_Z = 2;
/** Selections are stored at this level (half resolution) to bound memory. */
export const SEL_Z = 1;
export const DATA_BASE = '/data/dialect-map';
export const BACKGROUND = '#c7b394';

export const BLEND_LABELS = {
    'normal': '正常',
    'multiply': '正片疊底',
    'screen': '濾色',
    'overlay': '疊加',
    'darken': '變暗',
    'lighten': '變亮',
    'color-dodge': '顏色減淡',
    'color-burn': '顏色加深',
    'hard-light': '強光',
    'soft-light': '柔光',
    'difference': '差值',
    'exclusion': '排除',
    'hue': '色相',
    'saturation': '飽和度',
    'color': '顏色',
    'luminosity': '明度',
    'pass-through': '穿透',
};

export const LABEL_CLASSES = {
    // Sizes are z0 pixels (XCF font sizes x4).
    major: { name: '片區大字', size: 300, weight: 900 },
    county: { name: '縣/區/大鎮', size: 120, weight: 700 },
    town: { name: '鎮/村', size: 60, weight: 700 },
    note: { name: '來源註', size: 40, weight: 700 },
};

export const KIND_LABELS = {
    group: '圖層組',
    paint: '塗色層',
    doubt: '存疑層',
    labels: '標籤層',
};

export function compositeOp(mode) {
    return mode === 'normal' || mode === 'pass-through' ? 'source-over' : mode;
}
