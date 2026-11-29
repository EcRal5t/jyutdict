import axios from 'axios';

const apiClient = axios.create({
    baseURL: '/api/v1.0',
    headers: {
        'Content-Type': 'application/json',
    },
});

let locationListRequest;
let locationList;
let locationListExpires = 0;

export default {
    // Get location list (header)
    getLocationList() {
        if (Date.now() < locationListExpires) return Promise.resolve(locationList);
        locationListRequest ||= apiClient.get('/detail', { params: { chara: '' } }).then((response) => {
            if (Array.isArray(response.data)) {
                locationList = response;
                locationListExpires = Date.now() + 300_000;
            }
            return response;
        }).finally(() => {
            locationListRequest = null;
        });
        return locationListRequest;
    },

    // Get character details; areas is an optional list of i_area_list ids for location mode.
    getCharacterDetail(chara, areas = [], signal) {
        return apiClient.get('/detail', {
            signal,
            params: {
                chara,
                ...(areas.length ? { areas: areas.join(',') } : {})
            }
        });
    },

    // Get pronunciation details (reverse lookup?)
    getPronunciationDetail(pron) {
        return apiClient.get('/detail', {
            params: {
                pron,
                ascii: 1
            }
        });
    }
};
