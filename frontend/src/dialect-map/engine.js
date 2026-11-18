/**
 * The map editor engine: view transform, rendering, pointer input and tools.
 * Vue owns the reactive state; the engine reads it through `host` callbacks
 * and reports user intents (create label, open comment, …) back through them.
 */
import { TILE, MAX_Z, MAX_PAINT_Z, SEL_Z, BACKGROUND } from './constants.js';
import { TileStore, makeCanvas } from './tileStore.js';
import { Compositor } from './compositor.js';
import { Basemap } from './basemap.js';
import { Selection, polygonRegion, floodFill, maskToRegion } from './selection.js';
import { Painter } from './painter.js';
import { drawLabels, hitLabel } from './labels.js';

const MAX_UNDO = 40;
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
        this.selectedLabel = null;
        this.undoStack = [];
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
        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(canvas.parentElement);
        this.resize();
        this.basemap.load().catch(() => host.onStatus?.('底圖載入失敗'));
        this.raf = null;
    }

    destroy() {
        this.resizeObserver.disconnect();
        window.removeEventListener('keydown', this.onKey);
        window.removeEventListener('keyup', this.onKey);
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
        this.drawOverlays(ctx, sv);
        if (loading) setTimeout(() => this.requestRender(), 250);
    }

    drawLabelLayers(ctx, sv) {
        const walk = (nodes, visible) => {
            for (const node of nodes) {
                const vis = visible && this.host.isVisible(node.layer);
                if (node.layer.kind === 'group') walk(node.children, vis);
                else if (node.layer.kind === 'labels' && vis) {
                    const selected = this.selectedLabel && this.selectedLabel.layerId === node.layer.id ? this.selectedLabel.id : null;
                    drawLabels(ctx, node.layer, sv, { selectedId: selected });
                }
            }
        };
        walk(this.host.getTree(), true);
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
        const tool = this.host.tool();
        if (this.hover && ['brush', 'eraser', 'smudge', 'blur'].includes(tool.name)) {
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
        if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
        if (e.code === 'Space') {
            this.spaceDown = e.type === 'keydown';
            if (this.spaceDown) e.preventDefault();
            return;
        }
        if (e.type !== 'keydown') return;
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
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        const [x, y] = this.toCanvas(e.clientX, e.clientY);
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
        if (g.kind === 'pinch') {
            if (this.pointers.size === 0) this.gesture = null;
            return;
        }
        if (g.kind === 'pan') {
            this.gesture = null;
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
            this.painter.endStroke()?.then((edit) => {
                if (edit) {
                    edit.restore('before');
                }
            });
        } else if (g.kind === 'filter') {
            const edit = this.painter.endFilter();
            if (edit) edit.restore('before');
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
                this.labelDown(x, y);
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
        else if (g.kind === 'label-drag') {
            const d = this.labelDrag;
            d.label.x = Math.round(d.origX + x - d.startX);
            d.label.y = Math.round(d.origY + y - d.startY);
            d.moved = true;
        }
    }

    endTool(x, y) {
        const g = this.gesture;
        if (!g) return;
        if (g.kind === 'stroke') {
            this.painter.endStroke()?.then((edit) => this.pushUndo(edit));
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
        } else if (g.kind === 'label-drag') {
            const d = this.labelDrag;
            this.labelDrag = null;
            if (d.moved) this.host.onLabelMoved?.(d.layer, d.label, d.origX, d.origY);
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
        if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
        this.redoStack = [];
        this.host.onEdit?.(edit);
    }

    undo() {
        const edit = this.undoStack.pop();
        if (!edit) return;
        if (!this.host.canUndo?.(edit)) {
            this.undoStack.push(edit);
            this.host.onStatus?.('該圖層已不在你的編輯鎖下，不能撤銷');
            return;
        }
        if (edit.undo) edit.undo();
        else edit.restore('before');
        this.redoStack.push(edit);
        this.host.onEdit?.(edit);
        this.requestRender();
    }

    redo() {
        const edit = this.redoStack.pop();
        if (!edit) return;
        if (!this.host.canUndo?.(edit)) {
            this.redoStack.push(edit);
            return;
        }
        if (edit.redo) edit.redo();
        else edit.restore('after');
        this.undoStack.push(edit);
        this.host.onEdit?.(edit);
        this.requestRender();
    }

    /** Drop undo entries for a layer (lock lost / layer reloaded). */
    forgetLayer(layerId) {
        this.undoStack = this.undoStack.filter((e) => e.layerId !== layerId);
        this.redoStack = this.redoStack.filter((e) => e.layerId !== layerId);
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
                        if (t.state === 'loading') complete = false;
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

    labelDown(x, y) {
        const target = this.host.activeTarget();
        const slop = 6 / this.view.zoom;
        // Prefer the active label layer; otherwise any visible label layer (read-only select).
        const layers = [];
        const walk = (nodes) => nodes.forEach((n) => {
            if (n.layer.kind === 'group') walk(n.children);
            else if (n.layer.kind === 'labels' && this.host.isVisible(n.layer)) layers.push(n.layer);
        });
        walk(this.host.getTree());
        if (target && target.kind === 'labels') {
            const own = this.host.getLayer(target.layerId);
            layers.sort((p, q) => (p === own ? -1 : q === own ? 1 : 0));
        }
        for (const layer of layers) {
            const hit = hitLabel(layer, x, y, slop);
            if (hit) {
                this.selectedLabel = { layerId: layer.id, id: hit.id };
                this.host.onLabelClick?.(layer, hit, x, y);
                if (target && target.layerId === layer.id) {
                    this.labelDrag = { layer, label: hit, startX: x, startY: y, origX: hit.x, origY: hit.y, moved: false };
                    this.gesture = { kind: 'label-drag' };
                }
                this.requestRender();
                return;
            }
        }
        this.selectedLabel = null;
        this.host.onLabelClick?.(target && target.kind === 'labels' ? this.host.getLayer(target.layerId) : null, null, Math.round(x), Math.round(y));
        this.requestRender();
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
