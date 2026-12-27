<div align="center">

# Daily Ledger for Orca

[简体中文](./README.md) | **English**

[![Orca Plugin](https://img.shields.io/badge/Orca-Plugin_v0.3.1-0ea5e9?style=flat-square)](https://github.com/Drumondxia/orca-daily-ledger)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](./LICENSE)
[![Local-Only & Zero Telemetry](https://img.shields.io/badge/Privacy-Local--Only_%26_Zero_Telemetry-8b5cf6?style=flat-square)](#privacy--read-only-security-architecture)
[![Platform](https://img.shields.io/badge/Platform-Windows_%26_macOS-64748b?style=flat-square)](#installation)

**A strictly read-only, zero-token daily decision, task progress, deliverable launcher, and satisfaction ledger panel for Orca multi-bot workflows.**

</div>

---

## Why Daily Ledger for Orca?

If you run multiple resident Bots and background Workers across **Orca Desktop, Orca Mobile, and WeChat ClawBot**, four friction points show up fast:

1. **Fragmented multi-channel directives**: Quick requests sent from mobile or WeChat scatter across sessions and are easy to lose track of by end of day.
2. **Background coordination noise**: Bot-to-bot mail and dispatched Worker wakeups easily account for 60%+ of daily activity, burying your real instructions and decisions.
3. **Opaque in-progress tasks**: Without opening multiple threads, it is hard to tell what stage a complex task has reached, how much remains, or whether it is waiting on your approval.
4. **Scattered deliverables**: Preview URLs, GitHub PRs, HTML reports, documents, images, and output folders get buried inside long event logs and sub-items instead of being one click away.

**Daily Ledger for Orca** solves all four **100% locally and read-only**, turning your local Orca SQLite databases and chief assistant `MEMORY.md` into a high-signal right-sidebar command center—with **zero LLM token usage**.

---

## Key Features

### 1. Focused "Today's Tasks" + Objective Progress Bars & Stage-Estimated ETA

![Today's Tasks home view with live progress bars and stage ETAs](docs/assets/01-home-progress.png)

- **High-signal task focus**: Surfaces formal Orca items plus genuine unfiled leads by default (stripping trivial acknowledgements like "OK / thanks" and forwarded bot echoes), folds specialist sub-items cleanly on demand, and lets you switch to the full 3-channel conversation stream anytime.
- **Objective milestone progress & non-negative ETA**: Read-only aggregation across `bot-items.sqlite` (main items + linked specialist sub-items) and `orchestration.db` (real Worker dispatch states, degrading gracefully if absent) derives monotonic progress milestones (`10%` planned → `20%` created → `38–40%` dispatched → dynamic sub-unit ratio → `68–78%` draft/review → `82–84%` polish → `92%` needs you → `100%` done).
- **Honest ETA estimates**: Estimates remaining time and expected completion clock (`Asia/Shanghai`) from remaining progress and difficulty baselines. Over-budget tasks honestly show a closing-stage indicator, and blocked tasks show waiting-for-reply—**never negative countdowns**.
- **Anti-misclick primary actions**: Removes the green completion button from primary rows of `working` / `waiting` / `planned` cards to prevent accidental sign-offs (keeping an unobtrusive early-close action inside the details drawer), while keeping green completion/rating buttons on `done` (awaiting rating), `needs_you`, and unfiled leads.
- **Zero-token local Deadline & Difficulty engine**: Extracts explicit time phrases and estimates `⚡ Simple / 🔧 Medium / 🔥 Complex` ratings locally in milliseconds. Click any chip to edit the deadline, recalibrate difficulty, or reset back to auto.

### 2. One-Click Deliverables & Progress Details Drawer

![Deliverables and progress details drawer with safe open and reveal buttons](docs/assets/02-deliverables-drawer.png)

- **Multi-source read-only deliverable mining**: Automatically scans `close_note`, `done_means`, `item_links`, `item_events` (including image attachments and `@attachment` refs), and `orchestration.db` conclusions; dynamically resolves workspace-relative paths while filtering `.system_generated`, `scratch`, `acp-temp`, and `node_modules` noise.
- **Value-first ranking & live existence checks**: Ranks deliverables by `🌐 Websites / Local Servers / GitHub PRs → 📊 HTML Reports → 📄 Documents → 🖼️ Images → 📁 Folders` (demoting closed temporary ports and external reference links), and gracefully marks moved local paths.
- **Instant open & reveal**: Single-deliverable cards expose a direct one-click launcher right on the card (`🌐 Open Website` / `📊 Open Report` / `📄 View File` / etc.); multi-deliverable cards open a structured details drawer with an ID-stripped delivery summary plus **Open** and **Reveal in Folder** actions.

### 3. Satisfaction Rating Loop + Idempotent Google Calendar Guardrails

![Satisfaction rating drawer and inline Google Calendar bulk push confirmation guardrail](docs/assets/03-rating-calendar.png)

- **Closed-loop quality scoring**: Completing or reviewing an item opens an inline rating drawer with `100 / 90 / 80 / 60 / 50` quick-score presets, custom `0–100` integer input, and an optional comment—persisted in private plugin storage with edit & undo support.
- **Guarded, idempotent Google Calendar sync**:
  - Bulk pushing today's unfinished formal items **always opens an inline preview confirmation bar first** (hard cap of `15` items per batch);
  - Persists each `eventRef` incrementally right after creation/update and always passes `--tz Asia/Shanghai`, preventing duplicate events on retries or restarts;
  - Updating a synced task's deadline or completing it with a score updates the existing calendar event in place (e.g. `✅ [90分] ...`);
  - Auto-sync is **OFF by default**, and when enabled only syncs newly created same-day formal items—never backfilling historical tasks.

### 4. Panoramic Analytics Charts & Decision Ledger

![Analytics tab showing satisfaction breakdown, hourly 3-channel chart, bot workload, and 4-layer denoising funnel](docs/assets/04-analytics-charts.png)

- **Overview Analytics Tab**: Tracks average satisfaction, per-Bot average score bars, automatic low-score (`≤ 70`) improvement alerts, a 24-hour stacked 3-channel activity chart (Desktop / WeChat / Mobile), per-Bot workload & completion progress, and a 4-layer denoising funnel (`Raw Wakeups → Owner Messages → Tracked Tasks → Decisions & Rules`).
- **Decisions & Rules Tab**: Dynamically discovers your primary chief assistant Bot's `MEMORY.md` for daily long-term rules, aggregates owner actions and `Needs you` decision events from `bot-items.sqlite`, and provides a channel-filterable chronological timeline.
- **380px Narrow Sidebar & Dual-Theme Ready**: Engineered for Orca's right sidebar (`360–420px`) with zero horizontal overflow, full-width task titles, and isolated `--dl-*` CSS variables that follow Orca's dark and light themes seamlessly.

---

## Installation

### Option 1: Orca Community Plugin Marketplace (Recommended, once listed)

Open **Plugins** in Orca Desktop, search for **"Daily Ledger"** or **"每日决策战报"**, review the requested capabilities, and click Install.

### Option 2: Orca CLI One-Line Install

```bash
orca plugin install Drumondxia/orca-daily-ledger
```

> Because this plugin runs as a `trusted-worker`, Orca CLI prints its capability summary and approval fingerprint (`<fingerprint>`). Review it and re-run with `--approve <fingerprint>` to enable.

### Option 3: Clone & Validate Locally

```bash
git clone https://github.com/Drumondxia/orca-daily-ledger.git
cd orca-daily-ledger

# Read-only manifest validation, static check, and full unit test suite
orca plugin validate .
orca plugin check .
orca plugin test .

# Install from local directory (review fingerprint, then approve)
orca plugin install .
```

---

## Privacy & Read-Only Security Architecture

Built from day one around **Local-First** and **Least-Privilege** principles:

| Security Layer | Guarantee |
| :--- | :--- |
| **Strict Read-Only SQLite** | All queries against `agent-session-domain.db`, `bot-items.sqlite`, and `orchestration.db` open SQLite with URI `mode=ro` + `readOnly: true` + busy timeout (verified by unit tests that reject write statements). Native Orca databases are never modified or locked. |
| **Minimal Capability** | `orca-plugin.json` requests only `storage:own` (plugin-private storage) for your ratings, manual deadline/difficulty overrides, and calendar sync mappings. |
| **Zero Telemetry & Zero Network Calls** | The plugin makes no outbound HTTP/HTTPS requests and collects zero telemetry. Google Calendar sync runs only on explicit user action via argument-array `execFile` calls to local `orca calendar` (zero shell concatenation), redacting phone numbers, IDs, emails, API tokens/keys, and local user paths before pushing. |
| **Safe Deliverable Allowlist** | `ledger.openDeliverable` runs on an isolated non-blocking channel: `website` strictly allows clean `http:`/`https:` URLs (blocking `javascript:`/`file:`/`data:` and control chars); local files only open directly if their extension is on the strict safe document/media allowlist (`.html/.md/.txt/.pdf/.docx/.xlsx/.pptx/.csv/.png/.jpg/.webp/.svg/.gif`, etc.). **All scripts, executables (`.exe/.bat/.cmd/.ps1/.vbs/.js/.sh/.py/.dll`), and non-allowlisted files are unconditionally downgraded to Reveal in Explorer/Finder.** On Windows, NTFS ADS (`::$DATA`) and trailing dot/space bypasses are strictly blocked, and spaces/commas/Unicode paths are passed without shell concatenation. |
| **Non-Disruptive Live Refresh** | Background SQLite WAL updates never wipe an open rating/deadline editor or details drawer; instead a subtle `● New Activity` pill appears until you finish editing. |

---

## Usage Guide

### Status Bar & Commands

Once enabled, Orca's bottom status bar shows a live badge summarizing today's pending work and unrated deliveries, and two commands are registered:
- **Open or toggle right sidebar** (`open-panel`)
- **Refresh Daily Ledger immediately** (`refresh`)

### Optional Google Calendar Setup

Calendar sync uses Orca's built-in `orca calendar` CLI:
1. Connect your Google Calendar account in Orca and verify `orca calendar --help` works in your terminal.
2. Push single tasks via the card button or batch-push today's unfinished formal items via the confirmation bar.
3. If you don't use Google Calendar, **100% of all other features work completely offline**.

### Local Development & Verification

No external `npm install` is required—tests run directly via Orca CLI using Node.js built-in `node:sqlite` and `orca/testing`:

```bash
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect . --json
orca plugin release-entry .
```

---

## FAQ

<details>
<summary><strong>1. Why does the plugin use <code>trusted-worker</code>? Can it modify my Orca databases?</strong></summary>

The worker reads local Orca SQLite files (`agent-session-domain.db`, `bot-items.sqlite`, `orchestration.db`) and `~/.orca/bots/*/MEMORY.md` to build the daily ledger, and launches local deliverables on click. All database reads strictly enforce SQLite `mode=ro` + `readOnly: true`, so Orca's native databases are never written to.

</details>

<details>
<summary><strong>2. What if <code>orchestration.db</code> or <code>MEMORY.md</code> does not exist on my machine?</strong></summary>

Every optional data source (`orchestration.db`, `item_links`, `done_means`, `close_note`, `MEMORY.md`) degrades gracefully without crashing or blocking the panel.

</details>

<details>
<summary><strong>3. Does the progress/ETA or deadline/difficulty engine spend LLM tokens?</strong></summary>

**No—zero tokens.** All difficulty classifications, deadline phrase parsing, progress milestone derivation, and deliverable extraction run 100% locally using deterministic TypeScript rules.

</details>

<details>
<summary><strong>4. Can I override the Orca data directory or CLI binary path?</strong></summary>

Yes. Standard paths on Windows, macOS, and Linux are detected automatically, and can be overridden with `ORCA_USER_DATA_PATH`, `ORCA_BOTS_DIR`, and `ORCA_CLI_COMMAND`.

</details>

---

## Roadmap

- [x] **v0.1.0**: Read-only multi-channel collector, 4-layer denoising funnel, baseline ledger & status bar badge
- [x] **v0.2.0 – v0.2.1**: Task-first UI, zero-token deadline/difficulty analyzer, 100–50 satisfaction loop, guarded idempotent Google Calendar sync, 380px narrow sidebar responsiveness
- [x] **v0.3.0**: Objective progress bars & stage ETAs, multi-source deliverable mining & allowlisted safe launcher drawer, dynamic cross-project conflict veto
- [x] **v0.3.1**: Align plugin display name with Orca community catalog naming rules (`Daily Ledger for Orca`) and update release docs
- [ ] **v0.4.0 (Planned)**: Full English/Chinese UI localization & configurable local timezone
- [ ] **v0.5.0 (Planned)**: Weekly/monthly retrospective rollups & one-click Markdown export

---

## Contributing & License

Issues and Pull Requests are very welcome! Before opening a PR, please ensure all local checks pass:

```bash
orca plugin validate . && orca plugin check . && orca plugin test .
```

Released under the [MIT License](./LICENSE).
