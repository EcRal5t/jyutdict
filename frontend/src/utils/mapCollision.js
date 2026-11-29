/**
 * 泛粵方音地圖跨縮放穩定排佈引擎（零 GC 標量加速版）
 *
 * 設計不變量：
 * 1. 平移不變性：全程在世界縮放座標系 (wx, wy) = (px * scale, py * scale) 內計算純偏移 (ox, oy)。
 * 2. 懸停穩定性：不接收任何鼠標懸停或選中態作為佈局重排條件，畫布內懸停絕不觸發 shuffle。
 * 3. 縮放單調性：隨縮放倍率增大，展開集合嚴格單調遞增。
 * 4. 地理方位射線斥力：兩兩標籤沿固定地理連心向量方向分離，並採用扁平 TypedArray 零 GC 求解。
 */

export function estimatePillBox(item) {
    const lines = item.displayLines || [];
    const maxChars = Math.max(3, ...lines.map((l) => l.length));
    const hasLeftStrip = Boolean(item.hasLeftStrip);
    const hasExtraBadge = Boolean(item.extraCount && item.extraCount > 0);
    const padX = 16 + (hasLeftStrip ? 5 : 0) + (hasExtraBadge ? 20 : 0);
    const w = Math.ceil(maxChars * 7.1 + padX);
    const h = Math.ceil(Math.max(1, lines.length) * 19 + 2);
    return { w, h };
}

function boxesOverlap(a, b, gap = 3) {
    return !(
        a.x2 + gap <= b.x1 ||
        b.x2 + gap <= a.x1 ||
        a.y2 + gap <= b.y1 ||
        b.y2 + gap <= a.y1
    );
}

function pointInsideBox(px, py, box, margin = 2) {
    return (
        px >= box.x1 - margin &&
        px <= box.x2 + margin &&
        py >= box.y1 - margin &&
        py <= box.y2 + margin
    );
}

export function computeLayoutGeometry(rawItems) {
    const n = rawItems.length;
    const idList = rawItems.map((it) => it.id);

    const sparsity = new Float64Array(n);
    const dists = new Float64Array(Math.max(1, n - 1));

    for (let i = 0; i < n; i++) {
        let len = 0;
        const pxi = rawItems[i].px;
        const pyi = rawItems[i].py;
        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            dists[len++] = Math.hypot(pxi - rawItems[j].px, pyi - rawItems[j].py);
        }
        if (len === 0) {
            sparsity[i] = Infinity;
        } else {
            // 僅需找第 1 及第 3 小值，避免完整 Array.sort 開銷
            let d1 = Infinity, d2 = Infinity, d3 = Infinity;
            for (let k = 0; k < len; k++) {
                const v = dists[k];
                if (v < d1) { d3 = d2; d2 = d1; d1 = v; }
                else if (v < d2) { d3 = d2; d2 = v; }
                else if (v < d3) { d3 = v; }
            }
            const third = Number.isFinite(d3) ? d3 : (Number.isFinite(d2) ? d2 : d1);
            sparsity[i] = d1 * 0.6 + third * 0.4;
        }
    }

    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
        if (Math.abs(sparsity[b] - sparsity[a]) > 1e-6) return sparsity[b] - sparsity[a];
        return String(idList[a]).localeCompare(String(idList[b]));
    });

    const rankOf = new Int32Array(n);
    for (let r = 0; r < n; r++) rankOf[order[r]] = r;

    const minHigherGeoDist = new Float64Array(n);
    for (let r = 0; r < n; r++) {
        const idx = order[r];
        if (r === 0) {
            minHigherGeoDist[idx] = Infinity;
            continue;
        }
        const pxi = rawItems[idx].px;
        const pyi = rawItems[idx].py;
        let minD = Infinity;
        for (let prevR = 0; prevR < r; prevR++) {
            const pIdx = order[prevR];
            const d = Math.hypot(pxi - rawItems[pIdx].px, pyi - rawItems[pIdx].py);
            if (d < minD) minD = d;
        }
        minHigherGeoDist[idx] = minD;
    }

    return { rankOf, minHigherGeoDist };
}

/**
 * 零 GC 扁平 TypedArray 世界空間同步 Jacobi「地理射線」求解器
 */
function solveWorldSpaceJacobi(activeNodes, allAnchors, gap) {
    const n = activeNodes.length;
    if (n === 0) return;

    const wx = new Float64Array(n);
    const wy = new Float64Array(n);
    const px = new Float64Array(n);
    const py = new Float64Array(n);
    const hw = new Float64Array(n);
    const hh = new Float64Array(n);
    const idNum = new Float64Array(n);
    const ox = new Float64Array(n);
    const oy = new Float64Array(n);

    for (let i = 0; i < n; i++) {
        const nd = activeNodes[i];
        wx[i] = nd.wx;
        wy[i] = nd.wy;
        px[i] = nd.px;
        py[i] = nd.py;
        hw[i] = nd.boxW * 0.5;
        hh[i] = nd.boxH * 0.5;
        idNum[i] = Number(nd.id) || i;
    }

    const m = allAnchors.length;
    const ancWx = new Float64Array(m);
    const ancWy = new Float64Array(m);
    const ancPx = new Float64Array(m);
    const ancPy = new Float64Array(m);
    const ancId = new Float64Array(m);
    for (let a = 0; a < m; a++) {
        const anc = allAnchors[a];
        ancWx[a] = anc.wx;
        ancWy[a] = anc.wy;
        ancPx[a] = anc.px;
        ancPy[a] = anc.py;
        ancId[a] = Number(anc.id) || a;
    }

    // 重合座標 1.5px 確定性破對稱初值
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            const wdx = wx[i] - wx[j];
            const wdy = wy[i] - wy[j];
            if (wdx * wdx + wdy * wdy < 2.25) {
                const gdx = px[i] - px[j];
                const gdy = py[i] - py[j];
                const gd = Math.hypot(gdx, gdy);
                let gx, gy;
                if (gd > 1e-4) {
                    gx = gdx / gd;
                    gy = gdy / gd;
                } else {
                    const minId = Math.min(idNum[i], idNum[j]);
                    const maxId = Math.max(idNum[i], idNum[j]);
                    const ang = (((minId * 137.5 + maxId * 53.1) % 360) * Math.PI) / 180;
                    const sign = idNum[i] >= idNum[j] ? 1 : -1;
                    gx = sign * Math.cos(ang);
                    gy = sign * Math.sin(ang);
                }
                ox[i] += gx * 1.5;
                oy[i] += gy * 1.5;
                ox[j] -= gx * 1.5;
                oy[j] -= gy * 1.5;
            }
        }
    }

    const accX = new Float64Array(n);
    const accY = new Float64Array(n);
    const overlapDeg = new Int32Array(n);
    const anchorR = 6.5;

    const runPass = (iters, gravityWeight, pushScale, anchorWeight) => {
        for (let iter = 0; iter < iters; iter++) {
            accX.fill(0);
            accY.fill(0);
            overlapDeg.fill(0);
            let anyOverlap = false;

            for (let i = 0; i < n; i++) {
                const xi = wx[i] + ox[i];
                const yi = wy[i] + oy[i];
                const hwi = hw[i];
                const hhi = hh[i];
                const pxi = px[i];
                const pyi = py[i];
                const idi = idNum[i];

                for (let j = i + 1; j < n; j++) {
                    const reqW = hwi + hw[j] + gap;
                    const dx = xi - (wx[j] + ox[j]);
                    if (dx >= reqW || dx <= -reqW) continue;

                    const reqH = hhi + hh[j] + gap;
                    const dy = yi - (wy[j] + oy[j]);
                    if (dy >= reqH || dy <= -reqH) continue;

                    anyOverlap = true;
                    const gdx = pxi - px[j];
                    const gdy = pyi - py[j];
                    const gd = Math.hypot(gdx, gdy);
                    let gx, gy;
                    if (gd > 1e-4) {
                        gx = gdx / gd;
                        gy = gdy / gd;
                    } else {
                        const minId = Math.min(idi, idNum[j]);
                        const maxId = Math.max(idi, idNum[j]);
                        const ang = (((minId * 137.5 + maxId * 53.1) % 360) * Math.PI) / 180;
                        const sign = idi >= idNum[j] ? 1 : -1;
                        gx = sign * Math.cos(ang);
                        gy = sign * Math.sin(ang);
                    }

                    const curLen = Math.hypot(dx, dy);
                    const cx = curLen > 0.5 ? dx / curLen : gx;
                    const cy = curLen > 0.5 ? dy / curLen : gy;

                    let vx = 0.85 * gx + 0.15 * cx;
                    let vy = 0.85 * gy + 0.15 * cy;
                    const vLen = Math.hypot(vx, vy) || 1;
                    vx /= vLen;
                    vy /= vLen;

                    const txExit = vx > 1e-6 ? (reqW - dx) / vx : vx < -1e-6 ? (-reqW - dx) / vx : Infinity;
                    const tyExit = vy > 1e-6 ? (reqH - dy) / vy : vy < -1e-6 ? (-reqH - dy) / vy : Infinity;
                    const t = Math.max(0.5, Math.min(Math.max(0, txExit), Math.max(0, tyExit)));

                    const pushX = vx * t * 0.5;
                    const pushY = vy * t * 0.5;
                    accX[i] += pushX;
                    accY[i] += pushY;
                    accX[j] -= pushX;
                    accY[j] -= pushY;
                    overlapDeg[i] += 1;
                    overlapDeg[j] += 1;
                }

                if (anchorWeight > 0) {
                    const ahw = hwi + anchorR;
                    const ahh = hhi + anchorR;
                    for (let a = 0; a < m; a++) {
                        if (ancId[a] === idi) continue;
                        const dx = xi - ancWx[a];
                        if (dx >= ahw || dx <= -ahw) continue;
                        const dy = yi - ancWy[a];
                        if (dy >= ahh || dy <= -ahh) continue;

                        const gdx = pxi - ancPx[a];
                        const gdy = pyi - ancPy[a];
                        const gd = Math.hypot(gdx, gdy);
                        let gx, gy;
                        if (gd > 1e-4) {
                            gx = gdx / gd;
                            gy = gdy / gd;
                        } else {
                            const minId = Math.min(idi, ancId[a]);
                            const maxId = Math.max(idi, ancId[a]);
                            const ang = (((minId * 137.5 + maxId * 53.1) % 360) * Math.PI) / 180;
                            const sign = idi >= ancId[a] ? 1 : -1;
                            gx = sign * Math.cos(ang);
                            gy = sign * Math.sin(ang);
                        }
                        const txExit = gx > 1e-6 ? (ahw - dx) / gx : gx < -1e-6 ? (-ahw - dx) / gx : Infinity;
                        const tyExit = gy > 1e-6 ? (ahh - dy) / gy : gy < -1e-6 ? (-ahh - dy) / gy : Infinity;
                        const t = Math.max(0, Math.min(Math.max(0, txExit), Math.max(0, tyExit)));
                        accX[i] += gx * t * anchorWeight;
                        accY[i] += gy * t * anchorWeight;
                    }
                }
            }

            const gDecay = gravityWeight > 0 ? gravityWeight * (1 - iter / (iters * 1.1)) : 0;
            for (let i = 0; i < n; i++) {
                const damp = pushScale / Math.max(1, overlapDeg[i] * 0.72);
                ox[i] += accX[i] * damp - ox[i] * gDecay;
                oy[i] += accY[i] * damp - oy[i] * gDecay;
            }

            if (gravityWeight === 0 && !anyOverlap) break;
        }
    };

    // 階段 A（22 輪輕引力鬆弛）+ 階段 B（最多 58 輪純硬分離早停）
    runPass(22, 0.045, 0.74, 0.22);
    runPass(58, 0, 0.82, 0.14);

    // 階段 C：確定性零重疊掃尾
    const sortedIndices = Array.from({ length: n }, (_, i) => i).sort(
        (a, b) => activeNodes[a].staticRank - activeNodes[b].staticRank
    );
    const accepted = [];

    for (const i of sortedIndices) {
        const ci = activeNodes[i];
        let x = wx[i] + ox[i];
        let y = wy[i] + oy[i];
        let box = {
            x1: x - hw[i],
            y1: y - hh[i],
            x2: x + hw[i],
            y2: y + hh[i],
        };

        if (accepted.some((b) => boxesOverlap(box, b, gap))) {
            const curD = Math.hypot(ox[i], oy[i]);
            const baseAngle = curD > 1 ? Math.atan2(oy[i], ox[i]) : ((ci.staticRank * 137.5) % 360) * (Math.PI / 180);
            let placed = false;

            const radii = [
                Math.max(12, curD),
                Math.max(24, curD + 16),
                Math.max(40, curD + 32),
                Math.max(60, curD + 52),
                Math.max(85, curD + 76),
                120,
                160,
                210,
            ];
            for (const r of radii) {
                for (let step = 0; step < 16; step++) {
                    const delta = (step % 2 === 0 ? 1 : -1) * Math.ceil(step / 2) * ((Math.PI * 2) / 16);
                    const ang = baseAngle + delta;
                    const cx = wx[i] + Math.cos(ang) * r;
                    const cy = wy[i] + Math.sin(ang) * r;
                    const cand = {
                        x1: cx - hw[i],
                        y1: cy - hh[i],
                        x2: cx + hw[i],
                        y2: cy + hh[i],
                    };
                    if (!accepted.some((b) => boxesOverlap(cand, b, gap))) {
                        x = cx;
                        y = cy;
                        box = cand;
                        placed = true;
                        break;
                    }
                }
                if (placed) break;
            }
        }

        accepted.push(box);
        ci.ox = x - wx[i];
        ci.oy = y - wy[i];
    }
}

function keepLabelsInBounds(nodes, bounds, gap) {
    const getBox = (node, x, y) => ({
        x,
        y,
        x1: x - node.boxW / 2,
        x2: x + node.boxW / 2,
        y1: y - node.boxH / 2,
        y2: y + node.boxH / 2,
    });
    const findPosition = (node, accepted, preferredX, preferredY) => {
        const minX = bounds.left + node.boxW / 2;
        const maxX = bounds.right - node.boxW / 2;
        const minY = bounds.top + node.boxH / 2;
        const maxY = bounds.bottom - node.boxH / 2;
        if (minX > maxX || minY > maxY) return null;
        const startX = Math.max(minX, Math.min(maxX, preferredX));
        const startY = Math.max(minY, Math.min(maxY, preferredY));
        const xGap = node.boxW / 2 + gap + 0.01;
        const yGap = node.boxH / 2 + gap + 0.01;
        const rows = [startY, minY, maxY];
        for (const box of accepted.values()) rows.push(box.y1 - yGap, box.y2 + yGap);
        rows.sort((a, b) => Math.abs(a - startY) - Math.abs(b - startY));

        let closest = null;
        let bestDistance = Infinity;
        for (const y of rows) {
            const dy2 = (y - startY) ** 2;
            if (dy2 >= bestDistance) break;
            if (y < minY || y > maxY) continue;
            const columns = [startX, minX, maxX];
            const blockers = [];
            for (const box of accepted.values()) {
                if (y <= box.y1 - yGap || y >= box.y2 + yGap) continue;
                columns.push(box.x1 - xGap, box.x2 + xGap);
                blockers.push(box);
            }
            for (const x of columns) {
                const distance = dy2 + (x - startX) ** 2;
                if (distance >= bestDistance || x < minX || x > maxX) continue;
                const box = getBox(node, x, y);
                if (blockers.some((other) => boxesOverlap(box, other, gap))) continue;
                closest = box;
                bestDistance = distance;
            }
        }
        return closest;
    };

    let placements = new Map();
    const outside = [];
    for (const node of nodes) {
        const box = getBox(node, node.wx + node.ox, node.wy + node.oy);
        if (box.x1 >= bounds.left && box.x2 <= bounds.right && box.y1 >= bounds.top && box.y2 <= bounds.bottom) {
            placements.set(node, box);
        } else {
            outside.push(node);
        }
    }
    for (const node of outside) {
        const position = findPosition(node, placements, node.wx + node.ox, node.wy + node.oy);
        if (position) placements.set(node, position);
    }

    if (placements.size < nodes.length) {
        // 窄屏保留首行和餘音數量，完整讀音仍由預覽和地點詳情提供。
        const compact = new Map(nodes.map((node) => {
            if (node.crossInfo || node.displayLines.length <= 1) return [node, node];
            const displayLines = node.displayLines.slice(0, 1);
            const extraCount = (node.extraCount || 0) + node.displayLines.length - 1;
            const box = estimatePillBox({ ...node, displayLines, extraCount });
            return [node, {
                displayLines,
                extraCount,
                lineItems: node.lineItems?.slice(0, 1),
                boxW: box.w,
                boxH: box.h,
            }];
        }));
        const repacked = new Map();
        const largestFirst = [...nodes].sort((a, b) =>
            Number(b.isForced) - Number(a.isForced) || compact.get(b).boxW - compact.get(a).boxW
        );
        for (const node of largestFirst) {
            const position = findPosition(compact.get(node), repacked, node.wx, node.wy);
            if (position) repacked.set(node, position);
        }
        if (repacked.size > placements.size) {
            placements = repacked;
            for (const node of placements.keys()) Object.assign(node, compact.get(node));
        }
    }

    for (const node of nodes) {
        const position = placements.get(node);
        if (!position) {
            node.renderAs = 'dot';
            node.ox = 0;
            node.oy = 0;
            node.showLeader = false;
        } else {
            node.ox = position.x - node.wx;
            node.oy = position.y - node.wy;
            node.showLeader ||= Math.hypot(node.ox, node.oy) > 4;
        }
    }
}

export function computeWorldLayout(rawItems, scale, options = {}) {
    const {
        viewMode = 'smart', // 'smart' | 'labels' | 'dots'
        smartThresholdPx = 22,
        spiderfiedClusterIds = new Set(),
        forceExpandIds = new Set(),
        geometry = computeLayoutGeometry(rawItems),
        fitBounds = null,
    } = options;

    const s = Math.max(0.5, Number(scale) || 5);
    const { rankOf, minHigherGeoDist } = geometry;
    const hasDimming = rawItems.some((item) => item.dimmed);

    const effectiveThreshold =
        viewMode === 'labels'
            ? 0
            : s >= 45
              ? 0
              : smartThresholdPx;

    const mapped = rawItems.map((item, idx) => {
        const box = estimatePillBox(item);
        const wx = item.px * s;
        const wy = item.py * s;
        const isForced = forceExpandIds.has(item.id);
        const higherScreenDist = minHigherGeoDist[idx] * s;

        let shouldExpand = false;
        if (viewMode === 'dots') {
            shouldExpand = isForced && !item.dimmed;
        } else if (viewMode === 'labels') {
            shouldExpand = hasDimming ? !item.dimmed || isForced : true;
        } else {
            if (hasDimming) {
                shouldExpand = !item.dimmed || isForced;
            } else {
                shouldExpand = isForced || higherScreenDist >= effectiveThreshold;
            }
        }

        return {
            ...item,
            wx,
            wy,
            ox: 0,
            oy: 0,
            staticRank: rankOf[idx],
            isForced,
            shouldExpand,
            boxW: box.w,
            boxH: box.h,
        };
    });

    const expandedNodes = [];
    const collapsedNodes = [];

    for (const pt of mapped) {
        if (pt.shouldExpand) expandedNodes.push(pt);
        else collapsedNodes.push(pt);
    }

    const clusters = [];
    const singleDots = [];
    const visited = new Set();
    const dotClusterRadius = 7;

    for (let i = 0; i < collapsedNodes.length; i++) {
        const pt = collapsedNodes[i];
        if (visited.has(pt.id)) continue;

        const group = [pt];
        visited.add(pt.id);
        const queue = [pt];

        while (queue.length > 0 && group.length < 18) {
            const cur = queue.shift();
            for (let j = 0; j < collapsedNodes.length; j++) {
                const cand = collapsedNodes[j];
                if (visited.has(cand.id) || cand.dimmed !== pt.dimmed) continue;
                if (Math.hypot(cur.wx - cand.wx, cur.wy - cand.wy) < dotClusterRadius) {
                    visited.add(cand.id);
                    group.push(cand);
                    queue.push(cand);
                }
            }
        }

        if (group.length === 1) {
            singleDots.push({
                ...pt,
                renderAs: 'dot',
                ox: 0,
                oy: 0,
                isSpiderfied: false,
                showLeader: false,
            });
        } else {
            const cwx = group.reduce((acc, p) => acc + p.wx, 0) / group.length;
            const cwy = group.reduce((acc, p) => acc + p.wy, 0) / group.length;
            const clusterId = group
                .map((p) => p.id)
                .sort((a, b) => a - b)
                .join(',');

            if (spiderfiedClusterIds.has(clusterId)) {
                const m = group.length;
                const radius = Math.max(28, Math.min(72, 16 + m * 4.2));
                group.forEach((member, idx) => {
                    const angle = (idx / m) * Math.PI * 2 - Math.PI / 2;
                    expandedNodes.push({
                        ...member,
                        ox: cwx + Math.cos(angle) * radius - member.wx,
                        oy: cwy + Math.sin(angle) * radius - member.wy,
                        isSpiderfied: true,
                        clusterId,
                    });
                });
            } else {
                const dotColors = [];
                const seen = new Set();
                for (const m of group) {
                    for (const c of m.dotColors || []) {
                        if (!seen.has(c)) {
                            seen.add(c);
                            dotColors.push(c);
                        }
                    }
                }
                clusters.push({
                    clusterId,
                    wx: cwx,
                    wy: cwy,
                    members: group,
                    count: group.length,
                    dotColors: dotColors.slice(0, 4),
                    dimmed: group.every((m) => m.dimmed),
                });
            }
        }
    }

    const autoExpanded = expandedNodes.filter((n) => !n.isSpiderfied);
    const spiderExpanded = expandedNodes
        .filter((n) => n.isSpiderfied)
        .map((n) => ({
            ...n,
            renderAs: 'pill',
            showLeader: true,
        }));

    const gapPx = viewMode === 'labels' ? 3 : 4;
    solveWorldSpaceJacobi(autoExpanded, mapped, gapPx);

    const finalizedAuto = autoExpanded.map((p) => {
        const box = {
            x1: p.wx + p.ox - p.boxW / 2,
            y1: p.wy + p.oy - p.boxH / 2,
            x2: p.wx + p.ox + p.boxW / 2,
            y2: p.wy + p.oy + p.boxH / 2,
        };
        const moved = Math.hypot(p.ox, p.oy) > 4;
        return {
            ...p,
            renderAs: 'pill',
            isSpiderfied: false,
            showLeader: moved || !pointInsideBox(p.wx, p.wy, box, 2),
        };
    });

    if (fitBounds) keepLabelsInBounds([...spiderExpanded, ...finalizedAuto], fitBounds, gapPx);

    return {
        nodes: [...singleDots, ...spiderExpanded, ...finalizedAuto],
        clusters,
    };
}
