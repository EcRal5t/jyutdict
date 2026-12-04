const encoder = new TextEncoder()

export function canonicalRowsNdjson(rows) {
    return `${rows.map(row => JSON.stringify({
        row_no: Number(row.row_no),
        display_order: Number(row.display_order),
        chara: String(row.chara),
        initial: String(row.initial),
        nuclei: String(row.nuclei),
        coda: String(row.coda),
        tone: String(row.tone),
        ipa: String(row.ipa),
        note: String(row.note),
        alt_group: row.alt_group == null ? null : Number(row.alt_group),
        source_row: row.source_row == null ? null : Number(row.source_row),
    })).join('\n')}\n`
}

export async function sha256Hex(value) {
    const data = typeof value === 'string' ? encoder.encode(value) : value
    const buffer = data instanceof Blob ? await data.arrayBuffer() :
        (data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
    const digest = await crypto.subtle.digest('SHA-256', buffer)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function gzipBytes(bytes) {
    if (typeof CompressionStream === 'undefined') {
        throw new Error('目前瀏覽器不支援 CompressionStream，請改用最新版本的 Chrome、Edge 或 Firefox')
    }
    const stream = new Blob([bytes]).stream()
        .pipeThrough(new CompressionStream('gzip'))
    return new Blob([await new Response(stream).arrayBuffer()], { type: 'application/gzip' })
}

export async function prepareImportTransfer(rows, chunkRows = 750, maxCompressedBytes = 1048576, maxUncompressedBytes = 4194304) {
    const ndjson = encoder.encode(canonicalRowsNdjson(rows))
    const contentHash = await sha256Hex(ndjson)
    const chunks = []
    async function appendChunk(rowsInChunk) {
        const bytes = rowsInChunk === rows ? ndjson : encoder.encode(canonicalRowsNdjson(rowsInChunk))
        const payload = bytes.byteLength <= maxUncompressedBytes ? await gzipBytes(bytes) : null
        if ((!payload || payload.size > maxCompressedBytes) && rowsInChunk.length > 1) {
            const middle = Math.ceil(rowsInChunk.length / 2)
            await appendChunk(rowsInChunk.slice(0, middle))
            await appendChunk(rowsInChunk.slice(middle))
            return
        }
        if (!payload || payload.size > maxCompressedBytes) {
            throw new Error(`第 ${rowsInChunk[0].source_row || rowsInChunk[0].row_no} 行壓縮${payload ? '後' : '前'}超過分塊上限`)
        }
        chunks.push({
            number: chunks.length,
            rowCount: rowsInChunk.length,
            payload,
            hash: await sha256Hex(payload),
        })
    }
    for (let start = 0; start < rows.length; start += chunkRows) {
        await appendChunk(rows.length <= chunkRows ? rows : rows.slice(start, start + chunkRows))
    }
    return { contentHash, chunks, uncompressedBytes: ndjson.byteLength }
}

export async function prepareJsonGzip(payload) {
    const bytes = encoder.encode(JSON.stringify(payload))
    return {
        payload: await gzipBytes(bytes),
        hash: await sha256Hex(bytes),
        uncompressedBytes: bytes.byteLength,
    }
}
