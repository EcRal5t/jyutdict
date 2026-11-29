import { fileURLToPath, URL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import seoBuild from './scripts/seo-build.js'

const compressedBasemap = {
    name: 'dialect-map-basemap',
    async generateBundle() {
        const fileName = 'data/dialect-map/basemap.bin'
        const source = await readFile(new URL(`./public/${fileName}`, import.meta.url))
        this.emitFile({ type: 'asset', fileName: 'data/dialect-map/basemap-gzip.v1.bin', source: gzipSync(source, { level: 9 }) })
    },
}

// https://vitejs.dev/config/
export default defineConfig({
    plugins: [
        vue(),
        seoBuild(),
        compressedBasemap,
    ],
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url))
        }
    },
    server: {
        proxy: {
            '/api': {
                target: 'http://localhost:8888',
                changeOrigin: true
            },
            '/img': {
                target: 'http://localhost:8888',
                changeOrigin: true
            }
        }
    }
})
