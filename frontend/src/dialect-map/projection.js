/**
 * Canvas <-> WGS84 for the dialect map: ellipsoidal Lambert conformal conic
 * (lat_1=25, lat_2=47, lon_0=105) followed by the affine fitted to the 2024
 * map, scaled to z0 pixels. Parameters come from /data/dialect-map/projection.json.
 */
const RAD = Math.PI / 180;

export function createProjection(def) {
    const a = def.ellps.a;
    const f = def.ellps.f;
    const e = Math.sqrt(2 * f - f * f);
    const m = (phi) => Math.cos(phi) / Math.sqrt(1 - e * e * Math.sin(phi) ** 2);
    const t = (phi) => Math.tan(Math.PI / 4 - phi / 2) / ((1 - e * Math.sin(phi)) / (1 + e * Math.sin(phi))) ** (e / 2);
    const p1 = def.lat_1 * RAD;
    const p2 = def.lat_2 * RAD;
    const n = (Math.log(m(p1)) - Math.log(m(p2))) / (Math.log(t(p1)) - Math.log(t(p2)));
    const F = m(p1) / (n * t(p1) ** n);
    const rho0 = a * F * t((def.lat_0 || 0) * RAD) ** n;
    const lam0 = def.lon_0 * RAD;
    const A = def.affine;
    const det = A.a * A.e - A.b * A.d;

    function toCanvas(lon, lat) {
        const rho = a * F * t(lat * RAD) ** n;
        const theta = n * (lon * RAD - lam0);
        const x = rho * Math.sin(theta);
        const y = rho0 - rho * Math.cos(theta);
        return [A.a * x + A.b * y + A.c, A.d * x + A.e * y + A.f];
    }

    function toLonLat(cx, cy) {
        const dx = cx - A.c;
        const dy = cy - A.f;
        const x = (A.e * dx - A.b * dy) / det;
        const y = (A.a * dy - A.d * dx) / det;
        const rho = Math.sign(n) * Math.hypot(x, rho0 - y);
        const ts = (rho / (a * F)) ** (1 / n);
        const theta = Math.atan2(x, rho0 - y);
        let phi = Math.PI / 2 - 2 * Math.atan(ts);
        for (let i = 0; i < 8; i++) {
            const s = e * Math.sin(phi);
            phi = Math.PI / 2 - 2 * Math.atan(ts * ((1 - s) / (1 + s)) ** (e / 2));
        }
        return [(theta / n + lam0) / RAD, phi / RAD];
    }

    return { toCanvas, toLonLat };
}
