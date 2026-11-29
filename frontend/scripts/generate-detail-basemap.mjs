#!/usr/bin/env node
/**
 * 生成查字詳情頁專用的分層矢量底圖（完全獨立於未合併分支）：
 *   1. detail-basemap.v1.json（首屏核心層）：
 *      - 高精海岸線與周邊省域（DataV 周邊六省 + 兩廣地級市 + 港澳，GCJ-02 精確轉 WGS84）
 *      - 越南北部陸地補底（Natural Earth 10m 裁剪）
 *      - 兩廣及華南 60 條分級江河水系 + 湖泊水庫
 *      - 統一繁體地級市錨點 + 主要江河名稱 + 海域/海峽名稱
 *   2. detail-basemap-counties.v1.json（按需懶加載縣區細節層）：
 *      - 廣東 21 市 + 廣西 14 市 + 湘南郴州全部縣/區/縣級市精細邊界與三級繁體地名
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as OpenCC from '../node_modules/opencc-js/dist/esm/cn2t.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DATA_DIR = resolve(__dirname, '..', 'public', 'data');
const CORE_OUT_PATH = resolve(PUBLIC_DATA_DIR, 'detail-basemap.v1.json');
const COUNTIES_OUT_PATH = resolve(PUBLIC_DATA_DIR, 'detail-basemap-counties.v1.json');

const BBOX = {
    minLon: 103.0,
    minLat: 17.5,
    maxLon: 119.0,
    maxLat: 28.0,
};

// 越南補底區域裁剪框（僅覆蓋中國國界西南側境外部分，避免與 DataV 高精岸線重疊）
const VIETNAM_BBOX = {
    minLon: 102.0,
    minLat: 17.5,
    maxLon: 108.15,
    maxLat: 23.5,
};

const SOURCES = {
    neLand: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_land.geojson',
    neAdmin0: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_0_boundary_lines_land.geojson',
    neAdmin1: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_1_states_provinces_lines.geojson',
    neRivers: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_rivers_lake_centerlines_scale_rank.geojson',
    neLakes: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_lakes.geojson',
    datavGD: 'https://geo.datav.aliyun.com/areas_v3/bound/440000_full.json',
    datavGX: 'https://geo.datav.aliyun.com/areas_v3/bound/450000_full.json',
    datavHK: 'https://geo.datav.aliyun.com/areas_v3/bound/810000.json',
    datavMO: 'https://geo.datav.aliyun.com/areas_v3/bound/820000.json',
    datavSurrounding: [
        'https://geo.datav.aliyun.com/areas_v3/bound/460000.json', // 海南
        'https://geo.datav.aliyun.com/areas_v3/bound/430000.json', // 湖南
        'https://geo.datav.aliyun.com/areas_v3/bound/360000.json', // 江西
        'https://geo.datav.aliyun.com/areas_v3/bound/350000.json', // 福建
        'https://geo.datav.aliyun.com/areas_v3/bound/520000.json', // 貴州
        'https://geo.datav.aliyun.com/areas_v3/bound/530000.json', // 雲南
    ],
};

// OpenCC 簡轉港式繁體 + 地名專詞校準（避免台->臺、斗->鬥、雲->云等誤轉）
const cn2hk = OpenCC.Converter({ from: 'cn', to: 'hk' });
const PLACE_NAME_OVERRIDES = {
    '台山': '台山',
    '斗门': '斗門',
    '斗門': '斗門',
    '郁南': '鬱南',
    '云浮': '雲浮',
    '云城': '雲城',
    '云安': '雲安',
    '钟山': '鐘山',
    '万秀': '萬秀',
    '蒙山': '蒙山',
    '松柏': '松柏',
    '丰顺': '豐順',
    '曲江': '曲江',
    '翁源': '翁源',
    '罗定': '羅定',
    '新兴': '新興',
    '博罗': '博羅',
    '惠来': '惠來',
    '东兴': '東興',
    '钦州': '欽州',
    '钦南': '欽南',
    '钦北': '欽北',
    '北海': '北海',
    '合浦': '合浦',
    '灵山': '靈山',
    '浦北': '浦北',
    '廉江': '廉江',
    '雷州': '雷州',
    '徐闻': '徐聞',
    '吴川': '吳川',
    '化州': '化州',
    '高州': '高州',
    '信宜': '信宜',
    '电白': '電白',
    '阳春': '陽春',
    '阳江': '陽江',
    '阳东': '陽東',
    '阳西': '陽西',
    '顺德': '順德',
    '南海': '南海',
    '禅城': '禪城',
    '高明': '高明',
    '三水': '三水',
    '宜章': '宜章',
};

function toTraditionalPlaceName(raw) {
    let s = String(raw || '').trim();
    s = s.replace(/(壮族|瑶族|苗族|侗族|仫佬族|毛南族|回族|各族|土家族)+/g, '');
    const stripped = s.replace(/(特别行政区|自治县|自治州|地区|林区|市|区|县)$/g, '').trim();
    // 僅當去掉後綴後仍保留 >= 2 字時才簡省，避免「藤縣→藤」「容縣→容」「城區→城」
    s = stripped.length >= 2 ? stripped : s;
    if (PLACE_NAME_OVERRIDES[s]) return PLACE_NAME_OVERRIDES[s];
    let trad = cn2hk(s);
    trad = trad.replace(/臺/g, '台').replace(/鬥門/g, '斗門');
    return trad;
}

// ===== GCJ-02 -> WGS84 精確逆變換 =====
const PI = Math.PI;
const A_AXIS = 6378245.0;
const EE = 0.00669342162296594323;

function transformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
    ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
    return ret;
}

function transformLon(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
    ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
    return ret;
}

function wgsToGcj(lon, lat) {
    let dLat = transformLat(lon - 105.0, lat - 35.0);
    let dLon = transformLon(lon - 105.0, lat - 35.0);
    const radLat = (lat / 180.0) * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / (((A_AXIS * (1 - EE)) / (magic * sqrtMagic)) * PI);
    dLon = (dLon * 180.0) / ((A_AXIS / sqrtMagic) * Math.cos(radLat) * PI);
    return [lon + dLon, lat + dLat];
}

function gcjToWgs([gcjLon, gcjLat]) {
    let wLon = gcjLon;
    let wLat = gcjLat;
    for (let i = 0; i < 4; i++) {
        const [gLon, gLat] = wgsToGcj(wLon, wLat);
        wLon += gcjLon - gLon;
        wLat += gcjLat - gLat;
    }
    return [wLon, wLat];
}

// ===== 幾何裁剪與道格拉斯-普克簡化 =====
function clipPolygonToBbox(ring, bbox) {
    const edges = [
        { inside: (p) => p[0] >= bbox.minLon, intersect: (a, b) => [bbox.minLon, a[1] + ((b[1] - a[1]) * (bbox.minLon - a[0])) / (b[0] - a[0])] },
        { inside: (p) => p[0] <= bbox.maxLon, intersect: (a, b) => [bbox.maxLon, a[1] + ((b[1] - a[1]) * (bbox.maxLon - a[0])) / (b[0] - a[0])] },
        { inside: (p) => p[1] >= bbox.minLat, intersect: (a, b) => [a[0] + ((b[0] - a[0]) * (bbox.minLat - a[1])) / (b[1] - a[1]), bbox.minLat] },
        { inside: (p) => p[1] <= bbox.maxLat, intersect: (a, b) => [a[0] + ((b[0] - a[0]) * (bbox.maxLat - a[1])) / (b[1] - a[1]), bbox.maxLat] },
    ];
    let output = ring;
    for (const edge of edges) {
        const input = output;
        output = [];
        if (input.length === 0) break;
        let s = input[input.length - 1];
        for (const e of input) {
            if (edge.inside(e)) {
                if (!edge.inside(s)) output.push(edge.intersect(s, e));
                output.push(e);
            } else if (edge.inside(s)) {
                output.push(edge.intersect(s, e));
            }
            s = e;
        }
    }
    return output;
}

function clipSegmentToBbox(p0, p1, bbox) {
    let t0 = 0;
    let t1 = 1;
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const checks = [
        [-dx, p0[0] - bbox.minLon],
        [dx, bbox.maxLon - p0[0]],
        [-dy, p0[1] - bbox.minLat],
        [dy, bbox.maxLat - p0[1]],
    ];
    for (const [p, q] of checks) {
        if (Math.abs(p) < 1e-12) {
            if (q < 0) return null;
        } else {
            const r = q / p;
            if (p < 0) {
                if (r > t1) return null;
                if (r > t0) t0 = r;
            } else {
                if (r < t0) return null;
                if (r < t1) t1 = r;
            }
        }
    }
    return [
        [p0[0] + t0 * dx, p0[1] + t0 * dy],
        [p0[0] + t1 * dx, p0[1] + t1 * dy],
    ];
}

function clipPolylineToBbox(coords, bbox) {
    const pieces = [];
    let cur = [];
    for (let i = 0; i < coords.length - 1; i++) {
        const seg = clipSegmentToBbox(coords[i], coords[i + 1], bbox);
        if (!seg) {
            if (cur.length >= 2) pieces.push(cur);
            cur = [];
            continue;
        }
        const [a, b] = seg;
        if (cur.length === 0) {
            cur.push(a, b);
        } else {
            const last = cur[cur.length - 1];
            if (Math.hypot(last[0] - a[0], last[1] - a[1]) < 1e-6) {
                cur.push(b);
            } else {
                if (cur.length >= 2) pieces.push(cur);
                cur = [a, b];
            }
        }
    }
    if (cur.length >= 2) pieces.push(cur);
    return pieces;
}

function perpDistSq(p, a, b) {
    let x = a[0];
    let y = a[1];
    let dx = b[0] - x;
    let dy = b[1] - y;
    if (dx !== 0 || dy !== 0) {
        const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
        if (t > 1) {
            x = b[0];
            y = b[1];
        } else if (t > 0) {
            x += dx * t;
            y += dy * t;
        }
    }
    dx = p[0] - x;
    dy = p[1] - y;
    return dx * dx + dy * dy;
}

function simplifyDP(pts, tol) {
    if (pts.length <= 2) return pts;
    const sqTol = tol * tol;
    const markers = new Uint8Array(pts.length);
    markers[0] = 1;
    markers[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length > 0) {
        const [first, last] = stack.pop();
        let maxDist = 0;
        let index = -1;
        for (let i = first + 1; i < last; i++) {
            const d = perpDistSq(pts[i], pts[first], pts[last]);
            if (d > maxDist) {
                index = i;
                maxDist = d;
            }
        }
        if (maxDist > sqTol && index !== -1) {
            markers[index] = 1;
            if (index - first > 1) stack.push([first, index]);
            if (last - index > 1) stack.push([index, last]);
        }
    }
    const out = [];
    for (let i = 0; i < pts.length; i++) {
        if (markers[i]) out.push(pts[i]);
    }
    return out;
}

function roundRing(pts) {
    const out = [];
    for (const p of pts) {
        const rx = Math.round(p[0] * 1000) / 1000;
        const ry = Math.round(p[1] * 1000) / 1000;
        const prev = out[out.length - 1];
        if (!prev || prev[0] !== rx || prev[1] !== ry) {
            out.push([rx, ry]);
        }
    }
    return out;
}

function flattenCoords(ring) {
    const flat = [];
    for (const [x, y] of ring) flat.push(x, y);
    return flat;
}

function ringBboxTouches(ring, bbox) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of ring) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
    }
    return maxX >= bbox.minLon && minX <= bbox.maxLon && maxY >= bbox.minLat && minY <= bbox.maxLat;
}

function extractPolygons(geojson) {
    const polys = [];
    for (const f of geojson.features || []) {
        const g = f.geometry;
        if (!g) continue;
        if (g.type === 'Polygon') polys.push(g.coordinates);
        else if (g.type === 'MultiPolygon') polys.push(...g.coordinates);
    }
    return polys;
}

function extractLines(geojson) {
    const lines = [];
    for (const f of geojson.features || []) {
        const g = f.geometry;
        if (!g) continue;
        if (g.type === 'LineString') lines.push({ coords: g.coordinates, props: f.properties || {} });
        else if (g.type === 'MultiLineString') {
            for (const c of g.coordinates) lines.push({ coords: c, props: f.properties || {} });
        }
    }
    return lines;
}

function processDatavPolys(fc, tol = 0.003, bbox = BBOX) {
    const out = [];
    for (const f of fc.features || []) {
        const g = f.geometry;
        if (!g) continue;
        const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
        for (const poly of polys) {
            const outer = poly[0];
            if (!outer || outer.length < 4) continue;
            const wgsRing = outer.map(gcjToWgs);
            if (!ringBboxTouches(wgsRing, bbox)) continue;
            const clipped = clipPolygonToBbox(wgsRing, bbox);
            if (clipped.length < 3) continue;
            const simp = roundRing(simplifyDP([...clipped, clipped[0]], tol));
            if (simp.length >= 4) {
                out.push(flattenCoords(simp));
            }
        }
    }
    return out;
}

async function fetchJson(label, url, retries = 2) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const res = await fetch(url);
            if (!res.ok) {
                if (res.status === 404) return null;
                throw new Error(`HTTP ${res.status}`);
            }
            return await res.json();
        } catch (err) {
            if (attempt === retries) throw new Error(`Failed ${label}: ${err.message}`);
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
    }
    return null;
}

async function main() {
    console.log('1/3 Fetching core Natural Earth + DataV province/city layers...');
    const [neLand, neAdmin0, neAdmin1, neRivers, neLakes, datavGD, datavGX, datavHK, datavMO, ...surrList] =
        await Promise.all([
            fetchJson('NE land', SOURCES.neLand),
            fetchJson('NE admin0', SOURCES.neAdmin0),
            fetchJson('NE admin1', SOURCES.neAdmin1),
            fetchJson('NE rivers_scale_rank', SOURCES.neRivers),
            fetchJson('NE lakes', SOURCES.neLakes),
            fetchJson('DataV Guangdong', SOURCES.datavGD),
            fetchJson('DataV Guangxi', SOURCES.datavGX),
            fetchJson('DataV Hong Kong', SOURCES.datavHK),
            fetchJson('DataV Macao', SOURCES.datavMO),
            ...SOURCES.datavSurrounding.map((u, i) => fetchJson(`DataV surr-${i}`, u)),
        ]);

    // 1. 境外補底陸地（僅裁剪越南北部，避免與 DataV 高精岸線出現雙線）
    const outerLand = [];
    for (const poly of extractPolygons(neLand)) {
        const outer = poly[0];
        if (!outer || !ringBboxTouches(outer, VIETNAM_BBOX)) continue;
        const clipped = clipPolygonToBbox(outer, VIETNAM_BBOX);
        if (clipped.length < 3) continue;
        const simp = roundRing(simplifyDP([...clipped, clipped[0]], 0.004));
        if (simp.length >= 4) outerLand.push(flattenCoords(simp));
    }

    // 2. 周邊六省高精陸地（海南/湖南/江西/福建/貴州/雲南）
    const surroundingProvs = [];
    for (const fc of surrList) {
        if (!fc) continue;
        surroundingProvs.push(...processDatavPolys(fc, 0.0035, BBOX));
    }

    // 3. 兩廣及港澳 37 個地級行政區高精多邊形（精度 0.0028°，完整呈現珠江口、虎門、川山、東海島、港澳海岸）
    const liangguang = [
        ...processDatavPolys(datavGD, 0.0028, BBOX),
        ...processDatavPolys(datavGX, 0.0028, BBOX),
        ...processDatavPolys(datavHK, 0.0022, BBOX),
        ...processDatavPolys(datavMO, 0.0018, BBOX),
    ];

    // 4. 國界與周邊省界
    const admin0 = [];
    for (const { coords } of extractLines(neAdmin0)) {
        for (const piece of clipPolylineToBbox(coords, BBOX)) {
            const simp = roundRing(simplifyDP(piece, 0.0035));
            if (simp.length >= 2) admin0.push(flattenCoords(simp));
        }
    }

    const admin1 = [];
    for (const { coords } of extractLines(neAdmin1)) {
        for (const piece of clipPolylineToBbox(coords, BBOX)) {
            const simp = roundRing(simplifyDP(piece, 0.004));
            if (simp.length >= 2) admin1.push(flattenCoords(simp));
        }
    }

    // 5. 兩廣 60 條 3 級江河水系 + 湖泊水庫
    const rivers = [];
    const MAJOR_RIVER_RE = /Xi|Xun|Yu|Yong|Hongshui|Liu|Gui|Bei|Dong|Han|Pear|Zhu/i;
    for (const { coords, props } of extractLines(neRivers)) {
        const sr = Number(props.scalerank ?? 7);
        const name = String(props.name || props.name_en || '');
        const rank = sr <= 4 || MAJOR_RIVER_RE.test(name) ? 1 : sr <= 6 ? 2 : 3;
        for (const piece of clipPolylineToBbox(coords, BBOX)) {
            const simp = roundRing(simplifyDP(piece, 0.003));
            if (simp.length >= 2) {
                rivers.push({ r: rank, c: flattenCoords(simp) });
            }
        }
    }

    const lakes = [];
    for (const poly of extractPolygons(neLakes)) {
        const outer = poly[0];
        if (!outer || !ringBboxTouches(outer, BBOX)) continue;
        const clipped = clipPolygonToBbox(outer, BBOX);
        if (clipped.length < 3) continue;
        const simp = roundRing(simplifyDP([...clipped, clipped[0]], 0.002));
        if (simp.length >= 4) lakes.push(flattenCoords(simp));
    }

    // 6. 地級市級參考城市（全部來自 DataV 中心點轉 WGS84 + 港澳周邊，統一繁體）
    const RANK1_SET = new Set(['廣州', '香港', '澳門', '南寧', '柳州', '桂林', '梧州', '湛江', '深圳', '海口']);
    const cities = [];
    const seenCities = new Set();

    const pushCity = (name, wgsLonLat, forceRank = null) => {
        if (!name || seenCities.has(name)) return;
        const [lon, lat] = wgsLonLat;
        if (lon < BBOX.minLon || lon > BBOX.maxLon || lat < BBOX.minLat || lat > BBOX.maxLat) return;
        seenCities.add(name);
        cities.push({
            name,
            lon: Math.round(lon * 1000) / 1000,
            lat: Math.round(lat * 1000) / 1000,
            rank: forceRank ?? (RANK1_SET.has(name) ? 1 : 2),
        });
    };

    for (const fc of [datavGD, datavGX, datavHK, datavMO]) {
        for (const f of fc.features || []) {
            const rawName = f.properties?.name;
            const center = f.properties?.center;
            if (!rawName || !Array.isArray(center)) continue;
            pushCity(toTraditionalPlaceName(rawName), gcjToWgs(center));
        }
    }
    pushCity('海口', gcjToWgs([110.33119, 20.031971]), 1);
    pushCity('長沙', [112.939, 28.228], 2);
    pushCity('贛州', gcjToWgs([114.940278, 25.85097]), 2);
    pushCity('漳州', gcjToWgs([117.661801, 24.510897]), 2);
    pushCity('河內', [105.834, 21.028], 2);

    // 7. 精選江河名稱與海域/海峽典籍水印標註
    const waterLabels = [
        { name: '西江', lon: 111.75, lat: 23.16, kind: 'river' },
        { name: '潯江', lon: 110.38, lat: 23.42, kind: 'river' },
        { name: '鬱江', lon: 109.18, lat: 22.72, kind: 'river' },
        { name: '紅水河', lon: 108.38, lat: 23.85, kind: 'river' },
        { name: '柳江', lon: 109.38, lat: 24.1, kind: 'river' },
        { name: '桂江', lon: 110.85, lat: 24.08, kind: 'river' },
        { name: '北江', lon: 113.08, lat: 23.78, kind: 'river' },
        { name: '東江', lon: 114.32, lat: 23.22, kind: 'river' },
        { name: '韓江', lon: 116.58, lat: 23.95, kind: 'river' },
        { name: '珠 江 口', lon: 113.78, lat: 22.34, kind: 'sea' },
        { name: '北 部 灣', lon: 108.32, lat: 20.68, kind: 'sea' },
        { name: '瓊 州 海 峽', lon: 110.12, lat: 20.14, kind: 'sea' },
        { name: '南 海', lon: 114.2, lat: 20.3, kind: 'sea' },
    ];

    const corePayload = {
        v: 2,
        bbox: [BBOX.minLon, BBOX.minLat, BBOX.maxLon, BBOX.maxLat],
        attribution: '© Natural Earth · DataV',
        outerLand,
        surroundingProvs,
        liangguang,
        admin0,
        admin1,
        rivers,
        lakes,
        cities,
        waterLabels,
    };

    await mkdir(PUBLIC_DATA_DIR, { recursive: true });
    const coreJson = JSON.stringify(corePayload);
    await writeFile(CORE_OUT_PATH, coreJson, 'utf8');
    console.log(`Core basemap -> ${CORE_OUT_PATH} (${(Buffer.byteLength(coreJson, 'utf8') / 1024).toFixed(1)} KB)`);
    console.log({
        outerLand: outerLand.length,
        surroundingProvs: surroundingProvs.length,
        liangguang: liangguang.length,
        rivers: rivers.length,
        lakes: lakes.length,
        cities: cities.length,
    });

    // ===== 2. 縣區細節層（廣東 21 市 + 廣西 14 市 + 湘南郴州） =====
    console.log('2/3 Fetching county boundaries & rank-3 place names...');
    const targetAdcodes = [
        ...[...(datavGD.features || []), ...(datavGX.features || [])].map((f) => ({
            adcode: f.properties?.adcode,
            name: f.properties?.name,
        })),
        { adcode: 431000, name: '郴州市' },
    ].filter((x) => x.adcode);

    const countyBorders = [];
    const countyLabels = [];
    const seenCountyLabels = new Set();

    // 並發 5 抓取全部縣區
    const CONCURRENCY = 5;
    for (let i = 0; i < targetAdcodes.length; i += CONCURRENCY) {
        const batch = targetAdcodes.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
            batch.map((c) =>
                fetchJson(`county-${c.adcode}`, `https://geo.datav.aliyun.com/areas_v3/bound/${c.adcode}_full.json`)
            )
        );
        for (const fc of results) {
            if (!fc || !fc.features) continue;
            countyBorders.push(...processDatavPolys(fc, 0.0038, BBOX));
            for (const f of fc.features) {
                const rawName = f.properties?.name;
                const center = f.properties?.center;
                if (!rawName || !Array.isArray(center)) continue;
                const trad = toTraditionalPlaceName(rawName);
                // 若縣名與已有的地級市名完全重複（如不重復顯示），僅保留不重複的縣區名
                if (!trad || seenCities.has(trad) || seenCountyLabels.has(trad)) continue;
                const [lon, lat] = gcjToWgs(center);
                if (lon < BBOX.minLon || lon > BBOX.maxLon || lat < BBOX.minLat || lat > BBOX.maxLat) continue;
                seenCountyLabels.add(trad);
                countyLabels.push({
                    name: trad,
                    lon: Math.round(lon * 1000) / 1000,
                    lat: Math.round(lat * 1000) / 1000,
                    rank: 3,
                });
            }
        }
    }

    const countiesPayload = {
        v: 1,
        borders: countyBorders,
        labels: countyLabels,
    };
    const countiesJson = JSON.stringify(countiesPayload);
    await writeFile(COUNTIES_OUT_PATH, countiesJson, 'utf8');
    console.log(`3/3 Counties detail -> ${COUNTIES_OUT_PATH} (${(Buffer.byteLength(countiesJson, 'utf8') / 1024).toFixed(1)} KB)`);
    console.log({
        countyBorders: countyBorders.length,
        countyLabels: countyLabels.length,
        sampleCounties: countyLabels.slice(0, 15).map((c) => c.name),
    });
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
