<script setup>
import { computed, ref } from 'vue';
import { stylePx } from '@/dialect-map/labels.js';

const props = defineProps({
    state: { type: Object, required: true },
    styles: { type: Object, required: true }, // class id -> style (editable local copy)
    stylesDirty: { type: Boolean, default: false },
    zoom: { type: Number, default: 0.05 },
    selection: { type: Object, default: null }, // { layerId, ids: [] }
});
const emit = defineEmits(['locate', 'select', 'batch-class', 'batch-delete', 'styles-change', 'styles-save', 'styles-revert']);

const tab = ref('list');
const q = ref('');
const layerFilter = ref(0);
const classFilter = ref('');

const labelLayers = computed(() => Object.values(props.state.layers).filter((l) => l.kind === 'labels'));

const rows = computed(() => {
    const s = q.value.trim();
    const out = [];
    for (const layer of labelLayers.value) {
        if (layerFilter.value && layer.id !== layerFilter.value) continue;
        for (const label of layer.content || []) {
            if (classFilter.value && label.class !== classFilter.value) continue;
            if (s && !label.text.includes(s)) continue;
            out.push({ layer, label });
        }
    }
    return out;
});
const shown = computed(() => rows.value.slice(0, 400));

const selIds = computed(() => new Set(props.selection?.ids || []));
const selLayer = computed(() => (props.selection ? props.state.layers[props.selection.layerId] : null));
const selEditable = computed(() => !!selLayer.value && props.state.held.includes(selLayer.value.id));

function toggle(row, e) {
    const sel = props.selection;
    if (sel && sel.layerId === row.layer.id && (e.shiftKey || e.target.type === 'checkbox')) {
        const ids = new Set(sel.ids);
        if (ids.has(row.label.id)) ids.delete(row.label.id);
        else ids.add(row.label.id);
        emit('select', row.layer.id, [...ids]);
    } else {
        emit('select', row.layer.id, [row.label.id]);
        if (e.target.type !== 'checkbox') emit('locate', row.layer, row.label);
    }
}

const batchClass = ref('');

// ---- styles -------------------------------------------------------------------

const openClass = ref(null);
const zoomLevel = computed(() => Math.log2(props.zoom));

function update(id, patch) {
    emit('styles-change', { ...props.styles, [id]: { ...props.styles[id], ...patch } });
}
function setHalo(id, on) {
    update(id, { halo: on ? { color: '#ffffff', width: 2 } : null });
}
function addClass() {
    const id = `c${Date.now().toString(36)}`;
    emit('styles-change', {
        ...props.styles,
        [id]: { name: '新分類', size: 60, weight: 700, minPx: 3, maxPx: 30, center: -1.9, width: 1.3, spread: false, halo: null, minZoom: -9, maxZoom: 9, priority: 20 },
    });
    openClass.value = id;
}
const usage = computed(() => {
    const m = {};
    for (const layer of labelLayers.value) for (const l of layer.content || []) m[l.class] = (m[l.class] || 0) + 1;
    return m;
});
function removeClass(id) {
    const next = { ...props.styles };
    delete next[id];
    emit('styles-change', next);
}

/** Curve preview: font px over zoom 1/48 .. 4 (log2 -5.6 .. 2). */
function curve(style) {
    const pts = [];
    for (let i = 0; i <= 40; i++) {
        const s = -5.6 + (7.6 * i) / 40;
        const px = stylePx(style, 2 ** s);
        pts.push(`${(i / 40) * 200},${60 - Math.min(60, (px / Math.max(20, style.maxPx)) * 56)}`);
    }
    return pts.join(' ');
}
const markerX = computed(() => Math.max(0, Math.min(200, ((zoomLevel.value + 5.6) / 7.6) * 200)));
</script>

<template>
    <div class="flex flex-col h-full min-h-0 text-sm">
        <nav class="flex border-b border-gray-200 dark:border-slate-700 text-xs">
            <button type="button" class="flex-1 py-1.5 border-b-2" :class="tab === 'list' ? 'border-accent text-accent' : 'border-transparent'" @click="tab = 'list'">標籤清單</button>
            <button type="button" class="flex-1 py-1.5 border-b-2" :class="tab === 'styles' ? 'border-accent text-accent' : 'border-transparent'" @click="tab = 'styles'">
                分類樣式{{ stylesDirty ? '＊' : '' }}
            </button>
        </nav>

        <template v-if="tab === 'list'">
            <div class="p-2 space-y-1 border-b border-gray-200 dark:border-slate-700">
                <input v-model="q" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="搜尋標籤文字" />
                <div class="flex gap-1 text-xs">
                    <select v-model="layerFilter" class="flex-1 min-w-0 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                        <option :value="0">全部標籤層</option>
                        <option v-for="l in labelLayers" :key="l.id" :value="l.id">{{ l.name }}</option>
                    </select>
                    <select v-model="classFilter" class="flex-1 min-w-0 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                        <option value="">全部分類</option>
                        <option v-for="(c, k) in styles" :key="k" :value="k">{{ c.name }}</option>
                    </select>
                </div>
                <div v-if="selection && selection.ids.length" class="flex gap-1 items-center text-xs flex-wrap">
                    <span>已選 {{ selection.ids.length }}</span>
                    <template v-if="selEditable">
                        <select v-model="batchClass" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                            <option value="">改分類為…</option>
                            <option v-for="(c, k) in styles" :key="k" :value="k">{{ c.name }}</option>
                        </select>
                        <button type="button" class="px-2 py-0.5 border border-gray-400 disabled:opacity-40" :disabled="!batchClass"
                            @click="emit('batch-class', selection.layerId, selection.ids, batchClass); batchClass = ''">套用</button>
                        <button type="button" class="px-2 py-0.5 border border-gray-400 hover:border-accent hover:text-accent" @click="emit('batch-delete', selection.layerId, selection.ids)">刪除</button>
                    </template>
                    <span v-else class="text-gray-500">鎖定「{{ selLayer?.name }}」後可批量修改</span>
                    <button type="button" class="underline" @click="emit('select', null, [])">取消選擇</button>
                </div>
                <p class="text-[11px] text-gray-500">Shift+點擊可多選（同一標籤層內）；多選後在地圖上拖動任一個即整批移動。</p>
            </div>
            <ul class="flex-1 min-h-0 overflow-y-auto">
                <li v-for="row in shown" :key="`${row.layer.id}:${row.label.id}`"
                    class="flex items-center gap-1.5 px-2 py-1 border-b border-gray-100 dark:border-slate-800 cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-800"
                    :class="selection && selection.layerId === row.layer.id && selIds.has(row.label.id) ? 'bg-accent/10' : ''"
                    @click="toggle(row, $event)">
                    <input type="checkbox" :checked="!!selection && selection.layerId === row.layer.id && selIds.has(row.label.id)" @click.stop="toggle(row, $event)" />
                    <span class="flex-1 min-w-0 truncate font-serif" :style="{ color: row.label.color || undefined }">{{ row.label.text.replace(/\n/g, ' ') }}</span>
                    <span class="text-[10px] text-gray-500 whitespace-nowrap">{{ styles[row.label.class]?.name || row.label.class }}</span>
                    <span class="text-[10px] text-gray-400 whitespace-nowrap max-w-[5rem] truncate">{{ row.layer.name }}</span>
                </li>
                <li v-if="rows.length > shown.length" class="p-2 text-xs text-gray-500">只顯示前 {{ shown.length }} 條（共 {{ rows.length }}），請縮小篩選。</li>
                <li v-if="!rows.length" class="p-3 text-xs text-gray-500">沒有標籤。</li>
            </ul>
        </template>

        <template v-else>
            <div class="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
                <p class="text-[11px] text-gray-500">
                    字號隨縮放等級按 tanh 曲線變化：縮小時接近「最小」，放大時接近「最大」，「中點」是變化最快的縮放等級（log₂ 縮放比，目前 {{ zoomLevel.toFixed(2) }}），「過渡」越大變化越緩。
                    「字距隨畫布」讓字距跟畫布等比縮放（片區名撒開覆蓋區域）。修改即時預覽，按「保存」後全隊生效。
                </p>
                <div v-for="(c, id) in styles" :key="id" class="border border-gray-200 dark:border-slate-700">
                    <button type="button" class="w-full flex items-center gap-2 px-2 py-1 text-left hover:bg-gray-50 dark:hover:bg-slate-800" @click="openClass = openClass === id ? null : id">
                        <span class="flex-1 font-bold">{{ c.name }}</span>
                        <span class="text-[10px] text-gray-500">{{ usage[id] || 0 }} 個 · {{ Math.round(stylePx(c, zoom)) }}px</span>
                        <span>{{ openClass === id ? '▾' : '▸' }}</span>
                    </button>
                    <div v-if="openClass === id" class="p-2 space-y-1.5 text-xs border-t border-gray-200 dark:border-slate-700">
                        <svg viewBox="0 0 200 60" class="w-full h-14 bg-gray-50 dark:bg-slate-800">
                            <polyline :points="curve(c)" fill="none" stroke="#D32913" stroke-width="1.5" />
                            <line :x1="markerX" :x2="markerX" y1="0" y2="60" stroke="#64748b" stroke-dasharray="2 2" />
                        </svg>
                        <div class="grid grid-cols-2 gap-1">
                            <label>名稱<input :value="c.name" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="update(id, { name: $event.target.value })" /></label>
                            <label>字重
                                <select :value="c.weight" class="w-full border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="update(id, { weight: Number($event.target.value) })">
                                    <option v-for="w in [300, 400, 500, 700, 900]" :key="w" :value="w">{{ w }}</option>
                                </select>
                            </label>
                            <label>最小字號 px<input :value="c.minPx" type="number" min="0" max="400" step="1" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { minPx: Number($event.target.value) })" /></label>
                            <label>最大字號 px<input :value="c.maxPx" type="number" min="0" max="600" step="1" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { maxPx: Number($event.target.value) })" /></label>
                            <label>中點（log₂）<input :value="c.center" type="number" min="-8" max="4" step="0.1" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { center: Number($event.target.value) })" /></label>
                            <label>過渡<input :value="c.width" type="number" min="0.1" max="10" step="0.1" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { width: Number($event.target.value) })" /></label>
                            <label>顯示自（log₂）<input :value="c.minZoom" type="number" min="-9" max="9" step="0.5" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { minZoom: Number($event.target.value) })" /></label>
                            <label>顯示至（log₂）<input :value="c.maxZoom" type="number" min="-9" max="9" step="0.5" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { maxZoom: Number($event.target.value) })" /></label>
                            <label>避讓優先級<input :value="c.priority" type="number" min="0" max="100" step="5" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { priority: Number($event.target.value) })" /></label>
                            <label>名義大小（畫布 px）<input :value="c.size" type="number" min="4" max="4000" step="10" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { size: Number($event.target.value) })" /></label>
                        </div>
                        <label class="flex items-center gap-1"><input type="checkbox" :checked="c.spread" @change="update(id, { spread: $event.target.checked })" />字距隨畫布（按名義大小）</label>
                        <div class="flex items-center gap-2">
                            <label class="flex items-center gap-1"><input type="checkbox" :checked="!!c.halo" @change="setHalo(id, $event.target.checked)" />光暈</label>
                            <template v-if="c.halo">
                                <input :value="c.halo.color" type="color" class="w-7 h-5 p-0" @input="update(id, { halo: { ...c.halo, color: $event.target.value } })" />
                                <label>寬<input :value="c.halo.width" type="number" min="0.5" max="20" step="0.5" class="w-12 px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @input="update(id, { halo: { ...c.halo, width: Number($event.target.value) } })" /></label>
                            </template>
                        </div>
                        <button v-if="!usage[id] && Object.keys(styles).length > 1" type="button" class="underline text-gray-500" @click="removeClass(id)">刪除此分類</button>
                    </div>
                </div>
                <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="addClass">＋分類</button>
            </div>
            <div class="flex gap-1 p-2 border-t border-gray-200 dark:border-slate-700">
                <button type="button" class="px-3 py-1 text-xs bg-accent text-white disabled:opacity-40" :disabled="!stylesDirty" @click="emit('styles-save')">保存（全隊生效）</button>
                <button type="button" class="px-3 py-1 text-xs border border-gray-400 disabled:opacity-40" :disabled="!stylesDirty" @click="emit('styles-revert')">放棄修改</button>
            </div>
        </template>
    </div>
</template>
