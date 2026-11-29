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

export function buildLayerTree(layers) {
    const byParent = new Map();
    for (const layer of layers) {
        if (layer.deleted) continue;
        const parent = layer.parent_id ?? 0;
        if (!byParent.has(parent)) byParent.set(parent, []);
        byParent.get(parent).push(layer);
    }
    const build = (parent) => (byParent.get(parent) || [])
        .sort((a, b) => a.position - b.position || a.id - b.id)
        .map((layer) => ({ layer, children: layer.kind === 'group' ? build(layer.id) : [] }));
    return build(0);
}

export class Compositor {
    constructor(store, { getTree, isVisible, strict = false }) {
        this.store = store;
        this.getTree = getTree;
        this.isVisible = isVisible;
        this.strict = strict;
        this.cache = new Map();
        this.pool = [];
        this.doubtTile = null;
        // Screen px → tile px for hatch spacing, per display level (see setHatchScale).
        this.hatchBase = 1;
        this.hatchZ0 = 1;
    }

    /**
     * Hatch spacing is fixed in screen px. Tiles at z ≥ 1 are shown at roughly
     * 1:1, z0 tiles may be magnified, so z0 gets its own factor.
     */
    setHatchScale(base, z0) {
        if (base === this.hatchBase && z0 === this.hatchZ0) return false;
        const z0Only = base === this.hatchBase;
        this.hatchBase = base;
        this.hatchZ0 = z0;
        for (const [key, c] of this.cache) {
            if (!z0Only || key.startsWith('0/')) c.valid = false;
        }
        return true;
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
            if (layer.kind === 'labels' || !this.isVisible(layer) || layer.opacity <= 0) continue;
            if (layer.kind === 'group') {
                if (layer.blend_mode === 'pass-through' && !layer.has_mask) {
                    if (layer.opacity >= 1) {
                        complete = this.drawNodes(ctx, node.children, z, x, y, depth) && complete;
                    } else {
                        // Blend the children against the real backdrop, then interpolate the entire group.
                        const [tile, group] = this.temp(depth + 1);
                        group.drawImage(ctx.canvas, 0, 0);
                        complete = this.drawNodes(group, node.children, z, x, y, depth + 1) && complete;
                        ctx.save();
                        ctx.globalAlpha = layer.opacity;
                        ctx.globalCompositeOperation = 'destination-out';
                        ctx.fillStyle = '#000';
                        ctx.fillRect(0, 0, TILE, TILE);
                        ctx.globalCompositeOperation = 'lighter';
                        ctx.drawImage(tile, 0, 0);
                        ctx.restore();
                    }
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
            if (this.strict && t.state === 'error') throw new Error(`圖層「${layer.name}」的圖塊載入失敗`);
            if (t.state === 'loading' || t.state === 'error') {
                complete = false;
                continue;
            }
            if (t.state === 'empty') continue;
            const hatch = layer.style && layer.style.hatch;
            if (!layer.has_mask && layer.kind !== 'doubt' && !hatch) {
                this.blit(ctx, t.src, layer);
                continue;
            }
            const [tc, tctx] = this.temp(depth + 1);
            tctx.drawImage(t.src, 0, 0);
            if (hatch) this.drawHatch(tctx, hatch, z, x, y);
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
        if (this.strict && m.state === 'error') throw new Error(`圖層「${layer.name}」的蒙版載入失敗`);
        if (m.state === 'loading' || m.state === 'error') return false;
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

    /** Keep only diagonal stripes of the tile's pixels, continuous across tiles. */
    drawHatch(tctx, hatch, z, x, y) {
        const k = z === 0 ? this.hatchZ0 : this.hatchBase;
        const spacing = Math.max(1.5, hatch.spacing * k);
        const width = Math.min(spacing, Math.max(0.5, hatch.width * k));
        const a = (hatch.angle * Math.PI) / 180;
        // Line direction (screen y points down) and its normal.
        const dx = Math.cos(a);
        const dy = -Math.sin(a);
        const nx = -dy;
        const ny = dx;
        const gx = x * TILE;
        const gy = y * TILE;
        const ds = [[0, 0], [TILE, 0], [0, TILE], [TILE, TILE]].map(([u, v]) => (gx + u) * nx + (gy + v) * ny);
        const d0 = Math.floor(Math.min(...ds) / spacing) - 1;
        const d1 = Math.ceil(Math.max(...ds) / spacing) + 1;
        const cx = gx + TILE / 2;
        const cy = gy + TILE / 2;
        const dc = cx * nx + cy * ny;
        const L = TILE * 1.5;
        if (!this.stripes) this.stripes = makeCanvas();
        const sctx = this.stripes.getContext('2d');
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.clearRect(0, 0, TILE, TILE);
        sctx.strokeStyle = '#000';
        sctx.lineWidth = width;
        sctx.beginPath();
        for (let i = d0; i <= d1; i++) {
            // Point on line i closest to the tile centre, in tile coordinates.
            const off = i * spacing - dc;
            const px = cx + nx * off - gx;
            const py = cy + ny * off - gy;
            sctx.moveTo(px - dx * L, py - dy * L);
            sctx.lineTo(px + dx * L, py + dy * L);
        }
        sctx.stroke();
        tctx.globalCompositeOperation = 'destination-in';
        tctx.drawImage(this.stripes, 0, 0);
        tctx.globalCompositeOperation = 'source-over';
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
