<script setup>
import { computed, ref, watch } from 'vue';
import { NOTE_KINDS, NOTE_STATUSES } from '@/dialect-map/constants.js';

const props = defineProps({
    notes: { type: Array, required: true },
    selectedId: { type: Number, default: null },
    draft: { type: Object, default: null }, // { geometry } for a new note
    picking: { type: Boolean, default: false }, // waiting for a map click to add a point
    hasSelection: { type: Boolean, default: false },
    projection: { type: Object, default: null },
    filters: { type: Object, required: true }, // { kinds: {k: bool}, status, q }
});
const emit = defineEmits(['select', 'new', 'cancel-draft', 'save', 'delete', 'locate', 'locate-area', 'add-selection', 'load-area',
    'pick-point', 'remove-point', 'remove-area', 'import', 'error']);

const current = computed(() => (props.selectedId ? props.notes.find((n) => n.id === props.selectedId) || null : null));
const editing = computed(() => props.draft || current.value);

const form = ref(null);
const saving = ref(false);
let savedFields;
let baseFields;
let submission = null;
watch([current, () => props.draft], ([note, draft], [previous, previousDraft] = []) => {
    const n = props.draft ? { kind: 'reference', status: 'open', title: '', source: '', year: '', pages: '', body: '' } : current.value;
    const next = n ? {
        kind: n.kind, status: n.status, title: n.title || '', source: n.source || '', year: n.year || '', pages: n.pages || '', body: n.body || '',
    } : null;
    if (next && savedFields && !draft && !previousDraft && note?.id === previous?.id) {
        for (const key of Object.keys(next)) {
            if (form.value[key] === savedFields[key] || form.value[key] === next[key]) {
                form.value[key] = next[key];
                baseFields[key] = next[key];
            } else if (submission?.id === note.id && submission.fields[key] === next[key]) {
                baseFields[key] = next[key];
            }
        }
    } else {
        form.value = next && { ...next };
        baseFields = next && { ...next };
    }
    savedFields = next;
}, { immediate: true });

const list = computed(() => {
    const q = props.filters.q.trim().toLowerCase();
    return props.notes
        .filter((n) => props.filters.kinds[n.kind] !== false)
        .filter((n) => !props.filters.status || n.status === props.filters.status)
        .filter((n) => !q || [n.title, n.source, n.body, n.year, n.pages].some((v) => v && String(v).toLowerCase().includes(q)))
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
});

function save() {
    if (saving.value) return;
    const fields = { ...form.value, title: form.value.title.trim() };
    if (!fields.title) {
        emit('error', '請填寫標題');
        return;
    }
    const changed = Object.keys(fields).filter((key) => props.draft || fields[key] !== savedFields[key]);
    if (!changed.length) return;
    const patch = Object.fromEntries(changed.map((key) => [key, fields[key]]));
    const base = props.draft ? null : Object.fromEntries(changed.map((key) => [key, baseFields[key]]));
    submission = { id: current.value?.id, fields: patch };
    saving.value = true;
    emit('save', patch, base, () => {
        submission = null;
        saving.value = false;
    });
}

function lonlat([x, y]) {
    if (!props.projection) return '';
    const [lon, lat] = props.projection.toLonLat(x, y);
    return `${lon.toFixed(3)}°E ${lat.toFixed(3)}°N`;
}

// ---- CSV ---------------------------------------------------------------------

const COLS = ['編號', '類型', '狀態', '標題', '出處', '年份', '頁碼', '說明', '點', '範圍'];

function csvCell(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function areasWkt(areas, formatPoint) {
    const rings = areas.map((points) => {
        let area = 0;
        const bounds = [Infinity, Infinity, -Infinity, -Infinity];
        for (const [i, [x, y]] of points.entries()) {
            const [nx, ny] = points[(i + 1) % points.length];
            area += x * ny - nx * y;
            bounds[0] = Math.min(bounds[0], x);
            bounds[1] = Math.min(bounds[1], y);
            bounds[2] = Math.max(bounds[2], x);
            bounds[3] = Math.max(bounds[3], y);
        }
        return { points, bounds, area: Math.abs(area), depth: 0, polygon: null };
    }).sort((a, b) => b.area - a.area);
    const contains = (ring, [x, y]) => {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [ax, ay] = ring[i];
            const [bx, by] = ring[j];
            if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
        }
        return inside;
    };
    const polygons = [];
    for (const [i, ring] of rings.entries()) {
        const [x0, y0, x1, y1] = ring.bounds;
        for (let j = i - 1; j >= 0; j--) {
            const outer = rings[j];
            const [a, b, c, d] = outer.bounds;
            if (outer.area > ring.area && a <= x0 && b <= y0 && c >= x1 && d >= y1 &&
                ring.points.every((point) => contains(outer.points, point))) {
                ring.depth = outer.depth + 1;
                ring.polygon = outer.polygon;
                break;
            }
        }
        if (ring.depth % 2 === 0) {
            ring.polygon = [];
            polygons.push(ring.polygon);
        }
        ring.polygon.push(`(${[...ring.points, ring.points[0]].map(formatPoint).join(', ')})`);
    }
    return polygons.length ? `MULTIPOLYGON(${polygons.map((polygon) => `(${polygon.join(', ')})`).join(', ')})` : '';
}

function exportCsv() {
    const p = props.projection;
    const fmt = ([x, y]) => {
        const [lon, lat] = p.toLonLat(x, y);
        return `${lon.toFixed(5)} ${lat.toFixed(5)}`;
    };
    const rows = [COLS];
    for (const n of list.value) {
        const g = n.geometry;
        rows.push([
            n.id, NOTE_KINDS[n.kind]?.name || n.kind, NOTE_STATUSES[n.status] || n.status, n.title, n.source, n.year, n.pages, n.body,
            g.points.map(fmt).join('; '),
            areasWkt(g.areas, fmt),
        ]);
    }
    const text = `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = `方言地圖資料-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') {
                cell += '"';
                i++;
            } else if (ch === '"') {
                quoted = false;
            } else {
                cell += ch;
            }
        } else if (ch === '"') {
            quoted = true;
        } else if (ch === ',') {
            row.push(cell);
            cell = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(cell);
            rows.push(row);
            row = [];
            cell = '';
        } else {
            cell += ch;
        }
    }
    if (cell !== '' || row.length) {
        row.push(cell);
        rows.push(row);
    }
    return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function codeOf(map, value, fallback) {
    const v = String(value || '').trim();
    if (!v) return fallback;
    if (map[v]) return v;
    const hit = Object.entries(map).find(([, m]) => (typeof m === 'string' ? m : m.name) === v);
    return hit ? hit[0] : fallback;
}

const fileInput = ref(null);
async function importCsv(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
        const rows = parseCsv((await file.text()).replace(/^﻿/, ''));
        const head = rows.shift() || [];
        const col = (name) => head.findIndex((h) => h.trim() === name);
        const p = props.projection;
        const toXY = (lon, lat) => p.toCanvas(Number(lon), Number(lat)).map((v) => Math.round(v * 10) / 10);
        const notes = [];
        for (const r of rows) {
            const get = (name) => (col(name) >= 0 ? (r[col(name)] || '').trim() : '');
            const title = get('標題');
            if (!title) continue;
            const points = [];
            if (get('點')) {
                for (const part of get('點').split(';')) {
                    const [lon, lat] = part.trim().split(/\s+/);
                    if (Number.isFinite(Number(lon)) && Number.isFinite(Number(lat))) points.push(toXY(lon, lat));
                }
            }
            if (get('經度') && get('緯度')) points.push(toXY(get('經度'), get('緯度')));
            const areas = [];
            for (const m of get('範圍').matchAll(/\(([^()]+)\)/g)) {
                const ring = m[1].split(',').map((pt) => pt.trim().split(/\s+/)).filter(([a, b]) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)))
                    .map(([lon, lat]) => toXY(lon, lat));
                if (ring.length >= 3) areas.push(ring);
            }
            notes.push({
                kind: codeOf(NOTE_KINDS, get('類型'), 'reference'),
                status: codeOf(NOTE_STATUSES, get('狀態'), 'open'),
                title,
                source: get('出處'),
                year: get('年份'),
                pages: get('頁碼'),
                body: get('說明'),
                geometry: { points, areas },
            });
        }
        if (!notes.length) {
            emit('error', 'CSV 中沒有可匯入的行（需要「標題」欄）');
            return;
        }
        emit('import', notes);
    } catch (err) {
        emit('error', `CSV 解析失敗：${err.message}`);
    }
}
</script>

<template>
    <div class="flex flex-col h-full min-h-0 text-sm">
        <template v-if="editing && form">
            <div class="flex items-center gap-2 p-2 border-b border-gray-200 dark:border-slate-700">
                <button type="button" class="text-xs underline" @click="draft ? emit('cancel-draft') : emit('select', null)">← 返回列表</button>
                <span class="flex-1"></span>
                <button v-if="current" type="button" class="text-xs underline" @click="emit('locate', current)">定位</button>
            </div>
            <div class="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
                <div class="flex gap-2">
                    <select v-model="form.kind" class="flex-1 px-1 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                        <option v-for="(k, code) in NOTE_KINDS" :key="code" :value="code">{{ k.name }}</option>
                    </select>
                    <select v-model="form.status" class="flex-1 px-1 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                        <option v-for="(name, code) in NOTE_STATUSES" :key="code" :value="code">{{ name }}</option>
                    </select>
                </div>
                <input v-model="form.title" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-bold" placeholder="標題（如書名、調查名稱）" />
                <input v-model="form.source" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="作者／出處" />
                <div class="flex gap-2">
                    <input v-model="form.year" class="w-1/2 px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="年份" />
                    <input v-model="form.pages" class="w-1/2 px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="頁碼" />
                </div>
                <textarea v-model="form.body" rows="5" class="w-full px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="說明、摘錄、結論"></textarea>
                <div class="flex gap-1">
                    <button type="button" class="px-3 py-1 text-xs bg-accent text-white shadow-[2px_2px_0_rgba(0,0,0,0.2)] disabled:opacity-40" :disabled="saving" @click="save">{{ draft ? '建立' : '保存' }}</button>
                    <button v-if="current" type="button" class="px-3 py-1 text-xs border border-gray-400 hover:border-accent hover:text-accent" @click="emit('delete', current)">刪除</button>
                    <button v-if="draft" type="button" class="px-3 py-1 text-xs" @click="emit('cancel-draft')">取消</button>
                </div>
                <p v-if="current" class="text-[11px] text-gray-500">
                    {{ current.created_by_name }} 建立於 {{ String(current.created_at).slice(0, 16) }}
                    <template v-if="current.updated_at !== current.created_at">；{{ current.updated_by_name }} 更新於 {{ String(current.updated_at).slice(0, 16) }}</template>
                </p>

                <div class="border-t border-gray-200 dark:border-slate-700 pt-2 space-y-1">
                    <div class="font-bold text-xs text-gray-500">地圖位置</div>
                    <template v-if="draft">
                        <p class="text-xs text-gray-500">{{ draft.geometry.points.length }} 個點、{{ draft.geometry.areas.length }} 片範圍；建立後可再增減。</p>
                        <button v-if="hasSelection" type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('add-selection', null)">加入目前選區為範圍</button>
                    </template>
                    <template v-else-if="current">
                        <ul class="space-y-0.5 text-xs">
                            <li v-for="(pt, i) in current.geometry.points" :key="`p${i}`" class="flex gap-1 items-center">
                                <span class="flex-1">點 {{ i + 1 }}：{{ lonlat(pt) }}</span>
                                <button type="button" class="underline" @click="emit('locate', current, pt)">定位</button>
                                <button type="button" class="underline" @click="emit('remove-point', current, i)">刪</button>
                            </li>
                            <li v-for="(ring, i) in current.geometry.areas" :key="`a${i}`" class="flex gap-1 items-center">
                                <span class="flex-1">範圍 {{ i + 1 }}（{{ ring.length }} 頂點）</span>
                                <button type="button" class="underline" @click="emit('locate-area', ring)">定位</button>
                                <button type="button" class="underline" @click="emit('load-area', [ring])">選取</button>
                                <button type="button" class="underline" @click="emit('remove-area', current, i)">刪</button>
                            </li>
                        </ul>
                        <div class="flex gap-1 flex-wrap">
                            <button type="button" class="px-2 py-1 text-xs border" :class="picking ? 'border-accent text-accent' : 'border-gray-400'" @click="emit('pick-point', current)">
                                {{ picking ? '點擊地圖放置…（Esc 取消）' : '在地圖上加點' }}
                            </button>
                            <button type="button" class="px-2 py-1 text-xs border border-gray-400 disabled:opacity-40" :disabled="!hasSelection" @click="emit('add-selection', current)">加入目前選區為範圍</button>
                            <button v-if="current.geometry.areas.length > 1" type="button" class="px-2 py-1 text-xs border border-gray-400" @click="emit('load-area', current.geometry.areas)">全部範圍設為選區</button>
                        </div>
                        <p class="text-[11px] text-gray-500">範圍可用套索、按界選、按色選等工具先做選區，再加入。</p>
                    </template>
                </div>
            </div>
        </template>

        <template v-else>
            <div class="p-2 space-y-1 border-b border-gray-200 dark:border-slate-700">
                <div class="flex gap-1">
                    <input v-model="filters.q" class="flex-1 min-w-0 px-2 py-1 border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800" placeholder="搜尋標題、出處、說明" />
                    <button type="button" class="px-2 py-1 text-xs bg-accent text-white" @click="emit('new')">＋新資料</button>
                </div>
                <div class="flex flex-wrap gap-x-2 gap-y-0.5 text-xs items-center">
                    <label v-for="(k, code) in NOTE_KINDS" :key="code" class="flex items-center gap-0.5">
                        <input v-model="filters.kinds[code]" type="checkbox" />
                        <span class="inline-block w-2.5 h-2.5" :style="{ background: k.color }"></span>{{ k.name }}
                    </label>
                    <select v-model="filters.status" class="border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800">
                        <option value="">全部狀態</option>
                        <option v-for="(name, code) in NOTE_STATUSES" :key="code" :value="code">{{ name }}</option>
                    </select>
                </div>
                <div class="flex gap-2 text-xs">
                    <button type="button" class="underline" @click="exportCsv">匯出 CSV</button>
                    <button type="button" class="underline" @click="fileInput.click()">匯入 CSV</button>
                    <input ref="fileInput" type="file" accept=".csv,text/csv" class="hidden" @change="importCsv" />
                    <span class="text-gray-500 flex-1 text-right">{{ list.length }} 條</span>
                </div>
            </div>
            <ul class="flex-1 min-h-0 overflow-y-auto">
                <li v-for="n in list" :key="n.id" class="px-2 py-1.5 border-b border-gray-100 dark:border-slate-800 border-l-4 cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-800"
                    :style="{ borderLeftColor: NOTE_KINDS[n.kind]?.color }" @click="emit('select', n.id)">
                    <div class="flex gap-1 items-baseline">
                        <span class="flex-1 min-w-0 truncate font-bold" :class="{ 'text-gray-400': n.status === 'resolved' }">{{ n.title }}</span>
                        <span class="text-[10px] text-gray-500 whitespace-nowrap">{{ NOTE_STATUSES[n.status] }}</span>
                    </div>
                    <div class="text-[11px] text-gray-500 truncate">
                        {{ [n.source, n.year].filter(Boolean).join('，') || NOTE_KINDS[n.kind]?.name }}
                        · {{ n.geometry.points.length }} 點 {{ n.geometry.areas.length }} 範圍
                    </div>
                </li>
                <li v-if="!list.length" class="p-3 text-xs text-gray-500">沒有資料。選「資料」工具（N）點擊地圖即可新增。</li>
            </ul>
        </template>
    </div>
</template>
