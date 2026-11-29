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

const LABEL_BASE = { center: -1.9, width: 1.3, spread: false, halo: null, minZoom: -9, maxZoom: 9 };

/**
 * Default label class styles (the server keeps the shared copy). `size` is the
 * nominal z0 size (used for spread letter spacing); on-screen font size is
 * minPx + (maxPx - minPx) * (1 + tanh((log2(zoom) - center) / width)) / 2.
 */
export const LABEL_CLASSES = {
    major: { ...LABEL_BASE, name: '片區大字', size: 300, weight: 900, minPx: 8, maxPx: 150, priority: 40, spread: true },
    county: { ...LABEL_BASE, name: '縣/區/大鎮', size: 120, weight: 700, minPx: 4, maxPx: 60, priority: 30 },
    town: { ...LABEL_BASE, name: '鎮/村', size: 60, weight: 700, minPx: 3, maxPx: 30, priority: 20 },
    note: { ...LABEL_BASE, name: '來源註', size: 40, weight: 700, minPx: 2, maxPx: 20, priority: 10 },
};

export const NOTE_KINDS = {
    reference: { name: '參考資料', short: '書', color: '#2563eb' },
    todo: { name: '待調查', short: '查', color: '#d97706' },
    dispute: { name: '有爭議', short: '爭', color: '#D32913' },
    note: { name: '備註', short: '註', color: '#6b7280' },
};

export const NOTE_STATUSES = {
    open: '待查',
    verified: '已核實',
    resolved: '已解決',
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

export function canMergePaintLayers(source, target) {
    return source?.kind === 'paint' && target?.kind === 'paint' && source.visible && target.visible &&
        source.blend_mode === 'normal' && target.blend_mode === 'normal' &&
        !source.style?.hatch && !target.style?.hatch && !target.has_mask && target.opacity === 1;
}
