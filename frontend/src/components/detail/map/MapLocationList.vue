<script setup>
import { computed, ref } from 'vue';
import AreaColorBadge from '@/components/common/AreaColorBadge.vue';

const props = defineProps({
    items: {
        type: Array,
        required: true,
    },
    selectedId: {
        type: [Number, String],
        default: null,
    },
});

const emit = defineEmits(['hover-location', 'select-location']);

const query = ref('');

const filteredItems = computed(() => {
    const q = query.value.trim().toLowerCase();
    if (!q) return props.items;
    return props.items.filter(
        (item) =>
            item.locationLabel.toLowerCase().includes(q) ||
            item.fullSummary.toLowerCase().includes(q)
    );
});
</script>

<template>
    <div>
        <div class="flex items-center justify-between gap-2 mb-2">
            <div class="text-xs font-bold text-slate-700 dark:text-slate-200 border-l-4 border-accent pl-2">
                地點速查（{{ items.length }} 地）
            </div>
        </div>

        <input
            v-model="query"
            type="text"
            aria-label="篩選地名或粵拼"
            placeholder="篩選地名或粵拼…"
            class="jd-input w-full px-2 py-1 text-xs mb-2"
        />

        <div class="space-y-1 max-h-56 overflow-y-auto pr-1">
            <button
                v-for="item in filteredItems"
                :key="item.id"
                type="button"
                :aria-pressed="selectedId === item.id"
                class="w-full text-left px-2 py-1 border transition-colors flex items-center gap-2 text-xs"
                :class="
                    selectedId === item.id
                        ? 'border-accent bg-accent/10 dark:bg-accent/20 text-slate-900 dark:text-slate-100 font-bold'
                        : 'border-slate-200/80 dark:border-slate-700/80 hover:border-accent/60 text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800/50'
                "
                @mouseenter="emit('hover-location', item)"
                @mouseleave="emit('hover-location', null)"
                @click="emit('select-location', item)"
            >
                <AreaColorBadge :color="item.rawLoc?.color" badge-class="w-3 h-3" />
                <span class="truncate shrink-0 max-w-[115px] font-sans">{{ item.locationLabel }}</span>
                <span class="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate flex-1 text-right">
                    {{ item.displayLines.join(' · ') }}
                </span>
            </button>
            <div v-if="filteredItems.length === 0" class="text-center py-3 text-xs text-slate-400">
                無符合「{{ query }}」的地點
            </div>
        </div>

        <div class="mt-1.5 text-[11px] text-slate-400 dark:text-slate-500">
            懸停可展開地圖讀音，點擊可居中定位並檢視注釋
        </div>
    </div>
</template>
