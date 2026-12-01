# MiyaaL.github.io

MiyaaL 的个人主页与技术博客，由 GitHub Pages 用 Jekyll 构建。站点地址：<https://miyaal.github.io>

内容、排版与提交约定见 [AGENTS.md](AGENTS.md)；Plan 与 Quant 的后端说明见 [supabase/README.md](supabase/README.md)。

## 功能

- 英文界面、中文文章；主题默认跟随系统，可手动切换浅色、深色
- 鼠标跟随的星尘拖尾（触屏与“减少动态效果”下不启用，阅读区恢复系统光标）
- 首页自动展示最近 6 篇文章
- Blog 归档支持标签筛选与本地关键词搜索，课程笔记按系列聚合
- Plan 是交互式力量训练计划：周期进度图、训练日历、训练记录与 ICS 导出
- Quant（`/quant/`）是 quant-lab 模拟盘的私有看板，仅所有者用 GitHub 登录后可见，不在导航和 sitemap 中
- Markdown 与 HTML 文章、Rouge 代码高亮和一键复制；代码块带语言标题栏，长代码可折叠
- 文章页有阅读进度条、跟随滚动的目录和图片点击放大
- 按文章启用 LaTeX 公式与 Mermaid 图表
- RSS、Sitemap、SEO 元数据和响应式布局
- 站点静态部署；Plan 的可选同步后端与 Quant 看板的数据都使用 Supabase Auth、Postgres 与 RLS

## 架构

![站点架构：源文件经 Jekyll 构建为静态站点；浏览器端分为全站脚本、文章与博客脚本，以及各自拆成 app / core / store 的 Plan 和 Quant；后端服务与 CI 检查在下方](docs/architecture.svg)

五层，自上而下只有单向依赖：

1. **源文件**：文章、页面、模板和站点配置。
2. **构建**：推送到 `main` 后由 GitHub Pages 运行 Jekyll。页面在 Front Matter 里用 `styles`、`scripts`、`supabase` 声明自己需要的资源，布局只负责按清单输出，不认识具体页面。
3. **浏览器**：没有打包器，全部是普通的 `<script defer>` 和样式表。
   - 全站脚本四个，各管一件事：`theme.js`（主题）、`starfield.js`（星空）、`cursor.js`（星尘拖尾）、`enhance.js`（阅读进度、图片放大、卡片聚光）。它们之间唯一的联系是 `site-theme-change` 事件，并且不出现任何页面名：需要特殊对待的区域由页面自己用 `data-cursor="system"`、`data-spotlight` 声明。
   - 文章与博客：`code-blocks.js`、`post-toc.js`、`blog-search.js`、`mermaid-init.js`，只在需要的页面加载。
   - Plan：`plan-app.js` 是唯一接触 DOM 的模块，规则全部在纯函数的 `plan-core.js`，图表 `plan-chart.js` 用 core 的数据绘制，`plan-store.js` 负责登录与读写。
   - Quant：`quant-app.js`（页面）与 `quant-core.js`（纯函数）。
   - 样式：`main.css` 提供令牌和全站外观，另按页面类型各一份：`post`、`blog`、`course`、`plan`（含 `plan-chart`）、`quant`。
4. **服务**：Supabase（GitHub 登录、Postgres 与 RLS）、quant-lab（向看板发布数据）、jsDelivr（MathJax、Mermaid、supabase-js）。
5. **检查**：`scripts/check_blog_format.rb`、`jekyll build` 和 `npm test`，由 `.github/workflows/ci.yml` 在每次 push 和 pull request 时运行。

## 本地预览

本机只需安装 Docker：

```bash
docker compose up
```

首次运行会下载 Ruby 镜像并安装依赖。构建完成后访问
<http://localhost:4000>，修改文件会自动刷新。

如需同时预览 `_drafts/` 中的草稿，先至少运行一次上面的命令安装依赖，
然后使用：

```bash
docker compose run --rm --service-ports site \
  bundle exec jekyll serve --host 0.0.0.0 --livereload --force_polling --drafts
```

## 写文章

文章放在 `_posts/<专题目录>/YYYY-MM-DD-英文短名.md`（或 `.html`），草稿放在 `_drafts/`，图片放在 `assets/posts/<文章短名>/`。
可从 `_drafts/template.md` 或 `_drafts/technical-analysis/report-template.html` 复制开始。
Front Matter 字段、公式与 Mermaid 写法、图片要求等全部规则见 [AGENTS.md](AGENTS.md)。

## 检查与发布

```bash
docker compose run --rm site bundle exec ruby scripts/check_blog_format.rb   # 文章格式与排版合约
docker compose run --rm site bundle exec jekyll build --trace                # 生产式构建
npm ci && npm test                                                           # Plan、Quant 与全站脚本的测试
```

推送到 `main` 即发布（仓库 **Settings → Pages → Deploy from a branch**，分支 `main`，目录 `/`）。

## 目录

```text
.
├── _posts/  _drafts/      # 文章与草稿，按专题分目录
├── _layouts/  _includes/  # default → post、course；页头、页脚、卡片等片段
├── assets/
│   ├── css/               # main + post、blog、course、plan、plan-chart、quant
│   ├── js/                # 见上方架构
│   ├── data/holidays/     # Plan 使用的节假日数据
│   ├── icons/             # 图标与分享卡片
│   └── posts/             # 文章图片
├── blog/  courses/  plan/  quant/  index.html  404.html
├── docs/                  # 架构图、训练方案评审记录
├── scripts/               # 文章格式与排版合约检查
├── supabase/              # 数据库迁移与后端说明
├── tests/                 # node:test + jsdom
└── AGENTS.md              # 内容、排版与提交约定
```

## 许可

站点源代码与主题使用 [MIT License](LICENSE)。`_posts/`、`_drafts/` 和
`assets/posts/` 中的原创文章与媒体内容保留全部权利，详见
[CONTENT-LICENSE.md](CONTENT-LICENSE.md)。
