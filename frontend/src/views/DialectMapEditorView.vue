<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw, watch } from 'vue';
import { onBeforeRouteLeave, RouterLink } from 'vue-router';
import api from '@/api/dialectMap.js';
import detailApi from '@/api/detail.js';
import { MapEngine } from '@/dialect-map/engine.js';
import { Session, createState, errMessage } from '@/dialect-map/session.js';
import { createProjection } from '@/dialect-map/projection.js';
import { BASEMAP_STYLES } from '@/dialect-map/basemap.js';
import { buildLayerTree } from '@/dialect-map/compositor.js';
import { DATA_BASE, LABEL_CLASSES, NOTE_KINDS, TILE } from '@/dialect-map/constants.js';
import { deltaE, haversineKm, ringsBBox } from '@/dialect-map/geometry.js';
import LayerPanel from '@/components/dialect-map/LayerPanel.vue';
import CommentPanel from '@/components/dialect-map/CommentPanel.vue';
import HistoryPanel from '@/components/dialect-map/HistoryPanel.vue';
import NotesPanel from '@/components/dialect-map/NotesPanel.vue';
import PlacesPanel from '@/components/dialect-map/PlacesPanel.vue';
import InfoPanel from '@/components/dialect-map/InfoPanel.vue';
import LabelsPanel from '@/components/dialect-map/LabelsPanel.vue';

const TOOLS = [
    { name: 'pan', label: '移動', key: 'h', icon: '✋' },
    { name: 'brush', label: '畫筆', key: 'b', icon: '🖌' },
    { name: 'eraser', label: '橡皮', key: 'e', icon: '⌫' },
    { name: 'smudge', label: '塗抹', key: 's', icon: '☝' },
    { name: 'blur', label: '模糊', key: 'u', icon: '◌' },
    { name: 'picker', label: '取色', key: 'i', icon: '💧' },
    { name: 'lasso', label: '套索', key: 'l', icon: '➰' },
    { name: 'wand', label: '按色選', key: 'w', icon: '✦' },
    { name: 'boundary', label: '按界選', key: 'j', icon: '▦' },
    { name: 'bucket', label: '填充', key: 'k', icon: '▣' },
    { name: 'gradient', label: '漸變', key: 'g', icon: '◧' },
    { name: 'labels', label: '標籤', key: 't', icon: '字' },
    { name: 'note', label: '資料', key: 'n', icon: '📌' },
    { name: 'inspect', label: '此處', key: 'q', icon: '⌖' },
    { name: 'comment', label: '評論', key: 'c', icon: '✎' },
];
const LEFT_TABS = [['info', '此處'], ['notes', '資料'], ['places', '地點'], ['labels', '標籤'], ['comments', '評論']];
const RIGHT_TABS = [['layers', '圖層'], ['history', '歷史'], ['view', '顯示']];
const BRUSH_TOOLS = ['brush', 'eraser', 'smudge', 'blur'];
const MAX_BRUSH = 2000;

const state = reactive(createState());
const session = new Session(state);
const engine = shallowRef(null);
const canvasRef = ref(null);
const projection = shallowRef(null);
const fatal = ref(null);

function loadJson(key, fallback) {
    try {
        const v = JSON.parse(localStorage.getItem(key) || 'null');
        return v ?? fallback;
    } catch (e) {
        return fallback;
    }
}
function saveJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
        // ignore
    }
}

const tool = reactive({
    name: 'brush',
    color: '#d32913',
    color2: '#ffffff',
    size: 160,
    hardness: 0.3,
    opacity: 1,
    flow: 0.5,
    strength: 0.5,
    pressureSize: true,
    pressureOpacity: false,
    selMode: 'replace',
    threshold: 12,
    contiguous: true,
    sampleMerged: true,
    fillMode: 'region',
    boundaryClasses: ['adm2', 'adm4', 'adm5', 'adm6'],
    gradientTo: 'color',
    maskValue: 'white',
    touchDraws: false,
});
{
    const saved = loadJson('dialectMapTool', null);
    if (saved) Object.assign(tool, saved, { name: tool.name });
}
watch(tool, () => saveJson('dialectMapTool', tool), { deep: true });

const brushPresets = ref(loadJson('dialectMapBrushPresets', [10, 24, 48, 80, 120, 180, 280, 450, 800]));
watch(brushPresets, (v) => saveJson('dialectMapBrushPresets', v), { deep: true });

// Display options persist per browser.
const savedDisplay = loadJson('dialectMapDisplay', {});
const overlays = reactive({ basemap: true, labels: true, comments: true, notes: true, places: false, labelCollide: true, ...(savedDisplay.overlays || {}) });
const basemapOn = reactive({ ...Object.fromEntries(BASEMAP_STYLES.map((s) => [s.cls, true])), ...(savedDisplay.basemap || {}) });
const placeThreshold = ref(savedDisplay.placeThreshold || 25);
watch([overlays, basemapOn, placeThreshold], () => saveJson('dialectMapDisplay', { overlays, basemap: basemapOn, placeThreshold: placeThreshold.value }), { deep: true });

const activeId = ref(null);
const editMask = ref(false);
const localHidden = reactive({});
const leftTab = ref('info');
const rightTab = ref('layers');
const leftOpen = ref(window.innerWidth >= 1280);
const rightOpen = ref(window.innerWidth >= 1024);
const status = ref('');
const busy = ref(false);
const hoverLonLat = ref(null);
const zoomPct = ref(0);
const viewZoom = ref(0.05);
const recentColors = ref([]);
const commentOpenId = ref(null);
const commentDraft = ref(null);
const labelDialog = ref(null);
const labelSelection = ref(null);
const exportProgress = ref(null);
const selActive = ref(false);

let statusTimer = null;
function flash(text, ms = 4000) {
    status.value = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (status.value = ''), ms);
}

function openLeft(tab) {
    leftTab.value = tab;
    leftOpen.value = true;
    if (window.innerWidth < 1024) rightOpen.value = false;
}
function openRight(tab) {
    rightTab.value = tab;
    rightOpen.value = true;
    if (window.innerWidth < 1024) leftOpen.value = false;
}

// ---- layer tree -------------------------------------------------------------

const tree = computed(() => {
    void state.treeVersion;
    return buildLayerTree(Object.values(state.layers).map(toRaw));
});
let rawTree = [];
watch(tree, (t) => {
    rawTree = t;
}, { immediate: true });

const activeLayer = computed(() => (activeId.value ? state.layers[activeId.value] : null));
const leaving = ref(false);
const mayEditLayer = (id) => !leaving.value && state.held.includes(id) &&
    !state.releasing.includes(id) && !state.recoverLayers.includes(id) && !state.conflicts[id];
const activeHeld = computed(() => activeLayer.value && mayEditLayer(activeLayer.value.id));
const targetPlane = computed(() => (activeLayer.value?.has_mask && (editMask.value || activeLayer.value.kind === 'group') ? 1 : 0));

watch(activeId, () => {
    editMask.value = false;
});
watch(localHidden, () => engine.value?.invalidateAll(), { deep: true });

// ---- notes (map references / to-dos) ------------------------------------------

const noteFilters = reactive({ kinds: Object.fromEntries(Object.keys(NOTE_KINDS).map((k) => [k, true])), status: '', q: '' });
const notesList = computed(() => Object.values(state.notes));
const mapNotes = computed(() => notesList.value
    .filter((n) => noteFilters.kinds[n.kind] !== false && (!noteFilters.status || n.status === noteFilters.status))
    .map((n) => toRaw(n)));
const selectedNoteId = ref(null);
const noteDraft = ref(null);
const pickingPoint = ref(false);
const selectedNote = computed(() => (selectedNoteId.value ? state.notes[selectedNoteId.value] || null : null));
watch([mapNotes, selectedNoteId], () => engine.value?.requestRender());
watch(selectedNoteId, () => {
    pickingPoint.value = false;
});

// ---- places (i_area_list) -----------------------------------------------------

const places = ref([]);
const placesChecking = ref(false);
const placesRaw = computed(() => places.value.map((p) => toRaw(p)));
watch(placesRaw, () => engine.value?.requestRender());
const labelledAreas = computed(() => {
    const m = {};
    for (const l of Object.values(state.layers)) {
        if (l.kind !== 'labels') continue;
        for (const lb of l.content || []) if (lb.area_id) m[lb.area_id] = true;
    }
    return m;
});
const canLabelPlace = computed(() => activeLayer.value?.kind === 'labels' && activeHeld.value);

async function loadPlaces() {
    try {
        const res = await detailApi.getLocationList();
        const rows = Array.isArray(res.data) ? res.data : [];
        const proj = projection.value;
        places.value = rows
            .filter((r) => r.longitude !== null && r.longitude !== '' && r.latitude !== null && r.latitude !== '' && Number.isFinite(Number(r.longitude)))
            .map((r) => {
                const [x, y] = proj.toCanvas(Number(r.longitude), Number(r.latitude));
                const colors = String(r.color || '').split(',').map((c) => c.trim()).filter((c) => /^#?[0-9a-f]{6}$/i.test(c))
                    .map((c) => (c.startsWith('#') ? c : `#${c}`).toLowerCase());
                return {
                    id: Number(r.id), first: r.first || '', second: r.second || '', third: r.third || '', detailed_name: r.detailed_name || '',
                    has_phonology: !!Number(r.has_phonology), lonlat: [Number(r.longitude), Number(r.latitude)],
                    name: r.third || r.second || '', colors, x, y, check: null, flag: false,
                };
            });
    } catch (err) {
        flash(`地點清單載入失敗：${errMessage(err)}`);
    }
}

function reflagPlaces() {
    places.value = places.value.map((p) => (p.check ? { ...p, flag: !p.check.alpha || p.check.score > placeThreshold.value } : p));
}
watch(placeThreshold, reflagPlaces);

async function checkPlaces() {
    if (!engine.value || !places.value.length) return;
    placesChecking.value = true;
    try {
        const samples = await engine.value.compositeSamples(places.value.map((p) => [p.x, p.y]), 2);
        places.value = places.value.map((p, i) => {
            const s = samples[i];
            if (!s) return { ...p, check: null, flag: false };
            const score = s.alpha && p.colors.length ? Math.min(...p.colors.map((c) => deltaE(c, s.color))) : 0;
            return { ...p, check: { color: s.color, alpha: s.alpha, score } };
        });
        reflagPlaces();
        const n = places.value.filter((p) => p.flag).length;
        flash(n ? `${n} 個地點的代表色與畫布差異較大或未塗色` : '全部地點顏色與畫布相符');
    } catch (err) {
        flash(`對照失敗：${err.message || err}`);
    } finally {
        placesChecking.value = false;
    }
}

function locatePlace(p) {
    engine.value.centerOn(p.x, p.y, Math.max(engine.value.view.zoom, 1 / 8));
    engine.value.inspectPoint = [p.x, p.y];
    engine.value.requestRender();
}

// ---- inspector ----------------------------------------------------------------

const info = ref(null);
let inspectToken = 0;

async function inspectAt(x, y) {
    const e = engine.value;
    const token = ++inspectToken;
    const lonlat = projection.value ? projection.value.toLonLat(x, y) : null;
    const notes = notesList.value.filter((n) => e.pointInNote(toRaw(n), x, y));
    const nearPlaces = lonlat
        ? places.value.map((place) => ({ place, km: haversineKm(lonlat, place.lonlat) })).filter((r) => r.km <= 50).sort((a, b) => a.km - b.km).slice(0, 12)
        : [];
    const tol = 40 / e.view.zoom;
    const comments = Object.values(state.comments).filter((c) => c.x !== null && c.x !== undefined && Math.hypot(c.x - x, c.y - y) <= tol);
    info.value = { x, y, lonlat, loading: true, layers: [], composite: null, notes, places: nearPlaces, comments };
    openLeft('info');
    try {
        const [layers, comp] = await Promise.all([e.sampleLayers(x, y), e.compositeSamples([[x, y]], Math.max(0, Math.min(e.displayZ(), 2)))]);
        if (token !== inspectToken) return;
        info.value = { ...info.value, loading: false, layers, composite: comp[0] };
    } catch (err) {
        if (token === inspectToken) info.value = { ...info.value, loading: false };
        flash(err.message || String(err));
    }
}

// ---- engine host ------------------------------------------------------------

function makeHost() {
    return {
        canvasW: state.canvas.width,
        canvasH: state.canvas.height,
        getLayer: (id) => toRaw(state.layers[id]) || null,
        getTree: () => rawTree,
        isVisible: (layer) => !!layer.visible && !localHidden[layer.id],
        activeTarget: () => {
            const layer = activeLayer.value;
            if (!layer || !mayEditLayer(layer.id)) return null;
            if (layer.kind === 'labels') return { layerId: layer.id, plane: 0, kind: 'labels' };
            if (layer.kind === 'group' && !layer.has_mask) return null;
            return { layerId: layer.id, plane: targetPlane.value, kind: layer.kind };
        },
        tool: () => tool,
        comments: () => Object.values(state.comments),
        notes: () => mapNotes.value,
        selectedNoteId: () => selectedNoteId.value,
        places: () => placesRaw.value,
        canUndo: (edit) => mayEditLayer(edit.layerId),
        setBrushSize: (v) => {
            tool.size = Math.max(2, Math.min(MAX_BRUSH, Math.round(v)));
        },
        onViewChange: () => {
            viewZoom.value = engine.value.view.zoom;
            zoomPct.value = Math.round(engine.value.view.zoom * 1000) / 10;
        },
        onHover: (x, y) => {
            if (projection.value) hoverLonLat.value = projection.value.toLonLat(x, y);
        },
        onPick: (hex) => {
            tool.color = hex;
            pushRecent(hex);
            flash(`已取色 ${hex}`);
        },
        onEdit: () => session.touch(),
        onStatus: flash,
        onBusy: (v) => (busy.value = v),
        onSelectionChange: () => {
            selActive.value = !!engine.value?.selection.active;
        },
        onLabelClick: (layer, label, x, y, count) => {
            if (count > 1) labelDialog.value = null;
            else openLabelDialog(layer, label, x, y);
        },
        onLabelSelection: () => {
            const s = engine.value?.selectedLabels;
            labelSelection.value = s ? { layerId: s.layerId, ids: [...s.ids] } : null;
        },
        onLabelsMoved: (layerId, items, positions) => {
            const layer = state.layers[layerId];
            if (!layer || !mayEditLayer(layerId)) return;
            const before = cloneLabels(layer.content);
            const byId = new Map(before.map((label) => [label.id, label]));
            if (items.some(({ id, x, y, path }) => {
                const label = byId.get(id);
                return !label || label.x !== x || label.y !== y || JSON.stringify(label.path) !== JSON.stringify(path);
            })) {
                flash('標籤位置已更新，請重新拖動');
                return;
            }
            const after = before.map((label) => positions.has(label.id) ? { ...label, ...positions.get(label.id) } : label);
            commitLabels(layerId, before, after);
            const d = labelDialog.value;
            if (d && d.layerId === layer.id) {
                const cur = after.find((l) => l.id === d.id);
                if (cur) Object.assign(d, { x: cur.x, y: cur.y, path: cur.path || null });
            }
        },
        onLabelPath: (mode, pts) => patchLabel(mode.layerId, mode.id, { path: pts }, '已設定路徑'),
        onLabelAnchor: (mode, pt) => patchLabel(mode.layerId, mode.id, { anchor: pt }, '已設定引線端點'),
        onNoteClick: (id, x, y) => {
            if (pickingPoint.value && selectedNote.value) {
                const n = selectedNote.value;
                pickingPoint.value = false;
                updateNoteGeometry(n, { ...n.geometry, points: [...n.geometry.points, [x, y]] });
                return;
            }
            if (id) {
                noteDraft.value = null;
                selectedNoteId.value = id;
            } else if (noteDraft.value) {
                noteDraft.value.geometry.points.push([x, y]);
            } else {
                selectedNoteId.value = null;
                noteDraft.value = { geometry: { points: [[x, y]], areas: [] } };
            }
            openLeft('notes');
        },
        onInspect: (x, y) => inspectAt(x, y),
        onCommentClick: (id, x, y) => {
            openLeft('comments');
            if (id) {
                commentOpenId.value = id;
                commentDraft.value = null;
            } else {
                commentOpenId.value = null;
                commentDraft.value = { x, y };
            }
        },
    };
}

function pushRecent(hex) {
    recentColors.value = [hex, ...recentColors.value.filter((c) => c !== hex)].slice(0, 12);
}

function applyDisplay() {
    const e = engine.value;
    if (!e) return;
    e.showBasemap = overlays.basemap;
    e.showLabels = overlays.labels;
    e.showComments = overlays.comments;
    e.showNotes = overlays.notes;
    e.showPlaces = overlays.places;
    e.labelCollide = overlays.labelCollide;
    const b = e.basemap;
    for (const s of BASEMAP_STYLES) {
        const on = basemapOn[s.cls] !== false;
        if (b.enabled.has(s.cls) !== on) {
            b.setEnabled(s.cls, on);
        }
    }
    e.requestRender();
}
watch([overlays, basemapOn], applyDisplay, { deep: true });

// ---- lifecycle --------------------------------------------------------------

onMounted(async () => {
    try {
        const projDef = await fetch(`${DATA_BASE}/projection.json`).then((r) => r.json());
        projection.value = createProjection(projDef);
        await session.start(async () => {
            await nextTick();
            const e = new MapEngine(canvasRef.value, makeHost());
            engine.value = e;
            session.attach(e);
        }, saveLabelsNow);
        applyDisplay();
        engine.value.fit();
        window.addEventListener('keydown', onKey);
        window.addEventListener('beforeunload', onBeforeUnload);
        loadPlaces();
    } catch (err) {
        fatal.value = err?.response?.status === 403 ? '只有管理員可以編輯方言地圖。' : `載入失敗：${errMessage(err)}`;
    }
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', onBeforeUnload);
    for (const timer of Object.values(labelTimers)) clearTimeout(timer);
    session.stop();
    engine.value?.destroy();
});

onBeforeRouteLeave(async () => {
    if (busy.value) return false;
    if (!session.hasPendingEdits()) return true;
    leaving.value = true;
    try {
        while (state.labelStylesDirty) await saveStyles();
        await Promise.all(Object.keys(state.labelDirty).map((id) => saveLabelsNow(Number(id))));
        await session.flush();
        return true;
    } catch (err) {
        flash(errMessage(err));
        return false;
    } finally {
        leaving.value = false;
    }
});

function onBeforeUnload(e) {
    if (session.hasPendingEdits()) {
        session.save(null, true);
        e.preventDefault();
        e.returnValue = '';
    }
}

function onKey(e) {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName) || e.target?.isContentEditable || e.ctrlKey || e.metaKey || e.altKey) return;
    const digit = /^Digit([1-9])$/.exec(e.code);
    if (digit) {
        const i = Number(digit[1]) - 1;
        if (e.shiftKey) {
            brushPresets.value[i] = tool.size;
            flash(`已把 ${tool.size} 存為預設 ${i + 1}`);
        } else if (brushPresets.value[i]) {
            tool.size = brushPresets.value[i];
            flash(`畫筆大小 ${tool.size}`, 1200);
        }
        e.preventDefault();
        return;
    }
    const t = TOOLS.find((x) => x.key === e.key.toLowerCase());
    if (t) {
        tool.name = t.name;
        return;
    }
    if (e.key === '[') tool.size = Math.max(2, Math.round(tool.size / 1.2));
    else if (e.key === ']') tool.size = Math.min(MAX_BRUSH, Math.round(tool.size * 1.2));
    else if (e.key === 'x') [tool.color, tool.color2] = [tool.color2, tool.color];
    else if (e.key === 'Escape') {
        labelDialog.value = null;
        commentDraft.value = null;
        pickingPoint.value = false;
        if (engine.value?.labelMode) {
            engine.value.labelMode = null;
            flash('已取消');
        }
    }
}

watch(() => tool.name, () => engine.value?.requestRender());

// ---- layer actions -----------------------------------------------------------

async function call(fn, ok) {
    try {
        const res = await fn();
        if (ok) flash(ok);
        await session.poll(true);
        return res;
    } catch (err) {
        const code = err?.response?.data?.code;
        if (code === 'LOCK_REQUIRED') flash('請先「開始編輯」鎖定該圖層');
        else if (code === 'LOCKED') flash('圖層正被他人編輯');
        else if (code === 'STALE_NOTE') {
            flash('資料已更新，本地輸入仍保留。請核對後再修改。');
            await session.poll(true);
        } else if (code === 'STALE_COMMENT') {
            flash('評論已在另一個會話修改，本地輸入仍保留。');
            await session.poll(true);
        } else flash(errMessage(err));
        return null;
    }
}

async function lockLayer(layer, force = false) {
    if (force && !window.confirm(`強制接管「${layer.name}」？對方將失去編輯鎖。`)) return;
    await call(() => session.acquire(layer.id, force), force ? '已接管編輯' : '已開始編輯');
}

async function unlockLayer(layer) {
    await call(() => session.release(layer.id, saveLabelsNow), '已結束編輯');
}

async function createLayer(payload) {
    const res = await call(() => api.layers({ action: 'create', session_key: state.sessionKey, ...payload }), '已建立圖層');
    if (res?.layer) {
        activeId.value = res.layer.id;
    }
}

function updateLayer(layer, props) {
    return call(() => api.layers({ action: 'update', session_key: state.sessionKey, layer_id: layer.id, props }));
}

function siblingsOf(layer) {
    return Object.values(state.layers)
        .filter((l) => (l.parent_id || null) === (layer.parent_id || null))
        .sort((a, b) => a.position - b.position);
}

function moveLayer(layer, { delta, parent_id: parentId, index }) {
    let payload;
    if (delta) {
        const sib = siblingsOf(layer).filter((l) => l.id !== layer.id);
        const cur = siblingsOf(layer).findIndex((l) => l.id === layer.id);
        payload = { parent_id: layer.parent_id, index: Math.max(0, Math.min(sib.length, cur + delta)) };
    } else {
        payload = { parent_id: parentId, index };
    }
    return call(() => api.layers({ action: 'move', session_key: state.sessionKey, layer_id: layer.id, ...payload }));
}

async function deleteLayer(layer, ask = true) {
    if (ask && !window.confirm(`刪除圖層「${layer.name}」？可在歷史中恢復。`)) return null;
    const res = await call(async () => {
        await saveLabelsNow(layer.id);
        await session.flush(layer.id);
        return api.layers({ action: 'delete', session_key: state.sessionKey, layer_id: layer.id });
    }, '已刪除圖層');
    if (res && activeId.value === layer.id) activeId.value = null;
    return res;
}

async function duplicateLayer(layer) {
    const res = await call(async () => {
        await saveLabelsNow(layer.id);
        await session.flush(layer.id);
        return api.layers({ action: 'duplicate', session_key: state.sessionKey, layer_id: layer.id });
    }, '已複製圖層');
    if (res?.layer) {
        activeId.value = res.layer.id;
    }
}

async function ensureHeld(layer) {
    if (state.held.includes(layer.id)) return true;
    await call(() => session.acquire(layer.id));
    return state.held.includes(layer.id);
}

async function mergeDown(src, dst) {
    if (!window.confirm(`把「${src.name}」（連同蒙版和不透明度）畫進「${dst.name}」，然後刪除「${src.name}」？\n可在歷史中撤銷這兩步。`)) return;
    if (!(await ensureHeld(src)) || !(await ensureHeld(dst))) {
        flash('需要同時鎖定兩個圖層');
        return;
    }
    busy.value = true;
    state.releasing.push(src.id, dst.id);
    try {
        await session.flush(src.id);
        await session.flush(dst.id);
        if (!await session.poll(true)) throw new Error('圖層同步失敗，請稍後再試');
        const source = toRaw(state.layers[src.id]);
        const target = toRaw(state.layers[dst.id]);
        if (!source || !target) throw new Error('合併圖層已變更');
        const tiles = await engine.value.mergeLayer(source, target, {
            onProgress: (f) => flash(`合併中 ${Math.round(f * 100)}%`, 60000),
            stage: (entries) => session.stageMerge(dst.id, entries),
        });
        const res = await api.layers({
            action: 'merge', layer_id: target.id, source_id: source.id, session_key: state.sessionKey,
            source_seq: source.changed_seq, target_seq: target.changed_seq, tiles,
        });
        await session.poll(true);
        engine.value.forgetLayer(dst.id);
        session.scheduleExport();
        activeId.value = dst.id;
        flash(`已合併 ${res.changed} 個圖塊`);
    } catch (err) {
        await session.poll(true);
        flash(`合併失敗：${errMessage(err)}`);
    } finally {
        state.releasing.splice(state.releasing.indexOf(dst.id), 1);
        state.releasing.splice(state.releasing.indexOf(src.id), 1);
        busy.value = false;
    }
}

async function closeGaps(layer, radius, gain) {
    const target = makeHostTarget(layer);
    if (!target) {
        flash('請先鎖定該圖層');
        return;
    }
    const map = engine.value;
    if (map.gesture || map.pendingEdits.size) {
        flash('請待目前繪畫操作完成後再試');
        return;
    }
    await map.runBusy(async () => {
        const n = await map.closeGaps(target, Number(radius), Number(gain), (f) => flash(`閉合間隙 ${Math.round(f * 100)}%`, 60000));
        flash(n ? `已處理 ${n} 個圖塊（可撤銷）` : '沒有需要閉合的間隙');
    });
}

function makeHostTarget(layer) {
    if (!layer || !mayEditLayer(layer.id) || layer.kind === 'labels' || layer.kind === 'group') return null;
    return { layerId: layer.id, plane: layer.id === activeId.value ? targetPlane.value : 0, kind: layer.kind };
}

async function commitMessage(layer, message, important) {
    await call(async () => {
        await saveLabelsNow(layer.id);
        await session.flush(layer.id);
        return api.historyAction({ action: 'commit', layer_id: layer.id, session_key: state.sessionKey, message, important });
    }, '已記錄說明');
}

function toggleLocal(id) {
    localHidden[id] = !localHidden[id];
}

// ---- labels -------------------------------------------------------------------

function cloneLabels(list) {
    return JSON.parse(JSON.stringify(list || []));
}

const labelTimers = {};
const labelSaves = new Map();
let labelVersion = 0;

function setLabels(layerId, list) {
    const layer = state.layers[layerId];
    if (!layer) return;
    if (!state.labelDirty[layerId]) state.labelBase[layerId] = cloneLabels(layer.content);
    layer.content = list;
    state.labelDraft[layerId] = list;
    state.labelDirty[layerId] = ++labelVersion;
    session.touch();
    engine.value?.requestRender();
    clearTimeout(labelTimers[layerId]);
    labelTimers[layerId] = setTimeout(() => {
        saveLabelsNow(layerId).catch((err) => flash(`標籤保存失敗：${errMessage(err)}`));
    }, 1200);
}

function saveLabelsNow(layerId) {
    clearTimeout(labelTimers[layerId]);
    if (labelSaves.has(layerId)) return labelSaves.get(layerId);
    const pending = saveLabelChanges(layerId).finally(() => labelSaves.delete(layerId));
    labelSaves.set(layerId, pending);
    return pending;
}

async function saveLabelChanges(layerId) {
    while (state.labelDirty[layerId]) {
        if (state.conflicts[layerId]) throw new Error(state.conflicts[layerId].message);
        const version = state.labelDirty[layerId];
        const layer = state.layers[layerId];
        if (!layer || !state.held.includes(layerId)) throw new Error('標籤尚未保存，請先取得編輯鎖');
        let res;
        try {
            res = await api.layers({
                action: 'update', session_key: state.sessionKey, layer_id: layerId,
                base_content: cloneLabels(state.labelBase[layerId]), props: { content: cloneLabels(state.labelDraft[layerId]) },
            });
        } catch (err) {
            if (err?.response?.data?.code === 'STALE_LABELS') {
                session.markConflict(layerId, 'labels', '伺服器上的標籤已被他人修改，本地草稿仍保留。');
                await session.poll(true);
            } else if (!err?.response || err.response.status >= 500) {
                session.keepDraft(layerId);
            }
            throw err;
        }
        state.labelBase[layerId] = cloneLabels(res.layer.content);
        if (state.labelDirty[layerId] === version) {
            const current = state.layers[layerId];
            if (current && current.changed_seq <= res.layer.changed_seq) {
                current.content = res.layer.content;
                current.changed_seq = res.layer.changed_seq;
            }
            delete state.labelDirty[layerId];
            delete state.labelDraft[layerId];
            delete state.labelBase[layerId];
            delete state.labelRemote[layerId];
        }
        session.scheduleExport();
    }
}

function commitLabels(layerId, before, after) {
    if (!mayEditLayer(layerId)) return;
    setLabels(layerId, cloneLabels(after));
    engine.value.pushUndo({
        layerId,
        label: '標籤',
        undo: () => setLabels(layerId, cloneLabels(before)),
        redo: () => setLabels(layerId, cloneLabels(after)),
    });
}

function editLabels(layerId, fn) {
    const layer = state.layers[layerId];
    if (!layer || !mayEditLayer(layerId)) {
        flash('請先鎖定該標籤層');
        return false;
    }
    const before = cloneLabels(layer.content);
    const after = fn(cloneLabels(layer.content));
    commitLabels(layerId, before, after);
    return true;
}

function newLabelId() {
    return Math.random().toString(36).slice(2, 12);
}

function patchLabel(layerId, id, patch, msg) {
    const ok = editLabels(layerId, (list) => list.map((l) => {
        if (l.id !== id) return l;
        const next = { ...l, ...patch };
        for (const k of Object.keys(patch)) if (patch[k] === null) delete next[k];
        return next;
    }));
    if (!ok) return;
    const d = labelDialog.value;
    if (d && d.layerId === layerId && d.id === id) Object.assign(d, patch);
    if (msg) flash(msg);
}

function openLabelDialog(layer, label, x, y) {
    if (!layer) {
        labelDialog.value = null;
        if (tool.name === 'labels') flash('請先選取並鎖定一個標籤層，再點擊地圖新增標籤');
        return;
    }
    const editable = mayEditLayer(layer.id);
    if (label) {
        labelDialog.value = {
            layerId: layer.id, id: label.id, editable, text: label.text, class: label.class, vertical: !!label.vertical, color: label.color || '#000000',
            x: label.x, y: label.y, size: label.size || 1, rotation: label.rotation || 0, spacing: label.spacing || 0,
            path: label.path || null, anchor: label.anchor || null, area_id: label.area_id || 0,
        };
    } else if (editable) {
        labelDialog.value = {
            layerId: layer.id, id: null, editable, text: '', class: 'town', vertical: false, color: '#000000', x, y,
            size: 1, rotation: 0, spacing: 0, path: null, anchor: null, area_id: 0,
        };
    }
}

function dialogItem(d) {
    const item = { text: d.text.trim(), class: d.class, vertical: d.vertical, x: Math.round(d.x), y: Math.round(d.y) };
    if (d.color && d.color !== '#000000') item.color = d.color;
    if (Number(d.size) && Number(d.size) !== 1) item.size = Number(d.size);
    if (Number(d.rotation)) item.rotation = Number(d.rotation);
    if (Number(d.spacing)) item.spacing = Number(d.spacing);
    if (d.path) item.path = d.path;
    if (d.anchor) item.anchor = d.anchor;
    if (d.area_id) item.area_id = Number(d.area_id);
    return item;
}

/** Write the dialog into the layer; returns the label id. */
function applyLabelDialog() {
    const d = labelDialog.value;
    if (!d || !d.text.trim()) return null;
    const item = dialogItem(d);
    const id = d.id || newLabelId();
    editLabels(d.layerId, (list) => {
        const i = list.findIndex((l) => l.id === id);
        if (i >= 0) list[i] = { id, ...item };
        else list.push({ id, ...item });
        return list;
    });
    d.id = id;
    return id;
}

function saveLabelDialog() {
    if (applyLabelDialog()) labelDialog.value = null;
}

function startLabelMode(kind) {
    const d = labelDialog.value;
    if (!d.text.trim()) {
        flash('請先輸入文字');
        return;
    }
    const id = applyLabelDialog();
    if (!id) return;
    tool.name = 'labels';
    engine.value.labelMode = { kind, layerId: d.layerId, id };
    flash(kind === 'path' ? '在地圖上按住拖畫路徑，文字將沿路徑排列（Esc 取消）' : '點擊地圖設定引線指向的位置（Esc 取消）', 8000);
}

function clearLabelProp(prop) {
    const d = labelDialog.value;
    if (d.id) patchLabel(d.layerId, d.id, { [prop]: null });
    else d[prop] = null;
}

function bindPlaceToDialog() {
    const d = labelDialog.value;
    const p = places.value.find((x) => x.id === Number(d.area_id));
    if (!p) return;
    d.text = p.name;
    d.x = Math.round(p.x);
    d.y = Math.round(p.y);
}

function deleteLabel() {
    const d = labelDialog.value;
    if (!d?.id) return;
    editLabels(d.layerId, (list) => list.filter((l) => l.id !== d.id));
    labelDialog.value = null;
    engine.value.selectLabels(null);
}

const labelClassOptions = computed(() => state.labelStyles || LABEL_CLASSES);

function locateLabel(layer, label) {
    engine.value.centerOn(label.x, label.y, Math.max(engine.value.view.zoom, 1 / 16));
}

function selectLabels(layerId, ids) {
    engine.value.selectLabels(layerId, ids);
    if (!ids.length) labelDialog.value = null;
}

function batchClass(layerId, ids, cls) {
    const set = new Set(ids);
    if (editLabels(layerId, (list) => list.map((l) => (set.has(l.id) ? { ...l, class: cls } : l)))) flash(`已修改 ${ids.length} 個標籤`);
}

function batchDelete(layerId, ids) {
    if (!window.confirm(`刪除選中的 ${ids.length} 個標籤？`)) return;
    const set = new Set(ids);
    if (editLabels(layerId, (list) => list.filter((l) => !set.has(l.id)))) {
        engine.value.selectLabels(null);
        labelDialog.value = null;
        flash(`已刪除 ${ids.length} 個標籤`);
    }
}

let stylesBase = null;
let stylesEpoch = 0;
let stylesInFlight = null;

function styleChanges(base, next) {
    const ids = new Set([...Object.keys(base), ...Object.keys(next)]);
    return [...ids].map((id) => [id, base[id] ?? null, next[id] ?? null])
        .filter(([, previous, style]) => JSON.stringify(previous) !== JSON.stringify(style));
}

function stylesChange(next) {
    if (!state.labelStylesDirty) stylesBase = state.labelStylesRemote;
    state.labelStylesDirty = !!stylesInFlight || styleChanges(stylesBase, next).length > 0;
    session.showStyles(state.labelStylesDirty ? next : state.labelStylesRemote);
}

async function stylesSave() {
    try {
        await saveStyles();
        if (!state.labelStylesDirty) flash('分類樣式已保存');
    } catch (err) {
        flash(err?.response?.data?.code === 'STALE_LABEL_STYLES'
            ? '同一分類已被他人修改，本地草稿仍保留。'
            : errMessage(err));
    }
}

function saveStyles() {
    if (stylesInFlight) return stylesInFlight;
    if (!state.labelStylesDirty) return;
    const submitted = toRaw(state.labelStyles);
    const epoch = stylesEpoch;
    const changes = styleChanges(stylesBase, submitted);
    stylesInFlight = api.notes({ action: 'label_styles', changes }).then(({ classes, seq }) => {
        const currentDraft = state.labelStyles;
        session.receiveStyles(classes, seq);
        if (epoch !== stylesEpoch) return;
        const remaining = styleChanges(submitted, currentDraft);
        const next = { ...classes };
        for (const [id, , style] of remaining) {
            if (style === null) delete next[id];
            else next[id] = style;
        }
        stylesBase = classes;
        state.labelStylesDirty = styleChanges(classes, next).length > 0;
        session.showStyles(state.labelStylesDirty ? next : state.labelStylesRemote);
        session.scheduleExport();
    }).catch((err) => {
        const data = err?.response?.data;
        if (data?.code === 'STALE_LABEL_STYLES') session.receiveStyles(data.classes, data.seq);
        throw err;
    }).finally(() => { stylesInFlight = null; });
    return stylesInFlight;
}

function stylesRevert() {
    stylesEpoch++;
    state.labelStylesDirty = false;
    session.showStyles(state.labelStylesRemote);
}

function placeToLabel(p) {
    const layer = activeLayer.value;
    if (!canLabelPlace.value) {
        flash('請先選取並鎖定一個標籤層');
        return;
    }
    editLabels(layer.id, (list) => [...list, { id: newLabelId(), text: p.name, class: 'town', vertical: false, x: Math.round(p.x), y: Math.round(p.y), area_id: p.id }]);
    flash(`已為「${p.name}」建立標籤`);
}

function syncPlaceLabels() {
    const layer = activeLayer.value;
    if (!canLabelPlace.value) return;
    const byId = new Map(places.value.map((p) => [p.id, p]));
    const n = (layer.content || []).filter((l) => l.area_id && byId.has(l.area_id)).length;
    if (!n) {
        flash('此標籤層沒有綁定地點的標籤');
        return;
    }
    if (!window.confirm(`按地點清單更新「${layer.name}」中 ${n} 個已綁定標籤的文字和位置？`)) return;
    editLabels(layer.id, (list) => list.map((l) => {
        const p = l.area_id && byId.get(l.area_id);
        return p ? { ...l, text: p.name, x: Math.round(p.x), y: Math.round(p.y) } : l;
    }));
    flash(`已同步 ${n} 個標籤`);
}

// ---- notes actions ----------------------------------------------------------------

function noteUpdate(note, fields, ok) {
    return call(() => api.notes({ action: 'update', id: note.id, version: note.version, ...fields }), ok);
}

function updateNoteGeometry(note, geometry) {
    return noteUpdate(note, { geometry: JSON.parse(JSON.stringify(geometry)) });
}

async function saveNote(fields, baseFields, done) {
    try {
        if (noteDraft.value) {
            const draft = noteDraft.value;
            const res = await call(() => api.notes({ action: 'create', ...fields, geometry: JSON.parse(JSON.stringify(draft.geometry)) }), '已建立資料');
            if (res?.id && noteDraft.value === draft) {
                noteDraft.value = null;
                selectedNoteId.value = res.id;
            }
        } else if (selectedNote.value) {
            await noteUpdate(selectedNote.value, { ...fields, base_fields: baseFields }, '已保存');
        }
    } finally {
        await nextTick();
        done();
    }
}

async function deleteNote(note) {
    if (!window.confirm(`刪除資料「${note.title}」？`)) return;
    const res = await call(() => api.notes({ action: 'delete', id: note.id, version: note.version }), '已刪除');
    if (res) selectedNoteId.value = null;
}

function locateRect([x0, y0, x1, y1]) {
    const e = engine.value;
    const w = Math.max(x1 - x0, 1);
    const h = Math.max(y1 - y0, 1);
    const fit = Math.min(e.view.width / w, e.view.height / h) * 0.8;
    e.centerOn((x0 + x1) / 2, (y0 + y1) / 2, Math.min(fit, Math.max(e.view.zoom, 1 / 8)));
}

function locateNote(note, pt) {
    if (pt) {
        engine.value.centerOn(pt[0], pt[1], Math.max(engine.value.view.zoom, 1 / 8));
        return;
    }
    const g = note.geometry;
    const rings = [...g.areas, ...(g.points.length ? [g.points] : [])];
    if (rings.length) locateRect(ringsBBox(rings));
}

function noteAddSelection(note) {
    const rings = engine.value.selectionToRings();
    if (!rings) {
        flash('目前沒有選區');
        return;
    }
    if (!note) {
        noteDraft.value.geometry.areas.push(...rings);
        flash(`已加入 ${rings.length} 片範圍`);
    } else {
        updateNoteGeometry(note, { ...note.geometry, areas: [...note.geometry.areas, ...rings] });
    }
}

function noteLoadArea(rings) {
    engine.value.ringsToSelection(rings);
    selActive.value = !!engine.value.selection.active;
    flash('已設為選區');
}

function notePickPoint() {
    pickingPoint.value = !pickingPoint.value;
    if (pickingPoint.value) tool.name = 'note';
}

function noteRemovePoint(note, i) {
    updateNoteGeometry(note, { ...note.geometry, points: note.geometry.points.filter((_, j) => j !== i) });
}

function noteRemoveArea(note, i) {
    if (!window.confirm('刪除這片範圍？')) return;
    updateNoteGeometry(note, { ...note.geometry, areas: note.geometry.areas.filter((_, j) => j !== i) });
}

async function importNotes(list) {
    if (!window.confirm(`匯入 ${list.length} 條資料？`)) return;
    let done = 0;
    for (let i = 0; i < list.length; i += 500) {
        const res = await call(() => api.notes({ action: 'import', notes: list.slice(i, i + 500) }));
        if (!res) break;
        done += res.count;
    }
    flash(`已匯入 ${done} 條資料`);
}

function newNote() {
    selectedNoteId.value = null;
    noteDraft.value = { geometry: { points: [], areas: [] } };
}

// ---- comments & history ---------------------------------------------------------

async function commentAction(payload, done) {
    const draft = commentDraft.value;
    const res = await call(() => api.comments(payload));
    if (res && payload.action === 'create' && commentDraft.value === draft) {
        commentDraft.value = null;
        commentOpenId.value = res.id || null;
    }
    done?.(!!res);
}

function locateComment(c) {
    if (c.x !== null) engine.value.centerOn(c.x, c.y, Math.max(engine.value.view.zoom, 1 / 8));
}

function locateBBox([x0, y0, x1, y1]) {
    const e = engine.value;
    const w = (x1 - x0 + 1) * TILE;
    const h = (y1 - y0 + 1) * TILE;
    e.centerOn(x0 * TILE + w / 2, y0 * TILE + h / 2, Math.min(e.view.width / w, e.view.height / h) * 0.8);
}

async function historyAction(payload, done) {
    const changesLayer = ['revert', 'restore_to'].includes(payload.action);
    const id = payload.layer_id;
    if (changesLayer) {
        if (!mayEditLayer(id)) {
            flash('請先鎖定該圖層');
            return;
        }
        if (!window.confirm(payload.action === 'revert' ? '撤銷這次修改？' : '把圖層恢復到這個版本？之後的修改會被覆蓋（仍可從歷史找回）。')) return;
        state.releasing.push(id);
    }
    try {
        const res = await call(async () => {
            if (changesLayer) {
                await saveLabelsNow(id);
                await session.flush(id);
            }
            const result = await api.historyAction({ ...payload, session_key: state.sessionKey });
            if (changesLayer) {
                engine.value.store.dropLocal(id);
                engine.value.forgetLayer(id);
                engine.value.invalidateAll();
                session.scheduleExport();
            }
            return result;
        });
        if (res) {
            const skipped = (res.skipped?.length || 0) + (res.skipped_fields?.length || 0) + (res.skipped_labels?.length || 0);
            flash(skipped ? `已完成，保留 ${skipped} 項後續修改` : '已完成');
            done?.();
        }
    } finally {
        if (changesLayer) state.releasing.splice(state.releasing.indexOf(id), 1);
    }
}

// ---- selection & misc ---------------------------------------------------------

function selectionCmd(cmd) {
    const sel = engine.value?.selection;
    if (!sel) return;
    if (cmd === 'none') sel.clear();
    else if (cmd === 'all') sel.selectAll();
    else if (cmd === 'invert') sel.invert();
    selActive.value = !!sel.active;
}

async function exportNow() {
    exportProgress.value = 0;
    try {
        await Promise.all(Object.keys(state.labelDirty).map((id) => saveLabelsNow(Number(id))));
        await session.flush();
        await session.exportComposite((f) => (exportProgress.value = f));
        flash('公開圖已更新');
    } catch (err) {
        flash(`匯出失敗：${errMessage(err)}`);
    } finally {
        exportProgress.value = null;
    }
}

const lonLatText = computed(() => {
    const p = hoverLonLat.value;
    if (!p) return '';
    return `${p[0].toFixed(4)}°E ${p[1].toFixed(4)}°N`;
});

const conflictId = computed(() => Number(Object.keys(state.conflicts)[0]));
const draftConflict = computed(() => state.conflicts[conflictId.value]);
const saveText = computed(() => {
    if (state.offline) return '離線，正在重試…';
    if (draftConflict.value) return `「${draftConflict.value.name}」${draftConflict.value.message}`;
    if (state.saveError) return state.saveError;
    if (state.saving) return '保存中…';
    if (state.pending) return `${state.pending} 個圖塊待保存`;
    if (Object.keys(state.labelDirty).length) return '標籤待保存';
    if (state.lastSaved) return `已保存 ${new Date(state.lastSaved).toLocaleTimeString()}`;
    return '';
});

const compositeText = computed(() => {
    if (state.exporting) return '公開圖更新中…';
    const c = state.composite;
    if (!c) return '尚未發佈公開圖';
    return session.needsExport() ? `公開圖待更新（上次 ${String(c.updated_at).slice(0, 16)}）` : `公開圖已是最新（${String(c.updated_at).slice(0, 16)}）`;
});

const paintTool = computed(() => ['brush', 'eraser', 'smudge', 'blur', 'bucket', 'gradient'].includes(tool.name));
const zoomTooFar = computed(() => paintTool.value && engine.value && zoomPct.value > 0 && !engine.value.canPaintAtZoom());
const targetText = computed(() => {
    const l = activeLayer.value;
    if (!l) return '未選圖層';
    if (!activeHeld.value) return `「${l.name}」未鎖定`;
    return `正在編輯「${l.name}」${targetPlane.value === 1 ? '的蒙版' : ''}`;
});
const inputCls = 'border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900';
</script>

<template>
    <div class="fixed inset-0 z-[60] flex flex-col bg-background dark:bg-slate-900 text-slate-800 dark:text-slate-100 font-sans">
        <div v-if="fatal" class="m-auto p-6 border-l-4 border-accent bg-white dark:bg-slate-800 shadow-[4px_4px_0_rgba(0,0,0,0.1)]">
            <p class="mb-3">{{ fatal }}</p>
            <RouterLink to="/" class="text-accent underline">返回首頁</RouterLink>
        </div>
        <template v-else>
            <!-- Top bar -->
            <header class="flex items-center gap-2 px-2 py-1 border-b border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-800">
                <button type="button" class="text-xs px-2 py-1 border" :class="leftOpen ? 'border-accent text-accent' : 'border-gray-400'" title="資料欄" @click="leftOpen ? (leftOpen = false) : openLeft(leftTab)">☰ 資料</button>
                <RouterLink to="/" class="font-bold text-accent font-serif whitespace-nowrap">泛粵大典</RouterLink>
                <span class="font-serif whitespace-nowrap hidden sm:inline">方言地圖（草稿）</span>
                <span class="text-xs text-gray-500 truncate hidden md:inline">{{ targetText }}</span>
                <span class="flex-1"></span>
                <span class="text-xs whitespace-nowrap hidden sm:inline" :class="state.saveError || draftConflict ? 'text-accent font-bold' : 'text-gray-500'">{{ saveText }}</span>
                <button v-if="draftConflict" type="button" class="text-xs px-2 py-0.5 border border-accent text-accent"
                    :title="draftConflict.name" @click="session.discardLocal(conflictId)">放棄本地修改</button>
                <button type="button" class="text-xs px-2 py-1 border border-gray-400 whitespace-nowrap" :disabled="state.exporting"
                    :title="compositeText" @click="exportNow">
                    {{ exportProgress !== null ? `匯出 ${Math.round(exportProgress * 100)}%` : '更新公開圖' }}
                </button>
                <RouterLink to="/dialect-map" class="text-xs underline whitespace-nowrap hidden sm:inline">公開圖</RouterLink>
                <button type="button" class="text-xs px-2 py-1 border" :class="rightOpen ? 'border-accent text-accent' : 'border-gray-400'" title="圖層面板" @click="rightOpen ? (rightOpen = false) : openRight(rightTab)">圖層 ☰</button>
            </header>

            <!-- Tools -->
            <div class="flex items-stretch gap-0.5 px-1 py-1 border-b border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-800 overflow-x-auto">
                <button v-for="t in TOOLS" :key="t.name" type="button"
                    class="flex flex-col items-center justify-center min-w-[44px] px-1 py-0.5 border-b-2 text-xs"
                    :class="tool.name === t.name ? 'border-accent text-accent bg-accent/10' : 'border-transparent hover:bg-gray-100 dark:hover:bg-slate-700'"
                    :title="`${t.label}（${t.key.toUpperCase()}）`" :aria-pressed="tool.name === t.name" @click="tool.name = t.name">
                    <span class="text-base leading-none">{{ t.icon }}</span>
                    <span class="leading-tight">{{ t.label }}</span>
                </button>
                <span class="w-px bg-gray-300 dark:bg-slate-600 mx-1"></span>
                <button type="button" class="px-2 text-xs hover:bg-gray-100 dark:hover:bg-slate-700" title="撤銷（Ctrl+Z）" @click="engine?.undo()">↶ 撤銷</button>
                <button type="button" class="px-2 text-xs hover:bg-gray-100 dark:hover:bg-slate-700" title="重做（Ctrl+Shift+Z）" @click="engine?.redo()">↷ 重做</button>
                <span class="w-px bg-gray-300 dark:bg-slate-600 mx-1"></span>
                <button type="button" class="px-2 text-xs hover:bg-gray-100 dark:hover:bg-slate-700" @click="selectionCmd('none')">取消選區</button>
                <button type="button" class="px-2 text-xs hover:bg-gray-100 dark:hover:bg-slate-700" @click="selectionCmd('invert')">反選</button>
                <button type="button" class="px-2 text-xs hover:bg-gray-100 dark:hover:bg-slate-700" @click="engine?.fit()">全圖</button>
            </div>

            <!-- Tool options -->
            <div class="flex items-center gap-3 px-2 py-1 border-b border-gray-300 dark:border-slate-700 bg-gray-50 dark:bg-slate-800/70 text-xs overflow-x-auto whitespace-nowrap">
                <template v-if="['brush', 'bucket', 'gradient'].includes(tool.name) && targetPlane === 1">
                    <label class="flex items-center gap-1">蒙版
                        <select v-model="tool.maskValue" :class="inputCls">
                            <option value="white">白（顯示）</option>
                            <option value="black">黑（隱藏）</option>
                        </select>
                    </label>
                </template>
                <template v-else-if="['brush', 'bucket', 'gradient'].includes(tool.name)">
                    <label class="flex items-center gap-1">顏色 <input v-model="tool.color" type="color" class="w-8 h-6 p-0 border border-gray-400" @change="pushRecent(tool.color)" /></label>
                    <input v-model="tool.color" class="w-20 px-1 font-mono" :class="inputCls" maxlength="7" />
                    <span class="flex gap-0.5">
                        <button v-for="c in recentColors" :key="c" type="button" class="w-4 h-4 border border-gray-400" :style="{ background: c }" :title="c" @click="tool.color = c"></button>
                    </span>
                </template>
                <template v-if="tool.name === 'gradient' && targetPlane === 0">
                    <label class="flex items-center gap-1">漸變到
                        <select v-model="tool.gradientTo" :class="inputCls">
                            <option value="color">第二色</option>
                            <option value="transparent">透明</option>
                        </select>
                    </label>
                    <input v-if="tool.gradientTo === 'color'" v-model="tool.color2" type="color" class="w-8 h-6 p-0 border border-gray-400" />
                </template>
                <template v-if="BRUSH_TOOLS.includes(tool.name)">
                    <label class="flex items-center gap-1" title="Shift+左右拖動、Alt+滾輪、[ ] 調整；1–9 調用預設，Shift+數字保存當前大小為預設">
                        大小 <input v-model.number="tool.size" type="range" min="2" :max="MAX_BRUSH" class="w-28 accent-[#D32913]" /> <span class="w-10">{{ tool.size }}</span>
                    </label>
                    <span class="flex gap-0.5" title="1–9 調用；Shift+數字把當前大小存入">
                        <button v-for="(s, i) in brushPresets" :key="i" type="button" class="px-1 border text-[10px] leading-4"
                            :class="s === tool.size ? 'border-accent text-accent' : 'border-gray-300 dark:border-slate-600'" @click="tool.size = s">{{ i + 1 }}·{{ s }}</button>
                    </span>
                    <label class="flex items-center gap-1">硬度 <input v-model.number="tool.hardness" type="range" min="0" max="1" step="0.05" class="w-20 accent-[#D32913]" /></label>
                </template>
                <template v-if="['brush', 'eraser'].includes(tool.name)">
                    <label class="flex items-center gap-1">流量 <input v-model.number="tool.flow" type="range" min="0.02" max="1" step="0.02" class="w-20 accent-[#D32913]" /></label>
                </template>
                <template v-if="['brush', 'eraser', 'bucket', 'gradient'].includes(tool.name)">
                    <label class="flex items-center gap-1">不透明度 <input v-model.number="tool.opacity" type="range" min="0.02" max="1" step="0.02" class="w-20 accent-[#D32913]" /> {{ Math.round(tool.opacity * 100) }}%</label>
                </template>
                <template v-if="['smudge', 'blur'].includes(tool.name)">
                    <label class="flex items-center gap-1">強度 <input v-model.number="tool.strength" type="range" min="0.05" max="1" step="0.05" class="w-20 accent-[#D32913]" /></label>
                </template>
                <template v-if="BRUSH_TOOLS.includes(tool.name)">
                    <label class="flex items-center gap-1"><input v-model="tool.pressureSize" type="checkbox" />壓感→大小</label>
                    <label class="flex items-center gap-1"><input v-model="tool.pressureOpacity" type="checkbox" />壓感→濃度</label>
                </template>
                <template v-if="['lasso', 'wand', 'boundary'].includes(tool.name)">
                    <label class="flex items-center gap-1">方式
                        <select v-model="tool.selMode" :class="inputCls">
                            <option value="replace">替換</option>
                            <option value="add">加入（Shift）</option>
                            <option value="subtract">減去（Alt）</option>
                            <option value="intersect">交集</option>
                        </select>
                    </label>
                </template>
                <template v-if="['wand', 'bucket'].includes(tool.name)">
                    <label v-if="tool.name === 'bucket'" class="flex items-center gap-1">範圍
                        <select v-model="tool.fillMode" :class="inputCls">
                            <option value="region">相近顏色區域</option>
                            <option value="selection">整個選區</option>
                        </select>
                    </label>
                    <template v-if="tool.name === 'wand' || tool.fillMode === 'region'">
                        <label class="flex items-center gap-1">容差 <input v-model.number="tool.threshold" type="range" min="0" max="128" class="w-24 accent-[#D32913]" /> {{ tool.threshold }}</label>
                        <label v-if="tool.name === 'wand'" class="flex items-center gap-1"><input v-model="tool.contiguous" type="checkbox" />只選相連</label>
                        <label class="flex items-center gap-1"><input v-model="tool.sampleMerged" type="checkbox" />按合併後顏色</label>
                    </template>
                </template>
                <template v-if="tool.name === 'boundary'">
                    <span>邊界：</span>
                    <label v-for="s in BASEMAP_STYLES.filter((x) => x.cls.startsWith('adm'))" :key="s.cls" class="flex items-center gap-1">
                        <input v-model="tool.boundaryClasses" type="checkbox" :value="s.cls" />{{ s.name }}
                    </label>
                </template>
                <template v-if="tool.name === 'labels'">
                    <span class="text-gray-500">點擊空白處新增標籤；點擊標籤編輯；拖動移動；Shift+點擊多選後整批拖動。</span>
                    <label class="flex items-center gap-1"><input v-model="overlays.labelCollide" type="checkbox" />重疊時隱藏低優先級</label>
                </template>
                <template v-if="tool.name === 'note'">
                    <span class="text-gray-500">{{ pickingPoint ? '點擊地圖為目前資料加點（Esc 取消）' : '點擊圖釘查看資料；點擊空白處新增資料；縮小時圖釘會合併，點擊放大。' }}</span>
                </template>
                <template v-if="tool.name === 'inspect'">
                    <span class="text-gray-500">點擊地圖查看此處各圖層顏色、覆蓋的資料、附近地點與評論。</span>
                </template>
                <template v-if="tool.name === 'comment'">
                    <span class="text-gray-500">點擊地圖新增評論；點擊紅色標記查看。</span>
                </template>
                <span class="flex-1"></span>
                <label class="flex items-center gap-1" title="關閉時，手指拖動用於移動地圖，觸控筆用於繪畫"><input v-model="tool.touchDraws" type="checkbox" />手指繪畫</label>
            </div>

            <div class="flex flex-1 min-h-0 relative">
                <!-- Left column: text information -->
                <aside v-show="leftOpen"
                    class="w-72 max-w-[90vw] flex flex-col min-h-0 border-r border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-900 absolute lg:static left-0 inset-y-0 z-10 shadow-[4px_0_0_rgba(0,0,0,0.06)] lg:shadow-none">
                    <nav class="flex border-b border-gray-300 dark:border-slate-700 text-sm">
                        <button v-for="[k, v] in LEFT_TABS" :key="k" type="button" class="flex-1 py-2 border-b-2"
                            :class="leftTab === k ? 'border-accent text-accent' : 'border-transparent'" @click="leftTab = k">{{ v }}</button>
                        <button type="button" class="px-2 lg:hidden" aria-label="關閉" @click="leftOpen = false">✕</button>
                    </nav>
                    <div class="flex-1 min-h-0">
                        <InfoPanel v-if="leftTab === 'info'" :info="info"
                            @select-layer="activeId = $event; openRight('layers')" @open-note="selectedNoteId = $event; noteDraft = null; openLeft('notes')"
                            @locate-place="locatePlace" @open-comment="commentOpenId = $event; openLeft('comments')" />
                        <NotesPanel v-else-if="leftTab === 'notes'" :notes="notesList" :selected-id="selectedNoteId" :draft="noteDraft" :picking="pickingPoint"
                            :has-selection="selActive" :projection="projection" :filters="noteFilters"
                            @select="selectedNoteId = $event; noteDraft = null" @new="newNote" @cancel-draft="noteDraft = null" @save="saveNote" @delete="deleteNote"
                            @locate="locateNote" @locate-area="locateRect(ringsBBox([$event]))" @add-selection="noteAddSelection" @load-area="noteLoadArea"
                            @pick-point="notePickPoint" @remove-point="noteRemovePoint" @remove-area="noteRemoveArea" @import="importNotes" @error="flash" />
                        <PlacesPanel v-else-if="leftTab === 'places'" :places="places" :checking="placesChecking" :threshold="placeThreshold"
                            :can-label="canLabelPlace" :labelled="labelledAreas"
                            @locate="locatePlace" @check="checkPlaces" @update:threshold="placeThreshold = $event" @make-label="placeToLabel" @sync-labels="syncPlaceLabels" />
                        <LabelsPanel v-else-if="leftTab === 'labels'" :state="state" :styles="labelClassOptions" :styles-dirty="state.labelStylesDirty" :zoom="viewZoom"
                            :selection="labelSelection" @locate="locateLabel" @select="selectLabels" @batch-class="batchClass" @batch-delete="batchDelete"
                            @styles-change="stylesChange" @styles-save="stylesSave" @styles-revert="stylesRevert" />
                        <CommentPanel v-else :state="state" :open-id="commentOpenId" :draft="commentDraft" :active-layer-id="activeId"
                            @open="commentOpenId = $event" @locate="locateComment" @action="commentAction" @cancel-draft="commentDraft = null" />
                    </div>
                </aside>

                <!-- Canvas -->
                <div class="flex-1 min-w-0 relative overflow-hidden touch-none select-none" :class="busy ? 'cursor-wait' : tool.name === 'pan' ? 'cursor-grab' : 'cursor-crosshair'">
                    <canvas ref="canvasRef" class="block"></canvas>
                    <div v-if="!state.ready" class="absolute inset-0 flex items-center justify-center text-gray-500">載入中…</div>
                    <div v-if="zoomTooFar" class="absolute top-2 left-1/2 -translate-x-1/2 px-3 py-1 text-xs bg-white/90 dark:bg-slate-800/90 border-l-4 border-accent shadow-[2px_2px_0_rgba(0,0,0,0.15)]">
                        請放大到 {{ Math.ceil(engine.minPaintZoom() * 1000) / 10 }}% 以上再繪製
                    </div>
                    <div v-if="state.notice" class="absolute top-2 left-2 max-w-sm px-3 py-2 text-xs bg-white dark:bg-slate-800 border-l-4 border-accent shadow-[3px_3px_0_rgba(0,0,0,0.15)]">
                        {{ state.notice }}
                        <button type="button" class="ml-2 underline" @click="state.notice = null">知道了</button>
                    </div>
                    <div v-if="status" class="absolute bottom-8 left-1/2 -translate-x-1/2 px-3 py-1 text-xs bg-slate-800 text-white shadow-[2px_2px_0_rgba(0,0,0,0.2)]">{{ status }}</div>

                    <!-- Label dialog -->
                    <div v-if="labelDialog" class="absolute top-2 right-2 w-80 max-w-[calc(100%-1rem)] max-h-[calc(100%-3rem)] overflow-y-auto p-3 space-y-2 text-sm bg-white dark:bg-slate-800 border-l-4 border-accent shadow-[4px_4px_0_rgba(0,0,0,0.15)]"
                        @keydown.esc="labelDialog = null">
                        <div class="font-bold">{{ labelDialog.id ? '標籤' : '新標籤' }}</div>
                        <fieldset :disabled="!labelDialog.editable" class="space-y-2">
                            <textarea v-model="labelDialog.text" rows="2" class="w-full px-2 py-1 font-serif" :class="inputCls" placeholder="文字（可換行）"></textarea>
                            <div class="flex gap-2 items-center text-xs flex-wrap">
                                <select v-model="labelDialog.class" :class="inputCls">
                                    <option v-for="(c, k) in labelClassOptions" :key="k" :value="k">{{ c.name }}</option>
                                </select>
                                <label class="flex items-center gap-1"><input v-model="labelDialog.vertical" type="checkbox" :disabled="!!labelDialog.path" />直排</label>
                                <label class="flex items-center gap-1">顏色 <input v-model="labelDialog.color" type="color" class="w-7 h-5 p-0" /></label>
                            </div>
                            <div class="grid grid-cols-3 gap-1 text-xs">
                                <label>大小倍數<input v-model.number="labelDialog.size" type="number" min="0.2" max="5" step="0.1" class="w-full px-1" :class="inputCls" /></label>
                                <label>旋轉 °<input v-model.number="labelDialog.rotation" type="number" min="-180" max="180" step="5" class="w-full px-1" :class="inputCls" :disabled="!!labelDialog.path" /></label>
                                <label>字距（字寬）<input v-model.number="labelDialog.spacing" type="number" min="-0.5" max="10" step="0.1" class="w-full px-1" :class="inputCls" /></label>
                            </div>
                            <div class="flex gap-2 items-center text-xs flex-wrap">
                                <span>路徑：{{ labelDialog.path ? `${labelDialog.path.length} 點` : '無' }}</span>
                                <button type="button" class="underline" @click="startLabelMode('path')">{{ labelDialog.path ? '重畫' : '沿路徑排列' }}</button>
                                <button v-if="labelDialog.path" type="button" class="underline" @click="clearLabelProp('path')">清除</button>
                            </div>
                            <div class="flex gap-2 items-center text-xs flex-wrap">
                                <span>引線：{{ labelDialog.anchor ? '有' : '無' }}</span>
                                <button type="button" class="underline" @click="startLabelMode('anchor')">{{ labelDialog.anchor ? '改指向' : '加引線' }}</button>
                                <button v-if="labelDialog.anchor" type="button" class="underline" @click="clearLabelProp('anchor')">清除</button>
                            </div>
                            <div class="flex gap-1 items-center text-xs">
                                <span class="whitespace-nowrap">綁定地點</span>
                                <select v-model.number="labelDialog.area_id" class="flex-1 min-w-0" :class="inputCls">
                                    <option :value="0">（無）</option>
                                    <option v-for="p in places" :key="p.id" :value="p.id">{{ p.first }} {{ p.second }}{{ p.third ? `·${p.third}` : '' }}</option>
                                </select>
                                <button v-if="labelDialog.area_id" type="button" class="underline whitespace-nowrap" title="用地點名稱和座標" @click="bindPlaceToDialog">套用</button>
                            </div>
                        </fieldset>
                        <div class="flex gap-1">
                            <button v-if="labelDialog.editable" type="button" class="px-3 py-1 text-xs bg-accent text-white" @click="saveLabelDialog">確定</button>
                            <button v-if="labelDialog.editable && labelDialog.id" type="button" class="px-3 py-1 text-xs border border-gray-400" @click="deleteLabel">刪除</button>
                            <button type="button" class="px-3 py-1 text-xs" @click="labelDialog = null">關閉</button>
                        </div>
                        <div v-if="!labelDialog.editable" class="text-xs text-gray-500">鎖定此標籤層後才能修改。</div>
                    </div>

                    <!-- Status bar -->
                    <div class="absolute bottom-0 inset-x-0 flex gap-3 px-2 py-0.5 text-[11px] bg-white/80 dark:bg-slate-900/80 text-gray-600 dark:text-gray-300 pointer-events-none">
                        <span>{{ zoomPct }}%</span>
                        <span>{{ lonLatText }}</span>
                        <span class="flex-1"></span>
                        <span class="hidden sm:inline">{{ compositeText }}</span>
                    </div>
                </div>

                <!-- Right column: layers & settings -->
                <aside v-show="rightOpen"
                    class="w-80 max-w-[90vw] flex flex-col min-h-0 border-l border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-900 absolute lg:static right-0 inset-y-0 z-10 shadow-[-4px_0_0_rgba(0,0,0,0.06)] lg:shadow-none">
                    <nav class="flex border-b border-gray-300 dark:border-slate-700 text-sm">
                        <button v-for="[k, v] in RIGHT_TABS" :key="k" type="button"
                            class="flex-1 py-2 border-b-2" :class="rightTab === k ? 'border-accent text-accent' : 'border-transparent'" @click="rightTab = k">{{ v }}</button>
                        <button type="button" class="px-2 lg:hidden" aria-label="關閉" @click="rightOpen = false">✕</button>
                    </nav>
                    <div class="flex-1 min-h-0">
                        <LayerPanel v-if="rightTab === 'layers'" :state="state" :tree="tree" :active-id="activeId" :edit-mask="editMask" :local-hidden="localHidden"
                            @select="activeId = $event" @toggle-local="toggleLocal" @lock="lockLayer($event)" @force="lockLayer($event, true)"
                            @unlock="unlockLayer" @create="createLayer" @update="updateLayer" @move="moveLayer" @delete="deleteLayer"
                            @edit-mask="editMask = $event" @commit="commitMessage" @duplicate="duplicateLayer" @merge-down="mergeDown" @close-gaps="closeGaps" />
                        <HistoryPanel v-else-if="rightTab === 'history'" :state="state" :active-layer-id="activeId"
                            @locate="locateBBox" @action="historyAction" @error="flash(errMessage($event))" />
                        <div v-else class="p-3 space-y-3 text-sm overflow-y-auto h-full">
                            <div class="space-y-1">
                                <div class="font-bold text-xs text-gray-500">疊加層（僅本機，自動記住）</div>
                                <label class="flex items-center gap-2"><input v-model="overlays.basemap" type="checkbox" />底圖線條</label>
                                <label class="flex items-center gap-2"><input v-model="overlays.labels" type="checkbox" />標籤</label>
                                <label class="flex items-center gap-2 pl-5"><input v-model="overlays.labelCollide" type="checkbox" />重疊時隱藏低優先級標籤</label>
                                <label class="flex items-center gap-2"><input v-model="overlays.notes" type="checkbox" />資料圖釘</label>
                                <label class="flex items-center gap-2"><input v-model="overlays.places" type="checkbox" />地點圓點</label>
                                <label class="flex items-center gap-2"><input v-model="overlays.comments" type="checkbox" />評論標記</label>
                            </div>
                            <div class="space-y-1">
                                <div class="font-bold text-xs text-gray-500">底圖要素（僅本機，自動記住）</div>
                                <label v-for="s in BASEMAP_STYLES" :key="s.cls" class="flex items-center gap-2">
                                    <input v-model="basemapOn[s.cls]" type="checkbox" />
                                    <span class="inline-block w-6 h-0.5" :style="{ background: s.color }"></span>{{ s.name }}
                                </label>
                            </div>
                            <div class="space-y-1 text-xs text-gray-600 dark:text-gray-300">
                                <div class="font-bold text-gray-500">畫筆大小快捷操作</div>
                                <p>Shift + 左右拖動；Alt + 滾輪；[ 和 ]；數字 1–9 調用預設，Shift + 數字把當前大小存為預設。Ctrl + 滾輪（觸控板捏合）縮放畫布。</p>
                            </div>
                            <p class="text-xs text-gray-500">底圖：© OpenStreetMap contributors (ODbL)；HydroRIVERS。鄉鎮界資料不全。</p>
                        </div>
                    </div>
                </aside>
            </div>
        </template>
    </div>
</template>
