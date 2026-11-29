<script setup>
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import VectorMapCanvas from '@/components/detail/map/VectorMapCanvas.vue';
import MapLegendPanel from '@/components/detail/map/MapLegendPanel.vue';
import MapLocationList from '@/components/detail/map/MapLocationList.vue';
import MapLocationDetail from '@/components/detail/map/MapLocationDetail.vue';
import { useIsDark } from '@/composables/useIsDark.js';
import { parseAreaColors } from '@/utils/areaColor.js';
import { isValidGeoLocation, PRESET_REGIONS, projectLonLat } from '@/utils/detailMapProjection.js';
import { formatLocationLabel, normalizeLocationSenses } from '@/utils/mapReadings.js';
import {
    computeCrossCharColoring,
    computeInnerColoring,
    getAreaPillStyle,
} from '@/utils/mapSyllableColoring.js';

const props = defineProps({
    visible: {
        type: Boolean,
        required: true,
    },
    initialChara: {
        type: String,
        default: '',
    },
    locations: {
        type: Array,
        required: true,
    },
    allEntries: {
        type: Array,
        default: () => [],
    },
    showIPA: {
        type: Boolean,
        default: false,
    },
});

const emit = defineEmits(['close']);

const { isDark } = useIsDark();
const canvasCompRef = ref(null);
const dialogRef = ref(null);
const locationDetailRef = ref(null);
let bodyOverflow;
let lastInitialChara = props.initialChara;

const activeChara = ref(props.initialChara);
const compareMode = ref('inner'); // 'inner' | 'cross'
const selectedCrossCharas = ref([]);
const syllableDims = reactive({ ini: false, fin: false, ton: false });
const syllableRenderStyle = ref('soft'); // 'soft' | 'fg'
const viewMode = ref('smart'); // 'smart' | 'labels' | 'dots'
const showCityNames = ref(true);
const activeRegionId = ref('all');

const selectedLocationId = ref(null);
const sidebarHoveredId = ref(null);
const sidebarSelectedId = ref(null);
const hoveredLegendItem = ref(null);
const activeFilterIds = ref([]);
const mobileSidebarOpen = ref(false);

const availableEntries = computed(() => {
    const entries = (props.allEntries || []).filter((e) => e.location && e.location.length > 0);
    if (entries.length > 0) return entries;
    return props.locations.length ? [{ chara: props.initialChara || '字', location: props.locations }] : [];
});

const canCrossCompare = computed(() => availableEntries.value.length >= 2);

const currentEntry = computed(() => {
    return (
        availableEntries.value.find((e) => e.chara === activeChara.value) ||
        availableEntries.value[0] || { chara: props.initialChara, location: props.locations }
    );
});

const currentGeoLocations = computed(() => {
    return (currentEntry.value.location || []).filter(isValidGeoLocation);
});

const isSyllableColoringActive = computed(
    () => syllableDims.ini || syllableDims.fin || syllableDims.ton
);

const innerColoringResult = computed(() => {
    return computeInnerColoring(currentGeoLocations.value, syllableDims, isDark.value);
});

const crossColoringResult = computed(() => {
    if (compareMode.value !== 'cross' || selectedCrossCharas.value.length < 2) return null;
    return computeCrossCharColoring(
        availableEntries.value,
        selectedCrossCharas.value,
        syllableDims,
        isDark.value
    );
});

const showLegendMode = computed(
    () => (compareMode.value === 'cross' && crossColoringResult.value?.active) || innerColoringResult.value.active
);

const legendTitle = computed(() => {
    if (compareMode.value === 'cross' && crossColoringResult.value?.active) {
        const dimNames = [];
        if (syllableDims.ini) dimNames.push('聲母');
        if (syllableDims.fin) dimNames.push('韻母');
        if (syllableDims.ton) dimNames.push('聲調');
        return `跨字分混（${dimNames.length ? dimNames.join('+') : '全音節'}）`;
    }
    if (innerColoringResult.value.active) {
        const dimNames = [];
        if (syllableDims.ini) dimNames.push('聲母');
        if (syllableDims.fin) dimNames.push('韻母');
        if (syllableDims.ton) dimNames.push('聲調');
        return `同音分組（${dimNames.join(' + ')}）`;
    }
    return '';
});

const activeLegendItems = computed(() => {
    if (compareMode.value === 'cross' && crossColoringResult.value?.active) {
        return crossColoringResult.value.legendItems;
    }
    return innerColoringResult.value.legendItems || [];
});

// 篩選集合（圖例懸停預覽 或 圖例點擊鎖定）
const filterMatchLocIds = computed(() => {
    const hoverItem = hoveredLegendItem.value;
    if (hoverItem && hoverItem.locationIds) {
        return hoverItem.locationIds;
    }
    if (activeFilterIds.value.length === 0) return null;
    const union = new Set();
    for (const item of activeLegendItems.value) {
        if (activeFilterIds.value.includes(item.id) && item.locationIds) {
            item.locationIds.forEach((id) => union.add(id));
        }
    }
    return union;
});

// 強制展開集合：僅來自外部圖例懸停（含「孤音」）/鎖定篩選 或 右側地點速查懸停，畫布內懸停絕不改動此集合
const forceExpandIds = computed(() => {
    const set = new Set();
    if (sidebarHoveredId.value !== null) set.add(sidebarHoveredId.value);
    if (sidebarSelectedId.value !== null) set.add(sidebarSelectedId.value);
    if (filterMatchLocIds.value) {
        filterMatchLocIds.value.forEach((id) => set.add(id));
    }
    return set;
});

const mapItems = computed(() => {
    const filterSet = filterMatchLocIds.value;

    if (compareMode.value === 'cross' && crossColoringResult.value?.active) {
        const cross = crossColoringResult.value;
        return cross.locations.map((loc) => {
            const [px, py] = projectLonLat(Number(loc.longitude), Number(loc.latitude));
            const info = cross.byLocationId.get(loc.id);
            const leftColors = parseAreaColors(loc.color);
            const fullSummary = info.perChar.map((p) => `${p.chara}：${p.summary}`).join('\n');
            const displayLines = info.lines.slice(0, 3);
            const extraCount = Math.max(0, info.lines.length - 3);

            return {
                id: loc.id,
                px,
                py,
                locationLabel: formatLocationLabel(loc),
                fullSummary,
                displayLines,
                extraCount,
                hasLeftStrip: true,
                dotColors: info.dotColors,
                lineItems: displayLines.map((text) => ({ text })),
                pillVisual: {
                    bg: info.swatch.softBg,
                    text: info.swatch.softText,
                    border: info.swatch.softBorder,
                    leftColors,
                },
                dimmed: filterSet ? !filterSet.has(loc.id) : false,
                rawLoc: loc,
                crossInfo: info,
            };
        });
    }

    const inner = innerColoringResult.value;
    return currentGeoLocations.value.map((loc) => {
        const [px, py] = projectLonLat(Number(loc.longitude), Number(loc.latitude));
        const locColorInfo = inner.byLocationId.get(loc.id);
        const senses = locColorInfo?.senses ?? normalizeLocationSenses(loc);
        const fullLines = senses.map((s) => s.prons.map((p) => p.raw).join('·'));
        const displayLines = fullLines.slice(0, 3);
        const extraCount = Math.max(0, fullLines.length - 3);
        const fullSummary = fullLines.join('\n') || '—';

        if (!inner.active) {
            const areaStyle = getAreaPillStyle(loc.color, isDark.value);
            return {
                id: loc.id,
                px,
                py,
                locationLabel: formatLocationLabel(loc),
                fullSummary,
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
                dimmed: filterSet ? !filterSet.has(loc.id) : false,
                rawLoc: loc,
                crossInfo: null,
            };
        }

        const leftColors = parseAreaColors(loc.color);
        const isFgOnly = syllableRenderStyle.value === 'fg';
        const lineItems = displayLines.map((text, idx) => {
            const prons = senses[idx].prons;
            const first = prons[0];
            if (prons.every((pron) => pron.colorId === first.colorId)) {
                return {
                    text,
                    rowBg: isFgOnly ? undefined : first.swatch.softBg,
                    color: isFgOnly ? first.swatch.fgText : first.swatch.softText,
                };
            }
            return {
                segments: prons.map(({ raw, swatch }) => ({
                    text: raw,
                    bg: isFgOnly ? undefined : swatch.softBg,
                    color: isFgOnly ? swatch.fgText : swatch.softText,
                })),
            };
        });

        const neutralBg = isDark.value ? '#1E293B' : '#FCFBF7';
        const neutralText = isDark.value ? '#E2E8F0' : '#1E293B';
        const neutralBorder = isFgOnly
            ? (isDark.value ? '#475569' : '#CBD5E1')
            : (isDark.value ? '#475569' : '#B8B3A6');

        return {
            id: loc.id,
            px,
            py,
            locationLabel: formatLocationLabel(loc),
            fullSummary,
            displayLines,
            extraCount,
            hasLeftStrip: true,
            dotColors: locColorInfo?.dotColors || ['#999999'],
            lineItems,
            pillVisual: {
                bg: neutralBg,
                text: neutralText,
                border: neutralBorder,
                leftColors,
            },
            dimmed: filterSet ? !filterSet.has(loc.id) : false,
            rawLoc: loc,
            crossInfo: null,
        };
    });
});

const selectedLocation = computed(() => {
    if (selectedLocationId.value === null) return null;
    const item = mapItems.value.find((i) => i.id === selectedLocationId.value);
    return item?.rawLoc || null;
});

const selectedCrossComparison = computed(() => {
    if (selectedLocationId.value === null) return null;
    const item = mapItems.value.find((i) => i.id === selectedLocationId.value);
    return item?.crossInfo || null;
});

const switchChara = (ch) => {
    activeChara.value = ch;
    activeFilterIds.value = [];
    hoveredLegendItem.value = null;
    if (selectedLocationId.value !== null) {
        const entry = availableEntries.value.find((e) => e.chara === ch);
        const stillExists = entry?.location?.some((l) => l.id === selectedLocationId.value);
        if (!stillExists) selectedLocationId.value = null;
    }
};

const switchCompareMode = (mode) => {
    compareMode.value = mode;
    activeFilterIds.value = [];
    hoveredLegendItem.value = null;
    sidebarHoveredId.value = null;
};

const toggleCrossChara = (ch) => {
    const idx = selectedCrossCharas.value.indexOf(ch);
    if (idx >= 0) {
        if (selectedCrossCharas.value.length <= 2) return;
        selectedCrossCharas.value = selectedCrossCharas.value.filter((c) => c !== ch);
    } else {
        selectedCrossCharas.value = [...selectedCrossCharas.value, ch];
    }
    activeFilterIds.value = [];
};

const toggleDim = (dim) => {
    syllableDims[dim] = !syllableDims[dim];
    activeFilterIds.value = [];
    hoveredLegendItem.value = null;
};

const clearSyllableDims = () => {
    syllableDims.ini = false;
    syllableDims.fin = false;
    syllableDims.ton = false;
    activeFilterIds.value = [];
    hoveredLegendItem.value = null;
};

const toggleFilter = (id) => {
    const idx = activeFilterIds.value.indexOf(id);
    if (idx >= 0) {
        activeFilterIds.value = activeFilterIds.value.filter((x) => x !== id);
    } else {
        activeFilterIds.value = [...activeFilterIds.value, id];
    }
};

const handleRegionSelect = (region) => {
    activeRegionId.value = region.id;
    canvasCompRef.value?.flyToRegion(region.bounds);
};

const revealMobileDetail = async () => {
    if (window.innerWidth >= 1024) return;
    mobileSidebarOpen.value = true;
    await nextTick();
    locationDetailRef.value?.focus();
};

const handleSelectLocation = (node) => {
    selectedLocationId.value = node.id;
    sidebarSelectedId.value = null;
    revealMobileDetail();
};

const handleListSelect = (item) => {
    selectedLocationId.value = item.id;
    sidebarSelectedId.value = item.id;
    canvasCompRef.value?.focusLocation(item.px, item.py);
    revealMobileDetail();
};

const restoreBodyOverflow = () => {
    if (bodyOverflow !== undefined) {
        document.body.style.overflow = bodyOverflow;
        bodyOverflow = undefined;
    }
};

const onDialogKeydown = (event) => {
    if (event.key === 'Escape') {
        event.preventDefault();
        if (!event.repeat) emit('close');
        return;
    }
    if (event.key !== 'Tab' || event.defaultPrevented) return;
    const dialog = event.target.closest('dialog');
    const tabbable = [...dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')]
        .filter((element) => element.closest('dialog') === dialog && element.tabIndex >= 0 &&
            !element.matches(':disabled') && element.getClientRects().length > 0);
    const first = tabbable[0];
    const last = tabbable.at(-1);
    const target = event.shiftKey && event.target === first ? last
        : !event.shiftKey && event.target === last ? first : null;
    if (target) {
        event.preventDefault();
        target.focus();
    }
};

watch(
    () => props.visible,
    async (visible) => {
        if (!visible) {
            restoreBodyOverflow();
            dialogRef.value?.close();
            return;
        }
        if (props.initialChara !== lastInitialChara) {
            switchCompareMode('inner');
            lastInitialChara = props.initialChara;
        }
        activeChara.value = props.initialChara || availableEntries.value[0]?.chara || '';
        selectedCrossCharas.value = availableEntries.value.map((entry) => entry.chara)
            .sort((a, b) => Number(b === activeChara.value) - Number(a === activeChara.value))
            .slice(0, 3);
        activeRegionId.value = 'all';
        selectedLocationId.value = null;
        sidebarSelectedId.value = null;
        sidebarHoveredId.value = null;
        hoveredLegendItem.value = null;
        activeFilterIds.value = [];
        mobileSidebarOpen.value = false;

        await nextTick();
        if (!props.visible || !dialogRef.value || dialogRef.value.open) return;
        bodyOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        dialogRef.value.showModal();
    },
    { immediate: true }
);

onBeforeUnmount(() => {
    restoreBodyOverflow();
    dialogRef.value?.close();
});
</script>

<template>
    <Teleport to="body">
        <dialog
            ref="dialogRef"
            aria-labelledby="detail-map-title"
            class="fixed inset-0 m-0 h-full w-full max-h-none max-w-none bg-transparent p-0 text-inherit backdrop:bg-transparent"
            @cancel.prevent="emit('close')"
            @keydown="onDialogKeydown"
        >
        <Transition name="jd-fade">
            <div
                v-if="visible"
                class="fixed inset-0 z-[1000] bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-0 md:p-4 min-[1600px]:px-[4vw]"
                @click.self="emit('close')"
            >
                <div
                    class="w-full h-full md:w-[94vw] md:h-[90vh] max-w-[1440px] min-[1600px]:w-full min-[1600px]:max-w-[1760px] bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 shadow-[8px_8px_0_rgba(0,0,0,0.22)] flex flex-col overflow-hidden"
                >
                    <!-- 頂部標題欄 -->
                    <header
                        class="flex flex-wrap items-center justify-between gap-2 px-3 md:px-4 py-2.5 border-b border-slate-200 dark:border-slate-700 bg-[#F9F8F4] dark:bg-slate-900 shrink-0"
                    >
                        <div class="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                            <h3 id="detail-map-title" class="jd-section-title text-base md:text-lg flex flex-wrap items-center gap-2">
                                <span class="font-serif text-xl">{{
                                    compareMode === 'cross' && canCrossCompare
                                        ? selectedCrossCharas.join(' · ')
                                        : currentEntry.chara
                                }}</span>
                                <span class="text-sm font-normal text-slate-500 dark:text-slate-400">
                                    方音輿圖（{{ mapItems.length }} 地）
                                </span>
                            </h3>

                            <!-- 多字頭切換（單字模式） -->
                            <div
                                v-if="compareMode === 'inner' && availableEntries.length > 1"
                                class="flex min-w-0 max-w-full items-center gap-1 overflow-x-auto border-l border-slate-200 dark:border-slate-700 pl-3 py-0.5"
                            >
                                <button
                                    v-for="ent in availableEntries"
                                    :key="ent.chara"
                                    type="button"
                                    class="shrink-0 px-2 py-0.5 text-xs border transition-colors font-serif whitespace-nowrap"
                                    :class="
                                        currentEntry.chara === ent.chara
                                            ? 'border-accent bg-accent text-white font-bold'
                                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:border-accent'
                                    "
                                    @click="switchChara(ent.chara)"
                                >
                                    {{ ent.chara }}
                                    <span class="font-sans text-[10px] opacity-80">({{ ent.location.filter(isValidGeoLocation).length }})</span>
                                </button>
                            </div>
                        </div>

                        <div class="flex items-center gap-2">
                            <button
                                type="button"
                                autofocus
                                class="px-2.5 py-1 text-xs font-bold border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-accent hover:text-accent transition-colors"
                                @click="emit('close')"
                            >
                                ✕ 關閉
                            </button>
                        </div>
                    </header>

                    <!-- 次工具欄：音節著色 / 跨字對比 / 視圖密度 -->
                    <div
                        class="flex flex-wrap items-center justify-between gap-2 px-3 md:px-4 py-2 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/95 text-xs shrink-0"
                    >
                        <div class="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                            <div v-if="canCrossCompare" class="inline-flex border border-slate-300 dark:border-slate-600">
                                <button
                                    type="button"
                                    class="px-2.5 py-1 transition-colors"
                                    :class="
                                        compareMode === 'inner'
                                            ? 'bg-slate-800 dark:bg-slate-200 text-white dark:text-slate-900 font-bold'
                                            : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                                    "
                                    @click="switchCompareMode('inner')"
                                >
                                    單字同音
                                </button>
                                <button
                                    type="button"
                                    class="px-2.5 py-1 border-l border-slate-300 dark:border-slate-600 transition-colors"
                                    :class="
                                        compareMode === 'cross'
                                            ? 'bg-slate-800 dark:bg-slate-200 text-white dark:text-slate-900 font-bold'
                                            : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                                    "
                                    @click="switchCompareMode('cross')"
                                >
                                    跨字對比
                                </button>
                            </div>

                            <div
                                v-if="compareMode === 'cross' && canCrossCompare"
                                class="flex min-w-0 max-w-full items-center gap-1 overflow-x-auto border-l border-slate-200 dark:border-slate-700 pl-2 py-0.5"
                            >
                                <span class="shrink-0 text-slate-400">對比字：</span>
                                <button
                                    v-for="ent in availableEntries"
                                    :key="ent.chara"
                                    type="button"
                                    class="shrink-0 px-2 py-0.5 border font-serif transition-colors"
                                    :class="
                                        selectedCrossCharas.includes(ent.chara)
                                            ? 'border-accent bg-accent/10 text-accent font-bold'
                                            : 'border-slate-200 dark:border-slate-700 text-slate-500'
                                    "
                                    @click="toggleCrossChara(ent.chara)"
                                >
                                    {{ ent.chara }}
                                </button>
                            </div>

                            <!-- 音節著色自由多選開關（聲母 / 韻母 / 聲調） -->
                            <div class="flex flex-wrap items-center gap-1 border-l border-slate-200 dark:border-slate-700 pl-2">
                                <span class="text-slate-500 dark:text-slate-400 mr-0.5">
                                    {{ compareMode === 'cross' ? '比對維度：' : '音節著色：' }}
                                </span>
                                <button
                                    v-for="d in [
                                        { key: 'ini', label: '聲母' },
                                        { key: 'fin', label: '韻母' },
                                        { key: 'ton', label: '聲調' },
                                    ]"
                                    :key="d.key"
                                    type="button"
                                    class="px-2 py-0.5 border transition-colors"
                                    :class="
                                        syllableDims[d.key]
                                            ? 'border-accent bg-accent text-white font-bold'
                                            : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-accent'
                                    "
                                    @click="toggleDim(d.key)"
                                >
                                    {{ d.label }}
                                </button>

                                <button
                                    v-if="compareMode === 'inner' && isSyllableColoringActive"
                                    type="button"
                                    class="ml-1 px-2 py-0.5 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-accent"
                                    title="切換「柔底」或「Android 風格前景著色」"
                                    @click="syllableRenderStyle = syllableRenderStyle === 'soft' ? 'fg' : 'soft'"
                                >
                                    {{ syllableRenderStyle === 'soft' ? '樣式：柔底' : '樣式：前景' }}
                                </button>

                                <button
                                    v-if="compareMode === 'inner' && isSyllableColoringActive"
                                    type="button"
                                    class="px-2 py-0.5 text-slate-500 hover:text-accent"
                                    @click="clearSyllableDims"
                                >
                                    清除著色
                                </button>
                                <span
                                    v-else-if="compareMode === 'cross' && !isSyllableColoringActive"
                                    class="text-[11px] text-slate-400 ml-1"
                                >
                                    （默認比對完整音節）
                                </span>
                            </div>
                        </div>

                        <div class="flex flex-wrap items-center gap-2">
                            <div class="inline-flex border border-slate-300 dark:border-slate-600">
                                <button
                                    v-for="vm in [
                                        { id: 'smart', label: '智能點字' },
                                        { id: 'labels', label: '全標註' },
                                        { id: 'dots', label: '符號點' },
                                    ]"
                                    :key="vm.id"
                                    type="button"
                                    class="px-2 py-0.5 transition-colors border-l first:border-l-0 border-slate-300 dark:border-slate-600"
                                    :class="
                                        viewMode === vm.id
                                            ? 'bg-slate-800 dark:bg-slate-200 text-white dark:text-slate-900 font-bold'
                                            : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                                    "
                                    @click="viewMode = vm.id"
                                >
                                    {{ vm.label }}
                                </button>
                            </div>

                            <button
                                type="button"
                                class="px-2 py-0.5 border transition-colors"
                                :class="
                                    showCityNames
                                        ? 'border-slate-400 dark:border-slate-500 text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800'
                                        : 'border-slate-200 dark:border-slate-700 text-slate-400'
                                "
                                @click="showCityNames = !showCityNames"
                            >
                                參考地名
                            </button>

                            <button
                                type="button"
                                class="lg:hidden px-2 py-0.5 border border-accent text-accent font-bold"
                                @click="mobileSidebarOpen = !mobileSidebarOpen"
                            >
                                {{ mobileSidebarOpen ? '隱藏面板' : (showLegendMode ? '圖例與詳情' : '地點與詳情') }}
                            </button>
                        </div>
                    </div>

                    <!-- 主體：畫布 + 側邊欄 -->
                    <div class="flex-1 min-h-0 flex flex-col lg:flex-row relative">
                        <div class="flex-1 min-h-0 relative">
                            <VectorMapCanvas
                                ref="canvasCompRef"
                                :items="mapItems"
                                :view-mode="viewMode"
                                :cooperative-gestures="false"
                                :highlighted-id="sidebarHoveredId"
                                :selected-id="selectedLocationId"
                                :force-expand-ids="forceExpandIds"
                                :smart-threshold-px="20"
                                :show-city-names="showCityNames"
                                :show-hover-tooltip="true"
                                :is-dark="isDark"
                                @select-location="handleSelectLocation"
                            >
                                <template #controls="{ zoomIn, zoomOut, resetView }">
                                    <!-- 純地理方位區域快捷飛躍條 -->
                                    <div
                                        class="absolute bottom-2.5 left-2.5 z-30 flex flex-wrap gap-1 bg-white/90 dark:bg-slate-900/90 border border-slate-300 dark:border-slate-700 p-1 shadow-[3px_3px_0_rgba(0,0,0,0.12)]"
                                    >
                                        <button
                                            v-for="reg in PRESET_REGIONS"
                                            :key="reg.id"
                                            type="button"
                                            class="px-2 py-0.5 text-[11px] transition-colors"
                                            :class="
                                                activeRegionId === reg.id
                                                    ? 'bg-accent text-white font-bold'
                                                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                                            "
                                            @click.stop="handleRegionSelect(reg)"
                                        >
                                            {{ reg.label }}
                                        </button>
                                    </div>

                                    <!-- 硬邊縮放與復位控件 -->
                                    <div
                                        class="absolute bottom-7 right-2.5 z-30 flex flex-col border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 shadow-[3px_3px_0_rgba(0,0,0,0.14)]"
                                    >
                                        <button
                                            type="button"
                                            class="w-8 h-8 flex items-center justify-center text-base font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 border-b border-slate-200 dark:border-slate-700"
                                            title="放大"
                                            @click.stop="zoomIn"
                                        >
                                            +
                                        </button>
                                        <button
                                            type="button"
                                            class="w-8 h-8 flex items-center justify-center text-base font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 border-b border-slate-200 dark:border-slate-700"
                                            title="縮小"
                                            @click.stop="zoomOut"
                                        >
                                            −
                                        </button>
                                        <button
                                            type="button"
                                            class="w-8 h-8 flex items-center justify-center text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
                                            title="重設全圖視野"
                                            @click.stop="
                                                activeRegionId = 'all';
                                                resetView();
                                            "
                                        >
                                            全
                                        </button>
                                    </div>
                                </template>
                            </VectorMapCanvas>
                        </div>

                        <!-- 右側互動側欄（著色/對比模式顯示圖例，原色模式顯示地點速查清單） -->
                        <aside
                            class="w-full lg:w-80 shrink-0 border-t lg:border-t-0 lg:border-l border-slate-200 dark:border-slate-700 bg-[#FAF9F5] dark:bg-slate-900 p-3.5 overflow-y-auto space-y-4"
                            :class="mobileSidebarOpen ? 'max-h-[48vh] lg:max-h-none block' : 'hidden lg:block'"
                        >
                            <MapLegendPanel
                                v-if="showLegendMode"
                                :title="legendTitle"
                                :items="activeLegendItems"
                                :active-filter-ids="activeFilterIds"
                                :total-count="mapItems.length"
                                @hover-item="(item) => (hoveredLegendItem = item)"
                                @toggle-filter="toggleFilter"
                                @clear-filter="activeFilterIds = []"
                            />
                            <MapLocationList
                                :items="mapItems"
                                :selected-id="selectedLocationId"
                                @hover-location="(item) => (sidebarHoveredId = item ? item.id : null)"
                                @select-location="handleListSelect"
                            />

                            <div ref="locationDetailRef" tabindex="-1">
                                <MapLocationDetail
                                    :location="selectedLocation"
                                    :cross-comparison="selectedCrossComparison"
                                    :show-i-p-a="showIPA"
                                />
                            </div>
                        </aside>
                    </div>
                </div>
            </div>
        </Transition>
        </dialog>
    </Teleport>
</template>
