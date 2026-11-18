/**
 * Selection mask stored as tiles at SEL_Z (half resolution). No tiles and
 * `active=false` means "no selection" (everything editable).
 *
 * A "region" is { canvas, x0, y0, scale }: an alpha mask whose pixel (i, j)
 * covers z0 point (x0 + i/scale, y0 + j/scale).
 */
import { TILE, SEL_Z } from './constants.js';
import { makeCanvas } from './tileStore.js';

const SPAN = TILE << SEL_Z; // z0 px covered by one selection tile

// Shared fully-selected tile; copied before any in-place change.
let FULL = null;
function fullTile() {
    if (!FULL) {
        FULL = makeCanvas();
        const ctx = FULL.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, TILE, TILE);
    }
    return FULL;
}

export function drawRegion(ctx, region, tx0, ty0, ts) {
    const w = region.canvas.width / region.scale;
    const h = region.canvas.height / region.scale;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(region.canvas, (region.x0 - tx0) * ts, (region.y0 - ty0) * ts, w * ts, h * ts);
}

export function regionBox(region) {
    return [region.x0, region.y0, region.x0 + region.canvas.width / region.scale, region.y0 + region.canvas.height / region.scale];
}

export class Selection {
    constructor({ canvasW, canvasH, onChange }) {
        this.cols = Math.ceil(canvasW / SPAN);
        this.rows = Math.ceil(canvasH / SPAN);
        this.tiles = new Map();
        this.active = false;
        this.version = 0;
        this.onChange = onChange;
        this.overlay = new Map();
    }

    changed() {
        this.version++;
        this.overlay.clear();
        this.onChange?.();
    }

    clear() {
        this.tiles.clear();
        this.active = false;
        this.changed();
    }

    tile(i, j, create = false) {
        const key = `${i}:${j}`;
        let c = this.tiles.get(key);
        if (c === FULL && create) {
            c = makeCanvas();
            c.getContext('2d').drawImage(FULL, 0, 0);
            this.tiles.set(key, c);
        } else if (!c && create) {
            c = makeCanvas();
            this.tiles.set(key, c);
        }
        return c || null;
    }

    /** Combine a region: mode = replace | add | subtract | intersect. */
    apply(region, mode = 'replace') {
        const [x0, y0, x1, y1] = regionBox(region);
        if (mode === 'replace') this.tiles.clear();
        if (mode === 'intersect') {
            for (const key of [...this.tiles.keys()]) {
                const [i, j] = key.split(':').map(Number);
                if (i * SPAN > x1 || (i + 1) * SPAN < x0 || j * SPAN > y1 || (j + 1) * SPAN < y0) {
                    this.tiles.delete(key);
                    continue;
                }
                const ctx = this.tile(i, j, true).getContext('2d');
                ctx.globalCompositeOperation = 'destination-in';
                drawRegion(ctx, region, i * SPAN, j * SPAN, 1 / (1 << SEL_Z));
                ctx.globalCompositeOperation = 'source-over';
            }
        } else {
            if (mode === 'subtract' && !this.active) return;
            for (let j = Math.max(0, Math.floor(y0 / SPAN)); j <= Math.min(this.rows - 1, Math.floor(y1 / SPAN)); j++) {
                for (let i = Math.max(0, Math.floor(x0 / SPAN)); i <= Math.min(this.cols - 1, Math.floor(x1 / SPAN)); i++) {
                    const c = this.tile(i, j, mode !== 'subtract');
                    if (!c) continue;
                    const ctx = c.getContext('2d');
                    ctx.globalCompositeOperation = mode === 'subtract' ? 'destination-out' : 'source-over';
                    drawRegion(ctx, region, i * SPAN, j * SPAN, 1 / (1 << SEL_Z));
                    ctx.globalCompositeOperation = 'source-over';
                }
            }
        }
        this.active = true;
        this.changed();
    }

    invert() {
        const was = this.active;
        for (let j = 0; j < this.rows; j++) {
            for (let i = 0; i < this.cols; i++) {
                const key = `${i}:${j}`;
                const old = was ? this.tiles.get(key) : null;
                if (!old) {
                    this.tiles.set(key, fullTile());
                } else if (old === FULL) {
                    this.tiles.delete(key);
                } else {
                    const c = makeCanvas();
                    const ctx = c.getContext('2d');
                    ctx.drawImage(fullTile(), 0, 0);
                    ctx.globalCompositeOperation = 'destination-out';
                    ctx.drawImage(old, 0, 0);
                    this.tiles.set(key, c);
                }
            }
        }
        this.active = true;
        this.changed();
    }

    selectAll() {
        this.tiles.clear();
        this.invert();
    }

    /** Clip ctx (covering z0 rect at scale ts, origin tx0/ty0, size w×h px) to the selection. */
    clip(ctx, tx0, ty0, ts, w = TILE, h = TILE) {
        if (!this.active) return;
        const x1 = tx0 + w / ts;
        const y1 = ty0 + h / ts;
        const tmp = makeCanvas(w, h);
        const tctx = tmp.getContext('2d');
        tctx.imageSmoothingEnabled = true;
        for (let j = Math.max(0, Math.floor(ty0 / SPAN)); j <= Math.floor((y1 - 1) / SPAN); j++) {
            for (let i = Math.max(0, Math.floor(tx0 / SPAN)); i <= Math.floor((x1 - 1) / SPAN); i++) {
                const c = this.tile(i, j);
                if (!c) continue;
                tctx.drawImage(c, (i * SPAN - tx0) * ts, (j * SPAN - ty0) * ts, SPAN * ts, SPAN * ts);
            }
        }
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(tmp, 0, 0);
        ctx.restore();
    }

    /** Rasterise the selection into a 0/1 mask of at most maxSize px per side. */
    toMask(maxSize = 1500) {
        const b = this.bbox();
        if (!b) return null;
        const scale = Math.min(1 / (1 << SEL_Z), maxSize / Math.max(b[2] - b[0], b[3] - b[1]));
        const w = Math.max(1, Math.ceil((b[2] - b[0]) * scale));
        const h = Math.max(1, Math.ceil((b[3] - b[1]) * scale));
        const c = makeCanvas(w, h);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        this.clip(ctx, b[0], b[1], scale, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        const mask = new Uint8Array(w * h);
        for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] > 127 ? 1 : 0;
        return { mask, w, h, x0: b[0], y0: b[1], scale };
    }

    /** z0 bbox of the selection, or null. */
    bbox() {
        if (!this.active || !this.tiles.size) return null;
        let b = null;
        for (const key of this.tiles.keys()) {
            const [i, j] = key.split(':').map(Number);
            const r = [i * SPAN, j * SPAN, (i + 1) * SPAN, (j + 1) * SPAN];
            b = b ? [Math.min(b[0], r[0]), Math.min(b[1], r[1]), Math.max(b[2], r[2]), Math.max(b[3], r[3])] : r;
        }
        return b;
    }

    contains(x, y) {
        if (!this.active) return true;
        const c = this.tile(Math.floor(x / SPAN), Math.floor(y / SPAN));
        if (!c) return false;
        const px = Math.floor((x % SPAN) / (1 << SEL_Z));
        const py = Math.floor((y % SPAN) / (1 << SEL_Z));
        return c.getContext('2d').getImageData(px, py, 1, 1).data[3] > 127;
    }

    /** Draw a tinted overlay plus outline-ish edge for the visible area. */
    drawOverlay(ctx, view) {
        if (!this.active) return;
        for (const [key, c] of this.tiles) {
            const [i, j] = key.split(':').map(Number);
            const sx = (i * SPAN - view.ox) * view.scale;
            const sy = (j * SPAN - view.oy) * view.scale;
            const sw = SPAN * view.scale;
            if (sx > view.width || sy > view.height || sx + sw < 0 || sy + sw < 0) continue;
            if (c === FULL) {
                ctx.fillStyle = 'rgba(40,110,230,0.22)';
                ctx.fillRect(sx, sy, sw, sw);
                continue;
            }
            let o = this.overlay.get(key);
            if (!o) {
                o = makeCanvas();
                const octx = o.getContext('2d');
                // Edge: the mask minus a shifted copy of itself.
                octx.drawImage(c, 0, 0);
                octx.globalCompositeOperation = 'source-in';
                octx.fillStyle = 'rgba(40,110,230,0.22)';
                octx.fillRect(0, 0, TILE, TILE);
                const edge = makeCanvas();
                const ectx = edge.getContext('2d');
                ectx.drawImage(c, 0, 0);
                ectx.globalCompositeOperation = 'destination-out';
                for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
                    ectx.drawImage(c, dx, dy);
                    // Treat outside the tile as selected so seams show no edge.
                    ectx.fillRect(dx > 0 ? 0 : dx < 0 ? TILE + dx : 0, dy > 0 ? 0 : dy < 0 ? TILE + dy : 0,
                        dx ? Math.abs(dx) : TILE, dy ? Math.abs(dy) : TILE);
                }
                ectx.globalCompositeOperation = 'source-in';
                ectx.fillStyle = 'rgba(20,70,200,0.95)';
                ectx.fillRect(0, 0, TILE, TILE);
                octx.globalCompositeOperation = 'source-over';
                octx.drawImage(edge, 0, 0);
                this.overlay.set(key, o);
            }
            ctx.drawImage(o, sx, sy, sw, sw);
        }
    }
}

/** Polygon (z0 points) → region at `scale`. */
export function polygonRegion(points, scale = 1 / (1 << SEL_Z)) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [x, y] of points) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
    }
    x0 = Math.floor(x0) - 2;
    y0 = Math.floor(y0) - 2;
    const w = Math.max(1, Math.ceil((x1 - x0 + 4) * scale));
    const h = Math.max(1, Math.ceil((y1 - y0 + 4) * scale));
    const canvas = makeCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    points.forEach(([x, y], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, (x - x0) * scale, (y - y0) * scale));
    ctx.closePath();
    ctx.fill();
    return { canvas, x0, y0, scale };
}

/** Region from several rings filled even-odd (holes subtract). */
export function ringsRegion(rings, scale = 1 / (1 << SEL_Z)) {
    const all = rings.flat();
    const region = polygonRegion(all, scale);
    const ctx = region.canvas.getContext('2d');
    ctx.clearRect(0, 0, region.canvas.width, region.canvas.height);
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    for (const ring of rings) {
        ring.forEach(([x, y], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, (x - region.x0) * scale, (y - region.y0) * scale));
        ctx.closePath();
    }
    ctx.fill('evenodd');
    return region;
}

/**
 * Scanline flood fill. `match(i)` gets a pixel index; returns Uint8Array mask.
 */
export function floodFill(w, h, sx, sy, match) {
    const mask = new Uint8Array(w * h);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h || !match(sy * w + sx)) return mask;
    const stack = [sx, sy];
    while (stack.length) {
        const y = stack.pop();
        let x = stack.pop();
        let i = y * w + x;
        while (x > 0 && !mask[i - 1] && match(i - 1)) {
            x--;
            i--;
        }
        let up = false;
        let down = false;
        while (x < w && !mask[i] && match(i)) {
            mask[i] = 1;
            if (y > 0) {
                const u = i - w;
                if (!mask[u] && match(u)) {
                    if (!up) {
                        stack.push(x, y - 1);
                        up = true;
                    }
                } else {
                    up = false;
                }
            }
            if (y < h - 1) {
                const d = i + w;
                if (!mask[d] && match(d)) {
                    if (!down) {
                        stack.push(x, y + 1);
                        down = true;
                    }
                } else {
                    down = false;
                }
            }
            x++;
            i++;
        }
    }
    return mask;
}

/** Mask → region canvas, optionally dilated by `grow` px. */
export function maskToRegion(mask, w, h, x0, y0, scale, grow = 0) {
    // Crop to the selected pixels (plus the dilation margin) so later fills
    // and selection updates only touch the tiles that matter.
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
            if (mask[row + x]) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                maxY = y;
            }
        }
    }
    if (maxX < 0) {
        return { canvas: makeCanvas(1, 1), x0, y0, scale };
    }
    minX = Math.max(0, minX - grow);
    minY = Math.max(0, minY - grow);
    maxX = Math.min(w - 1, maxX + grow);
    maxY = Math.min(h - 1, maxY + grow);
    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    const canvas = makeCanvas(cw, ch);
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(cw, ch);
    for (let y = 0; y < ch; y++) {
        const src = (y + minY) * w + minX;
        for (let x = 0; x < cw; x++) {
            if (mask[src + x]) img.data.fill(255, (y * cw + x) * 4, (y * cw + x) * 4 + 4);
        }
    }
    ctx.putImageData(img, 0, 0);
    for (let g = 0; g < grow; g++) {
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) ctx.drawImage(canvas, dx, dy);
    }
    return { canvas, x0: x0 + minX / scale, y0: y0 + minY / scale, scale };
}
