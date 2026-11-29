const charts = {
    '/img/tone_20260729.png': { width: 3336, height: 6023 },
    '/img/jpp_20260323.png': { width: 2267, height: 1092, lazy: true },
};

export function withAboutImageSources(html) {
    return html.replace(/<img\b[^>]*\bsrc=(["'])(\/img\/[^"']+)\1[^>]*>/g, (img, _quote, src) => {
        const chart = charts[src];
        if (!chart) return img;
        const attributes = ` width="${chart.width}" height="${chart.height}" decoding="async"${chart.lazy ? ' loading="lazy"' : ''}`;
        const fallback = img.replace(/\s*\/?>$/, `${attributes}>`);
        return `<picture><source type="image/webp" srcset="${src.replace(/\.png$/, '.webp')}">${fallback}</picture>`;
    });
}
