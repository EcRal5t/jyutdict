/**
 * Text-object labels (place names, zone characters, source notes).
 * Label layers store [{id, text, class, x, y, vertical?, color?, group?}]
 * in z0 canvas pixels; x/y is the centre of the text block.
 */
import { LABEL_CLASSES } from './constants.js';

export const LABEL_FONT = '"Noto Serif HK", "Noto Serif TC", "Songti TC", serif';

function lines(label) {
    return String(label.text).split('\n');
}

/** Bounding box in z0 px: [x0, y0, x1, y1]. */
export function labelBox(label, measure) {
    const cls = LABEL_CLASSES[label.class] || LABEL_CLASSES.town;
    const size = cls.size;
    const ls = lines(label);
    let w;
    let h;
    if (label.vertical) {
        const longest = Math.max(...ls.map((l) => [...l].length));
        w = ls.length * size * 1.15;
        h = longest * size * 1.05;
    } else {
        const widest = Math.max(...ls.map((l) => measure(l, cls)));
        w = widest;
        h = ls.length * size * 1.2;
    }
    return [label.x - w / 2, label.y - h / 2, label.x + w / 2, label.y + h / 2];
}

let measureCtx = null;
export function measureText(text, cls) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = `${cls.weight} 100px ${LABEL_FONT}`;
    return (measureCtx.measureText(text).width / 100) * cls.size;
}

/**
 * Draw labels of one layer. `view` maps z0 → screen: sx = (x - ox) * scale.
 */
export function drawLabels(ctx, layer, view, { selectedId = null, minPx = 3 } = {}) {
    const items = Array.isArray(layer.content) ? layer.content : [];
    ctx.save();
    ctx.globalAlpha = layer.opacity;
    ctx.globalCompositeOperation = layer.blend_mode === 'normal' ? 'source-over' : layer.blend_mode;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const label of items) {
        const cls = LABEL_CLASSES[label.class] || LABEL_CLASSES.town;
        const px = cls.size * view.scale;
        if (px < minPx) continue;
        const sx = (label.x - view.ox) * view.scale;
        const sy = (label.y - view.oy) * view.scale;
        if (sx < -2000 || sy < -2000 || sx > view.width + 2000 || sy > view.height + 2000) continue;
        ctx.font = `${cls.weight} ${px}px ${LABEL_FONT}`;
        ctx.fillStyle = label.color || '#000000';
        const ls = lines(label);
        if (label.vertical) {
            const colW = px * 1.15;
            ls.forEach((line, ci) => {
                const chars = [...line];
                const cx = sx + ((ls.length - 1) / 2 - ci) * colW; // right-to-left columns
                chars.forEach((ch, i) => {
                    ctx.fillText(ch, cx, sy + (i - (chars.length - 1) / 2) * px * 1.05);
                });
            });
        } else {
            ls.forEach((line, i) => {
                ctx.fillText(line, sx, sy + (i - (ls.length - 1) / 2) * px * 1.2);
            });
        }
    }
    ctx.restore();
    if (selectedId) {
        const label = items.find((l) => l.id === selectedId);
        if (label) {
            const b = labelBox(label, measureText);
            ctx.save();
            ctx.strokeStyle = '#D32913';
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 4]);
            ctx.strokeRect((b[0] - view.ox) * view.scale - 4, (b[1] - view.oy) * view.scale - 4,
                (b[2] - b[0]) * view.scale + 8, (b[3] - b[1]) * view.scale + 8);
            ctx.restore();
        }
    }
}

/** Topmost label under a z0 point. */
export function hitLabel(layer, x, y, slop = 0) {
    const items = Array.isArray(layer.content) ? layer.content : [];
    for (let i = items.length - 1; i >= 0; i--) {
        const b = labelBox(items[i], measureText);
        if (x >= b[0] - slop && x <= b[2] + slop && y >= b[1] - slop && y <= b[3] + slop) return items[i];
    }
    return null;
}
