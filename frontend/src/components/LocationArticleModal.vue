<script setup>
import { ref, watch, computed, onMounted, onUnmounted } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { useAuthStore } from '@/stores/auth.js'
import articlesApi from '@/api/articles.js'
import LoadingBlocks from '@/components/common/LoadingBlocks.vue'

const props = defineProps({
    locationName: { type: String, required: true },  // 地点名称
    closeOnEscape: { type: Boolean, default: true },
})

const emit = defineEmits(['close'])

const authStore = useAuthStore()
const article = ref(null)
const resolvedLocationName = ref(props.locationName)
const isLoading = ref(true)
const error = ref(null)

const renderedContent = computed(() => {
    if (!article.value?.content) return ''
    return DOMPurify.sanitize(marked(article.value.content))
})

const canEdit = computed(() => {
    if (!authStore.isLoggedIn) return false
    if (authStore.isAdmin) return true
    if (authStore.userRole === 'editor' && authStore.user?.assigned_locations) {
        return authStore.user.assigned_locations.some(
            loc => loc.location_name === resolvedLocationName.value
        )
    }
    return false
})

const loadArticle = async () => {
    isLoading.value = true
    error.value = null
    try {
        const res = await articlesApi.getArticle(props.locationName)
        article.value = res.data.article
        resolvedLocationName.value = res.data.resolved_location_name || props.locationName
    } catch (e) {
        error.value = '載入文章失敗'
    } finally {
        isLoading.value = false
    }
}

// 点击遮罩关闭
const onOverlayClick = (e) => {
    if (e.target === e.currentTarget) {
        emit('close')
    }
}

// ESC 关闭
const onKeydown = (e) => {
    if (e.key === 'Escape') emit('close')
}

watch(() => props.locationName, () => {
    resolvedLocationName.value = props.locationName
    loadArticle()
}, { immediate: true })

// 挂载时监听键盘事件
onMounted(() => {
    if (props.closeOnEscape) document.addEventListener('keydown', onKeydown)
})
onUnmounted(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
    <!-- 遮罩层 -->
    <div class="fixed inset-0 z-[100] bg-black/40 backdrop-blur-sm jd-enter-fade flex items-center justify-center p-4 md:py-[100px]"
         @click="onOverlayClick">
        <!-- 弹窗主体 -->
        <div class="bg-white/95 dark:bg-slate-900/95 backdrop-blur-xl rounded-none shadow-[8px_8px_0_rgba(0,0,0,0.15)] dark:shadow-[8px_8px_0_rgba(0,0,0,0.5)] border border-gray-100/50 dark:border-slate-700/50 w-full max-w-[600px] max-h-full overflow-hidden flex flex-col jd-modal-in">
            <!-- 标题栏 -->
            <div class="flex items-center justify-between px-6 py-4 border-b border-gray-100/50 dark:border-slate-700/50">
                <div>
                    <h2 class="text-lg font-bold text-slate-800 dark:text-slate-100">{{ resolvedLocationName }}</h2>
                    <p v-if="resolvedLocationName !== locationName" class="mt-0.5 text-xs text-slate-400">
                        由「{{ locationName }}」重定向
                    </p>
                </div>
                <button @click="emit('close')"
                    class="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 transition-colors">
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                </button>
            </div>

            <!-- 内容区（滚动） -->
            <div class="flex-1 overflow-y-auto px-6 py-4">
                <!-- 加载中 -->
                <div v-if="isLoading" class="text-center py-8">
                    <LoadingBlocks size="sm" />
                </div>

                <!-- 错误 -->
                <div v-else-if="error" class="text-center text-red-500 py-4">{{ error }}</div>

                <!-- 文章内容 -->
                <div v-else-if="article && renderedContent"
                    class="prose dark:prose-invert max-w-none text-sm text-slate-700 dark:text-slate-200"
                    v-html="renderedContent" style="animation: jd-fade var(--jd-base) var(--jd-ease) backwards">
                </div>

                <!-- 无文章 -->
                <div v-else class="text-center text-slate-400 dark:text-slate-500 py-8">
                    <p>此地點暫無介紹文章</p>
                </div>
            </div>

            <!-- 底栏 -->
            <div v-if="article" class="px-6 py-3 border-t border-gray-100/50 dark:border-slate-700/50 bg-gray-50/50 dark:bg-slate-800/30 flex items-center justify-between text-xs text-slate-400">
                <div>
                    <span>{{ article.nickname || '未署名' }}</span>
                    <span class="ml-3">{{ article.updated_at }}</span>
                </div>
                <router-link v-if="canEdit"
                    :to="{ name: 'location-article', params: { locationName: resolvedLocationName } }"
                    @click="emit('close')"
                    class="text-xs px-3 py-1.5 rounded-none bg-accent text-white hover:bg-red-700 hover:-translate-y-0.5 hover:shadow-[2px_2px_0_rgba(183,41,20,0.3)] transition-all">
                    前往修改
                </router-link>
            </div>
        </div>
    </div>
</template>

<style scoped>
.jd-modal-in {
    animation: jd-slide-in-up var(--jd-slow) var(--jd-ease) backwards;
}
</style>
