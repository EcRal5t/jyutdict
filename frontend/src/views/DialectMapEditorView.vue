<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw, watch } from 'vue';
import { RouterLink } from 'vue-router';
import api from '@/api/dialectMap.js';
import { MapEngine } from '@/dialect-map/engine.js';
import { Session, createState, errMessage } from '@/dialect-map/session.js';
import { createProjection } from '@/dialect-map/projection.js';
import { BASEMAP_STYLES } from '@/dialect-map/basemap.js';
import { DATA_BASE, LABEL_CLASSES, TILE } from '@/dialect-map/constants.js';
import LayerPanel from '@/components/dialect-map/LayerPanel.vue';
import CommentPanel from '@/components/dialect-map/CommentPanel.vue';
import HistoryPanel from '@/components/dialect-map/HistoryPanel.vue';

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
    { name: 'comment', label: '評論', key: 'c', icon: '✎' },
];

const state = reactive(createState());
const session = new Session(state);
const engine = shallowRef(null);
const canvasRef = ref(null);
const projection = shallowRef(null);
const fatal = ref(null);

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
try {
    const saved = JSON.parse(localStorage.getItem('dialectMapTool') || 'null');
    if (saved) Object.assign(tool, saved, { name: tool.name });
} catch (e) {
    // ignore
}
watch(tool, () => {
    try {
        localStorage.setItem('dialectMapTool', JSON.stringify(tool));
    } catch (e) {
        // ignore
    }
}, { deep: true });

const activeId = ref(null);
const editMask = ref(false);
const localHidden = reactive({});
const panel = ref('layers');
const panelOpen = ref(window.innerWidth >= 1024);
const status = ref('');
const busy = ref(false);
const hoverLonLat = ref(null);
const zoomPct = ref(0);
const recentColors = ref([]);
const commentOpenId = ref(null);
const commentDraft = ref(null);
const labelDialog = ref(null);
const exportProgress = ref(null);
const basemapOn = reactive(Object.fromEntries(BASEMAP_STYLES.map((s) => [s.cls, true])));
const overlays = reactive({ basemap: true, labels: true, comments: true });

let statusTimer = null;
function flash(text) {
    status.value = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (status.value = ''), 4000);
}

// ---- layer tree -------------------------------------------------------------

const tree = computed(() => {
    void state.treeVersion;
    const layers = Object.values(state.layers);
    const byParent = new Map();
    for (const l of layers) {
        const p = l.parent_id || 0;
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(l);
    }
    const build = (pid) => (byParent.get(pid) || [])
        .sort((a, b) => a.position - b.position || a.id - b.id)
        .map((layer) => ({ layer: toRaw(layer), children: layer.kind === 'group' ? build(layer.id) : [] }));
    return build(0);
});
let rawTree = [];
watch(tree, (t) => {
    rawTree = t;
    engine.value?.invalidateAll();
}, { immediate: true });

const activeLayer = computed(() => (activeId.value ? state.layers[activeId.value] : null));
const activeHeld = computed(() => activeLayer.value && state.held.includes(activeLayer.value.id));
const targetPlane = computed(() => (activeLayer.value?.has_mask && (editMask.value || activeLayer.value.kind === 'group') ? 1 : 0));

watch(activeId, () => {
    editMask.value = false;
});
watch(() => [state.layers, localHidden], () => engine.value?.invalidateAll(), { deep: true });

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
            if (!layer || !state.held.includes(layer.id)) return null;
            if (layer.kind === 'labels') return { layerId: layer.id, plane: 0, kind: 'labels' };
            if (layer.kind === 'group' && !layer.has_mask) return null;
            return { layerId: layer.id, plane: targetPlane.value, kind: layer.kind };
        },
        tool: () => tool,
        comments: () => Object.values(state.comments),
        canUndo: (edit) => state.held.includes(edit.layerId),
        onViewChange: () => {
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
        onSelectionChange: () => {},
        onLabelClick: (layer, label, x, y) => openLabelDialog(layer, label, x, y),
        onLabelMoved: (layer, label, origX, origY) => {
            const after = cloneLabels(layer.content);
            const before = cloneLabels(after);
            const b = before.find((l) => l.id === label.id);
            if (b) {
                b.x = origX;
                b.y = origY;
            }
            commitLabels(layer.id, before, after);
        },
        onCommentClick: (id, x, y) => {
            panel.value = 'comments';
            panelOpen.value = true;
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
        });
        engine.value.fit();
        window.addEventListener('keydown', onKey);
        window.addEventListener('beforeunload', onBeforeUnload);
    } catch (err) {
        fatal.value = err?.response?.status === 403 ? '只有管理員可以編輯方言地圖。' : `載入失敗：${errMessage(err)}`;
    }
});

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', onBeforeUnload);
    session.flush().catch(() => {}).finally(() => session.stop());
    engine.value?.destroy();
});

function onBeforeUnload(e) {
    if (session.pendingCount() || Object.keys(state.labelDirty).length) {
        session.save(null, true);
        e.preventDefault();
        e.returnValue = '';
    }
}

function onKey(e) {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = TOOLS.find((x) => x.key === e.key.toLowerCase());
    if (t) {
        tool.name = t.name;
        return;
    }
    if (e.key === '[') tool.size = Math.max(2, Math.round(tool.size / 1.2));
    else if (e.key === ']') tool.size = Math.min(2000, Math.round(tool.size * 1.2));
    else if (e.key === 'x') [tool.color, tool.color2] = [tool.color2, tool.color];
    else if (e.key === 'Escape') {
        labelDialog.value = null;
        commentDraft.value = null;
    }
}

watch(() => tool.name, () => engine.value?.requestRender());

// ---- layer actions -----------------------------------------------------------

async function call(fn, ok) {
    try {
        const res = await fn();
        if (ok) flash(ok);
        await session.poll();
        return res;
    } catch (err) {
        const code = err?.response?.data?.code;
        if (code === 'LOCK_REQUIRED') flash('請先「開始編輯」鎖定該圖層');
        else if (code === 'LOCKED') flash('圖層正被他人編輯');
        else flash(errMessage(err));
        return null;
    }
}

async function lockLayer(layer, force = false) {
    if (force && !window.confirm(`強制接管「${layer.name}」？對方未保存的修改會丟失。`)) return;
    await call(() => session.acquire(layer.id, force), force ? '已接管編輯' : '已開始編輯');
}

async function unlockLayer(layer) {
    await saveLabelsNow(layer.id);
    await call(() => session.release(layer.id), '已結束編輯');
}

async function createLayer(payload) {
    const res = await call(() => api.layers({ action: 'create', session_key: state.sessionKey, ...payload }), '已建立圖層');
    if (res?.layer) {
        state.held = [...new Set([...state.held, res.layer.id])];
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

async function deleteLayer(layer) {
    if (!window.confirm(`刪除圖層「${layer.name}」？可在歷史中恢復。`)) return;
    await session.flush(layer.id).catch(() => {});
    const res = await call(() => api.layers({ action: 'delete', session_key: state.sessionKey, layer_id: layer.id }), '已刪除圖層');
    if (res) activeId.value = null;
}

async function commitMessage(layer, message, important) {
    await session.flush(layer.id).catch(() => {});
    await saveLabelsNow(layer.id);
    await call(() => api.historyAction({ action: 'commit', layer_id: layer.id, session_key: state.sessionKey, message, important }), '已記錄說明');
}

function toggleLocal(id) {
    localHidden[id] = !localHidden[id];
}

// ---- labels -------------------------------------------------------------------

function cloneLabels(list) {
    return JSON.parse(JSON.stringify(list || []));
}

const labelTimers = {};
function setLabels(layerId, list) {
    const layer = state.layers[layerId];
    if (!layer) return;
    layer.content = list;
    state.labelDirty[layerId] = true;
    engine.value?.requestRender();
    clearTimeout(labelTimers[layerId]);
    labelTimers[layerId] = setTimeout(() => saveLabelsNow(layerId), 1200);
}

async function saveLabelsNow(layerId) {
    clearTimeout(labelTimers[layerId]);
    if (!state.labelDirty[layerId]) return;
    const layer = state.layers[layerId];
    if (!layer || !state.held.includes(layerId)) return;
    try {
        await api.layers({ action: 'update', session_key: state.sessionKey, layer_id: layerId, props: { content: cloneLabels(layer.content) } });
        delete state.labelDirty[layerId];
        session.scheduleExport();
    } catch (err) {
        flash(`標籤保存失敗：${errMessage(err)}`);
    }
}

function commitLabels(layerId, before, after) {
    setLabels(layerId, cloneLabels(after));
    engine.value.pushUndo({
        layerId,
        label: '標籤',
        undo: () => setLabels(layerId, cloneLabels(before)),
        redo: () => setLabels(layerId, cloneLabels(after)),
    });
}

function openLabelDialog(layer, label, x, y) {
    if (!layer) {
        labelDialog.value = null;
        if (tool.name === 'labels') flash('請先選取並鎖定一個標籤層，再點擊地圖新增標籤');
        return;
    }
    const editable = state.held.includes(layer.id);
    if (label) {
        labelDialog.value = { layerId: layer.id, id: label.id, editable, text: label.text, class: label.class, vertical: !!label.vertical, color: label.color || '#000000', x: label.x, y: label.y };
    } else if (editable) {
        labelDialog.value = { layerId: layer.id, id: null, editable, text: '', class: 'town', vertical: false, color: '#000000', x, y };
    }
}

function saveLabelDialog() {
    const d = labelDialog.value;
    const layer = state.layers[d.layerId];
    if (!layer || !d.text.trim()) return;
    const before = cloneLabels(layer.content);
    const after = cloneLabels(layer.content);
    const item = { text: d.text.trim(), class: d.class, vertical: d.vertical, x: d.x, y: d.y };
    if (d.color && d.color !== '#000000') item.color = d.color;
    if (d.id) {
        const i = after.findIndex((l) => l.id === d.id);
        if (i >= 0) after[i] = { ...after[i], ...item, color: item.color };
        if (!item.color) delete after[i]?.color;
    } else {
        item.id = Math.random().toString(36).slice(2, 12);
        after.push(item);
    }
    commitLabels(d.layerId, before, after);
    labelDialog.value = null;
}

function deleteLabel() {
    const d = labelDialog.value;
    const layer = state.layers[d.layerId];
    if (!layer || !d.id) return;
    const before = cloneLabels(layer.content);
    commitLabels(d.layerId, before, before.filter((l) => l.id !== d.id));
    labelDialog.value = null;
    engine.value.selectedLabel = null;
}

// ---- comments & history ---------------------------------------------------------

async function commentAction(payload) {
    const res = await call(() => api.comments(payload));
    if (res && payload.action === 'create') {
        commentDraft.value = null;
        commentOpenId.value = res.id || null;
    }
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
    if (['revert', 'restore_to'].includes(payload.action)) {
        if (!state.held.includes(payload.layer_id)) {
            flash('請先鎖定該圖層');
            return;
        }
        if (!window.confirm(payload.action === 'revert' ? '撤銷這次修改？' : '把圖層恢復到這個版本？之後的修改會被覆蓋（仍可從歷史找回）。')) return;
        await session.flush(payload.layer_id).catch(() => {});
        engine.value.store.dropLocal(payload.layer_id);
        engine.value.forgetLayer(payload.layer_id);
    }
    const res = await call(() => api.historyAction({ ...payload, session_key: state.sessionKey }), '已完成');
    if (res) done?.();
}

// ---- selection & misc ---------------------------------------------------------

function selectionCmd(cmd) {
    const sel = engine.value?.selection;
    if (!sel) return;
    if (cmd === 'none') sel.clear();
    else if (cmd === 'all') sel.selectAll();
    else if (cmd === 'invert') sel.invert();
}

async function exportNow() {
    exportProgress.value = 0;
    try {
        await session.flush();
        await session.exportComposite((f) => (exportProgress.value = f));
        flash('公開圖已更新');
    } catch (err) {
        flash(`匯出失敗：${errMessage(err)}`);
    } finally {
        exportProgress.value = null;
    }
}

watch(basemapOn, () => {
    const b = engine.value?.basemap;
    if (!b) return;
    for (const s of BASEMAP_STYLES) {
        if (b.enabled.has(s.cls) !== basemapOn[s.cls]) b.setEnabled(s.cls, basemapOn[s.cls]);
    }
    engine.value.requestRender();
});
watch(overlays, () => {
    const e = engine.value;
    if (!e) return;
    e.showBasemap = overlays.basemap;
    e.showLabels = overlays.labels;
    e.showComments = overlays.comments;
    e.requestRender();
});

const lonLatText = computed(() => {
    const p = hoverLonLat.value;
    if (!p) return '';
    return `${p[0].toFixed(4)}°E ${p[1].toFixed(4)}°N`;
});

const saveText = computed(() => {
    if (state.offline) return '離線，正在重試…';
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
                <RouterLink to="/" class="font-bold text-accent font-serif whitespace-nowrap">泛粵大典</RouterLink>
                <span class="font-serif whitespace-nowrap">方言地圖（草稿）</span>
                <span class="text-xs text-gray-500 truncate hidden md:inline">{{ targetText }}</span>
                <span class="flex-1"></span>
                <span class="text-xs whitespace-nowrap hidden sm:inline" :class="state.saveError ? 'text-accent font-bold' : 'text-gray-500'">{{ saveText }}</span>
                <button v-if="state.saveError && state.staleLayer" type="button" class="text-xs px-2 py-0.5 border border-accent text-accent"
                    @click="session.discardLocal(state.staleLayer)">放棄本地修改</button>
                <button type="button" class="text-xs px-2 py-1 border border-gray-400 whitespace-nowrap" :disabled="state.exporting"
                    :title="compositeText" @click="exportNow">
                    {{ exportProgress !== null ? `匯出 ${Math.round(exportProgress * 100)}%` : '更新公開圖' }}
                </button>
                <RouterLink to="/dialect-map" class="text-xs underline whitespace-nowrap hidden sm:inline">公開圖</RouterLink>
                <button type="button" class="text-xs px-2 py-1 border border-gray-400 lg:hidden" @click="panelOpen = !panelOpen">面板</button>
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
                        <select v-model="tool.maskValue" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                            <option value="white">白（顯示）</option>
                            <option value="black">黑（隱藏）</option>
                        </select>
                    </label>
                </template>
                <template v-else-if="['brush', 'bucket', 'gradient'].includes(tool.name)">
                    <label class="flex items-center gap-1">顏色 <input v-model="tool.color" type="color" class="w-8 h-6 p-0 border border-gray-400" @change="pushRecent(tool.color)" /></label>
                    <input v-model="tool.color" class="w-20 px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono" maxlength="7" />
                    <span class="flex gap-0.5">
                        <button v-for="c in recentColors" :key="c" type="button" class="w-4 h-4 border border-gray-400" :style="{ background: c }" :title="c" @click="tool.color = c"></button>
                    </span>
                </template>
                <template v-if="tool.name === 'gradient' && targetPlane === 0">
                    <label class="flex items-center gap-1">漸變到
                        <select v-model="tool.gradientTo" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                            <option value="color">第二色</option>
                            <option value="transparent">透明</option>
                        </select>
                    </label>
                    <input v-if="tool.gradientTo === 'color'" v-model="tool.color2" type="color" class="w-8 h-6 p-0 border border-gray-400" />
                </template>
                <template v-if="['brush', 'eraser', 'smudge', 'blur'].includes(tool.name)">
                    <label class="flex items-center gap-1">大小 <input v-model.number="tool.size" type="range" min="2" max="1200" class="w-28 accent-[#D32913]" /> <span class="w-10">{{ tool.size }}</span></label>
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
                <template v-if="['brush', 'eraser', 'smudge', 'blur'].includes(tool.name)">
                    <label class="flex items-center gap-1"><input v-model="tool.pressureSize" type="checkbox" />壓感→大小</label>
                    <label class="flex items-center gap-1"><input v-model="tool.pressureOpacity" type="checkbox" />壓感→濃度</label>
                </template>
                <template v-if="['lasso', 'wand', 'boundary'].includes(tool.name)">
                    <label class="flex items-center gap-1">方式
                        <select v-model="tool.selMode" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                            <option value="replace">替換</option>
                            <option value="add">加入（Shift）</option>
                            <option value="subtract">減去（Alt）</option>
                            <option value="intersect">交集</option>
                        </select>
                    </label>
                </template>
                <template v-if="['wand', 'bucket'].includes(tool.name)">
                    <label v-if="tool.name === 'bucket'" class="flex items-center gap-1">範圍
                        <select v-model="tool.fillMode" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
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
                    <span class="text-gray-500">點擊空白處新增標籤；點擊標籤編輯；拖動標籤移動。</span>
                </template>
                <template v-if="tool.name === 'comment'">
                    <span class="text-gray-500">點擊地圖新增評論；點擊紅色標記查看。</span>
                </template>
                <span class="flex-1"></span>
                <label class="flex items-center gap-1" title="關閉時，手指拖動用於移動地圖，觸控筆用於繪畫"><input v-model="tool.touchDraws" type="checkbox" />手指繪畫</label>
            </div>

            <div class="flex flex-1 min-h-0 relative">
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
                    <div v-if="labelDialog" class="absolute top-2 right-2 w-72 p-3 space-y-2 text-sm bg-white dark:bg-slate-800 border-l-4 border-accent shadow-[4px_4px_0_rgba(0,0,0,0.15)]"
                        @keydown.esc="labelDialog = null">
                        <div class="font-bold">{{ labelDialog.id ? '標籤' : '新標籤' }}</div>
                        <fieldset :disabled="!labelDialog.editable" class="space-y-2">
                            <textarea v-model="labelDialog.text" rows="2" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 font-serif" placeholder="文字（可換行）"></textarea>
                            <div class="flex gap-2 items-center text-xs flex-wrap">
                                <select v-model="labelDialog.class" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900">
                                    <option v-for="(c, k) in LABEL_CLASSES" :key="k" :value="k">{{ c.name }}</option>
                                </select>
                                <label class="flex items-center gap-1"><input v-model="labelDialog.vertical" type="checkbox" />直排</label>
                                <label class="flex items-center gap-1">顏色 <input v-model="labelDialog.color" type="color" class="w-7 h-5 p-0" /></label>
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

                <!-- Side panel -->
                <aside v-show="panelOpen"
                    class="w-80 max-w-[90vw] flex flex-col min-h-0 border-l border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-900 absolute lg:static right-0 inset-y-0 z-10 shadow-[-4px_0_0_rgba(0,0,0,0.06)] lg:shadow-none">
                    <nav class="flex border-b border-gray-300 dark:border-slate-700 text-sm">
                        <button v-for="[k, v] in [['layers', '圖層'], ['comments', '評論'], ['history', '歷史'], ['view', '顯示']]" :key="k" type="button"
                            class="flex-1 py-2 border-b-2" :class="panel === k ? 'border-accent text-accent' : 'border-transparent'" @click="panel = k">{{ v }}</button>
                    </nav>
                    <div class="flex-1 min-h-0">
                        <LayerPanel v-if="panel === 'layers'" :state="state" :tree="tree" :active-id="activeId" :edit-mask="editMask" :local-hidden="localHidden"
                            @select="activeId = $event" @toggle-local="toggleLocal" @lock="lockLayer($event)" @force="lockLayer($event, true)"
                            @unlock="unlockLayer" @create="createLayer" @update="updateLayer" @move="moveLayer" @delete="deleteLayer"
                            @edit-mask="editMask = $event" @commit="commitMessage" />
                        <CommentPanel v-else-if="panel === 'comments'" :state="state" :open-id="commentOpenId" :draft="commentDraft" :active-layer-id="activeId"
                            @open="commentOpenId = $event" @locate="locateComment" @action="commentAction" @cancel-draft="commentDraft = null" />
                        <HistoryPanel v-else-if="panel === 'history'" :state="state" :active-layer-id="activeId"
                            @locate="locateBBox" @action="historyAction" @error="flash(errMessage($event))" />
                        <div v-else class="p-3 space-y-3 text-sm overflow-y-auto h-full">
                            <div class="space-y-1">
                                <div class="font-bold text-xs text-gray-500">疊加層（僅本機）</div>
                                <label class="flex items-center gap-2"><input v-model="overlays.basemap" type="checkbox" />底圖線條</label>
                                <label class="flex items-center gap-2"><input v-model="overlays.labels" type="checkbox" />標籤</label>
                                <label class="flex items-center gap-2"><input v-model="overlays.comments" type="checkbox" />評論標記</label>
                            </div>
                            <div class="space-y-1">
                                <div class="font-bold text-xs text-gray-500">底圖要素（僅本機）</div>
                                <label v-for="s in BASEMAP_STYLES" :key="s.cls" class="flex items-center gap-2">
                                    <input v-model="basemapOn[s.cls]" type="checkbox" />
                                    <span class="inline-block w-6 h-0.5" :style="{ background: s.color }"></span>{{ s.name }}
                                </label>
                            </div>
                            <p class="text-xs text-gray-500">底圖：© OpenStreetMap contributors (ODbL)；HydroRIVERS。鄉鎮界資料不全。</p>
                        </div>
                    </div>
                </aside>
            </div>
        </template>
    </div>
</template>
