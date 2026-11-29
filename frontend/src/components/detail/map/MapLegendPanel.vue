<script setup>
defineProps({
    title: {
        type: String,
        required: true,
    },
    items: {
        type: Array,
        required: true,
    },
    activeFilterIds: {
        type: Array,
        default: () => [],
    },
    totalCount: {
        type: Number,
        default: 0,
    },
});

const emit = defineEmits(['hover-item', 'toggle-filter', 'clear-filter']);
</script>

<template>
    <div>
        <div class="flex items-center justify-between gap-2 mb-2">
            <div class="text-xs font-bold text-slate-700 dark:text-slate-200 border-l-4 border-accent pl-2">
                {{ title }}
            </div>
            <button
                v-if="activeFilterIds.length > 0"
                type="button"
                class="text-[11px] text-accent hover:underline"
                @click="emit('clear-filter')"
            >
                清除篩選 ({{ activeFilterIds.length }})
            </button>
        </div>

        <div class="space-y-1 max-h-56 overflow-y-auto pr-1">
            <button
                v-for="item in items"
                :key="item.id"
                type="button"
                :aria-pressed="activeFilterIds.includes(item.id)"
                class="relative w-full text-left px-2 py-1.5 border transition-colors flex items-center gap-2 text-xs overflow-hidden"
                :class="
                    activeFilterIds.includes(item.id)
                        ? 'border-accent bg-accent/10 dark:bg-accent/20 text-slate-900 dark:text-slate-100 font-bold'
                        : 'border-slate-200/80 dark:border-slate-700/80 hover:border-slate-400 dark:hover:border-slate-500 text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800/50'
                "
                @mouseenter="emit('hover-item', item)"
                @mouseleave="emit('hover-item', null)"
                @click="emit('toggle-filter', item.id)"
            >
                <span
                    class="w-3 h-3 shrink-0"
                    :class="item.isSingleton ? 'border border-dashed border-slate-500 dark:border-slate-400' : 'border border-black/15 dark:border-white/20'"
                    :style="{ backgroundColor: item.isSingleton ? 'transparent' : (item.swatch?.dotColor || item.dotColor || '#999999') }"
                ></span>
                <span class="truncate flex-1 font-mono">{{ item.label }}</span>
                <span class="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                    {{ item.count }}地
                </span>

                <!-- 佔比進度底條 -->
                <span
                    class="absolute left-0 bottom-0 h-[2px] opacity-60 pointer-events-none"
                    :style="{
                        width: `${Math.max(3, Math.round((item.ratio || 0) * 100))}%`,
                        backgroundColor: item.swatch?.dotColor || item.dotColor || '#94A3B8',
                    }"
                ></span>
            </button>
        </div>

        <div class="mt-1.5 text-[11px] text-slate-400 dark:text-slate-500">
            懸停可自動展開目標點並預覽分佈，點擊可多選鎖定（共 {{ totalCount }} 地）
        </div>
    </div>
</template>
