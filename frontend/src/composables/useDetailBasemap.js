import { ref } from 'vue';

let basemapCache = null;
let basemapInflight = null;

let countiesCache = null;
let countiesInflight = null;

const BASEMAP_URL = '/data/detail-basemap.v1.json';
const COUNTIES_URL = '/data/detail-basemap-counties.v1.json';

function decodeFlatPairs(flat) {
    const pts = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
        pts.push([flat[i], flat[i + 1]]);
    }
    return pts;
}

function hydrateBasemap(raw) {
    return {
        version: raw.v || 2,
        bbox: raw.bbox || [103, 17.5, 119, 28],
        attribution: raw.attribution || '© Natural Earth · DataV',
        outerLand: (raw.outerLand || raw.land || []).map(decodeFlatPairs),
        surroundingProvs: (raw.surroundingProvs || []).map(decodeFlatPairs),
        liangguang: (raw.liangguang || []).map(decodeFlatPairs),
        admin0: (raw.admin0 || []).map(decodeFlatPairs),
        admin1: (raw.admin1 || []).map(decodeFlatPairs),
        rivers: (raw.rivers || []).map((r) => ({
            rank: r.r || 2,
            points: decodeFlatPairs(r.c || []),
        })),
        lakes: (raw.lakes || []).map(decodeFlatPairs),
        cities: raw.cities || [],
        waterLabels: raw.waterLabels || [],
    };
}

function hydrateCounties(raw) {
    return {
        version: raw.v || 1,
        borders: (raw.borders || []).map(decodeFlatPairs),
        labels: raw.labels || [],
    };
}

export function loadDetailBasemap() {
    if (basemapCache) return Promise.resolve(basemapCache);
    if (!basemapInflight) {
        basemapInflight = fetch(BASEMAP_URL)
            .then((res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
            })
            .then((raw) => {
                basemapCache = hydrateBasemap(raw);
                return basemapCache;
            })
            .catch((err) => {
                basemapInflight = null;
                throw err;
            });
    }
    return basemapInflight;
}

/**
 * 縣區細節層在地圖放大到可顯示縣界時載入，由所有地圖共用。
 */
export function loadDetailCounties() {
    if (countiesCache) return Promise.resolve(countiesCache);
    if (!countiesInflight) {
        countiesInflight = fetch(COUNTIES_URL)
            .then((res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
            })
            .then((raw) => {
                countiesCache = hydrateCounties(raw);
                return countiesCache;
            })
            .catch(() => {
                countiesInflight = null;
                return null;
            });
    }
    return countiesInflight;
}

export function useDetailBasemap() {
    const basemap = ref(basemapCache);
    const counties = ref(countiesCache);
    const loading = ref(!basemapCache);
    const error = ref(null);

    if (!basemapCache) {
        loadDetailBasemap()
            .then((data) => {
                basemap.value = data;
                loading.value = false;
            })
            .catch((err) => {
                error.value = err?.message || '底圖加載失敗';
                loading.value = false;
            });
    }

    const ensureCountiesLoaded = () => {
        if (countiesCache) {
            if (!counties.value) counties.value = countiesCache;
            return;
        }
        loadDetailCounties().then((data) => {
            if (data) counties.value = data;
        });
    };

    return { basemap, counties, loading, error, ensureCountiesLoaded };
}
