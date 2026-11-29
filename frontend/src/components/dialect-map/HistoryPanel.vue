<script setup>
import { computed, ref, watch } from 'vue';
import api, { tileUrl } from '@/api/dialectMap.js';
import { BLEND_LABELS } from '@/dialect-map/constants.js';

const props = defineProps({
    state: { type: Object, required: true },
    activeLayerId: { type: Number, default: null },
});
const emit = defineEmits(['locate', 'action', 'error']);

const KIND = { paint: '繪製', meta: '屬性', labels: '標籤', create: '新建', delete: '刪除', revert: '撤銷', restore: '恢復', import: '匯入', undelete: '恢復圖層', 'mask-clear': '刪除蒙版' };
const scope = ref('layer');
const onlyImportant = ref(false);
const revisions = ref([]);
const loading = ref(false);
const more = ref(true);
const detail = ref(null);

const layerId = computed(() => (scope.value === 'layer' ? props.activeLayerId : null));

async function load(reset = true) {
    if (loading.value) return;
    loading.value = true;
    try {
        const params = { limit: 50 };
        if (layerId.value) params.layer_id = layerId.value;
        if (onlyImportant.value) params.important = 1;
        if (!reset && revisions.value.length) params.before_id = revisions.value[revisions.value.length - 1].id;
        const data = await api.history(params);
        revisions.value = reset ? data.revisions : [...revisions.value, ...data.revisions];
        more.value = data.revisions.length === 50;
    } catch (err) {
        emit('error', err);
    } finally {
        loading.value = false;
    }
}

watch([layerId, onlyImportant], () => load(true), { immediate: true });
// Refresh the newest page when content changes.
watch(() => props.state.contentSeq, () => {
    if (!detail.value) load(true);
});

async function openRevision(r) {
    try {
        detail.value = await api.revision(r.id);
    } catch (err) {
        emit('error', err);
    }
}

const metaDiff = computed(() => {
    const d = detail.value;
    if (!d || !d.meta_before || !d.meta_after || d.revision.kind === 'labels') return [];
    const before = d.meta_before.props ?? d.meta_before;
    const after = d.meta_after.props ?? d.meta_after;
    const names = { name: '名稱', visible: '公開顯示', opacity: '不透明度', blend_mode: '混合模式', has_mask: '蒙版', mask_default: '蒙版預設', note: '備註', parent_id: '所屬組', position: '位置' };
    const fmt = (k, v) => {
        if (k === 'opacity') return `${Math.round(v / 10)}%`;
        if (k === 'blend_mode') return BLEND_LABELS[v] || v;
        if (k === 'parent_id') return v ? props.state.layers[v]?.name || `#${v}` : '頂層';
        if (k === 'visible' || k === 'has_mask') return v ? '是' : '否';
        return v ?? '';
    };
    return Object.keys(names)
        .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
        .map((k) => ({ name: names[k], before: fmt(k, before[k]), after: fmt(k, after[k]) }));
});

const labelDiff = computed(() => {
    const d = detail.value;
    if (!d) return null;
    const oldLabels = d.revision.kind === 'labels' ? d.meta_before : d.meta_before?.labels;
    const newLabels = d.revision.kind === 'labels' ? d.meta_after : d.meta_after?.labels;
    if (!oldLabels && !newLabels) return null;
    const before = new Map((oldLabels || []).map((l) => [l.id, l]));
    const after = new Map((newLabels || []).map((l) => [l.id, l]));
    const added = [...after.values()].filter((l) => !before.has(l.id));
    const removed = [...before.values()].filter((l) => !after.has(l.id));
    const changed = [...after.values()].filter((l) => before.has(l.id) && JSON.stringify(before.get(l.id)) !== JSON.stringify(l));
    return { added, removed, changed, before };
});

function locate(r) {
    if (r.bbox) emit('locate', r.bbox);
}

function act(payload) {
    emit('action', payload, () => {
        detail.value = null;
        load(true);
    });
}
</script>

<template>
    <div class="flex flex-col h-full min-h-0 text-sm">
        <template v-if="detail">
            <div class="p-2 border-b border-gray-200 dark:border-slate-700 flex items-center gap-2">
                <button type="button" class="text-xs" @click="detail = null">← 返回列表</button>
                <span class="flex-1"></span>
                <button v-if="detail.revision.bbox" type="button" class="text-xs underline" @click="locate(detail.revision)">定位</button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
                <div>
                    <div class="font-bold">{{ detail.revision.message || KIND[detail.revision.kind] || detail.revision.kind }}</div>
                    <div class="text-xs text-gray-500">
                        {{ detail.revision.layer_name }} · {{ detail.revision.user_name }} · {{ detail.revision.created_at }}
                        <span v-if="detail.revision.updated_at !== detail.revision.created_at">～{{ detail.revision.updated_at.slice(11) }}</span>
                    </div>
                </div>
                <table v-if="metaDiff.length" class="w-full text-xs">
                    <tr v-for="m in metaDiff" :key="m.name" class="border-b border-gray-100 dark:border-slate-800">
                        <td class="py-1 pr-2 text-gray-500 whitespace-nowrap">{{ m.name }}</td>
                        <td class="py-1 line-through text-gray-400 break-all">{{ m.before }}</td>
                        <td class="py-1 px-1">→</td>
                        <td class="py-1 break-all">{{ m.after }}</td>
                    </tr>
                </table>
                <div v-if="labelDiff" class="text-xs space-y-1">
                    <div v-for="l in labelDiff.added" :key="`a${l.id}`" class="text-green-700">＋ {{ l.text }}</div>
                    <div v-for="l in labelDiff.removed" :key="`r${l.id}`" class="text-red-700">－ {{ l.text }}</div>
                    <div v-for="l in labelDiff.changed" :key="`c${l.id}`">
                        ✎ {{ labelDiff.before.get(l.id).text }}<template v-if="labelDiff.before.get(l.id).text !== l.text"> → {{ l.text }}</template>
                    </div>
                </div>
                <div v-if="detail.tiles.length" class="space-y-1">
                    <div class="text-xs text-gray-500">{{ detail.tiles.length }} 個圖塊有變化（前 12 個：左為修改前，右為修改後）</div>
                    <div v-for="t in detail.tiles.slice(0, 12)" :key="`${t[0]}-${t[1]}-${t[2]}`" class="flex gap-1 items-center">
                        <span class="text-[10px] w-12 text-gray-500">{{ t[0] ? '蒙版' : '' }} {{ t[1] }},{{ t[2] }}</span>
                        <div class="w-24 h-24 border border-gray-300 dm-checker">
                            <img v-if="t[3]" :src="tileUrl(t[3])" class="w-full h-full" alt="修改前" loading="lazy" />
                        </div>
                        <div class="w-24 h-24 border border-gray-300 dm-checker">
                            <img v-if="t[4]" :src="tileUrl(t[4])" class="w-full h-full" alt="修改後" loading="lazy" />
                        </div>
                    </div>
                </div>
                <div class="flex flex-wrap gap-1 pt-2">
                    <button type="button" class="px-2 py-1 text-xs border border-gray-400"
                        @click="act({ action: 'important', revision_id: detail.revision.id, important: !detail.revision.important })">
                        {{ detail.revision.important ? '取消永久保留' : '★ 永久保留' }}
                    </button>
                    <template v-if="!detail.revision.layer_deleted">
                        <button type="button" class="px-2 py-1 text-xs border border-gray-400" title="只撤銷這一次修改，保留之後的修改"
                            @click="act({ action: 'revert', revision_id: detail.revision.id, layer_id: detail.revision.layer_id })">撤銷此次修改</button>
                        <button v-if="detail.revision.kind !== 'delete'" type="button" class="px-2 py-1 text-xs border border-accent text-accent" title="把圖層恢復到這次修改之後的樣子"
                            @click="act({ action: 'restore_to', revision_id: detail.revision.id, layer_id: detail.revision.layer_id })">恢復到此版本</button>
                    </template>
                    <button v-else-if="detail.revision.kind === 'delete'" type="button" class="px-2 py-1 text-xs border border-accent text-accent"
                        @click="act({ action: 'undelete', revision_id: detail.revision.id })">恢復此圖層</button>
                </div>
                <div v-if="!detail.revision.layer_deleted" class="text-[10px] text-gray-500">撤銷與恢復需要先鎖定該圖層。</div>
            </div>
        </template>
        <template v-else>
            <div class="p-2 border-b border-gray-200 dark:border-slate-700 flex gap-1 text-xs items-center flex-wrap">
                <button v-for="[k, v] in [['layer', '目前圖層'], ['all', '全部']]" :key="k" type="button" class="px-2 py-1 border"
                    :class="scope === k ? 'border-accent text-accent' : 'border-gray-300 dark:border-slate-600'" @click="scope = k">{{ v }}</button>
                <label class="flex items-center gap-1 ml-1"><input v-model="onlyImportant" type="checkbox" />只看永久保留</label>
            </div>
            <div v-if="scope === 'layer' && !activeLayerId" class="p-4 text-center text-xs text-gray-400">請先在圖層面板選取圖層</div>
            <ul v-else class="flex-1 min-h-0 overflow-y-auto">
                <li v-for="r in revisions" :key="r.id" class="px-2 py-2 border-l-4 cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-800"
                    :class="r.important ? 'border-accent' : 'border-transparent'" @click="openRevision(r)">
                    <div class="flex gap-2 items-baseline">
                        <span class="text-[10px] px-1 border border-gray-400 whitespace-nowrap">{{ KIND[r.kind] || r.kind }}</span>
                        <span class="flex-1 min-w-0 truncate">{{ r.message || (r.tile_count ? `${r.tile_count} 個圖塊` : '') }}</span>
                        <span v-if="r.open" class="text-[10px] text-accent whitespace-nowrap">進行中</span>
                    </div>
                    <div class="text-xs text-gray-500 truncate">
                        <template v-if="scope === 'all'">{{ r.layer_name }} · </template>{{ r.user_name }} · {{ r.updated_at.slice(0, 16) }}
                    </div>
                </li>
                <li v-if="more" class="p-2 text-center">
                    <button type="button" class="text-xs underline" :disabled="loading" @click="load(false)">{{ loading ? '載入中…' : '載入更多' }}</button>
                </li>
            </ul>
        </template>
    </div>
</template>

<style scoped>
.dm-checker {
    background-color: #fff;
    background-image: linear-gradient(45deg, #ddd 25%, transparent 25%), linear-gradient(-45deg, #ddd 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #ddd 75%), linear-gradient(-45deg, transparent 75%, #ddd 75%);
    background-size: 12px 12px;
    background-position: 0 0, 0 6px, 6px -6px, -6px 0;
}
</style>
