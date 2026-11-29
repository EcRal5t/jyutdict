<script setup>
import { computed, ref } from 'vue';

const props = defineProps({
    places: { type: Array, required: true }, // [{id, name, first, second, third, detailed_name, colors, x, y, has_phonology, check?}]
    checking: { type: Boolean, default: false },
    threshold: { type: Number, required: true },
    canLabel: { type: Boolean, default: false },
    labelled: { type: Object, required: true }, // area_id -> true
});
const emit = defineEmits(['locate', 'check', 'update:threshold', 'make-label', 'sync-labels']);

const q = ref('');
const group = ref('');
const sort = ref('group');
const onlyFlagged = ref(false);

const groups = computed(() => [...new Set(props.places.map((p) => p.first))]);
const checked = computed(() => props.places.some((p) => p.check));
const flaggedCount = computed(() => props.places.filter((p) => p.flag).length);

const list = computed(() => {
    const s = q.value.trim();
    let out = props.places
        .filter((p) => !group.value || p.first === group.value)
        .filter((p) => !s || [p.first, p.second, p.third, p.detailed_name].some((v) => v && v.includes(s)))
        .filter((p) => !onlyFlagged.value || p.flag);
    if (sort.value === 'diff' && checked.value) {
        out = out.slice().sort((a, b) => (b.check?.score ?? -1) - (a.check?.score ?? -1));
    }
    return out;
});

function articleUrl(p) {
    return `/location-article/${encodeURIComponent(`${p.second || ''}${p.third || ''}`)}`;
}
</script>

<template>
    <div class="flex flex-col h-full min-h-0 text-sm">
        <div class="p-2 space-y-1 border-b border-gray-200 dark:border-slate-700">
            <div class="flex gap-1">
                <input v-model="q" class="flex-1 min-w-0 px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="搜尋地點" />
                <select v-model="group" class="w-24 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-xs">
                    <option value="">全部片區</option>
                    <option v-for="g in groups" :key="g" :value="g">{{ g }}</option>
                </select>
            </div>
            <div class="flex gap-2 items-center text-xs flex-wrap">
                <button type="button" class="px-2 py-0.5 border border-gray-400 disabled:opacity-50" :disabled="checking" @click="emit('check')">
                    {{ checking ? '對照中…' : '顏色對照' }}
                </button>
                <label class="flex items-center gap-1" title="代表色與畫布顏色的色差（CIE76）超過此值即標記">
                    閾值 <input :value="threshold" type="number" min="5" max="100" step="5" class="w-12 px-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800"
                        @change="emit('update:threshold', Number($event.target.value))" />
                </label>
                <template v-if="checked">
                    <label class="flex items-center gap-1"><input v-model="onlyFlagged" type="checkbox" />只看標記（{{ flaggedCount }}）</label>
                    <select v-model="sort" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                        <option value="group">按片區</option>
                        <option value="diff">按差異</option>
                    </select>
                </template>
            </div>
            <div v-if="canLabel" class="text-xs">
                <button type="button" class="underline" title="按地點清單更新已綁定標籤的文字和位置" @click="emit('sync-labels')">同步已綁定的標籤</button>
            </div>
        </div>
        <ul class="flex-1 min-h-0 overflow-y-auto">
            <li v-for="p in list" :key="p.id" class="px-2 py-1 border-b border-gray-100 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800 border-l-4"
                :class="p.flag ? 'border-l-accent' : 'border-l-transparent'">
                <div class="flex items-center gap-1.5 cursor-pointer" @click="emit('locate', p)">
                    <span class="flex shrink-0 border border-gray-400">
                        <span v-for="c in p.colors" :key="c" class="w-3 h-4" :style="{ background: c }" :title="c"></span>
                    </span>
                    <span class="flex-1 min-w-0 truncate">
                        <span class="text-gray-500 text-xs">{{ p.first }}</span>
                        {{ p.second }}{{ p.third ? `·${p.third}` : '' }}
                    </span>
                    <template v-if="p.check">
                        <span class="w-4 h-4 border border-gray-400 shrink-0" :style="{ background: p.check.alpha ? p.check.color : 'transparent' }"
                            :title="p.check.alpha ? `畫布：${p.check.color}` : '畫布此處未塗色'"></span>
                        <span class="text-[10px] w-10 text-right" :class="p.flag ? 'text-accent font-bold' : 'text-gray-500'">
                            {{ p.check.alpha ? `Δ${Math.round(p.check.score)}` : '未塗' }}
                        </span>
                    </template>
                </div>
                <div class="flex gap-2 text-[11px] text-gray-500 pl-1">
                    <span v-if="p.detailed_name" class="truncate">{{ p.detailed_name }}</span>
                    <span class="flex-1"></span>
                    <a :href="articleUrl(p)" target="_blank" rel="noopener" class="underline">地點介紹</a>
                    <a v-if="p.has_phonology" :href="`/location-phonology/${p.id}`" target="_blank" rel="noopener" class="underline">音系</a>
                    <button v-if="canLabel && !labelled[p.id]" type="button" class="underline" @click="emit('make-label', p)">建立標籤</button>
                    <span v-else-if="labelled[p.id]" title="已有綁定此地點的標籤">已標</span>
                </div>
            </li>
            <li v-if="!list.length" class="p-3 text-xs text-gray-500">沒有符合的地點。</li>
        </ul>
        <p class="p-2 text-[11px] text-gray-500 border-t border-gray-200 dark:border-slate-700">只列出有座標的公開地點。「顯示」中可開關地圖上的地點圓點。</p>
    </div>
</template>
