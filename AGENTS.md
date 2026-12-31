# MiyaaL.github.io Agent 约定

本文件适用于整个仓库。任何 agent 在新增、迁移或修改站点内容与代码前都必须先阅读本文件。除非用户明确要求改变设计，否则当前页面结构、排版层级和视觉风格均视为稳定接口。

## 架构

总览见 [README.md](README.md) 的架构图。修改代码时保持以下边界：

- 页面用 Front Matter 的 `styles`、`scripts`、`supabase` 声明资源；`_layouts/default.html` 与 `_includes/head.html` 只按清单输出，不为某个页面写条件分支。新页面不需要改布局。
- 全站脚本（`theme.js`、`starfield.js`、`cursor.js`、`enhance.js`）每个只管一件事，互不调用，也不出现任何页面或组件名。跨脚本通信只有 `site-theme-change` 事件；页面通过 `data-cursor="system"`、`data-spotlight` 让某个区域加入或退出效果。
- 一个 DOM 结构只由一个脚本创建：代码块的标题栏、复制和折叠都在 `code-blocks.js`；博客搜索只在 `blog-search.js`，并且只由 `blog/index.html` 加载。
- Plan：规则、日期与数值计算只放在 `plan-core.js`（纯函数，可在 Node 中直接 `require`）；`plan-app.js` 是唯一接触 DOM 的模块，只负责状态、渲染和交互；`plan-chart.js` 从 core 取数据绘图，不自己推导业务数值；`plan-store.js` 只负责登录与读写。依赖方向固定为 app → core / chart / store，chart → core。同一个辅助函数只保留一份，放在 core。
- Quant 同理：`quant-core.js` 是纯函数，`quant-app.js` 是页面。
- 样式按页面类型归位：`main.css` 是令牌与全站外观，其余每种页面一份（`post`、`blog`、`course`、`plan`、`plan-chart`、`quant`）。组件的样式写在使用它的页面的样式表里。
- 不为已经不可能出现的情况写防御代码：站点依赖 `<dialog>`、`:is()`、`:has()`、`overflow: clip` 等特性，不再为更老的浏览器保留回退分支。真实会失败的地方（`localStorage`、网络、Supabase、导入的旧数据）照常处理。

## 站点基线

### 视觉与排版

- 风格是技术简约、清晰，基调为“夜空”：深蓝背景、星点和月亮只在深色主题出现，浅色主题只保留渐变背景。它们属于站点既有视觉，可以保留和打磨；装饰元素不得遮挡正文、按钮或分隔线（月亮只出现在内容列右侧的留白中，视口不足 1560px 时隐藏），并且必须遵守 `prefers-reduced-motion`。
- 站点界面（导航、页头、按钮、状态、空态、对话框、aria 文案）统一使用英文，`<html lang>` 为 `en`；文章正文、标题与摘要保持中文，由 `post` layout 在 `<article>` 上声明 `lang="zh-CN"`。同一界面不混排中英双语标签。
- 字阶统一由 `assets/css/main.css` 的自定义属性提供，不在各页面另写一次性字号：
  - `--title-size`（`clamp(26px, 4vw, 32px)` / `600`）：文章标题、课程系列页标题、404 标题。
  - `--heading-size`（`20px / 600`）：页面内的区块标题，例如 Recent Articles、课程目录、Plan 各区块。
  - `--entry-size`（`18px / 600`）：列表条目标题，例如文章卡片、课程目录条目。
  - 正文内标题：H2 `22px`、H3 `19px`、H4 `17px`、H5/H6 `16px`，均为 `600`。
- 颜色、圆角和阴影使用 `main.css` 的令牌：`--accent`（链接与当前项）、`--ok`（完成/达标）、`--warn`（逾期/落后）、`--test`（测试日）、`--danger`（破坏性操作），各自带 `-soft` 底色；卡片与对话框用 `--surface-raised`、`--radius`、`--shadow`。不为单个组件另写颜色。
- Plan、Blog 页头沿用首页层级：H1 使用 `18px / 500 / 1.5`，简介使用 `16px / 400 / 1.75`，eyebrow 与 H1 间距 `16px`、H1 与简介间距 `16px`；页头上下留白在桌面、780px 及以下、560px 及以下分别为 `64px`、`56px`、`40px`。各页使用同一主容器宽度，页头操作区顶部对齐并自然换行，状态文字使用 `12px / 500` 和 `var(--text-soft)`。
- 正文保持 `16px / 400`，文章主内容行高保持 `1.75`。不要在文章内用额外 H1 重复标题。
- 标签使用无衬线字体 `13px / 500`；标签计数使用等宽字体 `11px / 500`。
- eyebrow、日期、课程信息、文章计数和页尾辅助文字使用 `12px / 500`。
- 文章目录标题使用 `11px / 500`，目录链接使用 `13px / 500`。
- 任何文字不得小于 `11px`；除上面两处 `11px` 外，辅助文字最小 `12px`。
- 关键辅助文字使用 `var(--text-soft)`；`var(--text-faint)` 仅用于箭头、边框附近提示等装饰信息。两者在深浅主题下对背景的对比度都必须不低于 4.5:1。
- 不得只写 `outline: 0`；移除默认 outline 的控件必须有 `:focus-visible` 或 `:focus-within` 替代样式。
- 字体使用系统字体栈（含中文字体回退），不引入未实际加载的 Web 字体名称。
- 主题默认跟随系统，访客手动切换后以其选择为准。
- 不使用内联样式修补单篇文章。需要调整全站视觉时，修改现有 CSS 模块，并同步更新本文件和 `scripts/check_blog_format.rb` 中的排版合约。

### 版式

- 文章页的正文列宽 `--reading-width`（1250px）；文章页主容器 `.layout-post` 扩展为 `--content-width: 1630px`（其余页面保持 1320px），桌面端左侧目录（260px）与正文以固定 120px 间距构成整体居中的双栏容器（与顶栏左右严格对齐），页头左缩进与正文对齐，月亮在文章页视口不足 1860px 时隐藏以免遮挡内容；1240px 及以下目录折叠到正文上方。文章表格由 `enhance.js` 包裹在 `.table-wrap` 中（窄表铺满，5 列以上宽表按列内容分级设定最小宽度、表头不折行，溢出时在 561px 以上固定首列并平滑横向滚动）。深色主题下文章图片略微降低亮度，点击放大后以原亮度查看。
- 首页的 Recent Articles 只列非课程文章，课程笔记按系列聚合成卡片；课程目录页不重复显示“课程笔记”类别，仅对非完整记录显示状态徽标。
- 首页简介保留姓名作为唯一 H1，使用 `18px / 500`、行高 `1.5`；研究方向使用 `14px / 400` 和 `var(--text-soft)`，与姓名按基线对齐。桌面端简介与研究领域两栏顶部对齐，区域留白由 padding 控制；移动端保持字号并自然换行。研究领域三行固定保留，有公开仓库的方向在右侧放链接，没有的只显示名称，不放 “Forthcoming” 之类的占位。
- 课程元信息位于课程标题下方。移动端保留同样字号并自然换行，不通过缩小文字或横向滚动容纳内容。

### 交互与动效

- 鼠标跟随（`assets/js/cursor.js`，“星尘拖尾”）：指针是一个发光圆点，移动时身后撒出短暂的星尘。约束如下：
  - 圆点是 CSS 光标图片（`main.css` 的 `--cursor-dot`，48px SVG，热点在中心，回退值 `auto`），由系统绘制，保证零延迟。不得改成由脚本移动的页面元素，那样会比手慢一到两帧。脚本只负责星尘画布。
  - 悬停链接和按钮时指针不变形，保持同一个圆点。
  - 只对真实鼠标启用（`(hover: hover) and (pointer: fine)`），触屏和 `prefers-reduced-motion` 下完全不启用。
  - 阅读与操作区域恢复系统光标并减弱拖尾：文章正文、代码块、表单控件、对话框，以及页面用 `data-cursor="system"` 标记的区域（Plan 与 Quant 的应用容器）。CSS 只跟随 `cursor.js` 设置的 `.cursor-calm` 类。
  - 不使用 `cursor: none`，任何位置都必须有指针可见。
- 页面增强（`enhance.js` 与 `code-blocks.js`，各项互相独立，缺少对应标记的页面上不做任何事）：
  - 阅读进度条：文章页顶部 2px 细线，从正文顶部到正文末尾。
  - 图片放大：正文图片点击或回车后在 `<dialog>` 中放大，支持鼠标滚轮以指针为锚点缩放（`100%–600%`）、键盘 `+`/`-`/`0` 缩放与重置、放大后拖拽平移、双击图片或点击比例徽标还原 `100%`；未缩放时任意点击或 Esc 关闭，缩放态点击背景、关闭按钮或 Esc 关闭并重置状态，焦点回到原图；已经是链接的图片不处理。
  - 代码块标题栏：左侧语言名，右侧工具（都由 `code-blocks.js` 创建）；超过 30 行的代码块默认折叠为预览，折叠只是视觉裁剪，不影响复制。
  - 卡片聚光：鼠标在凸起卡片上移动时出现跟随的柔光和边缘光，仅对真实鼠标启用。卡片通过 `data-spotlight` 属性加入。
- 星空偶发流星（`starfield.js`）：只在深色主题、未开启“减少动态效果”时出现，同一时间最多一颗，间隔 18–42 秒。
- 文章目录必须始终跟随滚动：吸顶的是 `.post-toc` 本身（网格的直接子项，样式在 `post.css`），不是它内部的面板；目录过长时在自身内部滚动，并保持当前章节可见。1240px 及以下折叠为页头下方的吸顶条。
- Plan 的状态提示是自动消失的浮层：成功与普通提示 3 秒，错误与离线提示 8 秒；鼠标悬停时暂停计时，点击立即关闭。新增提示统一走 `showMessage`，不要另写常驻提示。
- Plan 的庆祝星尘只在所有者成功保存一次完成的训练记录后出现；今日格子有缓慢的呼吸光晕。两者在“减少动态效果”下关闭。

### 测试

- 测试不得依赖真实日期：凡是页面逻辑会读取当前时间的地方，测试必须固定时钟，否则过了样例数据的日期就会失败。

## 文章位置与 Front Matter

已发布文章按专题放在 `_posts/<topic>/YYYY-MM-DD-english-slug.md` 或 `.html`，草稿在 `_drafts/` 下使用对应的专题目录。文件名 slug 只使用小写英文字母、数字和连字符。

专题目录使用稳定的英文名称，站内专题标签只展示英文名称：

```text
_posts/
├── courses/
│   ├── cs224n/              # Stanford CS224N
│   └── cs336/               # Stanford CS336
├── essays/                  # 个人随笔
├── after-hours/             # 心灵树洞（After Hours，规范标签：After Hours）
├── derivations/             # Derivations
├── chip-architecture/       # 芯片架构
└── technical-analysis/      # 技术分析与 HTML 报告
```

没有文章的专题不创建占位文件；新增首篇文章时再建立目录。移动文章不得改变既有 `permalink`；没有显式 permalink 的普通文章由全站 permalink 规则保持 URL 与目录层级解耦。

新增顶层专题时，必须同步更新 `scripts/check_blog_format.rb` 的 `TOPIC_DIRECTORIES`，并在该专题确实有文章后再更新 Blog 主题目录。

普通文章至少包含：

```yaml
---
title: "文章标题"
date: 2026-07-30 12:00:00 +0800
description: "用一句完整的话说明文章解决的问题。"
tags: [GPU, Inference]
math: false
mermaid: false
---
```

约定如下：

- `date` 必须包含秒和 `+0800` 时区；发布文章的文件日期必须与 `date` 日期一致。
- `description` 应独立成句、信息密集，不重复标题，不使用营销文案。课程文章的摘要不以“CSxxx 课程笔记：”开头（系列信息已单独展示）。
- 每篇文章使用 1–4 个标签，优先复用现有标签及其大小写；通常使用 2 个。标签统一使用英文。新增标签前先确认现有标签确实无法覆盖，避免出现大量只有一篇文章的标签。
- `math` 和 `mermaid` 必须是布尔值，并与正文实际内容一致。
- 只有课程文章使用课程字段。课程文章必须额外包含：

```yaml
last_modified_at: 2026-07-30 12:00:00 +0800
category: 课程笔记
series: Stanford CS336
series_slug: cs336
course_order: 1
course_label: Lecture 01
course_status: 完整记录
permalink: /courses/cs336/01-topic-slug/
source_commit: 0123abc
```

- `course_order` 决定系列页排序；不要依赖文件名排序。
- `course_status` 如实填写：只有提纲或要点的笔记写 `简要记录`，不要标成 `完整记录`。
- 修改已发布的课程文章时更新 `last_modified_at`；文章页会在它与发布日期不同时显示 “Updated”。
- `permalink` 必须稳定，位于 `/courses/<series_slug>/.../`。
- 迁移课程内容时保留来源提交、首次日期和版权说明。课程正文第一段应说明这是个人笔记而非官方材料。
- 新增课程系列时，同时新增 `courses/<series_slug>/index.html`（`layout: course`，系列名、简介、课程链接和说明写在 Front Matter 与正文里）、Blog 主题目录中的课程行和 `CONTENT-LICENSE.md`。

## Blog 主题目录

- Blog 顶部使用 `topic-directory-*` 组件展示高层主题；每个高层主题占一行，右侧可包含一个或多个入口。
- 所有课程入口必须合并在同一个“COURSE SERIES”行中，不得为每门课程重复创建课程标签行。
- 主题与文章数必须从 `site.posts`、series 或 tags 动态计算，不手写会过期的数量。
- 只展示已经有文章的主题，不创建空目录。目前 DERIVATIONS 行由 `Derivations` 标签驱动，TECHNICAL ANALYSIS 下的 DeepInfer 入口由 `DeepInfer` 标签驱动，PERSONAL 行由 `Essays`（个人随笔）与 `After Hours`（心灵树洞）标签驱动，各入口均仅在对应标签存在已发布文章时展示；以后可按同样方式增加芯片架构等行。行标签与入口标题使用英文。
- 标签主题入口使用 `/blog/?tag=<标签>`，并确认 Blog 初始化时能自动选中对应标签。
- 桌面端同一主题的多个入口优先并列；移动端保持字号并改为纵向堆叠。

## Markdown 与 HTML 结构

### Markdown 文章

- 文章标题只写在 Front Matter 中；正文不得出现 H1。
- 正文层级使用 H2–H4，自动目录只读取这三级。不要把主要章节放在 H5/H6；更深的层级改用加粗的段首短语。
- 不写 `## 目录` 或手工目录；`_layouts/post.html` 与 `assets/js/post-toc.js` 会自动生成目录。
- 标题应稳定、具体。修改标题后检查所有站内锚点链接。
- 代码使用 fenced code block，并尽量标注语言。不要用四空格误缩进普通段落。
- 列表、表格、图片、公式和代码块前后保留清晰空行。不要留下空列表项或 `- ...` 占位。
- 不使用 GitHub 专有的 `> [!NOTE]` 提示语法（Kramdown 不渲染）；用普通引用块。
- 裸 URL 写成 `<https://...>` 或带文字的链接。
- 粗体只用于真正需要强调的术语或结论，不用整段粗体制造视觉层级。
- 保持中文技术写作简洁；英文术语、模型名和 API 名称使用业界通行大小写。

### HTML 技术报告

- HTML 报告放在 `_posts/technical-analysis/YYYY-MM-DD-english-slug.html`；草稿从 `_drafts/technical-analysis/report-template.html` 复制。
- 文件必须以与 Markdown 文章相同的 YAML Front Matter 开始。Front Matter 之后只写可嵌入 `.post-content` 的 HTML 正文片段，不写 `<!doctype>`、`<html>`、`<head>` 或 `<body>`。
- HTML 源文件不会解析 Markdown 语法；段落、列表、表格、图片和代码必须分别使用 `<p>`、`<ul>/<ol>`、`<table>`、`<img>` 和 `<pre><code>`。
- 标题仍只使用 `<h2>`–`<h4>`，不得写 `<h1>` 或手工目录。目录脚本会读取这些标题并生成可点击导航，缺少 id 时会自动补齐。
- 代码语言通过 `<code class="language-python">` 等 class 标注；Mermaid 使用 `<pre><code class="language-mermaid">...</code></pre>` 并设置 `mermaid: true`。
- 图片使用 `<img src="/assets/posts/..." alt="有意义的说明">`。不要用内联样式改变站点排版；报告专用媒体仍放在 `assets/posts/<article>/`。
- HTML 报告与 Markdown 文章使用同一 `post` layout、标签索引、LaTeX 开关、系列导航和提交前检查，不单独复制页面外壳。

## LaTeX 与 Mermaid

- 文章含公式时设置 `math: true`；否则保持 `false`。
- 行内公式使用 `$...$`。
- 同一行内公式的 `_` 或 `*` 若会被 Kramdown 配对成强调标签，在 Markdown 源码中将触发冲突的字符写成 `\_` 或 `\*`；Kramdown 输出会恢复为 MathJax 所需的原字符。
- 块级公式的 `$$` 必须独占一行；公式块前后各留一个空行：

```markdown
$$
\operatorname{softmax}(x_i) = \frac{e^{x_i}}{\sum_j e^{x_j}}
$$
```

- 在 `$$` 内需要多行对齐时使用 `\begin{aligned}...\end{aligned}`，不要嵌套 `align` 或 `align*`。
- 需要引用的公式使用唯一的 `\label{...}`，正文使用 `\eqref{...}`；提交前确保每个引用都有对应 label。
- 避免让 TeX 花括号形成 Liquid 的 `{{ ... }}`；必要时调整空格或等价写法。
- 行内公式中的条件竖线写 `\mid`，不要写裸 `|`（列表项和段落里的 `|` 会被 Kramdown 解析成表格）。
- 行内公式中的集合花括号写 `\lbrace ... \rbrace`，不要写 `\{ ... \}`（Kramdown 会吃掉反斜杠）。
- 公式内的文字用 `\text{...}`，不要让单词按变量斜体排版。
- Mermaid 图表必须设置 `mermaid: true`。Markdown 使用带 `mermaid` 语言标记的 fenced code block；HTML 使用 `<pre><code class="language-mermaid">...</code></pre>`。

## 图片与外部材料

- 图片放在 `assets/posts/<article-or-series>/` 下，正文使用站点根路径：`/assets/posts/...`。
- Markdown 使用 `![说明](/assets/posts/...)`；HTML 使用 `<img src="/assets/posts/..." alt="说明">`。
- 每张图片必须有描述内容的 alt 文本，不能使用空 alt、`image`、无意义编号或“标题（图 N）”这类生成式占位。
- 位图图片使用 WebP，宽度不超过 1600px；原创矢量架构图与流程图使用自包含 SVG（不使用 `<foreignObject>` 或外部资源引用），输出尺寸统一对齐当前正文列宽 `width="1250"`（按 `viewBox` 比例计算 `height`），并由 `post.css` 的 `.post-content img[src$=".svg"] { width: 100%; }` 保持与正文等宽呈现。
- 不提交正文未使用的临时截图、源仓库缓存、作业文件或用户明确排除的材料。
- 课程截图和第三方材料必须保留来源/版权说明，不得暗示为本站原创。
- 添加或修改图片后检查文件确实存在、大小合理，并能从生成站点访问。

## Plan 模块

- `plan/` 是交互式训练计划页，逻辑在 `assets/js/plan-*.js`，样式在 `assets/css/plan*.css`，后端说明与迁移在 `supabase/`，方案评审记录在 `docs/plan/`。
- 处方与排期逻辑只放在 `plan-core.js`，并且必须有对应的 `tests/plan-*.test.js`；测试统一使用 `node:test`，DOM 测试通过 `tests/helpers/` 直接加载源文件，不依赖 Jekyll 构建产物或绝对路径。
- 已执行完的一次性数据迁移不长期留在 `_config.yml` 或前端代码中；迁移完成并确认线上数据后即删除。
- 修改训练参数（组数、百分比、减量与测试周规则）时，同一提交内更新 `supabase/README.md`。
- 不向仓库提交受版权保护的第三方文件（书籍、论文 PDF 等），也不通过 Release 资产分发。

## Quant 私有看板

- `quant/` 是 quant-lab 的私有看板，只有所有者登录后可见，分两个标签页：Paper trading（模拟盘）和 Data（数据健康，`/quant/#data`）。页面模板不含任何数字，`noindex` 且不进 sitemap，也不加入顶部导航。
- 数据只存在 Supabase 的 `quant_dashboard_snapshot` 表，按 `kind`（`paper` / `data`）区分，经 `load_quant_dashboard(kind)` 读取；所有者校验复用 `is_fitness_plan_owner()`。不得把看板数据提交进仓库或写进模板：仓库是公开的。
- 上传方 quant-lab 只持有发布密钥，只能调用 `publish_quant_dashboard()` 追加快照；数据库只存该密钥的 SHA-256 摘要。不得给上传方 `service_role` key 或所有者会话。
- 逻辑在 `assets/js/quant-core.js`（纯函数）和 `assets/js/quant-app.js`（页面），样式在 `assets/css/quant.css`，测试在 `tests/quant-dashboard.test.js`；上传内容写入页面时一律用 `textContent`，不用 `innerHTML` 拼接。
- 图表的两种系列色（策略、基准）与 Plan 图表的前两色一致，已在两种主题的页面背景上验证；新增系列前先重新验证配色。

## 提交前强制检查

任何涉及 `_posts/`、`_drafts/`、`assets/posts/`、课程页、文章布局或站点样式的提交，在 commit 前必须依次完成：

1. 阅读完整 diff，确认只包含本次任务范围。
2. 运行格式检查：

   ```bash
   docker compose run --rm site bundle exec ruby scripts/check_blog_format.rb
   ```

3. 修正检查器报告的所有问题，然后重复运行直到通过。不得通过删除规则、降低检查强度或增加忽略项绕过内容问题。
4. 运行生产式构建：

   ```bash
   docker compose run --rm site bundle exec jekyll build --trace
   ```

5. 运行 `git diff --check`。
6. 检查受影响的 `_site` 页面：本地链接、图片和标题锚点必须有效；含公式页面不得出现 MathJax 错误或未解析引用；表格、列表必须按预期渲染（不出现原始 `|` 文本）；文章目录必须可点击，移动端必须可折叠。
7. 如果修改了格式基线，必须在同一提交中更新本文件、检查器排版合约和必要的模板/CSS。
8. 只有所有检查通过后才能 `git add` 和 `git commit`。检查失败时，agent 必须先修正，不得把问题留给用户。

涉及 `plan/`、`quant/`、`assets/js/plan-*.js`、`assets/js/quant-*.js`、`assets/css/plan*.css`、`assets/css/quant.css` 或 `tests/` 的提交，还必须运行并通过：

```bash
npm ci
npm test
```

以上检查同样由 `.github/workflows/ci.yml` 在每次 push 和 pull request 时执行；CI 失败的提交不得留在 `main` 上。
