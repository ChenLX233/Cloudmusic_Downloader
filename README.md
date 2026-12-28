# Cloudmusic_Downloader｜网易云音乐批量下载器（Web 端）

开源纯前端 **网易云音乐下载 / 网易云音乐批量下载器**，基于 [Enashpinal/cloudmusic_downloader](https://github.com/Enashpinal/cloudmusic_downloader)（新版：[ENA-QWQ/Mscd](https://github.com/ENA-QWQ/Mscd)）修改优化。支持网易云单曲与歌单关键词 / 歌单 ID 搜索、沉底通栏在线试听、128k / 192k / 320k / 无损 FLAC 音质选择、**FLAC 内置歌词（Vorbis Comment）与 `.lrc` 歌词导出**、以及单曲/多歌单 ZIP 批量打包下载，可直接部署到 Cloudflare Pages / GitHub Pages。

> **重要说明**：本项目**仅支持下载非 VIP 歌曲**（VIP 歌曲受平台权限限制，仅能试听/下载试听片段）。

- **在线演示（本修改版）**：https://neteasedown.pages.dev/
- **原版演示**：https://mscdownload.pages.dev

---

## 一、快速部署教程

本项目为纯静态前端（原生 ES Modules，HTML + JS），无需打包工具即可部署。

### 方式 A：直接部署到 Cloudflare Pages / GitHub Pages / Vercel

1. 点击右上角 **Fork** 将本仓库复制到你的 GitHub 账号。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)，进入 **Workers & Pages -> Create -> Pages -> Connect to Git**，选择你 Fork 后的仓库。
3. 构建配置（Build settings）：
   - **Production branch**：你的默认分支（如 `v2.0.0` 或 `main`）
   - **Build command**：留空（直接使用仓库里的 `config.js`）
   - **Build output directory**：`.`（留空或填 `.`）
4. 点击 **Save and Deploy** 即可上线。

### 方式 B：Cloudflare Pages + 环境变量覆盖默认 API（可选）

如果你希望部署时自动替换为自己的私有接口，同时不在仓库代码里写死私有域名：

1. 在 Cloudflare Pages 的构建设置中配置：
   - **Build command**：`node scripts/generate-config.js`
   - **Build output directory**：`.`
2. 在 **Environment variables**（环境变量）中按需添加：
   - `NETEASE_API`：你的 NeteaseCloudMusicApi 地址（例如 `https://your-netease-api.example.com/`）
   - `METING_API`：你的 Meting API 地址（例如 `https://your-meting-api.example.com/`）
   - `PROXY_URL`（可选）：跨域代理前缀（如 `https://your-project.pages.dev/proxy?url=`）
3. 每次构建时 `scripts/generate-config.js` 会自动生成新的 `config.js`。

### 方式 C：本地预览运行

由于使用原生 ES Modules（`type="module"`），不能直接双击 `file://` 打开 `index.html`，请在项目根目录启动静态 HTTP 服务：

```bash
python3 -m http.server 8080
```

然后在浏览器访问 `http://localhost:8080`。

---

## 二、配置文件与 API 规范说明

核心配置位于根目录的 [`config.js`](config.js)：

```js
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
```

### 1. 元数据后端（`backends.netease.base`）

兼容开源 [NeteaseCloudMusicApi](https://github.com/Binaryify/NeteaseCloudMusicApi)，前端使用以下 `GET` 接口（需返回 `"code": 200`）：

| 用途 | 请求路径 | 说明 |
| --- | --- | --- |
| 搜索单曲 / 歌单 | `GET {netease}/cloudsearch?keywords={kw}&type={1\|1000}&limit={n}&offset={m}` | `type=1` 为单曲，`type=1000` 为歌单 |
| 获取歌单详情 | `GET {netease}/playlist/detail?id={playlistId}` | 用于歌单 ID 直达、歌单名与曲目数 |
| 获取歌单歌曲列表 | `GET {netease}/playlist/track/all?id={playlistId}&limit={n}&offset={m}` | 分页拉取歌单内歌曲及封面 |

### 2. 音频解析后端（`backends.meting.base`）

兼容开源 [Meting API](https://github.com/metowolf/Meting)，试听与下载时发起以下 `GET` 请求：

- **音频直链解析**：`GET {meting}?server=netease&type=url&id={songId}&br={128|192|320|2000}`
  - 支持通过 302 重定向目标 URL 或响应文本返回直链。
  - 前端自动将 `http://` 升级为 `https://`，并根据响应 `Content-Type` / URL 后缀 / 码率自动判断 `.mp3`、`.flac` 或 `.m4a` 文件扩展名。
- **音质码率档位（`quality.levels`）**：
  - `128`：标准 (128k)
  - `192`：较高 (192k)
  - `320`：极高 (320k，默认)
  - `2000`：无损 (FLAC)

### 3. CORS 跨域要求与配置优先级

- 两个后端均需开启 CORS 响应头（如 `Access-Control-Allow-Origin: *`），否则浏览器会拦截请求。
- **配置生效优先级**：
  1. 网页 **「API 设置」** 弹窗中保存的自定义地址（仅存于当前浏览器 `localStorage`）。
  2. 站点部署的 `config.js` 默认配置（可由 Cloudflare Pages 环境变量覆盖生成）。

---

## 三、网页使用指南

1. **查看或切换 API**
   - 顶部搜索栏右侧 **「API 设置」** 按钮上的圆点表示当前配置状态（绿色：双后端已配置；黄色：仅配置一项；红色：未配置）。
   - 点击 **「API 设置」** 可随时切换为自己的后端地址，并使用 **「测试连接」** 检查两个接口是否可达与允许跨域；点击 **「恢复默认」** 可还原为 `config.js` 配置。
2. **搜索、试听与下载单曲**
   - 选择 **单曲**，输入关键词按回车或点击搜索按钮。
   - 点击播放按钮在线试听，点击绿色下载按钮单首下载；勾选多首并选择音质后点击 **「下载所选单曲」** 打包为 ZIP 下载。
3. **搜索歌单与歌单 ID 直达**
   - 切换为 **歌单** 后，输入关键词搜索歌单列表；若直接输入纯数字歌单 ID（5 位及以上），会直接进入该歌单详情页。
   - 可在歌单列表勾选多个歌单点击 **「下载所选歌单」** 批量打包，或在歌单详情页点击 **「全选」** 跨页全选后打包下载。
4. **注意事项**
   - VIP 歌曲受限于接口权限，通常仅能试听/下载试听片段。
   - 批量打包在浏览器前端逐首拉取并用 JSZip 生成，曲目较多或无损音质时请耐心等待进度条完成。

---

## 四、项目来源

- **原项目来源**：https://github.com/Enashpinal/cloudmusic_downloader（新版：https://github.com/ENA-QWQ/Mscd ）
- 本仓库在原项目基础上进行了封面加载优化、歌单选择修复以及 Netease + Meting 双后端配置改造，请认准原作者与修改作者。
