<script setup>
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import api from '@/api/dialectMap.js';
import { useAuthStore } from '@/stores/auth.js';

const auth = useAuthStore();
const info = ref(null);
const error = ref(null);
const full = ref(false);

onMounted(async () => {
    try {
        info.value = await api.compositeInfo();
    } catch (err) {
        error.value = '地圖暫時無法載入。';
    }
});
</script>

<template>
    <div class="container mx-auto px-4 py-6 flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <h1 class="text-2xl font-bold font-serif border-l-4 border-accent pl-3">粵語方言地圖</h1>
            <RouterLink v-if="auth.isAdmin" to="/dialect-map/edit"
                class="jd-btn-ghost px-2.5 py-1 text-sm font-bold">編輯地圖</RouterLink>
        </div>
        <p v-if="error" class="text-gray-500">{{ error }}</p>
        <p v-else-if="info && !info.updated_at" class="text-gray-500">地圖尚未發佈。</p>
        <template v-else-if="info">
            <div class="flex items-center gap-3 text-sm text-gray-500">
                <span>最後更新：{{ String(info.updated_at).slice(0, 10) }}</span>
                <span class="flex-1"></span>
                <button type="button" class="px-2 py-1 border border-gray-400 hover:border-accent hover:text-accent" @click="full = !full">
                    {{ full ? '適合寬度' : '原始大小' }}
                </button>
            </div>
            <div class="border border-gray-300 dark:border-slate-700 shadow-[4px_4px_0_rgba(0,0,0,0.08)] overflow-auto max-h-[80vh] bg-[#c7b394]">
                <img :src="info.url" :width="info.width" :height="info.height" alt="粵語方言分區地圖"
                    :class="full ? 'max-w-none' : 'w-full h-auto'" decoding="async" />
            </div>
        </template>
        <p v-else class="text-gray-500">載入中…</p>
    </div>
</template>
