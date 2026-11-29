<script setup>
import { defineAsyncComponent, ref, onMounted, onBeforeUnmount, reactive, watch } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import SheetApi from '@/api/sheet.js';
import commentsApi from '@/api/comments.js';
import articlesApi from '@/api/articles.js';
import ResultCard from '@/components/ResultCard.vue';
import { sheetEntryMeta } from '@/utils/sheetEntry.js';
import { updateCurrentSeo } from '@/utils/seo.js';
import seoCatalog from 'virtual:jyutdict-seo';
import LoadingBlocks from '@/components/common/LoadingBlocks.vue';

const CommentSidebar = defineAsyncComponent(() => import('@/components/CommentSidebar.vue'));

// 評論側邊欄
const commentSidebarVisible = ref(false);
const commentTarget = ref('');

const openSheetComments = (sheetKey) => {
    if (!sheetKey) {
        alert('此條目暫無評論標識（鍵）');
        return;
    }
    commentTarget.value = sheetKey;
    commentSidebarVisible.value = true;
};

// 評論數量
const commentCounts = ref({});

const loadCommentCounts = async () => {
    const currentResults = results.value;
    const keys = currentResults.map(r => r['鍵']).filter(Boolean);
    if (keys.length === 0) return;

    try {
        const res = await commentsApi.getCounts('sheet', keys);
        if (currentResults === results.value) commentCounts.value = res.data.counts || {};
    } catch (e) {
        console.error('Failed to load comment counts', e);
    }
};

const getCommentCount = (key) => {
    return commentCounts.value[key] || 0;
};

const router = useRouter();
const route = useRoute();

const query = ref('');
const defaultColumn = '檢';
const location = ref(defaultColumn);
const isFuzzy = ref(true);
const isTrim = ref(true);
const isRegex = ref(false);
const isDef = ref(false);
const isDefClean = ref(true);

const results = ref([]);
const resultsVersion = ref(0);
const headerInfo = reactive({ cities: [], foreign: [], all: [] });
const isLoading = ref(false);
const error = ref(null);

const locations = ref([]);
let headersRequest;
let resultRequest = 0;
let resultController;

const startResultRequest = () => {
    resultController?.abort();
    resultController = new AbortController();
    return ++resultRequest;
};

// Initialize state from URL
const initFromUrl = () => {
    const q = route.query;
    if (q.q !== undefined) query.value = q.q;
    if (q.col !== undefined) location.value = q.col;
    if (q.fuzzy !== undefined) isFuzzy.value = q.fuzzy === '1';
    if (q.trim !== undefined) isTrim.value = q.trim === '1';
    if (q.regex !== undefined) isRegex.value = q.regex === '1';
    if (q.def !== undefined) isDef.value = q.def === '1';
    if (q.clean !== undefined) isDefClean.value = q.clean !== '0';
};

// Sync state to URL
const syncToUrl = () => {
    return router.replace({
        path: '/sheet',
        query: {
            q: query.value,
            col: location.value || undefined,
            fuzzy: isFuzzy.value ? '1' : undefined,
            trim: isTrim.value ? '1' : undefined,
            regex: isRegex.value ? '1' : undefined,
            def: isDef.value ? '1' : undefined,
            clean: (isDef.value && !isDefClean.value) ? '0' : undefined
        }
    });
};

const loadHeaders = async () => {
    try {
        const res = await SheetApi.getMeta();
        const data = res.data;
        if (data && data.columns) {
            const columns = data.columns;
            headerInfo.all = columns;
            headerInfo.cities = columns.filter(h => h.kind === 1);
            headerInfo.foreign = columns.filter(h => h.kind === 2);

            locations.value = headerInfo.cities.map(h => ({
                value: h.col,
                label: h.fullname + (h.sub || '')
            }));

            // Default select to '檢' if not set
            if (!location.value) {
                location.value = defaultColumn;
            }
        }
    } catch (e) {
        console.error('Failed to load headers', e);
    }
};

const performSearch = async () => {
    if (route.name === 'sheet-entry') return syncToUrl();
    const request = startResultRequest();
    const signal = resultController.signal;
    isLoading.value = true;
    error.value = null;
    try {
        const q = query.value.trim();

        // 更新 URL
        syncToUrl();

        let data;
        if (!q) {
            // 空查詢 → 隨機返回
            const res = await SheetApi.getRandom(10, signal);
            data = res.data;
        } else {
            // 如果查詢內容包含非 ASCII 字符（漢字），查「字頭」列
            // 因為各地方言列存的都是音節，只有「字頭」列存漢字
            const isHan = /[^\x00-\x7F]/.test(q);
            const col = isHan ? undefined : location.value;

            // 構建查詢模式
            let mode = 'auto';
            if (isDef.value) {
                mode = isDefClean.value ? 'concise' : 'meaning';
            } else if (isRegex.value) {
                mode = 'regex';
            } else if (isTrim.value && !isHan) {
                mode = 'trim';
            } else if (isFuzzy.value) {
                mode = 'fuzzy';
            }

            const res = await SheetApi.search({
                q: q,
                col: col,
                mode: mode,
                limit: 50
            }, signal);
            data = res.data;
        }

        await headersRequest;
        if (request !== resultRequest) return;
        if (data.error) {
            error.value = data.error;
        } else if (Array.isArray(data)) {
            // v1.0 API 直接返回數據數組，無需 slice
            let rows = data;

            // 計算覆蓋度評分
            rows.forEach(row => {
                row._score = calculateDensityScore(row);
            });

            rows.sort((a, b) => b._score - a._score);

            results.value = rows;
            resultsVersion.value++;
            commentCounts.value = {};

            // 加載評論數量
            loadCommentCounts();

            if (rows.length === 0) error.value = "未找到結果。";
        }
    } catch (e) {
        if (request !== resultRequest) return;
        error.value = "查詢出錯，請檢查輸入或稍後再試。";
        console.error(e);
    } finally {
        if (request === resultRequest) isLoading.value = false;
    }
};

const calculateDensityScore = (rowData) => {
    let score = 0;
    const cities = headerInfo.cities;
    const len = cities.length;
    for (let i = 0; i < len; i++) {
        const key = cities[i].col;
        const val = rowData[key];
        if (val && val !== '_' && val !== '?') {
            score++;
        }
    }
    return score;
};

const updateEntrySeo = (row, path) => {
    const meta = sheetEntryMeta(row, seoCatalog.name);
    const filtered = Object.keys(route.query).some(k => !k.startsWith('utm_') && !['gclid', 'fbclid'].includes(k));
    updateCurrentSeo({ ...meta, noindex: meta.noindex || filtered }, path);
};

const loadEntry = async () => {
    const key = route.params.key;
    const path = route.path;
    const request = startResultRequest();
    results.value = [];
    commentCounts.value = {};
    commentSidebarVisible.value = false;
    isLoading.value = true;
    error.value = null;
    try {
        const { data } = await SheetApi.getByKey(`>${key}`, resultController.signal);
        await headersRequest;
        if (request !== resultRequest) return;
        results.value = Array.isArray(data) ? data : [];
        resultsVersion.value++;
        if (results.value.length) {
            const row = results.value[0];
            query.value = row['繁'] || '';
            updateEntrySeo(row, path);
            loadCommentCounts();
        } else {
            error.value = '未找到結果。';
            updateCurrentSeo({ noindex: true }, path);
        }
    } catch (e) {
        if (request === resultRequest) error.value = '查詢出錯，請檢查輸入或稍後再試。';
    } finally {
        if (request === resultRequest) isLoading.value = false;
    }
};

onMounted(() => {
    initFromUrl();
    headersRequest = loadHeaders();
    articlesApi.getArticleList().catch(() => {});
    // 無論是否有查詢參數，都執行搜索（空查詢會觸發隨機返回）
    if (route.name === 'sheet-entry') loadEntry();
    else performSearch();
});

watch(() => route.params.key, (key, previous) => {
    if (key && key !== previous) loadEntry();
    else if (!key && previous) {
        initFromUrl();
        performSearch();
    }
});

onBeforeUnmount(() => {
    resultRequest++;
    resultController?.abort();
});

watch(() => route.fullPath, () => {
    if (route.name !== 'sheet-entry') return;
    const row = results.value[0];
    if (row?.['鍵'] === `>${route.params.key}`) updateEntrySeo(row, route.path);
});
</script>

<template>
    <div class="container mx-auto px-4 py-8 max-w-5xl">

        <!-- Search Box -->
        <div
            class="jd-panel p-4 mb-8 jd-enter">
            <div class="flex flex-col gap-3">
                <div class="flex flex-col md:flex-row gap-2">
                    <div class="flex-1 relative">
                        <input v-model="query" @keypress.enter="performSearch" type="text" placeholder="輸入字或音... (留空隨機)"
                            class="jd-input w-full p-2 pl-3 pr-9 text-sm bg-slate-50 focus:bg-white dark:bg-slate-900 dark:focus:bg-slate-900">
                        <Transition name="jd-fade">
                        <button @click="query = ''" v-if="query"
                            class="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-accent transition-colors duration-150">
                            <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" viewBox="0 0 20 20"
                                fill="currentColor">
                                <path fill-rule="evenodd"
                                    d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                                    clip-rule="evenodd" />
                            </svg>
                        </button>
                        </Transition>
                    </div>

                    <div class="flex gap-2">
                        <select v-model="location"
                            class="jd-input flex-1 md:flex-none p-2 text-sm bg-slate-50 focus:bg-white dark:bg-slate-900 dark:focus:bg-slate-900 min-w-[100px] cursor-pointer">
                            <option value="">綜合音</option>
                            <option value="檢">檢索音</option>
                            <option v-for="loc in locations" :key="loc.value" :value="loc.value">
                                {{ loc.label }}
                            </option>
                        </select>

                        <button @click="performSearch"
                            class="jd-btn-primary px-5 py-2 text-sm whitespace-nowrap">
                            揾
                        </button>
                    </div>
                </div>

                <div class="flex flex-wrap justify-between md:justify-center gap-y-2 gap-x-4 pt-2 text-sm border-t border-gray-100 dark:border-slate-700 mt-1">
                    <label
                        class="flex items-center gap-2 cursor-pointer group text-slate-600 dark:text-slate-400 select-none">
                        <div class="relative flex items-center">
                            <input type="checkbox" v-model="isFuzzy"
                                class="peer h-5 w-5 cursor-pointer appearance-none rounded-none border-2 border-slate-300 dark:border-slate-600 group-hover:border-accent/60 checked:bg-accent checked:border-accent transition-colors duration-150">
                            <svg class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 pointer-events-none opacity-0 scale-50 peer-checked:opacity-100 peer-checked:scale-100 transition-[opacity,transform] duration-150 ease-out text-white"
                                viewBox="0 0 14 14" fill="none">
                                <path d="M3 8L6 11L11 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                                    stroke-linejoin="round" />
                            </svg>
                        </div>
                        <span class="group-hover:text-accent transition-colors duration-150">模糊查詢 (查字)</span>
                    </label>

                    <label
                        class="flex items-center gap-2 cursor-pointer group text-slate-600 dark:text-slate-400 select-none">
                        <div class="relative flex items-center">
                            <input type="checkbox" v-model="isTrim"
                                class="peer h-5 w-5 cursor-pointer appearance-none rounded-none border-2 border-slate-300 dark:border-slate-600 group-hover:border-accent/60 checked:bg-accent checked:border-accent transition-colors duration-150">
                            <svg class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 pointer-events-none opacity-0 scale-50 peer-checked:opacity-100 peer-checked:scale-100 transition-[opacity,transform] duration-150 ease-out text-white"
                                viewBox="0 0 14 14" fill="none">
                                <path d="M3 8L6 11L11 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                                    stroke-linejoin="round" />
                            </svg>
                        </div>
                        <span class="group-hover:text-accent transition-colors duration-150">音節整體 (查音)</span>
                    </label>

                    <label
                        class="flex items-center gap-2 cursor-pointer group text-slate-600 dark:text-slate-400 select-none">
                        <div class="relative flex items-center">
                            <input type="checkbox" v-model="isRegex"
                                class="peer h-5 w-5 cursor-pointer appearance-none rounded-none border-2 border-slate-300 dark:border-slate-600 group-hover:border-accent/60 checked:bg-accent checked:border-accent transition-colors duration-150">
                            <svg class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 pointer-events-none opacity-0 scale-50 peer-checked:opacity-100 peer-checked:scale-100 transition-[opacity,transform] duration-150 ease-out text-white"
                                viewBox="0 0 14 14" fill="none">
                                <path d="M3 8L6 11L11 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                                    stroke-linejoin="round" />
                            </svg>
                        </div>
                        <span class="group-hover:text-accent transition-colors duration-150">正則表達式</span>
                    </label>

                    <label
                        class="flex items-center gap-2 cursor-pointer group text-slate-600 dark:text-slate-400 select-none">
                        <div class="relative flex items-center">
                            <input type="checkbox" v-model="isDef"
                                class="peer h-5 w-5 cursor-pointer appearance-none rounded-none border-2 border-slate-300 dark:border-slate-600 group-hover:border-accent/60 checked:bg-accent checked:border-accent transition-colors duration-150">
                            <svg class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 pointer-events-none opacity-0 scale-50 peer-checked:opacity-100 peer-checked:scale-100 transition-[opacity,transform] duration-150 ease-out text-white"
                                viewBox="0 0 14 14" fill="none">
                                <path d="M3 8L6 11L11 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                                    stroke-linejoin="round" />
                            </svg>
                        </div>
                        <span class="group-hover:text-accent transition-colors duration-150">反查釋義</span>
                    </label>

                    <label v-if="isDef"
                        class="flex items-center gap-2 cursor-pointer group text-slate-600 dark:text-slate-400 select-none jd-enter-fade">
                        <div class="relative flex items-center">
                            <input type="checkbox" v-model="isDefClean"
                                class="peer h-5 w-5 cursor-pointer appearance-none rounded-none border-2 border-slate-300 dark:border-slate-600 group-hover:border-accent/60 checked:bg-accent checked:border-accent transition-colors duration-150">
                            <svg class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 pointer-events-none opacity-0 scale-50 peer-checked:opacity-100 peer-checked:scale-100 transition-[opacity,transform] duration-150 ease-out text-white"
                                viewBox="0 0 14 14" fill="none">
                                <path d="M3 8L6 11L11 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                                    stroke-linejoin="round" />
                            </svg>
                        </div>
                        <span class="group-hover:text-accent transition-colors duration-150" title="去除例句與冗餘干擾，精確匹配核心義項">僅搜簡釋 (去例句)</span>
                    </label>
                </div>
            </div>
        </div>

        <!-- Results List -->
        <LoadingBlocks v-if="isLoading" class="py-16" label="載入中 Loading..." />

        <div v-else-if="error"
            class="bg-red-50 dark:bg-red-900/10 text-red-600 dark:text-red-400 p-6 rounded-none text-center border-l-4 border-red-500 dark:border-red-400 jd-enter">
            {{ error }}
        </div>

        <div v-else :key="resultsVersion" class="space-y-4 jd-stagger">
            <div v-for="(row, rowIdx) in results" :key="row['鍵'] || row.id || rowIdx" class="relative">
                <ResultCard :row-data="row" :header-info="headerInfo" />
                <!-- 評論按鈕（僅當行有鍵值時顯示） -->
                <button v-if="row['鍵']" @click="openSheetComments(row['鍵'])"
                    class="absolute top-3 right-3 flex items-center gap-1 text-xs px-2 py-1 rounded-none transition-colors duration-150 active:translate-y-px"
                    :class="getCommentCount(row['鍵']) > 0 ? 'bg-accent text-white hover:bg-red-700' : 'bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400 hover:text-accent'"
                    title="查看評論">
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z" />
                    </svg>
                    <span>{{ getCommentCount(row['鍵']) || '' }}</span>
                </button>
            </div>
            <div v-if="results.length > 0" class="text-center text-slate-400 text-sm py-8 border-t border-slate-100 dark:border-slate-700 mt-6">
                <span class="px-4 py-2 bg-slate-50 dark:bg-slate-800/50 rounded-none border border-slate-200 dark:border-slate-700">—— 到底了 End ——</span>
            </div>
        </div>

        <!-- 評論側邊欄 -->
        <CommentSidebar
            v-if="commentTarget"
            type="sheet"
            :target="commentTarget"
            :visible="commentSidebarVisible"
            @close="commentSidebarVisible = false"
        />
    </div>
</template>
