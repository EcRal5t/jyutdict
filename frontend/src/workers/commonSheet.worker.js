import * as XLSX from 'xlsx'
import { columnSpecToIndexes, convertGrid } from '@/utils/commonConverter.js'

const postProgress = (requestId, phase, percent, message) => {
    self.postMessage({ type: 'progress', requestId, phase, percent, message })
}

function getDenseCell(sheet, row, column) {
    if (Array.isArray(sheet['!data'])) return sheet['!data'][row]?.[column]
    return sheet[XLSX.utils.encode_cell({ r: row, c: column })]
}

function getSheetInfo(workbook, name) {
    const reference = workbook.Sheets[name]?.['!ref']
    if (!reference) return { name, rowCount: 0, columnCount: 0 }
    const range = XLSX.utils.decode_range(reference)
    return {
        name,
        rowCount: range.e.r + 1,
        columnCount: range.e.c + 1,
    }
}

function selectSheet(workbook, requested) {
    if (requested && workbook.SheetNames.includes(requested)) {
        return { name: requested, warning: '' }
    }

    const sheets = workbook.SheetNames.map(name => getSheetInfo(workbook, name))
    const conventionalName = ['主表', '字表', '審音表', '审音表']
        .find(name => workbook.SheetNames.includes(name))
    const largest = [...sheets].sort((left, right) =>
        right.rowCount * right.columnCount - left.rowCount * left.columnCount
    )[0]
    const name = conventionalName || largest?.name || workbook.SheetNames[0]
    return {
        name,
        warning: requested
            ? `找不到工作表「${requested}」，已改用「${name}」`
            : workbook.SheetNames.length > 1
                ? `未指定工作表，已自動選擇「${name}」`
                : '',
    }
}

function readWorkbook(buffer, config, requestId) {
    postProgress(requestId, 'workbook', 5, '正在讀取活頁簿')
    const workbook = XLSX.read(buffer, {
        type: 'array',
        dense: true,
        cellFormula: true,
        sheetStubs: true,
        cellNF: false,
        cellText: false,
        cellDates: false,
    })
    if (!workbook.SheetNames.length) throw new Error('活頁簿沒有工作表')
    const requested = String(config.sheetName || '').trim()
    const selection = selectSheet(workbook, requested)
    const sheetName = selection.name
    const sheet = workbook.Sheets[sheetName]
    if (!sheet?.['!ref']) throw new Error(`工作表「${sheetName}」沒有資料`)
    const range = XLSX.utils.decode_range(sheet['!ref'])
    const rowCount = range.e.r + 1
    const columnCount = range.e.c + 1
    if (rowCount > 100001) throw new Error(`工作表共有 ${rowCount - 1} 行，超過 100000 行上限`)
    if (columnCount > 256) throw new Error(`工作表共有 ${columnCount} 欄，超過 256 欄上限`)

    const mappedColumns = uniqueColumns(config)
    if (!mappedColumns.length || mappedColumns.some(column => column < 0 || column >= 256)) {
        throw new Error('欄位設定必須使用 A 至 IV 範圍內的 Excel 欄名')
    }
    const startRow = Math.max(2, Number(config.startRow || 2)) - 1
    const diagnostics = []
    postProgress(requestId, 'workbook', 25, `正在抽取「${sheetName}」`)
    const rows = Array.from({ length: rowCount }, (_, row) => {
        const values = []
        if (row < startRow) return values
        let invalidRow = false
        for (const column of mappedColumns) {
            const cell = getDenseCell(sheet, row, column)
            const issue = cell?.f && cell.v == null ? '公式缺少快取值'
                : cell?.t === 'e' ? '儲存格含錯誤值' : ''
            if (issue) {
                const address = XLSX.utils.encode_cell({ r: row, c: column })
                diagnostics.push({ row: row + 1, message: `${address} ${issue}；已略過` })
                invalidRow = true
            }
            values[column] = cell?.v == null ? '' : String(cell.v)
        }
        return invalidRow ? [] : values
    })
    return {
        rows,
        sheetName,
        sheetNames: workbook.SheetNames,
        diagnostics,
        warning: selection.warning,
    }
}

function uniqueColumns(config) {
    return [...new Set([
        ...columnSpecToIndexes(config.charColumn),
        ...columnSpecToIndexes(config.pronColumns),
        ...columnSpecToIndexes(config.secondaryPronColumns),
        ...columnSpecToIndexes(config.meaningColumns),
        ...columnSpecToIndexes(config.ipaColumns),
    ])]
}

self.onmessage = event => {
    const { type, requestId } = event.data || {}
    try {
        if (type === 'parse-workbook') {
            const { buffer, config, ruleBundle } = event.data
            const workbook = readWorkbook(buffer, config, requestId)
            postProgress(requestId, 'convert', 40, '正在套用讀音與轉寫規則')
            const converted = convertGrid(workbook.rows, {
                ...config,
                sheetName: workbook.sheetName,
            }, ruleBundle)
            const diagnostics = [...workbook.diagnostics, ...converted.diagnostics].sort((a, b) => a.row - b.row)
            if (workbook.warning) diagnostics.unshift({ row: 0, message: workbook.warning })
            postProgress(requestId, 'convert', 100, '轉換完成')
            self.postMessage({
                type: 'result',
                requestId,
                result: {
                    ...converted,
                    diagnostics,
                    sourceSheet: workbook.sheetName,
                    sheetNames: workbook.sheetNames,
                },
            })
            return
        }
        throw new Error('未知的背景工作')
    } catch (error) {
        self.postMessage({
            type: 'error',
            requestId,
            error: error?.message || String(error),
        })
    }
}
