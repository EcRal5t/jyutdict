/**
 * Tile pointers, decoded images and local edits.
 *
 * - manifest: server tile hashes per (layer, plane, z, x, y); '' or missing = empty
 * - images:   decoded ImageBitmaps by hash (LRU)
 * - editable: full-resolution canvases of tiles this tab is editing
 * - derived:  lower-resolution canvases rebuilt from local edits, so the view
 *             stays correct before the server's pyramid arrives
 * Planes: 0 = pixels, 1 = mask (alpha = mask value).
 */
import { TILE, MAX_Z } from './constants.js';
import { tileUrl } from '@/api/dialectMap.js';

const MAX_IMAGES = 500;
const MAX_PARALLEL = 8;

export function makeCanvas(w = TILE, h = TILE) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
}

export function ctx2d(canvas) {
    return canvas.getContext('2d', { willReadFrequently: false });
}

export class TileStore {
    constructor({ getLayer, onTileChange, onImageLoaded }) {
        this.getLayer = getLayer;
        this.onTileChange = onTileChange;
        this.onImageLoaded = onImageLoaded;
        this.manifest = new Map();
        this.images = new Map();
        this.editable = new Map();
        this.derived = new Map();
        this.queue = [];
        this.active = 0;
        this.loads = new AbortController();
    }

    dispose() {
        this.loads.abort();
        for (const job of this.queue.splice(0)) job.resolve(null);
        for (const { img } of this.images.values()) img?.close?.();
        this.images.clear();
    }

    static key(l, p, z, x, y) {
        return `${l}:${p}:${z}:${x}:${y}`;
    }

    hash(l, p, z, x, y) {
        return this.manifest.get(TileStore.key(l, p, z, x, y)) || '';
    }

    /** Apply a server tile pointer. Returns true if it changed. */
    setHash(l, p, z, x, y, hash) {
        const key = TileStore.key(l, p, z, x, y);
        const prev = this.manifest.get(key) || '';
        if (prev === (hash || '')) {
            return false;
        }
        if (hash) {
            this.manifest.set(key, hash);
        } else {
            this.manifest.delete(key);
        }
        if (z === 0) {
            const ed = this.editable.get(`${l}:${p}:${x}:${y}`);
            if (ed && ed.base !== (hash || '') && !ed.dirty && !ed.uploading) {
                // Someone else changed a tile we hold a clean copy of: refresh it.
                this.editable.delete(`${l}:${p}:${x}:${y}`);
                this.pruneLocalParents(l, p, x, y);
            }
        } else {
            const local = this.derived.get(key);
            if (local) local.dirty = true;
        }
        this.onTileChange(l, p, z, x, y);
        return true;
    }

    dropLayer(l, keepDirty = false) {
        for (const key of [...this.manifest.keys()]) {
            if (key.startsWith(`${l}:`)) this.manifest.delete(key);
        }
        this.dropLocal(l, null, keepDirty);
    }

    dropLocal(l, plane = null, keepDirty = false) {
        const prefix = plane === null ? `${l}:` : `${l}:${plane}:`;
        for (const [key, entry] of this.editable) {
            if (key.startsWith(prefix) && (!keepDirty || !entry.dirty)) this.editable.delete(key);
        }
        for (const key of [...this.derived.keys()]) {
            if (key.startsWith(prefix)) this.derived.delete(key);
        }
    }

    // ---- images ---------------------------------------------------------

    image(hash) {
        let rec = this.images.get(hash);
        if (!rec) {
            rec = { img: null, promise: null, used: performance.now(), failed: false };
            this.images.set(hash, rec);
            rec.promise = new Promise((resolve) => {
                this.queue.push({ hash, rec, resolve });
                this.pump();
            });
        }
        rec.used = performance.now();
        return rec;
    }

    loadImage(hash) {
        return this.image(hash).promise;
    }

    pump() {
        while (!this.loads.signal.aborted && this.active < MAX_PARALLEL && this.queue.length) {
            const job = this.queue.shift();
            this.active++;
            fetch(tileUrl(job.hash), { credentials: 'include', cache: 'no-cache', signal: this.loads.signal })
                .then((r) => {
                    if (!r.ok) throw new Error(`tile ${r.status}`);
                    return r.blob();
                })
                .then((blob) => createImageBitmap(blob))
                .then((img) => {
                    if (this.loads.signal.aborted) {
                        img.close?.();
                        job.resolve(null);
                        return;
                    }
                    job.rec.img = img;
                    job.resolve(img);
                    this.onImageLoaded(job.hash);
                })
                .catch(() => {
                    job.rec.failed = true;
                    job.resolve(null);
                    if (this.loads.signal.aborted) return;
                    this.onImageLoaded(job.hash);
                    // Allow a retry later.
                    setTimeout(() => {
                        if (this.images.get(job.hash) === job.rec) {
                            this.images.delete(job.hash);
                            this.onImageLoaded(job.hash);
                        }
                    }, 5000);
                })
                .finally(() => {
                    this.active--;
                    this.evict();
                    this.pump();
                });
        }
    }

    evict() {
        if (this.images.size <= MAX_IMAGES) return;
        const loaded = [...this.images.entries()].filter(([, r]) => r.img).sort((a, b) => a[1].used - b[1].used);
        for (const [hash, rec] of loaded.slice(0, this.images.size - MAX_IMAGES)) {
            rec.img.close?.();
            this.images.delete(hash);
        }
    }

    // ---- reading for display -------------------------------------------

    /**
     * Source for drawing a tile: { state: 'empty' | 'ready' | 'loading', src }.
     * For masks, 'empty' means "untouched" (the layer's mask default applies).
     */
    tile(l, p, z, x, y) {
        if (z === 0) {
            const ed = this.editable.get(`${l}:${p}:${x}:${y}`);
            if (ed) return { state: 'ready', src: ed.canvas };
        } else {
            const dv = this.derived.get(TileStore.key(l, p, z, x, y));
            if (dv) {
                if (dv.dirty && !this.rebuildDerived(l, p, z, x, y, dv)) {
                    return { state: 'loading', src: null };
                }
                return { state: 'ready', src: dv.canvas };
            }
        }
        const hash = this.hash(l, p, z, x, y);
        if (!hash) return { state: 'empty', src: null };
        const rec = this.image(hash);
        if (rec.img) return { state: 'ready', src: rec.img };
        if (rec.failed) return { state: 'error', src: null };
        return { state: 'loading', src: null };
    }

    maskFillsWhite(l) {
        const layer = this.getLayer(l);
        return !!layer && Number(layer.mask_default) === 1;
    }

    // ---- local edits ----------------------------------------------------

    editableEntry(l, p, x, y) {
        return this.editable.get(`${l}:${p}:${x}:${y}`) || null;
    }

    /** Create (or return) the editable canvas of a z0 tile; async when it must load. */
    async ensureEditable(l, p, x, y) {
        const key = `${l}:${p}:${x}:${y}`;
        let ed = this.editable.get(key);
        if (ed) return ed;
        const hash = this.hash(l, p, 0, x, y);
        let img = null;
        if (hash) {
            img = await this.loadImage(hash);
            ed = this.editable.get(key);
            if (ed) return ed;
            if (this.hash(l, p, 0, x, y) !== hash) return this.ensureEditable(l, p, x, y);
            if (!img) throw new Error('Tile failed to load');
        }
        return this.createEditable(l, p, x, y, img, hash);
    }

    /** Synchronous variant: works when the tile is empty or already decoded. */
    editableNow(l, p, x, y) {
        const key = `${l}:${p}:${x}:${y}`;
        const ed = this.editable.get(key);
        if (ed) return ed;
        const hash = this.hash(l, p, 0, x, y);
        if (!hash) return this.createEditable(l, p, x, y, null, '');
        const rec = this.image(hash);
        return rec.img ? this.createEditable(l, p, x, y, rec.img, hash) : null;
    }

    createEditable(l, p, x, y, img, hash) {
        const canvas = makeCanvas();
        const ctx = canvas.getContext('2d');
        if (img) {
            ctx.drawImage(img, 0, 0);
        } else if (p === 1 && this.maskFillsWhite(l)) {
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, TILE, TILE);
        }
        const ed = { l, p, x, y, canvas, ctx, base: hash || '', dirty: false, version: 0, uploading: false,
            maskDefault: p === 1 ? Number(this.getLayer(l)?.mask_default) : null };
        this.editable.set(`${l}:${p}:${x}:${y}`, ed);
        return ed;
    }

    releaseClean(entries) {
        for (const ed of entries) {
            const { l, p, x, y } = ed;
            const key = `${l}:${p}:${x}:${y}`;
            if (!ed.dirty && !ed.uploading && this.editable.get(key) === ed && ed.base === this.hash(l, p, 0, x, y)) {
                if (ed.base && !this.images.get(ed.base)?.img) {
                    this.loadImage(ed.base).then((image) => { if (image) this.releaseClean([ed]); });
                    continue;
                }
                this.editable.delete(key);
                this.pruneLocalParents(l, p, x, y);
                this.onTileChange(l, p, 0, x, y);
            }
        }
    }

    pruneLocalParents(l, p, x, y) {
        for (let z = 1; z <= MAX_Z; z++) {
            const px = x >> z;
            const py = y >> z;
            const key = TileStore.key(l, p, z, px, py);
            const dv = this.derived.get(key);
            if (!dv) continue;
            let hasLocal = false;
            for (let i = 0; i < 4; i++) {
                const cx = px * 2 + (i % 2);
                const cy = py * 2 + (i >> 1);
                if (z === 1 ? this.editable.get(`${l}:${p}:${cx}:${cy}`)?.dirty
                    : this.derived.has(TileStore.key(l, p, z - 1, cx, cy))) {
                    hasLocal = true;
                    break;
                }
            }
            if (hasLocal) dv.dirty = true;
            else this.derived.delete(key);
            this.onTileChange(l, p, z, px, py);
        }
    }

    /** Call after drawing into an editable tile. */
    markEdited(ed) {
        ed.dirty = true;
        ed.version++;
        this.markDerivedDirty(ed.l, ed.p, ed.x, ed.y);
        this.onTileChange(ed.l, ed.p, 0, ed.x, ed.y);
    }

    markDerivedDirty(l, p, x, y) {
        for (let z = 1; z <= MAX_Z; z++) {
            const px = x >> z;
            const py = y >> z;
            const key = TileStore.key(l, p, z, px, py);
            let dv = this.derived.get(key);
            if (!dv) {
                dv = { canvas: null, dirty: true };
                this.derived.set(key, dv);
            }
            dv.dirty = true;
            this.onTileChange(l, p, z, px, py);
        }
    }

    /** Redraw a derived tile from the server image plus locally changed children. */
    rebuildDerived(l, p, z, x, y, dv) {
        let base = null;
        const hash = this.hash(l, p, z, x, y);
        if (hash) {
            const rec = this.image(hash);
            if (!rec.img) return false;
            base = rec.img;
        }
        const children = [];
        for (let j = 0; j < 2; j++) {
            for (let i = 0; i < 2; i++) {
                const cx = x * 2 + i;
                const cy = y * 2 + j;
                const local = z - 1 === 0
                    ? this.editable.get(`${l}:${p}:${cx}:${cy}`)
                    : this.derived.get(TileStore.key(l, p, z - 1, cx, cy));
                if (!local) continue;
                if (z - 1 > 0 && local.dirty && !this.rebuildDerived(l, p, z - 1, cx, cy, local)) return false;
            children.push([i, j, local.canvas]);
            }
        }
        dv.canvas ||= makeCanvas();
        const ctx = dv.canvas.getContext('2d');
        ctx.globalCompositeOperation = 'copy';
        if (base) {
            ctx.drawImage(base, 0, 0);
        } else if (p === 1 && this.maskFillsWhite(l)) {
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, TILE, TILE);
        } else {
            ctx.clearRect(0, 0, TILE, TILE);
        }
        ctx.globalCompositeOperation = 'source-over';
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        const h = TILE / 2;
        for (const [i, j, src] of children) {
            ctx.clearRect(i * h, j * h, h, h);
            ctx.drawImage(src, i * h, j * h, h, h);
        }
        dv.dirty = false;
        return true;
    }

    /** z0 tiles [x, y] of a layer plane that have content (server or local). */
    z0Tiles(l, p) {
        const out = new Map();
        const prefix = `${l}:${p}:0:`;
        for (const key of this.manifest.keys()) {
            if (key.startsWith(prefix)) {
                const [, , , x, y] = key.split(':').map(Number);
                out.set(`${x}:${y}`, [x, y]);
            }
        }
        for (const ed of this.editable.values()) {
            if (ed.l === l && ed.p === p) out.set(`${ed.x}:${ed.y}`, [ed.x, ed.y]);
        }
        return [...out.values()];
    }

    dirtyEntries(l = null) {
        return [...this.editable.values()].filter((e) => e.dirty && (l === null || e.l === l));
    }
}
