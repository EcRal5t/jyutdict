/**
 * Text-object labels (place names, zone characters, source notes).
 *
 * Label layers store [{id, text, class, x, y, vertical?, color?, rotation?,
 * spacing?, size?, path?, anchor?, area_id?}] in z0 canvas pixels; x/y is the
 * centre of the text block. Class styles are shared (see setLabelStyles):
 * the on-screen font size follows a tanh curve of the zoom level instead of
 * scaling with the canvas, and "spread" classes keep their letter spacing
 * proportional to the canvas so zone names still span their zone.
 */
import { LABEL_CLASSES } from './constants.js';

export const LABEL_FONT = '"Noto Serif HK", "Noto Serif TC", "Songti TC", serif';

let styles = LABEL_CLASSES;

/** Replace the shared class styles (object keyed by class id). */
export function setLabelStyles(classes) {
    styles = classes && Object.keys(classes).length ? classes : LABEL_CLASSES;
}

export function labelStyles() {
    return styles;
}

export function labelStyle(cls, classes = styles) {
    return classes[cls] || classes.town || Object.values(classes)[0] || LABEL_CLASSES.town;
}

/** Screen font size (CSS px) of a class at a view scale (screen px per z0 px). */
export function stylePx(style, scale) {
    const s = Math.log2(scale);
    return style.minPx + (style.maxPx - style.minPx) * (1 + Math.tanh((s - style.center) / style.width)) / 2;
}

let measureCtx = null;
const widthCache = new Map();
/** Advance of one character at 100 px. */
function charWidth(ch, weight) {
    const key = `${weight}|${ch}`;
    let w = widthCache.get(key);
    if (w === undefined) {
        if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
        measureCtx.font = `${weight} 100px ${LABEL_FONT}`;
        w = measureCtx.measureText(ch).width;
        widthCache.set(key, w);
    }
    return w;
}

function toScreen(sv, x, y) {
    return [(x - sv.ox) * sv.scale, (y - sv.oy) * sv.scale];
}

/**
 * Glyph layout in screen px: { px, font, glyphs: [{ch, x, y, rot}], box: [x0, y0, x1, y1] },
 * or null when the label is hidden at this zoom.
 */
export function layoutLabel(label, sv, { minPx = 2, force = false, classes } = {}) {
    const style = labelStyle(label.class, classes);
    const s = Math.log2(sv.scale);
    if (!force && (s < style.minZoom || s > style.maxZoom)) return null;
    const mult = label.size || 1;
    const px = stylePx(style, sv.scale) * mult;
    if (!force && px < minPx) return null;
    const base = style.spread ? style.size * mult * sv.scale : 0; // canvas-proportional size
    const extra = (label.spacing || 0) * px;
    const weight = style.weight;
    const glyphs = [];
    const lines = String(label.text).split('\n');

    if (label.path && label.path.length >= 2) {
        let pts = label.path.map(([x, y]) => toScreen(sv, x, y));
        if (pts[pts.length - 1][0] < pts[0][0]) pts = pts.slice().reverse();
        const cum = [0];
        for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
        const total = cum[cum.length - 1];
        const chars = [...lines.join('')];
        const adv = chars.map((ch) => (charWidth(ch, weight) / 100) * px + extra);
        const sum = adv.reduce((a, b) => a + b, 0);
        let centres;
        if (style.spread && sum < total) {
            centres = chars.map((_, i) => (total * (i + 0.5)) / chars.length);
        } else {
            let d = (total - sum) / 2;
            centres = adv.map((a) => {
                const c = d + a / 2;
                d += a;
                return c;
            });
        }
        let seg = 1;
        centres.forEach((d, i) => {
            const dd = Math.max(0, Math.min(total, d));
            while (seg < cum.length - 1 && cum[seg] < dd) seg++;
            const [ax, ay] = pts[seg - 1];
            const [bx, by] = pts[seg];
            const len = cum[seg] - cum[seg - 1] || 1;
            const t = (dd - cum[seg - 1]) / len;
            glyphs.push({ ch: chars[i], x: ax + (bx - ax) * t, y: ay + (by - ay) * t, rot: Math.atan2(by - ay, bx - ax) });
        });
    } else {
        const rel = [];
        if (label.vertical) {
            const advY = Math.max(px * 1.05, base * 1.05) + extra;
            const colW = Math.max(px * 1.15, base * 1.15);
            lines.forEach((line, ci) => {
                const chars = [...line];
                const cx = ((lines.length - 1) / 2 - ci) * colW; // right-to-left columns
                chars.forEach((ch, i) => rel.push([ch, cx, (i - (chars.length - 1) / 2) * advY]));
            });
        } else {
            const lineH = Math.max(px * 1.2, base * 1.2);
            lines.forEach((line, li) => {
                const chars = [...line];
                const adv = chars.map((ch) => {
                    const w = charWidth(ch, weight) / 100;
                    return Math.max(w * px, w * base) + extra;
                });
                const sum = adv.reduce((a, b) => a + b, 0) - extra;
                let x = -sum / 2;
                const y = (li - (lines.length - 1) / 2) * lineH;
                chars.forEach((ch, i) => {
                    rel.push([ch, x + (adv[i] - extra) / 2, y]);
                    x += adv[i];
                });
            });
        }
        const [cx, cy] = toScreen(sv, label.x, label.y);
        const r = ((label.rotation || 0) * Math.PI) / 180;
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        for (const [ch, x, y] of rel) glyphs.push({ ch, x: cx + x * cos - y * sin, y: cy + x * sin + y * cos, rot: r });
    }
    if (!glyphs.length) return null;
    const h = px * 0.55;
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const g of glyphs) {
        box[0] = Math.min(box[0], g.x - h);
        box[1] = Math.min(box[1], g.y - h);
        box[2] = Math.max(box[2], g.x + h);
        box[3] = Math.max(box[3], g.y + h);
    }
    return { px, font: `${weight} ${px}px ${LABEL_FONT}`, glyphs, box, style };
}

function overlaps(a, b) {
    return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

/**
 * Draw labels from several layers. entries = [{layer, label}] in stacking
 * order. With `collide`, lower-priority labels that would overlap a placed
 * one are skipped. Returns the placements [{layer, label, box}] (for hit tests).
 */
export function drawLabelSet(ctx, entries, sv, { collide = false, selected = null, minPx = 2, classes } = {}) {
    const margin = 200;
    const items = [];
    entries.forEach((e, order) => {
        const key = `${e.layer.id}:${e.label.id}`;
        const isSel = !!selected && selected.has(key);
        const lay = layoutLabel(e.label, sv, { minPx, force: isSel, classes });
        if (!lay) return;
        const b = lay.box;
        if (b[2] < -margin || b[3] < -margin || b[0] > sv.width + margin || b[1] > sv.height + margin) {
            if (!e.label.anchor) return;
        }
        items.push({ ...e, lay, order, isSel });
    });
    let shown = items;
    if (collide) {
        const ranked = items.slice().sort((a, b) => (b.isSel - a.isSel) || (b.lay.style.priority - a.lay.style.priority) || (b.lay.px - a.lay.px));
        const cell = 160;
        const grid = new Map();
        shown = [];
        for (const it of ranked) {
            const b = it.lay.box;
            const gx0 = Math.floor(b[0] / cell);
            const gy0 = Math.floor(b[1] / cell);
            const gx1 = Math.floor(b[2] / cell);
            const gy1 = Math.floor(b[3] / cell);
            let hit = false;
            if (!it.isSel) {
                outer: for (let gx = gx0; gx <= gx1; gx++) {
                    for (let gy = gy0; gy <= gy1; gy++) {
                        for (const o of grid.get(`${gx},${gy}`) || []) {
                            if (overlaps(o, b)) {
                                hit = true;
                                break outer;
                            }
                        }
                    }
                }
            }
            if (hit) continue;
            for (let gx = gx0; gx <= gx1; gx++) {
                for (let gy = gy0; gy <= gy1; gy++) {
                    const k = `${gx},${gy}`;
                    if (!grid.has(k)) grid.set(k, []);
                    grid.get(k).push(b);
                }
            }
            shown.push(it);
        }
        shown.sort((a, b) => a.order - b.order);
    }

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const it of shown) {
        const { layer, label, lay } = it;
        ctx.globalAlpha = it.opacity ?? layer.opacity;
        ctx.globalCompositeOperation = layer.blend_mode === 'normal' ? 'source-over' : layer.blend_mode;
        const color = label.color || '#000000';
        if (label.anchor) {
            const [ax, ay] = toScreen(sv, label.anchor[0], label.anchor[1]);
            const b = lay.box;
            const tx = Math.max(b[0], Math.min(b[2], ax));
            const ty = Math.max(b[1], Math.min(b[3], ay));
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.lineWidth = Math.max(1, lay.px / 24);
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(tx, ty);
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(ax, ay, Math.max(2, lay.px / 10), 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.font = lay.font;
        const halo = lay.style.halo;
        for (const pass of halo ? ['halo', 'fill'] : ['fill']) {
            if (pass === 'halo') {
                ctx.strokeStyle = halo.color;
                ctx.lineWidth = halo.width * 2;
            } else {
                ctx.fillStyle = color;
            }
            for (const g of lay.glyphs) {
                if (g.rot) {
                    ctx.save();
                    ctx.translate(g.x, g.y);
                    ctx.rotate(g.rot);
                    if (pass === 'halo') ctx.strokeText(g.ch, 0, 0);
                    else ctx.fillText(g.ch, 0, 0);
                    ctx.restore();
                } else if (pass === 'halo') {
                    ctx.strokeText(g.ch, g.x, g.y);
                } else {
                    ctx.fillText(g.ch, g.x, g.y);
                }
            }
        }
    }
    ctx.restore();
    const sel = shown.filter((it) => it.isSel);
    if (sel.length) {
        ctx.save();
        ctx.strokeStyle = '#D32913';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        for (const it of sel) {
            const b = it.lay.box;
            ctx.strokeRect(b[0] - 4, b[1] - 4, b[2] - b[0] + 8, b[3] - b[1] + 8);
            if (it.label.path) {
                ctx.setLineDash([2, 4]);
                ctx.beginPath();
                it.label.path.forEach(([x, y], i) => {
                    const [px, py] = toScreen(sv, x, y);
                    if (i) ctx.lineTo(px, py);
                    else ctx.moveTo(px, py);
                });
                ctx.stroke();
                ctx.setLineDash([6, 4]);
            }
        }
        ctx.restore();
    }
    return shown.map((it) => ({ layer: it.layer, label: it.label, box: it.lay.box }));
}

/** Topmost placement under a screen point. */
export function hitPlacement(placements, sx, sy, slop = 4, layerFirst = null) {
    let best = null;
    for (let i = placements.length - 1; i >= 0; i--) {
        const p = placements[i];
        const b = p.box;
        if (sx >= b[0] - slop && sx <= b[2] + slop && sy >= b[1] - slop && sy <= b[3] + slop) {
            if (layerFirst === null || p.layer.id === layerFirst) return p;
            if (!best) best = p;
        }
    }
    return best;
}

/** Collect [{layer, label}] of visible label layers in stacking order. */
export function collectLabels(tree, isVisible) {
    const out = [];
    const walk = (nodes, parentOpacity) => {
        for (const { layer, children } of nodes) {
            if (!isVisible(layer)) continue;
            const opacity = parentOpacity * layer.opacity;
            if (opacity <= 0) continue;
            if (layer.kind === 'group') walk(children, opacity);
            else if (layer.kind === 'labels') {
                for (const label of layer.content || []) out.push({ layer, label, opacity });
            }
        }
    };
    walk(tree, 1);
    return out;
}
