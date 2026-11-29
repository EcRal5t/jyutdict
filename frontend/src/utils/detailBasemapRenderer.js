import { projectLonLat, projectedToScreen, screenToProjected, unprojectXY } from '@/utils/detailMapProjection.js';

export const COUNTY_BORDER_MIN_SCALE = 8.5;

export const BASEMAP_THEMES = {
    light: {
        sea: '#DCE6E8',
        land: '#EFECE3',
        liangguang: '#FAF8F2',
        coast: '#96AAB0',
        surrBorder: 'rgba(130, 122, 108, 0.34)',
        cityBorder: 'rgba(128, 118, 100, 0.36)',
        countyBorder: '132, 122, 104',
        admin1: 'rgba(116, 108, 94, 0.44)',
        admin0: 'rgba(85, 80, 70, 0.74)',
        riverMajor: '#A5C3CE',
        riverMid: '#B9D1DA',
        riverMinor: '#C9DCE2',
        lakeFill: '#C8DCE2',
        graticule: 'rgba(120, 116, 104, 0.16)',
        graticuleText: 'rgba(110, 104, 94, 0.65)',
        cityDot: 'rgba(110, 102, 92, 0.52)',
        cityText: 'rgba(88, 82, 74, 0.80)',
        countyText: '112, 104, 94',
        riverText: 'rgba(72, 118, 136, 0.68)',
        seaText: 'rgba(92, 122, 134, 0.52)',
        halo: '#FAF8F2',
    },
    dark: {
        sea: '#0B121E',
        land: '#141C29',
        liangguang: '#1D2738',
        coast: '#3B4D63',
        surrBorder: 'rgba(100, 116, 139, 0.26)',
        cityBorder: 'rgba(100, 116, 139, 0.34)',
        countyBorder: '100, 116, 139',
        admin1: 'rgba(100, 116, 139, 0.40)',
        admin0: 'rgba(148, 163, 184, 0.72)',
        riverMajor: '#2C506E',
        riverMid: '#234059',
        riverMinor: '#1C3347',
        lakeFill: '#203B54',
        graticule: 'rgba(148, 163, 184, 0.11)',
        graticuleText: 'rgba(148, 163, 184, 0.52)',
        cityDot: 'rgba(148, 163, 184, 0.45)',
        cityText: 'rgba(165, 178, 196, 0.74)',
        countyText: '148, 163, 184',
        riverText: 'rgba(105, 155, 192, 0.62)',
        seaText: 'rgba(100, 135, 165, 0.48)',
        halo: '#1D2738',
    },
};

function buildPolygonPath2D(polys) {
    const path = new Path2D();
    for (let k = 0; k < polys.length; k++) {
        const pts = polys[k];
        if (!pts || pts.length < 3) continue;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i].__p || (pts[i].__p = projectLonLat(pts[i][0], pts[i][1]));
            if (i === 0) path.moveTo(p[0], p[1]);
            else path.lineTo(p[0], p[1]);
        }
        path.closePath();
    }
    return path;
}

function buildPolylinePath2D(lines) {
    const path = new Path2D();
    for (let k = 0; k < lines.length; k++) {
        const pts = lines[k];
        if (!pts || pts.length < 2) continue;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i].__p || (pts[i].__p = projectLonLat(pts[i][0], pts[i][1]));
            if (i === 0) path.moveTo(p[0], p[1]);
            else path.lineTo(p[0], p[1]);
        }
    }
    return path;
}

function ensureBasemapPaths(basemap) {
    if (basemap.__paths) return basemap.__paths;
    const baseLand = [...(basemap.outerLand || []), ...(basemap.surroundingProvs || [])];
    const r1 = [], r2 = [], r3 = [];
    for (const r of basemap.rivers || []) {
        if (r.rank === 1) r1.push(r.points);
        else if (r.rank === 2) r2.push(r.points);
        else r3.push(r.points);
    }
    basemap.__paths = {
        baseLand: buildPolygonPath2D(baseLand),
        surrProvs: buildPolygonPath2D(basemap.surroundingProvs || []),
        liangguang: buildPolygonPath2D(basemap.liangguang || []),
        admin0: buildPolylinePath2D(basemap.admin0 || []),
        admin1: buildPolylinePath2D(basemap.admin1 || []),
        lakes: buildPolygonPath2D(basemap.lakes || []),
        river1: buildPolylinePath2D(r1),
        river2: buildPolylinePath2D(r2),
        river3: buildPolylinePath2D(r3),
    };
    return basemap.__paths;
}

function ensureCountiesPath(counties) {
    if (counties.__path) return counties.__path;
    counties.__path = buildPolygonPath2D(counties.borders || []);
    return counties.__path;
}

/**
 * 計算畫布中心緯度對應的實時公里比例尺
 */
export function computeScaleBarInfo(transform, width, height) {
    if (!transform || width <= 0 || height <= 0) return null;
    const [cx, cy] = screenToProjected(width / 2, height / 2, transform);
    const [lonC, latC] = unprojectXY(cx, cy);
    const [px0, py0] = projectLonLat(lonC, latC);
    const [px1, py1] = projectLonLat(lonC + 0.1, latC);
    const pxDist = Math.hypot(px1 - px0, py1 - py0) * transform.scale;
    const groundKm = 111.32 * Math.cos((latC * Math.PI) / 180) * 0.1;
    if (groundKm <= 0 || pxDist <= 0) return null;

    const pxPerKm = pxDist / groundKm;
    const niceSteps = [200, 100, 50, 20, 10, 5, 2, 1];
    let chosenKm = 50;
    for (const km of niceSteps) {
        const pw = km * pxPerKm;
        if (pw >= 42 && pw <= 116) {
            chosenKm = km;
            break;
        }
        if (pw < 42) {
            chosenKm = km;
        }
    }
    const barPx = Math.max(28, Math.min(130, Math.round(chosenKm * pxPerKm)));
    return { km: chosenKm, widthPx: barPx };
}

function drawGraticule(ctx, transform, width, height, theme) {
    const corners = [
        screenToProjected(0, 0, transform),
        screenToProjected(width, 0, transform),
        screenToProjected(0, height, transform),
        screenToProjected(width, height, transform),
    ].map(([px, py]) => unprojectXY(px, py));

    let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
    for (const [lon, lat] of corners) {
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
    }

    const s = transform.scale;
    const step = s < 6.5 ? 2 : s < 16 ? 1 : s < 42 ? 0.5 : 0.2;
    const decimals = step < 1 ? 1 : 0;

    ctx.save();
    ctx.strokeStyle = theme.graticule;
    ctx.lineWidth = 0.7;

    const startLon = Math.floor(minLon / step) * step;
    const startLat = Math.floor(minLat / step) * step;

    const lonTicks = [];
    ctx.beginPath();
    for (let lon = startLon; lon <= maxLon + step * 0.5; lon += step) {
        const [xTop, yTop] = projectedToScreen(...projectLonLat(lon, maxLat + 0.5), transform);
        const [xBot, yBot] = projectedToScreen(...projectLonLat(lon, minLat - 0.5), transform);
        ctx.moveTo(xTop, yTop);
        ctx.lineTo(xBot, yBot);

        const t = (12 - yTop) / (yBot - yTop || 1);
        const topX = xTop + (xBot - xTop) * t;
        if (topX >= 48 && topX <= width - 48) {
            lonTicks.push({ x: topX, label: `${lon.toFixed(decimals)}°E` });
        }
    }

    const latTicks = [];
    for (let lat = startLat; lat <= maxLat + step * 0.5; lat += step) {
        const [xL, yL] = projectedToScreen(...projectLonLat(minLon - 0.5, lat), transform);
        const [xR, yR] = projectedToScreen(...projectLonLat(maxLon + 0.5, lat), transform);
        ctx.moveTo(xL, yL);
        ctx.lineTo(xR, yR);

        const t = (width - 8 - xL) / (xR - xL || 1);
        const rightY = yL + (yR - yL) * t;
        if (rightY >= 24 && rightY <= height - 34) {
            latTicks.push({ y: rightY, label: `${lat.toFixed(decimals)}°N` });
        }
    }
    ctx.stroke();

    ctx.font = '500 9.5px ui-monospace, SFMono-Regular, monospace';
    ctx.fillStyle = theme.graticuleText;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const tk of lonTicks) {
        ctx.fillText(tk.label, tk.x, 4);
    }
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const tk of latTicks) {
        ctx.fillText(tk.label, width - 5, tk.y);
    }
    ctx.restore();
}

/**
 * 在 Canvas 2D 上高速繪製兩廣分層矢量底圖（Path2D + GPU 矩陣變換，單幀耗時 < 2ms）
 */
export function drawBasemapToCanvas(ctx, basemap, counties, transform, width, height, isDark, options = {}) {
    const { showCityNames = true, fastMode = false } = options;
    const theme = isDark ? BASEMAP_THEMES.dark : BASEMAP_THEMES.light;
    const scale = transform.scale;

    ctx.fillStyle = theme.sea;
    ctx.fillRect(0, 0, width, height);

    drawGraticule(ctx, transform, width, height, theme);

    if (!basemap) return;

    const paths = ensureBasemapPaths(basemap);

    // 1. 使用一次硬件矩陣變換批量繪製全部預編譯矢量 Path2D（零 JS 頂點循環、零虛線分段卡頓）
    ctx.save();
    ctx.translate(transform.tx, transform.ty);
    ctx.scale(scale, scale);

    // 境外與周邊省陸地
    ctx.fillStyle = theme.land;
    ctx.fill(paths.baseLand);
    ctx.strokeStyle = theme.coast;
    ctx.lineWidth = 0.85 / scale;
    ctx.stroke(paths.baseLand);

    ctx.strokeStyle = theme.surrBorder;
    ctx.lineWidth = 0.7 / scale;
    ctx.stroke(paths.surrProvs);

    // 兩廣及港澳主域高精填充
    ctx.fillStyle = theme.liangguang;
    ctx.fill(paths.liangguang);

    // 縣區級細界線（極細低對比實線，隨放大平滑淡入）
    if (counties && scale > COUNTY_BORDER_MIN_SCALE) {
        const alpha = Math.min(0.36, ((scale - COUNTY_BORDER_MIN_SCALE) / 10) * 0.36);
        ctx.strokeStyle = `rgba(${theme.countyBorder}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 0.65 / scale;
        ctx.stroke(ensureCountiesPath(counties));
    }

    // 地級市界與兩廣海岸統一描邊
    ctx.strokeStyle = theme.cityBorder;
    ctx.lineWidth = Math.max(0.75, Math.min(1.25, scale * 0.08)) / scale;
    ctx.stroke(paths.liangguang);

    // 省界與國界
    ctx.strokeStyle = theme.admin1;
    ctx.lineWidth = 0.95 / scale;
    ctx.stroke(paths.admin1);

    ctx.strokeStyle = theme.admin0;
    ctx.lineWidth = 1.3 / scale;
    ctx.stroke(paths.admin0);

    // 湖泊水庫與三級水系
    ctx.fillStyle = theme.lakeFill;
    ctx.fill(paths.lakes);
    ctx.strokeStyle = theme.riverMid;
    ctx.lineWidth = 0.8 / scale;
    ctx.stroke(paths.lakes);

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (scale >= 6.0) {
        ctx.strokeStyle = theme.riverMinor;
        ctx.lineWidth = Math.max(0.65, Math.min(1.2, scale * 0.065)) / scale;
        ctx.stroke(paths.river3);
    }

    ctx.strokeStyle = theme.riverMid;
    ctx.lineWidth = Math.max(0.85, Math.min(1.6, scale * 0.095)) / scale;
    ctx.stroke(paths.river2);

    ctx.strokeStyle = theme.riverMajor;
    ctx.lineWidth = Math.max(1.25, Math.min(2.5, scale * 0.14)) / scale;
    ctx.stroke(paths.river1);

    ctx.restore();

    // 2. 繁體參考地名與江河/海域水印
    if (showCityNames) {
        if ((basemap.waterLabels || []).length > 0) {
            ctx.save();
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            for (const wl of basemap.waterLabels) {
                if (wl.kind === 'river' && scale < 7.2) continue;
                const p = wl.__p || (wl.__p = projectLonLat(wl.lon, wl.lat));
                const [sx, sy] = projectedToScreen(p[0], p[1], transform);
                if (sx < 24 || sx > width - 24 || sy < 18 || sy > height - 24) continue;

                if (wl.kind === 'sea') {
                    ctx.font = '400 10.5px "Cactus Classical Serif", "Noto Serif HK", serif';
                    ctx.fillStyle = theme.seaText;
                    ctx.fillText(wl.name, sx, sy);
                } else {
                    ctx.font = 'italic 400 9.5px "Cactus Classical Serif", "Noto Serif HK", serif';
                    ctx.lineWidth = 2.2;
                    ctx.strokeStyle = theme.halo;
                    ctx.strokeText(wl.name, sx, sy);
                    ctx.fillStyle = theme.riverText;
                    ctx.fillText(wl.name, sx, sy);
                }
            }
            ctx.restore();
        }

        const candidates = [];
        for (const c of basemap.cities || []) {
            if (c.rank === 1 || scale >= 5.2 || width >= 720) {
                candidates.push(c);
            }
        }
        let countyTextAlpha = 0;
        if (!fastMode && counties && (counties.labels || []).length > 0 && scale >= 13.0) {
            countyTextAlpha = Math.min(0.76, ((scale - 13.0) / 8.0) * 0.76);
            for (const c of counties.labels) {
                candidates.push(c);
            }
        }

        candidates.sort((a, b) => (a.rank || 2) - (b.rank || 2));

        const placedBoxes = [];
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        for (const city of candidates) {
            const p = city.__p || (city.__p = projectLonLat(city.lon, city.lat));
            const [sx, sy] = projectedToScreen(p[0], p[1], transform);
            if (sx < 10 || sx > width - 40 || sy < 16 || sy > height - 22) continue;

            const isCounty = city.rank === 3;
            const estW = city.name.length * (isCounty ? 10 : 11) + 10;
            const estH = isCounty ? 13 : 15;
            const box = {
                x1: sx - 2,
                y1: sy - estH / 2,
                x2: sx + estW,
                y2: sy + estH / 2,
            };

            let collides = false;
            for (let b = 0; b < placedBoxes.length; b++) {
                const pb = placedBoxes[b];
                if (!(box.x2 + 6 <= pb.x1 || pb.x2 + 6 <= box.x1 || box.y2 + 4 <= pb.y1 || pb.y2 + 4 <= box.y1)) {
                    collides = true;
                    break;
                }
            }
            if (collides) continue;
            placedBoxes.push(box);

            if (isCounty) {
                ctx.font = '400 9.5px "Inter", "Chocolate Classical Sans", "Noto Sans HK", sans-serif';
                ctx.lineWidth = 2.0;
                ctx.strokeStyle = theme.halo;
                ctx.strokeText(city.name, sx, sy);
                ctx.fillStyle = `rgba(${theme.countyText}, ${countyTextAlpha.toFixed(3)})`;
                ctx.fillText(city.name, sx, sy);
            } else {
                ctx.font =
                    city.rank === 1
                        ? '600 10.5px "Inter", "Chocolate Classical Sans", "Noto Sans HK", sans-serif'
                        : '500 10px "Inter", "Chocolate Classical Sans", "Noto Sans HK", sans-serif';
                ctx.fillStyle = theme.cityDot;
                ctx.beginPath();
                ctx.arc(sx, sy, city.rank === 1 ? 1.8 : 1.4, 0, Math.PI * 2);
                ctx.fill();

                ctx.lineWidth = 2.5;
                ctx.strokeStyle = theme.halo;
                ctx.strokeText(city.name, sx + 4, sy);
                ctx.fillStyle = theme.cityText;
                ctx.fillText(city.name, sx + 4, sy);
            }
        }
    }
}
