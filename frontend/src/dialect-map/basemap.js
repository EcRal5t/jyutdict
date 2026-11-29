/**
 * Vector basemap (coast, admin boundaries, rivers) decoded from
 * /data/dialect-map/basemap.bin and rendered per display tile.
 * Coordinates are integer z0 canvas pixels.
 */
import { TILE, DATA_BASE } from './constants.js';
import { makeCanvas } from './tileStore.js';

const CELL = 2048; // spatial index cell, z0 px
const MAX_CACHE = 200;

/**
 * Draw order (bottom first) and styles. width = z0 px, min = minimum screen px,
 * maxZ = hidden above this display level.
 */
export const BASEMAP_STYLES = [
    { cls: 'river4', name: '支流（小）', color: '#4f7fa8', width: 3, min: 0.5, maxZ: 1 },
    { cls: 'river3', name: '支流', color: '#4f7fa8', width: 5, min: 0.6, maxZ: 3 },
    { cls: 'river2', name: '幹流', color: '#3d6f9c', width: 9, min: 0.9, maxZ: 5 },
    { cls: 'river1', name: '大江', color: '#2f5f8c', width: 16, min: 1.4, maxZ: 5 },
    { cls: 'adm8', name: '鄉鎮界', color: '#5a4a3a', width: 2, min: 0.4, maxZ: 1, dash: [10, 8] },
    { cls: 'adm6', name: '縣界', color: '#4a3a2a', width: 4, min: 0.6, maxZ: 3, dash: [24, 10] },
    { cls: 'adm5', name: '地級市界', color: '#3a2a1a', width: 7, min: 0.9, maxZ: 5, dash: [40, 12, 8, 12] },
    { cls: 'adm4', name: '省界', color: '#2a1a0a', width: 11, min: 1.2, maxZ: 5, dash: [60, 16, 10, 16] },
    { cls: 'adm2', name: '國界', color: '#1a0a00', width: 14, min: 1.6, maxZ: 5 },
    { cls: 'coast', name: '海岸線', color: '#22384f', width: 7, min: 0.9, maxZ: 5 },
];

async function loadBasemapBuffer() {
    if (import.meta.env.PROD && typeof DecompressionStream === 'function') {
        try {
            const response = await fetch(`${DATA_BASE}/basemap-gzip.v1.bin`);
            if (response.ok && response.body) {
                return await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
            }
        } catch {
            // A browser or deployment without the gzip asset can still use the raw basemap.
        }
    }
    const response = await fetch(`${DATA_BASE}/basemap.bin`);
    if (!response.ok) throw new Error('底圖資料載入失敗');
    return response.arrayBuffer();
}

export class Basemap {
    constructor({ onReady } = {}) {
        this.onReady = onReady;
        this.ready = false;
        this.classes = new Map();
        this.cache = new Map();
        this.enabled = new Set(BASEMAP_STYLES.map((s) => s.cls));
        this.promise = null;
    }

    load() {
        if (!this.promise) {
            this.promise = Promise.all([
                fetch(`${DATA_BASE}/basemap.json`).then((r) => {
                    if (!r.ok) throw new Error('底圖索引載入失敗');
                    return r.json();
                }),
                loadBasemapBuffer(),
            ]).then(([meta, buf]) => {
                this.classes = new Map(meta.classes.map((c) => [c.name, decodeClass(buf, c)]));
                this.ready = true;
                this.onReady?.();
            }).catch((err) => {
                this.promise = null;
                throw err;
            });
        }
        return this.promise;
    }

    setEnabled(cls, on) {
        if (on) this.enabled.add(cls);
        else this.enabled.delete(cls);
        this.cache.clear();
    }

    /** Tile canvas with transparent background, or null when not loaded. */
    tile(z, x, y) {
        if (!this.ready) return null;
        const key = `${z}/${x}/${y}`;
        let c = this.cache.get(key);
        if (c) {
            c.used = performance.now();
            return c.canvas;
        }
        const canvas = makeCanvas();
        this.renderInto(canvas.getContext('2d'), z, x, y);
        this.cache.set(key, { canvas, used: performance.now() });
        if (this.cache.size > MAX_CACHE) {
            const old = [...this.cache.entries()].sort((a, b) => a[1].used - b[1].used);
            for (const [k] of old.slice(0, this.cache.size - MAX_CACHE)) this.cache.delete(k);
        }
        return canvas;
    }

    /**
     * Draw lines for the z0 rectangle [x0, y0, x0 + TILE*2^z, ...] into ctx,
     * scaled by 1/2^z. `styleZ` picks visibility (defaults to z).
     */
    renderInto(ctx, z, x, y, { styleZ = z, scale = 1 / (1 << z), ox = x * TILE * (1 << z), oy = y * TILE * (1 << z), size = TILE, enabled = this.enabled } = {}) {
        const span = size / scale;
        const bx0 = ox - 40;
        const by0 = oy - 40;
        const bx1 = ox + span + 40;
        const by1 = oy + span + 40;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (const style of BASEMAP_STYLES) {
            if (!enabled.has(style.cls) || styleZ > style.maxZ) continue;
            const data = this.classes.get(style.cls);
            if (!data) continue;
            const w = Math.max(style.min, style.width * scale);
            ctx.strokeStyle = style.color;
            ctx.lineWidth = w;
            ctx.globalAlpha = Math.min(1, 0.35 + w / 2);
            ctx.setLineDash(style.dash && w > 0.8 ? style.dash.map((d) => Math.max(2, d * scale)) : []);
            ctx.beginPath();
            const seen = new Set();
            for (let cy = Math.floor(by0 / CELL); cy <= Math.floor(by1 / CELL); cy++) {
                for (let cx = Math.floor(bx0 / CELL); cx <= Math.floor(bx1 / CELL); cx++) {
                    const list = data.grid.get(cx * 65536 + cy);
                    if (!list) continue;
                    for (const li of list) {
                        if (seen.has(li)) continue;
                        seen.add(li);
                        const b = li * 4;
                        if (data.bbox[b + 2] < bx0 || data.bbox[b] > bx1 || data.bbox[b + 3] < by0 || data.bbox[b + 1] > by1) continue;
                        let p = data.offsets[li] * 2;
                        const end = data.offsets[li + 1] * 2;
                        ctx.moveTo((data.pts[p] - ox) * scale, (data.pts[p + 1] - oy) * scale);
                        for (p += 2; p < end; p += 2) {
                            ctx.lineTo((data.pts[p] - ox) * scale, (data.pts[p + 1] - oy) * scale);
                        }
                    }
                }
            }
            ctx.stroke();
        }
        ctx.restore();
    }

    /** Lines of the given classes as a raster mask for boundary selection. */
    strokeClasses(ctx, classes, { scale, ox, oy, size, width = 2 }) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000';
        ctx.lineWidth = width;
        ctx.beginPath();
        const bx1 = ox + size[0] / scale;
        const by1 = oy + size[1] / scale;
        for (const cls of classes) {
            const data = this.classes.get(cls);
            if (!data) continue;
            for (let li = 0; li < data.count; li++) {
                const b = li * 4;
                if (data.bbox[b + 2] < ox || data.bbox[b] > bx1 || data.bbox[b + 3] < oy || data.bbox[b + 1] > by1) continue;
                let p = data.offsets[li] * 2;
                const end = data.offsets[li + 1] * 2;
                ctx.moveTo((data.pts[p] - ox) * scale, (data.pts[p + 1] - oy) * scale);
                for (p += 2; p < end; p += 2) ctx.lineTo((data.pts[p] - ox) * scale, (data.pts[p + 1] - oy) * scale);
            }
        }
        ctx.stroke();
        ctx.restore();
    }
}

function decodeClass(buf, c) {
    const counts = new Uint32Array(buf.slice(c.counts_offset, c.counts_offset + c.lines * 4));
    const starts = new Int32Array(buf.slice(c.starts_offset, c.starts_offset + c.lines * 8));
    const ndeltas = c.points - c.lines;
    const deltas = new Int16Array(buf.slice(c.deltas_offset, c.deltas_offset + ndeltas * 4));
    const pts = new Int32Array(c.points * 2);
    const offsets = new Uint32Array(c.lines + 1);
    const bbox = new Int32Array(c.lines * 4);
    const grid = new Map();
    let p = 0;
    let d = 0;
    for (let i = 0; i < c.lines; i++) {
        offsets[i] = p;
        let x = starts[i * 2];
        let y = starts[i * 2 + 1];
        let x0 = x;
        let y0 = y;
        let x1 = x;
        let y1 = y;
        pts[p * 2] = x;
        pts[p * 2 + 1] = y;
        p++;
        for (let k = 1; k < counts[i]; k++) {
            x += deltas[d++];
            y += deltas[d++];
            pts[p * 2] = x;
            pts[p * 2 + 1] = y;
            p++;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
        }
        bbox.set([x0, y0, x1, y1], i * 4);
        for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
            for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++) {
                const k = gx * 65536 + gy;
                let list = grid.get(k);
                if (!list) grid.set(k, (list = []));
                list.push(i);
            }
        }
    }
    offsets[c.lines] = p;
    return { count: c.lines, pts, offsets, bbox, grid };
}
