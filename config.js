export const config = {
    backend: 'https://api.qijieya.cn/meting/',
    proxy: '',
    backends: {
        meting: { base: 'https://api.qijieya.cn/meting/' },
        netease: { base: 'https://zm.wwoyun.cn/' },
    },
    wiki: {
        summaryApi: 'https://zm.wwoyun.cn/song/wiki/summary',
        detailApi: 'https://zm.wwoyun.cn/song/detail',
    },
    services: {
        search: 'netease',
        song: 'meting',
        url: 'meting',
        lyric: 'meting',
        album: 'netease',
        playlist: 'netease',
        artist: 'netease',
        user: 'netease',
        mv: 'netease',
        simi: 'netease',
        suggest: 'netease',
    },
    timeout: 15000,
    retry: { maxRetries: 3, baseDelay: 1000 },
    quality: { levels: [128, 192, 320, 2000], default: 320, download: 320 },
};
