<script setup>
import { computed, ref } from 'vue';

const props = defineProps({
    state: { type: Object, required: true },
    openId: { type: Number, default: null },
    draft: { type: Object, default: null }, // { x, y } for a new thread
    activeLayerId: { type: Number, default: null },
});
const emit = defineEmits(['open', 'locate', 'action', 'cancel-draft']);

const filter = ref('open');
const text = ref('');
const reply = ref('');
const radius = ref(0);
const attach = ref(false);
const editing = ref(null);
const editText = ref('');
const submitting = ref(false);
let editBase = '';

const all = computed(() => Object.values(props.state.comments));
const threads = computed(() => all.value
    .filter((c) => !c.parent_id && !c.deleted)
    .filter((c) => filter.value === 'all' || (filter.value === 'open' ? !c.resolved_at : !!c.resolved_at))
    .sort((a, b) => (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at)));
const open = computed(() => (props.openId ? props.state.comments[props.openId] : null));
const replies = computed(() => (open.value
    ? all.value.filter((c) => c.parent_id === open.value.id).sort((a, b) => a.id - b.id)
    : []));

function layerName(id) {
    return id ? props.state.layers[id]?.name || `#${id}` : '';
}
function replyCount(id) {
    return all.value.filter((c) => c.parent_id === id && !c.deleted).length;
}
function mine(c) {
    return c.user_id === props.state.me?.user_id;
}

function submit(payload, onSaved) {
    if (submitting.value) return;
    submitting.value = true;
    emit('action', payload, (saved) => {
        submitting.value = false;
        if (saved) onSaved();
    });
}

function createThread() {
    if (!text.value.trim() || !props.draft) return;
    submit({
        action: 'create', x: props.draft.x, y: props.draft.y, body: text.value.trim(),
        radius: Number(radius.value) || null, layer_id: attach.value ? props.activeLayerId : null,
    }, () => {
        text.value = '';
        radius.value = 0;
    });
}
function sendReply() {
    if (!reply.value.trim() || !open.value) return;
    submit({ action: 'reply', parent_id: open.value.id, body: reply.value.trim() }, () => { reply.value = ''; });
}
function startEdit(c) {
    editing.value = c.id;
    editText.value = c.body;
    editBase = c.body;
}
function saveEdit(c) {
    if (editText.value.trim()) submit({ action: 'edit', id: c.id, body: editText.value.trim(), base_body: editBase },
        () => { if (editing.value === c.id) editing.value = null; });
}
</script>

<template>
    <div class="flex flex-col h-full min-h-0 text-sm">
        <div v-if="draft" class="p-2 border-b border-gray-200 dark:border-slate-700 space-y-2 bg-accent/5">
            <div class="text-xs text-gray-500">新評論（地圖上已標記位置）</div>
            <textarea v-model="text" :disabled="submitting" rows="3" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800"
                placeholder="說明此處的問題、資料來源或待查事項"></textarea>
            <div class="flex items-center gap-2 text-xs flex-wrap">
                <label class="flex items-center gap-1">範圍半徑
                    <input v-model="radius" type="number" min="0" step="100" class="w-20 px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" />
                </label>
                <label v-if="activeLayerId" class="flex items-center gap-1">
                    <input v-model="attach" type="checkbox" />關聯「{{ layerName(activeLayerId) }}」
                </label>
            </div>
            <div class="flex gap-1">
                <button type="button" class="px-3 py-1 text-xs bg-accent text-white disabled:opacity-40" :disabled="submitting" @click="createThread">發佈</button>
                <button type="button" class="px-3 py-1 text-xs" @click="emit('cancel-draft')">取消</button>
            </div>
        </div>

        <template v-if="open">
            <div class="p-2 border-b border-gray-200 dark:border-slate-700 flex items-center gap-2">
                <button type="button" class="text-xs" @click="emit('open', null)">← 返回列表</button>
                <span class="flex-1"></span>
                <button type="button" class="text-xs underline" @click="emit('locate', open)">定位</button>
                <button type="button" class="text-xs px-2 py-0.5 border border-gray-400"
                    @click="emit('action', { action: 'resolve', id: open.id, resolved: !open.resolved_at })">
                    {{ open.resolved_at ? '重新打開' : '標為已解決' }}
                </button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
                <div v-for="c in [open, ...replies]" :key="c.id" class="border-l-4 pl-2 py-1"
                    :class="c.id === open.id ? 'border-accent' : 'border-gray-300 dark:border-slate-600'">
                    <div class="text-xs text-gray-500 flex gap-2">
                        <span class="font-bold text-slate-700 dark:text-slate-200">{{ c.user_name }}</span>
                        <span>{{ c.created_at }}</span>
                        <span v-if="c.id === open.id && c.layer_id">· {{ layerName(c.layer_id) }}</span>
                    </div>
                    <div v-if="c.deleted" class="italic text-gray-400">（已刪除）</div>
                    <template v-else-if="editing === c.id">
                        <textarea v-model="editText" :disabled="submitting" rows="3" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800"></textarea>
                        <button type="button" class="text-xs underline mr-2" :disabled="submitting" @click="saveEdit(c)">保存</button>
                        <button type="button" class="text-xs" @click="editing = null">取消</button>
                    </template>
                    <div v-else class="whitespace-pre-wrap break-words">{{ c.body }}</div>
                    <div v-if="!c.deleted && editing !== c.id" class="flex gap-2 text-xs text-gray-500">
                        <button v-if="mine(c)" type="button" class="underline" @click="startEdit(c)">編輯</button>
                        <button v-if="mine(c)" type="button" class="underline" @click="emit('action', { action: 'delete', id: c.id })">刪除</button>
                    </div>
                </div>
                <div v-if="open.resolved_at" class="text-xs text-gray-500">已由 {{ open.resolved_by_name }} 於 {{ open.resolved_at }} 標為已解決</div>
            </div>
            <div class="p-2 border-t border-gray-200 dark:border-slate-700 flex gap-1">
                <textarea v-model="reply" :disabled="submitting" rows="2" class="flex-1 min-w-0 px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="回覆"
                    @keydown.ctrl.enter="sendReply" @keydown.meta.enter="sendReply"></textarea>
                <button type="button" class="px-3 text-xs bg-accent text-white disabled:opacity-40" :disabled="submitting" @click="sendReply">回覆</button>
            </div>
        </template>

        <template v-else>
            <div class="p-2 border-b border-gray-200 dark:border-slate-700 flex gap-1 text-xs">
                <button v-for="[k, v] in [['open', '未解決'], ['resolved', '已解決'], ['all', '全部']]" :key="k" type="button"
                    class="px-2 py-1 border" :class="filter === k ? 'border-accent text-accent' : 'border-gray-300 dark:border-slate-600'"
                    @click="filter = k">{{ v }}</button>
            </div>
            <div class="px-2 py-1 text-xs text-gray-500">用「評論」工具點擊地圖即可新增。</div>
            <ul class="flex-1 min-h-0 overflow-y-auto">
                <li v-for="c in threads" :key="c.id" class="px-2 py-2 border-l-4 border-transparent hover:border-accent hover:bg-gray-50 dark:hover:bg-slate-800 cursor-pointer"
                    @click="emit('open', c.id); emit('locate', c)">
                    <div class="text-xs text-gray-500 flex gap-2">
                        <span class="font-bold text-slate-700 dark:text-slate-200">{{ c.user_name }}</span>
                        <span>{{ (c.updated_at || c.created_at).slice(0, 16) }}</span>
                        <span v-if="replyCount(c.id)">· {{ replyCount(c.id) }} 回覆</span>
                        <span v-if="c.resolved_at" class="text-green-700">· 已解決</span>
                    </div>
                    <div class="line-clamp-2 break-words">{{ c.body }}</div>
                </li>
                <li v-if="!threads.length" class="p-4 text-center text-xs text-gray-400">沒有評論</li>
            </ul>
        </template>
    </div>
</template>
