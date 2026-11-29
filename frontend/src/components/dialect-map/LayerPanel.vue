<script setup>
import { computed, ref, watch } from 'vue';
import { BLEND_LABELS, KIND_LABELS, canMergePaintLayers } from '@/dialect-map/constants.js';

const props = defineProps({
    state: { type: Object, required: true },
    tree: { type: Array, required: true },
    activeId: { type: Number, default: null },
    editMask: { type: Boolean, default: false },
    localHidden: { type: Object, required: true },
});
const emit = defineEmits(['select', 'toggle-local', 'lock', 'unlock', 'force', 'create', 'update', 'move', 'delete', 'edit-mask', 'commit',
    'duplicate', 'merge-down', 'close-gaps']);

const collapsed = ref({});

/** Flatten top-first for display. */
const rows = computed(() => {
    const out = [];
    const walk = (nodes, depth) => {
        for (const node of [...nodes].reverse()) {
            out.push({ layer: node.layer, depth, hasChildren: node.children.length > 0 });
            if (node.layer.kind === 'group' && !collapsed.value[node.layer.id]) walk(node.children, depth + 1);
        }
    };
    walk(props.tree, 0);
    return out;
});

const groups = computed(() => Object.values(props.state.layers).filter((l) => l.kind === 'group'));
const active = computed(() => (props.activeId ? props.state.layers[props.activeId] : null));

function lockOf(layer) {
    return props.state.locks.find((l) => l.layer_id === layer.id) || null;
}
function isMine(layer) {
    return props.state.held.includes(layer.id);
}

const form = ref({});
watch(active, (layer) => {
    form.value = layer
        ? {
            name: layer.name,
            opacity: Math.round(layer.opacity * 100),
            blend_mode: layer.blend_mode,
            note: layer.note || '',
            parent_id: layer.parent_id || 0,
            hatch: !!layer.style?.hatch,
            angle: layer.style?.hatch?.angle ?? 45,
            spacing: layer.style?.hatch?.spacing ?? 8,
            width: layer.style?.hatch?.width ?? 2,
        }
        : {};
}, { immediate: true, deep: true });

const blendOptions = computed(() => Object.entries(BLEND_LABELS)
    .filter(([k]) => k !== 'pass-through' || active.value?.kind === 'group'));

const creating = ref(null);
function startCreate(kind) {
    creating.value = { kind, name: '' };
}
function confirmCreate() {
    const c = creating.value;
    if (!c || !c.name.trim()) return;
    let parentId = null;
    let index = null;
    const a = active.value;
    if (a) {
        if (a.kind === 'group' && c.kind !== 'labels') {
            parentId = a.id;
        } else {
            parentId = a.parent_id;
            const siblings = Object.values(props.state.layers)
                .filter((l) => (l.parent_id || null) === (parentId || null))
                .sort((x, y) => x.position - y.position);
            index = siblings.findIndex((l) => l.id === a.id) + 1;
        }
    }
    emit('create', { kind: c.kind, name: c.name.trim(), parent_id: parentId, index });
    creating.value = null;
}

function saveField(field) {
    const a = active.value;
    if (!a) return;
    const f = form.value;
    if (field === 'opacity') emit('update', a, { opacity: Math.max(0, Math.min(100, Number(f.opacity))) / 100 });
    else if (field === 'parent_id') emit('move', a, { parent_id: Number(f.parent_id) || null, index: null });
    else emit('update', a, { [field]: f[field] });
}

function saveHatch() {
    const a = active.value;
    const f = form.value;
    if (!a) return;
    emit('update', a, { style: f.hatch ? { hatch: { angle: Number(f.angle), spacing: Number(f.spacing), width: Number(f.width) } } : null });
}

/** The sibling directly below (merge target). */
const below = computed(() => {
    const a = active.value;
    if (!a || !['paint', 'doubt'].includes(a.kind)) return null;
    const sib = Object.values(props.state.layers)
        .filter((l) => (l.parent_id || null) === (a.parent_id || null))
        .sort((x, y) => x.position - y.position || x.id - y.id);
    const i = sib.findIndex((l) => l.id === a.id);
    const b = i > 0 ? sib[i - 1] : null;
    return b && b.kind === a.kind ? b : null;
});

const gapRadius = ref(6);
const gapGain = ref(3);

const commitMsg = ref('');
function commit(important) {
    if (!active.value || !commitMsg.value.trim()) return;
    emit('commit', active.value, commitMsg.value.trim(), important);
    commitMsg.value = '';
}
</script>

<template>
    <div class="flex flex-col h-full min-h-0">
        <div class="flex flex-wrap gap-1 p-2 border-b border-gray-200 dark:border-slate-700">
            <button v-for="k in ['paint', 'doubt', 'labels', 'group']" :key="k" type="button"
                class="px-2 py-1 text-xs border border-gray-300 dark:border-slate-600 hover:border-accent hover:text-accent"
                @click="startCreate(k)">＋{{ KIND_LABELS[k] }}</button>
        </div>
        <div v-if="creating" class="p-2 border-b border-gray-200 dark:border-slate-700 flex gap-1 items-center">
            <span class="text-xs whitespace-nowrap">{{ KIND_LABELS[creating.kind] }}</span>
            <input v-model="creating.name" class="flex-1 min-w-0 px-2 py-1 text-sm border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800"
                placeholder="名稱" @keydown.enter="confirmCreate" @keydown.esc="creating = null" />
            <button type="button" class="px-2 py-1 text-xs bg-accent text-white" @click="confirmCreate">建立</button>
            <button type="button" class="px-2 py-1 text-xs" @click="creating = null">取消</button>
        </div>

        <ul class="flex-1 min-h-0 overflow-y-auto text-sm" role="listbox" aria-label="圖層">
            <li v-for="row in rows" :key="row.layer.id"
                class="flex items-center gap-1 pr-1 py-1 border-l-4 cursor-pointer select-none"
                :class="[row.layer.id === activeId ? 'border-accent bg-accent/10' : 'border-transparent hover:bg-gray-100 dark:hover:bg-slate-800']"
                :style="{ paddingLeft: `${4 + row.depth * 14}px` }" role="option" :aria-selected="row.layer.id === activeId"
                @click="emit('select', row.layer.id)">
                <button v-if="row.layer.kind === 'group'" type="button" class="w-4 text-xs text-gray-500"
                    :aria-label="collapsed[row.layer.id] ? '展開' : '收起'"
                    @click.stop="collapsed[row.layer.id] = !collapsed[row.layer.id]">{{ collapsed[row.layer.id] ? '▸' : '▾' }}</button>
                <span v-else class="w-4"></span>
                <button type="button" class="w-5 text-center" :title="localHidden[row.layer.id] ? '本機顯示' : '本機隱藏（不影響公開圖）'"
                    :class="localHidden[row.layer.id] ? 'opacity-30' : ''" @click.stop="emit('toggle-local', row.layer.id)">👁</button>
                <span class="flex-1 min-w-0 truncate" :class="{ 'line-through text-gray-400': !row.layer.visible }"
                    :title="row.layer.visible ? '' : '公開圖中隱藏'">
                    {{ row.layer.name }}
                </span>
                <span class="text-[10px] text-gray-500 whitespace-nowrap">{{ KIND_LABELS[row.layer.kind] }}</span>
                <span v-if="row.layer.has_mask" class="text-[10px] px-1 border border-gray-400" title="有蒙版">蒙</span>
                <span v-if="lockOf(row.layer)" class="text-[10px] px-1 whitespace-nowrap"
                    :class="isMine(row.layer) ? 'bg-accent text-white' : 'bg-gray-700 text-white'"
                    :title="`編輯中：${lockOf(row.layer).user_name}`">
                    {{ isMine(row.layer) ? '我' : lockOf(row.layer).user_name }}
                </span>
            </li>
        </ul>

        <div v-if="active" class="border-t border-gray-200 dark:border-slate-700 p-2 space-y-2 text-sm max-h-[55%] overflow-y-auto">
            <div class="flex gap-1 flex-wrap">
                <template v-if="isMine(active)">
                    <button type="button" class="px-2 py-1 text-xs border border-accent text-accent" @click="emit('unlock', active)">結束編輯</button>
                </template>
                <template v-else-if="lockOf(active)">
                    <span class="text-xs py-1">{{ lockOf(active).user_name }} 編輯中</span>
                    <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('force', active)">強制接管</button>
                </template>
                <button v-else type="button" class="px-2 py-1 text-xs bg-accent text-white shadow-[2px_2px_0_rgba(0,0,0,0.2)]" @click="emit('lock', active)">開始編輯</button>
                <template v-if="isMine(active)">
                    <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('move', active, { delta: 1 })" title="上移">↑</button>
                    <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('move', active, { delta: -1 })" title="下移">↓</button>
                    <button type="button" class="px-2 py-1 text-xs border border-gray-400 hover:border-accent hover:text-accent" @click="emit('delete', active)">刪除</button>
                </template>
                <button v-if="active.kind !== 'group'" type="button" class="px-2 py-1 text-xs border border-gray-400" title="在上方建立一份完全相同的圖層" @click="emit('duplicate', active)">複製</button>
                <button v-if="isMine(active) && below" type="button" class="px-2 py-1 text-xs border border-gray-400 disabled:opacity-40"
                    :disabled="!canMergePaintLayers(active, below)"
                    :title="canMergePaintLayers(active, below) ? `把此圖層畫進下方的「${below.name}」，然後刪除此圖層` : '此組圖層的顯示效果無法保留在合併結果中'"
                    @click="emit('merge-down', active, below)">向下合併</button>
            </div>
            <fieldset :disabled="!isMine(active)" class="space-y-2 disabled:opacity-60">
                <label class="block">
                    <span class="text-xs text-gray-500">名稱</span>
                    <input v-model="form.name" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveField('name')" />
                </label>
                <div class="flex gap-2 items-center">
                    <label class="flex items-center gap-1 text-xs">
                        <input type="checkbox" :checked="active.visible" @change="emit('update', active, { visible: $event.target.checked })" />
                        公開圖中顯示
                    </label>
                </div>
                <label class="block">
                    <span class="text-xs text-gray-500">不透明度 {{ form.opacity }}%</span>
                    <input v-model="form.opacity" type="range" min="0" max="100" class="w-full accent-[#D32913]" @change="saveField('opacity')" />
                </label>
                <label class="block">
                    <span class="text-xs text-gray-500">混合模式</span>
                    <select v-model="form.blend_mode" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveField('blend_mode')">
                        <option v-for="[k, v] in blendOptions" :key="k" :value="k">{{ v }}</option>
                    </select>
                </label>
                <label class="block">
                    <span class="text-xs text-gray-500">所屬圖層組</span>
                    <select v-model="form.parent_id" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveField('parent_id')">
                        <option :value="0">（頂層）</option>
                        <option v-for="g in groups" :key="g.id" :value="g.id" :disabled="g.id === active.id">{{ g.name }}</option>
                    </select>
                </label>
                <div v-if="active.kind !== 'labels'" class="flex gap-1 flex-wrap items-center">
                    <template v-if="active.has_mask">
                        <label class="flex items-center gap-1 text-xs">
                            <input type="checkbox" :checked="editMask" @change="emit('edit-mask', $event.target.checked)" />
                            編輯蒙版
                        </label>
                        <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('update', active, { has_mask: false })">刪除蒙版</button>
                    </template>
                    <template v-else>
                        <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('update', active, { has_mask: true, mask_default: 1 })">加白蒙版（全顯示）</button>
                        <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('update', active, { has_mask: true, mask_default: 0 })">加黑蒙版（全隱藏）</button>
                    </template>
                </div>
                <div v-if="['paint', 'doubt'].includes(active.kind)" class="space-y-1 border-l-2 border-gray-200 dark:border-slate-700 pl-2">
                    <label class="flex items-center gap-1 text-xs">
                        <input v-model="form.hatch" type="checkbox" @change="saveHatch" />
                        斜線紋理（只露出斜線部分；間隔按螢幕像素）
                    </label>
                    <div v-if="form.hatch" class="grid grid-cols-3 gap-1 text-xs">
                        <label>角度<input v-model.number="form.angle" type="number" min="0" max="180" step="5" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveHatch" /></label>
                        <label>間隔<input v-model.number="form.spacing" type="number" min="2" max="200" step="1" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveHatch" /></label>
                        <label>線寬<input v-model.number="form.width" type="number" min="0.5" max="100" step="0.5" class="w-full px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveHatch" /></label>
                    </div>
                    <details class="text-xs">
                        <summary class="cursor-pointer text-gray-500">閉合間隙（把已畫成斜線的像素填滿成片）</summary>
                        <div class="flex gap-1 items-center mt-1 flex-wrap">
                            <label>半徑<input v-model.number="gapRadius" type="number" min="1" max="64" class="w-14 px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" /></label>
                            <label>增益<input v-model.number="gapGain" type="number" min="1" max="20" step="0.5" class="w-14 px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" /></label>
                            <button type="button" class="px-2 py-0.5 border border-gray-400" @click="emit('close-gaps', active, gapRadius, gapGain)">執行</button>
                        </div>
                        <p class="text-gray-500 mt-1">半徑約為斜線間空隙的一半（畫布像素）；可用 Ctrl+Z 撤銷。</p>
                    </details>
                </div>
                <label class="block">
                    <span class="text-xs text-gray-500">備註（資料來源、待查事項）</span>
                    <textarea v-model="form.note" rows="2" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" @change="saveField('note')"></textarea>
                </label>
                <div class="flex gap-1">
                    <input v-model="commitMsg" class="flex-1 min-w-0 px-2 py-1 text-xs border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800"
                        placeholder="為目前修改寫說明" @keydown.enter="commit(false)" />
                    <button type="button" class="px-2 py-1 text-xs border border-gray-400" @click="commit(false)">記錄</button>
                    <button type="button" class="px-2 py-1 text-xs border border-accent text-accent" title="記錄並永久保留" @click="commit(true)">★</button>
                </div>
            </fieldset>
        </div>
    </div>
</template>
