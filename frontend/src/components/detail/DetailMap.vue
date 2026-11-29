<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import VectorMapCanvas from '@/components/detail/map/VectorMapCanvas.vue';
import { useIsDark } from '@/composables/useIsDark.js';
import { isValidGeoLocation, projectLonLat } from '@/utils/detailMapProjection.js';
import { formatLocationLabel, normalizeLocationSenses } from '@/utils/mapReadings.js';
import { getAreaPillStyle } from '@/utils/mapSyllableColoring.js';

const props = defineProps({
    locations: {
        type: Array,
        required: true,
    },
    highlightedLocationId: {
        type: [Number, String],
        default: null,
    },
});

const emit = defineEmits(['open-map']);
const { isDark } = useIsDark();
const hostRef = ref(null);
const isInViewport = ref(false);
const selectedId = ref(null);

let io = null;

const previewForceExpandIds = computed(() => {
    const set = new Set();
    if (props.highlightedLocationId !== null && props.highlightedLocationId !== undefined) {
        set.add(props.highlightedLocationId);
    }
    return set;
});

// 預覽地圖保持克制：僅渲染有效座標點，保留背景色與擴展粵拼
const previewItems = computed(() => {
    const geoLocs = (props.locations || []).filter(isValidGeoLocation);
    return geoLocs.map((loc) => {
        const [px, py] = projectLonLat(Number(loc.longitude), Number(loc.latitude));
        const senses = normalizeLocationSenses(loc);
        const fullLines = senses.map((s) => s.prons.map((p) => p.raw).join('·'));
        const displayLines = fullLines.slice(0, 2);
        const extraCount = Math.max(0, fullLines.length - 2);
        const areaStyle = getAreaPillStyle(loc.color, isDark.value);

        return {
            id: loc.id,
            px,
            py,
            locationLabel: formatLocationLabel(loc),
            fullSummary: fullLines.join('\n') || '—',
            displayLines,
            extraCount,
            hasLeftStrip: false,
            dotColors: areaStyle.colors,
            lineItems: displayLines.map((text) => ({ text })),
            pillVisual: {
                bg: areaStyle.bg,
                text: areaStyle.text,
                border: areaStyle.border,
                leftColors: null,
            },
            dimmed: false,
            rawLoc: loc,
        };
    });
});

onMounted(() => {
    const el = hostRef.value;
    if (!el || typeof IntersectionObserver === 'undefined') {
        isInViewport.value = true;
        return;
    }
    io = new IntersectionObserver(
        (entries) => {
            if (entries.some((e) => e.isIntersecting)) {
                isInViewport.value = true;
                io?.disconnect();
                io = null;
            }
        },
        { rootMargin: '220px' }
    );
    io.observe(el);
});

onBeforeUnmount(() => {
    if (io) {
        io.disconnect();
        io = null;
    }
});
</script>

<template>
    <div ref="hostRef">
        <div class="flex items-center justify-between gap-2 mb-3">
            <h3 class="jd-section-title text-lg flex items-center gap-2">
                <span>方音分佈</span>
            </h3>
            <button
                type="button"
                class="jd-btn-ghost px-2.5 py-1 text-xs font-bold flex items-center gap-1"
                aria-haspopup="dialog"
                @click="emit('open-map', $event.currentTarget)"
            >
                <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4" />
                </svg>
                <span>展開大圖</span>
            </button>
        </div>

        <div
            class="w-full h-[290px] sm:h-[360px] xl:h-[390px] border border-slate-200 dark:border-slate-700 bg-[#DFE8EA] dark:bg-slate-900 rounded-none overflow-hidden relative"
        >
            <VectorMapCanvas
                v-if="isInViewport && previewItems.length > 0"
                :items="previewItems"
                view-mode="smart"
                :cooperative-gestures="true"
                :highlighted-id="highlightedLocationId"
                :selected-id="selectedId"
                :force-expand-ids="previewForceExpandIds"
                :smart-threshold-px="36"
                :show-city-names="true"
                :show-hover-tooltip="true"
                :is-dark="isDark"
                @select-location="(n) => (selectedId = selectedId === n.id ? null : n.id)"
            >
                <template #controls="{ zoomIn, zoomOut, resetView }">
                    <div
                        class="absolute top-2.5 left-2.5 z-20 flex flex-col border border-slate-300 dark:border-slate-600 bg-white/95 dark:bg-slate-800/95 shadow-[2px_2px_0_rgba(0,0,0,0.12)]"
                    >
                        <button
                            type="button"
                            class="w-7 h-7 flex items-center justify-center text-sm font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 border-b border-slate-200 dark:border-slate-700"
                            title="放大"
                            @click.stop="zoomIn"
                        >
                            +
                        </button>
                        <button
                            type="button"
                            class="w-7 h-7 flex items-center justify-center text-sm font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 border-b border-slate-200 dark:border-slate-700"
                            title="縮小"
                            @click.stop="zoomOut"
                        >
                            −
                        </button>
                        <button
                            type="button"
                            class="w-7 h-7 flex items-center justify-center text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
                            title="復位全圖"
                            @click.stop="resetView"
                        >
                            全
                        </button>
                    </div>
                </template>
            </VectorMapCanvas>

            <div
                v-else-if="previewItems.length === 0"
                class="w-full h-full flex items-center justify-center text-xs text-slate-400 dark:text-slate-500"
            >
                此字暫無具地理座標的方言點
            </div>

            <div
                v-else
                class="w-full h-full flex items-center justify-center text-xs text-slate-400 dark:text-slate-500"
            >
                捲動至此載入地圖…
            </div>
        </div>

    </div>
</template>
