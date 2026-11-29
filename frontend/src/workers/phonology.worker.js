import { buildPhonologyPayload } from '@/utils/phonologyBuilder.js'

self.onmessage = ({ data: { requestId, entries, middleChinese, area } }) => {
    const progress = (percent, message) => self.postMessage({ type: 'progress', requestId, phase: 'phonology', percent, message })
    try {
        progress(10, '正在配對中古音地位')
        const result = buildPhonologyPayload(entries, middleChinese, area)
        progress(100, '四張音系表已生成')
        self.postMessage({ type: 'result', requestId, result })
    } catch (error) {
        self.postMessage({ type: 'error', requestId, error: error?.message || String(error) })
    }
}
