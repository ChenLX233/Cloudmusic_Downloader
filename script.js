import { config as appConfig } from './config.js';

/**
 * 网易云音乐批量下载器 v4.0 — 琉璃声学工作台主引擎
 * - 探索画布：实时热搜、官方权威榜单、精选歌单开屏直达
 * - 全能智能搜索框：支持单曲/歌单/专辑/歌手 4 维检索、实时联想、历史记忆与分享口令/链接/ID 智能识别
 * - 跨页唱片箱 & 多线程并发下载：跨搜索保留勾选，支持并发 ZIP 打包或逐首直存本地、VIP 自动跳过与失败重试
 * - 无损二进制内嵌引擎：魔数优先格式识别，FLAC (Vorbis LYRICS + PICTURE) 与 MP3 (ID3v2.3 APIC + USLT) 自动写入高清封面与双语歌词
 * - 沉浸式黑胶双语歌词舞台：逐行同步弹簧高亮、点击歌词跳转、进度条歌词悬停预览、封面环境流光与 MediaSession 原生控播
 */

// =======================
// 1. 全局常量与状态区
// =======================
const itemsPerPage = 20;
let currentPage = 1;
let totalItems = 0;
let searchType = '1'; // '1' 单曲 | '1000' 歌单 | '10' 专辑 | '100' 歌手
let searchKeywords = '';
let currentMode = 'discover'; // 'discover' | 'search' | 'playlist' | 'playlist-songs' | 'album' | 'album-songs' | 'artist' | 'artist-songs' | 'favorites'

let detailContext = null;      // 当前详情上下文 { kind, id, name, cover, metaText, trackCount }
let viewHistoryStack = [];     // 深度漫游返回栈
let lastSongList = [];         // 当前视图原始歌曲列表
let lastEntityList = [];       // 当前视图歌单/专辑/歌手列表
let inlineFilterKeyword = '';  // 列表内实时筛选词

// 跨页持久唱片箱（支持跨搜索、歌单、专辑累计收集）
const CRATE_SESSION_KEY = 'cloudmusic_crate_v4';
const FAVORITES_STORAGE_KEY = 'cloudmusic_favorites_v4';
const SEARCH_HISTORY_KEY = 'cloudmusic_search_history_v4';
const API_STORAGE_KEY = 'cloudmusic_api_config';
const PREFS_STORAGE_KEY = 'cloudmusic_ui_prefs';

let crateSongsMap = new Map();     // songId -> normalizedSong
let cratePlaylistsMap = new Map(); // playlistId -> { id, name, cover, trackCount, creator }
let crateTaskStatus = new Map();   // itemKey -> { state: 'pending'|'active'|'done'|'skipped'|'failed', note: '' }
let allSongsMap = {};              // 当前会话见过的全部歌曲索引 songId -> normalizedSong
let favoritesMap = new Map();      // songId -> normalizedSong
let searchHistory = [];            // 最近搜索关键词

let isDownloading = false;
let cancelDownloadFlag = false;

let cloudApi = '';   // 网易云元数据 API（无末尾斜杠）
let metingApi = '';  // Meting 音频解析 API（无末尾斜杠）

const DEFAULT_COVER = 'https://p2.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg';
const coverCache = new Map();
const coverBytesCache = new Map();
const lyricBundleCache = new Map();

let islandNoticeTimer = null;

// 播放器与沉浸歌词舞台状态
let currentPlayingSong = null; // normalizedSong
let playbackQueue = [];        // 当前连续播放队列（normalizedSong[]）
let playMode = 'list';         // 'list' | 'one' | 'shuffle'
let previewQuality = null;     // 仅作用于试听与当前歌曲下载；null 时跟随全局音质
let currentLyricLines = [];    // [{ time, orig, trans }]
let activeLyricIdx = -1;
let showLyricTranslation = true;
let userLyricScrollLockUntil = 0;
let currentStageTab = 'lyrics'; // 'lyrics' | 'wiki' | 'simi'
let currentSongSource = '在线检索';
let lastNonZeroVolume = 85;
const wikiCache = new Map();
const simiCache = new Map();

// 琉璃基色预设（默认严格保持深青 rgb(0, 111, 120)）
const GLASS_TINTS = {
    teal:     { r: 0,  g: 111, b: 120, menuR: 3,  menuG: 76, menuB: 84 },
    obsidian: { r: 14, g: 24,  b: 32,  menuR: 12, menuG: 20, menuB: 28 },
    ocean:    { r: 12, g: 68,  b: 108, menuR: 10, menuG: 50, menuB: 82 },
    pine:     { r: 10, g: 86,  b: 74,  menuR: 8,  menuG: 62, menuB: 54 }
};

const DEFAULT_UI_PREFS = {
    glassAlpha: 0.45,
    glassBlur: 16,
    glassTint: 'teal',
    embedCover: true,
    embedFlacLyrics: true, // 同时控制 FLAC Vorbis LYRICS 与 MP3 ID3v2 USLT 内置歌词
    bilingualLyrics: true,
    skipVipInBatch: false,
    downloadLrcFile: false,
    filenameTemplate: 'title-artist',
    concurrency: 3
};
let uiPrefs = { ...DEFAULT_UI_PREFS };

// =======================
// 2. 基础工具与配置解析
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

/**
 * 为网易云元数据 API 附加当前站点专属缓存键，避免第三方共享 CDN 因缺少 Vary: Origin 导致跨站 CORS 缓存污染
 */
function appendOriginCacheKey(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (!u.searchParams.has('_o')) {
            const hostSlug = (typeof window !== 'undefined' && window.location?.host)
                ? window.location.host.replace(/[^a-zA-Z0-9.-]/g, '_')
                : 'nd_v4';
            u.searchParams.set('_o', hostSlug);
        }
        return u.toString();
    } catch (_) {
        return rawUrl;
    }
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

function getQualityCompactNameById(br) {
    const id = Number(br);
    if (id >= 2000) return '无损';
    if (id >= 320) return '极高';
    if (id >= 192) return '较高';
    return '标准';
}

function getQualityLabel() {
    return getQualityLabelById(getSelectedQuality(false));
}

function safeFileName(name) {
    return String(name || '未命名').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
}

function formatDownloadBaseName(song, indexOneBased = null) {
    const title = song?.title || song?.name || '未知曲目';
    const artist = song?.artist || '未知歌手';
    const album = song?.album || '';
    const tpl = uiPrefs.filenameTemplate || 'title-artist';
    let raw = `${title} - ${artist}`;
    if (tpl === 'artist-title') {
        raw = `${artist} - ${title}`;
    } else if (tpl === 'index-title-artist') {
        const idxPrefix = indexOneBased !== null ? `${String(indexOneBased).padStart(2, '0')} - ` : '';
        raw = `${idxPrefix}${title} - ${artist}`;
    } else if (tpl === 'title-artist-album') {
        raw = album ? `${title} - ${artist} - ${album}` : `${title} - ${artist}`;
    }
    return safeFileName(raw);
}

function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '--:--';
    const total = Math.floor(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatPlayCount(num) {
    const n = Number(num || 0);
    if (n >= 100000000) return `${(n / 100000000).toFixed(1)}亿`;
    if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
    return n > 0 ? String(n) : '';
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
    if (!song) return DEFAULT_COVER;
    const id = String(song.id || '');
    if (id && coverCache.has(id)) return coverCache.get(id);
    const raw = song?.al?.picUrl || song?.album?.picUrl || song?.cover || '';
    const url = normalizeCover(raw, 200);
    if (id && raw) coverCache.set(id, url);
    return url;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * 识别曲目 VIP 状态、最高音质等级与原始时长
 */
function analyzeSongPrivilege(rawSong) {
    const fee = Number(rawSong?.fee ?? rawSong?.privilege?.fee ?? 0);
    const isVip = fee === 1 || fee === 4;
    const maxBrLevel = String(rawSong?.privilege?.maxBrLevel || '');
    const maxbr = Number(rawSong?.privilege?.maxbr || 0);
    const hasHiRes = Boolean(rawSong?.hr || maxBrLevel === 'hires' || maxBrLevel === 'jymaster' || maxBrLevel === 'sky');
    const hasSq = Boolean(rawSong?.sq || hasHiRes || maxbr >= 999000);
    const durationMs = Number(rawSong?.dt || rawSong?.duration || 0);
    return {
        fee,
        isVip,
        hasHiRes,
        hasSq,
        durationSec: durationMs > 0 ? durationMs / 1000 : 0
    };
}

function normalizeSongRecord(rawSong) {
    if (!rawSong) return null;
    if (rawSong._normalized) return rawSong;
    const idStr = String(rawSong.id);
    const artistList = Array.isArray(rawSong.ar)
        ? rawSong.ar
        : (Array.isArray(rawSong.artists) ? rawSong.artists : []);
    const artists = artistList.length
        ? artistList.map(a => a.name).filter(Boolean).join(', ')
        : (rawSong.artist || '未知歌手');
    const primaryArtistId = artistList[0]?.id ? String(artistList[0].id) : '';
    const albumObj = rawSong.al || rawSong.album || {};
    const albumName = typeof albumObj === 'string' ? albumObj : (albumObj?.name || rawSong.albumName || '');
    const albumId = (typeof albumObj === 'object' && albumObj?.id) ? String(albumObj.id) : '';
    const coverUrl = resolveSongCover(rawSong);
    const priv = analyzeSongPrivilege(rawSong);
    const title = rawSong.name || rawSong.title || '未知歌曲';

    const record = {
        _normalized: true,
        id: idStr,
        name: `${title} - ${artists}`,
        title,
        artist: artists,
        artistId: primaryArtistId,
        album: albumName,
        albumId,
        cover: coverUrl,
        isVip: Boolean(rawSong.isVip ?? priv.isVip),
        hasHiRes: Boolean(rawSong.hasHiRes ?? priv.hasHiRes),
        hasSq: Boolean(rawSong.hasSq ?? priv.hasSq),
        durationSec: Number(rawSong.durationSec ?? priv.durationSec ?? 0)
    };
    allSongsMap[idStr] = record;
    return record;
}

/**
 * 智能解析用户粘贴的网易云分享口令、链接或纯数字 ID
 */
function parseSmartNeteaseInput(input) {
    const text = String(input || '').trim();
    if (!text) return null;

    // 1. 匹配任意文本中的网易云链接（支持 PC /#/song?id=、移动端 /m/playlist?id=、REST /playlist/12345 等）
    const urlPatterns = [
        { kind: 'song',     label: '单曲', rx: /music\.163\.com\/(?:#\/|m\/)?song(?:\?[^#\s]*?\bid=|\/)(\d{4,})/i },
        { kind: 'playlist', label: '歌单', rx: /music\.163\.com\/(?:#\/|m\/)?(?:my\/m\/music\/)?playlist(?:\?[^#\s]*?\bid=|\/)(\d{4,})/i },
        { kind: 'album',    label: '专辑', rx: /music\.163\.com\/(?:#\/|m\/)?album(?:\?[^#\s]*?\bid=|\/)(\d{4,})/i },
        { kind: 'artist',   label: '歌手', rx: /music\.163\.com\/(?:#\/|m\/)?artist(?:\?[^#\s]*?\bid=|\/)(\d{3,})/i }
    ];
    for (const p of urlPatterns) {
        const m = text.match(p.rx);
        if (m && m[1]) {
            return {
                kind: p.kind,
                id: m[1],
                chipText: `直达${p.label} #${m[1]} ↵`
            };
        }
    }

    // 2. 纯数字 ID（>=5 位）根据当前选中的分段标签自动识别目标实体
    if (/^\d{5,}$/.test(text)) {
        const mapByScope = {
            '1':    { kind: 'song',     label: '单曲' },
            '1000': { kind: 'playlist', label: '歌单' },
            '10':   { kind: 'album',    label: '专辑' },
            '100':  { kind: 'artist',   label: '歌手' }
        };
        const target = mapByScope[searchType] || mapByScope['1000'];
        return {
            kind: target.kind,
            id: text,
            chipText: `打开${target.label} ID #${text} ↵`
        };
    }

    return null;
}

// =======================
// 3. 灵动岛：统一状态、即时通知与并发进度
// =======================
function updateApiStatusIndicator() {
    const dot = document.getElementById('api-status-dot');
    const btn = document.getElementById('api-settings-btn');
    const idleDot = document.getElementById('island-idle-dot');
    const idleText = document.getElementById('island-idle-text');

    const both = Boolean(cloudApi && metingApi);
    const partial = Boolean(cloudApi || metingApi);
    const stateCls = both ? 'ok' : partial ? 'warn' : 'err';

    if (dot) dot.className = `status-jewel ${stateCls}`;
    if (idleDot) idleDot.className = `status-jewel ${stateCls}`;
    if (btn) {
        btn.title = both ? 'API 已就绪（点击修改）' : partial ? '仅配置部分 API（点击补全）' : '尚未配置 API（点击设置）';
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

    notice?.classList.add('hidden');
    prog?.classList.add('hidden');
    idle?.classList.remove('hidden');

    island.style.minWidth = '128px';
    island.style.minHeight = '38px';
    island.style.borderRadius = '9999px';
    island.style.padding = '6px 16px';
    updateApiStatusIndicator();
}

function notifyIsland(type, text, duration = 2800) {
    if (isDownloading) return;
    clearTimeout(islandNoticeTimer);

    const island = document.getElementById('dynamic-island');
    const idle = document.getElementById('island-idle');
    const notice = document.getElementById('island-notice');
    const prog = document.getElementById('island-progress-view');
    const iconEl = document.getElementById('island-notice-icon');
    const textEl = document.getElementById('island-notice-text');
    if (!island || !notice || !iconEl || !textEl) return;

    const chars = { success: '✓', info: 'i', warn: '!', error: '✕' };
    const safeType = chars[type] ? type : 'info';

    iconEl.className = `island-notice-badge ${safeType}`;
    iconEl.textContent = chars[safeType];
    textEl.textContent = text;

    idle?.classList.add('hidden');
    prog?.classList.add('hidden');
    notice.classList.remove('hidden');

    island.style.minWidth = '236px';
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

    idle?.classList.add('hidden');
    notice?.classList.add('hidden');
    prog?.classList.remove('hidden');

    island.style.minWidth = 'min(368px, calc(100vw - 24px))';
    island.style.minHeight = '76px';
    island.style.borderRadius = '24px';
    island.style.padding = '8px 14px';

    const titleEl = document.getElementById('island-dl-title');
    const subEl = document.getElementById('island-dl-sub');
    const pctEl = document.getElementById('island-dl-pct');
    const barEl = document.getElementById('island-progress-bar');
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;
    if (pctEl) pctEl.textContent = `${Math.round(percent)}%`;
    if (barEl) barEl.style.width = `${Math.max(0, Math.min(100, percent))}%`;

    const coverBox = document.getElementById('island-cover-box');
    if (coverBox) {
        if (coverUrl) {
            coverBox.innerHTML = `<img src="${coverUrl}" alt="封面">`;
        } else {
            coverBox.innerHTML = `<span>${escapeHtml((title || '音')[0])}</span>`;
        }
    }
}

function ensureApiConfigured(type) {
    refreshApiConfig();
    if (type === 'cloud' && !cloudApi) {
        notifyIsland('warn', '请先配置网易云元数据 API');
        openApiSettingsModal('请先配置「网易云元数据 API（backends.netease.base）」后再进行检索。');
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
// 4. 网络请求、魔数识别与音频流获取
// =======================
async function fetchWithRetry(url, options = {}) {
    const maxRetries = appConfig?.retry?.maxRetries ?? 3;
    const baseDelay = appConfig?.retry?.baseDelay ?? 1000;
    const timeout = appConfig?.timeout ?? 15000;
    const httpsUrl = upgradeToHttps(url);
    const keyedUrl = (cloudApi && httpsUrl.startsWith(upgradeToHttps(cloudApi)))
        ? appendOriginCacheKey(httpsUrl)
        : httpsUrl;
    const targetUrl = applyProxy(keyedUrl);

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
            if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
            if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'ogg';
            if (
                bytes.length >= 12 &&
                bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
                bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
            ) return 'wav';
            if (
                bytes.length >= 8 &&
                bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
            ) return 'm4a';
            if (
                (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
                (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)
            ) return 'mp3';
        }
    } catch (_) {}
    return '';
}

function detectAudioExtension(contentType, audioUrl, br, magicExt = '') {
    if (magicExt) return magicExt;
    try {
        const pathname = new URL(audioUrl).pathname.toLowerCase();
        if (pathname.endsWith('.flac')) return 'flac';
        if (pathname.endsWith('.m4a')) return 'm4a';
        if (pathname.endsWith('.ogg')) return 'ogg';
        if (pathname.endsWith('.wav')) return 'wav';
        if (pathname.endsWith('.mp3')) return 'mp3';
    } catch (_) {}
    if (/flac/i.test(contentType)) return 'flac';
    if (/mp3|mpeg/i.test(contentType)) return 'mp3';
    if (/m4a|aac|mp4/i.test(contentType)) return 'm4a';
    if (/ogg/i.test(contentType)) return 'ogg';
    if (/wav/i.test(contentType)) return 'wav';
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
// 5. 外观偏好、双语歌词解析与 MP3/FLAC 二进制标签封面内嵌
// =======================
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
            glassTint: GLASS_TINTS[parsed.glassTint] ? parsed.glassTint : DEFAULT_UI_PREFS.glassTint,
            embedCover: typeof parsed.embedCover === 'boolean' ? parsed.embedCover : DEFAULT_UI_PREFS.embedCover,
            embedFlacLyrics: typeof parsed.embedFlacLyrics === 'boolean' ? parsed.embedFlacLyrics : DEFAULT_UI_PREFS.embedFlacLyrics,
            bilingualLyrics: typeof parsed.bilingualLyrics === 'boolean' ? parsed.bilingualLyrics : DEFAULT_UI_PREFS.bilingualLyrics,
            skipVipInBatch: typeof parsed.skipVipInBatch === 'boolean' ? parsed.skipVipInBatch : DEFAULT_UI_PREFS.skipVipInBatch,
            downloadLrcFile: typeof parsed.downloadLrcFile === 'boolean' ? parsed.downloadLrcFile : DEFAULT_UI_PREFS.downloadLrcFile,
            filenameTemplate: ['title-artist', 'artist-title', 'index-title-artist', 'title-artist-album'].includes(parsed.filenameTemplate)
                ? parsed.filenameTemplate
                : DEFAULT_UI_PREFS.filenameTemplate,
            concurrency: Number.isFinite(Number(parsed.concurrency))
                ? Math.max(1, Math.min(4, Math.round(Number(parsed.concurrency))))
                : DEFAULT_UI_PREFS.concurrency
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
        if (Number.isFinite(val)) uiPrefs.glassAlpha = Math.max(0.05, Math.min(0.90, val));
    }
    if (blurSlider) {
        const val = Number(blurSlider.value);
        if (Number.isFinite(val)) uiPrefs.glassBlur = Math.max(0, Math.min(32, val));
    }
}

function applyUiPrefs() {
    const tint = GLASS_TINTS[uiPrefs.glassTint] || GLASS_TINTS.teal;
    const { r, g, b, menuR, menuG, menuB } = tint;
    const alpha = Math.max(0.05, Math.min(0.90, Number(uiPrefs.glassAlpha)));
    const alphaElevated = Math.min(0.92, alpha + 0.11);
    const alphaStrong = Math.min(0.94, alpha + 0.19);
    const alphaMenu = Math.min(0.95, Math.max(0.68, alpha + 0.34));
    const blur = Math.max(0, Math.min(32, Math.round(Number(uiPrefs.glassBlur))));

    const root = document.documentElement.style;
    root.setProperty('--glass-r', String(r));
    root.setProperty('--glass-g', String(g));
    root.setProperty('--glass-b', String(b));
    root.setProperty('--glass-a', alpha.toFixed(2));
    root.setProperty('--glass-bg', `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`);
    root.setProperty('--glass-bg-elevated', `rgba(${r}, ${g}, ${b}, ${alphaElevated.toFixed(2)})`);
    root.setProperty('--glass-bg-strong', `rgba(${r}, ${g}, ${b}, ${alphaStrong.toFixed(2)})`);
    root.setProperty('--glass-bg-menu', `rgba(${menuR}, ${menuG}, ${menuB}, ${alphaMenu.toFixed(2)})`);
    root.setProperty('--glass-blur', `${blur}px`);
    root.setProperty('--glass-blur-strong', `${blur + 6}px`);
    root.setProperty('--glass-blur-menu', `${blur + 8}px`);

    const alphaSlider = document.getElementById('prefs-alpha-slider');
    const alphaVal = document.getElementById('prefs-alpha-val');
    const blurSlider = document.getElementById('prefs-blur-slider');
    const blurVal = document.getElementById('prefs-blur-val');

    if (alphaSlider) alphaSlider.value = String(Math.round(alpha * 100));
    if (alphaVal) alphaVal.textContent = alpha.toFixed(2);
    if (blurSlider) blurSlider.value = String(blur);
    if (blurVal) blurVal.textContent = `${blur}px`;

    document.getElementById('toggle-embed-cover')?.setAttribute('aria-checked', String(uiPrefs.embedCover));
    document.getElementById('toggle-flac-lyrics')?.setAttribute('aria-checked', String(uiPrefs.embedFlacLyrics));
    document.getElementById('toggle-bilingual-lyrics')?.setAttribute('aria-checked', String(uiPrefs.bilingualLyrics));
    document.getElementById('toggle-skip-vip')?.setAttribute('aria-checked', String(uiPrefs.skipVipInBatch));
    document.getElementById('toggle-download-lrc')?.setAttribute('aria-checked', String(uiPrefs.downloadLrcFile));

    const tplSelect = document.getElementById('prefs-filename-tpl');
    if (tplSelect) tplSelect.value = uiPrefs.filenameTemplate;
    const concSelect = document.getElementById('prefs-concurrency');
    if (concSelect) concSelect.value = String(uiPrefs.concurrency);

    document.querySelectorAll('#tint-swatch-group .tint-swatch-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tint === uiPrefs.glassTint);
    });
}

/**
 * 解析 LRC 文本为 [{ time, text }] 数组
 */
function parseLrcTimestamps(lrcRaw) {
    const entries = [];
    if (!lrcRaw) return entries;
    const lines = String(lrcRaw).split(/\r?\n/);
    const tagRx = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    for (const line of lines) {
        const matches = [...line.matchAll(tagRx)];
        if (!matches.length) continue;
        const content = line.replace(tagRx, '').trim();
        for (const m of matches) {
            const min = Number(m[1]);
            const sec = Number(m[2]);
            const fracStr = m[3] || '0';
            const frac = Number(fracStr) / Math.pow(10, fracStr.length);
            const time = min * 60 + sec + frac;
            if (Number.isFinite(time)) {
                entries.push({ time, text: content });
            }
        }
    }
    entries.sort((a, b) => a.time - b.time);
    return entries;
}

function formatLrcTimestamp(sec) {
    const safe = Math.max(0, Number(sec) || 0);
    const m = Math.floor(safe / 60);
    const s = Math.floor(safe % 60);
    const ms = Math.round((safe - Math.floor(safe)) * 1000);
    return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(Math.min(999, ms)).padStart(3, '0')}]`;
}

/**
 * 将原文 LRC 与中文翻译 LRC 按时间轴对齐为双语结构 + 合并 LRC 文本
 */
function buildBilingualLyricBundle(origLrc = '', transLrc = '') {
    const origParsed = parseLrcTimestamps(origLrc);
    const transParsed = parseLrcTimestamps(transLrc);

    if (!origParsed.length) {
        const fallbackLines = String(origLrc || '')
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(Boolean)
            .map((s, idx) => ({ time: idx * 4, orig: s, trans: '' }));
        return {
            origLrc: String(origLrc || '').trim(),
            transLrc: '',
            mergedLrc: String(origLrc || '').trim(),
            lines: fallbackLines
        };
    }

    const transByKey = new Map();
    for (const t of transParsed) {
        if (!t.text || t.text === '//') continue;
        // 精确到 0.2s 桶匹配译文时间轴
        const bucket = Math.round(t.time * 5);
        if (!transByKey.has(bucket)) transByKey.set(bucket, t.text);
    }

    const lines = [];
    const mergedTextLines = [];
    for (const o of origParsed) {
        if (!o.text && lines.length === 0) continue;
        const bucket = Math.round(o.time * 5);
        const trans = transByKey.get(bucket) || transByKey.get(bucket - 1) || transByKey.get(bucket + 1) || '';
        lines.push({ time: o.time, orig: o.text, trans: (trans && trans !== o.text) ? trans : '' });
        const ts = formatLrcTimestamp(o.time);
        if (o.text) {
            mergedTextLines.push(`${ts} ${o.text}`);
            if (trans && trans !== o.text) {
                mergedTextLines.push(`${ts} ${trans}`);
            }
        }
    }

    return {
        origLrc: String(origLrc || '').trim(),
        transLrc: String(transLrc || '').trim(),
        mergedLrc: mergedTextLines.length ? mergedTextLines.join('\n') : String(origLrc || '').trim(),
        lines
    };
}

/**
 * 获取完整歌词包（优先走 Netease /lyric 获取原文 + 中文译文 tlyric，回退 Meting type=lrc）
 */
async function fetchSongLyricBundle(songId) {
    const key = String(songId);
    if (lyricBundleCache.has(key)) return lyricBundleCache.get(key);

    let origLrc = '';
    let transLrc = '';

    if (cloudApi) {
        try {
            const data = await fetchWithRetry(`${cloudApi}/lyric?id=${encodeURIComponent(key)}`);
            origLrc = (data?.lrc?.lyric || '').trim();
            transLrc = (data?.tlyric?.lyric || '').trim();
        } catch (_) {}
    }

    if (!origLrc && metingApi) {
        try {
            const url = applyProxy(buildMetingUrl({ server: 'netease', type: 'lrc', id: key }));
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(url, { signal: controller.signal });
            clearTimeout(timer);
            if (resp.ok) {
                const text = (await resp.text()).trim();
                if (text && !text.startsWith('<!') && !text.startsWith('{')) {
                    origLrc = text;
                }
            }
        } catch (_) {}
    }

    const bundle = buildBilingualLyricBundle(origLrc, transLrc);
    if (bundle.origLrc) {
        if (lyricBundleCache.size >= 120) {
            const first = lyricBundleCache.keys().next().value;
            if (first !== undefined) lyricBundleCache.delete(first);
        }
        lyricBundleCache.set(key, bundle);
    }
    return bundle;
}

async function fetchSongLyric(songId) {
    const bundle = await fetchSongLyricBundle(songId);
    if (!bundle.origLrc) return '';
    return (uiPrefs.bilingualLyrics && bundle.transLrc) ? bundle.mergedLrc : bundle.origLrc;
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

function parseCoverImageInfo(bytes) {
    if (!bytes || bytes.length < 32) return null;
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
            if (marker === 0xd9 || marker === 0xda) break;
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
        if (coverBytesCache.size >= 60) {
            const firstKey = coverBytesCache.keys().next().value;
            if (firstKey !== undefined) coverBytesCache.delete(firstKey);
        }
        coverBytesCache.set(coverUrl, info);
        return info;
    } catch (_) {
        return null;
    }
}

function buildVorbisCommentPayload(vendorBytes, comments) {
    const encoder = new TextEncoder();
    const encodedComments = comments.map(c => encoder.encode(c));
    let totalLen = 4 + vendorBytes.length + 4;
    for (const c of encodedComments) totalLen += 4 + c.length;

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
    writeUint32BE(payload, pos, 0);
    pos += 4;
    writeUint32BE(payload, pos, cover.width || 0);
    pos += 4;
    writeUint32BE(payload, pos, cover.height || 0);
    pos += 4;
    writeUint32BE(payload, pos, cover.depth || 24);
    pos += 4;
    writeUint32BE(payload, pos, 0);
    pos += 4;
    writeUint32BE(payload, pos, cover.bytes.length);
    pos += 4;
    payload.set(cover.bytes, pos);
    return payload;
}

async function embedMetadataIntoFlac(blob, { lyrics = '', title = '', artist = '', album = '', cover = null } = {}) {
    if (!lyrics && !cover && !title && !artist && !album) {
        return { blob, lyricsEmbedded: false, coverEmbedded: false };
    }
    try {
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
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
            blocks.push({ type: blockType, data: bytes.subarray(offset, offset + blockLen) });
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

        let vendorBytes = encoder.encode('Cloudmusic_Downloader_v4');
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

        if (cover && cover.bytes && cover.mime) {
            const picPayload = buildFlacPicturePayload(cover);
            if (picPayload.length <= 0xffffff) {
                const frontPicIdx = blocks.findIndex(
                    b => b.type === 6 && b.data.length >= 4 && readUint32BE(b.data, 0) === 3
                );
                if (frontPicIdx !== -1) {
                    blocks[frontPicIdx].data = picPayload;
                } else {
                    const padIdx = blocks.findIndex(b => b.type === 1);
                    const insertPos = padIdx !== -1 ? padIdx : blocks.length;
                    blocks.splice(insertPos, 0, { type: 6, data: picPayload });
                }
                coverEmbedded = true;
                modified = true;
            }
        }

        if (!modified) return { blob, lyricsEmbedded: false, coverEmbedded: false };

        let totalSize = 4 + audioFrames.length;
        for (const b of blocks) totalSize += 4 + b.data.length;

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
    for (let i = 0; i < 4; i++) frame[i] = frameId.charCodeAt(i) & 0x7f;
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

function buildId3v23UsltFrame(lyricsText) {
    const encodedLyrics = encodeUtf16LeWithBom(String(lyricsText));
    // [encoding=0x01] [lang='z','h','o'] [empty UTF-16 descriptor: FF FE 00 00] [UTF-16 lyrics with BOM]
    const payload = new Uint8Array(1 + 3 + 4 + encodedLyrics.length);
    payload[0] = 0x01;
    payload[1] = 0x7a; // 'z'
    payload[2] = 0x68; // 'h'
    payload[3] = 0x6f; // 'o'
    payload[4] = 0xff;
    payload[5] = 0xfe;
    payload[6] = 0x00;
    payload[7] = 0x00;
    payload.set(encodedLyrics, 8);
    return buildId3v23Frame('USLT', payload);
}

function buildId3v23ApicFrame(cover) {
    const encoder = new TextEncoder();
    const mimeBytes = encoder.encode(cover.mime);
    const payload = new Uint8Array(1 + mimeBytes.length + 1 + 1 + 1 + cover.bytes.length);
    let pos = 0;
    payload[pos++] = 0x00;
    payload.set(mimeBytes, pos);
    pos += mimeBytes.length;
    payload[pos++] = 0x00;
    payload[pos++] = 0x03; // Front Cover
    payload[pos++] = 0x00;
    payload.set(cover.bytes, pos);
    return buildId3v23Frame('APIC', payload);
}

/**
 * 将 TIT2/TPE1/TALB、高清封面（APIC）与同步歌词（USLT）以标准 ID3v2.3.0 写入 MP3
 */
async function embedMetadataIntoMp3(blob, { lyrics = '', title = '', artist = '', album = '', cover = null } = {}) {
    const hasCover = Boolean(cover && cover.bytes && cover.mime);
    const hasLyrics = Boolean(lyrics);
    if (!hasCover && !hasLyrics && !title && !artist && !album) {
        return { blob, lyricsEmbedded: false, coverEmbedded: false };
    }
    try {
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.length < 16) {
            return { blob, lyricsEmbedded: false, coverEmbedded: false };
        }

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
                return { blob, lyricsEmbedded: false, coverEmbedded: false };
            }
            audioOffset = nextOffset;
        }

        const frames = [];
        if (title) frames.push(buildId3v23TextFrame('TIT2', title));
        if (artist) frames.push(buildId3v23TextFrame('TPE1', artist));
        if (album) frames.push(buildId3v23TextFrame('TALB', album));
        if (hasLyrics) frames.push(buildId3v23UsltFrame(lyrics));
        if (hasCover) frames.push(buildId3v23ApicFrame(cover));

        if (!frames.length) {
            return { blob, lyricsEmbedded: false, coverEmbedded: false };
        }

        let framesSize = 0;
        for (const f of frames) framesSize += f.length;
        if (framesSize > 0x0fffffff) {
            return { blob, lyricsEmbedded: false, coverEmbedded: false };
        }

        const audioBytes = bytes.subarray(audioOffset);
        const out = new Uint8Array(10 + framesSize + audioBytes.length);
        out[0] = 0x49; out[1] = 0x44; out[2] = 0x33;
        out[3] = 0x03; out[4] = 0x00;
        out[5] = 0x00;
        writeSyncsafeUint32(out, 6, framesSize);

        let pos = 10;
        for (const f of frames) {
            out.set(f, pos);
            pos += f.length;
        }
        out.set(audioBytes, pos);

        return {
            blob: new Blob([out], { type: 'audio/mpeg' }),
            lyricsEmbedded: hasLyrics,
            coverEmbedded: hasCover
        };
    } catch (_) {
        return { blob, lyricsEmbedded: false, coverEmbedded: false };
    }
}

async function prepareSongDownloadAssets(songId, br, meta = {}) {
    const coverPromise = uiPrefs.embedCover
        ? fetchCoverImageData(songId, meta.cover)
        : Promise.resolve(null);

    const { blob: rawBlob, ext, audioUrl } = await fetchAudioBlob(songId, br);
    let finalBlob = rawBlob;
    let lrcText = '';
    let lyricsEmbedded = false;
    let coverEmbedded = false;

    const canEmbedLyrics = (ext === 'flac' || ext === 'mp3') && uiPrefs.embedFlacLyrics;
    const needLyric = canEmbedLyrics || uiPrefs.downloadLrcFile;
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
    } else if (ext === 'mp3') {
        const res = await embedMetadataIntoMp3(rawBlob, {
            lyrics: uiPrefs.embedFlacLyrics ? lrcText : '',
            title: meta.title || '',
            artist: meta.artist || '',
            album: meta.album || '',
            cover: coverData
        });
        finalBlob = res.blob;
        lyricsEmbedded = res.lyricsEmbedded;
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
// 6. 本地收藏夹、搜索历史与跨页唱片箱持久化
// =======================
function loadFavorites() {
    favoritesMap.clear();
    try {
        const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
        if (raw) {
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
                list.forEach(item => {
                    const norm = normalizeSongRecord(item);
                    if (norm) favoritesMap.set(norm.id, norm);
                });
            }
        }
    } catch (_) {}
    updateNavBadges();
}

function saveFavorites() {
    try {
        localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(Array.from(favoritesMap.values())));
    } catch (_) {}
    updateNavBadges();
}

function toggleFavoriteSong(songId) {
    const idStr = String(songId);
    if (favoritesMap.has(idStr)) {
        const removed = favoritesMap.get(idStr);
        favoritesMap.delete(idStr);
        saveFavorites();
        notifyIsland('info', `已移出收藏：${removed?.title || idStr}`, 1600);
        if (currentMode === 'favorites') openFavoritesView(false);
        return false;
    }
    const song = allSongsMap[idStr] || (currentPlayingSong?.id === idStr ? currentPlayingSong : null);
    if (!song) return false;
    favoritesMap.set(idStr, song);
    saveFavorites();
    notifyIsland('success', `已加入本地收藏：${song.title}`, 1600);
    return true;
}

function loadSearchHistory() {
    try {
        const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        searchHistory = Array.isArray(parsed) ? parsed.filter(Boolean).slice(0, 10) : [];
    } catch (_) {
        searchHistory = [];
    }
}

function recordSearchHistory(keyword) {
    const clean = String(keyword || '').trim();
    if (!clean || /^https?:\/\//i.test(clean)) return;
    searchHistory = [clean, ...searchHistory.filter(k => k !== clean)].slice(0, 10);
    try {
        localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(searchHistory));
    } catch (_) {}
}

function loadSessionCrate() {
    try {
        const raw = sessionStorage.getItem(CRATE_SESSION_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.songs)) {
            parsed.songs.forEach(s => {
                const norm = normalizeSongRecord(s);
                if (norm) crateSongsMap.set(norm.id, norm);
            });
        }
        if (Array.isArray(parsed?.playlists)) {
            parsed.playlists.forEach(p => {
                if (p?.id) cratePlaylistsMap.set(String(p.id), p);
            });
        }
    } catch (_) {}
}

function saveSessionCrate() {
    try {
        sessionStorage.setItem(CRATE_SESSION_KEY, JSON.stringify({
            songs: Array.from(crateSongsMap.values()),
            playlists: Array.from(cratePlaylistsMap.values())
        }));
    } catch (_) {}
}

function addSongToCrate(song) {
    const norm = normalizeSongRecord(song);
    if (!norm) return;
    crateSongsMap.set(norm.id, norm);
    if (!crateTaskStatus.has(`song:${norm.id}`)) {
        crateTaskStatus.set(`song:${norm.id}`, { state: 'pending', note: '待下载' });
    }
    saveSessionCrate();
}

function removeSongFromCrate(songId) {
    const idStr = String(songId);
    crateSongsMap.delete(idStr);
    crateTaskStatus.delete(`song:${idStr}`);
    saveSessionCrate();
}

function updateNavBadges() {
    const favBadge = document.getElementById('fav-nav-badge');
    if (favBadge) {
        const favCount = favoritesMap.size;
        favBadge.textContent = String(favCount);
        favBadge.classList.toggle('hidden', favCount === 0);
    }

    const crateBadge = document.getElementById('crate-nav-badge');
    const totalCrate = crateSongsMap.size + cratePlaylistsMap.size;
    if (crateBadge) {
        crateBadge.textContent = String(totalCrate);
        crateBadge.classList.toggle('hidden', totalCrate === 0);
    }
}

// =======================
// 7. 探索画布（实时热搜 + 官方榜单 + 精选歌单）
// =======================
let cachedHotWords = [];
let discoveryLoadedOnce = false;

async function loadDiscoveryHub(forceRefresh = false) {
    if (!cloudApi) return;
    if (discoveryLoadedOnce && !forceRefresh) return;

    const hotBox = document.getElementById('hot-search-container');
    const topBox = document.getElementById('toplists-container');
    const curBox = document.getElementById('curated-playlists-container');

    try {
        const [hotRes, topRes, curRes] = await Promise.allSettled([
            fetchWithRetry(`${cloudApi}/search/hot/detail`),
            fetchWithRetry(`${cloudApi}/toplist`),
            fetchWithRetry(`${cloudApi}/personalized?limit=8`)
        ]);

        if (hotRes.status === 'fulfilled' && hotBox) {
            const list = (hotRes.value?.data || []).slice(0, 14);
            cachedHotWords = list.map(x => x.searchWord).filter(Boolean);
            if (list.length) {
                hotBox.innerHTML = list.map((item, idx) => `
                    <button type="button" class="tactile hot-pill" data-hot-word="${escapeHtml(item.searchWord)}">
                        <span class="hot-rank ${idx < 3 ? 'top' : ''}">${String(idx + 1).padStart(2, '0')}</span>
                        <span>${escapeHtml(item.searchWord)}</span>
                    </button>
                `).join('');
            }
        }

        if (topRes.status === 'fulfilled' && topBox) {
            const charts = (topRes.value?.list || []).slice(0, 8);
            if (charts.length) {
                topBox.innerHTML = charts.map(chart => {
                    const pid = String(chart.id);
                    const cover = normalizeCover(chart.coverImgUrl, 240);
                    return `
                        <div class="chart-tile" data-open-playlist="${pid}" data-playlist-name="${escapeHtml(chart.name)}" data-track-count="${chart.trackCount || 100}">
                            <div class="chart-cover-wrap">
                                <img src="${cover}" alt="${escapeHtml(chart.name)}" loading="lazy">
                                <button type="button" class="sleeve-play-overlay" data-quick-play-playlist="${pid}" title="立即播放榜单首支非 VIP 曲目">
                                    <span class="sleeve-play-circle">
                                        <svg width="13" height="13" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"></path></svg>
                                    </span>
                                </button>
                            </div>
                            <div style="min-width: 0; flex: 1;">
                                <div style="font-size: 13.5px; font-weight: 700; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(chart.name)}</div>
                                <div style="font-size: 11.5px; color: var(--text-secondary); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(chart.updateFrequency || '官方榜单')} · ${chart.trackCount || 100} 首</div>
                            </div>
                        </div>
                    `;
                }).join('');
            }
        }

        if (curRes.status === 'fulfilled' && curBox) {
            const playlists = (curRes.value?.result || []).slice(0, 8);
            if (playlists.length) {
                curBox.innerHTML = playlists.map(pl => {
                    const pid = String(pl.id);
                    const cover = normalizeCover(pl.picUrl || pl.coverImgUrl, 300);
                    const playBadge = formatPlayCount(pl.playCount);
                    return `
                        <div class="curated-card" data-open-playlist="${pid}" data-playlist-name="${escapeHtml(pl.name)}" data-track-count="${pl.trackCount || 0}">
                            <div class="curated-art">
                                <img src="${cover}" alt="${escapeHtml(pl.name)}" loading="lazy">
                                ${playBadge ? `<span class="curated-count-pill tabular">▶ ${playBadge}</span>` : ''}
                                <button type="button" class="sleeve-play-overlay" data-quick-play-playlist="${pid}" title="立即试听此歌单">
                                    <span class="sleeve-play-circle">
                                        <svg width="14" height="14" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"></path></svg>
                                    </span>
                                </button>
                            </div>
                            <div class="curated-title">${escapeHtml(pl.name)}</div>
                        </div>
                    `;
                }).join('');
            }
        }

        discoveryLoadedOnce = true;
    } catch (_) {}
}

async function quickPlayPlaylistFirstFree(playlistId) {
    if (!ensureApiConfigured('cloud') || !ensureApiConfigured('download')) return;
    notifyIsland('info', '正在加载歌单曲目...', 0);
    try {
        const tracks = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${encodeURIComponent(playlistId)}&limit=30&offset=0`);
        const normalized = (tracks?.songs || []).map(normalizeSongRecord).filter(Boolean);
        const first = normalized[0];
        if (!first) {
            notifyIsland('warn', '该歌单暂无可播放曲目', 2200);
            return;
        }
        playbackQueue = normalized;
        await openSongPreview(first.id);
    } catch (_) {
        notifyIsland('error', '加载歌单试听失败，请稍后重试', 2600);
    }
}

// =======================
// 8. 视图切换、工具栏与深度漫游导航栈
// =======================
function switchMainSurface(surface) {
    const discoverEl = document.getElementById('discovery-view');
    const resultsEl = document.getElementById('results-card');
    const navDiscover = document.getElementById('nav-discover-btn');
    const navFav = document.getElementById('nav-favorites-btn');

    if (surface === 'discover') {
        currentMode = 'discover';
        discoverEl?.classList.remove('hidden');
        resultsEl?.classList.add('hidden');
        navDiscover?.classList.add('is-active');
        navFav?.classList.remove('is-active');
        loadDiscoveryHub(false);
    } else {
        discoverEl?.classList.add('hidden');
        resultsEl?.classList.remove('hidden');
        navDiscover?.classList.remove('is-active');
        navFav?.classList.toggle('is-active', currentMode === 'favorites');
    }
    updateToolbarButtons();
    updateActionDock();
}

function pushCurrentViewToHistory() {
    if (currentMode === 'discover') {
        viewHistoryStack.push({ mode: 'discover' });
        return;
    }
    viewHistoryStack.push({
        mode: currentMode,
        searchType,
        searchKeywords,
        currentPage,
        totalItems,
        detailContext: detailContext ? { ...detailContext } : null,
        lastSongList: [...lastSongList],
        lastEntityList: [...lastEntityList],
        heading: document.getElementById('list-heading')?.textContent || '',
        subheading: document.getElementById('list-subheading')?.textContent || ''
    });
    if (viewHistoryStack.length > 20) viewHistoryStack.shift();
}

function renderDetailHero(ctx) {
    const hero = document.getElementById('detail-hero');
    if (!hero) return;
    if (!ctx) {
        hero.classList.add('hidden');
        return;
    }
    hero.classList.remove('hidden');
    const coverEl = document.getElementById('detail-hero-cover');
    if (coverEl) {
        const fallbackCover = lastSongList[0]?.cover || DEFAULT_COVER;
        coverEl.onerror = () => {
            coverEl.onerror = null;
            coverEl.src = fallbackCover;
        };
        coverEl.src = ctx.cover || fallbackCover;
    }
    document.getElementById('detail-hero-kicker').textContent = ctx.kicker || 'COLLECTION';
    document.getElementById('detail-hero-title').textContent = ctx.name || '--';
    document.getElementById('detail-hero-meta').textContent = ctx.metaText || '';
}

function isSongListView() {
    return ['search', 'playlist-songs', 'album-songs', 'artist-songs', 'favorites'].includes(currentMode);
}

function updateToolbarButtons() {
    const backBtn = document.getElementById('back-btn');
    const selectAllBtn = document.getElementById('select-all-btn');
    const selectPageBtn = document.getElementById('select-page-btn');
    const filterBox = document.getElementById('inline-filter-box');

    const hasBack = viewHistoryStack.length > 0 || ['playlist-songs', 'album-songs', 'artist-songs'].includes(currentMode);
    if (backBtn) {
        backBtn.classList.toggle('hidden', !hasBack);
        backBtn.style.display = hasBack ? 'inline-flex' : 'none';
    }

    const songMode = isSongListView();
    const isPlaylistList = currentMode === 'playlist';

    filterBox?.classList.toggle('hidden', !songMode);
    selectPageBtn?.classList.toggle('hidden', !(songMode || isPlaylistList));

    const canSelectAllAcrossPages = currentMode === 'playlist-songs' || currentMode === 'playlist' || currentMode === 'album-songs' || currentMode === 'artist-songs';
    if (selectAllBtn) {
        selectAllBtn.classList.toggle('hidden', !canSelectAllAcrossPages);
        if (currentMode === 'playlist') {
            selectAllBtn.textContent = '全选搜索歌单';
        } else if (currentMode === 'playlist-songs') {
            selectAllBtn.textContent = `全选整单 (${detailContext?.trackCount || totalItems})`;
        } else if (currentMode === 'album-songs' || currentMode === 'artist-songs') {
            selectAllBtn.textContent = `全选全部 (${lastSongList.length})`;
        }
    }

    if (selectPageBtn) {
        if (isPlaylistList) {
            selectPageBtn.textContent = '全选本页歌单';
        } else {
            const visibleSongs = getFilteredSongsForDisplay();
            const allChecked = visibleSongs.length > 0 && visibleSongs.every(s => crateSongsMap.has(String(s.id)));
            selectPageBtn.textContent = allChecked ? '取消本页' : '全选本页';
        }
    }
}

function updateActionDock() {
    updateNavBadges();
    syncPlayerCrateButton();
    const dock = document.getElementById('action-dock');
    const countEl = document.getElementById('dock-count');
    const unitEl = document.getElementById('dock-unit');
    const qualityEl = document.getElementById('dock-quality-label');
    const actionTextEl = document.getElementById('dock-action-text');
    const downloadBtn = document.getElementById('download-btn');
    if (!dock) return;

    const songCount = crateSongsMap.size;
    const plCount = cratePlaylistsMap.size;
    const usePlaylistMode = currentMode === 'playlist' && plCount > 0 && songCount === 0;

    if (usePlaylistMode) {
        countEl.textContent = String(plCount);
        unitEl.textContent = '个歌单';
        actionTextEl.textContent = '并发打包歌单';
        downloadBtn.onclick = () => downloadCratePlaylists();
    } else {
        countEl.textContent = String(songCount + plCount);
        unitEl.textContent = plCount > 0 && songCount > 0 ? '项混合' : (plCount > 0 ? '个歌单' : '首');
        actionTextEl.textContent = '打包下载 ZIP';
        downloadBtn.onclick = () => {
            if (songCount > 0) runCrateBatchDownload('zip');
            else if (plCount > 0) downloadCratePlaylists();
        };
    }
    if (qualityEl) qualityEl.textContent = getQualityLabel();
    dock.classList.toggle('visible', (songCount + plCount) > 0);
}

function renderSkeleton() {
    switchMainSurface('results');
    const resultsDiv = document.getElementById('search-results');
    const paginationDiv = document.getElementById('pagination');
    paginationDiv?.classList.add('hidden');
    if (!resultsDiv) return;
    resultsDiv.innerHTML = Array.from({ length: 8 }).map(() => `
        <div class="song-row" style="pointer-events: none;">
            <div class="skeleton" style="width: 18px; height: 18px; border-radius: 6px; flex-shrink: 0;"></div>
            <div class="skeleton" style="width: 44px; height: 44px; border-radius: 10px; flex-shrink: 0;"></div>
            <div style="flex: 1; display: flex; flex-direction: column; gap: 7px;">
                <div class="skeleton" style="height: 13px; width: 48%; border-radius: 4px;"></div>
                <div class="skeleton" style="height: 10px; width: 32%; border-radius: 4px;"></div>
            </div>
            <div class="skeleton" style="width: 32px; height: 32px; border-radius: 50%;"></div>
            <div class="skeleton" style="width: 32px; height: 32px; border-radius: 50%;"></div>
        </div>
    `).join('');
}

// =======================
// 9. 四维搜索、分享链接直达与专辑/歌手/歌单详情渲染
// =======================
function setSearchTypeUI(type) {
    searchType = String(type);
    const select = document.getElementById('search-type');
    if (select) select.value = searchType;

    const order = ['1', '1000', '10', '100'];
    const idx = Math.max(0, order.indexOf(searchType));
    const slider = document.getElementById('seg-slider');
    if (slider) slider.style.transform = `translateX(${idx * 100}%)`;

    document.querySelectorAll('.scope-tab').forEach(tab => {
        const active = tab.dataset.type === searchType;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
    });

    updateSmartDetectChip();
}

function updateSmartDetectChip() {
    const input = document.getElementById('search-input');
    const chip = document.getElementById('smart-detect-btn');
    const clearBtn = document.getElementById('clear-input-btn');
    const kbdHint = document.getElementById('omnibox-kbd-hint');
    if (!input || !chip) return;

    const val = input.value;
    clearBtn?.classList.toggle('hidden', !val);
    kbdHint?.classList.toggle('hidden', Boolean(val));

    const parsed = parseSmartNeteaseInput(val);
    if (parsed) {
        chip.textContent = parsed.chipText;
        chip.classList.remove('hidden');
    } else {
        chip.classList.add('hidden');
    }

    const rightTools = input.parentElement?.querySelector('.omnibox-right-tools');
    if (rightTools) {
        const toolsW = rightTools.offsetWidth || (parsed ? 176 : 36);
        input.style.paddingRight = `${Math.max(44, toolsW + 18)}px`;
    }
}

async function triggerSearch() {
    closeOmniboxPopover();
    const inputEl = document.getElementById('search-input');
    const rawInput = (inputEl?.value || '').trim();
    if (!rawInput) {
        notifyIsland('warn', '请输入关键词、网易云分享链接或数字 ID');
        inputEl?.focus();
        return;
    }
    if (!ensureApiConfigured('cloud')) return;

    const smart = parseSmartNeteaseInput(rawInput);
    if (smart) {
        pushCurrentViewToHistory();
        await executeSmartDirectOpen(smart, rawInput);
        return;
    }

    pushCurrentViewToHistory();
    searchKeywords = rawInput;
    recordSearchHistory(searchKeywords);
    currentPage = 1;
    inlineFilterKeyword = '';
    const filterInput = document.getElementById('inline-filter-input');
    if (filterInput) filterInput.value = '';
    detailContext = null;
    renderDetailHero(null);

    if (searchType === '1') currentMode = 'search';
    else if (searchType === '1000') currentMode = 'playlist';
    else if (searchType === '10') currentMode = 'album';
    else if (searchType === '100') currentMode = 'artist';

    await searchMusic();
}

async function executeSmartDirectOpen(smart, fallbackKeyword = '') {
    inlineFilterKeyword = '';
    const filterInput = document.getElementById('inline-filter-input');
    if (filterInput) filterInput.value = '';

    if (smart.kind === 'song') {
        renderSkeleton();
        notifyIsland('info', `正在解析单曲 #${smart.id}...`, 0);
        try {
            const data = await fetchWithRetry(`${cloudApi}/song/detail?ids=${encodeURIComponent(smart.id)}`);
            const songs = (data?.songs || []).map(s => {
                const priv = (data?.privileges || []).find(p => String(p.id) === String(s.id));
                return normalizeSongRecord(priv ? { ...s, privilege: priv } : s);
            }).filter(Boolean);
            if (songs.length) {
                currentMode = 'search';
                lastSongList = songs;
                totalItems = songs.length;
                detailContext = null;
                renderDetailHero(null);
                document.getElementById('list-heading').textContent = `单曲直达 · ${songs[0].title}`;
                document.getElementById('list-subheading').textContent = `歌曲 ID: ${smart.id} · 点击右侧播放或立即下载`;
                displaySongs(lastSongList);
                renderPagination();
                switchMainSurface('results');
                notifyIsland('success', `已定位单曲「${songs[0].title}」`, 2000);
                return;
            }
        } catch (_) {}
    } else if (smart.kind === 'playlist') {
        const ok = await openPlaylistById(smart.id);
        if (ok) return;
    } else if (smart.kind === 'album') {
        const ok = await openAlbumById(smart.id);
        if (ok) return;
    } else if (smart.kind === 'artist') {
        const ok = await openArtistById(smart.id);
        if (ok) return;
    }

    if (fallbackKeyword) {
        notifyIsland('warn', '未匹配直达 ID，已自动转为关键词搜索', 2200);
        searchKeywords = fallbackKeyword;
        currentPage = 1;
        currentMode = searchType === '1' ? 'search' : searchType === '1000' ? 'playlist' : searchType === '10' ? 'album' : 'artist';
        await searchMusic();
    }
}

async function searchMusic() {
    renderSkeleton();
    notifyIsland('info', `正在检索「${searchKeywords}」...`, 0);
    const offset = (currentPage - 1) * itemsPerPage;
    try {
        const data = await fetchWithRetry(
            `${cloudApi}/cloudsearch?keywords=${encodeURIComponent(searchKeywords)}&type=${searchType}&limit=${itemsPerPage}&offset=${offset}`
        );

        renderDetailHero(null);
        if (searchType === '1') {
            currentMode = 'search';
            lastSongList = (data?.result?.songs || []).map(normalizeSongRecord).filter(Boolean);
            totalItems = data?.result?.songCount || lastSongList.length;
            document.getElementById('list-heading').textContent = `单曲检索 · ${searchKeywords}（共 ${totalItems} 首）`;
            document.getElementById('list-subheading').textContent = '勾选自动汇入跨页唱片箱 · 点击歌手或专辑名可穿透浏览';
            displaySongs(lastSongList);
        } else if (searchType === '1000') {
            currentMode = 'playlist';
            lastEntityList = data?.result?.playlists || [];
            totalItems = data?.result?.playlistCount || lastEntityList.length;
            document.getElementById('list-heading').textContent = `歌单检索 · ${searchKeywords}（共 ${totalItems} 个）`;
            document.getElementById('list-subheading').textContent = '勾选可多歌单批量打包，或点击整行进入歌单曲目页';
            displayPlaylists(lastEntityList);
        } else if (searchType === '10') {
            currentMode = 'album';
            lastEntityList = data?.result?.albums || [];
            totalItems = data?.result?.albumCount || lastEntityList.length;
            document.getElementById('list-heading').textContent = `专辑检索 · ${searchKeywords}（共 ${totalItems} 张）`;
            document.getElementById('list-subheading').textContent = '点击任意专辑查看完整曲目列表并一键打包非 VIP 歌曲';
            displayAlbums(lastEntityList);
        } else if (searchType === '100') {
            currentMode = 'artist';
            lastEntityList = data?.result?.artists || [];
            totalItems = data?.result?.artistCount || lastEntityList.length;
            document.getElementById('list-heading').textContent = `歌手检索 · ${searchKeywords}（共 ${totalItems} 位）`;
            document.getElementById('list-subheading').textContent = '点击歌手进入热门代表作列表';
            displayArtists(lastEntityList);
        }

        renderPagination();
        switchMainSurface('results');
        notifyIsland('success', `已加载第 ${currentPage} 页结果`, 1600);
    } catch (error) {
        notifyIsland('error', error.name === 'AbortError' ? '检索超时，请稍后重试' : `检索失败：${error.message || '请检查 API 设置'}`, 3600);
    }
}

async function openPlaylistById(playlistId, page = 1, preloadedCover = '') {
    if (!ensureApiConfigured('cloud')) return false;
    renderSkeleton();
    notifyIsland('info', `正在读取歌单 #${playlistId}...`, 0);
    try {
        const detailData = await fetchWithRetry(`${cloudApi}/playlist/detail?id=${encodeURIComponent(playlistId)}`);
        const pl = detailData?.playlist;
        if (!pl) return false;

        currentMode = 'playlist-songs';
        currentPage = page;
        const trackCount = pl.trackCount || 0;
        const creator = pl?.creator?.nickname || '';
        detailContext = {
            kind: 'playlist',
            kicker: 'PLAYLIST · 歌单详情',
            id: String(playlistId),
            name: pl.name || `歌单 #${playlistId}`,
            cover: preloadedCover || normalizeCover(pl.coverImgUrl || pl.picUrl, 300),
            trackCount,
            metaText: `${creator ? `创建者：${creator} · ` : ''}共 ${trackCount} 首曲目 · ID: ${playlistId}`
        };
        await loadPlaylistTracksPage(playlistId, detailContext.name, trackCount);
        return true;
    } catch (_) {
        return false;
    }
}

async function loadPlaylistTracksPage(playlistId, playlistName, trackCount) {
    renderSkeleton();
    const offset = (currentPage - 1) * itemsPerPage;
    try {
        const data = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${encodeURIComponent(playlistId)}&limit=${itemsPerPage}&offset=${offset}`);
        const privMap = new Map((data?.privileges || []).map(p => [String(p.id), p]));
        lastSongList = (data?.songs || []).map(s => {
            const priv = privMap.get(String(s.id));
            return normalizeSongRecord(priv ? { ...s, privilege: priv } : s);
        }).filter(Boolean);
        totalItems = trackCount || lastSongList.length;

        renderDetailHero(detailContext);
        document.getElementById('list-heading').textContent = `${playlistName}（第 ${currentPage} 页）`;
        document.getElementById('list-subheading').textContent = `支持上方「+ 全选」跨页一键收集全部曲目`;
        displaySongs(lastSongList);
        renderPagination();
        switchMainSurface('results');
        notifyIsland('success', `已打开歌单「${playlistName}」`, 1600);
    } catch (error) {
        notifyIsland('error', error.name === 'AbortError' ? '歌单读取超时' : '获取歌单曲目失败，请检查 API 设置', 3600);
    }
}

async function openAlbumById(albumId) {
    if (!ensureApiConfigured('cloud')) return false;
    renderSkeleton();
    notifyIsland('info', `正在读取专辑 #${albumId}...`, 0);
    try {
        const data = await fetchWithRetry(`${cloudApi}/album?id=${encodeURIComponent(albumId)}`);
        const album = data?.album;
        const songs = (data?.songs || []).map(normalizeSongRecord).filter(Boolean);
        if (!album && !songs.length) return false;

        currentMode = 'album-songs';
        currentPage = 1;
        lastSongList = songs;
        totalItems = songs.length;
        const artistName = album?.artist?.name || songs[0]?.artist || '';
        const pubDate = album?.publishTime ? new Date(album.publishTime).toISOString().slice(0, 10) : '';
        detailContext = {
            kind: 'album',
            kicker: 'ALBUM · 专辑曲目',
            id: String(albumId),
            name: album?.name || `专辑 #${albumId}`,
            cover: normalizeCover(album?.picUrl || songs[0]?.cover, 300),
            trackCount: songs.length,
            metaText: [artistName, pubDate, album?.company, `共 ${songs.length} 首`].filter(Boolean).join(' · ')
        };
        renderDetailHero(detailContext);
        document.getElementById('list-heading').textContent = `${detailContext.name}（全辑 ${songs.length} 首）`;
        document.getElementById('list-subheading').textContent = '建议在顶部灵动岛设置中选用「序号 - 歌名 - 歌手」命名以保留专辑曲序';
        displaySongs(lastSongList);
        document.getElementById('pagination')?.classList.add('hidden');
        switchMainSurface('results');
        notifyIsland('success', `已加载专辑「${detailContext.name}」`, 1800);
        return true;
    } catch (_) {
        notifyIsland('error', '读取专辑详情失败', 2800);
        return false;
    }
}

async function openArtistById(artistId) {
    if (!ensureApiConfigured('cloud')) return false;
    renderSkeleton();
    notifyIsland('info', `正在读取歌手热门曲目...`, 0);
    try {
        const data = await fetchWithRetry(`${cloudApi}/artists?id=${encodeURIComponent(artistId)}`);
        const artist = data?.artist;
        const songs = (data?.hotSongs || []).map(normalizeSongRecord).filter(Boolean);
        if (!artist && !songs.length) return false;

        currentMode = 'artist-songs';
        currentPage = 1;
        lastSongList = songs;
        totalItems = songs.length;
        detailContext = {
            kind: 'artist',
            kicker: 'ARTIST · 歌手热门代表作',
            id: String(artistId),
            name: artist?.name || '歌手详情',
            cover: normalizeCover(artist?.img1v1Url || artist?.picUrl || songs[0]?.cover, 300),
            trackCount: songs.length,
            metaText: [`精选热门 ${songs.length} 首`, artist?.musicSize ? `单曲库 ${artist.musicSize}` : '', artist?.albumSize ? `专辑 ${artist.albumSize}` : ''].filter(Boolean).join(' · ')
        };
        renderDetailHero(detailContext);
        document.getElementById('list-heading').textContent = `${detailContext.name} · 热门 TOP ${songs.length}`;
        document.getElementById('list-subheading').textContent = '点击曲目所属专辑名称可进一步跳转对应专辑全辑';
        displaySongs(lastSongList);
        document.getElementById('pagination')?.classList.add('hidden');
        switchMainSurface('results');
        notifyIsland('success', `已加载歌手「${detailContext.name}」代表作`, 1800);
        return true;
    } catch (_) {
        notifyIsland('error', '读取歌手作品失败', 2800);
        return false;
    }
}

function openFavoritesView(recordHistory = true) {
    if (recordHistory && currentMode !== 'favorites') {
        pushCurrentViewToHistory();
    }
    currentMode = 'favorites';
    currentPage = 1;
    inlineFilterKeyword = '';
    const filterInput = document.getElementById('inline-filter-input');
    if (filterInput) filterInput.value = '';

    lastSongList = Array.from(favoritesMap.values());
    totalItems = lastSongList.length;
    detailContext = {
        kind: 'favorites',
        kicker: 'FAVORITES · 本地红心收藏夹',
        id: 'local-favorites',
        name: '我的本地收藏曲库',
        cover: lastSongList[0]?.cover || DEFAULT_COVER,
        trackCount: lastSongList.length,
        metaText: `保存在当前浏览器本地 · 共 ${lastSongList.length} 首曲目`
    };
    renderDetailHero(detailContext);
    document.getElementById('list-heading').textContent = `本地收藏夹（共 ${lastSongList.length} 首）`;
    document.getElementById('list-subheading').textContent = '点击任意曲目右侧红心可随时添加或移除收藏';
    displaySongs(lastSongList);
    document.getElementById('pagination')?.classList.add('hidden');
    switchMainSurface('results');
}

function getFilteredSongsForDisplay() {
    let list = Array.isArray(lastSongList) ? lastSongList : [];
    const kw = inlineFilterKeyword.trim().toLowerCase();
    if (kw) {
        list = list.filter(s =>
            (s.title || '').toLowerCase().includes(kw) ||
            (s.artist || '').toLowerCase().includes(kw) ||
            (s.album || '').toLowerCase().includes(kw)
        );
    }
    return list;
}

function displaySongs(songs) {
    const resultsDiv = document.getElementById('search-results');
    if (!resultsDiv) return;
    resultsDiv.innerHTML = '';

    const normalizedList = (songs || []).map(normalizeSongRecord).filter(Boolean);
    lastSongList = normalizedList;
    const filtered = getFilteredSongsForDisplay();

    if (!filtered.length) {
        const emptyReason = normalizedList.length > 0
            ? '当前筛选条件下没有匹配的曲目，可清空筛选词查看全部'
            : '未找到匹配曲目，请尝试更换关键词或检查 API 设置';
        resultsDiv.innerHTML = `
            <div style="padding: 46px 16px; text-align: center;">
                <div style="width: 46px; height: 46px; margin: 0 auto 10px; border-radius: 14px; background: rgba(255,255,255,0.09); border: 1px solid rgba(255,255,255,0.16); display: flex; align-items: center; justify-content: center; font-size: 18px;">♪</div>
                <div style="font-size: 14px; font-weight: 700;">暂无匹配歌曲</div>
                <div style="font-size: 12px; color: var(--text-secondary); margin-top: 4px;">${escapeHtml(emptyReason)}</div>
            </div>`;
        updateToolbarButtons();
        return;
    }

    const audio = document.getElementById('preview-audio');
    const pageBaseIdx = ['album-songs', 'artist-songs', 'favorites'].includes(currentMode)
        ? 0
        : (currentPage - 1) * itemsPerPage;

    filtered.forEach((song, idx) => {
        const idStr = song.id;
        const checked = crateSongsMap.has(idStr) ? 'checked' : '';
        const isCurrent = currentPlayingSong && currentPlayingSong.id === idStr;
        const isPlayingThis = isCurrent && audio && !audio.paused;
        const isFav = favoritesMap.has(idStr);
        const displayIdx = String(pageBaseIdx + idx + 1).padStart(2, '0');

        let qualityBadgeHtml = '';
        if (song.isVip) {
            qualityBadgeHtml = `<span class="quality-tag vip" title="VIP 曲目仅返回试听片段，批量下载默认自动跳过">VIP · 试听</span>`;
        } else if (song.hasHiRes) {
            qualityBadgeHtml = `<span class="quality-tag hires" title="支持无损 Hi-Res / FLAC 下载">Hi-Res</span>`;
        } else if (song.hasSq) {
            qualityBadgeHtml = `<span class="quality-tag sq" title="支持无损 FLAC 下载">SQ</span>`;
        }

        const artistHtml = song.artistId
            ? `<span class="entity-jump-link" data-jump-artist="${escapeHtml(song.artistId)}" title="查看歌手热门作品">${escapeHtml(song.artist)}</span>`
            : `<span>${escapeHtml(song.artist)}</span>`;
        const albumHtml = song.album
            ? (song.albumId
                ? ` · <span class="entity-jump-link" data-jump-album="${escapeHtml(song.albumId)}" title="查看整张专辑">《${escapeHtml(song.album)}》</span>`
                : ` · <span>《${escapeHtml(song.album)}》</span>`)
            : '';

        const row = document.createElement('div');
        row.className = `row-enter song-row${isCurrent ? ' is-playing' : ''}${song.isVip ? ' is-vip-row' : ''}`;
        row.style.animationDelay = `${Math.min(idx * 16, 260)}ms`;
        row.dataset.songId = idStr;
        row.innerHTML = `
            <input type="checkbox" class="song-checkbox custom-check" data-id="${idStr}" ${checked} aria-label="选择 ${escapeHtml(song.title)}">
            <span class="track-idx hide-mobile">${displayIdx}</span>
            <img src="${song.cover}" alt="封面" loading="lazy" class="row-cover">
            <div class="row-main">
                <div class="row-title-line">
                    <span class="row-title">${escapeHtml(song.title)}</span>
                    ${qualityBadgeHtml}
                </div>
                <div class="row-sub-line">${artistHtml}${albumHtml}</div>
            </div>
            <span class="row-duration tabular hide-mobile">${formatDuration(song.durationSec)}</span>
            <div class="row-actions">
                <button type="button" class="fav-btn tactile btn-t3 btn-t3-fav circle-action-btn${isFav ? ' is-fav' : ''}" data-id="${idStr}" title="${isFav ? '移出本地收藏' : '加入本地收藏'}">
                    <svg width="14" height="14" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"></path>
                    </svg>
                </button>
                <button type="button" class="download-btn tactile btn-t3 btn-t3-dl circle-action-btn" data-id="${idStr}" data-name="${escapeHtml(song.name)}" title="立即单首下载（自动内嵌封面与歌词）">
                    <svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"></path>
                    </svg>
                </button>
                <button type="button" class="preview-btn tactile ${isPlayingThis ? 'is-playing-btn' : 'btn-t3 btn-t3-play'} circle-action-btn" data-id="${idStr}" title="沉底试听与同步歌词">
                    ${isPlayingThis
                        ? '<div class="eq-wrap" style="height: 11px;"><span class="eq-bar" style="background:#032626;"></span><span class="eq-bar" style="background:#032626;"></span><span class="eq-bar" style="background:#032626;"></span></div>'
                        : '<svg width="15" height="15" style="margin-left:1px;" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"></path></svg>'}
                </button>
            </div>
        `;
        resultsDiv.appendChild(row);
    });

    updateToolbarButtons();
}

function displayPlaylists(playlists) {
    const resultsDiv = document.getElementById('search-results');
    if (!resultsDiv) return;
    resultsDiv.innerHTML = '';
    if (!playlists || !playlists.length) {
        resultsDiv.innerHTML = `<div style="padding: 44px; text-align: center; font-size: 13px; color: var(--text-secondary);">未找到匹配歌单</div>`;
        return;
    }

    playlists.forEach((playlist, idx) => {
        const pidStr = String(playlist.id);
        const checked = cratePlaylistsMap.has(pidStr) ? 'checked' : '';
        const cover = playlist.coverImgUrl ? normalizeCover(playlist.coverImgUrl, 200) : DEFAULT_COVER;
        const creator = playlist?.creator?.nickname || '';

        const row = document.createElement('div');
        row.className = 'row-enter song-row';
        row.style.animationDelay = `${Math.min(idx * 18, 260)}ms`;
        row.dataset.playlistId = pidStr;
        row.innerHTML = `
            <input type="checkbox" class="playlist-checkbox custom-check" data-id="${pidStr}" ${checked}>
            <img src="${cover}" data-pl-cover="${pidStr}" alt="封面" loading="lazy" class="row-cover" style="width: 48px; height: 48px; border-radius: 12px;">
            <div class="row-main">
                <div class="row-title">${escapeHtml(playlist.name)}</div>
                <div class="row-sub-line">${creator ? `by ${escapeHtml(creator)} · ` : ''}共 ${playlist.trackCount || 0} 首 · ID: ${pidStr}</div>
            </div>
            <span class="btn-t3" style="font-size: 11.5px; padding: 4px 11px; border-radius: 999px; flex-shrink: 0;">打开歌单 →</span>
        `;

        row.addEventListener('click', (e) => {
            if (e.target.closest('input[type="checkbox"]')) return;
            pushCurrentViewToHistory();
            openPlaylistById(pidStr, 1, cover);
        });
        resultsDiv.appendChild(row);
    });
    updateToolbarButtons();
}

function displayAlbums(albums) {
    const resultsDiv = document.getElementById('search-results');
    if (!resultsDiv) return;
    resultsDiv.innerHTML = '';
    if (!albums || !albums.length) {
        resultsDiv.innerHTML = `<div style="padding: 44px; text-align: center; font-size: 13px; color: var(--text-secondary);">未找到匹配专辑</div>`;
        return;
    }

    albums.forEach((album, idx) => {
        const aid = String(album.id);
        const cover = normalizeCover(album.picUrl, 200);
        const artistName = album?.artist?.name || (Array.isArray(album?.artists) ? album.artists.map(a => a.name).join(', ') : '');
        const pubYear = album?.publishTime ? new Date(album.publishTime).getFullYear() : '';

        const row = document.createElement('div');
        row.className = 'row-enter song-row';
        row.style.animationDelay = `${Math.min(idx * 18, 260)}ms`;
        row.innerHTML = `
            <img src="${cover}" alt="专辑封面" loading="lazy" class="row-cover" style="width: 48px; height: 48px; border-radius: 12px;">
            <div class="row-main">
                <div class="row-title">${escapeHtml(album.name)}</div>
                <div class="row-sub-line">${escapeHtml(artistName)}${pubYear ? ` · ${pubYear}` : ''}${album.size ? ` · ${album.size} 首` : ''} · ID: ${aid}</div>
            </div>
            <span class="btn-t3" style="font-size: 11.5px; padding: 4px 11px; border-radius: 999px; flex-shrink: 0;">查看专辑 →</span>
        `;
        row.addEventListener('click', () => {
            pushCurrentViewToHistory();
            openAlbumById(aid);
        });
        resultsDiv.appendChild(row);
    });
    updateToolbarButtons();
}

function displayArtists(artists) {
    const resultsDiv = document.getElementById('search-results');
    if (!resultsDiv) return;
    resultsDiv.innerHTML = '';
    if (!artists || !artists.length) {
        resultsDiv.innerHTML = `<div style="padding: 44px; text-align: center; font-size: 13px; color: var(--text-secondary);">未找到匹配歌手</div>`;
        return;
    }

    artists.forEach((artist, idx) => {
        const arid = String(artist.id);
        const avatar = normalizeCover(artist.img1v1Url || artist.picUrl, 200);

        const row = document.createElement('div');
        row.className = 'row-enter song-row';
        row.style.animationDelay = `${Math.min(idx * 18, 260)}ms`;
        row.innerHTML = `
            <img src="${avatar}" alt="${escapeHtml(artist.name)}" loading="lazy" class="row-cover" style="width: 48px; height: 48px; border-radius: 50%;">
            <div class="row-main">
                <div class="row-title">${escapeHtml(artist.name)}</div>
                <div class="row-sub-line">${artist.albumSize ? `专辑 ${artist.albumSize} · ` : ''}${artist.musicSize ? `单曲 ${artist.musicSize} · ` : ''}ID: ${arid}</div>
            </div>
            <span class="btn-t3" style="font-size: 11.5px; padding: 4px 11px; border-radius: 999px; flex-shrink: 0;">热门曲目 →</span>
        `;
        row.addEventListener('click', () => {
            pushCurrentViewToHistory();
            openArtistById(arid);
        });
        resultsDiv.appendChild(row);
    });
    updateToolbarButtons();
}

function renderPagination() {
    const paginationDiv = document.getElementById('pagination');
    if (!paginationDiv) return;
    paginationDiv.innerHTML = '';

    if (['album-songs', 'artist-songs', 'favorites'].includes(currentMode)) {
        paginationDiv.classList.add('hidden');
        return;
    }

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
            span.style.cssText = 'padding: 0 4px; color: var(--text-muted); font-size: 12px;';
            paginationDiv.appendChild(span);
            return;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = String(p);
        btn.className = `tactile page-btn tabular ${p === currentPage ? 'active' : 'btn-t2'}`;
        btn.addEventListener('click', () => {
            if (p === currentPage) return;
            currentPage = p;
            if (currentMode === 'playlist-songs' && detailContext?.id) {
                loadPlaylistTracksPage(detailContext.id, detailContext.name, detailContext.trackCount);
            } else {
                searchMusic();
            }
        });
        paginationDiv.appendChild(btn);
    });
}

function backHandler() {
    const prev = viewHistoryStack.pop();
    inlineFilterKeyword = '';
    const filterInput = document.getElementById('inline-filter-input');
    if (filterInput) filterInput.value = '';

    if (!prev || prev.mode === 'discover') {
        switchMainSurface('discover');
        return;
    }

    currentMode = prev.mode;
    searchType = prev.searchType || searchType;
    setSearchTypeUI(searchType);
    searchKeywords = prev.searchKeywords || '';
    currentPage = prev.currentPage || 1;
    totalItems = prev.totalItems || 0;
    detailContext = prev.detailContext || null;
    lastSongList = prev.lastSongList || [];
    lastEntityList = prev.lastEntityList || [];

    renderDetailHero(detailContext);
    document.getElementById('list-heading').textContent = prev.heading || '搜索结果';
    document.getElementById('list-subheading').textContent = prev.subheading || '';

    if (isSongListView()) {
        displaySongs(lastSongList);
    } else if (currentMode === 'playlist') {
        displayPlaylists(lastEntityList);
    } else if (currentMode === 'album') {
        displayAlbums(lastEntityList);
    } else if (currentMode === 'artist') {
        displayArtists(lastEntityList);
    }
    renderPagination();
    switchMainSurface('results');
}

// =======================
// 10. 智能勾选与全单非 VIP 一键收集
// =======================
function selectPageHandler(onlyNonVip = false) {
    if (currentMode === 'playlist') {
        const pageItems = lastEntityList || [];
        const allIn = pageItems.length > 0 && pageItems.every(p => cratePlaylistsMap.has(String(p.id)));
        pageItems.forEach(p => {
            const pid = String(p.id);
            if (allIn) cratePlaylistsMap.delete(pid);
            else cratePlaylistsMap.set(pid, p);
        });
        saveSessionCrate();
        displayPlaylists(lastEntityList);
    } else if (isSongListView()) {
        const candidates = getFilteredSongsForDisplay().filter(s => !onlyNonVip || !s.isVip);
        if (!candidates.length) {
            notifyIsland('warn', '本页没有符合条件的非 VIP 曲目', 2000);
            return;
        }
        const allIn = candidates.every(s => crateSongsMap.has(s.id));
        candidates.forEach(s => {
            if (allIn && !onlyNonVip) removeSongFromCrate(s.id);
            else addSongToCrate(s);
        });
        displaySongs(lastSongList);
        notifyIsland('success', allIn && !onlyNonVip ? '已取消本页选择' : `已加入唱片箱 ${candidates.length} 首曲目`, 1800);
    }
    updateActionDock();
    updateToolbarButtons();
}

async function selectAllEntitySongs(onlyNonVip = false) {
    if (!ensureApiConfigured('cloud')) return;

    if (currentMode === 'playlist') {
        notifyIsland('info', '正在拉取搜索结果歌单...', 0);
        try {
            const maxFetch = Math.min(totalItems, 300);
            for (let i = 0; i < maxFetch; i += 100) {
                const data = await fetchWithRetry(
                    `${cloudApi}/cloudsearch?keywords=${encodeURIComponent(searchKeywords)}&type=1000&limit=100&offset=${i}`
                );
                (data?.result?.playlists || []).forEach(p => cratePlaylistsMap.set(String(p.id), p));
            }
            saveSessionCrate();
            displayPlaylists(lastEntityList);
            updateActionDock();
            notifyIsland('success', `已将 ${cratePlaylistsMap.size} 个歌单加入唱片箱`, 2200);
        } catch (_) {
            notifyIsland('error', '批量拉取歌单失败', 2600);
        }
        return;
    }

    if (currentMode === 'playlist-songs' && detailContext?.id) {
        notifyIsland('info', '正在跨页扫描整张歌单曲目...', 0);
        try {
            const total = detailContext.trackCount || totalItems || 0;
            let added = 0;
            let skippedVip = 0;
            for (let i = 0; i < total; i += 1000) {
                const data = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${encodeURIComponent(detailContext.id)}&limit=1000&offset=${i}`);
                const privMap = new Map((data?.privileges || []).map(p => [String(p.id), p]));
                (data?.songs || []).forEach(raw => {
                    const priv = privMap.get(String(raw.id));
                    const norm = normalizeSongRecord(priv ? { ...raw, privilege: priv } : raw);
                    if (!norm) return;
                    if (onlyNonVip && norm.isVip) {
                        skippedVip++;
                        return;
                    }
                    addSongToCrate(norm);
                    added++;
                });
            }
            displaySongs(lastSongList);
            updateActionDock();
            updateToolbarButtons();
            const vipNote = skippedVip > 0 ? `（已自动过滤 ${skippedVip} 首 VIP 曲目）` : '';
            notifyIsland('success', `已将 ${added} 首曲目加入唱片箱${vipNote}`, 2800);
        } catch (_) {
            notifyIsland('error', '扫描全单曲目失败，请稍后重试', 3000);
        }
        return;
    }

    if (['album-songs', 'artist-songs', 'favorites'].includes(currentMode)) {
        let added = 0;
        let skipped = 0;
        lastSongList.forEach(s => {
            if (onlyNonVip && s.isVip) {
                skipped++;
                return;
            }
            addSongToCrate(s);
            added++;
        });
        displaySongs(lastSongList);
        updateActionDock();
        notifyIsland('success', `已将 ${added} 首曲目加入唱片箱${skipped ? `（过滤 ${skipped} 首 VIP）` : ''}`, 2400);
    }
}

// =======================
// 11. 单曲下载、跨页唱片箱弹窗与多线程并发下载引擎
// =======================
function triggerBrowserDownload(blob, filename) {
    const link = document.createElement('a');
    const objUrl = URL.createObjectURL(blob);
    link.href = objUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 8000);
}

async function singleDownloadWithMorph(songId, fileNameOrigin, btnEl, overrideBr = null) {
    if (!ensureApiConfigured('download')) return;
    if (btnEl && btnEl.dataset.busy === '1') return;

    const br = (Number.isFinite(Number(overrideBr)) && Number(overrideBr) > 0)
        ? Number(overrideBr)
        : getSelectedQuality(true);

    const restoreIcon = '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"></path></svg>';

    if (btnEl) {
        btnEl.dataset.busy = '1';
        const r = 8, c = 2 * Math.PI * r;
        btnEl.innerHTML = `<svg width="17" height="17" style="animation: vinylSpin 0.9s linear infinite;" viewBox="0 0 24 24"><circle cx="12" cy="12" r="${r}" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="2.5"/><circle cx="12" cy="12" r="${r}" fill="none" stroke="#67e8f9" stroke-width="2.5" stroke-dasharray="${c}" stroke-dashoffset="${c * 0.62}" stroke-linecap="round"/></svg>`;
    }

    const songMeta = allSongsMap[String(songId)]
        || (currentPlayingSong && currentPlayingSong.id === String(songId) ? currentPlayingSong : null)
        || { id: String(songId), title: fileNameOrigin, artist: '', album: '', cover: '' };

    const baseName = songMeta.artist
        ? formatDownloadBaseName(songMeta, null)
        : safeFileName(fileNameOrigin);

    notifyIsland('info', `正在下载（${getQualityShortLabelById(br)}）：${baseName}`, 0);

    try {
        const { blob, ext, lrcText, lyricsEmbedded, coverEmbedded } = await prepareSongDownloadAssets(songId, br, {
            title: songMeta.title,
            artist: songMeta.artist,
            album: songMeta.album,
            cover: songMeta.cover
        });

        const filename = `${baseName}.${ext}`;
        triggerBrowserDownload(blob, filename);

        if (lrcText) {
            const lrcBlob = new Blob([lrcText], { type: 'text/plain;charset=utf-8' });
            setTimeout(() => triggerBrowserDownload(lrcBlob, `${baseName}.lrc`), 260);
        }

        const embeddedTags = [];
        if (lyricsEmbedded) embeddedTags.push('歌词');
        if (coverEmbedded) embeddedTags.push('封面');
        const embeddedSuffix = embeddedTags.length ? `（已内嵌${embeddedTags.join('、')}）` : '';
        notifyIsland('success', `下载完成：${filename}${embeddedSuffix}${lrcText ? ' + .lrc' : ''}`, 2800);

        if (btnEl) {
            btnEl.style.background = 'var(--emerald-core)';
            btnEl.style.color = '#032622';
            btnEl.innerHTML = '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"></path></svg>';
            setTimeout(() => {
                btnEl.dataset.busy = '0';
                btnEl.style.background = '';
                btnEl.style.color = '';
                btnEl.innerHTML = restoreIcon;
            }, 1800);
        }
    } catch (error) {
        notifyIsland('error', `下载失败：${error.message || '请检查网络或 API 设置'}`, 3600);
        if (btnEl) {
            btnEl.dataset.busy = '0';
            btnEl.innerHTML = restoreIcon;
        }
    }
}

function renderCrateModalList() {
    const listEl = document.getElementById('crate-items-list');
    const summaryEl = document.getElementById('crate-summary-text');
    const retryBtn = document.getElementById('crate-retry-failed-btn');
    if (!listEl) return;

    const songs = Array.from(crateSongsMap.values());
    const playlists = Array.from(cratePlaylistsMap.values());
    const nonVipCount = songs.filter(s => !s.isVip).length;
    const vipCount = songs.length - nonVipCount;

    let failedCount = 0;
    crateTaskStatus.forEach(v => { if (v.state === 'failed') failedCount++; });
    retryBtn?.classList.toggle('hidden', failedCount === 0);

    if (summaryEl) {
        const parts = [`已收集 ${songs.length} 首单曲`];
        if (playlists.length) parts.push(`${playlists.length} 个歌单`);
        parts.push(`非 VIP 可完整下载 ${nonVipCount} 首`);
        if (vipCount > 0) parts.push(`含 ${vipCount} 首 VIP`);
        parts.push(`目标音质：${getQualityLabel()}`);
        summaryEl.textContent = parts.join(' · ');
    }

    if (!songs.length && !playlists.length) {
        listEl.innerHTML = `
            <div style="padding: 36px 12px; text-align: center; color: var(--text-secondary); font-size: 12.5px;">
                唱片箱为空。你可以在不同搜索、榜单、专辑或歌单中任意勾选曲目，它们都会自动汇总到这里统一并发下载。
            </div>`;
        return;
    }

    const songRowsHtml = songs.map((song, idx) => {
        const st = crateTaskStatus.get(`song:${song.id}`) || { state: 'pending', note: song.isVip && uiPrefs.skipVipInBatch ? 'VIP 将跳过' : '待下载' };
        return `
            <div class="crate-item">
                <span class="tabular" style="width: 22px; color: var(--text-muted); font-size: 11px;">${String(idx + 1).padStart(2, '0')}</span>
                <img src="${song.cover}" alt="" style="width: 34px; height: 34px; border-radius: 8px; object-fit: cover; flex-shrink: 0;">
                <div style="min-width: 0; flex: 1;">
                    <div style="font-weight: 600; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                        ${escapeHtml(song.title)}
                        ${song.isVip ? '<span class="quality-tag vip" style="margin-left:4px;">VIP</span>' : ''}
                    </div>
                    <div style="font-size: 11px; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(song.artist)}${song.album ? ` · ${escapeHtml(song.album)}` : ''}</div>
                </div>
                <span class="crate-status-pill ${st.state}" ${st.state === 'failed' ? `data-retry-song="${song.id}" title="点击单独重试"` : ''}>${escapeHtml(st.note)}</span>
                <button type="button" class="tactile btn-t4" data-remove-crate-song="${song.id}" style="width: 24px; height: 24px; border-radius: 50%; font-size: 11px;" title="移出唱片箱">✕</button>
            </div>
        `;
    }).join('');

    const plRowsHtml = playlists.map(pl => `
        <div class="crate-item">
            <span class="quality-tag sq">歌单</span>
            <div style="min-width: 0; flex: 1; font-weight: 600; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                ${escapeHtml(pl.name)} <span style="font-weight:400; color:var(--text-secondary);">(${pl.trackCount || 0} 首)</span>
            </div>
            <button type="button" class="tactile btn-t4" data-remove-crate-pl="${pl.id}" style="width: 24px; height: 24px; border-radius: 50%; font-size: 11px;" title="移出唱片箱">✕</button>
        </div>
    `).join('');

    listEl.innerHTML = plRowsHtml + songRowsHtml;
}

function openCrateModal() {
    renderCrateModalList();
    document.getElementById('crate-modal')?.classList.remove('modal-hidden');
}

function closeCrateModal() {
    document.getElementById('crate-modal')?.classList.add('modal-hidden');
}

/**
 * 多线程并发唱片箱下载引擎（支持 'zip' 压缩包打包 与 'direct' 逐首直存本地，及 onlyFailed 失败项精准重试）
 */
async function runCrateBatchDownload(mode = 'zip', onlyFailed = false) {
    if (!ensureApiConfigured('download')) return;
    if (isDownloading) {
        notifyIsland('warn', '已有并发下载任务正在运行');
        return;
    }

    let songs = Array.from(crateSongsMap.values());
    if (onlyFailed) {
        songs = songs.filter(s => crateTaskStatus.get(`song:${s.id}`)?.state === 'failed');
    }
    if (!songs.length) {
        if (cratePlaylistsMap.size > 0) {
            await downloadCratePlaylists();
            return;
        }
        notifyIsland('warn', '唱片箱中暂无待下载曲目');
        return;
    }

    const br = getSelectedQuality(true);
    const workerCount = Math.max(1, Math.min(4, Number(uiPrefs.concurrency) || 3));
    isDownloading = true;
    cancelDownloadFlag = false;

    const zip = mode === 'zip' ? new JSZip() : null;
    const usedNames = new Set();
    const allocateUniqueBaseName = (desired) => {
        let candidate = desired;
        let suffix = 2;
        while (usedNames.has(candidate.toLowerCase())) {
            candidate = `${desired} (${suffix++})`;
        }
        usedNames.add(candidate.toLowerCase());
        return candidate;
    };

    const total = songs.length;
    let finished = 0;
    let successCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const startTime = Date.now();

    songs.forEach(s => {
        crateTaskStatus.set(`song:${s.id}`, { state: 'pending', note: '排队中' });
    });
    renderCrateModalList();
    showIslandProgress(true, 0, `并发下载启动（${workerCount} 线程）`, `共 ${total} 首 · ${getQualityShortLabelById(br)}`);

    let cursor = 0;
    const workerLoop = async () => {
        while (!cancelDownloadFlag) {
            const idx = cursor++;
            if (idx >= total) break;
            const song = songs[idx];
            const key = `song:${song.id}`;

            if (uiPrefs.skipVipInBatch && song.isVip) {
                skippedCount++;
                finished++;
                crateTaskStatus.set(key, { state: 'skipped', note: '已跳过 VIP' });
                renderCrateModalList();
                const pct = Math.round((finished / total) * 100);
                showIslandProgress(true, pct, song.title, `跳过 VIP · 进度 ${finished}/${total}`, song.cover);
                continue;
            }

            crateTaskStatus.set(key, { state: 'active', note: '下载内嵌中...' });
            renderCrateModalList();

            try {
                const { blob, ext, lrcText, lyricsEmbedded, coverEmbedded } = await prepareSongDownloadAssets(song.id, br, {
                    title: song.title,
                    artist: song.artist,
                    album: song.album,
                    cover: song.cover
                });

                const uniqueBase = allocateUniqueBaseName(formatDownloadBaseName(song, idx + 1));
                if (mode === 'zip' && zip) {
                    zip.file(`${uniqueBase}.${ext}`, blob);
                    if (lrcText) zip.file(`${uniqueBase}.lrc`, lrcText);
                } else {
                    triggerBrowserDownload(blob, `${uniqueBase}.${ext}`);
                    if (lrcText) {
                        const lrcBlob = new Blob([lrcText], { type: 'text/plain;charset=utf-8' });
                        setTimeout(() => triggerBrowserDownload(lrcBlob, `${uniqueBase}.lrc`), 220);
                    }
                }

                successCount++;
                const tags = [coverEmbedded ? '封面' : '', lyricsEmbedded ? '歌词' : ''].filter(Boolean).join('+');
                crateTaskStatus.set(key, { state: 'done', note: `✓ ${ext.toUpperCase()}${tags ? ` · ${tags}` : ''}` });
            } catch (_) {
                failedCount++;
                crateTaskStatus.set(key, { state: 'failed', note: '✕ 失败 · 重试' });
            }

            finished++;
            renderCrateModalList();
            const percent = Math.round((finished / total) * 100);
            const elapsed = (Date.now() - startTime) / 1000;
            const remain = total - finished;
            const est = finished > 0 ? Math.max(1, Math.round((elapsed / finished) * remain)) : 0;
            const sub = remain > 0
                ? `${workerCount}x 并发 · ${finished}/${total} · 约剩 ${est}s`
                : `已完成 ${finished}/${total}（成功 ${successCount}）`;
            showIslandProgress(true, percent, song.title, sub, song.cover);
        }
    };

    try {
        await Promise.all(Array.from({ length: Math.min(workerCount, total) }, () => workerLoop()));

        if (cancelDownloadFlag) {
            isDownloading = false;
            showIslandProgress(false);
            notifyIsland('info', '已取消并发下载队列', 2200);
            return;
        }

        if (successCount === 0) {
            isDownloading = false;
            showIslandProgress(false);
            notifyIsland('warn', skippedCount > 0 && failedCount === 0
                ? `所选 ${skippedCount} 首均为 VIP 曲目，已按偏好跳过`
                : '未能成功下载音频，可在唱片箱中点击重试', 3600);
            return;
        }

        if (mode === 'zip' && zip) {
            showIslandProgress(true, 100, '正在封装无损 ZIP 归档...', `成功 ${successCount} 首${skippedCount ? ` · 跳过 VIP ${skippedCount} 首` : ''}`);
            const archiveNamePrefix = detailContext?.name ? safeFileName(detailContext.name) : '网易云音乐打包';
            const content = await zip.generateAsync({ type: 'blob' });
            triggerBrowserDownload(content, `${archiveNamePrefix}_${getNowTimeStr()}.zip`);
        }

        isDownloading = false;
        showIslandProgress(false);
        const summaryParts = [`成功 ${successCount} 首`];
        if (skippedCount) summaryParts.push(`跳过 VIP ${skippedCount} 首`);
        if (failedCount) summaryParts.push(`失败 ${failedCount} 首（可在唱片箱重试）`);
        notifyIsland('success', `${mode === 'zip' ? 'ZIP 打包完成' : '逐首直存完成'}（${summaryParts.join(' · ')}）`, 3600);
    } catch (error) {
        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('error', `批量下载异常：${error.message || '请检查网络'}`, 4000);
    }
}

async function downloadCratePlaylists() {
    const playlists = Array.from(cratePlaylistsMap.values());
    if (!playlists.length) return;
    if (!ensureApiConfigured('cloud') || !ensureApiConfigured('download')) return;
    if (isDownloading) return;

    const br = getSelectedQuality(true);
    const workerCount = Math.max(1, Math.min(4, Number(uiPrefs.concurrency) || 3));
    isDownloading = true;
    cancelDownloadFlag = false;
    showIslandProgress(true, 0, '准备并发打包歌单...', `共 ${playlists.length} 个歌单 · ${getQualityLabel()}`);

    try {
        const masterZip = new JSZip();
        let plIdx = 0;

        for (const pl of playlists) {
            if (cancelDownloadFlag) break;
            plIdx++;
            const pid = String(pl.id);
            const detail = await fetchWithRetry(`${cloudApi}/playlist/detail?id=${encodeURIComponent(pid)}`);
            const playlistName = detail?.playlist?.name || pl.name || `歌单_${pid}`;
            const trackCount = detail?.playlist?.trackCount || 0;
            let allTracks = [];
            for (let i = 0; i < trackCount; i += 1000) {
                if (cancelDownloadFlag) break;
                const res = await fetchWithRetry(`${cloudApi}/playlist/track/all?id=${encodeURIComponent(pid)}&limit=1000&offset=${i}`);
                const privMap = new Map((res?.privileges || []).map(p => [String(p.id), p]));
                const normalized = (res?.songs || []).map(s => {
                    const priv = privMap.get(String(s.id));
                    return normalizeSongRecord(priv ? { ...s, privilege: priv } : s);
                }).filter(Boolean);
                allTracks = allTracks.concat(normalized);
            }

            if (uiPrefs.skipVipInBatch) {
                allTracks = allTracks.filter(s => !s.isVip);
            }

            const playlistZip = new JSZip();
            const usedNames = new Set();
            let cursor = 0;
            let doneInPl = 0;

            const plWorker = async () => {
                while (!cancelDownloadFlag) {
                    const idx = cursor++;
                    if (idx >= allTracks.length) break;
                    const song = allTracks[idx];
                    try {
                        const { blob, ext, lrcText } = await prepareSongDownloadAssets(song.id, br, {
                            title: song.title,
                            artist: song.artist,
                            album: song.album,
                            cover: song.cover
                        });
                        let base = formatDownloadBaseName(song, idx + 1);
                        let n = 2;
                        while (usedNames.has(base.toLowerCase())) base = `${formatDownloadBaseName(song, idx + 1)} (${n++})`;
                        usedNames.add(base.toLowerCase());
                        playlistZip.file(`${base}.${ext}`, blob);
                        if (lrcText) playlistZip.file(`${base}.lrc`, lrcText);
                    } catch (_) {}
                    doneInPl++;
                    const overallPct = Math.round(((plIdx - 1) / playlists.length) * 100 + (doneInPl / Math.max(allTracks.length, 1)) * (100 / playlists.length));
                    showIslandProgress(true, overallPct, playlistName, `曲目 ${doneInPl}/${allTracks.length} · 歌单 ${plIdx}/${playlists.length}`, song.cover);
                }
            };

            await Promise.all(Array.from({ length: Math.min(workerCount, Math.max(1, allTracks.length)) }, () => plWorker()));
            if (cancelDownloadFlag) break;

            if (playlists.length === 1) {
                showIslandProgress(true, 100, '正在生成歌单 ZIP...', playlistName);
                const singleBlob = await playlistZip.generateAsync({ type: 'blob' });
                triggerBrowserDownload(singleBlob, `${safeFileName(playlistName)}_${getNowTimeStr()}.zip`);
                isDownloading = false;
                showIslandProgress(false);
                notifyIsland('success', `歌单「${playlistName}」打包完成`, 3200);
                return;
            }

            const plBlob = await playlistZip.generateAsync({ type: 'blob' });
            masterZip.file(`${safeFileName(playlistName)}.zip`, plBlob);
        }

        if (cancelDownloadFlag) {
            isDownloading = false;
            showIslandProgress(false);
            notifyIsland('info', '已取消歌单打包', 2200);
            return;
        }

        showIslandProgress(true, 100, '正在生成总歌单归档...', `共 ${playlists.length} 个歌单`);
        const masterBlob = await masterZip.generateAsync({ type: 'blob' });
        triggerBrowserDownload(masterBlob, `歌单合集_${getNowTimeStr()}.zip`);
        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('success', `歌单合集打包完成（共 ${playlists.length} 个）`, 3200);
    } catch (error) {
        isDownloading = false;
        showIslandProgress(false);
        notifyIsland('error', `歌单打包失败：${error.message || '请检查网络'}`, 3800);
    }
}

function exportCrateM3u8() {
    const songs = Array.from(crateSongsMap.values());
    if (!songs.length) {
        notifyIsland('warn', '唱片箱中暂无曲目可导出', 1800);
        return;
    }
    const lines = ['#EXTM3U'];
    songs.forEach(s => {
        const sec = Math.round(s.durationSec || -1);
        lines.push(`#EXTINF:${sec},${s.artist} - ${s.title}`);
        lines.push(`https://music.163.com/#/song?id=${s.id}`);
    });
    const blob = new Blob([lines.join('\n')], { type: 'audio/x-mpegurl;charset=utf-8' });
    triggerBrowserDownload(blob, `网易云唱片箱清单_${getNowTimeStr()}.m3u8`);
    notifyIsland('success', `已导出 ${songs.length} 首曲目清单 (.m3u8)`, 2200);
}

// =======================
// 12. 沉底播放栏、封面流光采样、双语同步歌词舞台与 MediaSession
// =======================
function extractCoverAmbientColor(coverUrl) {
    if (!coverUrl || typeof document === 'undefined') return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        try {
            const canvas = document.createElement('canvas');
            canvas.width = 16;
            canvas.height = 16;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.drawImage(img, 0, 0, 16, 16);
            const data = ctx.getImageData(0, 0, 16, 16).data;
            let rSum = 0, gSum = 0, bSum = 0, weightSum = 0;
            for (let i = 0; i < data.length; i += 4) {
                const r = data[i], g = data[i + 1], b = data[i + 2];
                const max = Math.max(r, g, b), min = Math.min(r, g, b);
                const luma = 0.299 * r + 0.587 * g + 0.114 * b;
                if (luma < 22 || luma > 235) continue;
                const sat = max === 0 ? 0 : (max - min) / max;
                const w = 0.4 + sat * 1.8;
                // 抑制紫色偏色（保持海洋青蓝/琥珀暖调声学质感）
                const safeR = (r > b && b > g + 35) ? Math.round(r * 0.65) : r;
                rSum += safeR * w;
                gSum += g * w;
                bSum += b * w;
                weightSum += w;
            }
            if (weightSum > 0) {
                const root = document.documentElement.style;
                root.setProperty('--aura-r', String(Math.round(rSum / weightSum)));
                root.setProperty('--aura-g', String(Math.round(gSum / weightSum)));
                root.setProperty('--aura-b', String(Math.round(bSum / weightSum)));
                root.setProperty('--aura-opacity', '1');
            }
        } catch (_) {}
    };
    img.src = normalizeCover(coverUrl, 120);
}

function updateMediaSessionMetadata(song) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !song) return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: song.title,
            artist: song.artist,
            album: song.album || '网易云音乐批量下载',
            artwork: [
                { src: normalizeCover(song.cover, 300), sizes: '300x300', type: 'image/jpeg' },
                { src: normalizeCover(song.cover, 800), sizes: '800x800', type: 'image/jpeg' }
            ]
        });
    } catch (_) {}
}

function bindMediaSessionHandlers(audio) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const safeSet = (action, fn) => {
        try { navigator.mediaSession.setActionHandler(action, fn); } catch (_) {}
    };
    safeSet('play', () => audio.play().catch(() => {}));
    safeSet('pause', () => audio.pause());
    safeSet('previoustrack', () => playAdjacentSong(-1));
    safeSet('nexttrack', () => playAdjacentSong(1));
    safeSet('seekto', (details) => {
        if (Number.isFinite(details?.seekTime)) audio.currentTime = details.seekTime;
    });
}

function renderLyricsStageLines() {
    const viewport = document.getElementById('lyrics-scroll-viewport');
    if (!viewport) return;

    if (!currentLyricLines.length) {
        viewport.innerHTML = `
            <div class="lyric-line active" style="cursor: default;">
                <div class="lyric-orig">纯音乐或暂未收录时间轴歌词</div>
                <div class="lyric-trans">尽情享受纯粹器乐之声</div>
            </div>`;
        return;
    }

    viewport.innerHTML = currentLyricLines.map((line, idx) => `
        <div class="lyric-line${idx === activeLyricIdx ? ' active' : ''}" data-lyric-idx="${idx}" data-seek-time="${line.time}">
            <div class="lyric-orig">${escapeHtml(line.orig || '···')}</div>
            ${(showLyricTranslation && line.trans) ? `<div class="lyric-trans">${escapeHtml(line.trans)}</div>` : ''}
        </div>
    `).join('');
}

function findLyricIndexAtTime(sec) {
    if (!currentLyricLines.length) return -1;
    let lo = 0;
    let hi = currentLyricLines.length - 1;
    let ans = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (currentLyricLines[mid].time <= sec + 0.12) {
            ans = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return ans;
}

function syncActiveLyricLine(currentTimeSec, forceScroll = false) {
    if (!currentLyricLines.length) return;
    const nextIdx = findLyricIndexAtTime(currentTimeSec);
    if (nextIdx === activeLyricIdx && !forceScroll) return;

    const viewport = document.getElementById('lyrics-scroll-viewport');
    if (!viewport) return;

    if (activeLyricIdx >= 0) {
        viewport.querySelector(`.lyric-line[data-lyric-idx="${activeLyricIdx}"]`)?.classList.remove('active');
    }
    activeLyricIdx = nextIdx;
    const activeEl = viewport.querySelector(`.lyric-line[data-lyric-idx="${activeLyricIdx}"]`);
    if (activeEl) {
        activeEl.classList.add('active');
        const stageOpen = document.getElementById('lyrics-stage')?.classList.contains('open');
        if (stageOpen && (forceScroll || Date.now() > userLyricScrollLockUntil)) {
            const targetTop = activeEl.offsetTop - viewport.clientHeight * 0.36 + activeEl.clientHeight * 0.5;
            viewport.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
        }
    }
}

function closePlayerQueuePopover() {
    const pop = document.getElementById('bp-queue-popover');
    const btn = document.getElementById('bp-queue-btn');
    if (!pop) return;
    pop.classList.add('popover-closed');
    btn?.setAttribute('aria-expanded', 'false');
    btn?.classList.remove('is-active');
}

function closePlayerVolumePopover() {
    const pop = document.getElementById('bp-volume-popover');
    const btn = document.getElementById('bp-volume-btn');
    if (!pop) return;
    pop.classList.add('popover-closed');
    btn?.setAttribute('aria-expanded', 'false');
}

function closePlayerMoreMenu() {
    const menu = document.getElementById('bp-more-menu');
    const btn = document.getElementById('bp-more-btn');
    if (!menu) return;
    menu.classList.add('popover-closed');
    btn?.setAttribute('aria-expanded', 'false');
    btn?.classList.remove('is-active');
}

function closeAllPlayerPopovers(exceptId = null) {
    if (exceptId !== 'bp-quality-menu') closePlayerQualityMenu();
    if (exceptId !== 'bp-queue-popover') closePlayerQueuePopover();
    if (exceptId !== 'bp-volume-popover') closePlayerVolumePopover();
    if (exceptId !== 'bp-more-menu') closePlayerMoreMenu();
}

function positionDropupPopover(popEl, anchorBtn, align = 'center') {
    if (!popEl || !anchorBtn) return;
    const rect = anchorBtn.getBoundingClientRect();
    const popW = popEl.offsetWidth || 180;
    let left;
    if (align === 'right') {
        left = rect.right - popW;
    } else if (align === 'left') {
        left = rect.left;
    } else {
        left = rect.left + rect.width / 2 - popW / 2;
    }
    left = Math.max(12, Math.min(left, window.innerWidth - popW - 12));
    const bottom = Math.max(12, window.innerHeight - rect.top + 12);
    popEl.style.left = `${left}px`;
    popEl.style.bottom = `${bottom}px`;
}

function syncPlayerCrateButton() {
    const btn = document.getElementById('bp-crate-btn');
    if (!btn) return;
    const inCrate = Boolean(currentPlayingSong && crateSongsMap.has(String(currentPlayingSong.id)));
    btn.classList.toggle('is-active', inCrate);
    btn.title = inCrate ? '已在待下载唱片箱（点击移出）' : '加入待下载唱片箱';
}

function updateVolumeUI(volPercent) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(volPercent) || 0)));
    const slider = document.getElementById('bp-volume');
    const pctEl = document.getElementById('bp-volume-pct');
    const icon = document.getElementById('bp-volume-icon');
    const btn = document.getElementById('bp-volume-btn');
    if (slider && Number(slider.value) !== pct) slider.value = String(pct);
    if (pctEl) pctEl.textContent = String(pct);
    if (btn) btn.title = pct === 0 ? '已静音（点击恢复音量）' : `音量 ${pct}%（点击静音）`;
    if (icon) {
        if (pct === 0) {
            icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H3v6h3l5 4V5zM23 9l-6 6M17 9l6 6"></path>';
        } else if (pct < 45) {
            icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H3v6h3l5 4V5zM15.54 8.46a5 5 0 010 7.07"></path>';
        } else {
            icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H3v6h3l5 4V5zM15.54 8.46a5 5 0 010 7.07M18.36 5.64a9 9 0 010 12.72"></path>';
        }
    }
}

function renderPlayerQueuePopover() {
    const pop = document.getElementById('bp-queue-popover');
    if (!pop) return;
    const list = playbackQueue.length ? playbackQueue : (currentPlayingSong ? [currentPlayingSong] : []);
    const header = `
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 8px; border-bottom: 1px solid rgba(255,255,255,0.14);">
            <div style="display: flex; align-items: baseline; gap: 7px;">
                <span style="font-size: 13px; font-weight: 700; color: #fff;">当前播放队列</span>
                <span class="tabular" style="font-size: 11px; color: var(--text-muted);">共 ${list.length} 首</span>
            </div>
            ${list.length > 0 ? '<button type="button" data-queue-clear="1" class="tactile btn-t4" style="font-size: 11px; padding: 3px 8px; border-radius: 8px;">清空</button>' : ''}
        </div>
    `;

    if (!list.length) {
        pop.innerHTML = `${header}<div style="padding: 26px 12px; text-align: center; font-size: 12px; color: var(--text-muted);">暂无待播曲目，点任意歌曲试听即可加入队列</div>`;
        return;
    }

    const rows = list.map((song, idx) => {
        const isCurrent = currentPlayingSong && String(song.id) === String(currentPlayingSong.id);
        return `
            <div class="bp-queue-row ${isCurrent ? 'is-current' : ''}" data-queue-play-id="${escapeHtml(song.id)}">
                <span class="tabular" style="width: 20px; text-align: center; font-size: 11px; opacity: 0.72; flex-shrink: 0;">${isCurrent ? '▶' : idx + 1}</span>
                <div style="min-width: 0; flex: 1;">
                    <div style="font-weight: ${isCurrent ? '700' : '500'}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(song.title)}</div>
                    <div style="font-size: 11px; opacity: 0.68; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(song.artist)}</div>
                </div>
                <span class="tabular" style="font-size: 11px; opacity: 0.56; flex-shrink: 0;">${formatDuration(song.durationSec)}</span>
                <button type="button" data-queue-remove-id="${escapeHtml(song.id)}" class="tactile btn-t4" style="width: 22px; height: 22px; border-radius: 6px; font-size: 11px; flex-shrink: 0;" title="从队列移除">✕</button>
            </div>
        `;
    }).join('');
    pop.innerHTML = `${header}<div class="bp-queue-list">${rows}</div>`;
}

function togglePlayerQueuePopover() {
    const pop = document.getElementById('bp-queue-popover');
    const btn = document.getElementById('bp-queue-btn');
    if (!pop || !btn) return;
    const willOpen = pop.classList.contains('popover-closed');
    closeAllPlayerPopovers(willOpen ? 'bp-queue-popover' : null);
    if (willOpen) {
        renderPlayerQueuePopover();
        pop.classList.remove('popover-closed');
        positionDropupPopover(pop, btn, 'center');
        btn.setAttribute('aria-expanded', 'true');
        btn.classList.add('is-active');
    } else {
        closePlayerQueuePopover();
    }
}

function renderPlayerMoreMenu() {
    const menu = document.getElementById('bp-more-menu');
    if (!menu) return;
    const song = currentPlayingSong;
    const brShort = getQualityShortLabelById(getPreviewQuality());
    const isFav = Boolean(song && favoritesMap.has(String(song.id)));
    const items = [
        {
            action: 'download',
            label: `下载当前曲目 (${brShort})`,
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4"></path>'
        },
        {
            action: 'favorite',
            label: isFav ? '移出本地收藏' : '加入本地收藏',
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"></path>'
        },
        {
            action: 'export-lrc',
            label: '导出 .lrc 歌词文件',
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"></path>'
        }
    ];
    if (song?.albumId) {
        items.push({
            action: 'album',
            label: '查看所属专辑',
            icon: '<circle cx="12" cy="12" r="9"></circle><circle cx="12" cy="12" r="2.5"></circle>'
        });
    }
    if (song?.artistId) {
        items.push({
            action: 'artist',
            label: '查看歌手热门',
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"></path>'
        });
    }
    items.push({
        action: 'close',
        label: '关闭底栏播放器',
        danger: true,
        icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"></path>'
    });

    menu.innerHTML = items.map(item => `
        <button type="button" role="menuitem" data-more-action="${item.action}" class="suggest-item"
                style="${item.danger ? 'color: #fda4af; border-top: 1px solid rgba(255,255,255,0.12); margin-top: 4px; padding-top: 9px;' : ''}">
            <span style="display: inline-flex; align-items: center; gap: 9px; min-width: 0;">
                <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" viewBox="0 0 24 24" style="flex-shrink: 0; opacity: 0.85;">${item.icon}</svg>
                <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(item.label)}</span>
            </span>
        </button>
    `).join('');
}

function togglePlayerMoreMenu() {
    const menu = document.getElementById('bp-more-menu');
    const btn = document.getElementById('bp-more-btn');
    if (!menu || !btn) return;
    const willOpen = menu.classList.contains('popover-closed');
    closeAllPlayerPopovers(willOpen ? 'bp-more-menu' : null);
    if (willOpen) {
        renderPlayerMoreMenu();
        menu.classList.remove('popover-closed');
        positionDropupPopover(menu, btn, 'right');
        btn.setAttribute('aria-expanded', 'true');
        btn.classList.add('is-active');
    } else {
        closePlayerMoreMenu();
    }
}

function setStageTab(tabName) {
    const target = ['lyrics', 'wiki', 'simi'].includes(tabName) ? tabName : 'lyrics';
    currentStageTab = target;
    document.querySelectorAll('[data-stage-tab]').forEach(btn => {
        const active = btn.dataset.stageTab === target;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.getElementById('lyrics-scroll-viewport')?.classList.toggle('hidden', target !== 'lyrics');
    document.getElementById('stage-lyrics-tools')?.classList.toggle('hidden', target !== 'lyrics');
    document.getElementById('stage-wiki-panel')?.classList.toggle('hidden', target !== 'wiki');
    document.getElementById('stage-simi-panel')?.classList.toggle('hidden', target !== 'simi');

    if (currentPlayingSong) {
        if (target === 'wiki') loadSongWikiPanel(currentPlayingSong.id);
        if (target === 'simi') loadSongSimiPanel(currentPlayingSong.id);
    }
}

function renderSongWikiContent(panel, song, wikiData) {
    const blocks = wikiData?.data?.blocks || [];
    const basicBlock = blocks.find(b => b.code === 'SONG_PLAY_ABOUT_SONG_BASIC');
    const relatedPlBlock = blocks.find(b => b.code === 'SONG_PLAY_ABOUT_RELATED_PLAYLIST');

    const genres = [];
    const bizTags = [];
    const languages = [];

    (basicBlock?.creatives || []).forEach(cr => {
        const cType = cr.creativeType || '';
        const collectTitles = [];
        const mainT = cr?.uiElement?.mainTitle?.title;
        if (mainT && !['曲风', '推荐标签', '语种', 'BPM', '乐器'].includes(mainT)) collectTitles.push(mainT);
        (cr.uiElement?.textLinks || []).forEach(t => { if (t?.text) collectTitles.push(t.text); });
        (cr.resources || []).forEach(res => {
            const t = res?.uiElement?.mainTitle?.title;
            if (t) collectTitles.push(t);
        });
        const unique = [...new Set(collectTitles.filter(Boolean))];
        if (cType === 'songTag') genres.push(...unique);
        else if (cType === 'songBizTag') bizTags.push(...unique);
        else if (cType === 'language') languages.push(...unique);
    });

    const relatedPlaylists = [];
    (relatedPlBlock?.creatives || []).forEach(cr => {
        const res = cr.resources?.[0];
        const pid = res?.resourceId || cr.creativeId;
        const title = cr?.uiElement?.mainTitle?.title || res?.uiElement?.mainTitle?.title;
        const cover = cr?.uiElement?.image?.imageUrl || res?.uiElement?.image?.imageUrl || '';
        if (pid && title) {
            relatedPlaylists.push({ id: String(pid), name: title, cover: normalizeCover(cover, 160) });
        }
    });

    const tagCardsHtml = [];
    if (genres.length || languages.length || bizTags.length) {
        const rows = [];
        if (genres.length) {
            rows.push(`<div><div class="wiki-card-title">曲风流派</div><div class="wiki-tags-row">${genres.map(g => `<span class="wiki-tag">${escapeHtml(g)}</span>`).join('')}</div></div>`);
        }
        if (languages.length) {
            rows.push(`<div><div class="wiki-card-title">语种</div><div class="wiki-tags-row">${languages.map(l => `<span class="wiki-tag">${escapeHtml(l)}</span>`).join('')}</div></div>`);
        }
        if (bizTags.length) {
            rows.push(`<div><div class="wiki-card-title">场景与情绪标签</div><div class="wiki-tags-row">${bizTags.map(t => `<span class="wiki-tag">${escapeHtml(t)}</span>`).join('')}</div></div>`);
        }
        tagCardsHtml.push(`<div class="wiki-card" style="display: flex; flex-direction: column; gap: 14px;">${rows.join('')}</div>`);
    }

    const metaCardHtml = `
        <div class="wiki-card">
            <div class="wiki-card-title">曲目档案</div>
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px 16px; font-size: 13px; color: rgba(255,255,255,0.88);">
                <div><span style="color: rgba(255,255,255,0.50);">曲目 ID：</span><span class="tabular">${escapeHtml(song.id)}</span></div>
                <div><span style="color: rgba(255,255,255,0.50);">时长：</span><span class="tabular">${formatDuration(song.durationSec)}</span></div>
                <div><span style="color: rgba(255,255,255,0.50);">试听音质：</span><span>${escapeHtml(getQualityLabelById(getPreviewQuality()))}</span></div>
                <div><span style="color: rgba(255,255,255,0.50);">来源：</span><span>${escapeHtml(currentSongSource || '在线检索')}</span></div>
            </div>
            <div style="margin-top: 12px; display: flex; flex-wrap: wrap; gap: 8px;">
                <button type="button" data-stage-download-current="1" class="tactile btn-t2" style="padding: 6px 13px; border-radius: 999px; font-size: 12px;">下载当前曲目 (${escapeHtml(getQualityShortLabelById(getPreviewQuality()))})</button>
            </div>
        </div>
    `;

    const plCardHtml = relatedPlaylists.length ? `
        <div class="wiki-card">
            <div class="wiki-card-title">包含此曲的相关歌单</div>
            <div style="display: flex; flex-direction: column; gap: 8px;">
                ${relatedPlaylists.slice(0, 5).map(pl => `
                    <div class="simi-row" data-stage-open-playlist="${escapeHtml(pl.id)}">
                        <img src="${pl.cover}" alt="${escapeHtml(pl.name)}" referrerpolicy="no-referrer" style="width: 40px; height: 40px; border-radius: 8px; object-fit: cover; flex-shrink: 0;">
                        <div style="min-width: 0; flex: 1;">
                            <div style="font-size: 13px; font-weight: 600; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(pl.name)}</div>
                            <div style="font-size: 11.5px; color: rgba(255,255,255,0.55);">点击跳转查看歌单全部曲目</div>
                        </div>
                    </div>
                `).join('')}
            </div>
        </div>
    ` : '';

    panel.innerHTML = tagCardsHtml.join('') + metaCardHtml + plCardHtml;
}

async function loadSongWikiPanel(songId) {
    const panel = document.getElementById('stage-wiki-panel');
    if (!panel || !currentPlayingSong) return;
    const idStr = String(songId);
    if (wikiCache.has(idStr)) {
        renderSongWikiContent(panel, currentPlayingSong, wikiCache.get(idStr));
        return;
    }
    panel.innerHTML = `<div class="wiki-card" style="color: rgba(255,255,255,0.68); font-size: 13px;">正在读取音乐百科...</div>`;
    try {
        const wikiBase = appConfig?.wiki?.summaryApi || (cloudApi ? `${cloudApi}/song/wiki/summary` : '');
        const url = wikiBase ? `${wikiBase}${wikiBase.includes('?') ? '&' : '?'}id=${encodeURIComponent(idStr)}` : '';
        const data = url ? await fetchWithRetry(url) : null;
        wikiCache.set(idStr, data || {});
        if (currentPlayingSong && String(currentPlayingSong.id) === idStr) {
            renderSongWikiContent(panel, currentPlayingSong, data || {});
        }
    } catch (_) {
        if (currentPlayingSong && String(currentPlayingSong.id) === idStr) {
            renderSongWikiContent(panel, currentPlayingSong, {});
        }
    }
}

function renderSongSimiContent(panel, songs) {
    if (!songs || !songs.length) {
        panel.innerHTML = `<div class="wiki-card" style="color: rgba(255,255,255,0.66); font-size: 13px;">暂无相似曲目推荐</div>`;
        return;
    }
    panel.innerHTML = songs.map(song => `
        <div class="simi-row" data-simi-play-id="${escapeHtml(song.id)}">
            <img src="${song.cover}" alt="${escapeHtml(song.title)}" referrerpolicy="no-referrer" style="width: 44px; height: 44px; border-radius: 9px; object-fit: cover; flex-shrink: 0;">
            <div style="min-width: 0; flex: 1;">
                <div style="font-size: 13.5px; font-weight: 600; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(song.title)}</div>
                <div style="font-size: 12px; color: rgba(255,255,255,0.60); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(song.artist)}${song.album ? ` · ${escapeHtml(song.album)}` : ''}</div>
            </div>
            <button type="button" data-simi-crate-id="${escapeHtml(song.id)}" class="tactile btn-t2" style="padding: 5px 10px; border-radius: 999px; font-size: 11.5px; flex-shrink: 0;">+ 唱片箱</button>
            <button type="button" data-simi-dl-id="${escapeHtml(song.id)}" class="tactile btn-t2" style="padding: 5px 10px; border-radius: 999px; font-size: 11.5px; flex-shrink: 0;">下载</button>
        </div>
    `).join('');
}

async function loadSongSimiPanel(songId) {
    const panel = document.getElementById('stage-simi-panel');
    if (!panel || !currentPlayingSong) return;
    const idStr = String(songId);
    if (simiCache.has(idStr)) {
        renderSongSimiContent(panel, simiCache.get(idStr));
        return;
    }
    panel.innerHTML = `<div class="wiki-card" style="color: rgba(255,255,255,0.68); font-size: 13px;">正在获取相似曲目推荐...</div>`;
    try {
        if (!cloudApi) throw new Error('no cloudApi');
        const data = await fetchWithRetry(`${cloudApi}/simi/song?id=${encodeURIComponent(idStr)}`);
        const normalized = (data?.songs || []).map(normalizeSongRecord).filter(Boolean);
        simiCache.set(idStr, normalized);
        if (currentPlayingSong && String(currentPlayingSong.id) === idStr) {
            renderSongSimiContent(panel, normalized);
        }
    } catch (_) {
        if (currentPlayingSong && String(currentPlayingSong.id) === idStr) {
            renderSongSimiContent(panel, []);
        }
    }
}

function toggleLyricsStage(forceState = null) {
    const stage = document.getElementById('lyrics-stage');
    const lyrBtn = document.getElementById('bp-lyrics-btn');
    if (!stage) return;
    const willOpen = typeof forceState === 'boolean' ? forceState : !stage.classList.contains('open');
    stage.classList.toggle('open', willOpen);
    document.body.classList.toggle('lyrics-stage-open', willOpen);
    lyrBtn?.classList.toggle('is-active', willOpen);
    if (willOpen) {
        const audio = document.getElementById('preview-audio');
        if (currentStageTab === 'lyrics') {
            syncActiveLyricLine(audio?.currentTime || 0, true);
        } else if (currentPlayingSong) {
            setStageTab(currentStageTab);
        }
    }
}

async function loadLyricsForCurrentTrack(songId) {
    currentLyricLines = [];
    activeLyricIdx = -1;
    const viewport = document.getElementById('lyrics-scroll-viewport');
    if (viewport) {
        viewport.innerHTML = `<div class="lyric-line active"><div class="lyric-orig">正在同步双语歌词...</div></div>`;
    }
    const bundle = await fetchSongLyricBundle(songId);
    if (!currentPlayingSong || currentPlayingSong.id !== String(songId)) return;
    currentLyricLines = bundle.lines || [];
    const transBtn = document.getElementById('stage-trans-toggle');
    if (transBtn) {
        const hasTrans = currentLyricLines.some(l => Boolean(l.trans));
        transBtn.style.opacity = hasTrans ? '1' : '0.45';
    }
    renderLyricsStageLines();
    const audio = document.getElementById('preview-audio');
    syncActiveLyricLine(audio?.currentTime || 0, true);
}

function updatePlayModeUI() {
    const btn = document.getElementById('bp-mode-btn');
    const icon = document.getElementById('bp-mode-icon');
    if (!btn || !icon) return;
    if (playMode === 'list') {
        btn.title = '播放模式：列表循环（点击切换）';
        icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M17 1l4 4-4 4M3 11V9a4 4 0 014-4h14M7 23l-4-4 4-4m14-2v2a4 4 0 01-4 4H3"></path>';
    } else if (playMode === 'one') {
        btn.title = '播放模式：单曲循环（点击切换）';
        icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M17 1l4 4-4 4M3 11V9a4 4 0 014-4h14M7 23l-4-4 4-4m14-2v2a4 4 0 01-4 4H3M11 10h2v5"></path>';
    } else {
        btn.title = '播放模式：随机漫游（点击切换）';
        icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"></path>';
    }
}

function initBottomPlayer() {
    const audio = document.getElementById('preview-audio');
    const playBtn = document.getElementById('bp-play-btn');
    const prevBtn = document.getElementById('bp-prev-btn');
    const nextBtn = document.getElementById('bp-next-btn');
    const modeBtn = document.getElementById('bp-mode-btn');
    const queueBtn = document.getElementById('bp-queue-btn');
    const queuePop = document.getElementById('bp-queue-popover');
    const crateBtn = document.getElementById('bp-crate-btn');
    const volBtn = document.getElementById('bp-volume-btn');
    const volPop = document.getElementById('bp-volume-popover');
    const volSlider = document.getElementById('bp-volume');
    const moreBtn = document.getElementById('bp-more-btn');
    const moreMenu = document.getElementById('bp-more-menu');
    const seekWrap = document.getElementById('bp-seek-wrap');
    const seekTooltip = document.getElementById('bp-seek-tooltip');
    const coverBtn = document.getElementById('bp-cover-btn');
    const lyricsBtn = document.getElementById('bp-lyrics-btn');

    if (!audio) return;
    const initVol = Number(volSlider?.value || 85);
    audio.volume = initVol / 100;
    lastNonZeroVolume = initVol > 0 ? initVol : 85;
    updateVolumeUI(initVol);
    bindMediaSessionHandlers(audio);

    const syncState = () => {
        const playing = !audio.paused && !audio.ended;
        document.getElementById('bottom-player')?.classList.toggle('is-playing', playing);
        document.getElementById('island-playing-eq')?.classList.toggle('hidden', !playing);
        document.getElementById('lyrics-stage')?.classList.toggle('is-playing', playing);
        const playIcon = document.getElementById('bp-play-icon');
        if (playIcon) {
            playIcon.innerHTML = playing
                ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"></path>'
                : '<path d="M8 5v14l11-7z"></path>';
        }
        if (queuePop && !queuePop.classList.contains('popover-closed')) {
            renderPlayerQueuePopover();
        }
        if (isSongListView()) {
            displaySongs(lastSongList);
        }
    };

    const syncProgress = () => {
        const cur = audio.currentTime || 0;
        const dur = audio.duration;
        const timeEl = document.getElementById('bp-time');
        if (timeEl) timeEl.textContent = `${formatDuration(cur)} / ${formatDuration(dur)}`;
        const pct = Number.isFinite(dur) && dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
        const barEl = document.getElementById('bp-progress');
        if (barEl) barEl.style.width = `${pct}%`;
        syncActiveLyricLine(cur, false);
    };

    audio.addEventListener('loadedmetadata', syncProgress);
    audio.addEventListener('durationchange', syncProgress);
    audio.addEventListener('timeupdate', syncProgress);
    audio.addEventListener('play', syncState);
    audio.addEventListener('pause', syncState);
    audio.addEventListener('ended', () => {
        syncState();
        if (playMode === 'one') {
            audio.currentTime = 0;
            audio.play().catch(() => {});
        } else {
            playAdjacentSong(1);
        }
    });
    audio.addEventListener('error', () => {
        notifyIsland('error', '该曲目音频流暂无法播放，已尝试提示', 3200);
        syncState();
    });

    playBtn?.addEventListener('click', () => {
        if (!audio.src) return;
        if (audio.paused) audio.play().catch(() => notifyIsland('error', '浏览器阻止了自动播放，请再点一次'));
        else audio.pause();
    });

    prevBtn?.addEventListener('click', () => playAdjacentSong(-1));
    nextBtn?.addEventListener('click', () => playAdjacentSong(1));

    modeBtn?.addEventListener('click', () => {
        const order = ['list', 'one', 'shuffle'];
        playMode = order[(order.indexOf(playMode) + 1) % order.length];
        updatePlayModeUI();
        const names = { list: '列表循环', one: '单曲循环', shuffle: '随机漫游' };
        notifyIsland('info', `播放模式：${names[playMode]}`, 1500);
    });

    // 播放队列浮层
    queueBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        closeQualityDropdown();
        closeOmniboxPopover();
        togglePlayerQueuePopover();
    });
    queuePop?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.target.closest('[data-queue-clear]')) {
            playbackQueue = currentPlayingSong ? [currentPlayingSong] : [];
            renderPlayerQueuePopover();
            notifyIsland('info', '已清空其余待播队列', 1500);
            return;
        }
        const rmBtn = e.target.closest('[data-queue-remove-id]');
        if (rmBtn) {
            const rmId = String(rmBtn.dataset.queueRemoveId);
            playbackQueue = playbackQueue.filter(s => String(s.id) !== rmId);
            renderPlayerQueuePopover();
            return;
        }
        const row = e.target.closest('[data-queue-play-id]');
        if (row) {
            openSongPreview(row.dataset.queuePlayId);
        }
    });

    // 加入 / 移出待下载唱片箱
    crateBtn?.addEventListener('click', () => {
        if (!currentPlayingSong) return;
        const idStr = String(currentPlayingSong.id);
        if (crateSongsMap.has(idStr)) {
            removeSongFromCrate(idStr);
            notifyIsland('info', `已将《${currentPlayingSong.title}》移出唱片箱`, 1600);
        } else {
            addSongToCrate(currentPlayingSong);
            notifyIsland('success', `已将《${currentPlayingSong.title}》加入唱片箱`, 1600);
        }
        syncPlayerCrateButton();
        updateActionDock();
        updateToolbarButtons();
        if (isSongListView()) displaySongs(lastSongList);
    });

    // 音量垂直浮层（悬停展开，点击静音切换）
    let volCloseTimer = null;
    const openVolPop = () => {
        if (!volPop || !volBtn) return;
        if (volCloseTimer) { clearTimeout(volCloseTimer); volCloseTimer = null; }
        closeAllPlayerPopovers('bp-volume-popover');
        volPop.classList.remove('popover-closed');
        positionDropupPopover(volPop, volBtn, 'center');
        volBtn.setAttribute('aria-expanded', 'true');
    };
    const scheduleCloseVolPop = () => {
        if (volCloseTimer) clearTimeout(volCloseTimer);
        volCloseTimer = setTimeout(() => closePlayerVolumePopover(), 240);
    };
    volBtn?.addEventListener('mouseenter', openVolPop);
    volBtn?.addEventListener('mouseleave', scheduleCloseVolPop);
    volPop?.addEventListener('mouseenter', () => {
        if (volCloseTimer) { clearTimeout(volCloseTimer); volCloseTimer = null; }
    });
    volPop?.addEventListener('mouseleave', scheduleCloseVolPop);
    volBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        closeQualityDropdown();
        closeOmniboxPopover();
        const curPct = Math.round((audio.volume || 0) * 100);
        if (curPct > 0) {
            lastNonZeroVolume = curPct;
            audio.volume = 0;
            updateVolumeUI(0);
        } else {
            const restore = lastNonZeroVolume > 0 ? lastNonZeroVolume : 85;
            audio.volume = restore / 100;
            updateVolumeUI(restore);
        }
        openVolPop();
    });
    volSlider?.addEventListener('input', () => {
        const val = Number(volSlider.value) || 0;
        audio.volume = val / 100;
        if (val > 0) lastNonZeroVolume = val;
        updateVolumeUI(val);
    });

    // 更多操作上拉菜单 (...)
    moreBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        closeQualityDropdown();
        closeOmniboxPopover();
        togglePlayerMoreMenu();
    });
    moreMenu?.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-more-action]');
        if (!btn) return;
        const action = btn.dataset.moreAction;
        closePlayerMoreMenu();
        if (action === 'close') {
            closeBottomPlayer();
            return;
        }
        if (!currentPlayingSong) return;
        if (action === 'download') {
            const rowBtn = document.querySelector(`.download-btn[data-id="${currentPlayingSong.id}"]`);
            singleDownloadWithMorph(
                currentPlayingSong.id,
                `${currentPlayingSong.title} - ${currentPlayingSong.artist}`,
                rowBtn,
                getPreviewQuality()
            );
        } else if (action === 'favorite') {
            toggleFavoriteSong(currentPlayingSong.id);
            if (isSongListView()) displaySongs(lastSongList);
        } else if (action === 'export-lrc') {
            const lrc = await fetchSongLyric(currentPlayingSong.id);
            if (!lrc) {
                notifyIsland('warn', '当前曲目暂无可导出的 LRC 歌词', 2000);
                return;
            }
            const blob = new Blob([lrc], { type: 'text/plain;charset=utf-8' });
            triggerBrowserDownload(blob, `${formatDownloadBaseName(currentPlayingSong)}.lrc`);
            notifyIsland('success', '已导出当前歌曲 .lrc 歌词文件', 2000);
        } else if (action === 'album' && currentPlayingSong.albumId) {
            toggleLyricsStage(false);
            pushCurrentViewToHistory();
            openAlbumById(currentPlayingSong.albumId);
        } else if (action === 'artist' && currentPlayingSong.artistId) {
            toggleLyricsStage(false);
            pushCurrentViewToHistory();
            openArtistById(currentPlayingSong.artistId);
        }
    });

    // 支持拖拽与悬停歌词时间轴预览的进度条
    let isScrubbing = false;
    const updateTooltipAndRatio = (clientX) => {
        if (!seekWrap || !Number.isFinite(audio.duration) || audio.duration <= 0) return 0;
        const rect = seekWrap.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        const hoverSec = ratio * audio.duration;
        if (seekTooltip) {
            const lIdx = findLyricIndexAtTime(hoverSec);
            const lText = (lIdx >= 0 && currentLyricLines[lIdx]?.orig) ? ` · ${currentLyricLines[lIdx].orig}` : '';
            seekTooltip.textContent = `${formatDuration(hoverSec)}${lText}`;
            const clampedX = Math.max(70, Math.min(window.innerWidth - 70, clientX));
            seekTooltip.style.left = `${clampedX}px`;
            seekTooltip.style.bottom = `${window.innerHeight - rect.top + 10}px`;
            seekTooltip.classList.remove('hidden');
        }
        return ratio;
    };

    seekWrap?.addEventListener('pointermove', (e) => {
        const ratio = updateTooltipAndRatio(e.clientX);
        if (isScrubbing && Number.isFinite(audio.duration)) {
            const barEl = document.getElementById('bp-progress');
            if (barEl) barEl.style.width = `${ratio * 100}%`;
        }
    });
    seekWrap?.addEventListener('pointerleave', () => {
        if (!isScrubbing) seekTooltip?.classList.add('hidden');
    });
    seekWrap?.addEventListener('pointerdown', (e) => {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        isScrubbing = true;
        seekWrap.classList.add('is-scrubbing');
        seekWrap.setPointerCapture?.(e.pointerId);
        const ratio = updateTooltipAndRatio(e.clientX);
        audio.currentTime = ratio * audio.duration;
        syncProgress();
    });
    seekWrap?.addEventListener('pointerup', (e) => {
        if (!isScrubbing) return;
        isScrubbing = false;
        seekWrap.classList.remove('is-scrubbing');
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
            const ratio = updateTooltipAndRatio(e.clientX);
            audio.currentTime = ratio * audio.duration;
            syncProgress();
        }
        seekTooltip?.classList.add('hidden');
    });

    // 歌词界面（图五样式）事件绑定
    coverBtn?.addEventListener('click', () => toggleLyricsStage());
    lyricsBtn?.addEventListener('click', () => toggleLyricsStage());
    document.getElementById('stage-close-btn')?.addEventListener('click', () => toggleLyricsStage(false));

    document.querySelectorAll('[data-stage-tab]').forEach(btn => {
        btn.addEventListener('click', () => setStageTab(btn.dataset.stageTab));
    });

    document.getElementById('stage-album-link')?.addEventListener('click', () => {
        if (!currentPlayingSong?.albumId) return;
        toggleLyricsStage(false);
        pushCurrentViewToHistory();
        openAlbumById(currentPlayingSong.albumId);
    });

    document.getElementById('stage-artist-link')?.addEventListener('click', () => {
        if (!currentPlayingSong?.artistId) return;
        toggleLyricsStage(false);
        pushCurrentViewToHistory();
        openArtistById(currentPlayingSong.artistId);
    });

    document.getElementById('stage-wiki-panel')?.addEventListener('click', (e) => {
        const dlCurrent = e.target.closest('[data-stage-download-current]');
        if (dlCurrent && currentPlayingSong) {
            singleDownloadWithMorph(
                currentPlayingSong.id,
                `${currentPlayingSong.title} - ${currentPlayingSong.artist}`,
                null,
                getPreviewQuality()
            );
            return;
        }
        const openPl = e.target.closest('[data-stage-open-playlist]');
        if (openPl) {
            toggleLyricsStage(false);
            pushCurrentViewToHistory();
            openPlaylistById(openPl.dataset.stageOpenPlaylist, 1);
        }
    });

    document.getElementById('stage-simi-panel')?.addEventListener('click', (e) => {
        const crateAct = e.target.closest('[data-simi-crate-id]');
        if (crateAct) {
            e.stopPropagation();
            const s = allSongsMap[String(crateAct.dataset.simiCrateId)];
            if (s) {
                addSongToCrate(s);
                updateActionDock();
                syncPlayerCrateButton();
                notifyIsland('success', `已将《${s.title}》加入唱片箱`, 1600);
            }
            return;
        }
        const dlAct = e.target.closest('[data-simi-dl-id]');
        if (dlAct) {
            e.stopPropagation();
            const s = allSongsMap[String(dlAct.dataset.simiDlId)];
            if (s) singleDownloadWithMorph(s.id, `${s.title} - ${s.artist}`, dlAct, null);
            return;
        }
        const playRow = e.target.closest('[data-simi-play-id]');
        if (playRow) {
            openSongPreview(playRow.dataset.simiPlayId);
        }
    });

    document.getElementById('stage-trans-toggle')?.addEventListener('click', (e) => {
        showLyricTranslation = !showLyricTranslation;
        e.currentTarget.classList.toggle('is-active', showLyricTranslation);
        renderLyricsStageLines();
        syncActiveLyricLine(audio.currentTime || 0, true);
    });

    document.getElementById('stage-export-lrc-btn')?.addEventListener('click', async () => {
        if (!currentPlayingSong) return;
        const lrc = await fetchSongLyric(currentPlayingSong.id);
        if (!lrc) {
            notifyIsland('warn', '当前曲目暂无可导出的 LRC 歌词', 2000);
            return;
        }
        const blob = new Blob([lrc], { type: 'text/plain;charset=utf-8' });
        triggerBrowserDownload(blob, `${formatDownloadBaseName(currentPlayingSong)}.lrc`);
        notifyIsland('success', '已导出当前歌曲 .lrc 歌词文件', 2000);
    });

    const lyricsViewport = document.getElementById('lyrics-scroll-viewport');
    lyricsViewport?.addEventListener('wheel', () => { userLyricScrollLockUntil = Date.now() + 3800; }, { passive: true });
    lyricsViewport?.addEventListener('touchmove', () => { userLyricScrollLockUntil = Date.now() + 3800; }, { passive: true });
    lyricsViewport?.addEventListener('click', (e) => {
        const lineEl = e.target.closest('.lyric-line[data-seek-time]');
        if (!lineEl) return;
        const targetSec = Number(lineEl.dataset.seekTime);
        if (Number.isFinite(targetSec) && audio.src) {
            userLyricScrollLockUntil = 0;
            audio.currentTime = targetSec;
            if (audio.paused) audio.play().catch(() => {});
            syncActiveLyricLine(targetSec, true);
        }
    });

    // 底部试听栏独立音质上拉菜单
    const bpQualityBtn = document.getElementById('bp-quality-btn');
    const bpQualityMenu = document.getElementById('bp-quality-menu');
    if (bpQualityBtn && bpQualityMenu) {
        bpQualityBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeQualityDropdown();
            closeOmniboxPopover();
            closeAllPlayerPopovers('bp-quality-menu');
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
            const stageBadge = document.getElementById('stage-quality-badge');
            if (stageBadge) stageBadge.textContent = getQualityShortLabelById(nextBr);
            if (currentPlayingSong) {
                if (nextBr !== prevBr) {
                    await switchPreviewQuality(nextBr);
                } else {
                    notifyIsland('info', `当前试听音质已是 ${getQualityLabelById(nextBr)}`, 1500);
                }
            } else {
                notifyIsland('info', `试听音质已设为 ${getQualityLabelById(nextBr)}`, 1600);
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
    if (labelEl) labelEl.textContent = getQualityCompactNameById(activeBr);

    const options = Array.from(select.options);
    const headerHtml = `<div style="padding: 4px 10px 6px; font-size: 11px; color: var(--text-secondary); border-bottom: 1px solid rgba(255,255,255,0.14); margin-bottom: 4px; white-space: nowrap;">试听 / 当前下载音质</div>`;
    const itemsHtml = options.map(opt => {
        const active = String(opt.value) === activeBr;
        return `
            <button type="button" role="option" aria-selected="${active}" data-quality="${opt.value}"
                    class="bp-quality-option suggest-item" style="${active ? 'background: rgba(255,255,255,0.20); font-weight: 700; color: #fff;' : ''}">
                <span>${escapeHtml(opt.textContent)}</span>
                ${active ? '<span style="color: var(--cyan-bright); font-weight: 700;">✓</span>' : ''}
            </button>
        `;
    }).join('');
    menu.innerHTML = headerHtml + itemsHtml;
}

function positionPlayerQualityMenu() {
    positionDropupPopover(document.getElementById('bp-quality-menu'), document.getElementById('bp-quality-btn'), 'center');
}

function closePlayerQualityMenu() {
    const menu = document.getElementById('bp-quality-menu');
    const btn = document.getElementById('bp-quality-btn');
    if (!menu) return;
    menu.classList.add('popover-closed');
    btn?.setAttribute('aria-expanded', 'false');
}

function togglePlayerQualityMenu() {
    const menu = document.getElementById('bp-quality-menu');
    const btn = document.getElementById('bp-quality-btn');
    if (!menu) return;
    const willOpen = menu.classList.contains('popover-closed');
    if (willOpen) {
        renderPlayerQualityMenu();
        menu.classList.remove('popover-closed');
        positionPlayerQualityMenu();
        btn?.setAttribute('aria-expanded', 'true');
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
        audio.addEventListener('loadedmetadata', () => {
            if (resumeTime > 0 && Number.isFinite(audio.duration) && resumeTime < audio.duration - 1) {
                try { audio.currentTime = resumeTime; } catch (_) {}
            }
        }, { once: true });
        if (wasPlaying) await audio.play();
        notifyIsland('success', `试听音质已切换为 ${getQualityLabelById(br)}`, 2000);
    } catch (error) {
        notifyIsland('error', `切换音质失败：${error.message || '当前音质不可用'}`, 3200);
    }
}

function deriveCurrentSongSourceLabel() {
    if (detailContext?.name) return detailContext.name;
    if (currentMode === 'search') return searchKeywords ? `搜索：${searchKeywords}` : '在线检索';
    if (currentMode === 'favorites') return '本地收藏夹';
    return '发现推荐';
}

async function openSongPreview(songId) {
    if (!ensureApiConfigured('download')) return;
    const idStr = String(songId);
    const audio = document.getElementById('preview-audio');

    if (currentPlayingSong && currentPlayingSong.id === idStr && audio.src) {
        if (audio.paused) audio.play().catch(() => {});
        else audio.pause();
        return;
    }

    let song = allSongsMap[idStr] || favoritesMap.get(idStr) || crateSongsMap.get(idStr);
    if (!song && cloudApi) {
        try {
            const detail = await fetchWithRetry(`${cloudApi}/song/detail?ids=${encodeURIComponent(idStr)}`);
            song = normalizeSongRecord(detail?.songs?.[0]);
        } catch (_) {}
    }

    if (isSongListView() && lastSongList.length) {
        playbackQueue = getFilteredSongsForDisplay();
    } else if (song && !playbackQueue.some(x => x.id === idStr)) {
        playbackQueue = [song, ...playbackQueue].slice(0, 200);
    }

    const br = getPreviewQuality();
    notifyIsland('info', `正在解析音频：${song?.title || idStr}...`, 0);
    try {
        const audioUrl = applyProxy(await resolveAudioUrl(idStr, br));
        currentPlayingSong = song || {
            _normalized: true,
            id: idStr,
            name: `曲目 ${idStr}`,
            title: '未知歌曲',
            artist: '未知歌手',
            album: '',
            cover: DEFAULT_COVER,
            isVip: false
        };
        currentSongSource = deriveCurrentSongSourceLabel();

        const hiCover = normalizeCover(currentPlayingSong.cover, 800);
        const bpCover = document.getElementById('bp-cover');
        if (bpCover) bpCover.src = currentPlayingSong.cover;
        const bpTitle = document.getElementById('bp-title');
        if (bpTitle) bpTitle.textContent = currentPlayingSong.title;
        const bpArtist = document.getElementById('bp-artist');
        if (bpArtist) bpArtist.textContent = currentPlayingSong.artist || '未知歌手';
        const bpTime = document.getElementById('bp-time');
        if (bpTime) bpTime.textContent = '00:00 / --:--';
        const bpProg = document.getElementById('bp-progress');
        if (bpProg) bpProg.style.width = '0%';

        const stageCover = document.getElementById('stage-cover');
        if (stageCover) stageCover.src = hiCover;
        const stageTitle = document.getElementById('stage-song-title');
        if (stageTitle) stageTitle.textContent = currentPlayingSong.title;
        const stageBadge = document.getElementById('stage-quality-badge');
        if (stageBadge) stageBadge.textContent = getQualityShortLabelById(br);
        const albumLink = document.getElementById('stage-album-link');
        if (albumLink) {
            albumLink.textContent = currentPlayingSong.album || '未知专辑';
            albumLink.disabled = !currentPlayingSong.albumId;
        }
        const artistLink = document.getElementById('stage-artist-link');
        if (artistLink) {
            artistLink.textContent = currentPlayingSong.artist || '未知歌手';
            artistLink.disabled = !currentPlayingSong.artistId;
        }
        const sourceEl = document.getElementById('stage-source-text');
        if (sourceEl) sourceEl.textContent = currentSongSource;

        renderPlayerQualityMenu();
        syncPlayerCrateButton();
        extractCoverAmbientColor(currentPlayingSong.cover);
        updateMediaSessionMetadata(currentPlayingSong);
        loadLyricsForCurrentTrack(idStr);
        if (currentStageTab === 'wiki') loadSongWikiPanel(idStr);
        if (currentStageTab === 'simi') loadSongSimiPanel(idStr);

        const bpEl = document.getElementById('bottom-player');
        bpEl.classList.add('open');
        const measuredH = Math.max(76, (bpEl.offsetHeight || 76) + 4);
        document.documentElement.style.setProperty('--player-h', `${measuredH}px`);

        audio.src = audioUrl;
        await audio.play();
        notifyIsland('success', `正在播放：${currentPlayingSong.title}`, 2000);
    } catch (error) {
        notifyIsland('error', `试听失败：${error.message || '无法解析音频流'}`, 3400);
    }
}

function playAdjacentSong(delta) {
    const queue = playbackQueue.length ? playbackQueue : lastSongList;
    if (!queue.length || !currentPlayingSong) return;

    if (playMode === 'shuffle' && queue.length > 1) {
        const candidates = queue.filter(s => s.id !== currentPlayingSong.id);
        const pick = candidates[Math.floor(Math.random() * candidates.length)];
        if (pick) openSongPreview(pick.id);
        return;
    }

    const idx = queue.findIndex(s => String(s.id) === currentPlayingSong.id);
    const nextIdx = idx === -1 ? 0 : (idx + delta + queue.length) % queue.length;
    openSongPreview(String(queue[nextIdx].id));
}

function closeBottomPlayer() {
    closeAllPlayerPopovers();
    toggleLyricsStage(false);
    const audio = document.getElementById('preview-audio');
    if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
    }
    currentPlayingSong = null;
    syncPlayerCrateButton();
    document.getElementById('island-playing-eq')?.classList.add('hidden');
    const bp = document.getElementById('bottom-player');
    bp?.classList.remove('open', 'is-playing');
    document.documentElement.style.setProperty('--player-h', '0px');
    document.documentElement.style.setProperty('--aura-opacity', '0');
    if (isSongListView()) displaySongs(lastSongList);
}

// =======================
// 13. 全能搜索联想浮层 (#omnibox-popover) 与全局音质下拉
// =======================
let suggestTimer = null;
let suggestHighlightIdx = -1;

function positionOmniboxPopover() {
    const wrap = document.getElementById('omnibox-wrap');
    const pop = document.getElementById('omnibox-popover');
    if (!wrap || !pop) return;
    const rect = wrap.getBoundingClientRect();
    const width = Math.max(260, Math.min(rect.width, window.innerWidth - 20));
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - width - 10));
    pop.style.width = `${width}px`;
    pop.style.left = `${left}px`;
    pop.style.top = `${rect.bottom + 8}px`;
}

function closeOmniboxPopover() {
    const pop = document.getElementById('omnibox-popover');
    pop?.classList.add('popover-closed');
    suggestHighlightIdx = -1;
}

function renderOmniboxIdleSuggestions() {
    const pop = document.getElementById('omnibox-popover');
    if (!pop) return;

    let html = '';
    if (searchHistory.length) {
        html += `
            <div class="popover-section-label">
                <span>最近搜索</span>
                <button type="button" id="clear-history-all-btn" class="tactile btn-t4" style="font-size: 11px; padding: 1px 6px; border-radius: 6px;">清空</button>
            </div>
            <div class="history-chips-row">
                ${searchHistory.map(w => `
                    <button type="button" class="history-chip" data-pick-keyword="${escapeHtml(w)}">
                        <span>${escapeHtml(w)}</span>
                    </button>
                `).join('')}
            </div>
        `;
    }
    if (cachedHotWords.length) {
        html += `
            <div class="popover-section-label"><span>热搜快选</span></div>
            <div>
                ${cachedHotWords.slice(0, 6).map((w, i) => `
                    <button type="button" class="suggest-item" data-pick-keyword="${escapeHtml(w)}">
                        <span><strong class="tabular" style="color: ${i < 3 ? 'var(--cyan-bright)' : 'var(--text-muted)'}; margin-right: 8px;">${i + 1}</strong>${escapeHtml(w)}</span>
                        <span style="font-size: 11px; color: var(--text-muted);">热搜</span>
                    </button>
                `).join('')}
            </div>
        `;
    }

    if (!html) {
        closeOmniboxPopover();
        return;
    }
    pop.innerHTML = html;
    positionOmniboxPopover();
    pop.classList.remove('popover-closed');
}

async function requestOmniboxLiveSuggest(keyword) {
    const pop = document.getElementById('omnibox-popover');
    if (!pop || !cloudApi) return;

    const smart = parseSmartNeteaseInput(keyword);
    if (smart) {
        pop.innerHTML = `
            <button type="button" class="suggest-item is-highlighted" data-trigger-smart="1">
                <span style="font-weight: 600; color: var(--cyan-bright);">⚡ ${escapeHtml(smart.chipText)}</span>
                <span style="font-size: 11px; color: var(--text-secondary);">智能识别直达</span>
            </button>`;
        positionOmniboxPopover();
        pop.classList.remove('popover-closed');
        return;
    }

    try {
        const data = await fetchWithRetry(`${cloudApi}/search/suggest?keywords=${encodeURIComponent(keyword)}&type=mobile`);
        const matches = data?.result?.allMatch || [];
        if (!matches.length || document.activeElement !== document.getElementById('search-input')) {
            closeOmniboxPopover();
            return;
        }
        suggestHighlightIdx = -1;
        pop.innerHTML = `
            <div class="popover-section-label"><span>搜索联想</span></div>
            ${matches.slice(0, 8).map(m => `
                <button type="button" class="suggest-item" data-pick-keyword="${escapeHtml(m.keyword)}">
                    <span>${escapeHtml(m.keyword)}</span>
                    <span style="font-size: 11px; color: var(--text-muted);">↵</span>
                </button>
            `).join('')}
        `;
        positionOmniboxPopover();
        pop.classList.remove('popover-closed');
    } catch (_) {
        closeOmniboxPopover();
    }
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
                    class="quality-option suggest-item" style="${active ? 'background: rgba(255,255,255,0.20); font-weight: 700; color: #fff;' : ''}">
                <span>${escapeHtml(opt.textContent)}</span>
                ${active ? '<span style="color: var(--cyan-bright); font-weight: 700;">✓</span>' : ''}
            </button>
        `;
    }).join('');
}

function positionQualityDropdown() {
    const btn = document.getElementById('quality-dropdown-btn');
    const menu = document.getElementById('quality-dropdown-menu');
    if (!btn || !menu) return;
    const rect = btn.getBoundingClientRect();
    const w = menu.offsetWidth || 164;
    const left = Math.max(10, Math.min(rect.right - w, window.innerWidth - w - 10));
    menu.style.left = `${left}px`;
    menu.style.top = `${rect.bottom + 8}px`;
}

function closeQualityDropdown() {
    const menu = document.getElementById('quality-dropdown-menu');
    const btn = document.getElementById('quality-dropdown-btn');
    const arrow = document.getElementById('quality-dropdown-arrow');
    if (!menu) return;
    menu.classList.add('popover-closed');
    btn?.setAttribute('aria-expanded', 'false');
    if (arrow) arrow.style.transform = 'rotate(0deg)';
}

function toggleQualityDropdown() {
    const menu = document.getElementById('quality-dropdown-menu');
    const btn = document.getElementById('quality-dropdown-btn');
    const arrow = document.getElementById('quality-dropdown-arrow');
    if (!menu) return;
    const willOpen = menu.classList.contains('popover-closed');
    if (willOpen) {
        renderQualityDropdownMenu();
        positionQualityDropdown();
        menu.classList.remove('popover-closed');
        btn?.setAttribute('aria-expanded', 'true');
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
// 14. API 设置弹窗、偏好设置弹窗与双缓冲丝滑换背景
// =======================
function renderApiTestStatus(message, type = 'info') {
    const statusEl = document.getElementById('api-test-status');
    if (!statusEl) return;
    if (!message) {
        statusEl.classList.add('hidden');
        statusEl.textContent = '';
        return;
    }
    statusEl.classList.remove('hidden');
    const palette = {
        success: { bg: 'rgba(16, 185, 129, 0.16)', border: 'rgba(110, 231, 183, 0.40)', color: '#d1fae5' },
        warn:    { bg: 'rgba(245, 158, 11, 0.16)', border: 'rgba(252, 211, 77, 0.40)',  color: '#fef3c7' },
        error:   { bg: 'rgba(244, 63, 94, 0.18)',  border: 'rgba(253, 164, 175, 0.42)', color: '#ffe4e6' },
        info:    { bg: 'rgba(6, 182, 212, 0.16)',  border: 'rgba(103, 232, 249, 0.38)', color: '#cffafe' }
    };
    const p = palette[type] || palette.info;
    statusEl.style.background = p.bg;
    statusEl.style.borderColor = p.border;
    statusEl.style.color = p.color;
    statusEl.innerHTML = message;
}

function updateApiSourceHint() {
    const sourceEl = document.getElementById('api-config-source');
    if (!sourceEl) return;
    const defaults = getDefaultApiConfig();
    const stored = getStoredApiConfig();
    const parts = [];
    if (stored && (stored.cloudApi || stored.apiBase)) {
        parts.push('当前生效：浏览器本地自定义配置');
    } else if (defaults.cloudApi || defaults.apiBase) {
        parts.push('当前生效：config.js 默认双后端配置');
    } else {
        parts.push('当前状态：尚未配置 API 地址');
    }
    if (defaults.cloudApi || defaults.apiBase) {
        parts.push(`（默认 netease: ${defaults.cloudApi ? '已就绪' : '未配置'} · meting: ${defaults.apiBase ? '已就绪' : '未配置'}）`);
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
    modal.classList.remove('modal-hidden');
}

function closeApiSettingsModal() {
    document.getElementById('api-settings-modal')?.classList.add('modal-hidden');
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

    renderApiTestStatus('正在检测双后端连通性与响应延迟...', 'info');
    const lines = [];
    let hasError = false;

    if (testNetease) {
        const t0 = performance.now();
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(appendOriginCacheKey(`${testNetease}/cloudsearch?keywords=test&type=1&limit=1`), { signal: controller.signal });
            clearTimeout(timer);
            const ms = Math.round(performance.now() - t0);
            if (!resp.ok) {
                hasError = true;
                lines.push(`netease：HTTP ${resp.status}（响应异常）`);
            } else {
                const data = await resp.json();
                if (data && data.code === 200) {
                    lines.push(`✓ netease 元数据接口正常（${ms} ms · code 200）`);
                } else {
                    hasError = true;
                    lines.push(`netease：code=${data?.code ?? '未知'}`);
                }
            }
        } catch (err) {
            hasError = true;
            lines.push(`netease：连接失败（${err.name === 'AbortError' ? '超时' : '网络或 CORS 限制'}）`);
        }
    }

    if (testMeting) {
        const t0 = performance.now();
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 8000);
            const resp = await fetch(`${testMeting}/?server=netease&type=song&id=1357374736`, { signal: controller.signal });
            clearTimeout(timer);
            const ms = Math.round(performance.now() - t0);
            if (!resp.ok) {
                hasError = true;
                lines.push(`meting：HTTP ${resp.status}（响应异常）`);
            } else {
                lines.push(`✓ meting 音频解析接口正常（${ms} ms · HTTP 200）`);
            }
        } catch (err) {
            hasError = true;
            lines.push(`meting：连接失败（${err.name === 'AbortError' ? '超时' : '网络或 CORS 限制'}）`);
        }
    }

    renderApiTestStatus(lines.join('<br>'), hasError ? 'warn' : 'success');
}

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
        notifyIsland('success', `界面透明度 ${uiPrefs.glassAlpha.toFixed(2)} 与下载偏好已保存`, 1800);
    }
}

function initPrefsModal() {
    const modal = document.getElementById('prefs-modal');
    const alphaSlider = document.getElementById('prefs-alpha-slider');
    const blurSlider = document.getElementById('prefs-blur-slider');

    const handleSliderUpdate = () => {
        syncPrefsFromSliders();
        applyUiPrefs();
        saveUiPrefs();
    };
    alphaSlider?.addEventListener('input', handleSliderUpdate);
    alphaSlider?.addEventListener('change', handleSliderUpdate);
    blurSlider?.addEventListener('input', handleSliderUpdate);
    blurSlider?.addEventListener('change', handleSliderUpdate);

    document.getElementById('tint-swatch-group')?.addEventListener('click', (e) => {
        const btn = e.target.closest('.tint-swatch-btn[data-tint]');
        if (!btn) return;
        const nextTint = btn.dataset.tint;
        if (GLASS_TINTS[nextTint]) {
            uiPrefs.glassTint = nextTint;
            applyUiPrefs();
            saveUiPrefs();
        }
    });

    const bindSwitch = (id, key, onMsg, offMsg) => {
        document.getElementById(id)?.addEventListener('click', () => {
            uiPrefs[key] = !uiPrefs[key];
            applyUiPrefs();
            saveUiPrefs();
            notifyIsland('info', uiPrefs[key] ? onMsg : offMsg, 1700);
        });
    };

    bindSwitch('toggle-embed-cover', 'embedCover', '已开启 MP3/FLAC 高清封面内嵌', '已关闭专辑封面内嵌');
    bindSwitch('toggle-flac-lyrics', 'embedFlacLyrics', '已开启 FLAC & MP3 音频内置歌词', '已关闭音频内置歌词');
    bindSwitch('toggle-bilingual-lyrics', 'bilingualLyrics', '已开启双语翻译合并歌词', '已切换为仅原文歌词');
    bindSwitch('toggle-skip-vip', 'skipVipInBatch', '批量打包将自动跳过 VIP 试听曲目', '已关闭批量跳过 VIP 曲目');
    bindSwitch('toggle-download-lrc', 'downloadLrcFile', '已开启同时导出 .lrc 歌词文件', '已关闭独立 .lrc 导出');

    document.getElementById('prefs-filename-tpl')?.addEventListener('change', (e) => {
        uiPrefs.filenameTemplate = e.target.value;
        saveUiPrefs();
    });
    document.getElementById('prefs-concurrency')?.addEventListener('change', (e) => {
        uiPrefs.concurrency = Math.max(1, Math.min(4, Number(e.target.value) || 3));
        saveUiPrefs();
    });

    document.getElementById('close-prefs-modal-btn')?.addEventListener('click', () => closePrefsModal(false));
    document.getElementById('done-prefs-btn')?.addEventListener('click', () => closePrefsModal(true));
    document.getElementById('reset-prefs-btn')?.addEventListener('click', () => {
        uiPrefs = { ...DEFAULT_UI_PREFS };
        applyUiPrefs();
        saveUiPrefs();
        notifyIsland('info', '已恢复默认深青琉璃质感与下载偏好', 2000);
    });
    modal?.addEventListener('click', (e) => {
        if (e.target === modal) closePrefsModal(false);
    });
}

function initBackgroundViewportLock() {
    const bgStage = document.getElementById('bg-stage');
    const bgAura = document.getElementById('bg-ambient-aura');
    const bgScrim = document.getElementById('bg-scrim');
    if (!bgStage) return;

    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('height', '100lvh')) {
        return;
    }

    let lastWidth = window.innerWidth;
    const lockHeight = () => {
        const lockedH = `${window.innerHeight}px`;
        bgStage.style.height = lockedH;
        if (bgAura) bgAura.style.height = lockedH;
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
let activeBgBuffer = 'a';

function rotateAnimeBackground() {
    if (bgRotateLocked) return;
    bgRotateLocked = true;

    const layerA = document.getElementById('bg-layer-a');
    const layerB = document.getElementById('bg-layer-b');
    const icon = document.getElementById('rotate-bg-icon');
    if (!layerA || !layerB) {
        bgRotateLocked = false;
        return;
    }

    if (icon) icon.style.animation = 'vinylSpin 0.8s linear infinite';
    const nextUrl = `https://t.alcy.cc/ycy/?t=${Date.now()}`;
    const targetLayer = activeBgBuffer === 'a' ? layerB : layerA;
    const currentLayer = activeBgBuffer === 'a' ? layerA : layerB;

    const preloader = new Image();
    const finalizeSwap = () => {
        targetLayer.style.backgroundImage = `url('${nextUrl}')`;
        targetLayer.classList.add('active');
        currentLayer.classList.remove('active');
        activeBgBuffer = activeBgBuffer === 'a' ? 'b' : 'a';
        if (icon) icon.style.animation = '';
        notifyIsland('success', '已丝滑切换二次元背景', 1500);
        setTimeout(() => { bgRotateLocked = false; }, 450);
    };

    preloader.onload = finalizeSwap;
    preloader.onerror = () => {
        if (icon) icon.style.animation = '';
        bgRotateLocked = false;
        notifyIsland('warn', '背景图加载较慢，请稍后再试', 1800);
    };
    preloader.src = nextUrl;
}

// =======================
// 15. 全局事件绑定与快捷键体系
// =======================
function bindEvents() {
    // 顶部主导航（探索 / 收藏 / 唱片箱 / 换背景 / API 设置）
    document.getElementById('nav-discover-btn')?.addEventListener('click', () => switchMainSurface('discover'));
    document.getElementById('nav-favorites-btn')?.addEventListener('click', () => openFavoritesView(true));
    document.getElementById('nav-crate-btn')?.addEventListener('click', openCrateModal);
    document.getElementById('rotate-bg-btn')?.addEventListener('click', rotateAnimeBackground);
    document.getElementById('api-settings-btn')?.addEventListener('click', () => openApiSettingsModal());
    document.getElementById('refresh-discovery-btn')?.addEventListener('click', () => {
        notifyIsland('info', '正在刷新探索榜单与推荐...', 1200);
        loadDiscoveryHub(true);
    });

    // 4 维搜索分段滑块
    document.querySelectorAll('.scope-tab[data-type]').forEach(tab => {
        tab.addEventListener('click', () => setSearchTypeUI(tab.dataset.type));
    });

    // 全能搜索框、智能识别标签与实时联想浮层
    const searchInput = document.getElementById('search-input');
    const clearInputBtn = document.getElementById('clear-input-btn');

    searchInput?.addEventListener('focus', () => {
        const val = searchInput.value.trim();
        if (!val) renderOmniboxIdleSuggestions();
        else requestOmniboxLiveSuggest(val);
    });

    searchInput?.addEventListener('input', () => {
        updateSmartDetectChip();
        clearTimeout(suggestTimer);
        const val = searchInput.value.trim();
        if (!val) {
            renderOmniboxIdleSuggestions();
            return;
        }
        suggestTimer = setTimeout(() => requestOmniboxLiveSuggest(val), 210);
    });

    searchInput?.addEventListener('keydown', (e) => {
        const pop = document.getElementById('omnibox-popover');
        const isOpen = pop && !pop.classList.contains('popover-closed');
        const items = isOpen ? Array.from(pop.querySelectorAll('.suggest-item')) : [];

        if (e.key === 'ArrowDown' && items.length) {
            e.preventDefault();
            suggestHighlightIdx = (suggestHighlightIdx + 1) % items.length;
            items.forEach((el, idx) => el.classList.toggle('is-highlighted', idx === suggestHighlightIdx));
            return;
        }
        if (e.key === 'ArrowUp' && items.length) {
            e.preventDefault();
            suggestHighlightIdx = (suggestHighlightIdx - 1 + items.length) % items.length;
            items.forEach((el, idx) => el.classList.toggle('is-highlighted', idx === suggestHighlightIdx));
            return;
        }
        if (e.key === 'Enter') {
            e.preventDefault();
            if (isOpen && suggestHighlightIdx >= 0 && items[suggestHighlightIdx]) {
                items[suggestHighlightIdx].click();
                return;
            }
            triggerSearch();
        }
    });

    clearInputBtn?.addEventListener('click', () => {
        searchInput.value = '';
        updateSmartDetectChip();
        renderOmniboxIdleSuggestions();
        searchInput.focus();
    });

    document.getElementById('smart-detect-btn')?.addEventListener('click', triggerSearch);
    document.getElementById('search-btn')?.addEventListener('click', triggerSearch);

    document.getElementById('omnibox-popover')?.addEventListener('click', (e) => {
        if (e.target.closest('#clear-history-all-btn')) {
            searchHistory = [];
            try { localStorage.removeItem(SEARCH_HISTORY_KEY); } catch (_) {}
            renderOmniboxIdleSuggestions();
            return;
        }
        if (e.target.closest('[data-trigger-smart]')) {
            triggerSearch();
            return;
        }
        const pickBtn = e.target.closest('[data-pick-keyword]');
        if (pickBtn && searchInput) {
            searchInput.value = pickBtn.dataset.pickKeyword;
            updateSmartDetectChip();
            triggerSearch();
        }
    });

    // 探索画布事件委托（热搜点击 / 榜单打开 / 快速试听）
    document.getElementById('discovery-view')?.addEventListener('click', (e) => {
        const hotBtn = e.target.closest('[data-hot-word]');
        if (hotBtn && searchInput) {
            setSearchTypeUI('1');
            searchInput.value = hotBtn.dataset.hotWord;
            updateSmartDetectChip();
            triggerSearch();
            return;
        }
        const quickPlayBtn = e.target.closest('[data-quick-play-playlist]');
        if (quickPlayBtn) {
            e.stopPropagation();
            quickPlayPlaylistFirstFree(quickPlayBtn.dataset.quickPlayPlaylist);
            return;
        }
        const plCard = e.target.closest('[data-open-playlist]');
        if (plCard) {
            pushCurrentViewToHistory();
            const cardImgSrc = plCard.querySelector('img')?.getAttribute('src') || '';
            openPlaylistById(plCard.dataset.openPlaylist, 1, cardImgSrc);
        }
    });

    // 详情页横幅动作（播放全部 / 全选全部）
    document.getElementById('hero-play-free-btn')?.addEventListener('click', () => {
        const list = getFilteredSongsForDisplay();
        const first = list[0] || lastSongList[0];
        if (!first) {
            notifyIsland('warn', '当前列表暂无可试听曲目', 1800);
            return;
        }
        playbackQueue = list.length ? [...list] : [...lastSongList];
        openSongPreview(first.id);
    });
    document.getElementById('hero-select-free-btn')?.addEventListener('click', () => selectAllEntitySongs(false));

    // 列表内实时筛选
    const inlineFilterInput = document.getElementById('inline-filter-input');
    const inlineFilterClear = document.getElementById('inline-filter-clear');
    inlineFilterInput?.addEventListener('input', () => {
        inlineFilterKeyword = inlineFilterInput.value;
        inlineFilterClear?.classList.toggle('hidden', !inlineFilterKeyword);
        if (isSongListView()) displaySongs(lastSongList);
    });
    inlineFilterClear?.addEventListener('click', () => {
        inlineFilterInput.value = '';
        inlineFilterKeyword = '';
        inlineFilterClear.classList.add('hidden');
        if (isSongListView()) displaySongs(lastSongList);
    });

    // 全局音质下拉菜单
    document.getElementById('quality-dropdown-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllPlayerPopovers();
        closeOmniboxPopover();
        toggleQualityDropdown();
    });
    document.getElementById('quality-dropdown-menu')?.addEventListener('click', (e) => {
        const optBtn = e.target.closest('.quality-option');
        if (!optBtn) return;
        const val = optBtn.dataset.quality;
        const select = document.getElementById('quality-select');
        if (select && select.value !== val) {
            select.value = val;
            renderQualityDropdownMenu();
            if (previewQuality === null) renderPlayerQualityMenu();
            updateActionDock();
            notifyIsland('info', `全局批量音质已切换为 ${getQualityLabel()}`, 1700);
        }
        closeQualityDropdown();
    });

    // 工具栏勾选按钮
    document.getElementById('back-btn')?.addEventListener('click', backHandler);
    document.getElementById('select-page-btn')?.addEventListener('click', () => selectPageHandler(false));
    document.getElementById('select-all-btn')?.addEventListener('click', () => selectAllEntitySongs(false));

    // 底部操作坞与跨页唱片箱事件
    document.getElementById('dock-inspect-btn')?.addEventListener('click', openCrateModal);
    document.getElementById('dock-clear-btn')?.addEventListener('click', () => {
        crateSongsMap.clear();
        cratePlaylistsMap.clear();
        crateTaskStatus.clear();
        saveSessionCrate();
        document.querySelectorAll('.song-checkbox, .playlist-checkbox').forEach(cb => { cb.checked = false; });
        updateActionDock();
        updateToolbarButtons();
        notifyIsland('info', '已清空待下载唱片箱', 1500);
    });

    const crateModal = document.getElementById('crate-modal');
    document.getElementById('close-crate-modal-btn')?.addEventListener('click', closeCrateModal);
    crateModal?.addEventListener('click', (e) => { if (e.target === crateModal) closeCrateModal(); });

    document.getElementById('crate-remove-vip-btn')?.addEventListener('click', () => {
        let removed = 0;
        Array.from(crateSongsMap.values()).forEach(s => {
            if (s.isVip) {
                removeSongFromCrate(s.id);
                removed++;
            }
        });
        if (isSongListView()) displaySongs(lastSongList);
        updateActionDock();
        renderCrateModalList();
        notifyIsland('info', removed ? `已移除 ${removed} 首 VIP 曲目` : '唱片箱中没有 VIP 曲目', 1800);
    });

    document.getElementById('crate-clear-all-btn')?.addEventListener('click', () => {
        crateSongsMap.clear();
        cratePlaylistsMap.clear();
        crateTaskStatus.clear();
        saveSessionCrate();
        if (isSongListView()) displaySongs(lastSongList);
        updateActionDock();
        renderCrateModalList();
    });

    document.getElementById('crate-export-list-btn')?.addEventListener('click', exportCrateM3u8);
    document.getElementById('crate-retry-failed-btn')?.addEventListener('click', () => runCrateBatchDownload('zip', true));
    document.getElementById('crate-zip-dl-btn')?.addEventListener('click', () => {
        closeCrateModal();
        runCrateBatchDownload('zip', false);
    });
    document.getElementById('crate-direct-dl-btn')?.addEventListener('click', () => {
        closeCrateModal();
        runCrateBatchDownload('direct', false);
    });

    document.getElementById('crate-items-list')?.addEventListener('click', (e) => {
        const rmSong = e.target.closest('[data-remove-crate-song]');
        if (rmSong) {
            removeSongFromCrate(rmSong.dataset.removeCrateSong);
            if (isSongListView()) displaySongs(lastSongList);
            updateActionDock();
            renderCrateModalList();
            return;
        }
        const rmPl = e.target.closest('[data-remove-crate-pl]');
        if (rmPl) {
            cratePlaylistsMap.delete(String(rmPl.dataset.removeCratePl));
            saveSessionCrate();
            if (currentMode === 'playlist') displayPlaylists(lastEntityList);
            updateActionDock();
            renderCrateModalList();
            return;
        }
        const retryOne = e.target.closest('[data-retry-song]');
        if (retryOne) {
            const s = crateSongsMap.get(String(retryOne.dataset.retrySong));
            if (s) singleDownloadWithMorph(s.id, s.name, null, null);
        }
    });

    // 顶部灵动岛事件
    document.getElementById('dynamic-island')?.addEventListener('click', (e) => {
        if (e.target.closest('#island-cancel-btn')) return;
        if (e.target.closest('#island-queue-btn')) {
            e.stopPropagation();
            openCrateModal();
            return;
        }
        if (isDownloading) {
            openCrateModal();
        } else {
            openPrefsModal();
        }
    });
    document.getElementById('island-cancel-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        cancelDownloadFlag = true;
    });

    // 搜索结果区事件委托（勾选 / 收藏 / 下载 / 试听 / 点击歌手或专辑跳转）
    const resultsDiv = document.getElementById('search-results');
    resultsDiv?.addEventListener('change', (e) => {
        if (e.target.classList.contains('song-checkbox')) {
            const id = String(e.target.dataset.id);
            if (e.target.checked) {
                const song = allSongsMap[id];
                if (song) addSongToCrate(song);
            } else {
                removeSongFromCrate(id);
            }
            updateActionDock();
            updateToolbarButtons();
        } else if (e.target.classList.contains('playlist-checkbox')) {
            const pid = String(e.target.dataset.id);
            const pl = (lastEntityList || []).find(p => String(p.id) === pid);
            if (e.target.checked && pl) cratePlaylistsMap.set(pid, pl);
            else cratePlaylistsMap.delete(pid);
            saveSessionCrate();
            updateActionDock();
        }
    });

    resultsDiv?.addEventListener('click', (e) => {
        const jumpArtist = e.target.closest('[data-jump-artist]');
        if (jumpArtist) {
            e.stopPropagation();
            pushCurrentViewToHistory();
            openArtistById(jumpArtist.dataset.jumpArtist);
            return;
        }
        const jumpAlbum = e.target.closest('[data-jump-album]');
        if (jumpAlbum) {
            e.stopPropagation();
            pushCurrentViewToHistory();
            openAlbumById(jumpAlbum.dataset.jumpAlbum);
            return;
        }
        const favBtn = e.target.closest('.fav-btn');
        if (favBtn) {
            e.stopPropagation();
            const nowFav = toggleFavoriteSong(favBtn.dataset.id);
            favBtn.classList.toggle('is-fav', nowFav);
            const svg = favBtn.querySelector('svg');
            if (svg) svg.setAttribute('fill', nowFav ? 'currentColor' : 'none');
            return;
        }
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
    document.getElementById('close-api-modal-btn')?.addEventListener('click', closeApiSettingsModal);
    apiModal?.addEventListener('click', (e) => { if (e.target === apiModal) closeApiSettingsModal(); });
    document.getElementById('test-api-btn')?.addEventListener('click', testApiConnection);
    document.getElementById('save-api-btn')?.addEventListener('click', () => {
        const newCloud = normalizeApiUrl(document.getElementById('input-cloud-api').value);
        const newBase = normalizeApiUrl(document.getElementById('input-api-base').value);
        if (!isValidHttpUrl(newCloud) || !isValidHttpUrl(newBase)) {
            renderApiTestStatus('API 地址格式无效，请以 http:// 或 https:// 开头。', 'error');
            return;
        }
        if (!newCloud && !newBase) {
            localStorage.removeItem(API_STORAGE_KEY);
        } else {
            localStorage.setItem(API_STORAGE_KEY, JSON.stringify({ cloudApi: newCloud, apiBase: newBase }));
        }
        refreshApiConfig();
        updateApiSourceHint();
        closeApiSettingsModal();
        discoveryLoadedOnce = false;
        if (currentMode === 'discover') loadDiscoveryHub(true);
        notifyIsland('success', 'API 设置已保存生效', 2200);
    });
    document.getElementById('reset-api-btn')?.addEventListener('click', () => {
        localStorage.removeItem(API_STORAGE_KEY);
        refreshApiConfig();
        const defaults = getDefaultApiConfig();
        document.getElementById('input-cloud-api').value = defaults.cloudApi || '';
        document.getElementById('input-api-base').value = defaults.apiBase || '';
        updateApiSourceHint();
        renderApiTestStatus('已清除本地覆盖配置，恢复为 config.js 默认地址。', 'info');
        notifyIsland('info', '已恢复默认 API 配置', 1800);
    });

    // 全局点击收起浮层与窗口尺寸重定位
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#quality-dropdown') && !e.target.closest('#quality-dropdown-menu')) {
            closeQualityDropdown();
        }
        if (!e.target.closest('#bp-quality-dropdown') && !e.target.closest('#bp-quality-menu')) {
            closePlayerQualityMenu();
        }
        if (!e.target.closest('#bp-queue-btn') && !e.target.closest('#bp-queue-popover')) {
            closePlayerQueuePopover();
        }
        if (!e.target.closest('#bp-volume-btn') && !e.target.closest('#bp-volume-popover')) {
            closePlayerVolumePopover();
        }
        if (!e.target.closest('#bp-more-btn') && !e.target.closest('#bp-more-menu')) {
            closePlayerMoreMenu();
        }
        if (!e.target.closest('#omnibox-wrap') && !e.target.closest('#omnibox-popover')) {
            closeOmniboxPopover();
        }
    });

    window.addEventListener('resize', () => {
        if (!document.getElementById('bp-quality-menu')?.classList.contains('popover-closed')) {
            positionPlayerQualityMenu();
        }
        if (!document.getElementById('bp-queue-popover')?.classList.contains('popover-closed')) {
            positionDropupPopover(document.getElementById('bp-queue-popover'), document.getElementById('bp-queue-btn'), 'center');
        }
        if (!document.getElementById('bp-volume-popover')?.classList.contains('popover-closed')) {
            positionDropupPopover(document.getElementById('bp-volume-popover'), document.getElementById('bp-volume-btn'), 'center');
        }
        if (!document.getElementById('bp-more-menu')?.classList.contains('popover-closed')) {
            positionDropupPopover(document.getElementById('bp-more-menu'), document.getElementById('bp-more-btn'), 'right');
        }
        if (!document.getElementById('quality-dropdown-menu')?.classList.contains('popover-closed')) {
            positionQualityDropdown();
        }
        if (!document.getElementById('omnibox-popover')?.classList.contains('popover-closed')) {
            positionOmniboxPopover();
        }
    });

    // 全局键盘快捷键
    document.addEventListener('keydown', (e) => {
        const tag = (e.target?.tagName || '').toUpperCase();
        const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;

        if (e.key === 'Escape') {
            closeQualityDropdown();
            closeAllPlayerPopovers();
            closeOmniboxPopover();
            if (!document.getElementById('api-settings-modal')?.classList.contains('modal-hidden')) {
                closeApiSettingsModal();
                return;
            }
            if (!document.getElementById('prefs-modal')?.classList.contains('modal-hidden')) {
                closePrefsModal(false);
                return;
            }
            if (!document.getElementById('crate-modal')?.classList.contains('modal-hidden')) {
                closeCrateModal();
                return;
            }
            if (document.getElementById('lyrics-stage')?.classList.contains('open')) {
                toggleLyricsStage(false);
            }
            return;
        }

        if ((e.key === '/' && !isTyping) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) {
            e.preventDefault();
            searchInput?.focus();
            searchInput?.select();
            return;
        }

        if (isTyping) return;

        const audio = document.getElementById('preview-audio');
        if (e.code === 'Space' && audio?.src) {
            e.preventDefault();
            if (audio.paused) audio.play().catch(() => {});
            else audio.pause();
        } else if (e.key.toLowerCase() === 'l' && currentPlayingSong) {
            e.preventDefault();
            toggleLyricsStage();
        } else if (e.key === 'ArrowRight' && audio?.src && Number.isFinite(audio.duration)) {
            audio.currentTime = Math.min(audio.duration, (audio.currentTime || 0) + 5);
        } else if (e.key === 'ArrowLeft' && audio?.src) {
            audio.currentTime = Math.max(0, (audio.currentTime || 0) - 5);
        }
    });
}

// =======================
// 16. 启动初始化
// =======================
initBackgroundViewportLock();
loadUiPrefs();
applyUiPrefs();
loadFavorites();
loadSearchHistory();
loadSessionCrate();
initQualitySelect();
refreshApiConfig();
initBottomPlayer();
initPrefsModal();
bindEvents();
updateActionDock();
loadDiscoveryHub(false);