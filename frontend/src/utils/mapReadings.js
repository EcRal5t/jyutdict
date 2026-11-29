import { Jyutping } from '@/utils/jyutping.js';

/**
 * 拆分單個粵拼為前端統一的三段結構：{ raw, ini, fin, ton, ipa }
 * 前端不再區分韻核與韻尾，統一合併為 fin（韻母）。
 */
export function splitReadingSegments(rawJpp, rawIpa = '') {
    const raw = String(rawJpp || '').trim();
    const ipa = String(rawIpa || '').trim();
    if (!raw) {
        return { raw: '', ini: '', fin: '', ton: '', ipa };
    }
    const parsed = Jyutping.parse(raw);
    if (parsed) {
        return {
            raw,
            ini: parsed.initial || '',
            fin: `${parsed.nuclei || ''}${parsed.coda || ''}`,
            ton: parsed.tone || '',
            ipa,
        };
    }
    // 兜底：若出現非標準記音，盡量剝離尾部調號
    const m = raw.match(/^(.*?)([0-9]?[0-9*][0-9*']?)$/);
    return {
        raw,
        ini: '',
        fin: m ? m[1] : raw,
        ton: m ? m[2] : '',
        ipa,
    };
}

/**
 * 復用 AreaTable.vue 的又音組（alt_group）邏輯解析單地點全部讀音與義項。
 * 同一 alt_group 非空組內的讀音歸為同行又音（以 · 連接），不同組或 null 獨立成行。
 */
export function normalizeLocationSenses(loc) {
    const jpps = loc?.['粵拼'] || [];
    const ipas = loc?.['IPA'] || [];
    const notes = loc?.['注釋'] || [];
    const altGroups = loc?.['又音組'] || [];

    const senseMap = new Map();
    const nullGroupProns = [];

    for (let i = 0; i < jpps.length; i++) {
        const rawJpp = jpps[i] || '';
        if (!rawJpp) continue;
        const rawIpa = ipas[i] || '';
        const note = notes[i] || '';
        const altGroup = altGroups[i];
        const pronObj = splitReadingSegments(rawJpp, rawIpa);

        if (altGroup !== null && altGroup !== undefined) {
            const key = String(altGroup);
            if (!senseMap.has(key)) {
                senseMap.set(key, { prons: [], note, isAltPron: false });
            }
            const group = senseMap.get(key);
            group.prons.push(pronObj);
            if (group.prons.length > 1) group.isAltPron = true;
            if (!group.note && note) group.note = note;
        } else {
            nullGroupProns.push({
                prons: [pronObj],
                note,
                isAltPron: false,
            });
        }
    }

    const senses = [];
    senseMap.forEach((s) => senses.push(s));
    nullGroupProns.forEach((s) => senses.push(s));
    return senses;
}

/**
 * 地點展示全名（如「台山·大江」或「廣州」）
 */
export function formatLocationLabel(loc) {
    const city = String(loc?.city || '').trim();
    const district = String(loc?.district || '').trim();
    if (city && district) return `${city}·${district}`;
    return city || district || `地點 #${loc?.id ?? ''}`;
}
