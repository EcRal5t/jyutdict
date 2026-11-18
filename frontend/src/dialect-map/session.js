/**
 * Server sync: state polling, layer locks, autosave of edited tiles and the
 * public composite export.
 */
import api from '@/api/dialectMap.js';
import { TILE, BACKGROUND, DATA_BASE } from './constants.js';
import { makeCanvas } from './tileStore.js';
import { drawLabelSet, collectLabels, setLabelStyles } from './labels.js';

const POLL_MS = 3000;
const POLL_HIDDEN_MS = 15000;
const HEARTBEAT_MS = 15000;
const SAVE_MS = 2500;
const BATCH = 16; // must stay below PHP max_file_uploads (default 20)
const EXPORT_DELAY_MS = 45000;

export const ATTRIBUTION = '底圖：© OpenStreetMap contributors (ODbL)；HydroRIVERS';

function randomKey() {
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function errCode(err) {
    return err?.response?.data?.code || null;
}

export function errMessage(err) {
    return err?.response?.data?.error || err?.message || String(err);
}

export class Session {
    /**
     * state: reactive object owned by Vue (see createState()).
     * engine: MapEngine (set later via attach()).
     */
    constructor(state) {
        this.state = state;
        this.engine = null;
        this.sessionKey = randomKey();
        state.sessionKey = this.sessionKey;
        this.timers = [];
        this.saving = false;
        this.polling = false;
        this.lastActivity = 0;
        this.exportTimer = null;
        this.stopped = false;
        this.onUnload = () => api.releaseOnUnload(this.sessionKey, this.state.held);
    }

    attach(engine) {
        this.engine = engine;
    }

    /** onCanvas(canvasInfo) runs before the bootstrap is applied (create the engine there). */
    async start(onCanvas) {
        const data = await api.state(0);
        this.state.canvas = data.canvas;
        this.state.me = data.me;
        await onCanvas?.(data.canvas);
        this.apply(data);
        this.state.ready = true;
        this.schedulePoll();
        this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS));
        this.timers.push(setInterval(() => this.save(), SAVE_MS));
        window.addEventListener('pagehide', this.onUnload);
    }

    stop() {
        this.stopped = true;
        for (const t of this.timers) clearInterval(t);
        clearTimeout(this.pollTimer);
        clearTimeout(this.exportTimer);
        window.removeEventListener('pagehide', this.onUnload);
        if (this.state.held.length) api.releaseOnUnload(this.sessionKey, this.state.held);
    }

    schedulePoll() {
        if (this.stopped) return;
        this.pollTimer = setTimeout(async () => {
            await this.poll();
            this.schedulePoll();
        }, document.hidden ? POLL_HIDDEN_MS : POLL_MS);
    }

    async poll() {
        if (this.polling) return;
        this.polling = true;
        try {
            const data = await api.state(this.state.seq);
            this.apply(data);
            this.state.offline = false;
        } catch (err) {
            this.state.offline = true;
        } finally {
            this.polling = false;
        }
    }

    apply(data) {
        const s = this.state;
        const store = this.engine?.store;
        let treeChanged = false;
        for (const layer of data.layers || []) {
            const prev = s.layers[layer.id];
            if (layer.deleted) {
                if (prev) {
                    delete s.layers[layer.id];
                    store?.dropLayer(layer.id);
                    this.engine?.forgetLayer(layer.id);
                    treeChanged = true;
                }
                continue;
            }
            if (!prev || prev.parent_id !== layer.parent_id || prev.position !== layer.position || prev.kind !== layer.kind) {
                treeChanged = true;
            }
            if (prev && prev.has_mask && !layer.has_mask) store?.dropLocal(layer.id, 1);
            // Keep local label edits that are not yet saved.
            if (prev && prev.kind === 'labels' && s.labelDirty[layer.id]) layer.content = prev.content;
            s.layers[layer.id] = layer;
        }
        if (treeChanged) s.treeVersion++;
        for (const [l, p, z, x, y, hash] of data.tiles || []) {
            if (!s.layers[l]) continue;
            store?.setHash(l, p, z, x, y, hash);
        }
        for (const c of data.comments || []) s.comments[c.id] = c;
        for (const n of data.notes || []) {
            if (n.deleted) delete s.notes[n.id];
            else s.notes[n.id] = n;
        }
        if (data.label_styles && !s.labelStylesDirty) {
            s.labelStyles = data.label_styles;
            setLabelStyles(data.label_styles);
            this.engine?.requestRender();
        }
        if (data.locks) this.applyLocks(data.locks);
        if (data.composite !== undefined) s.composite = data.composite;
        if (data.content_seq !== undefined) s.contentSeq = data.content_seq;
        if (data.seq !== undefined) s.seq = Math.max(s.seq, data.seq);
        s.lastSync = Date.now();
        if ((data.layers || []).length) this.engine?.invalidateAll();
        else if ((data.comments || []).length || (data.notes || []).length) this.engine?.requestRender();
    }

    applyLocks(locks) {
        const s = this.state;
        s.locks = locks;
        const hint = this.sessionKey.slice(0, 6);
        const mine = locks.filter((l) => l.user_id === s.me?.user_id && l.session_key_hint === hint).map((l) => l.layer_id);
        for (const id of s.held) {
            if (!mine.includes(id)) this.lockLost(id);
        }
        s.held = mine;
    }

    lockLost(layerId) {
        const s = this.state;
        const dirty = this.engine?.store.dirtyEntries(layerId).length || s.labelDirty[layerId];
        s.notice = dirty
            ? `「${s.layers[layerId]?.name || layerId}」的編輯鎖已失去，未保存的修改已丟棄。`
            : `已退出「${s.layers[layerId]?.name || layerId}」的編輯。`;
        this.engine?.store.dropLocal(layerId);
        this.engine?.forgetLayer(layerId);
        delete s.labelDirty[layerId];
        this.engine?.invalidateAll();
    }

    // ---- locks ----------------------------------------------------------

    async acquire(layerId, force = false) {
        const data = await api.lock(force ? 'force' : 'acquire', this.sessionKey, layerId);
        this.state.held = [...new Set([...this.state.held, layerId])];
        this.applyLocks(data.locks);
        // Make sure we edit the newest tiles.
        await this.poll();
        return data;
    }

    async release(layerId) {
        await this.flush(layerId);
        const data = await api.lock('release', this.sessionKey, layerId);
        this.state.held = this.state.held.filter((id) => id !== layerId);
        this.engine?.store.dropLocal(layerId);
        this.engine?.forgetLayer(layerId);
        this.applyLocks(data.locks);
        this.scheduleExport();
    }

    touch() {
        this.lastActivity = Date.now();
    }

    async heartbeat() {
        if (!this.state.held.length) return;
        try {
            const active = Date.now() - this.lastActivity < HEARTBEAT_MS * 2;
            const data = await api.lock('heartbeat', this.sessionKey, null, active);
            this.applyLocks(data.locks);
        } catch (err) {
            // Next poll reports offline.
        }
    }

    // ---- autosave ---------------------------------------------------------

    pendingCount() {
        return this.engine ? this.engine.store.dirtyEntries().length : 0;
    }

    async flush(layerId = null) {
        for (let i = 0; i < 50; i++) {
            await this.save(layerId, true);
            const left = this.engine.store.dirtyEntries(layerId).length;
            if (!left) return;
            if (this.state.saveError) throw new Error(this.state.saveError);
        }
    }

    async save(onlyLayer = null, force = false) {
        if (this.saving || !this.engine) return;
        if (!force && this.engine.gesture) return; // don't upload mid-stroke
        const s = this.state;
        const entries = this.engine.store.dirtyEntries(onlyLayer).filter((e) => s.held.includes(e.l) && !e.uploading);
        s.pending = this.engine.store.dirtyEntries().length;
        if (!entries.length) return;
        this.saving = true;
        s.saving = true;
        try {
            const groups = new Map();
            for (const e of entries) {
                const k = `${e.l}:${e.p}`;
                if (!groups.has(k)) groups.set(k, []);
                groups.get(k).push(e);
            }
            for (const group of groups.values()) {
                for (let i = 0; i < group.length; i += BATCH) {
                    await this.upload(group.slice(i, i + BATCH));
                }
            }
            s.saveError = null;
            s.lastSaved = Date.now();
            this.scheduleExport();
        } catch (err) {
            const code = errCode(err);
            if (code === 'STALE_TILES') {
                s.saveError = '伺服器上的圖塊已被他人修改，請放棄本地修改後重試。';
                s.staleLayer = entries[0].l;
            } else if (code === 'LOCK_REQUIRED') {
                s.saveError = '編輯鎖已失效，修改未能保存。';
            } else {
                s.saveError = `保存失敗：${errMessage(err)}`;
            }
        } finally {
            this.saving = false;
            s.saving = false;
            s.pending = this.engine.store.dirtyEntries().length;
        }
    }

    async upload(entries) {
        const layer = this.state.layers[entries[0].l];
        if (!layer) return;
        const plane = entries[0].p;
        const form = new FormData();
        const base = {};
        const empty = [];
        const versions = new Map();
        for (const e of entries) {
            e.uploading = true;
            versions.set(e, e.version);
            const key = `${e.x}_${e.y}`;
            base[key] = e.base;
            if (this.isEmpty(e, layer)) {
                empty.push(key);
            } else {
                const blob = await new Promise((r) => e.canvas.toBlob(r, 'image/png'));
                form.append(`t_${key}`, blob, `${key}.png`);
            }
        }
        form.append('layer_id', String(layer.id));
        form.append('plane', String(plane));
        form.append('session_key', this.sessionKey);
        form.append('base', JSON.stringify(base));
        form.append('empty', JSON.stringify(empty));
        try {
            const res = await api.uploadTiles(form);
            const newHash = new Map();
            for (const [l, p, z, x, y, hash] of res.tiles || []) {
                if (z === 0 && l === layer.id && p === plane) newHash.set(`${x}:${y}`, hash);
            }
            for (const e of entries) {
                const h = newHash.get(`${e.x}:${e.y}`);
                if (h !== undefined) e.base = h;
                if (e.version === versions.get(e)) e.dirty = false;
            }
            for (const [l, p, z, x, y, hash] of res.tiles || []) this.engine.store.setHash(l, p, z, x, y, hash);
            this.state.seq = Math.max(this.state.seq, res.seq || 0);
            if (res.seq) this.state.contentSeq = Math.max(this.state.contentSeq, res.seq);
        } finally {
            for (const e of entries) e.uploading = false;
        }
    }

    isEmpty(e, layer) {
        const data = e.ctx.getImageData(0, 0, TILE, TILE).data;
        const target = e.p === 1 && Number(layer.mask_default) === 1 ? 255 : 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] !== target) return false;
        return true;
    }

    /** Throw away local edits of a layer and reload from the server. */
    discardLocal(layerId) {
        this.engine.store.dropLocal(layerId);
        this.engine.forgetLayer(layerId);
        this.state.saveError = null;
        this.state.staleLayer = null;
        this.engine.invalidateAll();
    }

    // ---- composite export ---------------------------------------------------

    scheduleExport() {
        clearTimeout(this.exportTimer);
        this.exportTimer = setTimeout(() => this.maybeExport(), EXPORT_DELAY_MS);
    }

    needsExport() {
        const c = this.state.composite;
        return !c || (c.seq || 0) < this.state.contentSeq;
    }

    async maybeExport() {
        if (!this.needsExport() || this.state.exporting) return;
        if (this.pendingCount()) {
            this.scheduleExport();
            return;
        }
        try {
            await this.exportComposite();
        } catch (err) {
            this.state.exportError = errMessage(err);
        }
    }

    async exportComposite(onProgress) {
        const s = this.state;
        s.exporting = true;
        s.exportError = null;
        try {
            const basedOn = s.contentSeq;
            const blob = await renderComposite(this.engine, s, onProgress);
            await api.uploadComposite(blob, basedOn, (f) => onProgress?.(0.8 + f * 0.2));
            await this.poll();
        } finally {
            s.exporting = false;
        }
    }
}

let sealPromise = null;
function loadSeal() {
    if (!sealPromise) {
        sealPromise = Promise.all([
            fetch(`${DATA_BASE}/fixed.json`).then((r) => r.json()),
            fetch(`${DATA_BASE}/seal.png`).then((r) => r.blob()).then((b) => createImageBitmap(b)),
        ]);
    }
    return sealPromise;
}

/**
 * Render the public composite at the old map's size (z0 / 4 = display level 2):
 * background, paint tree, basemap (multiply), labels, seal, date, attribution.
 */
export async function renderComposite(engine, state, onProgress) {
    const [W, H] = state.canvas.composite;
    const z = 2;
    const scale = 1 / (1 << z);
    const canvas = makeCanvas(W, H);
    const ctx = canvas.getContext('2d');
    // iPadOS caps canvas area; detect a dead canvas.
    ctx.fillStyle = '#010203';
    ctx.fillRect(W - 1, H - 1, 1, 1);
    if (ctx.getImageData(W - 1, H - 1, 1, 1).data[2] !== 3) {
        throw new Error('此裝置無法建立整幅畫布，請在電腦上匯出公開圖');
    }
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, W, H);
    const cols = Math.ceil(W / TILE);
    const rows = Math.ceil(H / TILE);
    const tile = makeCanvas();
    const tctx = tile.getContext('2d');
    let done = 0;
    // Hatch spacing is in screen px; the composite is shown at 1:1.
    engine.exporting = true;
    engine.compositor.setHatchScale(1, 1);
    try {
    for (let ty = 0; ty < rows; ty++) {
        for (let tx = 0; tx < cols; tx++) {
            for (let attempt = 0; ; attempt++) {
                tctx.setTransform(1, 0, 0, 1, 0, 0);
                tctx.globalCompositeOperation = 'source-over';
                tctx.clearRect(0, 0, TILE, TILE);
                if (engine.compositor.renderInto(tctx, z, tx, ty)) break;
                if (attempt > 200) throw new Error('圖塊載入逾時，匯出中止');
                await new Promise((r) => setTimeout(r, 100));
            }
            ctx.drawImage(tile, tx * TILE, ty * TILE);
            done++;
            onProgress?.((done / (cols * rows)) * 0.6);
        }
    }
    } finally {
        engine.exporting = false;
        engine.requestRender();
    }
    await engine.basemap.load();
    ctx.globalCompositeOperation = 'multiply';
    engine.basemap.renderInto(ctx, z, 0, 0, { styleZ: z, scale, ox: 0, oy: 0, size: Math.max(W, H) });
    ctx.globalCompositeOperation = 'source-over';
    const view = { scale, ox: 0, oy: 0, width: W, height: H };
    drawLabelSet(ctx, collectLabels(engine.host.getTree(), (l) => !!l.visible), view, { collide: engine.labelCollide, minPx: 0 });
    onProgress?.(0.7);
    const [fixed, seal] = await loadSeal();
    ctx.drawImage(seal, fixed.seal.x, fixed.seal.y, fixed.seal.w, fixed.seal.h);
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    ctx.font = '700 22px "Noto Serif HK", "Noto Serif TC", serif';
    ctx.fillStyle = 'rgba(0,0,0,0.75)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`最後更新 ${date}`, W - 24, H - 18);
    ctx.font = '400 16px Inter, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(ATTRIBUTION, 24, H - 18);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    onProgress?.(0.8);
    if (!blob) throw new Error('PNG 編碼失敗');
    return blob;
}

export function createState() {
    return {
        ready: false,
        canvas: null,
        me: null,
        seq: 0,
        contentSeq: 0,
        sessionKey: '',
        layers: {},
        treeVersion: 0,
        locks: [],
        held: [],
        comments: {},
        notes: {},
        labelStyles: null,
        labelStylesDirty: false,
        composite: null,
        labelDirty: {},
        saving: false,
        pending: 0,
        saveError: null,
        staleLayer: null,
        lastSaved: null,
        lastSync: null,
        offline: false,
        notice: null,
        exporting: false,
        exportError: null,
    };
}
