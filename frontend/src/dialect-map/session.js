/**
 * Server sync: state polling, layer locks, autosave of edited tiles and the
 * public composite export.
 */
import api from '@/api/dialectMap.js';
import { TILE, BACKGROUND, DATA_BASE, LABEL_CLASSES } from './constants.js';
import { makeCanvas, TileStore } from './tileStore.js';
import { buildLayerTree, Compositor } from './compositor.js';
import { BASEMAP_STYLES } from './basemap.js';
import { drawLabelSet, collectLabels, setLabelStyles } from './labels.js';

const POLL_MS = 3000;
const POLL_HIDDEN_MS = 15000;
const HEARTBEAT_MS = 15000;
const SAVE_MS = 2500;
const BATCH = 16; // must stay below PHP max_file_uploads (default 20)
// Leave room for multipart headers and metadata within the 8 MiB request limit.
const TILE_UPLOAD_BUDGET = 7 * 1024 * 1024;
const EXPORT_DELAY_MS = 45000;
const COMPOSITE_PROPS = ['parent_id', 'position', 'kind', 'visible', 'opacity', 'blend_mode', 'has_mask', 'mask_default'];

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

function* tileUploadBatches(entries) {
    let batch = [];
    let bytes = 0;
    for (const tile of entries) {
        const size = tile.blob?.size || 0;
        if (batch.length && (batch.length === BATCH || bytes + size > TILE_UPLOAD_BUDGET)) {
            yield batch;
            batch = [];
            bytes = 0;
        }
        batch.push(tile);
        bytes += size;
    }
    if (batch.length) yield batch;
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
        this.savePromise = null;
        this.pollPromise = null;
        this.lockSeq = -1;
        this.lockObserved = '';
        this.lastActivity = 0;
        this.recovering = false;
        this.exportTimer = null;
        this.stopped = false;
        this.onUnload = () => {
            if (!this.hasPendingEdits()) api.releaseOnUnload(this.sessionKey, this.state.held);
        };
    }

    attach(engine) {
        this.engine = engine;
    }

    /** onCanvas(canvasInfo) runs before the bootstrap is applied (create the engine there). */
    async start(onCanvas, saveLabels) {
        this.saveLabels = saveLabels;
        const data = await api.state(0);
        this.state.canvas = data.canvas;
        this.state.me = data.me;
        if (this.stopped) return;
        await onCanvas?.(data.canvas);
        if (this.stopped) return;
        this.apply(data);
        this.state.ready = true;
        this.resumeExport();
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
        this.onUnload();
    }

    schedulePoll() {
        if (this.stopped) return;
        this.pollTimer = setTimeout(async () => {
            if (await this.poll()) this.recoverDrafts();
            this.schedulePoll();
        }, document.hidden ? POLL_HIDDEN_MS : POLL_MS);
    }

    async poll(fresh = false) {
        if (this.stopped) return false;
        if (this.pollPromise) {
            if (!fresh) return this.pollPromise;
            await this.pollPromise;
            return this.poll();
        }
        this.pollPromise = this.readState();
        return this.pollPromise;
    }

    async readState() {
        try {
            const data = await api.state(this.state.seq);
            if (this.stopped) return false;
            this.apply(data);
            this.state.offline = false;
            this.resumeExport();
            return true;
        } catch (err) {
            this.state.offline = true;
            return false;
        } finally {
            this.pollPromise = null;
        }
    }

    apply(data) {
        const s = this.state;
        const store = this.engine?.store;
        let treeChanged = false;
        let compositionChanged = false;
        let labelsChanged = false;
        for (const layer of data.layers || []) {
            const prev = s.layers[layer.id];
            if (prev && prev.changed_seq > layer.changed_seq) continue;
            if (layer.deleted) {
                if (prev) {
                    if (store?.dirtyEntries(layer.id).length || s.labelDirty[layer.id]) {
                        this.markConflict(layer.id, 'deleted', '圖層已被刪除，本地草稿仍保留。', prev.name);
                    }
                    delete s.layers[layer.id];
                    store?.dropLayer(layer.id, true);
                    this.engine?.forgetLayer(layer.id);
                    treeChanged = true;
                }
                continue;
            }
            if (!prev || prev.parent_id !== layer.parent_id || prev.position !== layer.position || prev.kind !== layer.kind) {
                treeChanged = true;
            }
            const masks = store?.dirtyEntries(layer.id).filter((entry) => entry.p === 1) ?? [];
            const maskCompatible = !masks.length || (layer.has_mask &&
                masks.every((entry) => entry.maskDefault === Number(layer.mask_default)));
            if (prev?.has_mask && !layer.has_mask) store?.dropLocal(layer.id, 1, true);
            if (!maskCompatible) {
                this.markConflict(layer.id, 'mask', '伺服器上的蒙版已變更，本地草稿仍保留。', layer.name);
            } else if (['deleted', 'mask'].includes(s.conflicts[layer.id]?.kind)) {
                delete s.conflicts[layer.id];
                for (const entry of store?.dirtyEntries(layer.id) ?? []) {
                    store.markDerivedDirty(entry.l, entry.p, entry.x, entry.y);
                }
            }
            // Keep local label edits that are not yet saved.
            if (layer.kind === 'labels' && s.labelDirty[layer.id]) {
                s.labelRemote[layer.id] = layer.content;
                layer.content = s.labelDraft[layer.id];
            }
            if (!prev || COMPOSITE_PROPS.some((key) => prev[key] !== layer[key]) ||
                JSON.stringify(prev.style) !== JSON.stringify(layer.style)) compositionChanged = true;
            if (layer.kind === 'labels' && JSON.stringify(prev?.content) !== JSON.stringify(layer.content)) labelsChanged = true;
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
        if (data.label_styles) this.receiveStyles(data.label_styles, data.label_styles_seq);
        if (data.locks) this.applyLocks(data);
        if (data.composite !== undefined) s.composite = data.composite;
        if (data.content_seq !== undefined) s.contentSeq = data.content_seq;
        if (data.seq !== undefined) s.seq = data.seq;
        s.lastSync = Date.now();
        if (treeChanged || compositionChanged) this.engine?.invalidateAll();
        else if (labelsChanged || (data.comments || []).length || (data.notes || []).length) this.engine?.requestRender();
    }

    receiveStyles(classes, seq) {
        const s = this.state;
        if (seq < s.labelStylesSeq) return;
        s.labelStylesSeq = seq;
        s.labelStylesRemote = classes;
        if (!s.labelStylesDirty) this.showStyles(classes);
    }

    showStyles(classes) {
        this.state.labelStyles = classes;
        setLabelStyles(classes);
        this.engine?.requestRender();
    }

    applyLocks({ locks, lock_seq: seq, lock_observed: observed }) {
        if (seq < this.lockSeq || (seq === this.lockSeq && observed <= this.lockObserved)) return;
        this.lockSeq = seq;
        this.lockObserved = observed;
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
            ? `「${s.layers[layerId]?.name || layerId}」的編輯鎖已失去，未保存的修改已保留。`
            : `已退出「${s.layers[layerId]?.name || layerId}」的編輯。`;
        if (dirty) {
            this.keepDraft(layerId);
            return;
        }
        this.engine?.store.dropLocal(layerId);
        this.engine?.forgetLayer(layerId);
        delete s.labelDirty[layerId];
        this.engine?.invalidateAll();
    }

    keepDraft(layerId) {
        const layers = this.state.recoverLayers;
        if (!layers.includes(layerId)) layers.push(layerId);
    }

    markConflict(layerId, kind, message, name = this.state.layers[layerId]?.name ?? layerId) {
        this.state.conflicts[layerId] = { kind, message, name };
        this.keepDraft(layerId);
    }

    async recoverDrafts() {
        const s = this.state;
        if (this.recovering || this.stopped || s.offline) return;
        this.recovering = true;
        try {
            for (const id of [...s.recoverLayers]) {
                if (!s.layers[id] || s.conflicts[id] || s.releasing.includes(id)) continue;
                if (!s.held.includes(id) && s.locks.some((lock) => lock.layer_id === id)) continue;
                try {
                    if (!s.held.includes(id)) await this.acquire(id);
                    await this.saveLabels?.(id);
                    await this.flush(id);
                    s.recoverLayers = s.recoverLayers.filter((layerId) => layerId !== id);
                    s.notice = `「${s.layers[id]?.name || id}」的草稿已恢復並保存。`;
                } catch {
                    // Later polls retry network failures. Conflicts stay available for inspection.
                }
            }
        } finally {
            this.recovering = false;
        }
    }

    // ---- locks ----------------------------------------------------------

    async acquire(layerId, force = false) {
        const data = await api.lock(force ? 'force' : 'acquire', this.sessionKey, layerId);
        // Use the post-acquire state to enable editing together with the latest tile pointers.
        if (!await this.poll(true)) throw new Error('已取得編輯鎖，但圖層同步失敗，請稍後再試');
        if (!this.state.held.includes(layerId)) throw new Error('編輯鎖已被接管');
        return data;
    }

    async release(layerId, saveLabels) {
        const { releasing } = this.state;
        if (releasing.includes(layerId)) return;
        releasing.push(layerId);
        try {
            await saveLabels?.(layerId);
            await this.flush(layerId);
            const data = await api.lock('release', this.sessionKey, layerId);
            this.state.held = this.state.held.filter((id) => id !== layerId);
            this.engine?.store.dropLocal(layerId);
            this.engine?.forgetLayer(layerId);
            this.engine?.invalidateAll();
            this.applyLocks(data);
            this.scheduleExport();
        } finally {
            releasing.splice(releasing.indexOf(layerId), 1);
        }
    }

    touch() {
        this.lastActivity = Date.now();
    }

    async heartbeat() {
        if (!this.state.held.length) return;
        try {
            const active = Date.now() - this.lastActivity < HEARTBEAT_MS * 2;
            const data = await api.lock('heartbeat', this.sessionKey, null, active);
            this.applyLocks(data);
        } catch (err) {
            // Next poll reports offline.
        }
    }

    // ---- autosave ---------------------------------------------------------

    pendingCount() {
        return this.engine ? this.engine.store.dirtyEntries().length : 0;
    }

    hasPendingEdits() {
        return !!(this.pendingCount() || Object.keys(this.state.labelDirty).length || this.state.labelStylesDirty ||
            this.savePromise || this.engine?.busy || this.engine?.gesture || this.engine?.pendingEdits?.size);
    }

    async flush(layerId = null) {
        const engine = this.engine;
        if (!engine) return;
        if (engine.gesture || engine.busy) throw new Error('請待目前繪畫操作完成後再保存');
        await Promise.all(engine.pendingEdits || []);
        if (this.savePromise) await this.savePromise;
        while (engine.store.dirtyEntries(layerId).length) {
            const blocked = engine.store.dirtyEntries(layerId).find((e) => this.state.conflicts[e.l]);
            if (blocked) {
                throw new Error(this.state.conflicts[blocked.l].message);
            }
            if (engine.store.dirtyEntries(layerId).some((e) => !this.state.held.includes(e.l))) {
                throw new Error('仍有未保存的圖塊，請先取得編輯鎖');
            }
            if (!await this.save(layerId, true)) throw new Error(this.state.saveError || '仍有未保存的圖塊');
        }
    }

    save(onlyLayer = null, force = false) {
        if (this.savePromise) return this.savePromise;
        if (!this.engine || this.engine.pendingEdits?.size || (!force && this.engine.gesture)) return false;
        const s = this.state;
        const entries = this.engine.store.dirtyEntries(onlyLayer)
            .filter((e) => s.held.includes(e.l) && !s.conflicts[e.l]);
        s.pending = this.engine.store.dirtyEntries().length;
        if (!entries.length) return true;
        this.savePromise = this.saveEntries(entries);
        return this.savePromise;
    }

    async saveEntries(entries) {
        const s = this.state;
        let layerId;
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
                    layerId = group[i].l;
                    await this.upload(group.slice(i, i + BATCH));
                }
            }
            s.saveError = null;
            s.lastSaved = Date.now();
            this.scheduleExport();
            return true;
        } catch (err) {
            const code = errCode(err);
            if (code === 'STALE_TILES') {
                this.markConflict(layerId, 'pixels', '伺服器上的圖塊已被他人修改，本地草稿仍保留。');
            } else if (code === 'LOCK_REQUIRED') {
                s.saveError = '編輯鎖已失效，修改未能保存。';
            } else {
                s.saveError = `保存失敗：${errMessage(err)}`;
            }
            return false;
        } finally {
            this.savePromise = null;
            s.saving = false;
            s.pending = this.engine.store.dirtyEntries().length;
        }
    }

    async upload(entries) {
        const layer = this.state.layers[entries[0].l];
        if (!layer || !this.state.held.includes(layer.id)) throw new Error('編輯鎖已失效');
        const plane = entries[0].p;
        const encoded = [];
        try {
            for (const e of entries) {
                e.uploading = true;
                const tile = { x: e.x, y: e.y, base: e.base, version: e.version, entry: e, blob: null };
                if (!this.isEmpty(e, layer)) {
                    tile.blob = await new Promise((r) => e.canvas.toBlob(r, 'image/png'));
                    if (!tile.blob) throw new Error('圖塊 PNG 編碼失敗');
                }
                encoded.push(tile);
            }
            for (const batch of tileUploadBatches(encoded)) {
                const res = await this.uploadTileBatch(layer.id, plane, batch);
                if (this.pollPromise) await this.pollPromise;
                const newHash = new Map();
                for (const [l, p, z, x, y, hash] of res.tiles || []) {
                    if (z === 0 && l === layer.id && p === plane) newHash.set(`${x}:${y}`, hash);
                }
                for (const { entry, x, y, version } of batch) {
                    const hash = newHash.get(`${x}:${y}`);
                    if (hash === undefined) throw new Error('伺服器未確認保存圖塊');
                    entry.base = hash;
                    if (entry.version === version) entry.dirty = false;
                }
                if (this.state.layers[layer.id] && this.state.seq < res.seq) {
                    for (const [l, p, z, x, y, hash] of res.tiles || []) this.engine.store.setHash(l, p, z, x, y, hash);
                }
                // Only a complete poll can acknowledge changes from other editors.
            }
        } finally {
            for (const e of entries) e.uploading = false;
            this.engine.store.releaseClean(entries);
        }
    }

    async stageMerge(layerId, entries) {
        const tiles = entries.map((entry) => ({
            ...entry, base: this.engine.store.hash(layerId, 0, 0, entry.x, entry.y),
        }));
        const staged = [];
        for (const batch of tileUploadBatches(tiles)) {
            const res = await this.uploadTileBatch(layerId, 0, batch, true);
            staged.push(...res.tiles);
        }
        return staged;
    }

    uploadTileBatch(layerId, plane, entries, stageMerge = false) {
        const form = new FormData();
        const base = {};
        const empty = [];
        for (const { x, y, blob, base: hash } of entries) {
            const key = `${x}_${y}`;
            base[key] = hash;
            if (blob) form.append(`t_${key}`, blob, `${key}.png`);
            else empty.push(key);
        }
        if (stageMerge) form.append('action', 'stage_merge');
        form.append('layer_id', String(layerId));
        form.append('plane', String(plane));
        form.append('session_key', this.sessionKey);
        form.append('base', JSON.stringify(base));
        form.append('empty', JSON.stringify(empty));
        return api.uploadTiles(form);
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
        const s = this.state;
        if (s.labelDirty[layerId] && s.layers[layerId]) {
            s.layers[layerId].content = s.labelRemote[layerId] ?? s.labelBase[layerId];
        }
        delete s.labelDirty[layerId];
        delete s.labelDraft[layerId];
        delete s.labelBase[layerId];
        delete s.labelRemote[layerId];
        s.recoverLayers = s.recoverLayers.filter((id) => id !== layerId);
        delete s.conflicts[layerId];
        s.saveError = null;
        this.engine.invalidateAll();
    }

    // ---- composite export ---------------------------------------------------

    scheduleExport() {
        if (this.stopped) return;
        clearTimeout(this.exportTimer);
        this.exportTimer = setTimeout(() => {
            this.exportTimer = null;
            this.maybeExport();
        }, EXPORT_DELAY_MS);
    }

    resumeExport() {
        if (this.state.contentSeq > 0 && this.needsExport() && !this.exportTimer && !this.state.exporting) this.scheduleExport();
    }

    needsExport() {
        const c = this.state.composite;
        return !c || (c.seq || 0) < this.state.contentSeq;
    }

    async maybeExport() {
        if (!this.needsExport() || this.state.exporting) return;
        if (this.state.offline || this.hasPendingEdits()) {
            this.scheduleExport();
            return;
        }
        try {
            await this.exportComposite();
        } catch (err) {
            this.state.exportError = errMessage(err);
            this.scheduleExport();
        }
    }

    async exportComposite(onProgress) {
        const s = this.state;
        s.exporting = true;
        s.exportError = null;
        try {
            const snapshot = await api.state(0);
            const blob = await renderComposite(this.engine.basemap, snapshot, onProgress);
            await api.uploadComposite(blob, snapshot.content_seq, (f) => onProgress?.(0.8 + f * 0.2));
            await this.poll(true);
        } finally {
            s.exporting = false;
        }
    }
}

let sealPromise = null;
function loadSeal() {
    if (!sealPromise) {
        sealPromise = Promise.all([
            fetch(`${DATA_BASE}/fixed.json`).then((r) => {
                if (!r.ok) throw new Error('公開圖圖章設定載入失敗');
                return r.json();
            }),
            fetch(`${DATA_BASE}/seal.png`).then((r) => {
                if (!r.ok) throw new Error('公開圖圖章載入失敗');
                return r.blob();
            }),
        ]).then(async ([fixed, seal]) => [fixed, await createImageBitmap(seal)]).catch((err) => {
            sealPromise = null;
            throw err;
        });
    }
    return sealPromise;
}

/**
 * Render the public composite at the old map's size (z0 / 4 = display level 2):
 * background, paint tree, basemap (multiply), labels, seal, date, attribution.
 */
export async function renderComposite(basemap, snapshot, onProgress) {
    const [W, H] = snapshot.canvas.composite;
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
    const layers = new Map(snapshot.layers.map((layer) => [layer.id, layer]));
    const tree = buildLayerTree(layers.values());
    const store = new TileStore({ getLayer: (id) => layers.get(id), onTileChange() {}, onImageLoaded() {} });
    const isVisible = (layer) => !!layer.visible;
    const compositor = new Compositor(store, { getTree: () => tree, isVisible, strict: true });
    for (const data of snapshot.tiles) store.setHash(...data);
    await document.fonts?.ready;
    let done = 0;
    try {
        for (let ty = 0; ty < rows; ty++) {
            for (let tx = 0; tx < cols; tx++) {
                for (let attempt = 0; ; attempt++) {
                    tctx.setTransform(1, 0, 0, 1, 0, 0);
                    tctx.globalCompositeOperation = 'source-over';
                    tctx.clearRect(0, 0, TILE, TILE);
                    if (compositor.renderInto(tctx, z, tx, ty)) break;
                    if (attempt > 200) throw new Error('圖塊載入逾時，匯出中止');
                    await new Promise((r) => setTimeout(r, 100));
                }
                ctx.drawImage(tile, tx * TILE, ty * TILE);
                done++;
                onProgress?.((done / (cols * rows)) * 0.6);
            }
        }
    } finally {
        store.dispose();
    }
    await basemap.load();
    ctx.globalCompositeOperation = 'multiply';
    const enabled = new Set(BASEMAP_STYLES.map((style) => style.cls));
    basemap.renderInto(ctx, z, 0, 0, { styleZ: z, scale, ox: 0, oy: 0, size: Math.max(W, H), enabled });
    ctx.globalCompositeOperation = 'source-over';
    const view = { scale, ox: 0, oy: 0, width: W, height: H };
    drawLabelSet(ctx, collectLabels(tree, isVisible), view, {
        collide: true, minPx: 0, classes: snapshot.label_styles ?? LABEL_CLASSES,
    });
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
        releasing: [],
        recoverLayers: [],
        labelBase: {},
        labelDraft: {},
        labelRemote: {},
        comments: {},
        notes: {},
        labelStyles: null,
        labelStylesRemote: null,
        labelStylesSeq: -1,
        labelStylesDirty: false,
        composite: null,
        labelDirty: {},
        saving: false,
        pending: 0,
        saveError: null,
        conflicts: {},
        lastSaved: null,
        lastSync: null,
        offline: false,
        notice: null,
        exporting: false,
        exportError: null,
    };
}
