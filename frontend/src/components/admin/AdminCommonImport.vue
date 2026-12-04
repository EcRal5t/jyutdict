<script setup>
import { computed, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import adminApi from '@/api/admin.js'
import {
    COMMON_CONVERTER_VERSION,
    defaultRuleProfiles as getDefaultRuleProfiles,
    ruleProfileNames,
} from '@/utils/commonConverter.js'
import { prepareImportTransfer } from '@/utils/commonTransfer.js'
import { runCommonWorker } from '@/utils/commonWorkerClient.js'
import {
    findBestLocation,
    locationDisplayName,
    normalizeLocationName,
} from '@/utils/locationMatch.js'
import { rebuildLocationPhonology } from '@/utils/phonologyRebuild.js'
import MultiColorPicker from './MultiColorPicker.vue'

const metadata = shallowRef(null)
const ruleBundle = shallowRef(null)
const ruleBundleEtag = ref('')
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const success = ref('')
const progress = ref({ percent: 0, message: '' })
const selectedFile = shallowRef(null)
let workbookSnapshot = null
const parsed = shallowRef(null)
const previewSettings = shallowRef(null)
const transfer = shallowRef(null)
const jobId = ref('')
let jobManifestSignature = ''
let publishedJobId = ''
const targetMode = ref('existing')
const areaId = ref('')
const rebuildAfterPublish = ref(false)
const presetNotice = ref('')
const validationQuery = ref('')
const ruleProfileToAdd = ref('')
const dragRuleProfileIndex = ref(null)
const localeProfileBeforeEdit = ref('')

const DEFAULT_IMPORT_CONFIG = {
    sheetName: '',
    localeName: '',
    ruleProfiles: null,
    charColumn: 'A',
    pronColumns: 'B',
    secondaryPronColumns: '',
    ipaColumns: '',
    meaningColumns: 'C',
    startRow: 2,
    separator: '/',
    s2tMode: 'legacy',
    keepS2tCollision: true,
    convertMeanings: false,
    removeRedundantMeaning: false,
    sortPronunciations: false,
    ignoreNormalization: false,
}
const freshImportConfig = () => ({ ...DEFAULT_IMPORT_CONFIG, ruleProfiles: [] })
const config = reactive(freshImportConfig())
const sourceDate = ref('')
const stable = reactive({ detailed_name: '', sheet_author: '', cc_by_sa_4_0_consent: null })
let selectedConsent = null
const newArea = reactive({
    sheetname: '', first: '', second: '', third: '',
    longitude: 0, latitude: 0, color: '#CCCCCC',
    cc_by_sa_4_0_consent: null,
})

const locations = computed(() => metadata.value?.locations?.filter(area => !area.archived_at) || [])
const canCreateLocation = computed(() => Boolean(metadata.value?.permissions?.can_create_location))
const canEditCcConsent = computed(() => Boolean(metadata.value?.permissions?.can_edit_cc_consent))
const forcePhonologyRebuild = computed(() => Boolean(metadata.value?.permissions?.force_phonology_rebuild))
const selectedArea = computed(() =>
    locations.value.find(area => Number(area.id) === Number(areaId.value)) || null
)
const areaName = locationDisplayName
const savedConfigs = computed(() => metadata.value?.saved_configs || [])
const availableRuleProfiles = computed(() => {
    const payload = ruleBundle.value?.payload
    if (!payload) return []
    const preferred = getDefaultRuleProfiles(payload)
    const preferredOrder = new Map(preferred.map((profile, index) => [profile, index]))
    return ruleProfileNames(payload).sort((left, right) => {
        const leftOrder = preferredOrder.get(left)
        const rightOrder = preferredOrder.get(right)
        if (leftOrder !== undefined || rightOrder !== undefined) {
            if (leftOrder === undefined) return 1
            if (rightOrder === undefined) return -1
            return leftOrder - rightOrder
        }
        return left.localeCompare(right, undefined, { numeric: true })
    })
})
const validationPreview = computed(() => {
    const rows = parsed.value?.rows || []
    const query = validationQuery.value.trim()
    if (!query) {
        return { rows: rows.slice(0, 30), total: rows.length, limit: 30 }
    }
    const characters = [...new Set([...query])]
    const matches = rows.filter(row => {
        const chara = String(row.chara || '')
        return chara.includes(query) || characters.some(character => chara.includes(character))
    })
    return { rows: matches.slice(0, 100), total: matches.length, limit: 100 }
})
const conversionOutput = computed(() => {
    const diagnostics = parsed.value?.diagnostics || []
    return diagnostics.map(({ message }) => message).join('\n')
})
const maxWorkbookBytes = computed(() => metadata.value?.limits?.max_xlsx_bytes || 20971520)
const previewIsStale = computed(() => previewSettings.value && (
    previewSettings.value.file !== selectedFile.value ||
    JSON.stringify(previewSettings.value.config) !== JSON.stringify(importConfigPayload())
))

function inferLocaleName(filename) {
    let stem = String(filename || '').split(/[\\/]/).pop().replace(/\.xlsx$/i, '').trim()
    const dateMatch = stem.match(/(?:\d{8}|\d{6})$/)
    if (dateMatch) stem = stem.slice(0, -dateMatch[0].length)
    return stem.replace(/[\s._\-—–]+$/g, '').trim()
}

function findLocation(localeName) {
    return findBestLocation(locations.value, localeName)
}

function findSavedConfig(localeName, filenameArea) {
    const key = normalizeLocationName(localeName)
    return savedConfigs.value.find(saved =>
        normalizeLocationName(saved.rule_profile) === key
    ) || savedConfigs.value.find(saved =>
        normalizeLocationName(inferLocaleName(saved.source_filename)) === key
    ) || (filenameArea
        ? savedConfigs.value.find(saved => Number(saved.area_id) === Number(filenameArea.id))
        : null)
}

function defaultImportRuleProfiles(primary = config.localeName) {
    const payload = ruleBundle.value?.payload
    if (!payload) {
        return [...new Set([String(primary || '').trim(), '0', '1', '999'].filter(Boolean))]
    }
    return getDefaultRuleProfiles(payload, primary)
}

function resetRuleProfiles() {
    config.ruleProfiles = defaultImportRuleProfiles()
    ruleProfileToAdd.value = ''
}

function replacePrimaryRuleProfile(previous, next) {
    const before = String(previous || '').trim()
    const after = String(next || '').trim()
    if (!Array.isArray(config.ruleProfiles) || !config.ruleProfiles.length) {
        config.ruleProfiles = defaultImportRuleProfiles(after)
        return
    }
    if (before && config.ruleProfiles[0] === before) {
        const rest = config.ruleProfiles.slice(1).filter(profile => profile !== after)
        config.ruleProfiles = after ? [after, ...rest] : rest
    } else if (!before && after && !config.ruleProfiles.includes(after)) {
        config.ruleProfiles = [after, ...config.ruleProfiles]
    }
}

function setRuleLocale(value) {
    const previous = config.localeName
    const next = String(value || '').trim()
    config.localeName = next
    replacePrimaryRuleProfile(previous, next)
}

function syncEditedRuleLocale() {
    replacePrimaryRuleProfile(localeProfileBeforeEdit.value, config.localeName)
    localeProfileBeforeEdit.value = config.localeName
}

function addRuleProfile() {
    const profile = ruleProfileToAdd.value
    if (!profile || config.ruleProfiles.includes(profile)) return
    config.ruleProfiles.push(profile)
    ruleProfileToAdd.value = ''
}

function moveRuleProfile(index, direction) {
    const target = index + direction
    if (target < 0 || target >= config.ruleProfiles.length) return
    config.ruleProfiles.splice(target, 0, config.ruleProfiles.splice(index, 1)[0])
}

function dropRuleProfile(targetIndex) {
    const sourceIndex = dragRuleProfileIndex.value
    if (sourceIndex == null || sourceIndex === targetIndex) return
    config.ruleProfiles.splice(targetIndex, 0, config.ruleProfiles.splice(sourceIndex, 1)[0])
    dragRuleProfileIndex.value = null
}

function applySavedConfig(saved) {
    if (!saved?.config) return
    const hasSavedRuleProfiles = Array.isArray(saved.config.ruleProfiles)
    for (const key of Object.keys(DEFAULT_IMPORT_CONFIG)) {
        if (Object.prototype.hasOwnProperty.call(saved.config, key)) {
            // Sheet1 used to be the implicit default. Treat stored copies of that
            // default as automatic selection so multi-sheet workbooks can choose
            // their real main table.
            if (key === 'sheetName' && saved.config[key] === 'Sheet1') continue
            if (key === 'ruleProfiles') {
                if (Array.isArray(saved.config[key])) {
                    config[key] = [...new Set(
                        saved.config[key].map(value => String(value).trim()).filter(Boolean)
                    )]
                }
                continue
            }
            config[key] = saved.config[key]
        }
    }
    config.localeName = saved.rule_profile || config.localeName
    if (!hasSavedRuleProfiles) config.ruleProfiles = defaultImportRuleProfiles(config.localeName)
}

function inferDate(filename) {
    const matches = [...String(filename).matchAll(/(?:^|\D)(\d{8}|\d{6})(?=\D|$)/g)]
    for (const match of matches.reverse()) {
        const raw = match[1]
        const year = raw.length === 8 ? Number(raw.slice(0, 4)) : 2000 + Number(raw.slice(0, 2))
        const month = Number(raw.slice(-4, -2))
        const day = Number(raw.slice(-2))
        const date = new Date(Date.UTC(year, month - 1, day))
        if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
            date.getUTCDate() === day) {
            return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`
        }
    }
    return ''
}

function applySelectedArea(updateRuleLocale = true) {
    const area = selectedArea.value
    selectedConsent = area?.cc_by_sa_4_0_consent ?? null
    if (!area) return
    if (updateRuleLocale) setRuleLocale([area.second, area.third].filter(Boolean).join('') || area.first)
    stable.detailed_name = area.detailed_name || ''
    stable.sheet_author = area.sheet_author || ''
    stable.cc_by_sa_4_0_consent = selectedConsent
}

watch(areaId, () => applySelectedArea(), { flush: 'sync' })

function applyRuleBundleResponse(response) {
    if (response.status === 304) {
        if (!ruleBundle.value) throw new Error('本機尚未載入轉寫規則')
        return ruleBundle.value
    }
    const active = response.data?.active
    if (!active?.payload || !active?.payload_hash) {
        throw new Error('伺服器返回的轉寫規則不完整')
    }
    ruleBundle.value = active
    ruleBundleEtag.value = response.headers?.etag || `"${active.payload_hash}"`
    if (!Array.isArray(config.ruleProfiles) || !config.ruleProfiles.length) {
        config.ruleProfiles = defaultImportRuleProfiles(config.localeName)
    }
    if (metadata.value) {
        metadata.value = {
            ...metadata.value,
            rule_bundle: {
                id: active.id,
                version: active.version,
                payload_hash: active.payload_hash,
            },
        }
    }
    return active
}

async function refreshRuleBundle() {
    const response = await adminApi.getActiveCommonRules(ruleBundleEtag.value)
    return applyRuleBundleResponse(response)
}

async function load() {
    loading.value = true
    error.value = ''
    try {
        const [metaResponse, rulesResponse] = await Promise.all([
            adminApi.getCommonImport(),
            adminApi.getActiveCommonRules(),
        ])
        metadata.value = metaResponse.data
        if (forcePhonologyRebuild.value) rebuildAfterPublish.value = true
        applyRuleBundleResponse(rulesResponse)
    } catch (caught) {
        error.value = caught.response?.data?.error || caught.message || '載入導入工具失敗'
    } finally {
        loading.value = false
    }
}

function chooseFile(event) {
    const file = event.target.files?.[0] || null
    event.target.value = ''
    selectedFile.value = file
    // Capture the on-disk version before Excel can save over it while the form is being filled in.
    workbookSnapshot = file && /\.xlsx$/i.test(file.name) && file.size <= maxWorkbookBytes.value
        ? file.arrayBuffer().catch(() => null)
        : null
    parsed.value = null
    previewSettings.value = null
    transfer.value = null
    jobId.value = ''
    success.value = ''
    error.value = ''
    progress.value = { percent: 0, message: '' }
    validationQuery.value = ''
    presetNotice.value = ''
    Object.assign(config, freshImportConfig())
    Object.assign(stable, { detailed_name: '', sheet_author: '', cc_by_sa_4_0_consent: null })
    areaId.value = ''
    targetMode.value = 'existing'
    sourceDate.value = file ? inferDate(file.name) : ''
    if (!file) return

    const inferredLocale = inferLocaleName(file.name)
    const filenameArea = findLocation(inferredLocale)
    const saved = findSavedConfig(inferredLocale, filenameArea)
    const savedArea = saved?.area_id
        ? locations.value.find(area => Number(area.id) === Number(saved.area_id))
        : null
    const targetArea = filenameArea || savedArea || null

    if (targetArea) areaId.value = targetArea.id
    if (saved) applySavedConfig(saved)
    if (!saved?.rule_profile) setRuleLocale(inferredLocale)

    const messages = []
    if (inferredLocale) messages.push(`從檔名識別「${inferredLocale}」`)
    if (saved) messages.push(`已套用 ${saved.published_at || '上次'} 的個人配置`)
    if (filenameArea) {
        messages.push(`目標表按地名匹配為 ${filenameArea.sheetname}`)
    } else if (savedArea) {
        messages.push(`目標表沿用上次的 ${savedArea.sheetname}`)
    } else {
        messages.push('未能決定目標表，請人工選擇')
    }
    presetNotice.value = messages.join('；')
}

function validateBeforeParse() {
    const file = selectedFile.value
    if (!file) throw new Error('請選擇 .xlsx 字表')
    if (!/\.xlsx$/i.test(file.name)) throw new Error('目前只接受 .xlsx 活頁簿')
    if (file.size > maxWorkbookBytes.value) {
        throw new Error('活頁簿超過 20 MB 上限')
    }
    if (!config.localeName.trim()) throw new Error('請填寫規則地點名')
    if (!config.ignoreNormalization && (!Array.isArray(config.ruleProfiles) || !config.ruleProfiles.length)) {
        throw new Error('請至少選擇一個規則組')
    }
    if (!config.charColumn.trim()) throw new Error('請填寫字頭欄')
    if (!config.pronColumns.trim() && !config.ipaColumns.trim()) {
        throw new Error('J++ 欄與 IPA 欄至少填一項')
    }
}

function importConfigPayload() {
    return {
        ...config,
        ruleProfiles: Array.isArray(config.ruleProfiles) ? [...config.ruleProfiles] : [],
    }
}

function stableMetadataPayload() {
    const payload = {
        detailed_name: stable.detailed_name,
        sheet_author: stable.sheet_author,
    }
    if (targetMode.value === 'existing' && canEditCcConsent.value && stable.cc_by_sa_4_0_consent !== selectedConsent) {
        payload.cc_by_sa_4_0_consent = stable.cc_by_sa_4_0_consent
        payload.expected_cc_by_sa_4_0_consent = selectedConsent
    }
    return payload
}

function importManifest(settings, result, prepared) {
    return {
        area_id: targetMode.value === 'existing' && areaId.value ? Number(areaId.value) : null,
        new_area: targetMode.value === 'new' ? { ...newArea } : null,
        stable_metadata: stableMetadataPayload(),
        source_filename: settings.file.name,
        source_date: sourceDate.value,
        source_sheet: result.sourceSheet,
        converter_version: COMMON_CONVERTER_VERSION,
        rule_profile: settings.config.localeName,
        rule_bundle_id: settings.bundleId,
        rule_bundle_hash: settings.bundleHash,
        config: settings.config,
        expected_chunk_count: prepared.chunks.length,
        expected_row_count: result.stats.entry_count,
        character_count: result.stats.character_count,
        syllable_count: result.stats.syllable_count,
        toneless_syllable_count: result.stats.toneless_syllable_count,
        skipped_row_count: result.stats.skipped_row_count,
        content_hash: prepared.contentHash,
    }
}

function selectImportJob(manifest) {
    const signature = JSON.stringify(manifest)
    if (jobId.value && signature === jobManifestSignature) return

    const fields = Object.entries(manifest)
    const resumable = metadata.value?.jobs?.find(job =>
        !['published', 'aborted'].includes(job.status) &&
        fields.every(([key, value]) => JSON.stringify(job[key]) === JSON.stringify(value))
    )
    jobId.value = resumable?.id || crypto.randomUUID()
    jobManifestSignature = signature
    return resumable
}

async function parseWorkbook() {
    if (busy.value) return
    busy.value = true
    error.value = ''
    success.value = ''
    parsed.value = null
    previewSettings.value = null
    transfer.value = null
    jobId.value = ''
    try {
        validateBeforeParse()
        progress.value = { percent: 0, message: '正在讀取活頁簿' }
        const file = selectedFile.value
        let snapshot = await workbookSnapshot
        if (snapshot === null) {
            try {
                snapshot = await file.arrayBuffer()
                workbookSnapshot = Promise.resolve(snapshot)
            } catch (caught) {
                throw new Error('無法讀取活頁簿。請等 Excel 儲存完成後重新選擇，或選擇另存的副本。', { cause: caught })
            }
        }
        progress.value = { percent: 0, message: '正在檢查最新轉寫規則' }
        const activeRuleBundle = await refreshRuleBundle()
        const importConfig = importConfigPayload()
        const buffer = snapshot.slice(0)
        const result = await runCommonWorker('parse-workbook', {
            buffer,
            config: importConfig,
            ruleBundle: activeRuleBundle.payload,
        }, {
            transfer: [buffer],
            onProgress: value => { progress.value = value },
        })
        parsed.value = result
        if (JSON.stringify(importConfig) === JSON.stringify(importConfigPayload())) {
            config.sheetName = result.sourceSheet
        }
        const settings = {
            file,
            config: { ...importConfig, sheetName: result.sourceSheet },
            bundleId: activeRuleBundle.id,
            bundleHash: activeRuleBundle.payload_hash,
        }
        previewSettings.value = settings
        success.value = `已解析工作表「${result.sourceSheet}」。`
        if (!result.rows.length) return
        progress.value = { percent: 100, message: '正在準備斷點上傳資料' }
        transfer.value = await prepareImportTransfer(
            result.rows,
            metadata.value?.limits?.recommended_chunk_rows || 750,
            metadata.value?.limits?.max_compressed_chunk_bytes || 1048576,
            metadata.value?.limits?.max_uncompressed_chunk_bytes || 4194304
        )
        const resumable = selectImportJob(importManifest(settings, result, transfer.value))
        if (resumable) success.value = `已找到相同內容的未完成任務，將從 ${resumable.received_chunk_count}/${resumable.expected_chunk_count} 分塊續傳。`
    } catch (caught) {
        error.value = caught.message || '轉換失敗'
    } finally {
        busy.value = false
    }
}

async function uploadChunkWithRetry(job, chunk) {
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            return await adminApi.uploadCommonImportChunk(
                job,
                chunk.number,
                chunk.payload,
                chunk.hash
            )
        } catch (caught) {
            lastError = caught
            const status = Number(caught.response?.status || 0)
            if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
                throw caught
            }
            if (attempt < 3) {
                progress.value = {
                    percent: progress.value.percent,
                    message: `第 ${chunk.number + 1} 分塊上傳失敗，正在第 ${attempt + 1} 次重試`,
                }
                const retryAfter = caught.response?.headers?.['retry-after'];
                const seconds = Number(retryAfter);
                const requestedDelay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
                const delay = Math.min(30_000, Math.max(400 * (2 ** (attempt - 1)), requestedDelay || 0));
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }
    throw lastError
}

async function publishWorkbook() {
    if (busy.value || previewIsStale.value || !previewSettings.value || !parsed.value || !transfer.value) return
    if (!sourceDate.value) {
        error.value = '檔名未能解析版本日期，請先人工填寫'
        return
    }
    if (targetMode.value === 'existing' && !areaId.value) {
        error.value = '請選擇目標地點'
        return
    }
    busy.value = true
    error.value = ''
    success.value = ''
    const result = parsed.value
    const prepared = transfer.value
    const rebuild = rebuildAfterPublish.value || forcePhonologyRebuild.value
    let openDataError = ''
    try {
        const manifest = importManifest(previewSettings.value, result, prepared)
        if (!jobId.value || publishedJobId !== jobId.value) selectImportJob(manifest)
        const currentJobId = jobId.value
        if (publishedJobId !== currentJobId) {
            const createResponse = await adminApi.createCommonImport({ job_id: currentJobId, ...manifest })
            const received = new Set()
            if (createResponse.data.resumed !== false) {
                const receivedResponse = await adminApi.getCommonImport({ job: currentJobId })
                receivedResponse.data.chunks.forEach(chunk => received.add(chunk.chunk_no))
            }
            for (const chunk of prepared.chunks) {
                if (received.has(chunk.number)) continue
                progress.value = {
                    percent: Math.round(received.size / prepared.chunks.length * 80),
                    message: `正在上傳第 ${chunk.number + 1}/${transfer.value.chunks.length} 分塊`,
                }
                await uploadChunkWithRetry(createResponse.data.job.id, chunk)
                received.add(chunk.number)
            }
        }
        progress.value = { percent: 85, message: '正在原子發佈字表版本' }
        const publishResponse = await adminApi.publishCommonImport(currentJobId)
        const publication = publishResponse.data.publication
        publishedJobId = currentJobId
        success.value = `已發佈 r${publication.release_no || ''}：${publication.entry_count} 行、${publication.character_count} 字。`
        const openData = publication.open_data
        if (openData?.status === 'error') openDataError = openData.error
        if (openData?.status === 'committed') {
            if (openData.action === 'marked_non_cc') {
                success.value += ` 開放資料倉庫已標記保留所有權（${openData.commit}）。`
            } else {
                success.value += ` 開放資料倉庫已提交 ${openData.commit}（sheets/${openData.folder}）。`
            }
        } else if (openData?.status === 'unchanged') {
            success.value += ' 開放資料倉庫內容無變動。'
        }
        if (openData?.pushed) success.value += ' 已推送至遠端倉庫。'
        if (rebuild) {
            progress.value = { percent: 90, message: '正在重建音系表' }
            const source = publication.content_hash === prepared.contentHash &&
                publication.entry_count === result.rows.length && typeof publication.location_name === 'string'
                ? {
                    area: { id: publication.area_id, current_release_id: publication.release_id, name: publication.location_name },
                    entries: [...result.rows]
                        .sort((a, b) => a.display_order - b.display_order || a.row_no - b.row_no)
                        .map(({ chara, initial, nuclei, coda, tone, note }) => ({ chara, initial, nuclei, coda, tone, note })),
                }
                : null
            await rebuildLocationPhonology(publication.area_id, value => {
                progress.value = { percent: 90, message: value.message }
            }, currentJobId, source)
            success.value += ' 音系四表亦已重建。'
        }
        progress.value = { percent: 100, message: '全部完成' }
        await load()
        if (targetMode.value === 'existing') applySelectedArea(false)
        if (openDataError) error.value = openDataError
    } catch (caught) {
        error.value = caught.response?.data?.error || caught.message || '發佈失敗；可再次按下發佈續傳'
        if (openDataError) error.value += ` ${openDataError}`
    } finally {
        busy.value = false
    }
}

onMounted(load)
</script>

<template>
    <section class="space-y-5">
        <div class="border-l-4 border-accent bg-white/80 dark:bg-slate-800/80 p-4 shadow-[4px_4px_0_rgba(0,0,0,0.06)]">
            <h2 class="font-bold text-slate-800 dark:text-slate-100">整表導入</h2>
        </div>

        <p v-if="error" class="border-l-4 border-red-500 bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">{{ error }}</p>
        <p v-if="success" class="border-l-4 border-emerald-500 bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">{{ success }}</p>
        <div v-if="busy || progress.message" class="border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-800">
            <div class="mb-2 flex justify-between text-xs text-slate-500"><span>{{ progress.message }}</span><span>{{ progress.percent || 0 }}%</span></div>
            <div class="h-2 bg-slate-100 dark:bg-slate-900"><div class="h-full bg-accent transition-all" :style="{ width: `${progress.percent || 0}%` }"></div></div>
        </div>

        <div v-if="!loading" class="grid grid-cols-1 gap-5 xl:grid-cols-2">
            <form :inert="busy" class="space-y-4 border border-slate-200 bg-white/80 p-4 dark:border-slate-700 dark:bg-slate-800/80" @submit.prevent="parseWorkbook">
                <h3 class="border-l-4 border-accent pl-2 text-sm font-bold">1　檔案與地點</h3>
                <label class="flex items-center gap-2 border-2 border-slate-200 p-2 text-sm focus-within:border-accent dark:border-slate-700 dark:bg-slate-900"
                    :class="busy ? 'opacity-50' : 'cursor-pointer'">
                    <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                        :disabled="busy" class="sr-only" aria-label="選擇字表" @change="chooseFile" />
                    <span class="shrink-0 border px-2 py-1">選擇檔案</span>
                    <span class="truncate">{{ selectedFile?.name }}</span>
                </label>
                <p v-if="presetNotice" class="border-l-2 border-emerald-500 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-800 dark:bg-emerald-950/20 dark:text-emerald-300">
                    {{ presetNotice }}
                </p>

                <div class="flex gap-4 text-sm">
                    <label><input v-model="targetMode" type="radio" value="existing" /> 更新已有地點</label>
                    <label v-if="canCreateLocation"><input v-model="targetMode" type="radio" value="new" /> 新增地點</label>
                </div>
                <select v-if="targetMode === 'existing'" v-model="areaId" class="w-full border-2 border-slate-200 p-2 text-sm dark:border-slate-700 dark:bg-slate-900">
                    <option value="">請選擇目標地點／資料表</option>
                    <option v-for="area in locations" :key="area.id" :value="area.id">{{ areaName(area) }}（{{ area.sheetname }}）</option>
                </select>
                <div v-else class="grid grid-cols-2 gap-2">
                    <input v-model.trim="newArea.sheetname" required placeholder="舊表識別名（如 z_siuhing）" class="col-span-2 border p-2 text-sm dark:bg-slate-900" />
                    <input v-model.trim="newArea.first" placeholder="片區" class="border p-2 text-sm dark:bg-slate-900" />
                    <input v-model.trim="newArea.second" placeholder="城市" class="border p-2 text-sm dark:bg-slate-900" />
                    <input v-model.trim="newArea.third" placeholder="地點短名" class="border p-2 text-sm dark:bg-slate-900" />
                    <MultiColorPicker v-model="newArea.color" class="col-span-2" />
                    <input v-model.number="newArea.longitude" type="number" step="any" placeholder="經度" class="border p-2 text-sm dark:bg-slate-900" />
                    <input v-model.number="newArea.latitude" type="number" step="any" placeholder="緯度" class="border p-2 text-sm dark:bg-slate-900" />
                    <label class="col-span-2 grid gap-1 text-xs text-slate-500 dark:text-slate-400">
                        是否同意 CC BY-SA 4.0
                        <select v-model="newArea.cc_by_sa_4_0_consent" class="border p-2 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100">
                            <option :value="null">未登記</option>
                            <option :value="true">同意</option>
                            <option :value="false">不同意</option>
                        </select>
                    </label>
                </div>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <label class="text-xs text-slate-500">完整地點
                        <input v-model.trim="stable.detailed_name" class="mt-1 w-full border p-2 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100" />
                    </label>
                    <label class="text-xs text-slate-500">字表作者／署名
                        <input v-model.trim="stable.sheet_author" class="mt-1 w-full border p-2 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100" />
                    </label>
                    <label class="text-xs text-slate-500">版本日期
                        <input v-model="sourceDate" required type="date" class="mt-1 w-full border p-2 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100" />
                    </label>
                    <label class="text-xs text-slate-500">規則地點名
                        <input v-model.trim="config.localeName" required
                            class="mt-1 w-full border p-2 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100"
                            @focus="localeProfileBeforeEdit = config.localeName" @change="syncEditedRuleLocale" />
                    </label>
                    <label v-if="targetMode === 'existing'" class="text-xs text-slate-500 sm:col-span-2">
                        是否同意 CC BY-SA 4.0（開放資料倉庫）
                        <span v-if="!canEditCcConsent" class="ml-1 text-slate-400">（僅管理員可變更）</span>
                        <select v-model="stable.cc_by_sa_4_0_consent" :disabled="!canEditCcConsent"
                            class="mt-1 w-full border p-2 text-sm text-slate-800 disabled:opacity-60 dark:bg-slate-900 dark:text-slate-100">
                            <option :value="null">未登記</option>
                            <option :value="true">同意</option>
                            <option :value="false">不同意</option>
                        </select>
                    </label>
                </div>
                <div class="border p-3 text-xs dark:border-slate-700">
                    <div class="flex items-center justify-between gap-2">
                        <label class="font-bold">
                            啟用規則組
                            <span v-if="config.ignoreNormalization" class="ml-1 font-normal text-slate-400">（無視正則化時不套用）</span>
                        </label>
                        <button type="button" class="border px-2 py-1 text-slate-500 hover:border-accent hover:text-accent" @click="resetRuleProfiles">
                            恢復預設
                        </button>
                    </div>
                    <div class="mt-2 space-y-1">
                        <div v-for="(profile, index) in config.ruleProfiles" :key="`${profile}-${index}`" draggable="true"
                            class="flex items-center gap-1 border bg-slate-50 px-2 py-1 dark:border-slate-700 dark:bg-slate-900"
                            @dragstart="dragRuleProfileIndex = index" @dragover.prevent @drop="dropRuleProfile(index)">
                            <span class="cursor-grab text-slate-400">⠿</span>
                            <span class="min-w-0 flex-1 truncate font-mono">{{ profile }}</span>
                            <span v-if="index === 0" class="text-[10px] text-accent">主</span>
                            <button type="button" :disabled="index === 0" @click="moveRuleProfile(index, -1)">↑</button>
                            <button type="button" :disabled="index === config.ruleProfiles.length - 1" @click="moveRuleProfile(index, 1)">↓</button>
                            <button type="button" class="text-red-500" @click="config.ruleProfiles.splice(index, 1)">×</button>
                        </div>
                        <p v-if="!config.ruleProfiles.length" class="border border-dashed p-2 text-center text-red-500">尚未選擇規則組</p>
                    </div>
                    <div class="mt-2 flex">
                        <select v-model="ruleProfileToAdd" class="min-w-0 flex-1 border p-1 dark:border-slate-700 dark:bg-slate-900">
                            <option value="">選擇規則組</option>
                            <option v-for="profile in availableRuleProfiles.filter(item => !config.ruleProfiles.includes(item))"
                                :key="profile" :value="profile">{{ profile }}</option>
                        </select>
                        <button type="button" class="border border-l-0 px-2" @click="addRuleProfile">加入</button>
                    </div>
                    <p class="mt-2 text-slate-400">此列表及順序會隨本次導入配置保存。</p>
                </div>

                <h3 class="border-l-4 border-accent pl-2 text-sm font-bold">2　Excel 欄位</h3>
                <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <label class="text-xs text-slate-500">工作表<input v-model.trim="config.sheetName" placeholder="留空則自動選擇主表" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">字頭<input v-model.trim="config.charColumn" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">J++<input v-model.trim="config.pronColumns" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">次音<input v-model.trim="config.secondaryPronColumns" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">IPA<input v-model.trim="config.ipaColumns" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">釋義<input v-model.trim="config.meaningColumns" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">首個資料行<input v-model.number="config.startRow" min="2" type="number" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                    <label class="text-xs text-slate-500">又音分隔符<input v-model="config.separator" maxlength="4" class="mt-1 w-full border p-2 text-sm dark:bg-slate-900" /></label>
                </div>
                <div class="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                    <label class="flex items-center gap-2">簡繁策略
                        <select v-model="config.s2tMode" class="border p-1 dark:bg-slate-900">
                            <option value="legacy">舊版自動簡轉繁</option>
                            <option value="off">不轉換</option>
                        </select>
                    </label>
                    <label><input v-model="config.keepS2tCollision" type="checkbox" :disabled="config.s2tMode !== 'legacy'" /> 簡轉繁碰撞時保留簡體</label>
                    <label><input v-model="config.convertMeanings" type="checkbox" /> 釋義轉繁體</label>
                    <label><input v-model="config.removeRedundantMeaning" type="checkbox" /> 單音字刪除釋義</label>
                    <label><input v-model="config.sortPronunciations" type="checkbox" /> 讀音排序</label>
                    <label><input v-model="config.ignoreNormalization" type="checkbox" /> 無視正則化</label>
                </div>
                <button :disabled="busy || !selectedFile" class="w-full bg-accent px-4 py-2 text-sm font-bold text-white disabled:opacity-40">解析並預覽</button>
            </form>

            <div class="space-y-4">
                <div class="border border-slate-200 bg-white/80 p-4 dark:border-slate-700 dark:bg-slate-800/80">
                    <h3 class="border-l-4 border-accent pl-2 text-sm font-bold">3　驗證結果</h3>
                    <p v-if="!parsed" class="py-10 text-center text-sm text-slate-400">尚未解析字表</p>
                    <template v-else>
                        <dl class="mt-4 grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
                            <div class="border p-2"><dt class="text-xs text-slate-400">有效行</dt><dd class="font-bold">{{ parsed.stats.entry_count }}</dd></div>
                            <div class="border p-2"><dt class="text-xs text-slate-400">字數</dt><dd class="font-bold">{{ parsed.stats.character_count }}</dd></div>
                            <div class="border p-2"><dt class="text-xs text-slate-400">音節數</dt><dd class="font-bold">{{ parsed.stats.syllable_count }}</dd></div>
                            <div class="border p-2"><dt class="text-xs text-slate-400">不帶調音節</dt><dd class="font-bold">{{ parsed.stats.toneless_syllable_count }}</dd></div>
                            <div class="border p-2"><dt class="text-xs text-slate-400">略過行</dt><dd class="font-bold">{{ parsed.stats.skipped_row_count }}</dd></div>
                            <div class="border p-2"><dt class="text-xs text-slate-400">上傳分塊</dt><dd class="font-bold">{{ transfer?.chunks.length || '…' }}</dd></div>
                        </dl>
                        <p v-if="!parsed.rows.length" class="mt-3 text-sm text-slate-500">沒有可發佈的讀音</p>
                        <div v-if="parsed.rows.length" class="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                            <input v-model="validationQuery" type="search" placeholder="輸入漢字篩選驗證條目"
                                class="min-w-0 flex-1 border-2 border-slate-200 p-2 text-sm outline-none focus:border-accent dark:border-slate-700 dark:bg-slate-900" />
                            <span class="text-xs text-slate-400">
                                <template v-if="validationQuery.trim()">找到 {{ validationPreview.total }} 行<span v-if="validationPreview.total > validationPreview.limit">，顯示前 {{ validationPreview.limit }} 行</span></template>
                                <template v-else>顯示前 {{ Math.min(validationPreview.total, validationPreview.limit) }}／{{ validationPreview.total }} 行</template>
                            </span>
                        </div>
                        <div v-if="parsed.rows.length" class="mt-3 max-h-72 overflow-auto border">
                            <table class="w-full min-w-[720px] text-xs">
                                <thead class="sticky top-0 bg-slate-100 dark:bg-slate-900"><tr><th class="p-2">字</th><th>J++</th><th>IPA</th><th>釋義</th><th>Excel 行</th></tr></thead>
                                <tbody>
                                    <tr v-for="row in validationPreview.rows" :key="row.row_no" class="border-t"><td class="p-2 text-center text-base">{{ row.chara }}</td><td>{{ row.initial }}{{ row.nuclei }}{{ row.coda }}{{ row.tone }}</td><td>{{ row.ipa }}</td><td>{{ row.note }}</td><td>{{ row.source_row }}</td></tr>
                                    <tr v-if="!validationPreview.rows.length"><td colspan="5" class="p-8 text-center text-slate-400">沒有符合的漢字</td></tr>
                                </tbody>
                            </table>
                        </div>
                    </template>
                </div>
                <div class="border border-slate-200 bg-white/80 p-4 dark:border-slate-700 dark:bg-slate-800/80">
                    <label class="mb-3 block text-sm">
                        <input v-model="rebuildAfterPublish" type="checkbox" :disabled="busy || forcePhonologyRebuild" />
                        發佈成功後立即重建音系<span v-if="forcePhonologyRebuild" class="ml-1 text-xs text-slate-400">（編纂者固定啟用）</span>
                    </label>
                    <button :disabled="busy || previewIsStale || !transfer" @click="publishWorkbook"
                        class="w-full bg-slate-900 px-4 py-3 text-sm font-bold text-white hover:bg-accent disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-accent dark:hover:text-white">
                        斷點上傳並發佈
                    </button>
                    <p class="mt-2 text-xs text-slate-400">{{ previewIsStale ? '請重新解析' : '支持續傳' }}</p>
                </div>
                <div v-if="conversionOutput" class="border border-slate-200 bg-white/80 p-4 dark:border-slate-700 dark:bg-slate-800/80">
                    <h3 id="common-import-conversion-output" class="border-l-4 border-accent pl-2 text-sm font-bold">轉換輸出（{{ parsed.diagnostics.length }}）</h3>
                    <pre tabindex="0" aria-labelledby="common-import-conversion-output"
                        class="mt-3 max-h-[32rem] overflow-auto whitespace-pre border border-slate-200 p-3 text-xs leading-relaxed dark:border-slate-700">{{ conversionOutput }}</pre>
                </div>
            </div>
        </div>
    </section>
</template>
