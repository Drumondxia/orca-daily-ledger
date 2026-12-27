<div align="center">

# 每日决策战报 · Daily Ledger for Orca

**简体中文** | [English](./README.en.md)

[![Orca Plugin](https://img.shields.io/badge/Orca-Plugin_v0.3.1-0ea5e9?style=flat-square)](https://github.com/Drumondxia/orca-daily-ledger)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](./LICENSE)
[![Local-Only & Zero Telemetry](https://img.shields.io/badge/Privacy-Local--Only_%26_Zero_Telemetry-8b5cf6?style=flat-square)](#隐私与只读安全架构)
[![Platform](https://img.shields.io/badge/Platform-Windows_%26_macOS-64748b?style=flat-square)](#安装方式)

**面向 Orca 多 Bot 重度用户的严格只读「每日任务进度、成果直达与决策满意度」右侧栏战报看板。**

</div>

---

## 为什么做这个插件？

当你每天在 **Orca 电脑端、Orca 手机端、微信 ClawBot** 之间同时调度多位常驻 Bot 和后台 Worker 时，很快会撞上 4 个真实痛点：

1. **三端指令分散难追踪**：早晨在微信顺手交代的事项、午间手机端追问的进度、晚上电脑端开的工程会话散落各处，复盘时极易遗忘。
2. **后台互调噪音淹没真指令**：Bot 间 Agent Mail 与 Worker 派单动辄占全天唤醒次数的 60%+，真正由你亲自下达的指令与拍板被埋在海量系统事件里。
3. **推进中任务像黑盒**：派出去的复杂任务到底跑到哪一步了、大概还要多久能交付、是不是在等自己拍板，每次都要点进多个会话逐条翻记录。
4. **验收成果散落各处**：本地预览端口、GitHub PR、HTML 报告、成品文档、截图与输出目录埋在长长的对话和子单评论里，想一键打开验收或定位文件夹非常费劲。

**Daily Ledger for Orca** 以 **100% 本地只读、零 Token 消耗** 的方式，将本机 Orca 会话库、事项库、编排调度库与主控 Bot 长期记忆自动聚合为一页高信噪比的「每日决策战报」。

---

## 核心功能一览

### 1. 首屏「今日任务」+ 推进中实时进度条与预计完成时间（ETA）

![首屏今日任务与推进中进度条](docs/assets/01-home-progress.png)

- **高信噪比默认聚焦**：默认仅展示正式 Orca 事项单与少量真正未立项的有效线索（自动剥离「好的 / 收到 / OK」等寒暄及 AI 回文引用），专职 Bot 派生子单支持一键折叠或展开，并可按需切换「全部三端对话」。
- **客观阶段进度条与非负 ETA**：只读结合 `bot-items.sqlite`（主单 + 关联专职子单事件轨迹）与 `orchestration.db`（Worker dispatch 真实状态，缺库/缺表优雅降级），按客观里程碑推进进度（立项 `10%` → 建单 `20%` → 派单开工 `38–40%` → 多子单完成比动态推进 → 首版/盲审 `68–78%` → 返修收尾 `82–84%` → 待你拍板 `92%` → 完工 `100%`）。
- **诚实估算，绝不制造假焦虑**：结合剩余进度与难易度基准耗时计算北京时间（`Asia/Shanghai`）预计完成时刻（标注「阶段估算」）；超出基准耗时诚实展示「收尾阶段 · 随时可交付」，等待外部或主人回复诚实展示「等待外部/主人回复」，**绝不出现负分钟倒计时**。
- **防误点完成设计**：`推进中 / 等待中 / 计划中` 卡片主操作行主动隐藏绿色「✓ 完成」按钮，仅在 `已完工·待评`、`待你拍板` 与未立项线索卡片保留绿色验收入口；若确需提前结项，可在详情抽屉底部使用低干扰的「提前手动结项并评分」。
- **本地零 Token 智能 Deadline 与难易度评估**：基于中文时间短语（如「立刻 / 今晚 / 明早 / 下周一 / 17点前」）与关键词/Worker 协同信号在本地毫秒级推导建议截止时间与 `⚡ 简单 / 🔧 中等 / 🔥 复杂` 评级；点击标签即可内联改期、校准难易度或一键「↺ 恢复自动」。

### 2. 一键直达「我的成果」与进展详情抽屉

![展开成果与进展详情抽屉](docs/assets/02-deliverables-drawer.png)

- **多源只读自动挖掘**：综合扫描主单与关联专职子单的 `close_note`、`done_means`、`item_links`、`item_events`（含图片附件与 `@attachment`）以及 `orchestration.db` 结论，结合已知工作区动态解析相对路径，自动过滤 `.system_generated`、`scratch`、`acp-temp`、`node_modules` 等过程噪音。
- **按价值自动排序与去重**：按 `🌐 网站/本地服务/GitHub PR → 📊 HTML 报告 → 📄 成品文档 → 🖼️ 图片 → 📁 目录` 排序（已关闭临时端口与外部参考链接自动降权），并实时校验本地文件存在性（已移动路径友好灰显标「路径已移动」）。
- **单成果直达 / 多成果抽屉**：仅 1 项可用成果时主行直接显示 `🌐 打开网站` / `📊 打开报告` / `📄 看成果` / `🖼️ 看图` / `📁 开目录` 一键直达；多项成果时点击 `📂 成果 (N)` 或任务标题展开详情抽屉，查看剥离内部编号的交付摘要，支持一键打开或在文件管理器中高亮「定位文件夹」。

### 3. 满意度评分闭环 + Google 日历幂等推送护栏

![满意度评分面板与 Google 日历二次确认推送护栏](docs/assets/03-rating-calendar.png)

- **验收即评分，形成质量闭环**：点击「✓ 完成 / ✓ 验收评分」展开内联评分面板，支持 `100 / 90 / 80 / 60 / 50` 快捷打分、自定义 `0–100` 整数分与一句话点评，持久化保存在插件私有存储中，支持随时「改分」或「撤销」。
- **Google 日历安全护栏与幂等防重**：
  - 点击「📅 推送当日待办至日历」**不会直接写入**，而是先展开内联二次确认条预览本次待 `[新建]` / `[更新]` 清单（仅限当日未完结正式事项单，单次硬上限 `15` 条）；
  - 每次创建/更新严格强制 `--tz Asia/Shanghai`，按 `eventRef` 逐条增量落盘，重复点击幂等跳过、绝不重复刷屏；
  - 事项完成评分或改期后，若已同步过日历会自动原地更新标题（如 `✅ [90分] ...`）与时间；
  - 「自动同步新 Deadline」**默认关闭**，手动开启后也仅针对开启后新产生的当日正式事项生效，绝不回刷历史任务。

### 4. 全景图表与决策铁律回溯

![全景图表：满意度统计、三端对话节奏、Bot 分工与四层去噪漏斗](docs/assets/04-analytics-charts.png)

- **Tab 2 全景图表**：实时呈现平均满意度、按 Bot 满意度均分排行、`≤ 70` 分低分改进项自动提醒、全天分时段三端（电脑 / 微信 / 手机）堆叠柱状图、各常驻 Bot 任务承接量与闭环进度条，以及从「全系统原始唤醒 → 真实主人对话 → 任务单 → 决策与铁律」的四层去噪漏斗。
- **Tab 3 决策与铁律**：自动动态发现主控 Bot 的 `MEMORY.md` 提取当日新增长期铁律，汇总 `bot-items.sqlite` 中的主人拍板与 `Needs you` 决策点，并按时间顺序提供可按通道筛选的三端对话时间线。
- **380px 窄栏自适应 & 深浅双主题**：针对 Orca 右侧栏（`360–420px`）专项排版，标题独占 100% 宽度零竖排挤压，全部 CSS 变量严格使用 `--dl-*` 前缀，无缝跟随 Orca 深色与浅色主题。

---

## 安装方式

### 方式 1：Orca 社区插件市场一键安装（推荐，上架后可用）

在 Orca 桌面端打开 **插件市场（Plugins）**，搜索 **「每日决策战报」** 或 **「Daily Ledger」**，核对权限提示后点击安装启用。

### 方式 2：Orca 命令行一键安装

```bash
orca plugin install Drumondxia/orca-daily-ledger
```

> 首次安装 `trusted-worker` 插件时，Orca CLI 会展示插件声明的能力与审批指纹（`<fingerprint>`），核对无误后按提示追加 `--approve <fingerprint>` 即可启用。

### 方式 3：克隆源码本地校验与安装

```bash
git clone https://github.com/Drumondxia/orca-daily-ledger.git
cd orca-daily-ledger

# 只读校验 manifest、静态检查与全部单元测试
orca plugin validate .
orca plugin check .
orca plugin test .

# 安装本地插件目录（先查看权限与审批指纹，再按提示 --approve 启用）
orca plugin install .
```

---

## 隐私与只读安全架构

本插件从第一行代码即遵循 **Local-First（本地优先）** 与 **最小权限** 原则：

| 安全维度 | 具体实现保障 |
| :--- | :--- |
| **原生库严格只读** | 访问 `agent-session-domain.db`、`bot-items.sqlite`、`orchestration.db` 全部通过 SQLite URI `mode=ro` + `readOnly: true` + 忙等待超时容错（并由单测验证拒绝任何 `DELETE`/写入语句），绝不修改或锁住 Orca 原生数据库。 |
| **最小能力声明** | `orca-plugin.json` 仅声明 `storage:own`（插件私有存储），仅用于保存你自己的评分、改期、难易度覆盖与日历同步映射记录。 |
| **零外网请求 & 零遥测** | 插件自身不发起任何第三方 HTTP/HTTPS 请求，不收集、不上传任何使用日志或聊天内容。仅当你主动点击 Google 日历同步时，通过参数数组调用本机 `orca calendar` CLI（零 shell 拼接），且推送前自动脱敏手机号、身份证号、邮箱、Token/密钥与本机用户路径。 |
| **成果安全打开白名单** | `ledger.openDeliverable` 走独立非阻塞通道：`website` 仅放行干净的 `http:`/`https:` 协议（拒绝 `javascript:`/`file:`/`data:` 及控制字符）；本地文件仅允许安全文档与媒体白名单扩展名（`.html/.md/.txt/.pdf/.docx/.xlsx/.pptx/.csv/.png/.jpg/.webp/.svg/.gif` 等）直接打开，**所有 `.exe/.bat/.cmd/.ps1/.vbs/.js/.sh/.py/.dll` 等脚本、可执行文件及非白名单文件强制降级为文件管理器高亮定位（`reveal`）**；Windows 下额外拦截 NTFS ADS（`::$DATA`）与尾随空格/点绕过，并零 shell 拼接安全处理中文、空格与逗号路径。 |
| **后台刷新不打断输入** | 当你正在打分、改期或查看详情抽屉时，后台数据库 WAL 变更不会强行重绘表单，而是亮起顶部轻量胶囊 `● 有新动态`，待你提交或关闭抽屉后再平滑刷新。 |

---

## 操作指南

### 底栏状态栏与快捷命令

安装启用后，Orca 桌面端右下角状态栏会自动显示实时徽章：
- `战报 · 待处理 N`（有推进中/待办事项）
- `战报 · 待评价 M`（待办已清零，仍有已完工事项待打分）
- `今日已清零`（全部推进中与待评价已清零）

同时注册 2 个命令（可通过命令面板调用）：
- **每日决策战报：打开或收起右侧栏**（`open-panel`）
- **每日决策战报：立即刷新**（`refresh`）

### 使用 Google 日历同步的前置步骤

日历推送功能依赖本机已配置好 Orca 内置的 `orca calendar` 集成：
1. 在 Orca 中完成 Google Calendar 账号授权，并确认终端运行 `orca calendar --help` 正常可用；
2. 在战报面板中点击单条卡片的 `📅 推日历`，或点击顶部 `📅 推送当日待办至日历` 预览确认后批量幂等推送；
3. 若本机未连接 Google 日历，插件的其余所有功能（任务进度、成果直达、智能评估、满意度统计、全景图表与决策铁律）均可 **100% 离线正常使用**。

### 本地离线开发与校验

本仓库无需额外 `npm install` 即可直接通过 Orca CLI 校验与运行全套测试（基于 Node.js 原生 `node:sqlite` 与 `orca/testing`）：

```bash
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect . --json
orca plugin release-entry .
```

---

## 常见问题（FAQ）

<details>
<summary><strong>1. 插件为什么声明为 <code>trusted-worker</code>？会修改我的 Orca 数据吗？</strong></summary>

因为插件需要只读访问本机 Orca 用户数据目录下的 SQLite 数据库（`agent-session-domain.db`、`bot-items.sqlite`、`orchestration.db`）和 `~/.orca/bots` 下的 `bot.json` / `MEMORY.md`，并在你点击成果时调用系统默认应用或文件管理器打开本地文件，这类只读文件系统能力需要 `trusted-worker` 执行模式。所有 SQLite 查询均强制 `mode=ro` + `readOnly: true`，绝不写入 Orca 原生库。

</details>

<details>
<summary><strong>2. 如果本机没有 <code>orchestration.db</code> 或某些表结构不同，会报错崩溃吗？</strong></summary>

不会。`orchestration.db`、`item_links`、`done_means`、`close_note` 与 `MEMORY.md` 均采用优雅降级读取策略：缺失或格式不符时自动跳过并平稳展示已有数据，不会导致面板白屏。

</details>

<details>
<summary><strong>3. 「推进中」任务的进度百分比和 ETA 是怎么算出来的？消耗大模型 Token 吗？</strong></summary>

**完全零 Token 消耗。** 进度百分比严格根据本机数据库中的客观事件轨迹（建单、派单、子单/Worker 完成比例、首版/盲审/返修事件、`needs_you`、`done`）单调推导；ETA 结合剩余进度与难易度基准耗时计算，超期后诚实显示「收尾阶段 · 随时可交付」，绝不捏造倒计时。

</details>

<details>
<summary><strong>4. 为什么我的「全部三端对话」条数比「今日任务」多？</strong></summary>

这是刻意设计的降噪分层：「今日任务」聚焦正式立项的 Orca 事项单以及无事项单会话中的有效未立项线索；同会话中的追问、简短回复（「好的 / 收到」）和 AI 回文引用保留在「全部三端对话」与 Tab 3 时间线中，避免刷爆你的待办列表。

</details>

<details>
<summary><strong>5. 如何自定义本机 Orca 数据目录或 CLI 路径？</strong></summary>

插件默认自动适配 Windows（`%APPDATA%\orca`）、macOS（`~/Library/Application Support/orca`）与 Linux（`~/.config/orca`）。如有特殊目录需求，可通过环境变量 `ORCA_USER_DATA_PATH`、`ORCA_BOTS_DIR` 与 `ORCA_CLI_COMMAND` 覆盖。

</details>

---

## 路线图（Roadmap）

- [x] **v0.1.0**：严格只读三端数据采集、四层去噪漏斗、基础战报与状态栏徽章
- [x] **v0.2.0 – v0.2.1**：首屏任务优先架构、本地零 Token 智能 Deadline/难易度评估、100–50 分满意度闭环、Google 日历二次确认幂等同步、380px 窄栏自适应
- [x] **v0.3.0**：推进中客观进度条与北京时间 ETA、多源只读成果挖掘与安全白名单打开抽屉、动态跨项目冲突否决
- [x] **v0.3.1**：适配 Orca 社区插件市场命名规范（`Daily Ledger for Orca`）并同步版本与发布文档
- [ ] **v0.4.0（规划中）**：面板中英文 UI 国际化和可配置本地时区支持
- [ ] **v0.5.0（规划中）**：周报 / 月报维度聚合复盘与 Markdown 一键导出

---

## 贡献与开源许可

欢迎通过 [Issues](https://github.com/Drumondxia/orca-daily-ledger/issues) 反馈 Bug 或提出功能建议，也欢迎提交 Pull Request！提交前请确保本地通过以下全部校验：

```bash
orca plugin validate . && orca plugin check . && orca plugin test .
```

本项目基于 [MIT License](./LICENSE) 开源。
