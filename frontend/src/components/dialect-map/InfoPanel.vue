<script setup>
import { NOTE_KINDS, NOTE_STATUSES } from '@/dialect-map/constants.js';

defineProps({
    info: { type: Object, default: null },
    // { x, y, lonlat, loading, layers: [{layer, path, color, alpha}], composite, notes, places: [{place, km}], comments }
});
const emit = defineEmits(['select-layer', 'open-note', 'locate-place', 'open-comment']);
</script>

<template>
    <div class="h-full overflow-y-auto p-2 text-sm space-y-3">
        <p v-if="!info" class="text-xs text-gray-500">選「此處」工具（Q）點擊地圖，查看該處各圖層的顏色、相關資料、附近地點與評論。</p>
        <template v-else>
            <div class="text-xs text-gray-500">
                {{ info.lonlat ? `${info.lonlat[0].toFixed(4)}°E ${info.lonlat[1].toFixed(4)}°N` : '' }}
                <span v-if="info.loading">　讀取中…</span>
            </div>
            <section>
                <h3 class="font-bold text-xs text-gray-500 mb-1">此處顏色</h3>
                <div v-if="info.composite" class="flex items-center gap-2 text-xs mb-1">
                    <span class="w-5 h-5 border border-gray-400" :style="{ background: info.composite.alpha ? info.composite.color : 'transparent' }"></span>
                    合成結果 {{ info.composite.alpha ? info.composite.color : '（未塗色）' }}
                </div>
                <ul class="space-y-0.5">
                    <li v-for="row in info.layers" :key="row.layer.id" class="flex items-center gap-2 text-xs cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-800"
                        @click="emit('select-layer', row.layer.id)">
                        <span class="w-4 h-4 border border-gray-400 shrink-0" :style="{ background: row.color, opacity: row.alpha }"></span>
                        <span class="flex-1 min-w-0 truncate">
                            <span v-if="row.path.length" class="text-gray-500">{{ row.path.join(' › ') }} › </span>{{ row.layer.name }}
                        </span>
                        <span class="text-gray-500 whitespace-nowrap">{{ row.color }} {{ Math.round(row.alpha * 100) }}%</span>
                    </li>
                    <li v-if="!info.loading && !info.layers.length" class="text-xs text-gray-500">沒有圖層在此處有顏色。</li>
                </ul>
            </section>
            <section>
                <h3 class="font-bold text-xs text-gray-500 mb-1">覆蓋此處的資料（{{ info.notes.length }}）</h3>
                <ul class="space-y-0.5">
                    <li v-for="n in info.notes" :key="n.id" class="text-xs cursor-pointer hover:underline border-l-4 pl-1" :style="{ borderColor: NOTE_KINDS[n.kind]?.color }"
                        @click="emit('open-note', n.id)">
                        {{ n.title }} <span class="text-gray-500">{{ [n.source, n.year].filter(Boolean).join('，') }} · {{ NOTE_STATUSES[n.status] }}</span>
                    </li>
                    <li v-if="!info.notes.length" class="text-xs text-gray-500">無。</li>
                </ul>
            </section>
            <section>
                <h3 class="font-bold text-xs text-gray-500 mb-1">附近地點</h3>
                <ul class="space-y-0.5">
                    <li v-for="row in info.places" :key="row.place.id" class="flex items-center gap-1.5 text-xs cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-800"
                        @click="emit('locate-place', row.place)">
                        <span class="flex border border-gray-400 shrink-0"><span v-for="c in row.place.colors" :key="c" class="w-2.5 h-3.5" :style="{ background: c }"></span></span>
                        <span class="flex-1 min-w-0 truncate">{{ row.place.second }}{{ row.place.third ? `·${row.place.third}` : '' }}</span>
                        <span class="text-gray-500">{{ row.km.toFixed(1) }} km</span>
                    </li>
                    <li v-if="!info.places.length" class="text-xs text-gray-500">50 km 內沒有地點。</li>
                </ul>
            </section>
            <section>
                <h3 class="font-bold text-xs text-gray-500 mb-1">附近評論（{{ info.comments.length }}）</h3>
                <ul class="space-y-0.5">
                    <li v-for="c in info.comments" :key="c.id" class="text-xs cursor-pointer hover:underline truncate" @click="emit('open-comment', c.id)">
                        {{ c.user_name }}：{{ c.body }}
                    </li>
                    <li v-if="!info.comments.length" class="text-xs text-gray-500">無。</li>
                </ul>
            </section>
        </template>
    </div>
</template>
