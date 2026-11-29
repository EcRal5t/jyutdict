/**
 * Polygon helpers for map notes: tracing a raster mask into rings
 * (marching squares + Douglas-Peucker), point-in-polygon and centroids.
 * Rings are arrays of [x, y]; a set of rings is filled with the even-odd rule
 * so holes come out naturally.
 */

// Marching-squares segments per case (tl*8 + tr*4 + br*2 + bl). Edges: T R B L.
const CASES = [
    [], [['L', 'B']], [['B', 'R']], [['L', 'R']], [['T', 'R']], [['T', 'R'], ['L', 'B']], [['T', 'B']], [['T', 'L']],
    [['L', 'T']], [['T', 'B']], [['L', 'T'], ['B', 'R']], [['T', 'R']], [['L', 'R']], [['R', 'B']], [['L', 'B']], [],
];

function edgePoint(e, i, j) {
    // Doubled integer coordinates of the edge midpoint of cell (i, j).
    switch (e) {
        case 'T': return [2 * i + 1, 2 * j];
        case 'R': return [2 * i + 2, 2 * j + 1];
        case 'B': return [2 * i + 1, 2 * j + 2];
        default: return [2 * i, 2 * j + 1];
    }
}

/** Trace a w×h 0/1 mask into rings in mask pixel coordinates. */
export function traceMask(mask, w, h) {
    const at = (x, y) => (x >= 0 && y >= 0 && x < w && y < h ? mask[y * w + x] : 0);
    const segs = [];
    const ends = new Map();
    const addEnd = (p, id) => {
        const k = p[0] * 100003 + p[1];
        const list = ends.get(k);
        if (list) list.push(id);
        else ends.set(k, [id]);
    };
    for (let j = -1; j < h; j++) {
        for (let i = -1; i < w; i++) {
            const c = at(i, j) * 8 + at(i + 1, j) * 4 + at(i + 1, j + 1) * 2 + at(i, j + 1);
            for (const [a, b] of CASES[c]) {
                const pa = edgePoint(a, i, j);
                const pb = edgePoint(b, i, j);
                const id = segs.length;
                segs.push([pa, pb]);
                addEnd(pa, id);
                addEnd(pb, id);
            }
        }
    }
    const used = new Uint8Array(segs.length);
    const rings = [];
    for (let s = 0; s < segs.length; s++) {
        if (used[s]) continue;
        used[s] = 1;
        const start = segs[s][0];
        const ring = [start];
        let cur = segs[s][1];
        for (let guard = 0; guard < segs.length; guard++) {
            if (cur[0] === start[0] && cur[1] === start[1]) break;
            ring.push(cur);
            const list = ends.get(cur[0] * 100003 + cur[1]) || [];
            const next = list.find((id) => !used[id]);
            if (next === undefined) break;
            used[next] = 1;
            const [p, q] = segs[next];
            cur = p[0] === cur[0] && p[1] === cur[1] ? q : p;
        }
        if (ring.length >= 3) rings.push(ring.map(([x, y]) => [x / 2 + 0.5, y / 2 + 0.5]));
    }
    return rings;
}

function perpDist(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (!len) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    return Math.abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / len;
}

/** Douglas-Peucker simplification of a closed ring. */
export function simplifyRing(ring, tol) {
    if (ring.length < 8) return ring;
    const n = ring.length;
    // Split at the vertex farthest from the first so the closed ring has two open halves.
    let far = 0;
    let best = -1;
    for (let i = 1; i < n; i++) {
        const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
        if (d > best) {
            best = d;
            far = i;
        }
    }
    const keep = new Uint8Array(n);
    keep[0] = 1;
    keep[far] = 1;
    const stack = [[0, far], [far, n]];
    while (stack.length) {
        const [a, b] = stack.pop();
        const pb = ring[b % n];
        let idx = -1;
        let dmax = tol;
        for (let i = a + 1; i < b; i++) {
            const d = perpDist(ring[i], ring[a], pb);
            if (d > dmax) {
                dmax = d;
                idx = i;
            }
        }
        if (idx >= 0) {
            keep[idx] = 1;
            stack.push([a, idx], [idx, b]);
        }
    }
    return ring.filter((_, i) => keep[i]);
}

export function ringArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
    return a / 2;
}

/** Even-odd point-in-polygon over a set of rings. */
export function pointInRings(rings, x, y) {
    let inside = false;
    for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i];
            const [xj, yj] = ring[j];
            if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
    }
    return inside;
}

export function ringsBBox(rings) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const ring of rings) {
        for (const [x, y] of ring) {
            b[0] = Math.min(b[0], x);
            b[1] = Math.min(b[1], y);
            b[2] = Math.max(b[2], x);
            b[3] = Math.max(b[3], y);
        }
    }
    return b;
}

/** A representative point of the largest ring (its centroid, or a vertex if the centroid falls outside). */
export function ringsAnchor(rings) {
    let best = null;
    let bestA = 0;
    for (const ring of rings) {
        const a = Math.abs(ringArea(ring));
        if (a > bestA) {
            bestA = a;
            best = ring;
        }
    }
    if (!best) return null;
    let cx = 0;
    let cy = 0;
    let A = 0;
    for (let i = 0, j = best.length - 1; i < best.length; j = i++) {
        const f = best[j][0] * best[i][1] - best[i][0] * best[j][1];
        cx += (best[j][0] + best[i][0]) * f;
        cy += (best[j][1] + best[i][1]) * f;
        A += f;
    }
    if (!A) return best[0];
    const c = [cx / (3 * A), cy / (3 * A)];
    return pointInRings(rings, c[0], c[1]) ? c : best[Math.floor(best.length / 2)];
}

/** Great-circle distance in km. */
export function haversineKm([lon1, lat1], [lon2, lat2]) {
    const R = 6371;
    const r = Math.PI / 180;
    const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2
        + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

/** sRGB hex → CIE Lab. */
export function hexToLab(hex) {
    const n = parseInt(hex.slice(1), 16);
    const lin = (v) => {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    const r = lin((n >> 16) & 255);
    const g = lin((n >> 8) & 255);
    const b = lin(n & 255);
    const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
    const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}

export function deltaE(hexA, hexB) {
    const a = hexToLab(hexA);
    const b = hexToLab(hexB);
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function rgbHex(r, g, b) {
    return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}
