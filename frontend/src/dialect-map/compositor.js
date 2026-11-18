/**
 * Composites the raster layer tree (groups, paint and doubt layers, masks,
 * blend modes) into cached 512 px tiles per display level.
 */
import { TILE, compositeOp } from './constants.js';
import { makeCanvas } from './tileStore.js';

const MAX_CACHE = 160;
const DOUBT_PERIOD = 96; // z0 px between question marks

function makeDoubtPattern() {
    const c = makeCanvas(DOUBT_PERIOD, DOUBT_PERIOD);
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '900 60px "Noto Serif HK", "Noto Serif TC", serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('？', DOUBT_PERIOD * 0.3, DOUBT_PERIOD * 0.3);
    ctx.fillText('？', DOUBT_PERIOD * 0.8, DOUBT_PERIOD * 0.8);
    return c;
}

export class Compositor {
    constructor(store, { getTree, isVisible }) {
        this.store = store;
        this.getTree = getTree;
        this.isVisible = isVisible;
        this.cache = new Map();
        this.pool = [];
        this.doubtTile = null;
    }

    invalidate(z, x, y) {
        const c = this.cache.get(`${z}/${x}/${y}`);
        if (c) c.valid = false;
    }

    invalidateAll() {
        for (const c of this.cache.values()) c.valid = false;
    }

    cached(z, x, y) {
        return this.cache.get(`${z}/${x}/${y}`) || null;
    }

    /** Return a tile composite; renders when invalid. complete=false if inputs were loading. */
    render(z, x, y) {
        const key = `${z}/${x}/${y}`;
        let c = this.cache.get(key);
        if (c && c.valid) {
            c.used = performance.now();
            return c;
        }
        if (!c) {
            c = { canvas: makeCanvas(), valid: false, complete: false, used: 0 };
            this.cache.set(key, c);
            this.evict();
        }
        const ctx = c.canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, TILE, TILE);
        const complete = this.drawNodes(ctx, this.getTree(), z, x, y, 0);
        c.valid = complete;
        c.complete = complete;
        c.used = performance.now();
        return c;
    }

    /** Render without caching into a caller-supplied context (export). */
    renderInto(ctx, z, x, y) {
        return this.drawNodes(ctx, this.getTree(), z, x, y, 0);
    }

    evict() {
        if (this.cache.size <= MAX_CACHE) return;
        const entries = [...this.cache.entries()].sort((a, b) => a[1].used - b[1].used);
        for (const [key] of entries.slice(0, this.cache.size - MAX_CACHE)) {
            this.cache.delete(key);
        }
    }

    temp(depth) {
        while (this.pool.length <= depth) this.pool.push(makeCanvas());
        const c = this.pool[depth];
        const ctx = c.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, TILE, TILE);
        return [c, ctx];
    }

    drawNodes(ctx, nodes, z, x, y, depth) {
        let complete = true;
        for (const node of nodes) {
            const layer = node.layer;
            if (layer.kind === 'labels' || !this.isVisible(layer)) continue;
            if (layer.kind === 'group') {
                if (layer.blend_mode === 'pass-through' && !layer.has_mask) {
                    complete = this.drawNodes(ctx, node.children, z, x, y, depth) && complete;
                    continue;
                }
                const [tc, tctx] = this.temp(depth + 1);
                complete = this.drawNodes(tctx, node.children, z, x, y, depth + 1) && complete;
                const ok = this.applyMask(tctx, layer, z, x, y);
                if (ok === null) continue;
                complete = ok && complete;
                this.blit(ctx, tc, layer);
                continue;
            }
            const t = this.store.tile(layer.id, 0, z, x, y);
            if (t.state === 'loading') {
                complete = false;
                continue;
            }
            if (t.state === 'empty') continue;
            if (!layer.has_mask && layer.kind !== 'doubt') {
                this.blit(ctx, t.src, layer);
                continue;
            }
            const [tc, tctx] = this.temp(depth + 1);
            tctx.drawImage(t.src, 0, 0);
            if (layer.kind === 'doubt') this.drawDoubt(tctx, z, x, y);
            const ok = this.applyMask(tctx, layer, z, x, y);
            if (ok === null) continue;
            complete = ok && complete;
            this.blit(ctx, tc, layer);
        }
        return complete;
    }

    /** true = applied/none, false = mask loading, null = layer fully hidden. */
    applyMask(tctx, layer, z, x, y) {
        if (!layer.has_mask) return true;
        const m = this.store.tile(layer.id, 1, z, x, y);
        if (m.state === 'loading') return false;
        if (m.state === 'empty') return Number(layer.mask_default) === 1 ? true : null;
        tctx.globalCompositeOperation = 'destination-in';
        tctx.drawImage(m.src, 0, 0);
        tctx.globalCompositeOperation = 'source-over';
        return true;
    }

    blit(ctx, src, layer) {
        ctx.globalAlpha = layer.opacity;
        ctx.globalCompositeOperation = compositeOp(layer.blend_mode);
        ctx.drawImage(src, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
    }

    drawDoubt(tctx, z, x, y) {
        if (!this.doubtTile) this.doubtTile = makeDoubtPattern();
        const s = 1 / (1 << z);
        const pattern = tctx.createPattern(this.doubtTile, 'repeat');
        // Align the pattern to canvas coordinates so it is seamless across tiles.
        const ox = -(x * TILE / s) % DOUBT_PERIOD;
        const oy = -(y * TILE / s) % DOUBT_PERIOD;
        pattern.setTransform(new DOMMatrix([s, 0, 0, s, ox * s, oy * s]));
        tctx.globalCompositeOperation = 'source-atop';
        tctx.fillStyle = pattern;
        tctx.fillRect(0, 0, TILE, TILE);
        tctx.globalCompositeOperation = 'source-over';
    }
}
