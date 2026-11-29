<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import articlesApi from '@/api/articles.js';
import AreaColorBadge from '@/components/common/AreaColorBadge.vue';
import LocationArticleModal from '@/components/LocationArticleModal.vue';
import { normalizeLocationSenses, formatLocationLabel } from '@/utils/mapReadings.js';

const props = defineProps({
    location: {
        type: Object,
        default: null,
    },
    crossComparison: {
        type: Object,
        default: null, // 跨字對比時：{ categoryLabel, perChar: [{ chara, summary, senses }] }
    },
    showIPA: {
        type: Boolean,
        default: false,
    },
});

const articleState = reactive({});
const showArticleModal = ref(false);
const modalArticleName = ref('');
const articleDialog = ref(null);
const articleButton = ref(null);

const senses = computed(() => (props.location ? normalizeLocationSenses(props.location) : []));
const articleName = computed(() =>
    props.location ? `${props.location.city || ''}${props.location.district || ''}` : ''
);
const displayTitle = computed(() => {
    if (!props.location) return '';
    return props.location.detailedName || formatLocationLabel(props.location);
});

watch(
    articleName,
    async (name) => {
        if (!name || articleState[name]) return;
        articleState[name] = 'loading';
        try {
            const exists = await articlesApi.checkArticle(name);
            articleState[name] = exists ? 'available' : 'missing';
        } catch {
            articleState[name] = 'missing';
        }
    },
    { immediate: true }
);

const openArticle = async (event) => {
    if (!articleName.value || articleState[articleName.value] !== 'available') return;
    event.currentTarget.focus({ preventScroll: true });
    modalArticleName.value = articleName.value;
    showArticleModal.value = true;
    await nextTick();
    articleDialog.value?.showModal();
};

const closeArticle = () => {
    articleDialog.value?.close();
    showArticleModal.value = false;
    articleButton.value?.focus({ preventScroll: true });
};
</script>

<template>
    <div v-if="location" class="border-t border-slate-200 dark:border-slate-700 pt-3">
        <div class="flex items-start justify-between gap-2 mb-2">
            <div>
                <div class="flex items-center gap-2">
                    <AreaColorBadge :color="location.color" badge-class="w-3.5 h-3.5" />
                    <h4 class="font-heading font-bold text-base text-slate-900 dark:text-slate-100 leading-snug">
                        {{ displayTitle }}
                    </h4>
                </div>
                <div v-if="location.latitude && location.longitude" class="text-[10px] font-mono text-slate-400 dark:text-slate-500 mt-0.5">
                    {{ Number(location.latitude).toFixed(2) }}, {{ Number(location.longitude).toFixed(2) }}
                </div>
            </div>
        </div>

        <!-- 跨字對比模式下的逐字讀音對照 -->
        <div v-if="crossComparison" class="mb-3 space-y-1.5">
            <div class="text-xs font-bold text-slate-700 dark:text-slate-200 border-l-2 border-accent pl-2">
                {{ crossComparison.categoryLabel }}
            </div>
            <div
                v-for="item in crossComparison.perChar"
                :key="item.chara"
                class="bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs"
            >
                <div class="flex items-baseline justify-between gap-2">
                    <span class="font-serif font-bold text-sm text-slate-800 dark:text-slate-100">{{ item.chara }}</span>
                    <span class="font-mono text-slate-700 dark:text-slate-200">{{ item.summary }}</span>
                </div>
                <div
                    v-for="(s, sIdx) in item.senses"
                    :key="sIdx"
                    class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5"
                >
                    <span v-if="s.note" class="font-serif">注：{{ s.note }}</span>
                </div>
            </div>
        </div>

        <!-- 單字模式下完整讀音 + 注釋明細 -->
        <div v-else class="mb-3 space-y-1.5">
            <div
                v-for="(sense, idx) in senses"
                :key="idx"
                class="bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 px-2.5 py-1.5"
            >
                <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <template v-for="(pron, pIdx) in sense.prons" :key="pIdx">
                        <span v-if="pIdx > 0" class="text-slate-300 text-xs">·</span>
                        <span class="font-mono text-sm leading-snug">
                            <span class="text-[#CC2014] dark:text-red-400">{{ pron.ini }}</span><span class="text-emerald-800 dark:text-emerald-400">{{ pron.fin }}</span><span class="text-amber-700 dark:text-amber-500">{{ pron.ton }}</span>
                        </span>
                        <span v-if="showIPA && pron.ipa" class="text-xs text-slate-500 dark:text-slate-400">
                            {{ pron.ipa }}
                        </span>
                    </template>
                </div>
                <div v-if="sense.note" class="mt-1 text-xs font-serif text-slate-600 dark:text-slate-300 leading-snug">
                    {{ sense.note }}
                </div>
            </div>
        </div>

        <!-- 字表元信息 -->
        <div
            v-if="location.sheetInfo"
            class="mb-3 border-l-2 border-slate-300 dark:border-slate-600 pl-2.5 text-[11px] leading-relaxed whitespace-pre-wrap text-slate-500 dark:text-slate-400"
        >
            {{ location.sheetInfo }}
        </div>

        <!-- 站內生態直達入口 -->
        <div class="flex flex-wrap gap-2">
            <button
                ref="articleButton"
                type="button"
                class="px-2.5 py-1 text-xs font-bold border transition-colors"
                :disabled="articleState[articleName] !== 'available'"
                :class="
                    articleState[articleName] === 'available'
                        ? 'border-accent text-accent hover:bg-accent hover:text-white'
                        : 'border-slate-200 dark:border-slate-700 text-slate-400 cursor-not-allowed opacity-70'
                "
                @click="openArticle"
            >
                地點介紹
            </button>
            <RouterLink
                v-if="location.hasPhonology"
                :to="{ name: 'location-phonology', params: { areaId: location.id } }"
                class="px-2.5 py-1 text-xs font-bold border border-accent text-accent hover:bg-accent hover:text-white transition-colors"
            >
                音系
            </RouterLink>
            <button
                v-else
                type="button"
                disabled
                title="此地點尚未生成音系表"
                class="px-2.5 py-1 text-xs font-bold border border-slate-200 dark:border-slate-700 text-slate-400 cursor-not-allowed opacity-70"
            >
                音系
            </button>
        </div>

        <dialog
            v-if="showArticleModal"
            ref="articleDialog"
            :aria-label="displayTitle"
            class="fixed inset-0 m-0 h-full w-full max-h-none max-w-none bg-transparent p-0 text-inherit backdrop:bg-transparent"
            @cancel.prevent="closeArticle"
            @keydown.esc.stop.prevent="!$event.repeat && closeArticle()"
        >
            <LocationArticleModal
                :location-name="modalArticleName"
                :close-on-escape="false"
                @close="closeArticle"
            />
        </dialog>
    </div>

    <div v-else class="border-t border-slate-200 dark:border-slate-700 pt-3 text-xs text-slate-400 dark:text-slate-500">
        點擊地圖任意讀音標籤或圓點，可檢視該地完整注釋、字表資訊及音系入口。
    </div>
</template>
