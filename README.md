# Cloudmusic_Downloader｜网易云音乐批量下载器（Web 端 v4.0）

开源纯前端 **网易云音乐下载 / 网易云音乐批量下载器**，基于 [Enashpinal/cloudmusic_downloader](https://github.com/Enashpinal/cloudmusic_downloader)（新版：[ENA-QWQ/Mscd](https://github.com/ENA-QWQ/Mscd)）深度重构优化。采用零运行时框架依赖的光学琉璃设计系统（Vanilla CSS + ES Modules），支持 **单曲 / 歌单 / 专辑 / 歌手** 四维检索、**分享口令/链接与数字 ID 智能直达**、开屏 **官方榜单 / 实时热搜 / 精选歌单** 探索、**沉浸式黑胶双语同步歌词舞台**、128k / 192k / 320k / 无损 FLAC 音质选择、**MP3（ID3v2.3 APIC + USLT）与 FLAC（Vorbis LYRICS + PICTURE）自动内嵌高清封面及双语歌词**、以及 **跨页持久唱片箱 + 多线程并发 ZIP 打包 / 逐首直存下载**，可直接部署到 Cloudflare Pages / GitHub Pages。

> **重要说明**：本项目**仅支持下载非 VIP 歌曲**？！。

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

## 三、网页使用指南（v4.0 新特性）

1. **开屏探索与四维智能搜索**
   - 打开首页即可直接点击 **实时热搜**、**官方权威榜单**（飙升榜、新歌榜、原创榜、热歌榜等）与 **精选歌单**，支持悬浮一键直接播放首支非 VIP 曲目。
   - 搜索栏支持 **单曲 / 歌单 / 专辑 / 歌手** 四维检索与实时搜索联想；支持直接粘贴网易云分享口令、PC/移动端链接（如 `music.163.com/#/playlist?id=...`）或纯数字 ID 智能直达；点击曲目行内的歌手或专辑名可穿透漫游，并支持多级历史返回。
2. **VIP 智能识别、跨页唱片箱与多线程并发下载**
   - 列表自动标记 `Hi-Res`、`SQ` 无损与 `VIP · 试听` 状态；支持列表内实时关键词筛选、**「仅看非 VIP」** 以及歌单/专辑详情页 **「+ 全选非 VIP」** 一键收集全部可完整下载曲目。
   - **跨页持久唱片箱**：在不同搜索、专辑、歌手或歌单中勾选的曲目会自动保留在「唱片箱」中，支持 **多线程并发打包下载 ZIP** 或 **逐首直存本地**（平板/手机免解压）、一键移除 VIP 曲目、失败项单独重试及导出 `.m3u8` 清单。
3. **沉浸式双语同步歌词舞台与独立试听音质**
   - 底部通栏试听栏歌名右侧提供独立音质上拉菜单（仅影响试听与当前曲目下载）；进度条悬停可预览对应时间点的歌词。
   - 点击播放栏左侧封面或右侧 **「词」** 按钮（快捷键 `L`）可展开沉浸式黑胶双语歌词舞台，支持逐行高亮滚动、点击任意歌词行跳转播放进度、双语译文开关与 `.lrc` 导出。
4. **顶部灵动岛光学与内嵌偏好设置**
   - 单击顶部 **「点击设置」** 灵动岛，可实时调节毛玻璃透明度、模糊度与琉璃色调预设，并可开关 **MP3/FLAC 高清封面内嵌**、**音频内置双语同步歌词**、**批量自动跳过 VIP 试听曲目**、**自定义文件命名格式** 与 **并发线程数（1–4 线程）**。

---

## 四、项目来源

- **原项目来源**：https://github.com/Enashpinal/cloudmusic_downloader（新版：https://github.com/ENA-QWQ/Mscd ）
- 本仓库在原项目基础上进行了封面加载优化、歌单选择修复以及 Netease + Meting 双后端配置改造，请认准原作者与修改作者。
