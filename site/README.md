# Agear 官网静态站（`site/`）

Agear 官网源码：Astro 6 静态构建、零客户端框架、无外部 CDN。包含中英双语首页与文档共 4 个路由：

- `/`：英文首页（默认 EN，不自动跳转）
- `/zh/`：中文首页
- `/docs`：英文文档
- `/zh/docs`：中文文档

文案与 SEO 元信息来自定稿文案 v3（Part 0–6），`src/config.ts` 集中管理安装命令、链接与页脚占位符；文档正文放在 Astro 内容集合 `src/content/docs/*.md`，中英共用 `DocsPage.astro` 模板。

## 技术栈

- **Astro 6.4.8**（`output: 'static'`，`build.format: 'directory'`，关闭语法高亮；依赖只装在 `site/package.json`，不污染根 `package.json`）。
- **asciinema-player 3.19.0**：本地 npm 依赖，由 Vite 打包为本地资源（无 CDN）；仅在存在 `.cast` 且进入视口时按需动态加载播放器 chunk。
- **零客户端框架**：无 React/Vue/Svelte/Tailwind；样式为单个 `src/styles/global.css` + CSS 变量 token。
- **系统字体**：英文标题/正文使用自托衬线回退（Iowan Old Style / Palatino / Georgia 等），中文仅标题用衬线回退（Songti SC / Noto Serif SC 等）、正文用无衬线回退（PingFang SC / Noto Sans SC / Microsoft YaHei 等）；命令、终端、diff、架构图使用 `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`。不加载 Google Fonts 或任何外部字体。
- **主题**：`Auto / Light / Dark` 三段切换；Light 暖白 `#faf9f6` + 深墨 `#1a1a18`，Dark 近黑 `#111110` + 柔白 `#e8e6e1`；`Auto` 跟随 `prefers-color-scheme`，手动选择写入 `localStorage`（key: `agear-theme`）并在 `<html data-theme>` 生效；`<head>` 内联无阻塞脚本避免首屏闪白。
- **语言切换**：同路径映射（`/` ↔ `/zh/`、`/docs` ↔ `/zh/docs`），点击时写入 `localStorage`（key: `agear-lang`）；`/` 始终为英文，不做自动跳转。
- **SEO**：每页 `<html lang>`、`<title>`、`meta description`、`canonical`、`hreflang`（en / zh-CN / x-default）、Open Graph、`twitter:card`、`og:image`；`public/robots.txt` 与手写 `sitemap-index.xml` / `sitemap-0.xml`（含 4 个路由与 hreflang）。

## 目录结构

```text
site/
├── astro.config.mjs            # site URL、静态输出、unified markdown processor
├── package.json                # astro / asciinema-player / @astrojs/markdown-remark
├── package-lock.json
├── tsconfig.json
├── .nvmrc                      # Node 22（Astro 6 要求 Node >= 20.19.1）
├── README.md
├── public/
│   ├── favicon.svg             # 简单文字标（深底暖白 "a"）
│   ├── og-image.png            # 1200×630 静态占位（可后补设计稿，保持文件名/尺寸）
│   ├── robots.txt
│   ├── sitemap-index.xml
│   ├── sitemap-0.xml
│   └── recordings/             # 实机演示资源目录（见下文命名规范）
│       └── README.md
└── src/
    ├── config.ts               # 占位符 + SEO 元信息 + 文案 UI 标签（单一来源）
    ├── content.config.ts       # docs 内容集合（glob loader）
    ├── content/
    │   ├── home.ts             # 首页中英结构化文案（逐字来自定稿）
    │   └── docs/
    │       ├── en.md           # 英文文档正文（Markdown，支持 {{PLACEHOLDER}}）
    │       └── zh.md           # 中文文档正文
    ├── remark/placeholders.mjs # 构建时替换 Markdown 内 {{...}}；未知占位符直接构建失败
    ├── layouts/BaseLayout.astro# head/SEO、顶栏、页脚、主题与语言切换、Copy 交互
    ├── styles/global.css       # token、布局、组件、响应式、reduced-motion
    ├── components/
    │   ├── HomePage.astro      # 首页模板（Hero / 01–04 / FAQ / CTA）
    │   ├── DocsPage.astro      # 文档模板（TOC、正文、Copy/表格增强、滚动高亮）
    │   ├── SiteHeader.astro    # 吸顶极简顶栏
    │   ├── SiteFooter.astro
    │   ├── CommandBox.astro    # 单行安装/命令框 + Copy
    │   ├── DiffBlock.astro     # 02 静态 diff（低饱和红绿）
    │   ├── ComparisonBlock.astro # 04 左右终端对照（<720px 堆叠）
    │   ├── InlineText.astro    # 行内 `code` 渲染
    │   └── Demo.astro          # 演示占位/懒加载 asciinema 播放器/移动端关键帧
    └── pages/
        ├── index.astro         # /
        ├── zh/index.astro      # /zh/
        ├── docs/index.astro    # /docs
        └── zh/docs/index.astro # /zh/docs
```

## 本地开发

要求 Node.js >= 20.19.1（推荐 Node 22，见 `.nvmrc`）。所有命令在 `site/` 目录下运行：

```sh
cd site
npm install        # 安装 Astro 与 asciinema-player（只写入 site/package-lock.json）
npm run dev        # 本地开发：http://localhost:4321
npm run build      # 生产构建到 site/dist/
npm run preview    # 预览 dist 构建结果：http://localhost:4321
```

构建产物（`site/dist/`）应包含：

```text
index.html
zh/index.html
docs/index.html
zh/docs/index.html
robots.txt
sitemap-index.xml
sitemap-0.xml
favicon.svg
og-image.png
_astro/*.css
_astro/*.js（含按需加载的 asciinema-player chunk）
recordings/（补录后的 .cast / poster / 关键帧，及现有 README.md）
```

> 根目录 `.gitignore` 已加入 `site/node_modules/`、`site/dist/`、`site/.astro/`。根 `package.json` 的 `files` 白名单不包含 `site/`，因此官网不会被打进 npm 包。

## Cloudflare Pages 部署配置

在 Cloudflare Pages 项目设置中填写：

| 配置项 | 值 |
| --- | --- |
| Root directory | `site` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Framework preset | Astro（或 None） |
| Node.js version | 22（`site/.nvmrc` 已指定 `22`；Astro 6 要求 >= 20.19.1；也可在 Pages 环境变量设置 `NODE_VERSION=22`） |
| 环境变量 | 无需额外变量（`SITE_URL` 等都在 `src/config.ts` 中） |

说明：

- 不需要 Functions / Adapter / SPA 重定向；4 个路由都生成静态 `index.html`（`dist/index.html`、`dist/zh/index.html`、`dist/docs/index.html`、`dist/zh/docs/index.html`）。
- Cloudflare Pages 构建时自动执行 `npm install`（按 `site/package-lock.json`），再在 `site/` 执行 `npm run build`，发布 `site/dist/`。
- 补录 `.cast` / poster / 移动端关键帧后，提交并重新触发部署即可，无需修改组件结构。
- 本仓库目前**未执行**任何 Cloudflare 部署、域名解析或 npm 发布操作。

## 占位符与发版前核对清单

所有站点占位符统一定义在 `src/config.ts`，页面直接 import；文档 Markdown 中可继续写 `{{INSTALL_CMD_PRIMARY}}` 等 token，由 `src/remark/placeholders.mjs` 在构建时替换，遇到未知占位符会让构建失败，构建产物中不会残留 `{{...}}`。

| 占位符 / 配置 | 当前值 | 用途 |
| --- | --- | --- |
| `INSTALL_CMD_PRIMARY` | `npm install -g @salveandtango/agear` | 首屏与结尾 CTA 主安装命令（带 Copy） |
| `INSTALL_CMD_ALT` | `npx @salveandtango/agear` | 免安装备选命令（首页小字） |
| `TUI_CMD` | `agear` | 02 段启动交互面板 |
| `INIT_CMD` | `agear init <owner/repo>` | 01 段初始化 / 新机接入 |
| `SYNC_CMD` | `agear sync` | 预留：双向同步 |
| `STATUS_CMD` | `agear status` | 预留：查看状态 |
| `RUN_CMD` | `agear run --skill <id> -- <cmd>` | 03 段按需注入密钥执行 |
| `GITHUB_URL` | `https://github.com/salveandtango/agear` | 顶栏、结尾 CTA、文档外的 GitHub 入口 |
| `ISSUES_URL` | `https://github.com/salveandtango/agear/issues` | 结尾 CTA Issues 入口 |
| `FOOTER_COPYRIGHT` | `salveandtango & Contributors` | 页脚署名 |
| `SITE_URL` | `https://agear.cc` | canonical / hreflang / OG / sitemap / robots 的绝对地址基准 |

**发版前必须逐项核对：**

- [ ] **npm 包尚未发布**：确认 `@salveandtango/agear` 包已发布且 `npm install -g @salveandtango/agear`、`npx @salveandtango/agear` 实际可用；若发布方式变化（例如改用 `install.sh` 一行脚本），更新 `src/config.ts` 中的 `INSTALL_CMD_PRIMARY` / `INSTALL_CMD_ALT` 并重新构建。
- [x] **迁仓后链接**：仓库已迁至 `https://github.com/salveandtango/agear`，站内 `GITHUB_URL`、`ISSUES_URL` 与根 `package.json` 的 `repository` / `homepage` / `bugs` 均已指向 `salveandtango/agear`。
- [ ] **真实 CLI 命令**：对照当前 CLI `--help` 与文档，确认 `INIT_CMD`、`TUI_CMD`、`RUN_CMD`、`SYNC_CMD`、`STATUS_CMD` 的语法与参数未变；文档正文中的命令（`agear doctor`、`agear env add`、`agear project add`、`agear upgrade` 等）也需与 CLI 保持一致。
- [ ] **版权署名**：确认 `FOOTER_COPYRIGHT`（`salveandtango & Contributors`）无误。
- [ ] **域名与绝对 URL**：当前假设站点为 `https://agear.cc`。若域名变化，需同时更新 `src/config.ts` 的 `SITE_URL`、`public/robots.txt` 的 `Sitemap:`、`public/sitemap-index.xml`、`public/sitemap-0.xml` 中的全部 URL。
- [ ] **OG 图与 favicon**：`public/og-image.png` 是 1200×630 的简单暖白底静态占位（可后补设计稿，保持文件名与尺寸，并同步 `og:image:width/height` 若改变比例）；`public/favicon.svg` 为深底暖白 `a` 文字标。
- [ ] **`.cast` / poster / 移动端关键帧**：3 段实机演示资源尚未录制，当前页面显示固定 16:10 的示意占位终端框；补录后按下一节命名放入 `public/recordings/` 即可自动切换为播放器，无需改代码。
- [ ] **构建与页面检查**：`npm run build` 无 warning/error；4 个路由都可访问，title / `lang` / `hreflang` / canonical / 关键文案无缺失，无残留 `{{...}}`。

## 实机演示接入（`.cast` / poster / 移动端关键帧）

资源统一放在 `site/public/recordings/`（构建时原样复制到 `dist/recordings/`）。`src/components/Demo.astro` 在**构建时**通过 `fs.existsSync` 检测文件是否存在并决定渲染占位还是播放器结构，因此补录文件后需重新 `npm run build` / 重新部署；不需要改组件结构。

每个演示位对应固定 slug：`demo-01-init`（01 段）、`demo-02-sync-tui`（02 段）、`demo-03-secret-guard`（03 段）。文件名规范：

| 资源 | 路径（相对 `site/public/`） | 说明 |
| --- | --- | --- |
| 终端录制 | `recordings/<slug>.cast` | asciicast v2/v3，画布锁定 `86 cols × 24 rows`，尾帧停留约 2.5s |
| 桌面 poster（浅色） | `recordings/<slug>.poster-light.png` | `prefers-reduced-motion: reduce` 下显示，配 Play 按钮 |
| 桌面 poster（深色） | `recordings/<slug>.poster-dark.png` | 深色主题（手动或系统）下显示 |
| 移动端关键帧 1 | `recordings/<slug>.mobile-1.png` | `@2x` PNG，裁切的关键帧（非整段缩录屏） |
| 移动端关键帧 2 | `recordings/<slug>.mobile-2.png` | `@2x` PNG |
| 移动端关键帧 3（可选） | `recordings/<slug>.mobile-3.png` | `@2x` PNG |

行为说明：

- **桌面（≥ 720px）**：`Demo.astro` 使用 `IntersectionObserver`（`rootMargin: '200px'`）懒加载；首次接近视口时 `fetch` 校验 `.cast` 并动态 `import('asciinema-player')`，只初始化一次。进视口自动播放一遍，停在尾帧不循环，右上角显示 `Replay`（重播回到开头）。容器固定 `16:10`（`aspect-ratio: 16 / 10`），初始化前后不产生布局位移。
- **占位降级**：`.cast` 不存在时只渲染固定 16:10 的示意占位终端框（不发起 `.cast` 请求）；`.cast` 存在但加载/解析失败（例如损坏文件）时静默回退到占位终端框，不向控制台输出报错，caption 始终保留。占位文本与 Part 5 分镜一致（脱敏 fake 数据）。
- **`prefers-reduced-motion: reduce`**：不自动创建播放器、不自动播放；若 poster 存在则显示对应主题 poster（浅色显示 `.poster-light.png`，深色显示 `.poster-dark.png`；只有一张时两张主题共用），并显示 `Play demo` / `播放演示` 按钮；点击后才创建播放器并播放。没有 poster 时保留占位终端框 + Play 按钮。
- **移动端（< 720px）**：只要存在任意一张 `.mobile-N.png`，就隐藏桌面播放器并竖排显示已有全部关键帧（`2–3` 张，建议全部提供）；关键帧缺失（一张都没有）时不初始化播放器、不缩小录屏，回退显示桌面占位终端框。关键帧加载失败时该帧显示占位图框；全部失败则回退占位终端框。窗口从移动端 resize 到桌面端时，若此前已进入过视口，会补做懒加载初始化。
- **主题联动**：播放器 CSS 变量（前景/背景/ANSI 调色板）映射到站点 `--term-*` token，浅色主题为暖白终端、深色主题为近黑终端；`asciinema-player` 完全 self-host，无 CDN。
- 录制规范见文案 Part 5：使用隔离临时 `HOME`、脱敏仓库名 `demo/agent-gear`、明显假密钥，不暴露真实用户名/本机路径。
- 注意：`public/recordings/README.md` 仅作目录内提示，会原样复制到 `dist/recordings/README.md`。

## 内容维护

- **首页文案**：`src/content/home.ts`（中英各一份，逐字对应文案 v3 Part 1 / 2）；段落中的行内代码写作 `` `code` ``，由 `InlineText.astro` 渲染为 `<code>`。
- **文档正文**：`src/content/docs/en.md` / `zh.md`（对应文案 v3 Part 3 / 4）。标题层级（`##` / `###`）会自动生成桌面侧栏与移动端 `<details>` 目录；`h4` 不进目录。文档内可写 `{{INSTALL_CMD_PRIMARY}}` 等占位符。新增命令块会自动获得 Copy 按钮，表格自动包一层可横向滚动容器（由 `DocsPage.astro` 客户端脚本增强）。
- **SEO / 路由**：`src/config.ts` 的 `SEO` 表维护 4 个路由的 title / description / canonical 路径 / 语言互指；`BaseLayout.astro` 输出 head 元信息。若新增页面，请同步更新 `SEO`、`public/sitemap-0.xml`（手写 sitemap 含 4 个路由）与顶栏/语言切换映射。
- **占位符与 UI 标签**：`src/config.ts` 还包含 `NAV_LABELS`、`DOCS_H1`、`ARCH_LABEL`、`DEMO_UI_LABELS`；Copy 按钮文案按语言为 `Copy` / `Copied`（中文 `复制` / `已复制`）。
