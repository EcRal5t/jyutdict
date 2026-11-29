/**
 * Raster editing on full-resolution (z0) tiles of one layer plane:
 * brush/eraser strokes, smudge, blur, fills and gradients. Every operation
 * records before/after snapshots for undo.
 */
import { TILE } from './constants.js';
import { makeCanvas } from './tileStore.js';
import { drawRegion, regionBox } from './selection.js';

const TILE_BYTES = TILE * TILE * 4;
const FILL_WORKING_BYTES = 192 * 1024 * 1024;

function copyCanvas(src) {
    const c = makeCanvas(src.width, src.height);
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
}

function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function tilesIn(x0, y0, x1, y1, cols, rows) {
    const out = [];
    for (let ty = Math.max(0, Math.floor(y0 / TILE)); ty <= Math.min(rows - 1, Math.floor(y1 / TILE)); ty++) {
        for (let tx = Math.max(0, Math.floor(x0 / TILE)); tx <= Math.min(cols - 1, Math.floor(x1 / TILE)); tx++) {
            out.push([tx, ty]);
        }
    }
    return out;
}

/**
 * An undoable edit on one layer plane. Tiles are snapshotted on first touch.
 */
export class Edit {
    constructor(store, layerId, plane, label) {
        this.store = store;
        this.layerId = layerId;
        this.plane = plane;
        this.label = label;
        this.tiles = new Map();
        this.bytes = 0;
    }

    touch(ed) {
        const key = `${ed.x}:${ed.y}`;
        let t = this.tiles.get(key);
        if (!t) {
            t = { ed, before: copyCanvas(ed.canvas), wasDirty: ed.dirty };
            this.tiles.set(key, t);
        }
        return t;
    }

    finish() {
        for (const [key, { ed, before, wasDirty }] of this.tiles) {
            const oldCtx = before.getContext('2d');
            const old = oldCtx.getImageData(0, 0, TILE, TILE);
            const next = ed.ctx.getImageData(0, 0, TILE, TILE);
            const oldPixels = new Uint32Array(old.data.buffer);
            const nextPixels = new Uint32Array(next.data.buffer);
            let x0 = TILE, y0 = TILE, x1 = 0, y1 = 0;
            for (let y = 0; y < TILE; y++) {
                for (let x = 0; x < TILE; x++) {
                    const i = y * TILE + x;
                    if (oldPixels[i] === nextPixels[i]) continue;
                    x0 = Math.min(x0, x);
                    y0 = Math.min(y0, y);
                    x1 = Math.max(x1, x + 1);
                    y1 = Math.max(y1, y + 1);
                }
            }
            if (x1 <= x0) {
                ed.dirty = wasDirty;
                this.store.releaseClean([ed]);
                this.tiles.delete(key);
                continue;
            }
            const w = x1 - x0;
            const h = y1 - y0;
            const full = w === TILE && h === TILE;
            this.tiles.set(key, {
                x: ed.x, y: ed.y, x0, y0,
                before: full ? old : oldCtx.getImageData(x0, y0, w, h),
                after: full ? next : ed.ctx.getImageData(x0, y0, w, h),
            });
            this.bytes += w * h * 8;
        }
        return this.tiles.size > 0;
    }

    cancel() {
        for (const { ed, before, wasDirty } of this.tiles.values()) {
            const { ctx } = ed;
            ctx.globalCompositeOperation = 'copy';
            ctx.drawImage(before, 0, 0);
            ctx.globalCompositeOperation = 'source-over';
            this.store.markEdited(ed);
            ed.dirty = wasDirty;
            this.store.releaseClean([ed]);
        }
    }

    async restore(which, canRestore) {
        const tiles = [...this.tiles.values()];
        const entries = await Promise.all(tiles.map(({ x, y }) =>
            this.store.ensureEditable(this.layerId, this.plane, x, y)));
        if (!canRestore()) return false;
        for (const [i, ed] of entries.entries()) {
            const tile = tiles[i];
            ed.ctx.putImageData(tile[which], tile.x0, tile.y0);
            this.store.markEdited(ed);
        }
        return true;
    }
}

export class Painter {
    constructor({ store, selection, cols, rows, onEdit }) {
        this.store = store;
        this.selection = selection;
        this.cols = cols;
        this.rows = rows;
        this.onEdit = onEdit;
        this.stroke = null;
        this.smudge = null;
    }

    // ---- brush & eraser (stroke buffer per tile) ----------------------

    /**
     * opts: { layerId, plane, mode: 'paint'|'erase', color, size, hardness, opacity, flow, label }
     */
    beginStroke(opts) {
        this.stroke = {
            ...opts,
            edit: new Edit(this.store, opts.layerId, opts.plane, opts.label),
            buffers: new Map(),
            last: null,
            residual: 0,
            dab: this.makeDab(opts),
        };
    }

    makeDab({ color, size, hardness }) {
        const d = Math.max(2, Math.ceil(size));
        const c = makeCanvas(d, d);
        const ctx = c.getContext('2d');
        const [r, g, b] = hexToRgb(color || '#000000');
        const grad = ctx.createRadialGradient(d / 2, d / 2, 0, d / 2, d / 2, d / 2);
        const h = Math.min(0.98, Math.max(0, hardness));
        grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
        grad.addColorStop(h, `rgba(${r},${g},${b},1)`);
        // Smoothstep-ish falloff.
        for (let k = 1; k <= 4; k++) {
            const t = k / 5;
            const a = 1 - t * t * (3 - 2 * t);
            grad.addColorStop(h + (1 - h) * t, `rgba(${r},${g},${b},${a.toFixed(3)})`);
        }
        grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, d, d);
        return c;
    }

    strokeTo(x, y, pressure = 1) {
        const s = this.stroke;
        if (!s) return;
        const p = { x, y, pressure };
        if (!s.last) {
            this.dabAt(p);
            s.last = p;
            this.recompose();
            return;
        }
        const dx = x - s.last.x;
        const dy = y - s.last.y;
        const dist = Math.hypot(dx, dy);
        const spacing = Math.max(1, s.size * 0.12);
        let t = spacing - s.residual;
        while (t <= dist) {
            const f = t / dist;
            this.dabAt({
                x: s.last.x + dx * f,
                y: s.last.y + dy * f,
                pressure: s.last.pressure + (pressure - s.last.pressure) * f,
            });
            t += spacing;
        }
        s.residual = dist - (t - spacing);
        s.last = p;
        this.recompose();
    }

    dabAt({ x, y, pressure }) {
        const s = this.stroke;
        const size = s.size * (s.pressureSize ? Math.max(0.1, pressure) : 1);
        // Flow is the coverage of one pass over a point; spread it over the
        // ~1/0.12 dabs that overlap there so soft edges stay soft.
        const flow = s.flow * (s.pressureOpacity ? pressure : 1);
        const alpha = 1 - (1 - Math.min(0.999, flow)) ** 0.12;
        const r = size / 2;
        for (const [tx, ty] of tilesIn(x - r, y - r, x + r, y + r, this.cols, this.rows)) {
            const key = `${tx}:${ty}`;
            let buf = s.buffers.get(key);
            if (!buf) {
                buf = { canvas: makeCanvas(), tx, ty, dirty: true, ed: null, pending: false };
                s.buffers.set(key, buf);
            }
            const ctx = buf.canvas.getContext('2d');
            ctx.globalAlpha = alpha;
            ctx.drawImage(s.dab, x - r - tx * TILE, y - r - ty * TILE, size, size);
            ctx.globalAlpha = 1;
            buf.dirty = true;
        }
    }

    /** Apply stroke buffers to tiles: tile = before ∘ (buffer ∩ selection) × opacity. */
    recompose() {
        const s = this.stroke;
        if (!s) return;
        for (const buf of s.buffers.values()) {
            if (!buf.dirty) continue;
            if (!buf.ed) {
                buf.ed = this.store.editableNow(s.layerId, s.plane, buf.tx, buf.ty);
                if (!buf.ed) {
                    if (!buf.pending) {
                        buf.pending = true;
                        const stroke = s;
                        this.store.ensureEditable(s.layerId, s.plane, buf.tx, buf.ty).then(() => {
                            if (this.stroke === stroke) {
                                buf.pending = false;
                                buf.dirty = true;
                                this.recomposeOne(stroke, buf);
                            }
                        }).catch(() => {});
                    }
                    continue;
                }
            }
            this.recomposeOne(s, buf);
        }
    }

    recomposeOne(s, buf) {
        if (!buf.ed) buf.ed = this.store.editableNow(s.layerId, s.plane, buf.tx, buf.ty);
        if (!buf.ed) return;
        const t = s.edit.touch(buf.ed);
        const tmp = this.tmp || (this.tmp = makeCanvas());
        const tctx = tmp.getContext('2d');
        tctx.globalCompositeOperation = 'copy';
        tctx.drawImage(buf.canvas, 0, 0);
        tctx.globalCompositeOperation = 'source-over';
        this.selection.clip(tctx, buf.tx * TILE, buf.ty * TILE, 1);
        const ctx = buf.ed.canvas.getContext('2d');
        ctx.globalCompositeOperation = 'copy';
        ctx.drawImage(t.before, 0, 0);
        ctx.globalCompositeOperation = s.mode === 'erase' ? 'destination-out' : 'source-over';
        ctx.globalAlpha = s.opacity;
        ctx.drawImage(tmp, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        buf.dirty = false;
        this.store.markEdited(buf.ed);
    }

    async endStroke(cancel = false) {
        const s = this.stroke;
        if (!s) return null;
        this.stroke = null;
        try {
            if (!cancel) {
                const pending = [...s.buffers.values()].filter((b) => !b.ed);
                await Promise.all(pending.map(async (b) => {
                    b.ed = await this.store.ensureEditable(s.layerId, s.plane, b.tx, b.ty);
                }));
                for (const b of pending) this.recomposeOne(s, b);
                return s.edit.finish() ? s.edit : null;
            }
        } catch {
            cancel = true;
            throw new Error('圖塊載入失敗，已撤銷整筆，請重試');
        } finally {
            if (cancel) {
                s.edit.cancel();
            }
        }
    }

    // ---- region read/write (smudge, blur) ----------------------------

    /** Ensure tiles around a rect are editable; returns true if all ready now. */
    prepare(layerId, plane, x0, y0, x1, y1) {
        let ready = true;
        for (const [tx, ty] of tilesIn(x0, y0, x1, y1, this.cols, this.rows)) {
            if (!this.store.editableNow(layerId, plane, tx, ty)) {
                ready = false;
                this.store.ensureEditable(layerId, plane, tx, ty).catch(() => {});
            }
        }
        return ready;
    }

    readRegion(layerId, plane, x0, y0, w, h) {
        const c = makeCanvas(w, h);
        const ctx = c.getContext('2d');
        for (const [tx, ty] of tilesIn(x0, y0, x0 + w - 1, y0 + h - 1, this.cols, this.rows)) {
            const ed = this.store.editableNow(layerId, plane, tx, ty);
            if (!ed) return null;
            ctx.drawImage(ed.canvas, tx * TILE - x0, ty * TILE - y0);
        }
        return c;
    }

    writeRegion(edit, layerId, plane, src, x0, y0) {
        const w = src.width;
        const h = src.height;
        for (const [tx, ty] of tilesIn(x0, y0, x0 + w - 1, y0 + h - 1, this.cols, this.rows)) {
            const ed = this.store.editableNow(layerId, plane, tx, ty);
            if (!ed) continue;
            edit.touch(ed);
            const ctx = ed.canvas.getContext('2d');
            ctx.save();
            ctx.beginPath();
            ctx.rect(x0 - tx * TILE, y0 - ty * TILE, w, h);
            ctx.clip();
            ctx.globalCompositeOperation = 'copy';
            ctx.drawImage(src, x0 - tx * TILE, y0 - ty * TILE);
            ctx.restore();
            this.store.markEdited(ed);
        }
    }

    softMask(ctx, d, hardness) {
        const g = ctx.createRadialGradient(d / 2, d / 2, 0, d / 2, d / 2, d / 2);
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(Math.min(0.95, hardness), 'rgba(0,0,0,1)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.globalCompositeOperation = 'destination-in';
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, d, d);
        ctx.globalCompositeOperation = 'source-over';
    }

    /** opts: { layerId, plane, kind: 'smudge'|'blur', size, hardness, strength, label } */
    beginFilter(opts) {
        this.smudge = { ...opts, edit: new Edit(this.store, opts.layerId, opts.plane, opts.label), pickup: null, last: null };
    }

    filterTo(x, y, pressure = 1) {
        const s = this.smudge;
        if (!s) return;
        const pts = [];
        if (!s.last) {
            pts.push([x, y]);
        } else {
            const dist = Math.hypot(x - s.last[0], y - s.last[1]);
            const spacing = Math.max(1, s.size * 0.2);
            const n = Math.floor(dist / spacing);
            for (let i = 1; i <= n; i++) pts.push([s.last[0] + ((x - s.last[0]) * i) / n, s.last[1] + ((y - s.last[1]) * i) / n]);
            if (!n) return;
        }
        for (const [px, py] of pts) this.filterDab(px, py, pressure);
        s.last = pts[pts.length - 1];
    }

    filterDab(x, y, pressure) {
        const s = this.smudge;
        const d = Math.max(4, Math.round(s.size));
        const x0 = Math.round(x - d / 2);
        const y0 = Math.round(y - d / 2);
        if (!this.prepare(s.layerId, s.plane, x0, y0, x0 + d, y0 + d)) return;
        const region = this.readRegion(s.layerId, s.plane, x0, y0, d, d);
        if (!region) return;
        const strength = Math.min(1, s.strength * (s.pressureOpacity ? pressure : 1));
        const dab = makeCanvas(d, d);
        const dctx = dab.getContext('2d');
        if (s.kind === 'blur') {
            // Downscale/upscale blur works everywhere (Safari lacks ctx.filter on older iPadOS).
            const k = Math.max(2, Math.round(d / 12));
            const small = makeCanvas(Math.max(1, Math.round(d / k)), Math.max(1, Math.round(d / k)));
            const sctx = small.getContext('2d');
            sctx.imageSmoothingQuality = 'high';
            sctx.drawImage(region, 0, 0, small.width, small.height);
            dctx.imageSmoothingQuality = 'high';
            dctx.drawImage(small, 0, 0, d, d);
        } else {
            if (!s.pickup) {
                s.pickup = region;
                return;
            }
            dctx.drawImage(s.pickup, 0, 0);
        }
        // k = soft brush mask ∩ selection.
        const mask = makeCanvas(d, d);
        const mctx = mask.getContext('2d');
        mctx.fillStyle = '#000';
        mctx.fillRect(0, 0, d, d);
        this.softMask(mctx, d, s.hardness);
        this.selection.clip(mctx, x0, y0, 1, d, d);
        dctx.globalCompositeOperation = 'destination-in';
        dctx.drawImage(mask, 0, 0);
        dctx.globalCompositeOperation = 'source-over';
        const out = makeCanvas(d, d);
        const octx = out.getContext('2d');
        octx.drawImage(region, 0, 0);
        octx.globalAlpha = strength;
        // Premultiplied lerp towards the dab, including transparency:
        // out = region × (1 − k) + dab × k.
        octx.globalCompositeOperation = 'destination-out';
        octx.drawImage(mask, 0, 0);
        octx.globalCompositeOperation = 'lighter';
        octx.drawImage(dab, 0, 0);
        octx.globalCompositeOperation = 'source-over';
        octx.globalAlpha = 1;
        this.writeRegion(s.edit, s.layerId, s.plane, out, x0, y0);
        if (s.kind === 'smudge') {
            const pctx = s.pickup.getContext('2d');
            pctx.globalAlpha = 0.25;
            pctx.drawImage(out, 0, 0);
            pctx.globalAlpha = 1;
        }
    }

    endFilter(cancel = false) {
        const s = this.smudge;
        this.smudge = null;
        if (cancel) {
            s?.edit.cancel();
            return null;
        }
        return s && s.edit.finish() ? s.edit : null;
    }

    // ---- fills ----------------------------------------------------------

    /**
     * Fill inside region ∩ selection (region may be null = selection/bbox only).
     * draw(ctx, tx0, ty0) paints the fill content for a z0 tile in tile-local px.
     */
    async fill({ layerId, plane, region, bbox, draw, mode = 'paint', opacity = 1, label }) {
        const box = region ? regionBox(region) : bbox;
        if (!box) return null;
        const tiles = tilesIn(box[0], box[1], box[2], box[3], this.cols, this.rows);
        // Editable canvas plus worst-case before/after pixels for every touched tile.
        if (tiles.length * TILE_BYTES * 3 > FILL_WORKING_BYTES) throw new Error('填充範圍過大，請先縮小選區');
        const edit = new Edit(this.store, layerId, plane, label);
        await Promise.all(tiles.map(([tx, ty]) => this.store.ensureEditable(layerId, plane, tx, ty)));
        const tmp = makeCanvas();
        const tctx = tmp.getContext('2d');
        for (const [tx, ty] of tiles) {
            const ed = this.store.editableNow(layerId, plane, tx, ty);
            if (!ed) continue;
            tctx.globalCompositeOperation = 'source-over';
            tctx.clearRect(0, 0, TILE, TILE);
            draw(tctx, tx * TILE, ty * TILE);
            if (region) {
                tctx.globalCompositeOperation = 'destination-in';
                drawRegion(tctx, region, tx * TILE, ty * TILE, 1);
                tctx.globalCompositeOperation = 'source-over';
            }
            this.selection.clip(tctx, tx * TILE, ty * TILE, 1);
            edit.touch(ed);
            const ctx = ed.canvas.getContext('2d');
            if (mode === 'replace') {
                // Clear the covered area first, so the content replaces it.
                const cov = makeCanvas();
                const cctx = cov.getContext('2d');
                cctx.fillStyle = '#fff';
                cctx.fillRect(0, 0, TILE, TILE);
                if (region) {
                    cctx.globalCompositeOperation = 'destination-in';
                    drawRegion(cctx, region, tx * TILE, ty * TILE, 1);
                }
                this.selection.clip(cctx, tx * TILE, ty * TILE, 1);
                ctx.globalAlpha = opacity;
                ctx.globalCompositeOperation = 'destination-out';
                ctx.drawImage(cov, 0, 0);
            }
            ctx.globalAlpha = opacity;
            ctx.globalCompositeOperation = mode === 'erase' ? 'destination-out' : 'source-over';
            ctx.drawImage(tmp, 0, 0);
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';
            this.store.markEdited(ed);
        }
        return edit.finish() ? edit : null;
    }
}
