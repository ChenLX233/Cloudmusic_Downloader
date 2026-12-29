import { config as appConfig } from './config.js';

/**
 * 音乐批量下载器主脚本（v3.0 深青液态毛玻璃 + 灵动岛 + 沉底通栏播放栏）
 * - 元数据后端（netease）：兼容 NeteaseCloudMusicApi，负责搜索、歌单详情与曲目列表
 * - 音频后端（meting）：兼容 Meting API，负责音频直链解析（?server=netease&type=url&id=...&br=...）
 * - 灵动岛统一承担：状态指示 / 所有提示文字 / 下载进度（无 alert、无右下角 Toast）
 * - 沉底通栏播放栏：接入真实 <audio> 音频流与原曲时长
 */

// =======================
// 1. 全局状态区
// =======================
const itemsPerPage = 20;
let currentPage = 1;
let totalItems = 0;
let searchType = '1'; // '1' 单曲, '1000' 歌单
let searchKeywords = '';
let playlistState = null;
let currentMode = 'initial'; // 'initial' | 'search' | 'playlist' | 'playlist-songs'

let isDownloading = false;
let cancelDownloadFlag = false;

let selectedSongsIds = [];         // 当前选中的单曲 ID 列表
let allSongsMap = {};              // 歌曲 ID -> { id, name, title, artist, cover }
let selectedPlaylistIds = [];      // 当前选中的歌单 ID 列表
let allPlaylistMap = {};           // 歌单 ID -> playlist 对象
let allSongIdsInPlaylist = [];     // 当前歌单全部歌曲 ID（跨页全选）
let lastSongList = [];             // 当前页歌曲对象缓存

const API_STORAGE_KEY = 'cloudmusic_api_config';
let cloudApi = '';   // 网易云元数据 API（无末尾斜杠）
let metingApi = '';  // Meting 音频解析 API（无末尾斜杠）

// 封面相关
const DEFAULT_COVER = 'https://p2.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg';
const coverCache = new Map();

// 灵动岛通知计时器
let islandNoticeTimer = null;

// 沉底播放栏状态
let currentPlayingSong = null; // { id, title, artist, cover }
let previewQuality = null;     // 仅作用于试听与当前歌曲下载；null 表示暂未单独覆盖，跟随全局默认

// =======================
// 2. 配置解析与基础工具
// =======================
function normalizeApiUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '');
}

function upgradeToHttps(url) {
    if (!url) return url;
    if (url.startsWith('http://')) return 'https://' + url.slice(7);
    return url;
}

function applyProxy(url) {
    if (!url) return url;
    const proxy = String(appConfig?.proxy || '').trim();
    if (!proxy || url.startsWith(proxy)) return url;
    return proxy + encodeURIComponent(url);
}

function isValidHttpUrl(url) {
    if (!url) return true;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

function getDefaultApiConfig() {
    const netease = appConfig?.backends?.netease?.base || '';
    const meting = appConfig?.backends?.meting?.base || appConfig?.backend || '';
    return {
        cloudApi: normalizeApiUrl(netease),
        apiBase: normalizeApiUrl(meting)
    };
}

function getStoredApiConfig() {
    try {
        const raw = localStorage.getItem(API_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return {
            cloudApi: normalizeApiUrl(parsed.cloudApi),
            apiBase: normalizeApiUrl(parsed.apiBase)
        };
    } catch (_) {
        return null;
    }
}

function refreshApiConfig() {
    const defaults = getDefaultApiConfig();
    const stored = getStoredApiConfig();
    cloudApi = (stored && stored.cloudApi) ? stored.cloudApi : defaults.cloudApi;
    metingApi = (stored && stored.apiBase) ? stored.apiBase : defaults.apiBase;
    updateApiStatusIndicator();
}

function getSelectedQuality(isDownload = false) {
    const select = document.getElementById('quality-select');
    const fallback = isDownload
        ? (appConfig?.quality?.download || 320)
        : (appConfig?.quality?.default || 320);
    const val = Number(select?.value || fallback);
    return Number.isFinite(val) && val > 0 ? val : fallback;
}

function getPreviewQuality() {
    if (Number.isFinite(Number(previewQuality)) && Number(previewQuality) > 0) {
        return Number(previewQuality);
    }
    return getSelectedQuality(false);
}

function getQualityLabelById(br) {
    const id = Number(br);
    const select = document.getElementById('quality-select');
    if (select) {
        const match = Array.from(select.options).find(o => Number(o.value) === id);
        if (match) return match.textContent;
    }
    const fallbackLabels = {
        128: '标准 (128k)',
        192: '较高 (192k)',
        320: '极高 (320k)',
        2000: '无损 (FLAC)',
    };
    return fallbackLabels[id] || `${id}k`;
}

function getQualityShortLabelById(br) {
    const id = Number(br);
    if (id >= 2000) return 'FLAC';
    return `${id}k`;
}

function getQualityLabel() {
    return getQualityLabelById(getSelectedQuality(false));
}

function safeFileName(name) {
    return String(name || '未命名').replace(/[\\/:*?"<>|]/g, '_');
}

function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
    const total = Math.floor(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getNowTimeStr() {
    const now = new Date();
    const Y = now.getFullYear();
    const M = String(now.getMonth() + 1).padStart(2, '0');
    const D = String(now.getDate()).padStart(2, '0');
    const h = String(now.getHours()).padStart(2, '0');
    const m = String(now.getMinutes()).padStart(2, '0');
    return `${Y}年${M}月${D}日${h}-${m}`;
}

function normalizeCover(url, size = 200) {
    if (!url) return DEFAULT_COVER;
    const httpsUrl = upgradeToHttps(url);
    if (httpsUrl.includes('?param=')) return httpsUrl;
    return `${httpsUrl}?param=${size}y${size}`;
}

function resolveSongCover(song) {
    const id = String(song.id);
    if (coverCache.has(id)) return coverCache.get(id);
    const url = normalizeCover(song?.al?.picUrl || song?.album?.picUrl || '', 200);
    coverCache.set(id, url);
    return url;
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// =======================
// 3. 灵动岛：统一状态、提示文字与下载进度
// =======================
function updateApiStatusIndicator() {
    const dot = document.getElementById('api-status-dot');
    const btn = document.getElementById('api-settings-btn');
    const idleDot = document.getElementById('island-idle-dot');
    const idleText = document.getElementById('island-idle-text');

    const both = Boolean(cloudApi && metingApi);
    const partial = Boolean(cloudApi || metingApi);

    if (dot) {
        dot.className = 'inline-block w-2 h-2 rounded-full ' + (both ? 'bg-emerald-400' : partial ? 'bg-amber-400' : 'bg-rose-400');
    }
    if (btn) {
        btn.title = both ? 'API 已配置（点击修改）' : partial ? '仅配置了部分 API（点击补全）' : '尚未配置 API（点击设置）';
    }
    if (idleDot) {
        idleDot.className = 'w-2 h-2 rounded-full shrink-0 ' + (both
            ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]'
            : partial ? 'bg-amber-400' : 'bg-rose-400');
    }
    if (idleText) {
        idleText.textContent = '点击设置';
    }
}

function setIslandIdle() {
    clearTimeout(islandNoticeTimer);
    if (isDownloading) return;
    const island = document.getElementById('dynamic-island');
    const idle = document.getElementById('island-idle');
    const notice = document.getElementById('island-notice');
    const prog = document.getElementById('island-progress-view');
    if (!island) return;

    notice.classList.add('hidden');
    notice.classList.remove('flex');
    prog.classList.add('hidden');
    idle.classList.remove('hidden');

    island.style.minWidth = '124px';
    island.style.minHeight = '38px';
    island.style.borderRadius = '9999px';
    island.style.padding = '6px 16px';
    updateApiStatusIndicator();
}

/**
 * 在上方灵动岛展示所有提示文字（完全替代 alert 与右下角 Toast）
 * @param {'info'|'success'|'warn'|'error'} type
 * @param {string} text
 * @param {number} duration
 */
function notifyIsland(type, text, duration = 3000) {
    if (isDownloading) return; // 下载中保持进度展示，避免闪烁打断
    clearTimeout(islandNoticeTimer);

    const island = document.getElementById('dynamic-island');
    const idle = document.getElementById('island-idle');
    const notice = document.getElementById('island-notice');
    const prog = document.getElementById('island-progress-view');
    const iconEl = document.getElementById('island-notice-icon');
    const textEl = document.getElementById('island-notice-text');
    if (!island) return;

    const styles = {
        success: { cls: 'bg-emerald-400/25 text-emerald-200', char: '✓' },
        info:    { cls: 'bg-cyan-400/25 text-cyan-200', char: 'i' },
        warn:    { cls: 'bg-amber-400/25 text-amber-200', char: '!' },
        error:   { cls: 'bg-rose-400/25 text-rose-200', char: '✕' }
    };
    const meta = styles[type] || styles.info;

    iconEl.className = `w-5 h-5 rounded-full ${meta.cls} font-bold flex items-center justify-center shrink-0 text-xs`;
    iconEl.textContent = meta.char;
    textEl.textContent = text;

    idle.classList.add('hidden');
    prog.classList.add('hidden');
    notice.classList.remove('hidden');
    notice.classList.add('flex');

    island.style.minWidth = '240px';
    island.style.minHeight = '40px';
    island.style.borderRadius = '9999px';
    island.style.padding = '7px 16px';

    if (duration > 0) {
        islandNoticeTimer = setTimeout(() => setIslandIdle(), duration);
    }
}

function showIslandProgress(show, percent = 0, title = '正在下载...', sub = '', coverUrl = '') {
    clearTimeout(islandNoticeTimer);
    const island = document.getElementById('dynamic-island');
    const idle = document.getElementById('island-idle');
    const notice = document.getElementById('island-notice');
    const prog = document.getElementById('island-progress-view');
    if (!island) return;

    if (!show) {
        setIslandIdle();
        return;
    }

    idle.classList.add('hidden');
    notice.classList.add('hidden');
    notice.classList.remove('flex');
    prog.classList.remove('hidden');

    island.style.minWidth = 'min(340px, calc(100vw - 24px))';
    island.style.minHeight = '76px';
    island.style.borderRadius = '24px';
    island.style.padding = '8px 14px';

    document.getElementById('island-dl-title').textContent = title;
    document.getElementById('island-dl-sub').textContent = sub;
    document.getElementById('island-dl-pct').textContent = `${Math.round(percent)}%`;
    document.getElementById('island-progress-bar').style.width = `${Math.max(0, Math.min(100, percent))}%`;

    const coverBox = document.getElementById('island-cover-box');
    if (coverUrl) {
        coverBox.innerHTML = `<img src="${coverUrl}" alt="封面" class="w-full h-full object-cover">`;
    } else {
        coverBox.innerHTML = `<span class="text-xs font-bold text-cyan-100">${escapeHtml((title || '音')[0])}</span>`;
    }
}

function ensureApiConfigured(type) {
    refreshApiConfig();
    if (type === 'cloud' && !cloudApi) {
        notifyIsland('warn', '请先配置网易云元数据 API');
        openApiSettingsModal('请先配置「网易云元数据 API（backends.netease.base）」后再进行搜索。');
        return false;
    }
    if (type === 'download' && !metingApi) {
        notifyIsland('warn', '请先配置 Meting 音频解析 API');
        openApiSettingsModal('请先配置「Meting 音频解析 API（backends.meting.base）」后再试听或下载。');
        return false;
    }
    return true;
}

// =======================
// 4. 网络请求与音频解析
// =======================
async function fetchWithRetry(url, options = {}) {
    const maxRetries = appConfig?.retry?.maxRetries ?? 3;
    const baseDelay = appConfig?.retry?.baseDelay ?? 1000;
    const timeout = appConfig?.timeout ?? 15000;
    const targetUrl = applyProxy(upgradeToHttps(url));

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(targetUrl, { ...options, signal: controller.signal });
            clearTimeout(timeoutId);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (data.code !== undefined && data.code !== 200) {
                throw new Error(data.message || `API code ${data.code}`);
            }
            return data;
        } catch (error) {
            clearTimeout(timeoutId);
            if (attempt < maxRetries && error.name !== 'AbortError') {
                const delay = baseDelay * Math.pow(2, attempt - 1);
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            throw error;
        }
    }
}

function buildMetingUrl(params) {
    const url = new URL(metingApi.endsWith('/') ? metingApi : `${metingApi}/`);
    Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '') {
            url.searchParams.set(key, String(value));
        }
    });
    return upgradeToHttps(url.toString());
}

async function resolveAudioUrl(songId, br = 320) {
    const urlService = appConfig?.services?.url || 'meting';
    if (urlService === 'netease' && cloudApi) {
        const brLevel = br >= 2000 ? 999000 : br * 1000;
        const data = await fetchWithRetry(`${cloudApi}/song/url?id=${encodeURIComponent(songId)}&br=${brLevel}`);
        const item = data?.data?.[0];
        if (item?.url) return upgradeToHttps(item.url);
    }

    const reqUrl = applyProxy(buildMetingUrl({ server: 'netease', type: 'url', id: songId, br }));
    const controller = new AbortController();
    const timeout = appConfig?.timeout || 15000;
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch(reqUrl, {
            method: 'GET',
            redirect: 'follow',
            referrerPolicy: 'no-referrer',
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        const finalUrl = response.url;
        if (finalUrl && finalUrl !== reqUrl && !finalUrl.startsWith(metingApi)) {
            try { response.body?.cancel(); } catch (_) {}
            return upgradeToHttps(finalUrl);
        }

        const text = (await response.text()).trim();
        if (text.startsWith('@')) return upgradeToHttps(text.slice(1));
        if (text.startsWith('http://') || text.startsWith('https://')) return upgradeToHttps(text);
        try {
            const parsed = JSON.parse(text);
            const candidate = Array.isArray(parsed) ? parsed[0]?.url : (parsed?.url || parsed?.data?.[0]?.url);
            if (candidate) return upgradeToHttps(candidate);
        } catch (_) {}
        throw new Error('无法解析音频地址');
    } catch (error) {
        clearTimeout(timeoutId);
        throw error;
    }
}

async function detectAudioExtensionFromBlob(blob) {
    try {
        const headerBuf = await blob.slice(0, 16).arrayBuffer();
        const bytes = new Uint8Array(headerBuf);
        if (bytes.length >= 4) {
            // "fLaC"
            if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
                return 'flac';
            }
            // "OggS"
            if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
                return 'ogg';
            }
            // "RIFF....WAVE"
            if (
                bytes.length >= 12 &&
                bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
                bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
            ) {
                return 'wav';
            }
            // MP4 / M4A: "....ftyp"
            if (
                bytes.length >= 8 &&
                bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
            ) {
                return 'm4a';
            }
            // "ID3" or raw MPEG audio frame sync
            if (
                (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
                (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)
            ) {
                return 'mp3';
            }
        }
    } catch (_) {}
    return '';
}

function detectAudioExtension(contentType, audioUrl, br, magicExt = '') {
    // 1. 优先依据真实二进制魔数判断（网易云 CDN 常把 .flac 标成 Content-Type: audio/mpeg）
    if (magicExt) return magicExt;
    // 2. 其次依据实际音频 URL 后缀判断
    try {
        const pathname = new URL(audioUrl).pathname.toLowerCase();
        if (pathname.endsWith('.flac')) return 'flac';
        if (pathname.endsWith('.m4a')) return 'm4a';
        if (pathname.endsWith('.ogg')) return 'ogg';
        if (pathname.endsWith('.wav')) return 'wav';
        if (pathname.endsWith('.mp3')) return 'mp3';
    } catch (_) {}
    // 3. 再退回到 HTTP Content-Type
    if (/flac/i.test(contentType)) return 'flac';
    if (/mp3|mpeg/i.test(contentType)) return 'mp3';
    if (/m4a|aac|mp4/i.test(contentType)) return 'm4a';
    if (/ogg/i.test(contentType)) return 'ogg';
    if (/wav/i.test(contentType)) return 'wav';
    // 4. 最终按目标码率兜底
    return Number(br) >= 2000 ? 'flac' : 'mp3';
}

async function fetchAudioBlob(songId, br = 320) {
    const audioUrl = await resolveAudioUrl(songId, br);
    const fetchUrl = applyProxy(audioUrl);
    const resp = await fetch(fetchUrl, {
        method: 'GET',
        redirect: 'follow',
        referrerPolicy: 'no-referrer'
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const contentType = resp.headers.get('Content-Type') || '';
    const rawBlob = await resp.blob();
    const magicExt = await detectAudioExtensionFromBlob(rawBlob);
    const ext = detectAudioExtension(contentType, audioUrl, br, magicExt);
    const mimeByExt = {
        flac: 'audio/flac',
        mp3: 'audio/mpeg',
        m4a: 'audio/mp4',
        ogg: 'audio/ogg',
        wav: 'audio/wav'
    };
    const expectedMime = mimeByExt[ext];
    const blob = (expectedMime && rawBlob.type !== expectedMime)
        ? rawBlob.slice(0, rawBlob.size, expectedMime)
        : rawBlob;
    return { blob, ext, audioUrl };
}

// =======================
// 4.5 外观偏好、歌词/封面获取与 MP3/FLAC 元数据内嵌
// =======================
const PREFS_STORAGE_KEY = 'cloudmusic_ui_prefs';
const DEFAULT_UI_PREFS = {
    glassAlpha: 0.45,
    glassBlur: 16,
    embedCover: true,
    embedFlacLyrics: true,
    downloadLrcFile: false
};
let uiPrefs = { ...DEFAULT_UI_PREFS };
const coverBytesCache = new Map(); // high-res cover URL -> { bytes, mime, width, height, depth }

function loadUiPrefs() {
    try {
        const raw = localStorage.getItem(PREFS_STORAGE_KEY);
        if (!raw) {
            uiPrefs = { ...DEFAULT_UI_PREFS };
            return;
        }
        const parsed = JSON.parse(raw);
        uiPrefs = {
            glassAlpha: Number.isFinite(Number(parsed.glassAlpha))
                ? Math.max(0.05, Math.min(0.90, Number(parsed.glassAlpha)))
                : DEFAULT_UI_PREFS.glassAlpha,
            glassBlur: Number.isFinite(Number(parsed.glassBlur))
                ? Math.max(0, Math.min(32, Number(parsed.glassBlur)))
                : DEFAULT_UI_PREFS.glassBlur,
            embedCover: typeof parsed.embedCover === 'boolean'
                ? parsed.embedCover
                : DEFAULT_UI_PREFS.embedCover,
            embedFlacLyrics: typeof parsed.embedFlacLyrics === 'boolean'
                ? parsed.embedFlacLyrics
                : DEFAULT_UI_PREFS.embedFlacLyrics,
            downloadLrcFile: typeof parsed.downloadLrcFile === 'boolean'
                ? parsed.downloadLrcFile
                : DEFAULT_UI_PREFS.downloadLrcFile
        };
    } catch (_) {
        uiPrefs = { ...DEFAULT_UI_PREFS };
    }
}

function saveUiPrefs() {
    try {
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(uiPrefs));
    } catch (_) {}
}

function syncPrefsFromSliders() {
    const alphaSlider = document.getElementById('prefs-alpha-slider');
    const blurSlider = document.getElementById('prefs-blur-slider');
    if (alphaSlider) {
        const val = Number(alphaSlider.value) / 100;
        if (Number.isFinite(val)) {
            uiPrefs.glassAlpha = Math.max(0.05, Math.min(0.90, val));
        }
    }
    if (blurSlider) {
        const val = Number(blurSlider.value);
        if (Number.isFinite(val)) {
            uiPrefs.glassBlur = Math.max(0, Math.min(32, val));
        }
    }
}

function applyUiPrefs() {
    const r = 0;
    const g = 111;
    const b = 120;
    const alpha = Math.max(0.05, Math.min(0.90, Number(uiPrefs.glassAlpha)));
    const alphaStrong = Math.min(0.92, alpha + 0.14);
    const alphaMenu = Math.min(0.90, alpha + 0.22);
    const blur = Math.max(0, Math.min(32, Math.round(Number(uiPrefs.glassBlur))));

    const root = document.documentElement.style;
    root.setProperty('--glass-a', alpha.toFixed(2));
    root.setProperty('--glass-bg', `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`);
    root.setProperty('--glass-bg-strong', `rgba(${r}, ${g}, ${b}, ${alphaStrong.toFixed(2)})`);
    root.setProperty('--glass-bg-menu', `rgba(${r}, ${g}, ${b}, ${alphaMenu.toFixed(2)})`);
    root.setProperty('--glass-blur', `${blur}px`);
    root.setProperty('--glass-blur-strong', `${blur + 4}px`);
    root.setProperty('--glass-blur-menu', `${blur + 6}px`);

    const alphaSlider = document.getElementById('prefs-alpha-slider');
    const alphaVal = document.getElementById('prefs-alpha-val');
    const blurSlider = document.getElementById('prefs-blur-slider');
    const blurVal = document.getElementById('prefs-blur-val');
    const coverSwitch = document.getElementById('toggle-embed-cover');
    const flacSwitch = document.getElementById('toggle-flac-lyrics');
    const lrcSwitch = document.getElementById('toggle-download-lrc');

    if (alphaSlider) alphaSlider.value = String(Math.round(alpha * 100));
    if (alphaVal) alphaVal.textContent = alpha.toFixed(2);
    if (blurSlider) blurSlider.value = String(blur);
    if (blurVal) blurVal.textContent = `${blur}px`;
    if (coverSwitch) coverSwitch.setAttribute('aria-checked', String(uiPrefs.embedCover));
    if (flacSwitch) flacSwitch.setAttribute('aria-checked', String(uiPrefs.embedFlacLyrics));
    if (lrcSwitch) lrcSwitch.setAttribute('aria-checked', String(uiPrefs.downloadLrcFile));
}

async function fetchSongLyric(songId) {
    const lyricService = appConfig?.services?.lyric || 'meting';
    if (lyricService === 'meting' && metingApi) {
        try {
            const url = applyProxy(buildMetingUrl({ server: 'netease', type: 'lrc', id: songId }));
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(url, { signal: controller.signal });
            clearTimeout(timer);
            if (resp.ok) {
                const text = (await resp.text()).trim();
                if (text && !text.startsWith('<!') && !text.startsWith('{')) {
                    return text;
                }
            }
        } catch (_) {}
    }

    if (cloudApi) {
        try {
            const data = await fetchWithRetry(`${cloudApi}/lyric?id=${encodeURIComponent(songId)}`);
            const lrc = (data?.lrc?.lyric || '').trim();
            if (lrc) return lrc;
        } catch (_) {}
    }
    return '';
}

function resolveHighResCoverUrl(coverUrl) {
    if (!coverUrl || coverUrl === DEFAULT_COVER || String(coverUrl).includes('5639395138885805')) {
        return '';
    }
    const httpsUrl = upgradeToHttps(String(coverUrl).trim());
    if (!httpsUrl.startsWith('https://') && !httpsUrl.startsWith('http://')) {
        return '';
    }
    if (/([?&])param=\d+y\d+/i.test(httpsUrl)) {
        return httpsUrl.replace(/([?&])param=\d+y\d+/i, '$1param=800y800');
    }
    try {
        const parsed = new URL(httpsUrl);
        if (parsed.hostname.endsWith('music.126.net') && !parsed.searchParams.has('param')) {
            parsed.searchParams.set('param', '800y800');
            return parsed.toString();
        }
    } catch (_) {}
    return httpsUrl;
}

function parseCoverImageInfo(bytes) {
    if (!bytes || bytes.length < 32) return null;
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        let width = 0;
        let height = 0;
        let depth = 24;
        let pos = 2;
        while (pos + 4 < bytes.length) {
            while (pos < bytes.length && bytes[pos] !== 0xff) pos++;
            while (pos < bytes.length && bytes[pos] === 0xff) pos++;
            if (pos >= bytes.length) break;
            const marker = bytes[pos++];
            if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
            if (pos + 2 > bytes.length) break;
            const segLen = (bytes[pos] << 8) | bytes[pos + 1];
            if (segLen < 2 || pos + segLen > bytes.length) break;
            const isSof =
                (marker >= 0xc0 && marker <= 0xc3) ||
                (marker >= 0xc5 && marker <= 0xc7) ||
                (marker >= 0xc9 && marker <= 0xcb) ||
                (marker >= 0xcd && marker <= 0xcf);
            if (isSof && segLen >= 8) {
                const precision = bytes[pos + 2];
                height = (bytes[pos + 3] << 8) | bytes[pos + 4];
                width = (bytes[pos + 5] << 8) | bytes[pos + 6];
                const components = bytes[pos + 7];
                if (precision > 0 && components > 0) depth = precision * components;
                break;
            }
            pos += segLen;
        }
        return { bytes, mime: 'image/jpeg', width, height, depth };
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
        const width = readUint32BE(bytes, 16);
        const height = readUint32BE(bytes, 20);
        const bitDepth = bytes[24] || 8;
        const colorType = bytes[25];
        const channelsByColorType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
        const depth = (channelsByColorType[colorType] || 3) * bitDepth;
        return { bytes, mime: 'image/png', width, height, depth };
    }
    return null;
}

async function fetchCoverImageData(songId, rawCoverUrl = '') {
    let coverUrl = resolveHighResCoverUrl(rawCoverUrl);

    if (!coverUrl && cloudApi && songId) {
        try {
            const data = await fetchWithRetry(`${cloudApi}/song/detail?ids=${encodeURIComponent(songId)}`);
            coverUrl = resolveHighResCoverUrl(data?.songs?.[0]?.al?.picUrl || '');
        } catch (_) {}
    }
    if (!coverUrl && metingApi && songId) {
        try {
            const infoUrl = applyProxy(buildMetingUrl({ server: 'netease', type: 'song', id: songId }));
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(infoUrl, { signal: controller.signal });
            clearTimeout(timer);
            if (resp.ok) {
                const parsed = await resp.json();
                const pic = Array.isArray(parsed) ? parsed[0]?.pic : parsed?.pic;
                coverUrl = resolveHighResCoverUrl(pic || '');
            }
        } catch (_) {}
    }
    if (!coverUrl) return null;

    if (coverBytesCache.has(coverUrl)) {
        return coverBytesCache.get(coverUrl);
    }

    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const resp = await fetch(applyProxy(coverUrl), {
            method: 'GET',
            redirect: 'follow',
            referrerPolicy: 'no-referrer',
            signal: controller.signal
        });
        clearTimeout(timer);
        if (!resp.ok) return null;
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (bytes.length < 32 || bytes.length > 10 * 1024 * 1024) return null;
        const info = parseCoverImageInfo(bytes);
        if (!info) return null;
        if (coverBytesCache.size >= 50) {
            const firstKey = coverBytesCache.keys().next().value;
            if (firstKey !== undefined) coverBytesCache.delete(firstKey);
        }
        coverBytesCache.set(coverUrl, info);
        return info;
    } catch (_) {
        return null;
    }
}

function readUint32LE(bytes, offset) {
    return (
        (bytes[offset]) |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 24)
    ) >>> 0;
}

function writeUint32LE(out, offset, value) {
    out[offset] = value & 0xff;
    out[offset + 1] = (value >>> 8) & 0xff;
    out[offset + 2] = (value >>> 16) & 0xff;
    out[offset + 3] = (value >>> 24) & 0xff;
}

function readUint32BE(bytes, offset) {
    return (
        (bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]
    ) >>> 0;
}

function writeUint32BE(out, offset, value) {
    out[offset] = (value >>> 24) & 0xff;
    out[offset + 1] = (value >>> 16) & 0xff;
    out[offset + 2] = (value >>> 8) & 0xff;
    out[offset + 3] = value & 0xff;
}

function writeSyncsafeUint32(out, offset, value) {
    out[offset] = (value >>> 21) & 0x7f;
    out[offset + 1] = (value >>> 14) & 0x7f;
    out[offset + 2] = (value >>> 7) & 0x7f;
    out[offset + 3] = value & 0x7f;
}

function buildVorbisCommentPayload(vendorBytes, comments) {
    const encoder = new TextEncoder();
    const encodedComments = comments.map(c => encoder.encode(c));
    let totalLen = 4 + vendorBytes.length + 4;
    for (const c of encodedComments) {
        totalLen += 4 + c.length;
    }
    const payload = new Uint8Array(totalLen);
    let pos = 0;
    writeUint32LE(payload, pos, vendorBytes.length);
    pos += 4;
    payload.set(vendorBytes, pos);
    pos += vendorBytes.length;
    writeUint32LE(payload, pos, encodedComments.length);
    pos += 4;
    for (const c of encodedComments) {
        writeUint32LE(payload, pos, c.length);
        pos += 4;
        payload.set(c, pos);
        pos += c.length;
    }
    return payload;
}

function buildFlacPicturePayload(cover) {
    const encoder = new TextEncoder();
    const mimeBytes = encoder.encode(cover.mime);
    const totalLen = 32 + mimeBytes.length + cover.bytes.length;
    const payload = new Uint8Array(totalLen);
    let pos = 0;
    writeUint32BE(payload, pos, 3); // 3 = Cover (front)
    pos += 4;
    writeUint32BE(payload, pos, mimeBytes.length);
    pos += 4;
    payload.set(mimeBytes, pos);
    pos += mimeBytes.length;
    writeUint32BE(payload, pos, 0); // Description length = 0
    pos += 4;
    writeUint32BE(payload, pos, cover.width || 0);
    pos += 4;
    writeUint32BE(payload, pos, cover.height || 0);
    pos += 4;
    writeUint32BE(payload, pos, cover.depth || 24);
    pos += 4;
    writeUint32BE(payload, pos, 0); // Indexed colors = 0
    pos += 4;
    writeUint32BE(payload, pos, cover.bytes.length);
    pos += 4;
    payload.set(cover.bytes, pos);
    return payload;
}

/**
 * 单次扫描将歌词（Vorbis Comment LYRICS）、基础标签与专辑封面（METADATA_BLOCK_PICTURE）写入 FLAC
 */
async function embedMetadataIntoFlac(blob, { lyrics = '', title = '', artist = '', album = '', cover = null } = {}) {
    if (!lyrics && !cover) {
        return { blob, lyricsEmbedded: false, coverEmbedded: false };
    }
    try {
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        // 检查 FLAC 魔数 "fLaC"
        if (bytes.length < 8 || bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43) {
            return { blob, lyricsEmbedded: false, coverEmbedded: false };
        }

        const blocks = [];
        let offset = 4;
        let isLast = false;
        while (!isLast && offset + 4 <= bytes.length) {
            const headerByte = bytes[offset];
            isLast = (headerByte & 0x80) !== 0;
            const blockType = headerByte & 0x7f;
            const blockLen = (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
            offset += 4;
            if (offset + blockLen > bytes.length) {
                return { blob, lyricsEmbedded: false, coverEmbedded: false };
            }
            blocks.push({
                type: blockType,
                data: bytes.subarray(offset, offset + blockLen)
            });
            offset += blockLen;
        }
        if (!isLast || blocks.length === 0) {
            return { blob, lyricsEmbedded: false, coverEmbedded: false };
        }

        const audioFrames = bytes.subarray(offset);
        const encoder = new TextEncoder();
        const decoder = new TextDecoder('utf-8');
        let lyricsEmbedded = false;
        let coverEmbedded = false;
        let modified = false;

        // 1. 写入 / 更新 VORBIS_COMMENT (type = 4)
        let vendorBytes = encoder.encode('Cloudmusic_Downloader');
        let comments = [];
        const vorbisIdx = blocks.findIndex(b => b.type === 4);

        if (vorbisIdx !== -1) {
            const vc = blocks[vorbisIdx].data;
            let pos = 0;
            if (vc.length >= 8) {
                const vendorLen = readUint32LE(vc, pos);
                pos += 4;
                if (pos + vendorLen + 4 <= vc.length) {
                    vendorBytes = vc.slice(pos, pos + vendorLen);
                    pos += vendorLen;
                    const count = readUint32LE(vc, pos);
                    pos += 4;
                    for (let i = 0; i < count && pos + 4 <= vc.length; i++) {
                        const len = readUint32LE(vc, pos);
                        pos += 4;
                        if (pos + len > vc.length) break;
                        const entry = decoder.decode(vc.subarray(pos, pos + len));
                        pos += len;
                        const upper = entry.toUpperCase();
                        if (lyrics && (upper.startsWith('LYRICS=') || upper.startsWith('UNSYNCEDLYRICS='))) {
                            continue;
                        }
                        comments.push(entry);
                    }
                }
            }
        }

        const hasKey = (k) => comments.some(c => c.toUpperCase().startsWith(`${k}=`));
        let commentsChanged = false;
        if (title && !hasKey('TITLE')) { comments.push(`TITLE=${title}`); commentsChanged = true; }
        if (artist && !hasKey('ARTIST')) { comments.push(`ARTIST=${artist}`); commentsChanged = true; }
        if (album && !hasKey('ALBUM')) { comments.push(`ALBUM=${album}`); commentsChanged = true; }
        if (lyrics) {
            comments.push(`LYRICS=${lyrics}`);
            commentsChanged = true;
            lyricsEmbedded = true;
        }

        if (commentsChanged) {
            const newVorbisData = buildVorbisCommentPayload(vendorBytes, comments);
            if (newVorbisData.length <= 0xffffff) {
                if (vorbisIdx !== -1) {
                    blocks[vorbisIdx].data = newVorbisData;
                } else {
                    blocks.splice(Math.min(1, blocks.length), 0, { type: 4, data: newVorbisData });
                }
                modified = true;
            } else {
                lyricsEmbedded = false;
            }
        }

        // 2. 写入 / 更新 METADATA_BLOCK_PICTURE (type = 6, Front Cover = 3)
        if (cover && cover.bytes && cover.mime) {
            const picPayload = buildFlacPicturePayload(cover);
            if (picPayload.length <= 0xffffff) {
                const frontPicIdx = blocks.findIndex(
                    b => b.type === 6 && b.data.length >= 4 && readUint32BE(b.data, 0) === 3
                );
                if (frontPicIdx !== -1) {
                    blocks[frontPicIdx].data = picPayload;
                } else {
                    // 插在末尾 PADDING（type = 1）之前，保持标准布局
                    const padIdx = blocks.findIndex(b => b.type === 1);
                    const insertPos = padIdx !== -1 ? padIdx : blocks.length;
                    blocks.splice(insertPos, 0, { type: 6, data: picPayload });
                }
                coverEmbedded = true;
                modified = true;
            }
        }

        if (!modified) {
            return { blob, lyricsEmbedded: false, coverEmbedded: false };
        }

        let totalSize = 4 + audioFrames.length;
        for (const b of blocks) {
            totalSize += 4 + b.data.length;
        }

        const out = new Uint8Array(totalSize);
        out[0] = 0x66; out[1] = 0x4c; out[2] = 0x61; out[3] = 0x43;
        let outPos = 4;
        blocks.forEach((b, idx) => {
            const lastFlag = idx === blocks.length - 1 ? 0x80 : 0x00;
            const len = b.data.length;
            out[outPos] = lastFlag | (b.type & 0x7f);
            out[outPos + 1] = (len >>> 16) & 0xff;
            out[outPos + 2] = (len >>> 8) & 0xff;
            out[outPos + 3] = len & 0xff;
            outPos += 4;
            out.set(b.data, outPos);
            outPos += len;
        });
        out.set(audioFrames, outPos);

        return {
            blob: new Blob([out], { type: 'audio/flac' }),
            lyricsEmbedded,
            coverEmbedded
        };
    } catch (_) {
        return { blob, lyricsEmbedded: false, coverEmbedded: false };
    }
}

function encodeUtf16LeWithBom(str) {
    const out = new Uint8Array(2 + str.length * 2);
    out[0] = 0xff;
    out[1] = 0xfe;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        out[2 + i * 2] = code & 0xff;
        out[3 + i * 2] = (code >>> 8) & 0xff;
    }
    return out;
}

function buildId3v23Frame(frameId, payload) {
    const frame = new Uint8Array(10 + payload.length);
    for (let i = 0; i < 4; i++) {
        frame[i] = frameId.charCodeAt(i) & 0x7f;
    }
    writeUint32BE(frame, 4, payload.length);
    frame[8] = 0x00;
    frame[9] = 0x00;
    frame.set(payload, 10);
    return frame;
}

function buildId3v23TextFrame(frameId, text) {
    const encoded = encodeUtf16LeWithBom(String(text));
    const payload = new Uint8Array(1 + encoded.length);
    payload[0] = 0x01; // UTF-16 with BOM
    payload.set(encoded, 1);
    return buildId3v23Frame(frameId, payload);
}

function buildId3v23ApicFrame(cover) {
    const encoder = new TextEncoder();
    const mimeBytes = encoder.encode(cover.mime);
    // [encoding=0x00 (Latin-1)] [mime ASCII] [0x00] [picType=0x03 (Front Cover)] [desc=0x00] [image bytes]
    const payload = new Uint8Array(1 + mimeBytes.length + 1 + 1 + 1 + cover.bytes.length);
    let pos = 0;
    payload[pos++] = 0x00;
    payload.set(mimeBytes, pos);
    pos += mimeBytes.length;
    payload[pos++] = 0x00;
    payload[pos++] = 0x03;
    payload[pos++] = 0x00;
    payload.set(cover.bytes, pos);
    return buildId3v23Frame('APIC', payload);
}

/**
 * 将基础标签（TIT2 / TPE1 / TALB）与专辑封面（APIC）以标准 ID3v2.3.0 格式写入 MP3
 */
async function embedMetadataIntoMp3(blob, { title = '', artist = '', album = '', cover = null } = {}) {
    if (!cover || !cover.bytes || !cover.mime) {
        return { blob, coverEmbedded: false };
    }
    try {
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.length < 16) {
            return { blob, coverEmbedded: false };
        }

        // 跳过文件开头的既有 ID3v2 标签，保留完整 MPEG 音频帧与尾部数据
        let audioOffset = 0;
        while (
            audioOffset + 10 <= bytes.length &&
            bytes[audioOffset] === 0x49 &&
            bytes[audioOffset + 1] === 0x44 &&
            bytes[audioOffset + 2] === 0x33 &&
            bytes[audioOffset + 3] <= 4 &&
            bytes[audioOffset + 4] !== 0xff &&
            (bytes[audioOffset + 6] & 0x80) === 0 &&
            (bytes[audioOffset + 7] & 0x80) === 0 &&
            (bytes[audioOffset + 8] & 0x80) === 0 &&
            (bytes[audioOffset + 9] & 0x80) === 0
        ) {
            const tagSize =
                ((bytes[audioOffset + 6] & 0x7f) << 21) |
                ((bytes[audioOffset + 7] & 0x7f) << 14) |
                ((bytes[audioOffset + 8] & 0x7f) << 7) |
                (bytes[audioOffset + 9] & 0x7f);
            const hasFooter = bytes[audioOffset + 3] === 4 && (bytes[audioOffset + 5] & 0x10) !== 0;
            const nextOffset = audioOffset + 10 + tagSize + (hasFooter ? 10 : 0);
            if (nextOffset <= audioOffset || nextOffset >= bytes.length) {
                return { blob, coverEmbedded: false };
            }
            audioOffset = nextOffset;
        }

        const frames = [];
        if (title) frames.push(buildId3v23TextFrame('TIT2', title));
        if (artist) frames.push(buildId3v23TextFrame('TPE1', artist));
        if (album) frames.push(buildId3v23TextFrame('TALB', album));
        frames.push(buildId3v23ApicFrame(cover));

        let framesSize = 0;
        for (const f of frames) framesSize += f.length;
        if (framesSize > 0x0fffffff) {
            return { blob, coverEmbedded: false };
        }

        const audioBytes = bytes.subarray(audioOffset);
        const out = new Uint8Array(10 + framesSize + audioBytes.length);
        out[0] = 0x49; out[1] = 0x44; out[2] = 0x33; // "ID3"
        out[3] = 0x03; out[4] = 0x00;                // ID3v2.3.0
        out[5] = 0x00;                               // Flags
        writeSyncsafeUint32(out, 6, framesSize);

        let pos = 10;
        for (const f of frames) {
            out.set(f, pos);
            pos += f.length;
        }
        out.set(audioBytes, pos);

        return {
            blob: new Blob([out], { type: 'audio/mpeg' }),
            coverEmbedded: true
        };
    } catch (_) {
        return { blob, coverEmbedded: false };
    }
}

async function prepareSongDownloadAssets(songId, br, meta = {}) {
    // 封面与音频并行拉取，几乎不增加额外等待时间
    const coverPromise = uiPrefs.embedCover
        ? fetchCoverImageData(songId, meta.cover)
        : Promise.resolve(null);

    const { blob: rawBlob, ext, audioUrl } = await fetchAudioBlob(songId, br);
    let finalBlob = rawBlob;
    let lrcText = '';
    let lyricsEmbedded = false;
    let coverEmbedded = false;

    const needLyric = (ext === 'flac' && uiPrefs.embedFlacLyrics) || uiPrefs.downloadLrcFile;
    const [fetchedLyric, coverData] = await Promise.all([
        needLyric ? fetchSongLyric(songId) : Promise.resolve(''),
        (ext === 'flac' || ext === 'mp3') ? coverPromise : Promise.resolve(null)
    ]);
    lrcText = fetchedLyric;

    if (ext === 'flac') {
        const res = await embedMetadataIntoFlac(rawBlob, {
            lyrics: uiPrefs.embedFlacLyrics ? lrcText : '',
            title: meta.title || '',
            artist: meta.artist || '',
            album: meta.album || '',
            cover: coverData
        });
        finalBlob = res.blob;
        lyricsEmbedded = res.lyricsEmbedded;
        coverEmbedded = res.coverEmbedded;
    } else if (ext === 'mp3' && coverData) {
        const res = await embedMetadataIntoMp3(rawBlob, {
            title: meta.title || '',
            artist: meta.artist || '',
            album: meta.album || '',
            cover: coverData
        });
        finalBlob = res.blob;
        coverEmbedded = res.coverEmbedded;
    }

    return {
        blob: finalBlob,
        ext,
        audioUrl,
        lrcText: uiPrefs.downloadLrcFile ? lrcText : '',
        lyricsEmbedded,
        coverEmbedded
    };
}

// =======================
// 5. 视图显隐、骨架屏与底部操作坞
// =======================
function showResultsCard(show) {
    const card = document.getElementById('results-card');
    if (show) {
        card.classList.remove('hidden');
        card.classList.add('flex');
    } else {
        card.classList.add('hidden');
        card.classList.remove('flex');
    }
    updateToolbarButtons();
    updateActionDock();
}

function updateToolbarButtons() {
    const backBtn = document.getElementById('back-btn');
    const selectAllBtn = document.getElementById('select-all-btn');
    const selectPageBtn = document.getElementById('select-page-btn');

    const isPlaylistDetail = currentMode === 'playlist-songs';
    const isPlaylistList = currentMode === 'playlist';

    backBtn.classList.toggle('hidden', !isPlaylistDetail);
    backBtn.classList.toggle('inline-flex', isPlaylistDetail);

    selectAllBtn.classList.toggle('hidden', !(isPlaylistDetail || isPlaylistList));
    if (isPlaylistList) {
        selectPageBtn.textContent = '全选本页歌单';
        selectAllBtn.textContent = '全选全部歌单';
    } else if (isPlaylistDetail) {
        selectPageBtn.textContent = '全选本页';
        selectAllBtn.textContent = selectedSongsIds.length > 0 && selectedSongsIds.length === allSongIdsInPlaylist.length
            ? '取消全选'
            : `全选歌单 (${playlistState?.trackCount || totalItems})`;
    } else {
        selectPageBtn.textContent = '全选本页';
    }
}

function updateActionDock() {
    const dock = document.getElementById('action-dock');
    const countEl = document.getElementById('dock-count');
    const unitEl = document.getElementById('dock-unit');
    const qualityEl = document.getElementById('dock-quality-label');
    const actionTextEl = document.getElementById('dock-action-text');
    const downloadBtn = document.getElementById('download-btn');

    const isPlaylist = currentMode === 'playlist';
    const count = isPlaylist ? selectedPlaylistIds.length : selectedSongsIds.length;

    countEl.textContent = count;
    unitEl.textContent = isPlaylist ? '个歌单' : '首';
    qualityEl.textContent = getQualityLabel();
    actionTextEl.textContent = isPlaylist ? '打包所选歌单' : '打包下载 ZIP';
    downloadBtn.onclick = isPlaylist ? downloadSelectedPlaylists : downloadSelectedSongs;

    dock.classList.toggle('visible', count > 0);
}

function renderSkeleton() {
    showResultsCard(true);
    const resultsDiv = document.getElementById('search-results');
    const paginationDiv = document.getElementById('pagination');
    paginationDiv.classList.add('hidden');
    resultsDiv.innerHTML = Array.from({ length: 8 }).map(() => `
        <div class="flex items-center gap-3 p-2.5 rounded-[14px]">
            <div class="w-[18px] h-[18px] rounded-[6px] skeleton shrink-0"></div>
            <div class="w-11 h-11 rounded-[10px] skeleton shrink-0"></div>
            <div class="flex-1 space-y-2">
                <div class="h-3.5 w-44 max-w-[65%] rounded skeleton"></div>
                <div class="h-2.5 w-28 rounded skeleton"></div>
            </div>
            <div class="w-8 h-8 rounded-full skeleton"></div>
            <div class="w-8 h-8 rounded-full skeleton"></div>
        </div>
    `).join('');
}

// =======================
// 6. 搜索、歌单与分页渲染
// =======================
function setSearchTypeUI(type) {
    searchType = type;
    document.getElementById('search-type').value = type;
    document.getElementById('seg-slider').style.transform = type === '1' ? 'translateX(0%)' : 'translateX(100%)';
    document.getElementById('tab-song').className = type === '1'
        ? 'relative z-10 py-1.5 text-xs font-semibold text-white transition-colors'
        : 'relative z-10 py-1.5 text-xs font-semibold text-cyan-100/70 transition-colors';
    document.getElementById('tab-playlist').className = type === '1000'
        ? 'relative z-10 py-1.5 text-xs font-semibold text-white transition-colors'
        : 'relative z-10 py-1.5 text-xs font-semibold text-cyan-100/70 transition-colors';
}

async function triggerSearch() {
    searchType = document.getElementById('search-type').value;
    searchKeywords = document.getElementById('search-input').value.trim();
    if (!searchKeywords) {
        notifyIsland('warn', '请输入搜索关键词或歌单 ID');
        document.getElementById('search-input').focus();
        return;
    }
    if (!ensureApiConfigured('cloud')) return;

    currentPage = 1;
    selectedSongsIds = [];
    allSongsMap = {};
    selectedPlaylistIds = [];
    allPlaylistMap = {};
    allSongIdsInPlaylist = [];
    updateActionDock();

    if (searchType === '1000' && /^\d{5,}$/.test(searchKeywords)) {
        currentMode = 'playlist-songs';
        await tryOpenPlaylistById(searchKeywords);
    } else {
        currentMode = searchType === '1' ? 'search' : 'playlist';
        await searchMusic();
    }
}

async function searchMusic() {
    renderSkeleton();
    notifyIsland('info', `正在搜索「${searchKeywords}」...`, 0);
    const offset = (currentPage - 1) * itemsPerPage;
    try {
        const data = await fetchWithRetry(
            `${cloudApi}/cloudsearch?keywords=${encodeURIComponent(searchKeywords)}&type=${searchType}&limit=${itemsPerPage}&offset=${offset}`
        );
        if (searchType === '1') {
            lastSongList = data?.result?.songs || [];
            totalItems = data?.result?.songCount || 0;
            document.getElementById('list-heading').textContent = `单曲搜索 · ${searchKeywords}（共 ${totalItems} 首）`;
            document.getElementById('list-subheading').textContent = '勾选歌曲唤出底部打包坞 · 右侧按钮支持原地下载与沉底试听';
            displaySongs(lastSongList);
        } else {
            const playlists = data?.result?.playlists || [];
            totalItems = data?.result?.playlistCount || 0;
            playlistState = { playlists, page: currentPage, keywords: searchKeywords };
            document.getElementById('list-heading').textContent = `歌单搜索 · ${searchKeywords}（共 ${totalItems} 个）`;
            document.getElementById('list-subheading').textContent = '勾选歌单批量打包，或点击整行进入歌单详情页';
            displayPlaylists(playlists);
        }
        renderPagination();
        showResultsCard(true);
        notifyIsland('success', `已加载第 ${currentPage} 页结果`, 1800);
    } catch (error) {
        showResultsCard(false);
        notifyIsland('error', error.name === 'AbortError' ? '搜索超时，请稍后重试' : `搜索失败：${error.message || '请检查网络或 API 设置'}`, 4000);
    }
}

async function tryOpenPlaylistById(playlistId) {
    renderSkeleton();
    notifyIsland('info', `正在读取歌单 #${playlistId}...`, 0);
    try {
        const data = await fetchWithRetry(`${cloudApi}/playlist/detail?id=${playlistId}`);
        if (data?.playlist) {
            currentMode = 'playlist-songs';
            playlistState = {
                id: playlistId,
                name: data.playlist.name,
                trackCount: data.playlist.trackCount,
                page: currentPage
            };
            await openPlaylist(playlistId, data.playlist.name, data.playlist.trackCount);
        } else {
            currentMode = 'playlist';
            await searchMusic();
        }
    } catch (error) {
        notifyIsland('warn', '未直接匹配到该歌单 ID，转为关键词搜索', 2400);
        currentMode = 'playlist';
        await searchMusic();
    }
}

function displaySongs(songs) {
    const resultsDiv = document.getElementById('search-results');
    resultsDiv.innerHTML = '';
    if (!songs || songs.length === 0) {
        resultsDiv.innerHTML = `
            <div class="py-12 text-center space-y-2">
                <div class="w-12 h-12 mx-auto rounded-2xl bg-white/10 border border-white/15 flex items-center justify-center text-lg">♪</div>
                <p class="text-sm font-semibold">未找到匹配歌曲</p>
                <p class="text-xs text-cyan-100/70">尝试更换关键词或检查 API 设置</p>
            </div>`;
        return;
    }

    songs.forEach((song, idx) => {
        const idStr = String(song.id);
        const artists = song.ar ? song.ar.map(a => a.name).join(', ') : (song.artists ? song.artists.map(a => a.name).join(', ') : '未知歌手');
        const albumName = song?.al?.name || song?.album?.name || '';
        const checked = selectedSongsIds.includes(idStr) ? 'checked' : '';
        const coverUrl = resolveSongCover(song);
        const fullName = `${song.name} - ${artists}`;
        const isCurrent = currentPlayingSong && currentPlayingSong.id === idStr;
        const audio = document.getElementById('preview-audio');
        const isPlayingThis = isCurrent && audio && !audio.paused;

        allSongsMap[idStr] = {
            id: idStr,
            name: fullName,
            title: song.name,
            artist: artists,
            album: albumName,
            cover: coverUrl
        };

        const row = document.createElement('div');
        row.className = 'row-enter song-row flex items-center gap-3 p-2 sm:p-2.5 rounded-[14px] cursor-pointer';
        row.style.animationDelay = `${idx * 22}ms`;
        row.dataset.songId = idStr;
        row.innerHTML = `
            <input type="checkbox" class="song-checkbox custom-check" data-id="${idStr}" ${checked}>
            <img src="${coverUrl}" alt="封面" loading="lazy" class="w-11 h-11 rounded-[10px] object-cover shrink-0 shadow-sm bg-white/10">
            <div class="min-w-0 flex-1 song-title-area">
                <div class="flex items-center gap-1.5 min-w-0">
                    <span class="text-sm font-semibold truncate ${isCurrent ? 'text-cyan-200' : 'text-white'}">${escapeHtml(song.name)}</span>
                </div>
                <p class="text-xs text-cyan-100/70 truncate mt-0.5">${escapeHtml(artists)}${albumName ? ` · ${escapeHtml(albumName)}` : ''}</p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" class="download-btn tactile btn-t3 btn-t3-dl w-8 h-8 rounded-full flex items-center justify-center" data-id="${idStr}" data-name="${escapeHtml(fullName)}" title="单首下载">
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"></path>
                    </svg>
                </button>
                <button type="button" class="preview-btn tactile ${isPlayingThis ? 'bg-cyan-400 text-slate-950 border border-cyan-200 shadow' : 'btn-t3 btn-t3-play'} w-8 h-8 rounded-full flex items-center justify-center" data-id="${idStr}" title="沉底试听">
                    ${isPlayingThis
                        ? '<div class="flex items-end gap-0.5 h-3"><span class="eq-bar w-0.5 h-full bg-slate-950 rounded-full"></span><span class="eq-bar w-0.5 h-full bg-slate-950 rounded-full"></span><span class="eq-bar w-0.5 h-full bg-slate-950 rounded-full"></span></div>'
                        : '<svg class="w-4 h-4 ml-0.5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"></path></svg>'}
                </button>
            </div>
        `;
        resultsDiv.appendChild(row);
    });
}

function displayPlaylists(playlists) {
    allPlaylistMap = {};
    const resultsDiv = document.getElementById('search-results');
    resultsDiv.innerHTML = '';
    if (!playlists || playlists.length === 0) {
        resultsDiv.innerHTML = `
            <div class="py-12 text-center space-y-2">
                <div class="w-12 h-12 mx-auto rounded-2xl bg-white/10 border border-white/15 flex items-center justify-center text-lg">♪</div>
                <p class="text-sm font-semibold">未找到匹配歌单</p>
            </div>`;
        return;
    }

    playlists.forEach((playlist, idx) => {
        const pidStr = String(playlist.id);
        allPlaylistMap[pidStr] = playlist;
        const checked = selectedPlaylistIds.includes(pidStr) ? 'checked' : '';
        const immediateCover = playlist.coverImgUrl ? normalizeCover(playlist.coverImgUrl, 200) : DEFAULT_COVER;
        const creator = playlist?.creator?.nickname || '';

        const row = document.createElement('div');
        row.className = 'row-enter song-row flex items-center gap-3 p-2.5 rounded-[14px] cursor-pointer';
        row.style.animationDelay = `${idx * 24}ms`;
        row.dataset.id = pidStr;
        row.innerHTML = `
            <input type="checkbox" class="playlist-checkbox custom-check" data-id="${pidStr}" ${checked}>
            <img src="${immediateCover}" data-pl-cover="${pidStr}" alt="封面" loading="lazy" class="w-12 h-12 rounded-[12px] object-cover shrink-0 shadow-sm bg-white/10">
            <div class="min-w-0 flex-1">
                <div class="text-sm font-semibold truncate text-white">${escapeHtml(playlist.name)}</div>
                <p class="text-xs text-cyan-100/70 truncate mt-0.5">${creator ? `by ${escapeHtml(creator)} · ` : ''}共 ${playlist.trackCount || 0} 首 · ID: ${pidStr}</p>
            </div>
            <span class="btn-t3 text-xs px-2.5 py-1 rounded-full shrink-0">查看 →</span>
        `;

        row.addEventListener('click', (event) => {
            if (event.target.closest('input[type="checkbox"]')) return;
            currentMode = 'playlist-songs';
            playlistState = { ...playlistState, id: pidStr, name: playlist.name, trackCount: playlist.trackCount };
            currentPage = 1;
            selectedSongsIds = [];
            allSongsMap = {};
            allSongIdsInPlaylist = [];
            openPlaylist(pidStr, playlist.name, playlist.trackCount);
        });

        resultsDiv.appendChild(row);

        if (!playlist.coverImgUrl && playlist.trackCount > 0) {
            (async () => {
                try {
                    const detail = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${pidStr}&limit=1&offset=0`);
                    const firstCover = detail?.songs?.[0]?.al?.picUrl;
                    if (firstCover) {
                        const imgEl = resultsDiv.querySelector(`img[data-pl-cover="${pidStr}"]`);
                        if (imgEl) imgEl.src = normalizeCover(firstCover, 200);
                    }
                } catch (_) {}
            })();
        }
    });
}

function renderPagination() {
    const paginationDiv = document.getElementById('pagination');
    paginationDiv.innerHTML = '';
    const totalPages = Math.ceil(totalItems / itemsPerPage);
    if (totalPages <= 1) {
        paginationDiv.classList.add('hidden');
        return;
    }
    paginationDiv.classList.remove('hidden');

    const maxButtons = 9;
    const pages = [];
    if (totalPages <= maxButtons) {
        for (let i = 1; i <= totalPages; i++) pages.push(i);
    } else {
        pages.push(1);
        let start = Math.max(2, currentPage - 2);
        let end = Math.min(totalPages - 1, currentPage + 2);
        if (start > 2) pages.push('...');
        for (let i = start; i <= end; i++) pages.push(i);
        if (end < totalPages - 1) pages.push('...');
        pages.push(totalPages);
    }

    pages.forEach(p => {
        if (p === '...') {
            const span = document.createElement('span');
            span.textContent = '…';
            span.className = 'px-1.5 text-cyan-100/60';
            paginationDiv.appendChild(span);
            return;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = p;
        btn.className = `tactile min-w-[32px] h-8 px-2 rounded-[10px] text-xs ${p === currentPage ? 'bg-cyan-400 text-slate-950 font-bold shadow' : 'btn-t2'}`;
        btn.addEventListener('click', () => {
            if (p === currentPage) return;
            currentPage = p;
            updatePagination();
        });
        paginationDiv.appendChild(btn);
    });
}

function updatePagination() {
    if (currentMode === 'playlist-songs' && playlistState) {
        openPlaylist(playlistState.id, playlistState.name, playlistState.trackCount);
    } else {
        searchMusic();
    }
}

async function openPlaylist(playlistId, playlistName, trackCount) {
    renderSkeleton();
    const offset = (currentPage - 1) * itemsPerPage;
    try {
        const data = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${playlistId}&limit=${itemsPerPage}&offset=${offset}`);
        lastSongList = data?.songs || [];
        totalItems = trackCount || lastSongList.length;
        document.getElementById('list-heading').textContent = playlistName;
        document.getElementById('list-subheading').textContent = `歌单 ID: ${playlistId} · 共 ${totalItems} 首曲目 · 支持跨页全选`;
        displaySongs(lastSongList);
        renderPagination();
        showResultsCard(true);
        notifyIsland('success', `已打开歌单「${playlistName}」`, 1800);
    } catch (error) {
        showResultsCard(false);
        notifyIsland('error', error.name === 'AbortError' ? '加载歌单超时，请稍后重试' : '获取歌单失败，请检查网络或 API 设置', 4000);
    }
}

async function selectPageHandler() {
    const resultsDiv = document.getElementById('search-results');
    if (currentMode === 'playlist') {
        const boxes = Array.from(resultsDiv.querySelectorAll('.playlist-checkbox'));
        const pageIds = boxes.map(cb => String(cb.dataset.id));
        const allSelected = pageIds.length > 0 && pageIds.every(id => selectedPlaylistIds.includes(id));
        if (allSelected) {
            selectedPlaylistIds = selectedPlaylistIds.filter(id => !pageIds.includes(id));
        } else {
            pageIds.forEach(id => { if (!selectedPlaylistIds.includes(id)) selectedPlaylistIds.push(id); });
        }
        boxes.forEach(cb => { cb.checked = selectedPlaylistIds.includes(String(cb.dataset.id)); });
    } else {
        const boxes = Array.from(resultsDiv.querySelectorAll('.song-checkbox'));
        const pageIds = boxes.map(cb => String(cb.dataset.id));
        const allSelected = pageIds.length > 0 && pageIds.every(id => selectedSongsIds.includes(id));
        if (allSelected) {
            selectedSongsIds = selectedSongsIds.filter(id => !pageIds.includes(id));
        } else {
            pageIds.forEach(id => { if (!selectedSongsIds.includes(id)) selectedSongsIds.push(id); });
        }
        boxes.forEach(cb => { cb.checked = selectedSongsIds.includes(String(cb.dataset.id)); });
    }
    updateActionDock();
    updateToolbarButtons();
}

async function selectAllHandler() {
    if (!ensureApiConfigured('cloud')) return;
    if (currentMode === 'playlist') {
        notifyIsland('info', '正在拉取全部搜索歌单...', 0);
        try {
            let allIds = [];
            let fullMap = {};
            const perPage = 100;
            const maxFetch = Math.min(totalItems, 500);
            for (let i = 0; i < maxFetch; i += perPage) {
                const data = await fetchWithRetry(
                    `${cloudApi}/cloudsearch?keywords=${encodeURIComponent(searchKeywords)}&type=1000&limit=${perPage}&offset=${i}`
                );
                const items = data?.result?.playlists || [];
                items.forEach(p => {
                    const pid = String(p.id);
                    allIds.push(pid);
                    fullMap[pid] = p;
                });
            }
            if (selectedPlaylistIds.length === allIds.length) {
                selectedPlaylistIds = [];
                notifyIsland('info', '已取消全选歌单', 1600);
            } else {
                selectedPlaylistIds = [...allIds];
                allPlaylistMap = fullMap;
                notifyIsland('success', `已全选 ${allIds.length} 个歌单`, 2000);
            }
            displayPlaylists(playlistState?.playlists || []);
            updateActionDock();
        } catch (_) {
            notifyIsland('error', '全选歌单失败，请稍后重试', 3000);
        }
        return;
    }

    if (currentMode === 'playlist-songs' && playlistState?.id) {
        if (!allSongIdsInPlaylist.length) {
            notifyIsland('info', '正在加载歌单全部曲目索引...', 0);
            try {
                const detail = await fetchWithRetry(`${cloudApi}/playlist/detail?id=${playlistState.id}`);
                const total = detail?.playlist?.trackCount || 0;
                const perPage = 1000;
                let allIds = [];
                for (let i = 0; i < total; i += perPage) {
                    const tracks = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${playlistState.id}&limit=${perPage}&offset=${i}`);
                    const songs = tracks?.songs || [];
                    songs.forEach(s => {
                        const idStr = String(s.id);
                        const artists = s.ar ? s.ar.map(a => a.name).join(', ') : (s.artists ? s.artists.map(a => a.name).join(', ') : '');
                        allSongsMap[idStr] = {
                            id: idStr,
                            name: artists ? `${s.name} - ${artists}` : s.name,
                            title: s.name,
                            artist: artists,
                            album: s?.al?.name || s?.album?.name || '',
                            cover: resolveSongCover(s)
                        };
                    });
                    allIds = allIds.concat(songs.map(s => String(s.id)));
                }
                allSongIdsInPlaylist = allIds;
            } catch (_) {
                notifyIsland('error', '拉取歌单曲目失败，请稍后重试', 3000);
                return;
            }
        }
        if (selectedSongsIds.length === allSongIdsInPlaylist.length) {
            selectedSongsIds = [];
            notifyIsland('info', '已取消全选', 1600);
        } else {
            selectedSongsIds = [...allSongIdsInPlaylist];
            notifyIsland('success', `已全选歌单内全部 ${selectedSongsIds.length} 首歌曲`, 2000);
        }
        displaySongs(lastSongList);
        updateToolbarButtons();
        updateActionDock();
    }
}

function backHandler() {
    currentMode = 'playlist';
    currentPage = playlistState?.page || 1;
    searchKeywords = playlistState?.keywords || searchKeywords;
    selectedSongsIds = [];
    allSongsMap = {};
    allSongIdsInPlaylist = [];
    updateActionDock();
    searchMusic();
}

// =======================
// 7. 下载功能（原地环形单曲 + 灵动岛批量打包）
// =======================
async function singleDownloadWithMorph(songId, fileNameOrigin, btnEl, overrideBr = null) {
    if (!ensureApiConfigured('download')) return;
    if (btnEl && btnEl.dataset.busy === '1') return;

    const br = (Number.isFinite(Number(overrideBr)) && Number(overrideBr) > 0)
        ? Number(overrideBr)
        : getSelectedQuality(true);
    if (btnEl) {
        btnEl.dataset.busy = '1';
        btnEl.className = 'download-btn tactile w-8 h-8 rounded-full bg-white/15 border border-white/30 flex items-center justify-center';
        const r = 9, c = 2 * Math.PI * r;
        btnEl.innerHTML = `<svg class="w-5 h-5 animate-spin" viewBox="0 0 24 24"><circle cx="12" cy="12" r="${r}" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="2.5"/><circle cx="12" cy="12" r="${r}" fill="none" stroke="#67e8f9" stroke-width="2.5" stroke-dasharray="${c}" stroke-dashoffset="${c * 0.65}" stroke-linecap="round"/></svg>`;
    }
    notifyIsland('info', `正在下载（${getQualityShortLabelById(br)}）：${fileNameOrigin}`, 0);

    try {
        const songMeta = allSongsMap[String(songId)]
            || (currentPlayingSong && currentPlayingSong.id === String(songId) ? currentPlayingSong : {});
        const { blob, ext, lrcText, lyricsEmbedded, coverEmbedded } = await prepareSongDownloadAssets(songId, br, {
            title: songMeta.title,
            artist: songMeta.artist,
            album: songMeta.album,
            cover: songMeta.cover
        });
        const baseName = safeFileName(fileNameOrigin);
        const filename = `${baseName}.${ext}`;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);

        if (lrcText) {
            const lrcBlob = new Blob([lrcText], { type: 'text/plain;charset=utf-8' });
            const lrcLink = document.createElement('a');
            lrcLink.href = URL.createObjectURL(lrcBlob);
            lrcLink.download = `${baseName}.lrc`;
            setTimeout(() => {
                lrcLink.click();
                setTimeout(() => URL.revokeObjectURL(lrcLink.href), 5000);
            }, 250);
        }

        const embeddedTags = [];
        if (lyricsEmbedded) embeddedTags.push('歌词');
        if (coverEmbedded) embeddedTags.push('封面');
        const embeddedSuffix = embeddedTags.length ? `（已内嵌${embeddedTags.join('、')}）` : '';
        notifyIsland('success', `下载完成：${filename}${embeddedSuffix}${lrcText ? ' + .lrc' : ''}`, 2800);
        if (btnEl) {
            btnEl.className = 'download-btn tactile w-8 h-8 rounded-full bg-emerald-400 text-slate-950 flex items-center justify-center shadow';
            btnEl.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.6" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"></path></svg>';
            setTimeout(() => {
                btnEl.dataset.busy = '0';
                btnEl.className = 'download-btn tactile btn-t3 btn-t3-dl w-8 h-8 rounded-full flex items-center justify-center';
                btnEl.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"></path></svg>';
            }, 1800);
        }
    } catch (error) {
        notifyIsland('error', `下载失败：${error.message || '请检查网络或 API 设置'}`, 3600);
        if (btnEl) {
            btnEl.dataset.busy = '0';
            btnEl.className = 'download-btn tactile btn-t3 btn-t3-dl w-8 h-8 rounded-full flex items-center justify-center';
            btnEl.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"></path></svg>';
        }
    }
}

async function downloadSelectedSongs() {
    const selectedSongs = selectedSongsIds.map(id => allSongsMap[id]).filter(Boolean);
    if (selectedSongs.length === 0) {
        notifyIsland('warn', '请先选择需要下载的歌曲');
        return;
    }
    if (!ensureApiConfigured('download')) return;
    if (isDownloading) {
        notifyIsland('warn', '已有下载任务正在进行中');
        return;
    }

    const br = getSelectedQuality(true);
    isDownloading = true;
    cancelDownloadFlag = false;
    showIslandProgress(true, 0, '准备批量下载...', `共 ${selectedSongs.length} 首 · ${getQualityLabel()}`);

    try {
        const zip = new JSZip();
        const total = selectedSongs.length;
        let successCount = 0;
        const startTime = Date.now();

        for (let i = 0; i < total; i++) {
            if (cancelDownloadFlag) break;
            const song = selectedSongs[i];
            const pctBefore = Math.round((i / total) * 100);
            showIslandProgress(true, pctBefore, song.name, `正在下载 ${i + 1}/${total} · ${getQualityLabel()}`, song.cover);

            try {
                const { blob, ext, lrcText } = await prepareSongDownloadAssets(song.id, br, {
                    title: song.title,
                    artist: song.artist,
                    album: song.album,
                    cover: song.cover
                });
                const baseName = safeFileName(song.name);
                zip.file(`${baseName}.${ext}`, blob);
                if (lrcText) zip.file(`${baseName}.lrc`, lrcText);
                successCount++;
            } catch (_) {
                // 单首解析失败时跳过
            }

            const percent = Math.round(((i + 1) / total) * 100);
            const elapsed = (Date.now() - startTime) / 1000;
            const remain = total - (i + 1);
            const est = Math.round((elapsed / (i + 1)) * remain);
            const sub = remain > 0 ? `已完成 ${i + 1}/${total} · 预计剩余 ${est}s` : `已完成 ${total}/${total}`;
            showIslandProgress(true, percent, song.name, sub, song.cover);
        }

        if (cancelDownloadFlag) {
            isDownloading = false;
            showIslandProgress(false);
            notifyIsland('info', '已取消批量下载', 2200);
            return;
        }
        if (successCount === 0) {
            throw new Error('所选歌曲均未能成功获取音频');
        }

        showIslandProgress(true, 100, '正在前端打包 ZIP...', `成功 ${successCount}/${total} 首`);
        const content = await zip.generateAsync({ type: 'blob' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(content);
        link.download = `音乐下载_${getNowTimeStr()}.zip`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);

        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('success', `ZIP 打包完成（成功 ${successCount}/${total} 首）`, 3200);
    } catch (error) {
        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('error', `批量下载失败：${error.message || '请检查网络或 API 设置'}`, 4000);
    }
}

async function downloadSelectedPlaylists() {
    if (!selectedPlaylistIds.length) {
        notifyIsland('warn', '请先选择需要下载的歌单');
        return;
    }
    if (!ensureApiConfigured('cloud') || !ensureApiConfigured('download')) return;
    if (isDownloading) return;

    const br = getSelectedQuality(true);
    isDownloading = true;
    cancelDownloadFlag = false;
    showIslandProgress(true, 0, '准备打包歌单...', `共 ${selectedPlaylistIds.length} 个歌单 · ${getQualityLabel()}`);

    try {
        const masterZip = new JSZip();
        const totalPlaylists = selectedPlaylistIds.length;
        let playlistIdx = 0;

        for (const pid of selectedPlaylistIds) {
            if (cancelDownloadFlag) break;
            playlistIdx++;
            const detail = await fetchWithRetry(`${cloudApi}/playlist/detail?id=${pid}`);
            const playlistName = detail?.playlist?.name || `歌单_${pid}`;
            const trackCount = detail?.playlist?.trackCount || 0;
            let allSongs = [];
            const perPage = 1000;
            for (let i = 0; i < trackCount; i += perPage) {
                if (cancelDownloadFlag) break;
                const tracks = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${pid}&limit=${perPage}&offset=${i}`);
                allSongs = allSongs.concat(tracks?.songs || []);
            }

            const playlistZip = new JSZip();
            let songIdx = 0;
            for (const song of allSongs) {
                if (cancelDownloadFlag) break;
                songIdx++;
                const artists = song.ar ? song.ar.map(a => a.name).join(',') : '';
                const songName = artists ? `${song.name} - ${artists}` : song.name;
                const cover = resolveSongCover(song);
                const percent = Math.round(((playlistIdx - 1) / totalPlaylists) * 100 + (songIdx / Math.max(allSongs.length, 1)) * (100 / totalPlaylists));
                showIslandProgress(true, percent, playlistName, `曲目 ${songIdx}/${allSongs.length} · 歌单 ${playlistIdx}/${totalPlaylists}`, cover);
                try {
                    const { blob, ext, lrcText } = await prepareSongDownloadAssets(song.id, br, {
                        title: song.name,
                        artist: artists,
                        album: song?.al?.name || song?.album?.name || '',
                        cover
                    });
                    const baseName = safeFileName(songName);
                    playlistZip.file(`${baseName}.${ext}`, blob);
                    if (lrcText) playlistZip.file(`${baseName}.lrc`, lrcText);
                } catch (_) {}
            }
            if (cancelDownloadFlag) break;
            const playlistZipBlob = await playlistZip.generateAsync({ type: 'blob' });
            masterZip.file(`${safeFileName(playlistName)}.zip`, playlistZipBlob);
        }

        if (cancelDownloadFlag) {
            isDownloading = false;
            showIslandProgress(false);
            notifyIsland('info', '已取消歌单打包', 2200);
            return;
        }

        showIslandProgress(true, 100, '正在生成总 ZIP 包...', `共 ${totalPlaylists} 个歌单`);
        const masterZipBlob = await masterZip.generateAsync({ type: 'blob' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(masterZipBlob);
        link.download = `歌单打包_${getNowTimeStr()}.zip`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);

        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('success', `歌单打包完成（共 ${totalPlaylists} 个）`, 3200);
    } catch (error) {
        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('error', `批量下载歌单失败：${error.message || '请检查网络或 API 设置'}`, 4000);
    }
}

// =======================
// 8. 沉底通栏试听播放栏（真实原音频时长）
// =======================
function initBottomPlayer() {
    const audio = document.getElementById('preview-audio');
    const playBtn = document.getElementById('bp-play-btn');
    const prevBtn = document.getElementById('bp-prev-btn');
    const nextBtn = document.getElementById('bp-next-btn');
    const closeBtn = document.getElementById('bp-close-btn');
    const seekWrap = document.getElementById('bp-seek-wrap');
    const volSlider = document.getElementById('bp-volume');
    const dlBtn = document.getElementById('bp-download-btn');

    audio.volume = Number(volSlider.value || 85) / 100;

    const syncState = () => {
        const playing = !audio.paused && !audio.ended;
        document.getElementById('bp-eq').style.opacity = playing ? '1' : '0.2';
        document.getElementById('bp-play-icon').innerHTML = playing
            ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"></path>'
            : '<path d="M8 5v14l11-7z"></path>';
        if (currentMode === 'search' || currentMode === 'playlist-songs') {
            displaySongs(lastSongList);
        }
    };

    const syncProgress = () => {
        const cur = audio.currentTime || 0;
        const dur = audio.duration;
        document.getElementById('bp-time').textContent = `${formatDuration(cur)} / ${formatDuration(dur)}`;
        const pct = Number.isFinite(dur) && dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
        document.getElementById('bp-progress').style.width = `${pct}%`;
    };

    audio.addEventListener('loadedmetadata', syncProgress);
    audio.addEventListener('durationchange', syncProgress);
    audio.addEventListener('timeupdate', syncProgress);
    audio.addEventListener('play', syncState);
    audio.addEventListener('pause', syncState);
    audio.addEventListener('ended', () => {
        syncState();
        playAdjacentSong(1);
    });
    audio.addEventListener('error', () => {
        notifyIsland('error', '音频播放出错，该曲目可能无法解析', 3200);
        syncState();
    });

    playBtn.addEventListener('click', () => {
        if (!audio.src) return;
        if (audio.paused) audio.play().catch(() => notifyIsland('error', '浏览器阻止了播放，请再试一次'));
        else audio.pause();
    });

    prevBtn.addEventListener('click', () => playAdjacentSong(-1));
    nextBtn.addEventListener('click', () => playAdjacentSong(1));

    seekWrap.addEventListener('click', (e) => {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        const rect = seekWrap.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        audio.currentTime = ratio * audio.duration;
        syncProgress();
    });

    volSlider.addEventListener('input', () => {
        audio.volume = Number(volSlider.value) / 100;
    });

    dlBtn.addEventListener('click', () => {
        if (!currentPlayingSong) return;
        const rowBtn = document.querySelector(`.download-btn[data-id="${currentPlayingSong.id}"]`);
        singleDownloadWithMorph(
            currentPlayingSong.id,
            `${currentPlayingSong.title} - ${currentPlayingSong.artist}`,
            rowBtn,
            getPreviewQuality()
        );
    });

    closeBtn.addEventListener('click', closeBottomPlayer);

    // 底部试听栏独立音质上拉菜单
    const bpQualityBtn = document.getElementById('bp-quality-btn');
    const bpQualityMenu = document.getElementById('bp-quality-menu');
    if (bpQualityBtn && bpQualityMenu) {
        bpQualityBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeQualityDropdown();
            togglePlayerQualityMenu();
        });
        bpQualityMenu.addEventListener('click', async (e) => {
            const optBtn = e.target.closest('.bp-quality-option');
            if (!optBtn) return;
            const nextBr = Number(optBtn.dataset.quality);
            closePlayerQualityMenu();
            if (!Number.isFinite(nextBr) || nextBr <= 0) return;
            const prevBr = getPreviewQuality();
            previewQuality = nextBr;
            renderPlayerQualityMenu();
            if (currentPlayingSong) {
                document.getElementById('bp-artist').textContent = `${currentPlayingSong.artist} · ${getQualityLabelById(nextBr)}`;
                if (nextBr !== prevBr) {
                    await switchPreviewQuality(nextBr);
                } else {
                    notifyIsland('info', `当前试听音质已是 ${getQualityLabelById(nextBr)}`, 1600);
                }
            } else {
                notifyIsland('info', `试听音质已设为 ${getQualityLabelById(nextBr)}`, 1800);
            }
        });
    }
    renderPlayerQualityMenu();
}

function renderPlayerQualityMenu() {
    const select = document.getElementById('quality-select');
    const menu = document.getElementById('bp-quality-menu');
    const labelEl = document.getElementById('bp-quality-label');
    if (!select || !menu) return;

    const activeBr = String(getPreviewQuality());
    if (labelEl) labelEl.textContent = getQualityShortLabelById(activeBr);

    const options = Array.from(select.options);
    const headerHtml = `<div class="px-3 py-1 text-[11px] text-cyan-100/75 border-b border-white/15 mb-1 whitespace-nowrap">试听 / 当前下载音质</div>`;
    const itemsHtml = options.map(opt => {
        const active = String(opt.value) === activeBr;
        return `
            <button type="button" role="option" aria-selected="${active}" data-quality="${opt.value}"
                    class="bp-quality-option w-full px-3 py-2 rounded-[11px] text-left text-xs flex items-center justify-between gap-2 transition-colors ${active ? 'bg-white/20 text-white font-semibold' : 'text-cyan-50/85 hover:bg-white/12 hover:text-white'}">
                <span>${escapeHtml(opt.textContent)}</span>
                ${active ? '<span class="text-cyan-200 font-bold">✓</span>' : ''}
            </button>
        `;
    }).join('');
    menu.innerHTML = headerHtml + itemsHtml;
}

function positionPlayerQualityMenu() {
    const menu = document.getElementById('bp-quality-menu');
    const btn = document.getElementById('bp-quality-btn');
    if (!menu || !btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = menu.offsetWidth || 176;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12));
    const bottom = Math.max(12, window.innerHeight - rect.top + 10);
    menu.style.left = `${left}px`;
    menu.style.bottom = `${bottom}px`;
}

function closePlayerQualityMenu() {
    const menu = document.getElementById('bp-quality-menu');
    const btn = document.getElementById('bp-quality-btn');
    const arrow = document.getElementById('bp-quality-arrow');
    if (!menu) return;
    menu.classList.add('dropdown-closed');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (arrow) arrow.style.transform = 'rotate(0deg)';
}

function togglePlayerQualityMenu() {
    const menu = document.getElementById('bp-quality-menu');
    const btn = document.getElementById('bp-quality-btn');
    const arrow = document.getElementById('bp-quality-arrow');
    if (!menu) return;
    const willOpen = menu.classList.contains('dropdown-closed');
    if (willOpen) {
        renderPlayerQualityMenu();
        positionPlayerQualityMenu();
        menu.classList.remove('dropdown-closed');
        if (btn) btn.setAttribute('aria-expanded', 'true');
        if (arrow) arrow.style.transform = 'rotate(180deg)';
    } else {
        closePlayerQualityMenu();
    }
}

async function switchPreviewQuality(br) {
    if (!currentPlayingSong || !ensureApiConfigured('download')) return;
    const audio = document.getElementById('preview-audio');
    const resumeTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const wasPlaying = !audio.paused && !audio.ended;
    const targetSongId = currentPlayingSong.id;

    notifyIsland('info', `正在切换试听音质至 ${getQualityLabelById(br)}...`, 0);
    try {
        const audioUrl = applyProxy(await resolveAudioUrl(targetSongId, br));
        if (!currentPlayingSong || currentPlayingSong.id !== targetSongId) return;

        audio.src = audioUrl;
        const seekOnReady = () => {
            if (resumeTime > 0 && Number.isFinite(audio.duration) && resumeTime < audio.duration - 1) {
                try { audio.currentTime = resumeTime; } catch (_) {}
            }
        };
        audio.addEventListener('loadedmetadata', seekOnReady, { once: true });
        if (wasPlaying) {
            await audio.play();
        }
        notifyIsland('success', `试听音质已切换为 ${getQualityLabelById(br)}`, 2200);
    } catch (error) {
        notifyIsland('error', `切换音质失败：${error.message || '当前音质不可用'}`, 3400);
    }
}

async function openSongPreview(songId) {
    if (!ensureApiConfigured('download')) return;
    const song = allSongsMap[String(songId)];
    const audio = document.getElementById('preview-audio');

    if (currentPlayingSong && currentPlayingSong.id === String(songId) && audio.src) {
        if (audio.paused) audio.play().catch(() => {});
        else audio.pause();
        return;
    }

    const br = getPreviewQuality();
    notifyIsland('info', `正在解析音频：${song?.title || songId}...`, 0);
    try {
        const audioUrl = applyProxy(await resolveAudioUrl(songId, br));
        currentPlayingSong = {
            id: String(songId),
            title: song?.title || '未知歌曲',
            artist: song?.artist || '未知歌手',
            album: song?.album || '',
            cover: song?.cover || DEFAULT_COVER
        };

        document.getElementById('bp-cover').src = currentPlayingSong.cover;
        document.getElementById('bp-title').textContent = currentPlayingSong.title;
        document.getElementById('bp-artist').textContent = `${currentPlayingSong.artist} · ${getQualityLabelById(br)}`;
        document.getElementById('bp-time').textContent = '00:00 / --:--';
        document.getElementById('bp-progress').style.width = '0%';
        renderPlayerQualityMenu();

        document.getElementById('bottom-player').classList.add('open');
        document.documentElement.style.setProperty('--player-h', '76px');

        audio.src = audioUrl;
        await audio.play();
        notifyIsland('success', `正在播放：${currentPlayingSong.title}`, 2200);
    } catch (error) {
        notifyIsland('error', `试听失败：${error.message || '无法获取音频直链'}`, 3600);
    }
}

function playAdjacentSong(delta) {
    if (!lastSongList.length || !currentPlayingSong) return;
    const idx = lastSongList.findIndex(s => String(s.id) === currentPlayingSong.id);
    if (idx === -1) return;
    const nextIdx = (idx + delta + lastSongList.length) % lastSongList.length;
    openSongPreview(String(lastSongList[nextIdx].id));
}

function closeBottomPlayer() {
    closePlayerQualityMenu();
    const audio = document.getElementById('preview-audio');
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    currentPlayingSong = null;
    document.getElementById('bottom-player').classList.remove('open');
    document.documentElement.style.setProperty('--player-h', '0px');
    if (currentMode === 'search' || currentMode === 'playlist-songs') {
        displaySongs(lastSongList);
    }
}

// =======================
// 9. API 设置弹窗与连通性测试
// =======================
function renderApiTestStatus(message, type = 'info') {
    const statusEl = document.getElementById('api-test-status');
    if (!statusEl) return;
    if (!message) {
        statusEl.classList.add('hidden');
        statusEl.textContent = '';
        return;
    }
    statusEl.classList.remove(
        'hidden',
        'bg-emerald-500/15', 'text-emerald-100', 'border-emerald-300/35',
        'bg-amber-500/15', 'text-amber-100', 'border-amber-300/35',
        'bg-rose-500/15', 'text-rose-100', 'border-rose-300/35',
        'bg-cyan-500/15', 'text-cyan-100', 'border-cyan-300/35'
    );
    if (type === 'success') {
        statusEl.classList.add('bg-emerald-500/15', 'text-emerald-100', 'border-emerald-300/35');
    } else if (type === 'warn') {
        statusEl.classList.add('bg-amber-500/15', 'text-amber-100', 'border-amber-300/35');
    } else if (type === 'error') {
        statusEl.classList.add('bg-rose-500/15', 'text-rose-100', 'border-rose-300/35');
    } else {
        statusEl.classList.add('bg-cyan-500/15', 'text-cyan-100', 'border-cyan-300/35');
    }
    statusEl.innerHTML = message;
}

function updateApiSourceHint() {
    const sourceEl = document.getElementById('api-config-source');
    if (!sourceEl) return;
    const defaults = getDefaultApiConfig();
    const stored = getStoredApiConfig();
    const parts = [];
    if (stored && (stored.cloudApi || stored.apiBase)) {
        parts.push('当前生效：浏览器自定义配置');
    } else if (defaults.cloudApi || defaults.apiBase) {
        parts.push('当前生效：config.js 默认配置');
    } else {
        parts.push('当前状态：尚未配置任何 API 地址，请填写下方地址后保存');
    }
    if (defaults.cloudApi || defaults.apiBase) {
        parts.push(`（默认：netease ${defaults.cloudApi ? '已配置' : '未配置'}，meting ${defaults.apiBase ? '已配置' : '未配置'}）`);
    }
    sourceEl.textContent = parts.join(' ');
}

function openApiSettingsModal(notice = '') {
    const modal = document.getElementById('api-settings-modal');
    if (!modal) return;
    const stored = getStoredApiConfig();
    const defaults = getDefaultApiConfig();
    document.getElementById('input-cloud-api').value = (stored && stored.cloudApi) || defaults.cloudApi || '';
    document.getElementById('input-api-base').value = (stored && stored.apiBase) || defaults.apiBase || '';
    updateApiSourceHint();
    renderApiTestStatus(notice, notice ? 'warn' : 'info');
    document.body.classList.add('modal-open');
    modal.classList.remove('modal-hidden');
}

function closeApiSettingsModal() {
    const modal = document.getElementById('api-settings-modal');
    if (!modal) return;
    modal.classList.add('modal-hidden');
    document.body.classList.remove('modal-open');
}

async function testApiConnection() {
    const testNetease = normalizeApiUrl(document.getElementById('input-cloud-api').value);
    const testMeting = normalizeApiUrl(document.getElementById('input-api-base').value);
    if (!testNetease && !testMeting) {
        renderApiTestStatus('请至少填写一个 API 地址后再测试。', 'warn');
        return;
    }
    if (!isValidHttpUrl(testNetease) || !isValidHttpUrl(testMeting)) {
        renderApiTestStatus('API 地址格式无效，请以 http:// 或 https:// 开头。', 'error');
        return;
    }

    renderApiTestStatus('正在测试接口连通性...', 'info');
    const lines = [];
    let hasError = false;

    if (testNetease) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(`${testNetease}/cloudsearch?keywords=test&type=1&limit=1`, { signal: controller.signal });
            clearTimeout(timer);
            if (!resp.ok) {
                hasError = true;
                lines.push(`netease：HTTP ${resp.status}（接口返回异常）`);
            } else {
                const data = await resp.json();
                if (data && data.code === 200) {
                    lines.push('✓ netease：连接正常（code 200）');
                } else {
                    hasError = true;
                    lines.push(`netease：响应异常（code=${data?.code ?? '未知'}）`);
                }
            }
        } catch (err) {
            hasError = true;
            lines.push(`netease：连接失败（${err.name === 'AbortError' ? '请求超时' : '网络错误或未开启 CORS'}）`);
        }
    }

    if (testMeting) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(`${testMeting}/?server=netease&type=song&id=186016`, { signal: controller.signal });
            clearTimeout(timer);
            if (!resp.ok) {
                hasError = true;
                lines.push(`meting：HTTP ${resp.status}（接口返回异常）`);
            } else {
                lines.push('✓ meting：连接正常（HTTP 200）');
            }
        } catch (err) {
            hasError = true;
            lines.push(`meting：连接失败（${err.name === 'AbortError' ? '请求超时' : '网络错误或未开启 CORS'}）`);
        }
    }

    renderApiTestStatus(lines.join('<br>'), hasError ? 'warn' : 'success');
}

function renderQualityDropdownMenu() {
    const select = document.getElementById('quality-select');
    const menu = document.getElementById('quality-dropdown-menu');
    const labelEl = document.getElementById('quality-dropdown-label');
    if (!select || !menu) return;

    const currentVal = String(select.value);
    const options = Array.from(select.options);
    const activeOpt = options.find(o => o.value === currentVal) || options[0];
    if (labelEl && activeOpt) labelEl.textContent = activeOpt.textContent;

    menu.innerHTML = options.map(opt => {
        const active = opt.value === currentVal;
        return `
            <button type="button" role="option" aria-selected="${active}" data-quality="${opt.value}"
                    class="quality-option w-full px-3 py-2 rounded-[11px] text-left text-xs flex items-center justify-between gap-2 transition-colors ${active ? 'bg-white/20 text-white font-semibold' : 'text-cyan-50/85 hover:bg-white/12 hover:text-white'}">
                <span>${escapeHtml(opt.textContent)}</span>
                ${active ? '<span class="text-cyan-200 font-bold">✓</span>' : ''}
            </button>
        `;
    }).join('');
}

function closeQualityDropdown() {
    const menu = document.getElementById('quality-dropdown-menu');
    const btn = document.getElementById('quality-dropdown-btn');
    const arrow = document.getElementById('quality-dropdown-arrow');
    if (!menu) return;
    menu.classList.add('dropdown-closed');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (arrow) arrow.style.transform = 'rotate(0deg)';
}

function toggleQualityDropdown() {
    const menu = document.getElementById('quality-dropdown-menu');
    const btn = document.getElementById('quality-dropdown-btn');
    const arrow = document.getElementById('quality-dropdown-arrow');
    if (!menu) return;
    const willOpen = menu.classList.contains('dropdown-closed');
    if (willOpen) {
        menu.classList.remove('dropdown-closed');
        if (btn) btn.setAttribute('aria-expanded', 'true');
        if (arrow) arrow.style.transform = 'rotate(180deg)';
    } else {
        closeQualityDropdown();
    }
}

function initQualitySelect() {
    const select = document.getElementById('quality-select');
    if (!select || !appConfig?.quality) return;
    const labels = {
        128: '标准 (128k)',
        192: '较高 (192k)',
        320: '极高 (320k)',
        2000: '无损 (FLAC)',
    };
    const levels = Array.isArray(appConfig.quality.levels) && appConfig.quality.levels.length
        ? appConfig.quality.levels
        : [128, 192, 320, 2000];
    const defaultQuality = appConfig.quality.default || 320;
    select.innerHTML = levels.map(lv => {
        const id = typeof lv === 'object' ? lv.id : lv;
        const label = typeof lv === 'object' ? lv.label : (labels[id] || `${id}k`);
        const selected = Number(id) === Number(defaultQuality) ? ' selected' : '';
        return `<option value="${id}"${selected}>${label}</option>`;
    }).join('');
    renderQualityDropdownMenu();
}

// =======================
// 9.5 灵动岛偏好设置弹窗（透明度 / 模糊度 / FLAC 内置歌词 / .lrc 导出）
// =======================
function openPrefsModal() {
    const modal = document.getElementById('prefs-modal');
    if (!modal) return;
    applyUiPrefs();
    modal.classList.remove('modal-hidden');
}

function closePrefsModal(showSavedNotice = false) {
    const modal = document.getElementById('prefs-modal');
    if (!modal) return;
    syncPrefsFromSliders();
    applyUiPrefs();
    saveUiPrefs();
    modal.classList.add('modal-hidden');
    if (showSavedNotice) {
        notifyIsland('success', `透明度 ${uiPrefs.glassAlpha.toFixed(2)} 已保存`, 1800);
    }
}

function initPrefsModal() {
    const modal = document.getElementById('prefs-modal');
    const alphaSlider = document.getElementById('prefs-alpha-slider');
    const blurSlider = document.getElementById('prefs-blur-slider');
    const coverSwitch = document.getElementById('toggle-embed-cover');
    const flacSwitch = document.getElementById('toggle-flac-lyrics');
    const lrcSwitch = document.getElementById('toggle-download-lrc');

    const handleSliderUpdate = () => {
        syncPrefsFromSliders();
        applyUiPrefs();
        saveUiPrefs();
    };

    if (alphaSlider) {
        alphaSlider.addEventListener('input', handleSliderUpdate);
        alphaSlider.addEventListener('change', handleSliderUpdate);
    }
    if (blurSlider) {
        blurSlider.addEventListener('input', handleSliderUpdate);
        blurSlider.addEventListener('change', handleSliderUpdate);
    }
    if (coverSwitch) {
        coverSwitch.addEventListener('click', () => {
            uiPrefs.embedCover = !uiPrefs.embedCover;
            applyUiPrefs();
            saveUiPrefs();
            notifyIsland('info', uiPrefs.embedCover ? '已开启 MP3/FLAC 内嵌专辑封面' : '已关闭内嵌专辑封面', 1800);
        });
    }
    if (flacSwitch) {
        flacSwitch.addEventListener('click', () => {
            uiPrefs.embedFlacLyrics = !uiPrefs.embedFlacLyrics;
            applyUiPrefs();
            saveUiPrefs();
            notifyIsland('info', uiPrefs.embedFlacLyrics ? '已开启 FLAC 内置歌词' : '已关闭 FLAC 内置歌词', 1800);
        });
    }
    if (lrcSwitch) {
        lrcSwitch.addEventListener('click', () => {
            uiPrefs.downloadLrcFile = !uiPrefs.downloadLrcFile;
            applyUiPrefs();
            saveUiPrefs();
            notifyIsland('info', uiPrefs.downloadLrcFile ? '已开启同时下载 .lrc 歌词' : '已关闭单独下载 .lrc 歌词', 1800);
        });
    }

    document.getElementById('close-prefs-modal-btn')?.addEventListener('click', () => closePrefsModal(false));
    document.getElementById('done-prefs-btn')?.addEventListener('click', () => closePrefsModal(true));
    document.getElementById('reset-prefs-btn')?.addEventListener('click', () => {
        uiPrefs = { ...DEFAULT_UI_PREFS };
        applyUiPrefs();
        saveUiPrefs();
        notifyIsland('info', '已恢复默认透明度与下载偏好', 2000);
    });
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closePrefsModal(false);
        });
    }
}

// =======================
// 10. 固定高度防缩放背景层 + 轮换二次元背景与全局事件绑定
// =======================
function initBackgroundViewportLock() {
    const bgLayer = document.getElementById('bg-layer');
    const bgScrim = document.getElementById('bg-scrim');
    if (!bgLayer) return;

    // 现代浏览器已通过 CSS height: 100lvh 避免安卓地址栏伸缩导致的背景缩放；
    // 若旧版安卓 WebView 不支持 lvh，则按像素锁定初始视口高度且仅在宽度变化（横竖屏旋转）时更新。
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('height', '100lvh')) {
        return;
    }

    let lastWidth = window.innerWidth;
    const lockHeight = () => {
        const lockedH = `${window.innerHeight}px`;
        bgLayer.style.height = lockedH;
        if (bgScrim) bgScrim.style.height = lockedH;
    };
    lockHeight();
    window.addEventListener('resize', () => {
        if (window.innerWidth !== lastWidth) {
            lastWidth = window.innerWidth;
            lockHeight();
        }
    });
    window.addEventListener('orientationchange', () => {
        setTimeout(() => {
            lastWidth = window.innerWidth;
            lockHeight();
        }, 250);
    });
}

let bgRotateLocked = false;
function rotateAnimeBackground() {
    if (bgRotateLocked) return;
    bgRotateLocked = true;
    const bgLayer = document.getElementById('bg-layer');
    const nextUrl = `https://t.alcy.cc/ycy/?t=${Date.now()}`;
    if (bgLayer) {
        bgLayer.style.backgroundImage = `url('${nextUrl}')`;
    }
    notifyIsland('success', '已切换二次元背景', 1600);
    setTimeout(() => { bgRotateLocked = false; }, 900);
}

function bindEvents() {
    // 分段滑块
    document.getElementById('tab-song').addEventListener('click', () => setSearchTypeUI('1'));
    document.getElementById('tab-playlist').addEventListener('click', () => setSearchTypeUI('1000'));

    // 搜索框与清除按钮
    const searchInput = document.getElementById('search-input');
    const clearInputBtn = document.getElementById('clear-input-btn');
    searchInput.addEventListener('input', () => {
        clearInputBtn.classList.toggle('hidden', !searchInput.value);
    });
    clearInputBtn.addEventListener('click', () => {
        searchInput.value = '';
        clearInputBtn.classList.add('hidden');
        searchInput.focus();
    });
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            triggerSearch();
        }
    });
    document.getElementById('search-btn').addEventListener('click', triggerSearch);

    // 换背景（仅触发单次更换）
    document.getElementById('rotate-bg-btn').addEventListener('click', rotateAnimeBackground);

    // 自定义圆角毛玻璃音质下拉（全局下载音质）
    const qualityBtn = document.getElementById('quality-dropdown-btn');
    const qualityMenu = document.getElementById('quality-dropdown-menu');
    qualityBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closePlayerQualityMenu();
        toggleQualityDropdown();
    });
    qualityMenu.addEventListener('click', (e) => {
        const optBtn = e.target.closest('.quality-option');
        if (!optBtn) return;
        const val = optBtn.dataset.quality;
        const select = document.getElementById('quality-select');
        if (select.value !== val) {
            select.value = val;
            renderQualityDropdownMenu();
            if (previewQuality === null) {
                renderPlayerQualityMenu();
            }
            updateApiStatusIndicator();
            updateActionDock();
            notifyIsland('info', `全局音质已切换为 ${getQualityLabel()}`, 1800);
        }
        closeQualityDropdown();
    });
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#quality-dropdown')) {
            closeQualityDropdown();
        }
        if (!e.target.closest('#bp-quality-dropdown') && !e.target.closest('#bp-quality-menu')) {
            closePlayerQualityMenu();
        }
    });
    window.addEventListener('resize', () => {
        const menu = document.getElementById('bp-quality-menu');
        if (menu && !menu.classList.contains('dropdown-closed')) {
            positionPlayerQualityMenu();
        }
    });

    // 工具栏按钮
    document.getElementById('back-btn').addEventListener('click', backHandler);
    document.getElementById('select-page-btn').addEventListener('click', selectPageHandler);
    document.getElementById('select-all-btn').addEventListener('click', selectAllHandler);

    // 底部操作坞清空
    document.getElementById('dock-clear-btn').addEventListener('click', () => {
        selectedSongsIds = [];
        selectedPlaylistIds = [];
        document.querySelectorAll('.song-checkbox, .playlist-checkbox').forEach(cb => { cb.checked = false; });
        updateActionDock();
        updateToolbarButtons();
        notifyIsland('info', '已清空选择', 1500);
    });

    // 灵动岛单击打开透明度与歌词偏好设置（非 API 设置）
    document.getElementById('dynamic-island').addEventListener('click', (e) => {
        if (e.target.closest('#island-cancel-btn')) return;
        if (!isDownloading) openPrefsModal();
    });
    document.getElementById('island-cancel-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        cancelDownloadFlag = true;
    });

    // 搜索结果区事件委托（勾选、试听、单首下载）
    const resultsDiv = document.getElementById('search-results');
    resultsDiv.addEventListener('change', (e) => {
        if (e.target.classList.contains('song-checkbox')) {
            const id = String(e.target.dataset.id);
            if (e.target.checked) {
                if (!selectedSongsIds.includes(id)) selectedSongsIds.push(id);
            } else {
                selectedSongsIds = selectedSongsIds.filter(x => x !== id);
            }
            updateActionDock();
            updateToolbarButtons();
        } else if (e.target.classList.contains('playlist-checkbox')) {
            const pid = String(e.target.dataset.id);
            if (e.target.checked) {
                if (!selectedPlaylistIds.includes(pid)) selectedPlaylistIds.push(pid);
            } else {
                selectedPlaylistIds = selectedPlaylistIds.filter(x => x !== pid);
            }
            updateActionDock();
        }
    });

    resultsDiv.addEventListener('click', (e) => {
        const previewBtn = e.target.closest('.preview-btn');
        if (previewBtn) {
            e.stopPropagation();
            openSongPreview(previewBtn.dataset.id);
            return;
        }
        const dlBtn = e.target.closest('.download-btn');
        if (dlBtn) {
            e.stopPropagation();
            const isCurrentPreviewSong = currentPlayingSong && String(dlBtn.dataset.id) === currentPlayingSong.id && previewQuality !== null;
            singleDownloadWithMorph(
                dlBtn.dataset.id,
                dlBtn.dataset.name,
                dlBtn,
                isCurrentPreviewSong ? previewQuality : null
            );
            return;
        }
        const songRow = e.target.closest('.song-row[data-song-id]');
        if (songRow && !e.target.closest('input[type="checkbox"]')) {
            const cb = songRow.querySelector('.song-checkbox');
            if (cb) {
                cb.checked = !cb.checked;
                cb.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
    });

    // API 设置弹窗事件
    const apiModal = document.getElementById('api-settings-modal');
    const prefsModal = document.getElementById('prefs-modal');
    document.getElementById('api-settings-btn').addEventListener('click', () => openApiSettingsModal());
    document.getElementById('close-api-modal-btn').addEventListener('click', closeApiSettingsModal);
    apiModal.addEventListener('click', (e) => {
        if (e.target === apiModal) closeApiSettingsModal();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeQualityDropdown();
            closePlayerQualityMenu();
            if (apiModal && !apiModal.classList.contains('modal-hidden')) closeApiSettingsModal();
            if (prefsModal && !prefsModal.classList.contains('modal-hidden')) closePrefsModal(false);
        }
    });
    document.getElementById('test-api-btn').addEventListener('click', testApiConnection);
    document.getElementById('save-api-btn').addEventListener('click', () => {
        const newCloud = normalizeApiUrl(document.getElementById('input-cloud-api').value);
        const newBase = normalizeApiUrl(document.getElementById('input-api-base').value);
        if (!isValidHttpUrl(newCloud) || !isValidHttpUrl(newBase)) {
            renderApiTestStatus('API 地址格式无效，请以 http:// 或 https:// 开头。', 'error');
            return;
        }
        if (!newCloud && !newBase) {
            localStorage.removeItem(API_STORAGE_KEY);
        } else {
            localStorage.setItem(API_STORAGE_KEY, JSON.stringify({
                cloudApi: newCloud,
                apiBase: newBase
            }));
        }
        refreshApiConfig();
        updateApiSourceHint();
        closeApiSettingsModal();
        notifyIsland('success', 'API 设置已保存到本地', 2200);
    });
    document.getElementById('reset-api-btn').addEventListener('click', () => {
        localStorage.removeItem(API_STORAGE_KEY);
        refreshApiConfig();
        const defaults = getDefaultApiConfig();
        document.getElementById('input-cloud-api').value = defaults.cloudApi || '';
        document.getElementById('input-api-base').value = defaults.apiBase || '';
        updateApiSourceHint();
        renderApiTestStatus('已清除本地自定义配置，恢复为 config.js 默认设置。', 'info');
        notifyIsland('info', '已恢复默认 API 配置', 2000);
    });
}

// 启动初始化
initBackgroundViewportLock();
loadUiPrefs();
applyUiPrefs();
initQualitySelect();
refreshApiConfig();
initBottomPlayer();
initPrefsModal();
bindEvents();