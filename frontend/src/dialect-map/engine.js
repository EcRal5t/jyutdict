/**
 * The map editor engine: view transform, rendering, pointer input and tools.
 * Vue owns the reactive state; the engine reads it through `host` callbacks
 * and reports user intents (create label, open comment, …) back through them.
 */
import { TILE, MAX_Z, MAX_PAINT_Z, SEL_Z, BACKGROUND, NOTE_KINDS } from './constants.js';
import { TileStore, makeCanvas } from './tileStore.js';
import { Compositor } from './compositor.js';
import { Basemap } from './basemap.js';
import { Selection, polygonRegion, ringsRegion, floodFill, maskToRegion } from './selection.js';
import { Painter, Edit } from './painter.js';
import { drawLabelSet, hitPlacement, collectLabels } from './labels.js';
import { traceMask, simplifyRing, ringArea, pointInRings, ringsAnchor, rgbHex } from './geometry.js';

const BRUSH_TOOLS = ['brush', 'eraser', 'smudge', 'blur'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Premultiplied box blur (radius r) of RGBA data; returns Float32Array premultiplied RGBA. */
function boxBlurPremul(data, w, h, r) {
    const n = w * h;
    const a = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
        const al = data[i * 4 + 3] / 255;
        a[i * 4] = data[i * 4] * al;
        a[i * 4 + 1] = data[i * 4 + 1] * al;
        a[i * 4 + 2] = data[i * 4 + 2] * al;
        a[i * 4 + 3] = al;
    }
    const b = new Float32Array(n * 4);
    const win = 2 * r + 1;
    // Horizontal pass a -> b, vertical pass b -> a.
    for (let y = 0; y < h; y++) {
        for (let c = 0; c < 4; c++) {
            let acc = 0;
            for (let x = -r; x <= r; x++) acc += x >= 0 && x < w ? a[(y * w + x) * 4 + c] : 0;
            for (let x = 0; x < w; x++) {
                b[(y * w + x) * 4 + c] = acc / win;
                const xo = x - r;
                const xi = x + r + 1;
                if (xo >= 0) acc -= a[(y * w + xo) * 4 + c];
                if (xi < w) acc += a[(y * w + xi) * 4 + c];
            }
        }
    }
    for (let x = 0; x < w; x++) {
        for (let c = 0; c < 4; c++) {
            let acc = 0;
            for (let y = -r; y <= r; y++) acc += y >= 0 && y < h ? b[(y * w + x) * 4 + c] : 0;
            for (let y = 0; y < h; y++) {
                a[(y * w + x) * 4 + c] = acc / win;
                const yo = y - r;
                const yi = y + r + 1;
                if (yo >= 0) acc -= b[(yo * w + x) * 4 + c];
                if (yi < h) acc += b[(yi * w + x) * 4 + c];
            }
        }
    }
    return a;
}

const MAX_UNDO = 40;
const MAX_UNDO_BYTES = 128 * 1024 * 1024;
const MIN_ZOOM = 1 / 48;
const MAX_ZOOM = 4;

export class MapEngine {
    /**
     * host: {
     *   canvasW, canvasH,
     *   getLayer(id), getTree(), isVisible(layer),
     *   activeTarget() -> { layerId, plane } | null  (editable target, lock held)
     *   tool() -> current tool settings object
     *   comments() -> array, onViewChange(), onPick(color), onLabelClick(layer, label|null, x, y),
     *   onLabelMoved(layer, label, x, y), onCommentClick(id|null, x, y),
     *   onEdit(edit), onStatus(text), onSelectionChange()
     * }
     */
    constructor(canvas, host) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.host = host;
        this.cols = Math.ceil(host.canvasW / TILE);
        this.rows = Math.ceil(host.canvasH / TILE);
        this.view = { cx: host.canvasW / 2, cy: host.canvasH / 2, zoom: 1 / 24, width: 1, height: 1, dpr: 1 };
        this.dirty = true;
        this.pointers = new Map();
        this.gesture = null;
        this.hover = null;
        this.lasso = null;
        this.gradientLine = null;
        this.labelDrag = null;
        this.selectedLabels = null; // { layerId, ids: Set }
        this.labelPlacements = [];
        this.labelCollide = true;
        this.labelMode = null; // { kind: 'path' | 'anchor', layerId, id }
        this.showNotes = true;
        this.showPlaces = false;
        this.notePlacements = [];
        this.placePlacements = [];
        this.noteCache = new WeakMap();
        this.inspectPoint = null;
        this.undoStack = [];
        this.pendingEdits = new Set();
        this.redoStack = [];
        this.showBasemap = true;
        this.showLabels = true;
        this.showComments = true;
        this.busy = false;

        this.store = new TileStore({
            getLayer: (id) => host.getLayer(id),
            onTileChange: (l, p, z, x, y) => this.onTileChange(z, x, y),
            onImageLoaded: () => this.invalidateIncomplete(),
        });
        this.compositor = new Compositor(this.store, {
            getTree: () => host.getTree(),
            isVisible: (layer) => host.isVisible(layer),
        });
        this.basemap = new Basemap({ onReady: () => this.requestRender() });
        this.selection = new Selection({
            canvasW: host.canvasW,
            canvasH: host.canvasH,
            onChange: () => {
                this.requestRender();
                host.onSelectionChange?.();
            },
        });
        this.painter = new Painter({ store: this.store, selection: this.selection, cols: this.cols, rows: this.rows });

        this.onPointerDown = this.onPointerDown.bind(this);
        this.onPointerMove = this.onPointerMove.bind(this);
        this.onPointerUp = this.onPointerUp.bind(this);
        this.onWheel = this.onWheel.bind(this);
        this.onKey = this.onKey.bind(this);
        this.resetSpace = () => { this.spaceDown = false; };
        canvas.addEventListener('pointerdown', this.onPointerDown);
        canvas.addEventListener('pointermove', this.onPointerMove);
        canvas.addEventListener('pointerup', this.onPointerUp);
        canvas.addEventListener('pointercancel', this.onPointerUp);
        canvas.addEventListener('pointerleave', () => {
            this.hover = null;
            this.requestRender();
        });
        canvas.addEventListener('wheel', this.onWheel, { passive: false });
        canvas.addEventListener('contextmenu', (e) => e.preventDefault());
        window.addEventListener('keydown', this.onKey);
        window.addEventListener('keyup', this.onKey);
        window.addEventListener('blur', this.resetSpace);
        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(canvas.parentElement);
        this.resize();
        this.basemap.load().catch(() => host.onStatus?.('底圖載入失敗'));
        this.raf = null;
    }

    destroy() {
        this.store.dispose();
        this.resizeObserver.disconnect();
        window.removeEventListener('keydown', this.onKey);
        window.removeEventListener('keyup', this.onKey);
        window.removeEventListener('blur', this.resetSpace);
        if (this.raf) cancelAnimationFrame(this.raf);
    }

    // ---- view -------------------------------------------------------------

    resize() {
        const parent = this.canvas.parentElement;
        const dpr = window.devicePixelRatio || 1;
        const w = parent.clientWidth;
        const h = parent.clientHeight;
        this.view.width = w;
        this.view.height = h;
        this.view.dpr = dpr;
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        this.canvas.style.width = `${w}px`;
        this.canvas.style.height = `${h}px`;
        this.requestRender();
    }

    /** z0 → CSS px transform info. */
    screenView() {
        const v = this.view;
        return {
            scale: v.zoom,
            ox: v.cx - v.width / 2 / v.zoom,
            oy: v.cy - v.height / 2 / v.zoom,
            width: v.width,
            height: v.height,
        };
    }

    toCanvas(clientX, clientY) {
        const r = this.canvas.getBoundingClientRect();
        const sv = this.screenView();
        return [sv.ox + (clientX - r.left) / sv.scale, sv.oy + (clientY - r.top) / sv.scale];
    }

    displayZ() {
        const px = this.view.zoom * this.view.dpr;
        return Math.max(0, Math.min(MAX_Z, Math.floor(Math.log2(1 / px) + 0.3)));
    }

    /** Smallest zoom at which painting is allowed (matches displayZ()). */
    minPaintZoom() {
        return 2 ** -(MAX_PAINT_Z + 0.7) / this.view.dpr;
    }

    canPaintAtZoom() {
        return this.displayZ() <= MAX_PAINT_Z;
    }

    setZoom(zoom, anchorClient = null) {
        zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
        if (anchorClient) {
            const [ax, ay] = this.toCanvas(anchorClient[0], anchorClient[1]);
            const k = this.view.zoom / zoom;
            this.view.cx = ax + (this.view.cx - ax) * k;
            this.view.cy = ay + (this.view.cy - ay) * k;
        }
        this.view.zoom = zoom;
        this.clampView();
        this.requestRender();
        this.host.onViewChange?.();
    }

    panBy(dx, dy) {
        this.view.cx -= dx / this.view.zoom;
        this.view.cy -= dy / this.view.zoom;
        this.clampView();
        this.requestRender();
        this.host.onViewChange?.();
    }

    centerOn(x, y, zoom = null) {
        this.view.cx = x;
        this.view.cy = y;
        if (zoom) this.view.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
        this.clampView();
        this.requestRender();
        this.host.onViewChange?.();
    }

    fit() {
        const zoom = Math.min(this.view.width / this.host.canvasW, this.view.height / this.host.canvasH) * 0.98;
        this.centerOn(this.host.canvasW / 2, this.host.canvasH / 2, zoom);
    }

    clampView() {
        this.view.cx = Math.max(0, Math.min(this.host.canvasW, this.view.cx));
        this.view.cy = Math.max(0, Math.min(this.host.canvasH, this.view.cy));
    }

    // ---- rendering ---------------------------------------------------------

    onTileChange(z, x, y) {
        this.compositor.invalidate(z, x, y);
        this.requestRender();
    }

    invalidateIncomplete() {
        for (const c of this.compositor.cache.values()) if (!c.complete) c.valid = false;
        this.requestRender();
    }

    invalidateAll() {
        this.compositor.invalidateAll();
        this.requestRender();
    }

    requestRender() {
        this.dirty = true;
        if (!this.raf) this.raf = requestAnimationFrame(() => this.render());
    }

    render() {
        this.raf = null;
        if (!this.dirty) return;
        this.dirty = false;
        const { ctx } = this;
        const v = this.view;
        const sv = this.screenView();
        // Hatch spacing is in screen px: z ≥ 1 tiles show at ~1:1, z0 tiles may be magnified.
        const mag = 2 ** Math.round(Math.log2(Math.max(1, v.zoom * v.dpr)));
        this.compositor.setHatchScale(v.dpr, v.dpr / mag);
        ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#8f8a80';
        ctx.fillRect(0, 0, v.width, v.height);
        ctx.fillStyle = BACKGROUND;
        ctx.fillRect(-sv.ox * sv.scale, -sv.oy * sv.scale, this.host.canvasW * sv.scale, this.host.canvasH * sv.scale);

        const z = this.displayZ();
        const span = TILE << z;
        const tx0 = Math.max(0, Math.floor(sv.ox / span));
        const ty0 = Math.max(0, Math.floor(sv.oy / span));
        const tx1 = Math.min(Math.ceil(this.host.canvasW / span) - 1, Math.floor((sv.ox + v.width / sv.scale) / span));
        const ty1 = Math.min(Math.ceil(this.host.canvasH / span) - 1, Math.floor((sv.oy + v.height / sv.scale) / span));
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = sv.scale * (1 << z) < 1 ? 'medium' : 'low';
        let loading = false;
        const size = span * sv.scale;
        for (let ty = ty0; ty <= ty1; ty++) {
            for (let tx = tx0; tx <= tx1; tx++) {
                const sx = (tx * span - sv.ox) * sv.scale;
                const sy = (ty * span - sv.oy) * sv.scale;
                const c = this.compositor.render(z, tx, ty);
                if (!c.complete) {
                    loading = true;
                    // Fall back to a coarser cached tile while inputs load.
                    const p = this.compositor.cached(z + 1, tx >> 1, ty >> 1);
                    if (p && p.complete) {
                        const h = TILE / 2;
                        ctx.drawImage(p.canvas, (tx & 1) * h, (ty & 1) * h, h, h, sx, sy, size + 0.5, size + 0.5);
                        continue;
                    }
                }
                ctx.drawImage(c.canvas, sx, sy, size + 0.5, size + 0.5);
            }
        }
        if (this.showBasemap && this.basemap.ready) {
            ctx.globalCompositeOperation = 'multiply';
            for (let ty = ty0; ty <= ty1; ty++) {
                for (let tx = tx0; tx <= tx1; tx++) {
                    const b = this.basemap.tile(z, tx, ty);
                    if (b) ctx.drawImage(b, (tx * span - sv.ox) * sv.scale, (ty * span - sv.oy) * sv.scale, size + 0.5, size + 0.5);
                }
            }
            ctx.globalCompositeOperation = 'source-over';
        }
        if (this.showLabels) this.drawLabelLayers(ctx, sv);
        else this.labelPlacements = [];
        if (this.showPlaces) this.drawPlaces(ctx, sv);
        else this.placePlacements = [];
        if (this.showNotes) this.drawNotes(ctx, sv);
        else this.notePlacements = [];
        this.drawOverlays(ctx, sv);
        if (loading) setTimeout(() => this.requestRender(), 250);
    }

    drawLabelLayers(ctx, sv) {
        const entries = collectLabels(this.host.getTree(), (l) => this.host.isVisible(l));
        const drag = this.labelDrag;
        if (drag?.positions) {
            for (const entry of entries) {
                if (entry.layer.id !== drag.layerId) continue;
                const label = drag.positions.get(entry.label.id);
                if (label) entry.label = { ...entry.label, ...label };
            }
        }
        const sel = this.selectedLabels
            ? new Set([...this.selectedLabels.ids].map((id) => `${this.selectedLabels.layerId}:${id}`))
            : null;
        this.labelPlacements = drawLabelSet(ctx, entries, sv, { collide: this.labelCollide, selected: sel });
    }

    /** Pins for a note: its points, or one pin on its areas. Cached per note object. */
    notePins(note) {
        let c = this.noteCache.get(note);
        if (!c) {
            const g = note.geometry || { points: [], areas: [] };
            const pins = g.points.slice();
            if (!pins.length && g.areas.length) {
                const a = ringsAnchor(g.areas);
                if (a) pins.push(a);
            }
            c = { pins };
            this.noteCache.set(note, c);
        }
        return c.pins;
    }

    drawNotes(ctx, sv) {
        const notes = this.host.notes?.() || [];
        const selectedId = this.host.selectedNoteId?.() ?? null;
        const toS = (x, y) => [(x - sv.ox) * sv.scale, (y - sv.oy) * sv.scale];
        const selected = notes.find((n) => n.id === selectedId);
        if (selected && selected.geometry.areas.length) {
            const kind = NOTE_KINDS[selected.kind] || NOTE_KINDS.note;
            ctx.save();
            ctx.beginPath();
            for (const ring of selected.geometry.areas) {
                ring.forEach(([x, y], i) => {
                    const [px, py] = toS(x, y);
                    if (i) ctx.lineTo(px, py);
                    else ctx.moveTo(px, py);
                });
                ctx.closePath();
            }
            ctx.globalAlpha = 0.14;
            ctx.fillStyle = kind.color;
            ctx.fill('evenodd');
            ctx.globalAlpha = 1;
            ctx.setLineDash([7, 5]);
            ctx.lineWidth = 2;
            ctx.strokeStyle = kind.color;
            ctx.stroke();
            ctx.restore();
        }
        // Cluster pins that would overlap; the selected note is always shown individually.
        const cell = 30;
        const cells = new Map();
        const singles = [];
        for (const note of notes) {
            for (const [x, y] of this.notePins(note)) {
                const [px, py] = toS(x, y);
                if (px < -30 || py < -30 || px > sv.width + 30 || py > sv.height + 30) continue;
                const pin = { note, x: px, y: py };
                if (note.id === selectedId) {
                    singles.push(pin);
                    continue;
                }
                const k = `${Math.floor(px / cell)},${Math.floor(py / cell)}`;
                if (!cells.has(k)) cells.set(k, []);
                cells.get(k).push(pin);
            }
        }
        const placements = [];
        ctx.save();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const list of cells.values()) {
            if (list.length === 1) {
                singles.unshift(list[0]);
                continue;
            }
            const x = list.reduce((a, p) => a + p.x, 0) / list.length;
            const y = list.reduce((a, p) => a + p.y, 0) / list.length;
            ctx.fillStyle = 'rgba(30,41,59,0.85)';
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(x, y, 12, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#fff';
            ctx.font = '700 11px Inter, sans-serif';
            ctx.fillText(String(list.length), x, y + 0.5);
            placements.push({ type: 'cluster', x, y, r: 13 });
        }
        for (const pin of singles) {
            const kind = NOTE_KINDS[pin.note.kind] || NOTE_KINDS.note;
            const sel = pin.note.id === selectedId;
            const s2 = sel ? 11 : 9;
            ctx.globalAlpha = pin.note.status === 'resolved' && !sel ? 0.55 : 1;
            ctx.fillStyle = kind.color;
            ctx.strokeStyle = sel ? '#111' : '#fff';
            ctx.lineWidth = sel ? 2.5 : 1.5;
            ctx.beginPath();
            ctx.moveTo(pin.x, pin.y);
            ctx.lineTo(pin.x - 5, pin.y - 6);
            ctx.lineTo(pin.x - s2, pin.y - 6);
            ctx.lineTo(pin.x - s2, pin.y - 6 - s2 * 2);
            ctx.lineTo(pin.x + s2, pin.y - 6 - s2 * 2);
            ctx.lineTo(pin.x + s2, pin.y - 6);
            ctx.lineTo(pin.x + 5, pin.y - 6);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#fff';
            ctx.font = `700 ${sel ? 14 : 12}px "Noto Serif HK", "Noto Serif TC", serif`;
            ctx.fillText(kind.short, pin.x, pin.y - 6 - s2);
            placements.push({ type: 'pin', note: pin.note, x: pin.x, y: pin.y - 6 - s2, r: s2 + 2 });
        }
        ctx.restore();
        this.notePlacements = placements;
    }

    drawPlaces(ctx, sv) {
        const places = this.host.places?.() || [];
        const out = [];
        const named = sv.scale >= 0.12;
        ctx.save();
        ctx.textBaseline = 'middle';
        ctx.font = '600 11px "Noto Serif HK", "Noto Serif TC", serif';
        ctx.lineJoin = 'round';
        for (const p of places) {
            const px = (p.x - sv.ox) * sv.scale;
            const py = (p.y - sv.oy) * sv.scale;
            if (px < -20 || py < -20 || px > sv.width + 20 || py > sv.height + 20) continue;
            const r = 5;
            const colors = p.colors.length ? p.colors : ['#888888'];
            colors.forEach((c, i) => {
                ctx.fillStyle = c;
                ctx.beginPath();
                ctx.moveTo(px, py);
                ctx.arc(px, py, r, -Math.PI / 2 + (i * Math.PI * 2) / colors.length, -Math.PI / 2 + ((i + 1) * Math.PI * 2) / colors.length);
                ctx.closePath();
                ctx.fill();
            });
            ctx.strokeStyle = p.flag ? '#D32913' : '#fff';
            ctx.lineWidth = p.flag ? 2.5 : 1.5;
            ctx.beginPath();
            ctx.arc(px, py, r, 0, Math.PI * 2);
            ctx.stroke();
            if (named) {
                ctx.strokeStyle = 'rgba(255,255,255,0.85)';
                ctx.lineWidth = 3;
                ctx.strokeText(p.name, px + 8, py);
                ctx.fillStyle = '#1e293b';
                ctx.fillText(p.name, px + 8, py);
            }
            out.push({ place: p, x: px, y: py });
        }
        ctx.restore();
        this.placePlacements = out;
    }

    drawOverlays(ctx, sv) {
        this.selection.drawOverlay(ctx, sv);
        if (this.lasso && this.lasso.length > 1) {
            ctx.save();
            ctx.strokeStyle = '#1d4ed8';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            this.lasso.forEach(([x, y], i) => {
                const px = (x - sv.ox) * sv.scale;
                const py = (y - sv.oy) * sv.scale;
                if (i) ctx.lineTo(px, py);
                else ctx.moveTo(px, py);
            });
            ctx.stroke();
            ctx.restore();
        }
        if (this.gradientLine) {
            const [a, b] = this.gradientLine;
            ctx.save();
            ctx.strokeStyle = '#111';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo((a[0] - sv.ox) * sv.scale, (a[1] - sv.oy) * sv.scale);
            ctx.lineTo((b[0] - sv.ox) * sv.scale, (b[1] - sv.oy) * sv.scale);
            ctx.stroke();
            ctx.restore();
        }
        if (this.showComments) {
            for (const c of this.host.comments()) {
                if (c.x === null || c.parent_id || c.deleted) continue;
                const px = (c.x - sv.ox) * sv.scale;
                const py = (c.y - sv.oy) * sv.scale;
                if (px < -20 || py < -20 || px > sv.width + 20 || py > sv.height + 20) continue;
                ctx.save();
                ctx.fillStyle = c.resolved_at ? '#6b7280' : '#D32913';
                ctx.strokeStyle = '#fff';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(px, py);
                ctx.lineTo(px - 7, py - 12);
                ctx.lineTo(px - 7, py - 26);
                ctx.lineTo(px + 7, py - 26);
                ctx.lineTo(px + 7, py - 12);
                ctx.closePath();
                ctx.fill();
                ctx.stroke();
                if (c.radius) {
                    ctx.setLineDash([4, 4]);
                    ctx.strokeStyle = c.resolved_at ? '#6b7280' : '#D32913';
                    ctx.beginPath();
                    ctx.arc(px, py, c.radius * sv.scale, 0, Math.PI * 2);
                    ctx.stroke();
                }
                ctx.restore();
            }
        }
        if (this.inspectPoint) {
            const px = (this.inspectPoint[0] - sv.ox) * sv.scale;
            const py = (this.inspectPoint[1] - sv.oy) * sv.scale;
            ctx.save();
            for (const [color, w] of [['#fff', 4], ['#111', 1.5]]) {
                ctx.strokeStyle = color;
                ctx.lineWidth = w;
                ctx.beginPath();
                ctx.moveTo(px - 12, py);
                ctx.lineTo(px - 4, py);
                ctx.moveTo(px + 4, py);
                ctx.lineTo(px + 12, py);
                ctx.moveTo(px, py - 12);
                ctx.lineTo(px, py - 4);
                ctx.moveTo(px, py + 4);
                ctx.lineTo(px, py + 12);
                ctx.stroke();
            }
            ctx.restore();
        }
        const tool = this.host.tool();
        if (this.gesture && this.gesture.kind === 'resize') {
            const g = this.gesture;
            const px = (g.anchor[0] - sv.ox) * sv.scale;
            const py = (g.anchor[1] - sv.oy) * sv.scale;
            const r = Math.max(2, (tool.size / 2) * sv.scale);
            ctx.save();
            ctx.fillStyle = 'rgba(211,41,19,0.12)';
            ctx.strokeStyle = '#D32913';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(px, py, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.font = '700 12px Inter, sans-serif';
            ctx.textAlign = 'center';
            ctx.fillStyle = '#111';
            ctx.fillText(`${Math.round(tool.size)}`, px, py - r - 6);
            ctx.restore();
            return;
        }
        if (this.hover && BRUSH_TOOLS.includes(tool.name)) {
            const r = (tool.size / 2) * sv.scale;
            const px = (this.hover[0] - sv.ox) * sv.scale;
            const py = (this.hover[1] - sv.oy) * sv.scale;
            ctx.save();
            ctx.strokeStyle = 'rgba(0,0,0,0.8)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(px, py, Math.max(2, r), 0, Math.PI * 2);
            ctx.stroke();
            ctx.strokeStyle = 'rgba(255,255,255,0.8)';
            ctx.beginPath();
            ctx.arc(px, py, Math.max(2, r) + 1, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
        }
    }

    // ---- input ----------------------------------------------------------------

    onKey(e) {
        if (e.code === 'Space' && e.type === 'keyup') this.resetSpace();
        if (e.defaultPrevented || e.type !== 'keydown') return;
        const target = e.target;
        if (target?.isContentEditable || target?.closest?.('input, textarea, select')) return;
        if (e.code === 'Space') {
            if (target?.closest?.('button, a[href], summary, [role="button"], [role="checkbox"], [role="radio"]')) return;
            this.spaceDown = true;
            e.preventDefault();
            return;
        }
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            if (e.shiftKey) this.redo();
            else this.undo();
        } else if (mod && e.key.toLowerCase() === 'y') {
            e.preventDefault();
            this.redo();
        } else if (mod && e.key.toLowerCase() === 'd') {
            e.preventDefault();
            this.selection.clear();
        } else if (mod && e.key.toLowerCase() === 'a') {
            e.preventDefault();
            this.selection.selectAll();
        }
    }

    onWheel(e) {
        e.preventDefault();
        if (e.altKey && BRUSH_TOOLS.includes(this.host.tool().name)) {
            const t = this.host.tool();
            this.host.setBrushSize?.(t.size * Math.exp(-e.deltaY * 0.0025));
            this.requestRender();
            return;
        }
        if (e.ctrlKey || !e.shiftKey) {
            const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
            this.setZoom(this.view.zoom * k, [e.clientX, e.clientY]);
        } else {
            this.panBy(-e.deltaX, -e.deltaY);
        }
    }

    onPointerDown(e) {
        try {
            this.canvas.setPointerCapture(e.pointerId);
        } catch (err) {
            // Synthetic or already-released pointer.
        }
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
        const touches = [...this.pointers.values()].filter((p) => p.type === 'touch');
        if (touches.length >= 2) {
            // Pinch: cancel any tool gesture started by the first finger.
            this.cancelGesture();
            const [a, b] = touches;
            this.gesture = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), mid: [(a.x + b.x) / 2, (a.y + b.y) / 2], zoom: this.view.zoom };
            return;
        }
        const tool = this.host.tool();
        const panning = e.button === 1 || e.button === 2 || this.spaceDown || tool.name === 'pan'
            || (e.pointerType === 'touch' && !tool.touchDraws);
        if (panning) {
            this.gesture = { kind: 'pan', last: [e.clientX, e.clientY] };
            return;
        }
        if (this.busy || this.pendingEdits.size || (e.button !== 0 && e.pointerType === 'mouse')) return;
        const [x, y] = this.toCanvas(e.clientX, e.clientY);
        if (e.shiftKey && BRUSH_TOOLS.includes(tool.name)) {
            this.gesture = { kind: 'resize', startX: e.clientX, startY: e.clientY, size0: tool.size, anchor: [x, y] };
            this.requestRender();
            return;
        }
        this.startTool(tool, x, y, e);
    }

    onPointerMove(e) {
        const p = this.pointers.get(e.pointerId);
        if (p) {
            p.x = e.clientX;
            p.y = e.clientY;
        }
        const [x, y] = this.toCanvas(e.clientX, e.clientY);
        this.hover = [x, y];
        this.host.onHover?.(x, y);
        const g = this.gesture;
        if (!g) {
            this.requestRender();
            return;
        }
        if (g.kind === 'pinch') {
            const touches = [...this.pointers.values()].filter((q) => q.type === 'touch');
            if (touches.length < 2) return;
            const [a, b] = touches;
            const dist = Math.hypot(a.x - b.x, a.y - b.y);
            const mid = [(a.x + b.x) / 2, (a.y + b.y) / 2];
            this.panBy(mid[0] - g.mid[0], mid[1] - g.mid[1]);
            g.mid = mid;
            this.setZoom((g.zoom * dist) / g.dist, mid);
            return;
        }
        if (g.kind === 'pan') {
            this.panBy(e.clientX - g.last[0], e.clientY - g.last[1]);
            g.last = [e.clientX, e.clientY];
            return;
        }
        if (g.kind === 'resize') {
            // Right = bigger; doubling every 120 px.
            this.host.setBrushSize?.(g.size0 * 2 ** ((e.clientX - g.startX) / 120));
            this.requestRender();
            return;
        }
        const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
        for (const ev of events.length ? events : [e]) {
            const [cx, cy] = this.toCanvas(ev.clientX, ev.clientY);
            this.moveTool(cx, cy, ev);
        }
        this.requestRender();
    }

    onPointerUp(e) {
        this.pointers.delete(e.pointerId);
        const g = this.gesture;
        if (!g) return;
        if (e.type === 'pointercancel') {
            this.cancelGesture();
            this.requestRender();
            return;
        }
        if (g.kind === 'pinch') {
            if (this.pointers.size === 0) this.gesture = null;
            return;
        }
        if (g.kind === 'pan' || g.kind === 'resize') {
            this.gesture = null;
            this.requestRender();
            return;
        }
        const [x, y] = this.toCanvas(e.clientX, e.clientY);
        this.endTool(x, y, e);
        this.gesture = null;
        this.requestRender();
    }

    cancelGesture() {
        const g = this.gesture;
        if (!g) return;
        if (g.kind === 'stroke') {
            this.finishStroke(true);
        } else if (g.kind === 'filter') {
            this.painter.endFilter(true);
        }
        this.lasso = null;
        this.gradientLine = null;
        this.labelDrag = null;
        this.gesture = null;
    }

    pressure(e) {
        if (e.pointerType === 'pen') return Math.max(0.05, e.pressure || 0.5);
        return 1;
    }

    // ---- tools -----------------------------------------------------------------

    requireTarget(needPixels = true) {
        const target = this.host.activeTarget();
        if (!target) {
            this.host.onStatus?.('請先選取並鎖定一個可編輯圖層');
            return null;
        }
        if (needPixels && target.kind === 'labels') {
            this.host.onStatus?.('此工具不能用於標籤層');
            return null;
        }
        if (needPixels && !this.canPaintAtZoom()) {
            this.host.onStatus?.('請放大後再繪製');
            return null;
        }
        return target;
    }

    startTool(tool, x, y, e) {
        switch (tool.name) {
            case 'brush':
            case 'eraser': {
                const t = this.requireTarget();
                if (!t) return;
                const maskBlack = t.plane === 1 && tool.name === 'brush' && tool.maskValue === 'black';
                this.painter.beginStroke({
                    layerId: t.layerId,
                    plane: t.plane,
                    mode: tool.name === 'eraser' || maskBlack ? 'erase' : 'paint',
                    color: t.plane === 1 ? '#ffffff' : tool.color,
                    size: tool.size,
                    hardness: tool.hardness,
                    opacity: tool.opacity,
                    flow: tool.flow,
                    pressureSize: tool.pressureSize,
                    pressureOpacity: tool.pressureOpacity,
                    label: tool.name === 'eraser' ? '擦除' : '畫筆',
                });
                this.gesture = { kind: 'stroke' };
                this.painter.strokeTo(x, y, this.pressure(e));
                break;
            }
            case 'smudge':
            case 'blur': {
                const t = this.requireTarget();
                if (!t) return;
                this.painter.beginFilter({
                    layerId: t.layerId,
                    plane: t.plane,
                    kind: tool.name,
                    size: tool.size,
                    hardness: tool.hardness,
                    strength: tool.strength,
                    pressureOpacity: tool.pressureOpacity,
                    label: tool.name === 'smudge' ? '塗抹' : '模糊',
                });
                this.gesture = { kind: 'filter' };
                this.painter.filterTo(x, y, this.pressure(e));
                break;
            }
            case 'picker':
                this.pick(x, y);
                break;
            case 'lasso':
                this.lasso = [[x, y]];
                this.gesture = { kind: 'lasso', mode: this.selMode(tool, e) };
                break;
            case 'wand':
                this.runBusy(() => this.selectByColor(x, y, tool, this.selMode(tool, e)));
                break;
            case 'boundary':
                this.runBusy(() => this.selectByBoundary(x, y, tool, this.selMode(tool, e)));
                break;
            case 'bucket': {
                const t = this.requireTarget();
                if (!t) return;
                this.runBusy(() => this.bucketFill(t, x, y, tool));
                break;
            }
            case 'gradient': {
                const t = this.requireTarget();
                if (!t) return;
                this.gradientLine = [[x, y], [x, y]];
                this.gesture = { kind: 'gradient', target: t };
                break;
            }
            case 'labels':
                this.labelDown(x, y, e);
                break;
            case 'note': {
                const hit = this.hitNote(x, y);
                if (hit && hit.type === 'cluster') this.setZoom(this.view.zoom * 2.5, [e.clientX, e.clientY]);
                else this.host.onNoteClick?.(hit ? hit.note.id : null, Math.round(x), Math.round(y));
                break;
            }
            case 'inspect':
                this.inspectPoint = [x, y];
                this.host.onInspect?.(x, y);
                this.requestRender();
                break;
            case 'comment': {
                const hit = this.hitComment(x, y);
                this.host.onCommentClick?.(hit ? hit.id : null, Math.round(x), Math.round(y));
                break;
            }
            default:
                break;
        }
    }

    moveTool(x, y, e) {
        const g = this.gesture;
        if (!g) return;
        if (g.kind === 'stroke') this.painter.strokeTo(x, y, this.pressure(e));
        else if (g.kind === 'filter') this.painter.filterTo(x, y, this.pressure(e));
        else if (g.kind === 'lasso') {
            const last = this.lasso[this.lasso.length - 1];
            if (Math.hypot(x - last[0], y - last[1]) * this.view.zoom > 2) this.lasso.push([x, y]);
        } else if (g.kind === 'gradient') this.gradientLine[1] = [x, y];
        else if (g.kind === 'label-path') {
            const last = this.lasso[this.lasso.length - 1];
            if (Math.hypot(x - last[0], y - last[1]) * this.view.zoom > 3) this.lasso.push([x, y]);
        } else if (g.kind === 'label-drag') {
            const d = this.labelDrag;
            const dx = Math.round(x - d.startX);
            const dy = Math.round(y - d.startY);
            d.positions = dx || dy ? new Map(d.items.map((label) => [label.id, {
                x: label.x + dx,
                y: label.y + dy,
                ...(label.path ? { path: label.path.map(([px, py]) => [px + dx, py + dy]) } : {}),
            }])) : null;
        }
    }

    finishStroke(cancel = false) {
        const finished = this.painter.endStroke(cancel);
        if (!finished) return;
        const pending = finished.then((edit) => this.pushUndo(edit)).catch((err) => this.host.onStatus?.(err.message))
            .finally(() => this.pendingEdits.delete(pending));
        this.pendingEdits.add(pending);
    }

    endTool(x, y) {
        const g = this.gesture;
        if (!g) return;
        if (g.kind === 'stroke') {
            this.finishStroke();
        } else if (g.kind === 'filter') {
            this.pushUndo(this.painter.endFilter());
        } else if (g.kind === 'lasso') {
            if (this.lasso.length > 2) this.selection.apply(polygonRegion(this.lasso), g.mode);
            else if (g.mode === 'replace') this.selection.clear();
            this.lasso = null;
        } else if (g.kind === 'gradient') {
            const [a, b] = this.gradientLine;
            this.gradientLine = null;
            if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 2) this.runBusy(() => this.gradientFill(g.target, a, b));
        } else if (g.kind === 'label-path') {
            const pts = this.lasso;
            this.lasso = null;
            const mode = this.labelMode;
            this.labelMode = null;
            if (mode && pts.length >= 2) {
                const simple = simplifyRing(pts, 1.5 / this.view.zoom).map(([px, py]) => [Math.round(px), Math.round(py)]);
                this.host.onLabelPath?.(mode, simple.length >= 2 ? simple : [pts[0], pts[pts.length - 1]]);
            }
        } else if (g.kind === 'label-drag') {
            const d = this.labelDrag;
            this.labelDrag = null;
            if (d.positions) this.host.onLabelsMoved?.(d.layerId, d.items, d.positions);
        }
    }

    selMode(tool, e) {
        if (e.shiftKey && e.altKey) return 'intersect';
        if (e.shiftKey) return 'add';
        if (e.altKey) return 'subtract';
        return tool.selMode || 'replace';
    }

    async runBusy(fn) {
        if (this.busy) return;
        this.busy = true;
        this.host.onBusy?.(true);
        try {
            await fn();
        } catch (err) {
            this.host.onStatus?.(err.message || String(err));
        } finally {
            this.busy = false;
            this.host.onBusy?.(false);
            this.requestRender();
        }
    }

    pushUndo(edit) {
        if (!edit) return;
        this.undoStack.push(edit);
        let bytes = this.undoStack.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
        while (this.undoStack.length > MAX_UNDO || bytes > MAX_UNDO_BYTES) {
            bytes -= this.undoStack.shift().bytes ?? 0;
        }
        this.redoStack = [];
        this.host.onEdit?.(edit);
    }

    undo() {
        this.restoreEdit(this.undoStack, this.redoStack, 'before');
    }

    redo() {
        this.restoreEdit(this.redoStack, this.undoStack, 'after');
    }

    restoreEdit(from, to, side) {
        if (this.pendingEdits.size || this.gesture || this.busy) return;
        const edit = from.at(-1);
        if (!edit) return;
        const canRestore = () => from.at(-1) === edit && this.host.canUndo?.(edit);
        if (!canRestore()) {
            this.host.onStatus?.('該圖層已不在你的編輯鎖下，不能撤銷');
            return;
        }
        this.runBusy(async () => {
            const localAction = side === 'before' ? edit.undo : edit.redo;
            if (localAction) localAction();
            else if (!await edit.restore(side, canRestore)) return;
            from.pop();
            to.push(edit);
            this.host.onEdit?.(edit);
        });
    }

    /** Drop undo entries for a layer (lock lost / layer reloaded). */
    forgetLayer(layerId) {
        for (const stack of [this.undoStack, this.redoStack]) {
            for (let i = stack.length - 1; i >= 0; i--) {
                if (stack[i].layerId === layerId) stack.splice(i, 1);
            }
        }
    }

    pick(x, y) {
        const z = Math.min(this.displayZ(), MAX_PAINT_Z);
        const span = TILE << z;
        const tx = Math.floor(x / span);
        const ty = Math.floor(y / span);
        const c = this.compositor.render(z, tx, ty);
        const px = Math.floor((x - tx * span) / (1 << z));
        const py = Math.floor((y - ty * span) / (1 << z));
        const d = c.canvas.getContext('2d').getImageData(px, py, 1, 1).data;
        if (!d[3]) {
            this.host.onStatus?.('此處沒有顏色');
            return;
        }
        // Un-premultiply against the background for a usable swatch.
        const hex = `#${[0, 1, 2].map((i) => d[i].toString(16).padStart(2, '0')).join('')}`;
        this.host.onPick?.(hex);
    }

    // ---- work rasters for flood fills ------------------------------------------

    /** Visible area (or selection bbox) in z0 px, with a work scale ≤ 1/2^SEL_Z. */
    workArea() {
        const sv = this.screenView();
        let x0 = Math.max(0, sv.ox);
        let y0 = Math.max(0, sv.oy);
        let x1 = Math.min(this.host.canvasW, sv.ox + sv.width / sv.scale);
        let y1 = Math.min(this.host.canvasH, sv.oy + sv.height / sv.scale);
        const scale = Math.min(1 / (1 << SEL_Z), 3072 / Math.max(x1 - x0, y1 - y0));
        x0 = Math.floor(x0);
        y0 = Math.floor(y0);
        const w = Math.max(1, Math.ceil((x1 - x0) * scale));
        const h = Math.max(1, Math.ceil((y1 - y0) * scale));
        return { x0, y0, w, h, scale };
    }

    /** Render the composited paint (or one layer) into a work canvas, waiting for tiles. */
    async workRaster(area, layerId = null) {
        const z = Math.max(0, Math.min(MAX_Z, Math.floor(Math.log2(1 / area.scale))));
        const span = TILE << z;
        const canvas = makeCanvas(area.w, area.h);
        const ctx = canvas.getContext('2d');
        for (let attempt = 0; attempt < 40; attempt++) {
            ctx.clearRect(0, 0, area.w, area.h);
            let complete = true;
            for (let ty = Math.floor(area.y0 / span); ty * span < area.y0 + area.h / area.scale; ty++) {
                for (let tx = Math.floor(area.x0 / span); tx * span < area.x0 + area.w / area.scale; tx++) {
                    let src = null;
                    if (layerId === null) {
                        const c = this.compositor.render(z, tx, ty);
                        complete = complete && c.complete;
                        src = c.canvas;
                    } else {
                        const t = this.store.tile(layerId, 0, z, tx, ty);
                        if (t.state !== 'ready' && t.state !== 'empty') complete = false;
                        src = t.src;
                    }
                    if (src) {
                        ctx.drawImage(src, (tx * span - area.x0) * area.scale, (ty * span - area.y0) * area.scale,
                            span * area.scale, span * area.scale);
                    }
                }
            }
            if (complete) return canvas;
            await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error('圖塊載入逾時');
    }

    colorMatcher(data, sx, sy, w, threshold) {
        const i0 = (sy * w + sx) * 4;
        const r = data[i0];
        const g = data[i0 + 1];
        const b = data[i0 + 2];
        const a = data[i0 + 3];
        const t = threshold * 4;
        return (i) => {
            const k = i * 4;
            const da = Math.abs(data[k + 3] - a);
            if (a === 0 || data[k + 3] === 0) return da <= t;
            return Math.abs(data[k] - r) + Math.abs(data[k + 1] - g) + Math.abs(data[k + 2] - b) + da <= t;
        };
    }

    async selectByColor(x, y, tool, mode) {
        const area = this.workArea();
        const target = this.host.activeTarget();
        const raster = await this.workRaster(area, tool.sampleMerged || !target ? null : target.layerId);
        const data = raster.getContext('2d').getImageData(0, 0, area.w, area.h).data;
        const sx = Math.floor((x - area.x0) * area.scale);
        const sy = Math.floor((y - area.y0) * area.scale);
        if (sx < 0 || sy < 0 || sx >= area.w || sy >= area.h) return;
        let mask;
        if (tool.contiguous) {
            mask = floodFill(area.w, area.h, sx, sy, this.colorMatcher(data, sx, sy, area.w, tool.threshold));
        } else {
            const m = this.colorMatcher(data, sx, sy, area.w, tool.threshold);
            mask = new Uint8Array(area.w * area.h);
            for (let i = 0; i < mask.length; i++) mask[i] = m(i) ? 1 : 0;
        }
        this.selection.apply(maskToRegion(mask, area.w, area.h, area.x0, area.y0, area.scale, 1), mode);
        this.host.onStatus?.('已按顏色選取（限於目前視野）');
    }

    async selectByBoundary(x, y, tool, mode) {
        if (!this.basemap.ready) throw new Error('底圖尚未載入');
        const area = this.workArea();
        const canvas = makeCanvas(area.w, area.h);
        const ctx = canvas.getContext('2d');
        this.basemap.strokeClasses(ctx, ['coast', ...(tool.boundaryClasses || ['adm2', 'adm4', 'adm5', 'adm6'])], {
            scale: area.scale, ox: area.x0, oy: area.y0, size: [area.w, area.h], width: 1.6,
        });
        const data = ctx.getImageData(0, 0, area.w, area.h).data;
        const sx = Math.floor((x - area.x0) * area.scale);
        const sy = Math.floor((y - area.y0) * area.scale);
        const mask = floodFill(area.w, area.h, sx, sy, (i) => data[i * 4 + 3] < 100);
        this.selection.apply(maskToRegion(mask, area.w, area.h, area.x0, area.y0, area.scale, 2), mode);
        this.host.onStatus?.('已按行政邊界選取（限於目前視野；鄉鎮資料不全處可能溢出）');
    }

    async bucketFill(target, x, y, tool) {
        let region = null;
        let bbox = null;
        if (tool.fillMode === 'selection') {
            bbox = this.selection.bbox();
            if (!bbox) throw new Error('沒有選區');
        } else {
            const area = this.workArea();
            const raster = await this.workRaster(area, tool.sampleMerged ? null : target.layerId);
            const data = raster.getContext('2d').getImageData(0, 0, area.w, area.h).data;
            const sx = Math.floor((x - area.x0) * area.scale);
            const sy = Math.floor((y - area.y0) * area.scale);
            const mask = floodFill(area.w, area.h, sx, sy, this.colorMatcher(data, sx, sy, area.w, tool.threshold));
            region = maskToRegion(mask, area.w, area.h, area.x0, area.y0, area.scale, 1);
        }
        const erase = target.plane === 1 && tool.maskValue === 'black';
        const color = target.plane === 1 ? '#ffffff' : tool.color;
        const edit = await this.painter.fill({
            layerId: target.layerId,
            plane: target.plane,
            region,
            bbox,
            mode: erase ? 'erase' : 'paint',
            opacity: tool.opacity,
            label: '填充',
            draw: (ctx) => {
                ctx.fillStyle = color;
                ctx.fillRect(0, 0, TILE, TILE);
            },
        });
        this.pushUndo(edit);
    }

    async gradientFill(target, a, b) {
        const tool = this.host.tool();
        let bbox = this.selection.bbox();
        if (!bbox) {
            const area = this.workArea();
            bbox = [area.x0, area.y0, area.x0 + area.w / area.scale, area.y0 + area.h / area.scale];
        }
        const c0 = target.plane === 1 ? (tool.maskValue === 'black' ? '#000000' : '#ffffff') : tool.color;
        const c1 = target.plane === 1 ? null : tool.gradientTo === 'transparent' ? null : tool.color2;
        const edit = await this.painter.fill({
            layerId: target.layerId,
            plane: target.plane,
            bbox,
            opacity: tool.opacity,
            label: '漸變',
            draw: (ctx, tx0, ty0) => {
                const g = ctx.createLinearGradient(a[0] - tx0, a[1] - ty0, b[0] - tx0, b[1] - ty0);
                if (target.plane === 1) {
                    // Mask: alpha ramps from the chosen value to its opposite.
                    const white = c0 === '#ffffff';
                    g.addColorStop(0, `rgba(255,255,255,${white ? 1 : 0})`);
                    g.addColorStop(1, `rgba(255,255,255,${white ? 0 : 1})`);
                    ctx.globalCompositeOperation = 'source-over';
                } else {
                    g.addColorStop(0, c0);
                    g.addColorStop(1, c1 || `${c0}00`);
                }
                ctx.fillStyle = g;
                ctx.fillRect(0, 0, TILE, TILE);
            },
            // Mask gradients replace the mask inside the selection.
            mode: target.plane === 1 ? 'replace' : 'paint',
        });
        this.pushUndo(edit);
    }

    // ---- labels & comments -------------------------------------------------------

    labelDown(x, y, e) {
        const target = this.host.activeTarget();
        if (this.labelMode) {
            if (this.labelMode.kind === 'anchor') {
                const mode = this.labelMode;
                this.labelMode = null;
                this.host.onLabelAnchor?.(mode, [Math.round(x), Math.round(y)]);
            } else {
                this.lasso = [[x, y]];
                this.gesture = { kind: 'label-path' };
            }
            return;
        }
        const sv = this.screenView();
        const sx = (x - sv.ox) * sv.scale;
        const sy = (y - sv.oy) * sv.scale;
        const own = target && target.kind === 'labels' ? target.layerId : null;
        const hit = hitPlacement(this.labelPlacements, sx, sy, 4, own);
        if (hit) {
            const editable = own === hit.layer.id;
            const sel = this.selectedLabels;
            const inSel = sel && sel.layerId === hit.layer.id && sel.ids.has(hit.label.id);
            if (e?.shiftKey && editable && sel && sel.layerId === hit.layer.id) {
                if (inSel) sel.ids.delete(hit.label.id);
                else sel.ids.add(hit.label.id);
            } else if (!inSel) {
                this.selectedLabels = { layerId: hit.layer.id, ids: new Set([hit.label.id]) };
            }
            const ids = this.selectedLabels.ids;
            this.host.onLabelClick?.(hit.layer, hit.label, x, y, ids.size);
            this.host.onLabelSelection?.();
            if (editable && ids.size) {
                const items = (hit.layer.content || []).filter((l) => ids.has(l.id))
                    .map(({ id, x, y, path }) => ({ id, x, y, path }));
                this.labelDrag = { layerId: hit.layer.id, items, startX: x, startY: y, positions: null };
                this.gesture = { kind: 'label-drag' };
            }
            this.requestRender();
            return;
        }
        this.selectedLabels = null;
        this.host.onLabelSelection?.();
        this.host.onLabelClick?.(own ? this.host.getLayer(own) : null, null, Math.round(x), Math.round(y), 0);
        this.requestRender();
    }

    selectLabels(layerId, ids) {
        this.selectedLabels = ids && ids.length ? { layerId, ids: new Set(ids) } : null;
        this.host.onLabelSelection?.();
        this.requestRender();
    }

    hitNote(x, y) {
        const sv = this.screenView();
        const sx = (x - sv.ox) * sv.scale;
        const sy = (y - sv.oy) * sv.scale;
        for (let i = this.notePlacements.length - 1; i >= 0; i--) {
            const p = this.notePlacements[i];
            if (Math.hypot(p.x - sx, p.y - sy) <= p.r) return p;
        }
        return null;
    }

    // ---- inspection --------------------------------------------------------------

    /** Colour of every paint/doubt layer at a z0 point (full resolution, ignoring masks). */
    async sampleLayers(x, y) {
        const tx = Math.floor(x / TILE);
        const ty = Math.floor(y / TILE);
        const px = Math.floor(x - tx * TILE);
        const py = Math.floor(y - ty * TILE);
        const c = makeCanvas(1, 1);
        const cctx = c.getContext('2d', { willReadFrequently: true });
        const leaves = [];
        const walk = (nodes, path) => nodes.forEach((n) => {
            if (n.layer.kind === 'group') walk(n.children, [...path, n.layer.name]);
            else if (n.layer.kind !== 'labels') leaves.push({ layer: n.layer, path });
        });
        walk(this.host.getTree(), []);
        const out = [];
        for (const { layer, path } of leaves.reverse()) {
            let src = this.store.editableEntry(layer.id, 0, tx, ty)?.canvas || null;
            if (!src) {
                const h = this.store.hash(layer.id, 0, 0, tx, ty);
                if (h) src = await this.store.loadImage(h);
            }
            if (!src) continue;
            cctx.clearRect(0, 0, 1, 1);
            cctx.drawImage(src, px, py, 1, 1, 0, 0, 1, 1);
            const d = cctx.getImageData(0, 0, 1, 1).data;
            if (d[3]) out.push({ layer, path, color: rgbHex(d[0], d[1], d[2]), alpha: d[3] / 255 });
        }
        return out;
    }

    /** Composited paint colour (no background) at z0 points, sampled at display level z. */
    async compositeSamples(points, z = 2) {
        const span = TILE << z;
        const groups = new Map();
        points.forEach(([x, y], i) => {
            const k = `${Math.floor(x / span)}:${Math.floor(y / span)}`;
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(i);
        });
        const out = new Array(points.length).fill(null);
        const tmp = makeCanvas();
        const tctx = tmp.getContext('2d', { willReadFrequently: true });
        for (const [k, idx] of groups) {
            const [tx, ty] = k.split(':').map(Number);
            if (tx < 0 || ty < 0 || tx * span >= this.host.canvasW || ty * span >= this.host.canvasH) continue;
            for (let attempt = 0; ; attempt++) {
                tctx.setTransform(1, 0, 0, 1, 0, 0);
                tctx.globalCompositeOperation = 'source-over';
                tctx.globalAlpha = 1;
                tctx.clearRect(0, 0, TILE, TILE);
                if (this.compositor.renderInto(tctx, z, tx, ty)) break;
                if (attempt > 100) throw new Error('圖塊載入逾時');
                await sleep(100);
            }
            const data = tctx.getImageData(0, 0, TILE, TILE).data;
            for (const i of idx) {
                const [x, y] = points[i];
                const px = Math.min(TILE - 1, Math.floor((x - tx * span) / (1 << z)));
                const py = Math.min(TILE - 1, Math.floor((y - ty * span) / (1 << z)));
                const o = (py * TILE + px) * 4;
                out[i] = { color: rgbHex(data[o], data[o + 1], data[o + 2]), alpha: data[o + 3] / 255 };
            }
        }
        return out;
    }

    // ---- selections <-> polygons --------------------------------------------------

    /** Current selection as simplified rings in z0 px, or null. */
    selectionToRings() {
        const m = this.selection.toMask(1500);
        if (!m) return null;
        const rings = traceMask(m.mask, m.w, m.h)
            .map((r) => simplifyRing(r, 0.8))
            .filter((r) => r.length >= 3 && Math.abs(ringArea(r)) >= 4)
            .map((r) => r.map(([px, py]) => [Math.round(m.x0 + px / m.scale), Math.round(m.y0 + py / m.scale)]));
        return rings.length ? rings : null;
    }

    ringsToSelection(rings, mode = 'replace') {
        if (!rings || !rings.length) return;
        this.selection.apply(ringsRegion(rings), mode);
    }

    pointInNote(note, x, y, slopPx = 14) {
        const g = note.geometry;
        if (g.areas.length && pointInRings(g.areas, x, y)) return true;
        const tol = slopPx / this.view.zoom;
        return g.points.some(([px, py]) => Math.hypot(px - x, py - y) <= tol);
    }

    // ---- layer-wide operations -------------------------------------------------------

    /**
     * Fill the gaps of a striped (hatched) layer: each pixel takes the average
     * colour of its neighbourhood (radius px) with alpha boosted by gain.
     * Undoable; works on every z0 tile of the target plane plus neighbours.
     */
    async closeGaps(target, radius, gain, onProgress) {
        const l = target.layerId;
        const p = target.plane;
        const r = Math.max(1, Math.min(64, Math.round(radius)));
        const base = this.store.z0Tiles(l, p);
        const set = new Map();
        for (const [x, y] of base) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const tx = x + dx;
                    const ty = y + dy;
                    if (tx >= 0 && ty >= 0 && tx < this.cols && ty < this.rows) set.set(`${tx}:${ty}`, [tx, ty]);
                }
            }
        }
        const tiles = [...set.values()];
        await Promise.all(base.map(([x, y]) => this.store.ensureEditable(l, p, x, y)));
        const outputs = [];
        const W = TILE + 2 * r;
        for (let i = 0; i < tiles.length; i++) {
            const [x, y] = tiles[i];
            const src = this.painter.readRegion(l, p, x * TILE - r, y * TILE - r, W, W);
            if (!src) continue;
            const data = src.getContext('2d').getImageData(0, 0, W, W).data;
            const blur = boxBlurPremul(data, W, W, r);
            const out = new ImageData(TILE, TILE);
            const o = out.data;
            let any = false;
            let changed = false;
            for (let yy = 0; yy < TILE; yy++) {
                for (let xx = 0; xx < TILE; xx++) {
                    const si = ((yy + r) * W + xx + r) * 4;
                    const di = (yy * TILE + xx) * 4;
                    const ao = data[si + 3];
                    const ba = blur[si + 3];
                    const an = Math.min(255, ba * gain * 255);
                    if (ba > 0.002 && an > ao + 1) {
                        o[di] = blur[si] / ba;
                        o[di + 1] = blur[si + 1] / ba;
                        o[di + 2] = blur[si + 2] / ba;
                        o[di + 3] = an;
                        changed = true;
                    } else {
                        o[di] = data[si];
                        o[di + 1] = data[si + 1];
                        o[di + 2] = data[si + 2];
                        o[di + 3] = ao;
                    }
                    if (o[di + 3]) any = true;
                }
            }
            if (changed && any) outputs.push([x, y, out]);
            onProgress?.((i + 1) / tiles.length);
            if (i % 6 === 5) await sleep(0);
        }
        const edit = new Edit(this.store, l, p, '閉合間隙');
        for (const [x, y, out] of outputs) {
            const ed = this.store.editableNow(l, p, x, y);
            if (!ed) continue;
            edit.touch(ed);
            ed.ctx.putImageData(out, 0, 0);
            this.store.markEdited(ed);
        }
        if (edit.finish()) this.pushUndo(edit);
        this.requestRender();
        return outputs.length;
    }

    /**
     * Draw layer `src` (with its mask and opacity) into layer
     * `dst` tile by tile. Stage encoded results without touching editable
     * canvases or published pointers.
     */
    async mergeLayer(src, dst, { onProgress, stage }) {
        const tiles = this.store.z0Tiles(src.id, 0);
        const tmp = makeCanvas();
        const tctx = tmp.getContext('2d');
        const out = makeCanvas();
        const ctx = out.getContext('2d');
        const staged = [];
        let batch = [];
        const load = async (l, p, x, y) => {
            const h = this.store.hash(l, p, 0, x, y);
            if (!h) return null;
            const image = await this.store.loadImage(h);
            if (!image) throw new Error(`圖塊 ${x},${y} 載入失敗，已保留來源圖層`);
            return image;
        };
        for (let i = 0; i < tiles.length; i++) {
            const [x, y] = tiles[i];
            const img = await load(src.id, 0, x, y);
            if (img) {
                tctx.setTransform(1, 0, 0, 1, 0, 0);
                tctx.globalCompositeOperation = 'source-over';
                tctx.clearRect(0, 0, TILE, TILE);
                tctx.drawImage(img, 0, 0);
                let visible = true;
                if (src.has_mask) {
                    const m = await load(src.id, 1, x, y);
                    if (m) {
                        tctx.globalCompositeOperation = 'destination-in';
                        tctx.drawImage(m, 0, 0);
                        tctx.globalCompositeOperation = 'source-over';
                    } else if (Number(src.mask_default) !== 1) {
                        visible = false;
                    }
                }
                if (visible) {
                    const base = await load(dst.id, 0, x, y);
                    ctx.clearRect(0, 0, TILE, TILE);
                    if (base) ctx.drawImage(base, 0, 0);
                    ctx.save();
                    ctx.globalAlpha = src.opacity;
                    ctx.drawImage(tmp, 0, 0);
                    ctx.restore();
                    const blob = await new Promise((resolve) => out.toBlob(resolve, 'image/png'));
                    if (!blob) throw new Error('圖塊 PNG 編碼失敗');
                    batch.push({ x, y, blob });
                }
            }
            onProgress?.((i + 1) / tiles.length);
            if (batch.length && (batch.length === 16 || i === tiles.length - 1)) {
                staged.push(...await stage(batch));
                batch = [];
            }
        }
        return staged;
    }

    hitComment(x, y) {
        const tol = 14 / this.view.zoom;
        let best = null;
        for (const c of this.host.comments()) {
            if (c.x === null || c.parent_id || c.deleted) continue;
            const d = Math.hypot(c.x - x, c.y - 13 / this.view.zoom - y);
            if (d < tol && (!best || d < best.d)) best = { id: c.id, d };
        }
        return best;
    }
}
