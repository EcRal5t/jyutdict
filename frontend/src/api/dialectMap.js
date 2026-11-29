import axios from 'axios';
import { useAuthStore } from '@/stores/auth.js';

const BASE = '/api/v1.0/dialect-map';

const client = axios.create({
    baseURL: BASE,
    withCredentials: true,
});

client.interceptors.request.use((config) => {
    try {
        const auth = useAuthStore();
        if (auth.csrfToken && ['post', 'put', 'delete', 'patch'].includes(config.method)) {
            config.headers['X-CSRF-Token'] = auth.csrfToken;
        }
    } catch (e) {
        // Pinia not ready.
    }
    return config;
});

function csrfToken() {
    try {
        return useAuthStore().csrfToken || '';
    } catch (e) {
        return '';
    }
}

export function tileUrl(hash) {
    // Existing browsers may still have the old immutable URL cached.
    return `${BASE}/tiles?h=${hash}&rev=private`;
}

export const compositeUrl = `${BASE}/composite`;

export default {
    state(since = 0, compact = false) {
        return client.get('/state', { params: { since, ...(compact ? { compact: 1 } : {}) } }).then((r) => r.data);
    },
    lock(action, sessionKey, layerId = null, active = false) {
        return client.post('/lock', { action, session_key: sessionKey, layer_id: layerId, active }).then((r) => r.data);
    },
    /** Release on page unload; keepalive lets the request outlive the tab. */
    releaseOnUnload(sessionKey, layerIds) {
        for (const layerId of layerIds) {
            fetch(`${BASE}/lock`, {
                method: 'POST',
                keepalive: true,
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
                body: JSON.stringify({ action: 'release', session_key: sessionKey, layer_id: layerId }),
            }).catch(() => {});
        }
    },
    layers(payload) {
        return client.post('/layers', payload).then((r) => r.data);
    },
    uploadTiles(form) {
        return client.post('/tiles', form).then((r) => r.data);
    },
    history(params) {
        return client.get('/history', { params }).then((r) => r.data);
    },
    revision(id) {
        return client.get('/history', { params: { revision: id } }).then((r) => r.data);
    },
    historyAction(payload) {
        return client.post('/history', payload).then((r) => r.data);
    },
    comments(payload) {
        return client.post('/comments', payload).then((r) => r.data);
    },
    /** Notes (create/update/delete/import) and shared label styles (action: label_styles). */
    notes(payload) {
        return client.post('/notes', payload).then((r) => r.data);
    },
    compositeInfo() {
        return axios.get(`${BASE}/composite`, { params: { info: 1 } }).then((r) => r.data);
    },
    async uploadComposite(blob, basedOnSeq, onProgress) {
        const start = await client.post('/composite', { based_on_seq: basedOnSeq }, { params: { action: 'start' } });
        const { upload_id: id, chunk_size: size } = start.data;
        const chunks = Math.ceil(blob.size / size);
        for (let i = 0; i < chunks; i++) {
            await client.post('/composite', blob.slice(i * size, (i + 1) * size), {
                params: { action: 'chunk', id, index: i },
                headers: { 'Content-Type': 'application/octet-stream' },
            });
            onProgress?.((i + 1) / chunks);
        }
        return client.post('/composite', {}, { params: { action: 'finish', id } }).then((r) => r.data);
    },
};
