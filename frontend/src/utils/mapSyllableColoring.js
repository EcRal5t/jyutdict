import { normalizeLocationSenses } from '@/utils/mapReadings.js';
import { isValidGeoLocation } from '@/utils/detailMapProjection.js';
import { getContrastTextColor, parseAreaColors } from '@/utils/areaColor.js';

/**
 * 泛粵礦石學術色盤（前 8 高頻類別優先使用，兼顧色覺辨識度與典籍質感）
 */
const MINERAL_HUES = [
    { name: '朱砂', h: 6, s: 70 },
    { name: '石青', h: 207, s: 64 },
    { name: '松柏', h: 155, s: 50 },
    { name: '藤黃', h: 37, s: 72 },
    { name: '紫檀', h: 282, s: 42 },
    { name: '碧玉', h: 182, s: 60 },
    { name: '赤褐', h: 17, s: 48 },
    { name: '靛青', h: 234, s: 46 },
];

function hslToHex(h, s, l) {
    const hue = ((h % 360) + 360) % 360;
    const sat = Math.max(0, Math.min(100, s)) / 100;
    const lig = Math.max(0, Math.min(100, l)) / 100;
    const k = (n) => (n + hue / 30) % 12;
    const a = sat * Math.min(lig, 1 - lig);
    const f = (n) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const toHex = (v) => Math.round(v * 255).toString(16).padStart(2, '0');
    return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`.toUpperCase();
}

function getRelativeLuminance(hex) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(hexA, hexB) {
    const la = getRelativeLuminance(hexA);
    const lb = getRelativeLuminance(hexB);
    const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
    return (hi + 0.05) / (lo + 0.05);
}

/**
 * 參考 Android ColorUtil.ithColorInHsv 對向跳色序號，確保前幾高頻組分居色相環兩端
 */
function pickHueAndSat(colorId, colorCount) {
    if (colorId <= MINERAL_HUES.length && colorCount <= MINERAL_HUES.length) {
        return MINERAL_HUES[colorId - 1];
    }
    const max = Math.max(colorCount, 1);
    const slot =
        Math.floor(colorId / 2 + 1) +
        (colorId % 2 === 0 ? Math.floor(max / 2 - 0.5) : 0) -
        1;
    const h = (slot * 360) / max + 6;
    return { h, s: 64 };
}

/**
 * 根據 colorId (1..colorCount) 生成感知均勻的亮/暗雙主題色樣
 * 保證柔底深字模式對比度 >= 5.5，純前景色模式對比度 >= 4.5
 */
export function buildSyllableSwatch(colorId, colorCount, isDark) {
    if (!colorId || colorId <= 0) {
        return isDark
            ? {
                  softBg: '#253042',
                  softText: '#CBD5E1',
                  softBorder: '#475569',
                  fgBg: '#1E293B',
                  fgText: '#94A3B8',
                  fgBorder: '#475569',
                  dotColor: '#64748B',
              }
            : {
                  softBg: '#EFECE4',
                  softText: '#475569',
                  softBorder: '#C8C3B6',
                  fgBg: '#FCFBF7',
                  fgText: '#64748B',
                  fgBorder: '#CBD5E1',
                  dotColor: '#94A3B8',
              };
    }

    const { h, s } = pickHueAndSat(colorId, colorCount);

    if (isDark) {
        const softBg = hslToHex(h, Math.min(54, s * 0.74), 24);
        let textL = 84;
        let softText = hslToHex(h, Math.min(82, s * 1.05), textL);
        while (contrastRatio(softText, softBg) < 5.8 && textL < 96) {
            textL += 2;
            softText = hslToHex(h, Math.min(82, s * 1.05), textL);
        }
        const softBorder = hslToHex(h, Math.min(62, s * 0.85), 44);

        const fgBg = '#1E293B';
        let fgL = 74;
        let fgText = hslToHex(h, Math.min(86, s + 10), fgL);
        while (contrastRatio(fgText, fgBg) < 5.0 && fgL < 95) {
            fgL += 2;
            fgText = hslToHex(h, Math.min(86, s + 10), fgL);
        }

        return {
            softBg,
            softText,
            softBorder,
            fgBg,
            fgText,
            fgBorder: hslToHex(h, 45, 38),
            dotColor: hslToHex(h, Math.min(84, s + 8), 58),
        };
    }

    // 亮色模式：溫潤滿鋪柔底 + 高對比深字 + 同色系細框
    const softBg = hslToHex(h, Math.min(68, s * 0.92), 90);
    let textL = 28;
    let softText = hslToHex(h, Math.min(86, s + 10), textL);
    while (contrastRatio(softText, softBg) < 5.8 && textL > 14) {
        textL -= 2;
        softText = hslToHex(h, Math.min(86, s + 10), textL);
    }
    const softBorder = hslToHex(h, Math.min(62, s * 0.85), 69);

    const fgBg = '#FCFBF7';
    let fgL = 35;
    let fgText = hslToHex(h, Math.min(88, s + 12), fgL);
    while (contrastRatio(fgText, fgBg) < 5.0 && fgL > 16) {
        fgL -= 2;
        fgText = hslToHex(h, Math.min(88, s + 12), fgL);
    }

    return {
        softBg,
        softText,
        softBorder,
        fgBg,
        fgText,
        fgBorder: '#CBD5E1',
        dotColor: hslToHex(h, Math.min(84, s + 10), 46),
    };
}

function buildCompareKey(pron, dims) {
    return `${dims.ini ? pron.ini : ''}|${dims.fin ? pron.fin : ''}|${dims.ton ? pron.ton : ''}`;
}

function formatDimensionKeyLabel(key, dims) {
    const [i, f, t] = key.split('|');
    const parts = [];
    if (dims.ini) parts.push(i ? `${i}-` : '∅-');
    if (dims.fin) parts.push(f ? (dims.ini ? f : `-${f}`) : '∅');
    if (dims.ton) parts.push(t ? (dims.ini || dims.fin ? t : `${t}調`) : '無調');
    if (dims.ini && dims.fin && dims.ton) {
        return `${i}${f}${t}`;
    }
    if (dims.ini && dims.fin) return `${i || '∅'}${f}`;
    if (dims.fin && dims.ton) return `-${f}${t}`;
    return parts.join(' ');
}

/**
 * 單字各地同音著色引擎（移植並強化 Android GeneralCharacterManager.coloring）
 * 僅在地理有效點（非 0,0 歷史音）中配對；僅覆蓋 >= 2 個地點的特徵分配色號，孤音保持 coloring=0。
 */
export function computeInnerColoring(locations, dims = { ini: false, fin: false, ton: false }, isDark = false) {
    const active = Boolean(dims.ini || dims.fin || dims.ton);
    const geoLocations = (locations || []).filter(isValidGeoLocation);

    if (!active) {
        return {
            active: false,
            mode: 'area',
            colorCount: 0,
            byLocationId: new Map(),
            legendItems: [],
            singletonCount: 0,
        };
    }

    // 1. 收集每個比對鍵覆蓋的不重複地點 ID 集合
    const keyToLocIds = new Map();
    const locSensesMap = new Map();

    for (const loc of geoLocations) {
        const senses = normalizeLocationSenses(loc);
        locSensesMap.set(loc.id, senses);
        for (const sense of senses) {
            for (const pron of sense.prons) {
                const key = buildCompareKey(pron, dims);
                if (!keyToLocIds.has(key)) keyToLocIds.set(key, new Set());
                keyToLocIds.get(key).add(loc.id);
            }
        }
    }

    // 2. 過濾出覆蓋 >= 2 地點的同音組，按地點數降序分配色號 1..N
    const matchedKeys = [...keyToLocIds.entries()]
        .filter(([, idSet]) => idSet.size >= 2)
        .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));

    const colorCount = matchedKeys.length;
    const keyToColorId = new Map();
    const legendItems = [];

    matchedKeys.forEach(([key, idSet], idx) => {
        const colorId = idx + 1;
        keyToColorId.set(key, colorId);
        const swatch = buildSyllableSwatch(colorId, colorCount, isDark);
        legendItems.push({
            id: `syl:${key}`,
            colorId,
            key,
            label: formatDimensionKeyLabel(key, dims),
            count: idSet.size,
            ratio: geoLocations.length ? idSet.size / geoLocations.length : 0,
            swatch,
            locationIds: idSet,
        });
    });

    const singletonLocIds = new Set();
    const byLocationId = new Map();

    for (const loc of geoLocations) {
        const senses = locSensesMap.get(loc.id) || [];
        const dotColors = [];
        const seenDot = new Set();
        const filterKeys = new Set();
        let hasSingleton = false;

        const coloredSenses = senses.map((sense) => ({
            ...sense,
            prons: sense.prons.map((pron) => {
                const key = buildCompareKey(pron, dims);
                const colorId = keyToColorId.get(key) || 0;
                const swatch = buildSyllableSwatch(colorId, colorCount, isDark);
                if (colorId > 0) {
                    filterKeys.add(`syl:${key}`);
                    if (!seenDot.has(swatch.dotColor)) {
                        seenDot.add(swatch.dotColor);
                        dotColors.push(swatch.dotColor);
                    }
                } else {
                    hasSingleton = true;
                }
                return { ...pron, key, colorId, swatch };
            }),
        }));

        if (hasSingleton && dotColors.length === 0) {
            singletonLocIds.add(loc.id);
            filterKeys.add('syl:__singleton__');
        }

        const neutralSwatch = buildSyllableSwatch(0, colorCount, isDark);
        byLocationId.set(loc.id, {
            senses: coloredSenses,
            dotColors: dotColors.length ? dotColors : [neutralSwatch.dotColor],
            filterKeys,
            isSingletonOnly: dotColors.length === 0,
        });
    }

    if (singletonLocIds.size > 0) {
        legendItems.push({
            id: 'syl:__singleton__',
            colorId: 0,
            key: '__singleton__',
            label: '孤音（僅此地）',
            count: singletonLocIds.size,
            ratio: geoLocations.length ? singletonLocIds.size / geoLocations.length : 0,
            swatch: buildSyllableSwatch(0, colorCount, isDark),
            locationIds: singletonLocIds,
            isSingleton: true,
        });
    }

    return {
        active: true,
        mode: 'syllable',
        colorCount,
        byLocationId,
        legendItems,
        singletonCount: singletonLocIds.size,
    };
}

function setsEqual(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
}

function setsIntersect(a, b) {
    for (const v of a) if (b.has(v)) return true;
    return false;
}

function formatReadingsSummary(senses) {
    if (!senses || senses.length === 0) return '—';
    return senses
        .map((s) => s.prons.map((p) => p.raw).join('·'))
        .join(' / ');
}

function buildCrossSemanticSwatch(kind, isDark, extraId = 1, extraCount = 4) {
    const fixed = {
        exact: isDark
            ? { softBg: '#16382B', softText: '#6EE7B7', softBorder: '#2D6A4F', dotColor: '#34D399' }
            : { softBg: '#DCFCE7', softText: '#166534', softBorder: '#86EFAC', dotColor: '#2B7F5C' },
        partial: isDark
            ? { softBg: '#3D2B10', softText: '#FCD34D', softBorder: '#92600A', dotColor: '#FBBF24' }
            : { softBg: '#FEF3C7', softText: '#92400E', softBorder: '#FCD34D', dotColor: '#C4831D' },
        distinct: isDark
            ? { softBg: '#421A18', softText: '#FCA5A5', softBorder: '#992D26', dotColor: '#F87171' }
            : { softBg: '#FEE2E2', softText: '#991B1B', softBorder: '#FCA5A5', dotColor: '#C83222' },
        muted: buildSyllableSwatch(0, 1, isDark),
    };
    if (fixed[kind]) return fixed[kind];
    return buildSyllableSwatch(extraId, extraCount, isDark);
}

/**
 * 跨字同城分混對比引擎
 * 支持雙字對比（完全同音/部分重疊/完全異音/僅收單字）及 3+ 字等價類分混簽名對比。
 */
export function computeCrossCharColoring(entries, selectedCharas, dims = { ini: true, fin: true, ton: true }, isDark = false) {
    const effectiveDims = dims.ini || dims.fin || dims.ton ? dims : { ini: true, fin: true, ton: true };
    const compareFullSyllables = effectiveDims.ini && effectiveDims.fin && effectiveDims.ton;
    const selectedEntries = selectedCharas
        .map((ch) => (entries || []).find((e) => e.chara === ch))
        .filter(Boolean);

    if (selectedEntries.length < 2) {
        return {
            active: false,
            locations: [],
            byLocationId: new Map(),
            legendItems: [],
        };
    }

    const locMetaMap = new Map();
    const charLocMap = new Map();

    for (const entry of selectedEntries) {
        const m = new Map();
        charLocMap.set(entry.chara, m);
        for (const loc of entry.location || []) {
            if (!isValidGeoLocation(loc)) continue;
            if (!locMetaMap.has(loc.id)) {
                locMetaMap.set(loc.id, loc);
            }
            const senses = normalizeLocationSenses(loc);
            const keySet = new Set();
            for (const s of senses) {
                for (const p of s.prons) {
                    keySet.add(buildCompareKey(p, effectiveDims));
                }
            }
            m.set(loc.id, { senses, keySet, summary: formatReadingsSummary(senses) });
        }
    }

    const allGeoLocations = [...locMetaMap.values()];
    const byLocationId = new Map();
    const categoryStats = new Map();

    if (selectedEntries.length === 2) {
        const [charA, charB] = selectedEntries.map((e) => e.chara);
        const mapA = charLocMap.get(charA);
        const mapB = charLocMap.get(charB);

        for (const loc of allGeoLocations) {
            const recA = mapA.get(loc.id);
            const recB = mapB.get(loc.id);

            let catId, catLabel, kind, lines, priority;
            if (recA && recB) {
                if (setsEqual(recA.keySet, recB.keySet)) {
                    catId = 'cross:exact';
                    catLabel = compareFullSyllables ? `完全同音（${charA}=${charB}）` : '所選維度一致';
                    kind = 'exact';
                    priority = 1;
                    lines = recA.summary === recB.summary
                        ? [`${charA}=${charB} ${recA.summary}`]
                        : [`${charA} ${recA.summary}`, `${charB} ${recB.summary}`];
                } else if (setsIntersect(recA.keySet, recB.keySet)) {
                    catId = 'cross:partial';
                    catLabel = `部分重疊（${charA}≈${charB}）`;
                    kind = 'partial';
                    priority = 2;
                    lines = [`${charA} ${recA.summary}`, `${charB} ${recB.summary}`];
                } else {
                    catId = 'cross:distinct';
                    catLabel = compareFullSyllables ? `完全異音（${charA}≠${charB}）` : '所選維度全異';
                    kind = 'distinct';
                    priority = 3;
                    lines = [`${charA} ${recA.summary}`, `${charB} ${recB.summary}`];
                }
            } else if (recA) {
                catId = `cross:only_${charA}`;
                catLabel = `僅「${charA}」有記音`;
                kind = 'muted';
                priority = 4;
                lines = [`${charA} ${recA.summary}`];
            } else {
                catId = `cross:only_${charB}`;
                catLabel = `僅「${charB}」有記音`;
                kind = 'muted';
                priority = 5;
                lines = [`${charB} ${recB.summary}`];
            }

            const swatch = buildCrossSemanticSwatch(kind, isDark);
            if (!categoryStats.has(catId)) {
                categoryStats.set(catId, {
                    id: catId,
                    label: catLabel,
                    kind,
                    priority,
                    swatch,
                    locationIds: new Set(),
                });
            }
            categoryStats.get(catId).locationIds.add(loc.id);

            byLocationId.set(loc.id, {
                categoryId: catId,
                categoryLabel: catLabel,
                swatch,
                dotColors: [swatch.dotColor],
                lines,
                perChar: [
                    { chara: charA, summary: recA?.summary || '未收錄', senses: recA?.senses || [] },
                    { chara: charB, summary: recB?.summary || '未收錄', senses: recB?.senses || [] },
                ],
                filterKeys: new Set([catId]),
            });
        }
    } else {
        const charas = selectedEntries.map((e) => e.chara);
        const signatureCounts = new Map();
        const tempResults = [];

        for (const loc of allGeoLocations) {
            const perChar = charas.map((ch) => {
                const rec = charLocMap.get(ch).get(loc.id);
                return { chara: ch, rec, summary: rec?.summary || '未收錄', senses: rec?.senses || [] };
            });
            const missing = perChar.filter((x) => !x.rec).map((x) => x.chara);

            if (missing.length > 0) {
                tempResults.push({
                    loc,
                    perChar,
                    catId: 'cross:incomplete',
                    catLabel: '收錄不全（未齊收所選字）',
                    baseKind: 'muted',
                });
                continue;
            }

            const n = perChar.length;
            const visited = new Array(n).fill(false);
            const groups = [];
            for (let i = 0; i < n; i++) {
                if (visited[i]) continue;
                const queue = [i];
                visited[i] = true;
                const comp = [];
                while (queue.length) {
                    const u = queue.shift();
                    comp.push(u);
                    for (let v = 0; v < n; v++) {
                        if (!visited[v] && setsIntersect(perChar[u].rec.keySet, perChar[v].rec.keySet)) {
                            visited[v] = true;
                            queue.push(v);
                        }
                    }
                }
                comp.sort((a, b) => a - b);
                groups.push(comp);
            }

            let catLabel;
            let baseKind = 'custom';
            const isExactGroup = (group) => group.every((idx) =>
                setsEqual(perChar[group[0]].rec.keySet, perChar[idx].rec.keySet)
            );
            if (groups.length === 1 && isExactGroup(groups[0])) {
                catLabel = compareFullSyllables ? `全同（${charas.join('=')}）` : '所選維度一致';
                baseKind = 'exact';
            } else if (groups.length === n) {
                catLabel = compareFullSyllables ? `全異（${charas.join('≠')}）` : '所選維度全異';
                baseKind = 'distinct';
            } else {
                catLabel = groups
                    .map((group) => {
                        const chars = group.map((idx) => charas[idx]);
                        if (chars.length === 1) return chars[0];
                        if (!isExactGroup(group)) return `${chars.join('、')} 部分連通`;
                        return compareFullSyllables ? chars.join('=') : `${chars.join('、')} 所選維度一致`;
                    })
                    .join(' ｜ ');
                if (groups.length === 1) {
                    catLabel = `部分連通（${charas.join('、')}）`;
                    baseKind = 'partial';
                }
            }

            const catId = `cross:${catLabel}`;
            signatureCounts.set(catId, (signatureCounts.get(catId) || 0) + 1);
            tempResults.push({ loc, perChar, catId, catLabel, baseKind });
        }

        const customCats = [...new Set(tempResults.filter((r) => r.baseKind === 'custom').map((r) => r.catId))]
            .sort((a, b) => (signatureCounts.get(b) || 0) - (signatureCounts.get(a) || 0));

        for (const item of tempResults) {
            const customIdx = customCats.indexOf(item.catId);
            const swatch =
                item.baseKind === 'custom'
                    ? buildCrossSemanticSwatch('custom', isDark, customIdx + 4, Math.max(6, customCats.length + 4))
                    : buildCrossSemanticSwatch(item.baseKind, isDark);

            if (!categoryStats.has(item.catId)) {
                categoryStats.set(item.catId, {
                    id: item.catId,
                    label: item.catLabel,
                    kind: item.baseKind,
                    priority: item.baseKind === 'exact' ? 1 : item.baseKind === 'distinct' ? 2 : item.baseKind === 'muted' ? 99 : 3,
                    swatch,
                    locationIds: new Set(),
                });
            }
            categoryStats.get(item.catId).locationIds.add(item.loc.id);

            const lines =
                item.baseKind === 'exact' && item.perChar.every(({ summary }) => summary === item.perChar[0].summary)
                    ? [`${charas.join('=')} ${item.perChar[0].summary}`]
                    : item.perChar.map((p) => `${p.chara} ${p.summary}`);

            byLocationId.set(item.loc.id, {
                categoryId: item.catId,
                categoryLabel: item.catLabel,
                swatch,
                dotColors: [swatch.dotColor],
                lines,
                perChar: item.perChar,
                filterKeys: new Set([item.catId]),
            });
        }
    }

    const legendItems = [...categoryStats.values()]
        .sort((a, b) => a.priority - b.priority || b.locationIds.size - a.locationIds.size)
        .map((item) => ({
            ...item,
            count: item.locationIds.size,
            ratio: allGeoLocations.length ? item.locationIds.size / allGeoLocations.length : 0,
        }));

    return {
        active: true,
        mode: 'cross',
        locations: allGeoLocations,
        byLocationId,
        legendItems,
    };
}

/**
 * 獲取原色模式下單點的視覺顏色與文本對比色
 */
export function getAreaPillStyle(colorStr, isDark = false) {
    const colors = parseAreaColors(colorStr);
    const primary = colors[0] || '#999999';
    const bg = colors.length > 1 ? `linear-gradient(to right, ${colors.join(', ')})` : primary;
    const text = getContrastTextColor(primary);
    return {
        colors,
        primary,
        bg,
        text,
        border: isDark ? 'rgba(15, 23, 42, 0.8)' : 'rgba(255, 255, 255, 0.85)',
    };
}
