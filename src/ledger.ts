import { existsSync, readdirSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import {
  analyzeDeadline,
  analyzeDifficulty,
  analyzeProgressAndEta,
  cleanTextForAnalysis,
  formatShanghaiDate,
  fromShanghaiParts,
  isBotEchoMessage,
  isSubstantiveCommand,
  isUnfiledLeadCandidate,
  parseShanghaiDateTime,
  toShanghaiParts
} from './analyzer.ts'
import { buildCalendarEventBody, buildExpectedCalendarTitle } from './calendar.ts'
import {
  extractWorkspacePath,
  mineDeliverables,
  stripInternalIdsFromSummary,
  type DeliverableTextSource
} from './deliverables.ts'
import { resolveLocalDataPaths, type LocalDataPaths } from './paths.ts'
import type {
  BotSatisfaction,
  BotWorkload,
  CalendarSyncStore,
  Channel,
  ConfirmEntry,
  ConfirmStore,
  DailyLedgerSnapshot,
  DecisionEvent,
  DifficultyLevel,
  HourlyPoint,
  LedgerSettings,
  LowScoreItem,
  RuleItem,
  SatisfactionStats,
  TaskOverrideStore,
  TimelineMessage
} from './protocol.ts'
import { queryReadOnlyBatch } from './sqlite.ts'

export type CollectOptions = {
  date?: string
  now?: number
  asOfMs?: number
  paths?: Partial<LocalDataPaths>
  confirmStore?: ConfirmStore
  overrideStore?: TaskOverrideStore
  calendarStore?: CalendarSyncStore
  settings?: Partial<LedgerSettings>
}

const CHANNEL_LABELS: Record<Channel, string> = {
  pc: 'Orca 电脑端',
  wx: '微信 ClawBot',
  mb: 'Orca 手机端'
}

const STATUS_LABELS: Record<string, string> = {
  done: '已归档',
  needs_you: '待你拍板',
  working: '推进中',
  waiting: '等待中',
  planned: '计划中',
  canceled: '已取消',
  wx_direct: '未立项线索',
  pc_command: '未立项线索',
  mb_command: '未立项线索',
  chat_turn: '三端对话',
  chat_ack: '简短回复',
  bot_echo: 'AI回文引用'
}

const WX_DATE_RE = /[（(](\d{4}\/\d{2}\/\d{2})\s+(\d{2}):(\d{2}):(\d{2})[）)]/
const WORKER_PROMPT_MARKER = 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker'
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const VALID_DIFFICULTIES = new Set<DifficultyLevel>(['simple', 'medium', 'complex'])
const BOT_DIR_FROM_PATH_RE = /[\\/]\.orca[\\/]bots[\\/]([^\\/]+)(?:[\\/]|$)/i
const CHIEF_BOT_NAME_RE = /首席助理|主控助理|chief\s*assistant|main\s*assistant/i

export function isValidDateKey(dateStr: string): boolean {
  if (!DATE_KEY_RE.test(dateStr)) return false
  const [y, m, d] = dateStr.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const ms = fromShanghaiParts(y, m, d, 0, 0, 0)
  const check = toShanghaiParts(ms)
  return check.year === y && check.month === m && check.day === d
}

export function formatLocalDate(ts: number): string {
  return formatShanghaiDate(ts)
}

export function formatLocalTime(ts: number): string {
  const p = toShanghaiParts(ts)
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

export function formatTimeForView(ts: number, viewDate: string): string {
  const d = formatLocalDate(ts)
  const hhmm = formatLocalTime(ts)
  if (d === viewDate) return hhmm
  const p = toShanghaiParts(ts)
  return `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${hhmm}`
}

export function parseLocalDateBounds(
  dateStr: string,
  fallbackNow = Date.now()
): {
  date: string
  startMs: number
  endMs: number
  slashPrefix: string
} {
  const safe = isValidDateKey(dateStr) ? dateStr : formatLocalDate(fallbackNow)
  const [y, m, d] = safe.split('-').map(Number)
  const startMs = fromShanghaiParts(y, m, d, 0, 0, 0)
  const endMs = fromShanghaiParts(y, m, d + 1, 0, 0, 0)
  return {
    date: safe,
    startMs,
    endMs,
    slashPrefix: safe.replaceAll('-', '/')
  }
}

export function recentLocalDates(todayStr: string, count = 14): string[] {
  const { date } = parseLocalDateBounds(todayStr)
  const [y, m, d] = date.split('-').map(Number)
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    out.push(formatLocalDate(fromShanghaiParts(y, m, d - i, 0, 0, 0)))
  }
  return out
}

export function extractBodyText(body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  const obj = body as Record<string, unknown>
  if (typeof obj.text === 'string' && obj.text.length > 0) return obj.text
  if (Array.isArray(obj.blocks)) {
    const parts: string[] = []
    for (const block of obj.blocks) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>
        if (typeof b.text === 'string') parts.push(b.text)
        else if (typeof b.content === 'string') parts.push(b.content)
        else if (typeof b.markdown === 'string') parts.push(b.markdown)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof obj.prompt === 'string') return obj.prompt
  if (typeof obj.content === 'string') return obj.content
  return ''
}

export function extractWeChatMessageBody(rawText: string): string {
  const lines = rawText.split(/\r?\n/)
  const headerIdx = lines.findIndex((line) => line.includes('📱 **微信消息**'))
  const bodyLines: string[] = []
  const startIdx = headerIdx >= 0 ? headerIdx + 1 : 0
  for (let i = startIdx; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (
      trimmed === '---' ||
      trimmed.startsWith('_说明：') ||
      trimmed.startsWith('[Payload') ||
      trimmed.startsWith('[Reply') ||
      trimmed.startsWith('────') ||
      trimmed.startsWith('[Agent mail')
    ) {
      break
    }
    if (trimmed.length > 0) {
      bodyLines.push(trimmed)
    }
  }
  return bodyLines.join(' ').replace(/\s+/g, ' ').trim()
}

export function firstLineSummary(text: string, maxLen = 110): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  const compact = firstLine.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return compact.slice(0, Math.max(1, maxLen - 1)) + '…'
}

export function isSubstantiveWeChatDirective(body: string): boolean {
  return isSubstantiveCommand(body)
}

export function parseMemoryRules(
  content: string,
  date: string,
  source = 'MEMORY.md'
): RuleItem[] {
  const prefix = `- ${date} `
  const lines = content.split(/\r?\n/)
  const rules: RuleItem[] = []
  let seq = 0

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith(prefix)) continue
    const body = trimmed.slice(prefix.length).trim()
    if (!body) continue
    seq++

    let tag = `长期铁律 #${seq}`
    let text = body

    const boldMatch = /^\*\*([^*]{1,24})\*\*[：:]\s*(.+)$/.exec(body)
    const bracketMatch = /^[【\[]([^】\]]{1,24})[】\]][：:]?\s*(.+)$/.exec(body)
    const colonIdx = body.indexOf('：')

    if (boldMatch) {
      tag = boldMatch[1].trim()
      text = boldMatch[2].trim()
    } else if (bracketMatch) {
      tag = bracketMatch[1].trim()
      text = bracketMatch[2].trim()
    } else if (colonIdx >= 2 && colonIdx <= 16) {
      const candidateTag = body.slice(0, colonIdx).trim()
      const rest = body.slice(colonIdx + 1).trim()
      if (candidateTag && rest && !/[，。；！？]/.test(candidateTag)) {
        tag = candidateTag
        text = rest
      }
    }

    rules.push({
      id: `rule:${date}:${seq}`,
      date,
      tag,
      text,
      source
    })
  }
  return rules
}

export function extractMemoryDates(content: string): string[] {
  const dates = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const m = /^\s*-\s+(\d{4}-\d{2}-\d{2})\s+/.exec(rawLine)
    if (m) dates.add(m[1])
  }
  return [...dates]
}

export type BotRegistry = {
  map: Map<string, string>
  dirToBot: Map<string, { id: string; name: string }>
  chiefBotIds: Set<string>
  chiefBotNames: string[]
  warning?: string
}

export function readBotNameMap(botsDir: string): BotRegistry {
  const map = new Map<string, string>()
  const dirToBot = new Map<string, { id: string; name: string }>()
  const chiefBotIds = new Set<string>()
  const chiefBotNames: string[] = []
  if (!botsDir || !existsSync(botsDir)) {
    return { map, dirToBot, chiefBotIds, chiefBotNames }
  }
  try {
    const entries = readdirSync(botsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const botJsonPath = path.join(botsDir, entry.name, 'bot.json')
      if (!existsSync(botJsonPath)) continue
      try {
        const parsed = JSON.parse(readFileSync(botJsonPath, 'utf8')) as {
          id?: unknown
          name?: unknown
        }
        if (
          typeof parsed.id === 'string' &&
          parsed.id &&
          typeof parsed.name === 'string' &&
          parsed.name.trim()
        ) {
          const name = parsed.name.trim()
          map.set(parsed.id, name)
          dirToBot.set(entry.name.toLowerCase(), { id: parsed.id, name })
          if (CHIEF_BOT_NAME_RE.test(name)) {
            chiefBotIds.add(parsed.id)
            chiefBotNames.push(name)
          }
        }
      } catch {
        /* Skip malformed bot.json gracefully */
      }
    }
    return { map, dirToBot, chiefBotIds, chiefBotNames }
  } catch {
    return {
      map,
      dirToBot,
      chiefBotIds,
      chiefBotNames,
      warning: '无法读取 Bot 名录（~/.orca/bots），已降级显示 Bot ID'
    }
  }
}

export function readRulesForDate(
  memoryPath: string,
  date: string
): {
  rules: RuleItem[]
  dates: string[]
  source: string
  warning?: string
} {
  const sourceLabel = memoryPath
    ? `${path.basename(path.dirname(memoryPath))}/${path.basename(memoryPath)}`
    : 'MEMORY.md'
  if (!memoryPath || !existsSync(memoryPath)) {
    return { rules: [], dates: [], source: sourceLabel }
  }
  try {
    const content = readFileSync(memoryPath, 'utf8')
    return {
      rules: parseMemoryRules(content, date, sourceLabel),
      dates: extractMemoryDates(content),
      source: sourceLabel
    }
  } catch {
    return {
      rules: [],
      dates: [],
      source: sourceLabel,
      warning: '无法读取 MEMORY.md，当日长期铁律暂未加载'
    }
  }
}

function safeJsonParse(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function buildHourlySummary(hourly: readonly HourlyPoint[]): string {
  const total = hourly.reduce((acc, h) => acc + h.total, 0)
  if (total === 0) return '当日暂无三端主人对话记录'

  let morning = 0
  let afternoon = 0
  let evening = 0
  let peak: HourlyPoint | null = null

  for (const h of hourly) {
    const num = Number(h.hour)
    if (num < 13) morning += h.total
    else if (num < 19) afternoon += h.total
    else evening += h.total
    if (!peak || h.total > peak.total) peak = h
  }

  const parts: string[] = []
  if (morning > 0) parts.push(`上午/午间 ${morning} 条`)
  if (afternoon > 0) parts.push(`下午 ${afternoon} 条`)
  if (evening > 0) parts.push(`晚间 ${evening} 条`)
  if (peak && peak.total > 0) {
    parts.push(`峰值 ${peak.hour}:00（${peak.total} 条）`)
  }
  return parts.join(' · ')
}

/**
 * Strict deterministic ranking:
 * needs_you > working > waiting > planned > unfiled leads > done/canceled (awaiting rating) > chat > rated.
 * Unfiled leads / chat turns NEVER jump ahead of formal items because of +2h estimated overdue.
 */
function statusSortRank(entry: ConfirmEntry): number {
  if (entry.confirmed) return 100
  if (entry.kind === 'item') {
    if (entry.status === 'needs_you') return entry.deadline.overdue ? 0 : 1
    if (entry.status === 'working') return entry.deadline.overdue ? 2 : 3
    if (entry.status === 'waiting') return 4
    if (entry.status === 'planned') return 5
    // Done / canceled formal items awaiting owner's rating
    return 20
  }
  if (entry.isUnfiledLead) return 10
  return 80
}

type OwnerSubmissionRecord = {
  channel: Channel
  timestamp: number
}

/**
 * Resolve true origin channel for an Orca item strictly from `journal_submission_attempts`
 * around `itemCreatedAt` (or structured `source.channel` / `source.kind`).
 * NEVER guesses channel by scanning session title text (e.g. "微信" in title).
 */
function resolveItemChannel(
  chatId: string,
  itemCreatedAt: number,
  sourceObj: Record<string, unknown> | null,
  sessionOwnerMessages: ReadonlyMap<string, readonly OwnerSubmissionRecord[]>
): { channel: Channel | 'unknown'; channelLabel: string } {
  const msgs = chatId ? sessionOwnerMessages.get(chatId) : undefined
  if (msgs && msgs.length > 0) {
    // Prefer the latest owner message at or before created_at + 5 min
    let bestBefore: OwnerSubmissionRecord | null = null
    for (const m of msgs) {
      if (m.timestamp <= itemCreatedAt + 5 * 60_000) {
        if (!bestBefore || m.timestamp > bestBefore.timestamp) {
          bestBefore = m
        }
      }
    }
    if (bestBefore) {
      return { channel: bestBefore.channel, channelLabel: CHANNEL_LABELS[bestBefore.channel] }
    }
    // Otherwise pick the closest owner message in that session
    let closest = msgs[0]
    let minDiff = Math.abs(msgs[0].timestamp - itemCreatedAt)
    for (let i = 1; i < msgs.length; i++) {
      const diff = Math.abs(msgs[i].timestamp - itemCreatedAt)
      if (diff < minDiff) {
        minDiff = diff
        closest = msgs[i]
      }
    }
    return { channel: closest.channel, channelLabel: CHANNEL_LABELS[closest.channel] }
  }

  const structuredChannel = sourceObj?.channel
  if (structuredChannel === 'pc' || structuredChannel === 'wx' || structuredChannel === 'mb') {
    return { channel: structuredChannel, channelLabel: CHANNEL_LABELS[structuredChannel] }
  }
  if (sourceObj?.kind === 'home' || sourceObj?.kind === 'chat') {
    return { channel: 'pc', channelLabel: CHANNEL_LABELS.pc }
  }
  return { channel: 'unknown', channelLabel: 'Orca 事项单' }
}

function formatBotLabel(botId: string, botNames: ReadonlyMap<string, string>): string {
  if (!botId) return '未归属会话'
  return botNames.get(botId) ?? (botId.length > 12 ? `Bot ${botId.slice(0, 8)}` : botId)
}

const SUB_MATCH_STOPWORDS_RE =
  /(?:gpt-\d+(?:\.\d+)*|claude|opus|sonnet|codex|astra|gemini|carbon|neon|antigravity|origin\/main|origin|github|main|合入|推送|私有仓|分支|盲审|复审|修复|升级|迭代|测试|验收)/gi

const NON_PROJECT_SLUGS = new Set([
  'utf-8',
  'iso-8601',
  'ci-cd',
  'e2e-test',
  'pre-commit',
  'auto-sync',
  'dark-mode',
  'light-mode',
  'read-only',
  'read-write',
  'open-source',
  'real-time',
  'one-click',
  'sub-item',
  'cross-day',
  'cross-model',
  'multi-agent',
  'multi-bot',
  'non-blocking',
  'zero-token',
  'low-score',
  'high-score',
  'full-width',
  'bar-chart-3',
  'trusted-worker',
  'needs-you',
  'bot-items',
  'agent-session-domain',
  'node-modules',
  'day-unsynced',
  'refresh-token',
  'access-token',
  'id-token',
  'auth-token',
  'border-radius',
  'font-size',
  'line-height',
  'font-weight',
  'font-family',
  'z-index',
  'box-shadow',
  'flex-direction',
  'grid-template',
  'background-color',
  'text-align',
  'max-width',
  'min-width',
  'max-height',
  'min-height',
  'word-break',
  'white-space',
  'overflow-wrap',
  'color-scheme',
  'media-query',
  'focus-visible',
  'rate-limit',
  'source-map',
  'hot-reload',
  'code-split',
  'tree-shake',
  'lazy-load',
  'long-polling',
  'web-socket',
  'event-loop',
  'call-stack',
  'memory-leak',
  'race-condition',
  'dead-lock',
  'zero-downtime',
  'blue-green',
  'canary-release',
  'feature-flag',
  'pull-request',
  'merge-request',
  'cherry-pick',
  'force-push',
  'dry-run',
  'end-to-end',
  'unit-test',
  'smoke-test',
  'load-test',
  'stress-test',
  'blind-audit',
  'single-page',
  'server-side',
  'client-side',
  'full-stack',
  'back-end',
  'front-end',
  'first-class',
  'out-of-box',
  'plug-and-play',
  'drop-in',
  'built-in',
  'opt-in',
  'opt-out',
  'fall-back',
  'roll-back',
  'check-in',
  'check-out',
  'sign-in',
  'sign-out',
  'log-in',
  'log-out',
  'set-up',
  'clean-up',
  'follow-up',
  'add-on',
  'stand-alone',
  'self-hosted',
  'local-first',
  'offline-first',
  'type-safe',
  'thread-safe',
  'null-safe',
  'case-sensitive',
  'case-insensitive',
  'status-bar',
  'side-bar',
  'tool-bar',
  'nav-bar',
  'top-bar',
  'bottom-bar',
  'title-bar',
  'action-bar',
  'progress-bar',
  'search-bar',
  'tab-bar',
  'drop-down',
  'pop-up',
  'pop-over',
  'check-box',
  'text-area',
  'radio-group',
  'date-picker',
  'time-zone',
  'aria-label',
  'data-testid',
  'claude-opus',
  'claude-sonnet',
  'gemini-pro',
  'gemini-flash',
  'codex-astra',
  'gpt-4',
  'gpt-5',
  'origin',
  'main',
  'master',
  'develop',
  'staging',
  'production',
  'demo',
  'test',
  'beta',
  'alpha',
  'draft',
  'true',
  'false',
  'null',
  'undefined',
  'windows',
  'macos',
  'linux',
  'github',
  'gitlab',
  'google',
  'wechat',
  'clawbot',
  'orca',
  'home',
  'chat',
  'docs',
  'file',
  'folder',
  'html',
  'json',
  'yaml',
  'toml',
  'sqlite',
  'worker',
  'plugin',
  'status',
  'update',
  'create',
  'delete',
  'review',
  'audit',
  'appdata',
  'roaming',
  'local',
  'bots',
  'worktrees',
  'projects',
  'workspace',
  'workspaces',
  'repos',
  'desktop',
  'downloads',
  'documents'
])

const NON_REPO_SLASH_PREFIXES = new Set([
  'origin',
  'upstream',
  'feat',
  'feature',
  'fix',
  'bugfix',
  'hotfix',
  'chore',
  'docs',
  'doc',
  'refactor',
  'release',
  'test',
  'tests',
  'ci',
  'build',
  'style',
  'perf',
  'src',
  'dist',
  'assets',
  'http',
  'https',
  'file',
  'app',
  'api',
  'v1',
  'v2',
  'v3',
  'asia',
  'america',
  'europe',
  'africa',
  'pacific',
  'atlantic',
  'etc',
  'utc',
  'gmt',
  'oauth',
  'oauth2',
  'oidc',
  'jwt',
  'sso',
  'saml',
  'rbac',
  'abac',
  'pdf',
  'word',
  'excel',
  'ppt',
  'markdown',
  'html',
  'css',
  'json',
  'yaml',
  'xml',
  'csv',
  'sql',
  'sqlite',
  'ui',
  'ux',
  'pc',
  'mac',
  'win',
  'windows',
  'macos',
  'linux',
  'ios',
  'android',
  'web',
  'mobile',
  'desktop',
  'tcp',
  'udp',
  'ws',
  'wss',
  'grpc',
  'rest',
  'graphql',
  'ssh',
  'tls',
  'ssl',
  'dns',
  'cdn',
  'cpu',
  'gpu',
  'ram',
  'ssd',
  'hdd',
  'io',
  'os',
  'ai',
  'ml',
  'llm',
  'rag',
  'mcp',
  'cli',
  'gui',
  'tui',
  'ide',
  'sdk',
  'rpc',
  'read',
  'write',
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'input',
  'output',
  'true',
  'false',
  'yes',
  'no',
  'on',
  'off',
  'dark',
  'light',
  'open',
  'close',
  'before',
  'after',
  'dev',
  'prod',
  'stage',
  'staging',
  'local',
  'remote',
  'client',
  'server',
  'front',
  'back',
  'frontend',
  'backend',
  'zh',
  'en',
  'cn',
  'us'
])

const FILE_EXT_SUFFIX_RE =
  /\.(?:md|txt|ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|toml|html|htm|css|scss|png|jpe?g|webp|svg|gif|pdf|docx?|xlsx?|pptx?|csv|sqlite|db|exe|bat|cmd|ps1|sh|py|zip|tar|gz|log)$/i

const INTERNAL_ORCA_ID_RE = /^(?:msg|ctx|task)_[a-z0-9]{4,}$/i
const MODEL_SLUG_RE = /^(?:gpt|claude|gemini|llama|qwen|deepseek|mistral|o[134])[-_][a-z0-9.-]+$/i
const DATE_OR_VERSION_SLUG_RE = /^(?:\d{2,4}(?:-\d{1,2})+|\d+(?:\.\d+)+|v\d+(?:[.-]\d+)*)$/i
const GENERIC_BOT_DIR_RE = /^bot-\d+$/i

function normalizeProjectCandidate(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^[@./\\]+|[./\\]+$/g, '')
  if (!cleaned || cleaned.length < 3 || cleaned.length > 48) return null
  if (!/^[a-z][a-z0-9_-]*$/.test(cleaned)) return null
  if (NON_PROJECT_SLUGS.has(cleaned)) return null
  if (GENERIC_BOT_DIR_RE.test(cleaned)) return null
  if (INTERNAL_ORCA_ID_RE.test(cleaned)) return null
  if (MODEL_SLUG_RE.test(cleaned)) return null
  if (DATE_OR_VERSION_SLUG_RE.test(cleaned)) return null
  if (FILE_EXT_SUFFIX_RE.test(cleaned)) return null
  if (cleaned.startsWith('feat-') || cleaned.startsWith('fix-') || cleaned.startsWith('chore-')) {
    return null
  }
  return cleaned
}

const OWNER_REPO_RE = /(?<![A-Za-z0-9_.:/-])([a-zA-Z][a-zA-Z0-9_-]{1,30})\/([a-zA-Z][a-zA-Z0-9._-]{2,40})(?![A-Za-z0-9_./-])/g
const WORKSPACE_DIR_REPO_RE =
  /(?:^|[\\/])(?:projects|repos|workspace|workspaces|code|dev)[\\/]([a-zA-Z][a-zA-Z0-9._-]{2,40})(?=$|[\\/\s`"'，,。；;）)】\]])/gi
const BACKTICK_REPO_RE = /`([a-zA-Z][a-zA-Z0-9._-]{2,40})`/g
const PAREN_REPO_RE = /[（(]\s*([a-z][a-z0-9-]{3,40})\s*[)）]/g
const KEBAB_REPO_RE =
  /(?<![A-Za-z0-9_./:-])([a-z][a-z0-9]{1,20}(?:-[a-z0-9]{2,20})+)(?![A-Za-z0-9_./:-])/g
const REPO_CONTEXT_RE =
  /(?:仓库|私有仓|公开仓|项目|合入|推送|分支|盲审|巡逻|重塑|重构|部署|发布|发版|升级|补齐|整改|开源|\brepo\b|\brepository\b|\bbranch\b|\bPR\b|pull\s*request|\bmain\b|\borigin\b|DECISIONS|README)/i
const ACTION_SUBJECT_REPO_RE =
  /(?:^|[\s，,；;：:「『【])([a-z][a-z0-9-]{3,32})\s+(?:合入|推送|发版|发布|部署|升级|重构|盲审|巡逻|仓库|项目)/g

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isCodeIdentifierToken(raw: string): boolean {
  // Exclude camelCase / PascalCase (e.g. mineDeliverables, TaskProgress) and snake_case (e.g. close_note, done_means)
  return raw.includes('_') || /[a-z][A-Z]/.test(raw) || /^[A-Z]/.test(raw)
}

/**
 * Extract only high-confidence project seeds (from GitHub URLs, explicit workspace dir paths,
 * explicit repo-context `owner/repo`, or parenthesized lowercase repo identifiers) to populate
 * `discoveredProjectNames` without polluting it with generic English hyphenated terms or code symbols.
 */
function extractHighConfidenceProjectSeeds(text: string): Set<string> {
  const out = new Set<string>()
  if (!text) return out

  const add = (raw: string | undefined) => {
    if (!raw || FILE_EXT_SUFFIX_RE.test(raw.trim())) return
    const norm = normalizeProjectCandidate(raw)
    if (norm) out.add(norm)
  }

  const githubUrlRe = /https?:\/\/github\.com\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9._-]+)/gi
  for (const m of text.matchAll(githubUrlRe)) {
    add(m[2])
  }
  const withoutUrls = text.replace(/https?:\/\/[^\s\u4e00-\u9fff]+/gi, ' ')

  for (const m of withoutUrls.matchAll(WORKSPACE_DIR_REPO_RE)) {
    add(m[1])
  }

  for (const m of withoutUrls.matchAll(OWNER_REPO_RE)) {
    const owner = (m[1] ?? '').toLowerCase()
    const repo = m[2] ?? ''
    if (NON_REPO_SLASH_PREFIXES.has(owner)) continue
    if (FILE_EXT_SUFFIX_RE.test(repo)) continue
    const idx = m.index ?? 0
    const around = withoutUrls.slice(Math.max(0, idx - 24), idx + m[0].length + 24)
    const isKebabRepo = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(repo)
    if (!isKebabRepo && !REPO_CONTEXT_RE.test(around)) continue
    add(repo)
  }

  for (const m of withoutUrls.matchAll(PAREN_REPO_RE)) {
    add(m[1])
  }

  return out
}

/**
 * Dynamically extract project / repository identifiers from item titles, notes, and paths
 * without hardcoding any private repos. Strictly excludes code identifiers (`camelCase` / `snake_case`),
 * non-repo slash phrases (`Asia/Shanghai`, `OAuth2/OIDC`, `PDF/Word`), and generic English hyphenated
 * technical terms (`refresh-token`, `border-radius`, `font-size`, `rate-limit`, `source-map`).
 */
export function extractProjectProperNouns(
  text: string,
  knownProjects?: ReadonlySet<string>
): Set<string> {
  const out = new Set<string>()
  if (!text) return out

  const add = (raw: string | undefined) => {
    if (!raw || FILE_EXT_SUFFIX_RE.test(raw.trim())) return
    const norm = normalizeProjectCandidate(raw)
    if (norm) out.add(norm)
  }

  // 1-4. High-confidence seeds: github.com/<owner>/<repo>, Workspace/<repo>, repo-context owner/repo, (repo)
  for (const seed of extractHighConfidenceProjectSeeds(text)) {
    out.add(seed)
  }

  const withoutUrls = text.replace(/https?:\/\/[^\s\u4e00-\u9fff]+/gi, ' ')

  // 5. Backticked slugs: reject camelCase / snake_case code identifiers; accept lowercase kebab-case or knownProjects
  for (const m of withoutUrls.matchAll(BACKTICK_REPO_RE)) {
    const raw = m[1] ?? ''
    if (!raw || isCodeIdentifierToken(raw)) continue
    const norm = normalizeProjectCandidate(raw)
    if (!norm) continue
    if (norm.includes('-') || knownProjects?.has(norm)) {
      out.add(norm)
    }
  }

  // 6. Bare lowercase kebab-case slugs ONLY when matching knownProjects OR adjacent to repo/project action context
  for (const m of withoutUrls.matchAll(KEBAB_REPO_RE)) {
    const raw = m[1] ?? ''
    const norm = normalizeProjectCandidate(raw)
    if (!norm) continue
    if (knownProjects?.has(norm)) {
      out.add(norm)
      continue
    }
    const idx = m.index ?? 0
    const windowText = withoutUrls.slice(Math.max(0, idx - 24), idx + raw.length + 24)
    if (REPO_CONTEXT_RE.test(windowText)) {
      out.add(norm)
    }
  }

  // 7. Lowercase repo identifier directly preceding repo-action verbs (e.g. "notebox 合入 main")
  for (const m of withoutUrls.matchAll(ACTION_SUBJECT_REPO_RE)) {
    add(m[1])
  }

  // 8. Match dynamically discovered known project names (from workspaces & high-confidence seeds)
  if (knownProjects && knownProjects.size > 0) {
    const lowerText = withoutUrls.toLowerCase()
    for (const kp of knownProjects) {
      if (!kp || out.has(kp) || !lowerText.includes(kp)) continue
      const wordRe = new RegExp(`(?<![a-z0-9_-])${escapeRegexLiteral(kp)}(?![a-z0-9_-])`, 'i')
      if (wordRe.test(withoutUrls)) {
        out.add(kp)
      }
    }
  }

  return out
}

/**
 * Relaxed conflict veto for high-confidence structural links (Priority 1 shared msg_xxx/ctx_xxx,
 * Priority 2 orchestration handoff, Priority 3 exact same chat_id):
 * ONLY vetoes when BOTH sides explicitly name projects (`chiefProjects.size > 0 && subProjects.size > 0`)
 * and share zero overlap (mutually incompatible projects).
 * A Chinese product-level chief item (`chiefProjects.size === 0`) is never disconnected from its
 * dispatched specialist sub-item containing an English repo path.
 */
export function hasExplicitProjectConflict(
  subProjects: ReadonlySet<string>,
  chiefProjects: ReadonlySet<string>
): boolean {
  if (subProjects.size === 0 || chiefProjects.size === 0) return false
  for (const proj of subProjects) {
    if (chiefProjects.has(proj)) return false
  }
  return true
}

/**
 * Strict superset conflict veto reserved for Priority 4 title-similarity fallback:
 * - If sub-item targets specific project(s), parent MUST cover ALL of them (never attach
 *   an `alpha-meet` sub-item to a Logo task, never attach `doc-renamer`/`alpha-meet`
 *   to `notebox`, and never attach a dual `alpha-meet + alpha-web` sub-item to an `alpha-meet`-only parent).
 */
export function hasProjectConflict(
  subProjects: ReadonlySet<string>,
  chiefProjects: ReadonlySet<string>
): boolean {
  if (subProjects.size === 0) return false
  if (chiefProjects.size === 0) return true
  for (const proj of subProjects) {
    if (!chiefProjects.has(proj)) return true
  }
  return false
}

export function extractSubMatchBigrams(text: string): Set<string> {
  const cleaned = cleanTextForAnalysis(text)
    .replace(SUB_MATCH_STOPWORDS_RE, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
  const set = new Set<string>()
  for (let i = 0; i < cleaned.length - 1; i++) {
    set.add(cleaned.slice(i, i + 2))
  }
  return set
}

function bigramOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0
  for (const tok of a) {
    if (b.has(tok)) count++
  }
  return count
}

function parseOrchTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return 0
  const s = raw.trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
    const parsed = Date.parse(s.replace(' ', 'T') + 'Z')
    return Number.isFinite(parsed) ? parsed : 0
  }
  const parsed = Date.parse(s)
  return Number.isFinite(parsed) ? parsed : 0
}

function describeOwnerEvent(
  eventKind: string,
  data: Record<string, unknown> | null
): { label: string; note: string } {
  if (eventKind === 'status') {
    const from = typeof data?.from === 'string' ? (STATUS_LABELS[data.from] ?? data.from) : ''
    const to = typeof data?.to === 'string' ? (STATUS_LABELS[data.to] ?? data.to) : ''
    const note = typeof data?.note === 'string' ? firstLineSummary(data.note, 90) : ''
    const transition = from && to ? `${from} → ${to}` : to || '状态更新'
    return { label: `主人拍板 · ${transition}`, note }
  }
  if (eventKind === 'commented') {
    const text = typeof data?.text === 'string' ? firstLineSummary(data.text, 90) : ''
    return { label: '主人批注/答复', note: text }
  }
  if (eventKind === 'made') {
    const title = typeof data?.title === 'string' ? firstLineSummary(data.title, 90) : ''
    return { label: '主人建单', note: title }
  }
  return { label: `主人操作 (${eventKind})`, note: '' }
}

/**
 * Compute satisfaction statistics consistently across all rated entries visible in the snapshot.
 * Excludes unattributed sessions (`botId === ''` / `未归属会话`) from the Bot leaderboard so
 * session titles like "Home" never pollute Tab 2 Bot averages.
 */
function computeSatisfactionStats(entries: readonly ConfirmEntry[]): SatisfactionStats {
  const rated = entries.filter(
    (e) => e.confirmed && typeof e.score === 'number' && Number.isFinite(e.score)
  )
  const ratedCount = rated.length
  if (ratedCount === 0) {
    return {
      ratedCount: 0,
      averageScore: null,
      highScoreCount: 0,
      lowScoreCount: 0,
      byBot: [],
      lowScoreItems: []
    }
  }

  let sum = 0
  let highScoreCount = 0
  let lowScoreCount = 0
  const botAcc = new Map<string, { botId: string; botName: string; sum: number; count: number }>()
  const lowScoreItems: LowScoreItem[] = []

  for (const e of rated) {
    const score = Math.round(e.score!)
    sum += score
    if (score >= 80) highScoreCount++
    if (score <= 70) {
      lowScoreCount++
      lowScoreItems.push({
        id: e.id,
        title: e.title,
        botId: e.botId,
        botName: e.botName,
        score,
        comment: e.comment ?? '',
        timeStr: e.timeStr,
        ...(e.itemNumber ? { itemNumber: e.itemNumber } : {})
      })
    }

    if (e.botId && e.botName && e.botName !== '未归属会话') {
      const acc = botAcc.get(e.botId) ?? {
        botId: e.botId,
        botName: e.botName,
        sum: 0,
        count: 0
      }
      acc.sum += score
      acc.count++
      botAcc.set(e.botId, acc)
    }
  }

  const byBot: BotSatisfaction[] = [...botAcc.values()]
    .map((b) => ({
      botId: b.botId,
      botName: b.botName,
      ratedCount: b.count,
      averageScore: Math.round((b.sum / b.count) * 10) / 10
    }))
    .sort((a, b) => b.averageScore - a.averageScore || b.ratedCount - a.ratedCount)

  lowScoreItems.sort((a, b) => a.score - b.score || a.title.localeCompare(b.title))

  return {
    ratedCount,
    averageScore: Math.round((sum / ratedCount) * 10) / 10,
    highScoreCount,
    lowScoreCount,
    byBot,
    lowScoreItems
  }
}

type SessionRecordRow = { session_id: string; record_json: string }
type SubmissionRow = {
  session_id: string
  message_id: string
  submitted_at: number
  admission_body_json: string | null
}
type BucketRow = { bucket: number }
type ItemRow = {
  uid: string
  number: number
  owner_bot_id: string
  chat_id: string
  source: string | null
  title: string
  status: string
  created_at: number
  updated_at: number
  closed_at: number | null
}
type ItemEventRow = {
  id: number
  item_uid: string
  kind: string
  actor: string
  data: string
  created_at: number
  item_number: number | null
  owner_bot_id: string | null
  item_title: string | null
}
type MadeEventRow = { item_uid: string; data: string }
type ItemDateRow = { created_at: number }
type TableInfoRow = { name: string }
type ItemLinkRow = { item_uid: string; kind: string; ref: string }
type RawItemEventRow = {
  id: number
  item_uid: string
  kind: string
  actor: string
  data: string
  created_at: number
}
type WorkerDispatchRow = {
  dispatch_id: string
  state: string
  stage: string
  start_options: string | null
  created_at: string | null
  updated_at: string | null
}
type OrchMessageRow = {
  id: string
  type: string
  subject: string
  body: string
  payload: string | null
  created_at: string | null
}
type AssistantJournalRow = { session_id: string; payload_json: string }

const MSG_ID_REF_RE = /\b(msg_[a-z0-9]{4,})\b/gi
const DISPATCH_ID_REF_RE = /\b(ctx_[a-z0-9]{4,})\b/gi
const SETTLED_DISPATCH_STATES = new Set(['succeeded', 'stopped', 'abandoned', 'failed'])

function normalizeEchoFingerprint(text: string): string {
  return text.replace(/\s+/g, '').slice(0, 24)
}

function classifyOwnerSubmission(
  text: string,
  typedBy: unknown,
  conversationName: string
): Channel | null {
  if (text.includes('📱 **微信消息**') && !text.includes('微信附件消息')) return 'wx'
  if (text.includes(WORKER_PROMPT_MARKER)) return null
  if (text.includes('──── From:') || text.includes('Agent mail')) return null
  if (typedBy === 'device') return 'mb'
  if (typedBy === 'host') {
    if (
      conversationName === 'Tidy-up' ||
      conversationName === 'Look around' ||
      text.trim() === 'Orca restarted.'
    ) {
      return null
    }
    return 'pc'
  }
  return null
}

export function sanitizeConfirmStore(raw: unknown): ConfirmStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ConfirmStore = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || key.length > 220) continue
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>
      const confirmedAt =
        typeof rec.confirmedAt === 'number' && Number.isFinite(rec.confirmedAt)
          ? rec.confirmedAt
          : 0
      const date = typeof rec.date === 'string' && isValidDateKey(rec.date) ? rec.date : ''
      if (confirmedAt > 0) {
        const entry: ConfirmStore[string] = { confirmedAt, date }
        if (
          typeof rec.score === 'number' &&
          Number.isFinite(rec.score) &&
          rec.score >= 0 &&
          rec.score <= 100
        ) {
          entry.score = Math.round(rec.score)
        }
        if (typeof rec.comment === 'string' && rec.comment.trim()) {
          entry.comment = rec.comment.trim().slice(0, 300)
        }
        out[key] = entry
      }
    }
  }
  return out
}

export function sanitizeOverrideStore(raw: unknown): TaskOverrideStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: TaskOverrideStore = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || key.length > 220) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now()
    const next: TaskOverrideStore[string] = { updatedAt }
    if (typeof rec.deadlineIso === 'string' && parseShanghaiDateTime(rec.deadlineIso) !== null) {
      next.deadlineIso = rec.deadlineIso.trim()
    }
    if (typeof rec.difficulty === 'string' && VALID_DIFFICULTIES.has(rec.difficulty as DifficultyLevel)) {
      next.difficulty = rec.difficulty as DifficultyLevel
    }
    if (next.deadlineIso || next.difficulty) {
      out[key] = next
    }
  }
  return out
}

export function sanitizeCalendarStore(raw: unknown): CalendarSyncStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: CalendarSyncStore = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || key.length > 220) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    if (
      typeof rec.eventRef === 'string' &&
      rec.eventRef.trim() &&
      typeof rec.syncedDeadline === 'string' &&
      typeof rec.syncedTitle === 'string' &&
      typeof rec.syncedAt === 'number' &&
      Number.isFinite(rec.syncedAt)
    ) {
      out[key] = {
        eventRef: rec.eventRef.trim(),
        syncedDeadline: rec.syncedDeadline,
        syncedTitle: rec.syncedTitle,
        ...(typeof rec.syncedBody === 'string' ? { syncedBody: rec.syncedBody } : {}),
        syncedAt: rec.syncedAt
      }
    }
  }
  return out
}

export function sanitizeLedgerSettings(raw: unknown): LedgerSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { autoSyncCalendar: false }
  }
  const rec = raw as Record<string, unknown>
  const autoSyncCalendar = rec.autoSyncCalendar === true
  const autoSyncEnabledAt =
    typeof rec.autoSyncEnabledAt === 'number' && Number.isFinite(rec.autoSyncEnabledAt)
      ? rec.autoSyncEnabledAt
      : undefined
  const autoSyncKnownIds = Array.isArray(rec.autoSyncKnownIds)
    ? rec.autoSyncKnownIds.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 2000)
    : undefined
  return {
    autoSyncCalendar,
    ...(autoSyncEnabledAt !== undefined ? { autoSyncEnabledAt } : {}),
    ...(autoSyncKnownIds !== undefined ? { autoSyncKnownIds } : {})
  }
}

/**
 * Strictly read-only collector that reads Orca's local SQLite databases and `~/.orca/bots`,
 * computes exact daily KPIs, charts, decision records, timeline, and a high-signal task stream.
 */
export async function collectDailyLedger(options: CollectOptions = {}): Promise<DailyLedgerSnapshot> {
  const now = options.now ?? Date.now()
  const today = formatLocalDate(now)
  const targetDate = options.date && isValidDateKey(options.date) ? options.date : today
  const { date, startMs, endMs, slashPrefix } = parseLocalDateBounds(targetDate, now)
  const effectiveEndMs = options.asOfMs !== undefined ? Math.min(endMs, options.asOfMs) : endMs
  const confirmStore = options.confirmStore ?? {}
  const overrideStore = options.overrideStore ?? {}
  const calendarStore = options.calendarStore ?? {}
  const autoSyncCalendar = options.settings?.autoSyncCalendar === true

  const defaultPaths = resolveLocalDataPaths()
  const paths: LocalDataPaths = {
    orcaDataDir: options.paths?.orcaDataDir ?? defaultPaths.orcaDataDir,
    sessionDbPath: options.paths?.sessionDbPath ?? defaultPaths.sessionDbPath,
    itemsDbPath: options.paths?.itemsDbPath ?? defaultPaths.itemsDbPath,
    orchestrationDbPath:
      options.paths?.orchestrationDbPath ??
      (options.paths?.orcaDataDir
        ? path.join(options.paths.orcaDataDir, 'orchestration.db')
        : defaultPaths.orchestrationDbPath),
    botsDir: options.paths?.botsDir ?? defaultPaths.botsDir,
    primaryMemoryPath: options.paths?.primaryMemoryPath ?? defaultPaths.primaryMemoryPath
  }

  const warnings: string[] = []
  const availableDateSet = new Set<string>(recentLocalDates(today, 14))
  availableDateSet.add(date)

  // 1. Read bot registry (read-only)
  const botInfo = readBotNameMap(paths.botsDir)
  const botNames = botInfo.map
  if (botInfo.warning) warnings.push(botInfo.warning)

  // 2. Read MEMORY.md rules (read-only)
  const memoryInfo = readRulesForDate(paths.primaryMemoryPath, date)
  const rules = memoryInfo.rules
  for (const d of memoryInfo.dates) availableDateSet.add(d)
  if (memoryInfo.warning) warnings.push(memoryInfo.warning)

  const enrichEntry = (base: {
    id: string
    kind: ConfirmEntry['kind']
    isCommand: boolean
    isUnfiledLead?: boolean
    isSubItem?: boolean
    parentItemNumber?: number
    subItemCount?: number
    isBotEcho?: boolean
    title: string
    rawText: string
    analysisText?: string
    sessionId?: string
    sessionTitle?: string
    channel: Channel | 'unknown'
    channelLabel: string
    botId: string
    botName: string
    status: string
    statusLabel: string
    date: string
    crossDay: boolean
    itemNumber?: number
    issuedAt: number
    timestamp: number
    closedAt?: number
    updatedTimeStr?: string
    eventCount?: number
    relatedWorkerCount?: number
  }): ConfirmEntry => {
    const saved = confirmStore[base.id]
    const override = overrideStore[base.id]
    const confirmed = Boolean(saved)
    const finished = confirmed || base.status === 'done' || base.status === 'canceled'
    const textForAnalysis = base.analysisText || base.rawText || base.title

    const difficulty = analyzeDifficulty(textForAnalysis, {
      eventCount: base.eventCount,
      relatedWorkerCount: base.relatedWorkerCount,
      manualLevel: override?.difficulty
    })
    const deadline = analyzeDeadline(textForAnalysis, base.issuedAt, difficulty.level, {
      nowMs: now,
      refDateStr: date,
      completed: finished,
      manualDeadlineIso: override?.deadlineIso
    })

    const entryWithoutCal: ConfirmEntry = {
      id: base.id,
      kind: base.kind,
      isCommand: base.isCommand,
      ...(base.isUnfiledLead ? { isUnfiledLead: true } : {}),
      ...(base.isSubItem ? { isSubItem: true } : {}),
      ...(base.parentItemNumber ? { parentItemNumber: base.parentItemNumber } : {}),
      ...(base.subItemCount ? { subItemCount: base.subItemCount } : {}),
      ...(base.isBotEcho ? { isBotEcho: true } : {}),
      title: base.title,
      rawText: base.rawText,
      ...(base.sessionId ? { sessionId: base.sessionId } : {}),
      ...(base.sessionTitle ? { sessionTitle: base.sessionTitle } : {}),
      channel: base.channel,
      channelLabel: base.channelLabel,
      botId: base.botId,
      botName: base.botName,
      status: base.status,
      statusLabel: base.statusLabel,
      finished,
      date: base.date,
      crossDay: base.crossDay,
      ...(base.itemNumber ? { itemNumber: base.itemNumber } : {}),
      timestamp: base.timestamp,
      timeStr: formatTimeForView(base.timestamp, date),
      ...(base.closedAt
        ? { closedAt: base.closedAt, closedTimeStr: formatTimeForView(base.closedAt, date) }
        : {}),
      ...(base.updatedTimeStr ? { updatedTimeStr: base.updatedTimeStr } : {}),
      confirmed,
      ...(saved ? { confirmedAt: saved.confirmedAt } : {}),
      ...(saved?.date ? { confirmedDate: saved.date } : {}),
      ...(saved?.score !== undefined ? { score: saved.score } : {}),
      ...(saved?.comment ? { comment: saved.comment } : {}),
      difficulty,
      deadline
    }

    const calRec = calendarStore[base.id]
    const expectedTitle = buildExpectedCalendarTitle(entryWithoutCal)
    const expectedBody = buildCalendarEventBody(entryWithoutCal)
    const calendarSync = calRec
      ? {
          synced: true,
          stale:
            calRec.syncedDeadline !== deadline.iso ||
            calRec.syncedTitle !== expectedTitle ||
            (calRec.syncedBody !== undefined && calRec.syncedBody !== expectedBody),
          eventRef: calRec.eventRef,
          syncedDeadline: calRec.syncedDeadline,
          syncedTitle: calRec.syncedTitle,
          syncedAt: calRec.syncedAt
        }
      : { synced: false, stale: false }

    return {
      ...entryWithoutCal,
      calendarSync
    }
  }

  // 3. Read agent-session-domain.db (strictly read-only)
  let pc = 0
  let wx = 0
  let mb = 0
  let wxAttachments = 0
  let botMail = 0
  let worker = 0
  const distinctSessionIds = new Set<string>()
  const sessionOwnerMessages = new Map<string, OwnerSubmissionRecord[]>()
  const hourBuckets = new Map<number, { pc: number; wx: number; mb: number }>()
  const timeline: TimelineMessage[] = []

  type RawChannelMessage = {
    id: string
    kind: 'wx_directive' | 'pc_command' | 'mb_command'
    channel: Channel
    sessionId: string
    sessionTitle: string
    botId: string
    botName: string
    title: string
    rawText: string
    timestamp: number
    isSubstantive: boolean
    isBotEcho: boolean
  }
  const rawChannelMessages: RawChannelMessage[] = []
  const sessionMeta = new Map<string, { conversationName: string; botId: string }>()
  const knownWorkspaces = new Set<string>()
  const collectWorkspaceHint = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim()) return
    const ws = extractWorkspacePath(raw)
    if (ws) knownWorkspaces.add(ws)
  }

  const bumpHour = (h: number, ch: Channel) => {
    const entry = hourBuckets.get(h) ?? { pc: 0, wx: 0, mb: 0 }
    entry[ch]++
    hourBuckets.set(h, entry)
  }

  const recordSessionOwnerMessage = (sid: string, ch: Channel, timestamp: number) => {
    distinctSessionIds.add(sid)
    let list = sessionOwnerMessages.get(sid)
    if (!list) {
      list = []
      sessionOwnerMessages.set(sid, list)
    }
    list.push({ channel: ch, timestamp })
  }

  const resolveBotFromSessionMeta = (sid: string): { botId: string; botName: string } => {
    const meta = sessionMeta.get(sid)
    if (meta?.botId) {
      return { botId: meta.botId, botName: formatBotLabel(meta.botId, botNames) }
    }
    return { botId: '', botName: '未归属会话' }
  }

  if (existsSync(paths.sessionDbPath)) {
    try {
      const [sessionRows, submissionRows, bucketRows] = await queryReadOnlyBatch<
        [SessionRecordRow[], SubmissionRow[], BucketRow[]]
      >(paths.sessionDbPath, [
        {
          sql: 'SELECT session_id, record_json FROM agent_session_records'
        },
        {
          sql: `
            SELECT session_id, message_id, MIN(submitted_at) AS submitted_at, admission_body_json
            FROM journal_submission_attempts
            WHERE submitted_at >= ? AND submitted_at < ?
            GROUP BY session_id, message_id
            ORDER BY submitted_at ASC
          `,
          params: [startMs, effectiveEndMs]
        },
        {
          sql: `
            SELECT DISTINCT CAST(submitted_at / 3600000 AS INTEGER) * 3600000 AS bucket
            FROM journal_submission_attempts
          `
        }
      ])

      for (const b of bucketRows) {
        if (typeof b.bucket === 'number' && Number.isFinite(b.bucket) && b.bucket > 0) {
          availableDateSet.add(formatLocalDate(b.bucket))
        }
      }

      for (const row of sessionRows) {
        const parsed = safeJsonParse(row.record_json)
        const conversationName =
          typeof parsed?.conversationName === 'string' ? parsed.conversationName.trim() : ''

        let resolvedBotId = ''
        const locObj =
          parsed?.location && typeof parsed.location === 'object' && !Array.isArray(parsed.location)
            ? (parsed.location as Record<string, unknown>)
            : null
        collectWorkspaceHint(parsed?.launchDirectory)
        collectWorkspaceHint(parsed?.cwd)
        collectWorkspaceHint(parsed?.worktreePath)
        if (locObj) {
          for (const v of Object.values(locObj)) collectWorkspaceHint(v)
        }
        if (typeof locObj?.botId === 'string' && locObj.botId.trim()) {
          resolvedBotId = locObj.botId.trim()
        } else if (typeof parsed?.botId === 'string' && parsed.botId.trim()) {
          resolvedBotId = parsed.botId.trim()
        } else if (typeof parsed?.launchDirectory === 'string') {
          const dirMatch = BOT_DIR_FROM_PATH_RE.exec(parsed.launchDirectory)
          if (dirMatch) {
            const matchedBot = botInfo.dirToBot.get(dirMatch[1].toLowerCase())
            if (matchedBot) resolvedBotId = matchedBot.id
          }
        }

        sessionMeta.set(row.session_id, {
          conversationName,
          botId: resolvedBotId
        })
      }

      // Optional read-only scan of assistant replies in WeChat sessions to catch forwarded AI echoes
      const wxSessionIds = new Set<string>()
      for (const row of submissionRows) {
        const body = safeJsonParse(row.admission_body_json)
        const text = extractBodyText(body)
        if (text.includes('📱 **微信消息**') && !text.includes('微信附件消息')) {
          wxSessionIds.add(row.session_id)
        }
      }

      const assistantFingerprints = new Set<string>()
      if (wxSessionIds.size > 0) {
        try {
          const wxIds = [...wxSessionIds]
          const placeholders = wxIds.map(() => '?').join(',')
          const [assistantRows] = await queryReadOnlyBatch<[AssistantJournalRow[]]>(
            paths.sessionDbPath,
            [
              {
                sql: `
                  SELECT session_id, substr(payload_json, 1, 1600) AS payload_json
                  FROM journal_items
                  WHERE message_role = 'assistant' AND session_id IN (${placeholders})
                  ORDER BY ordinal DESC
                  LIMIT 250
                `,
                params: wxIds
              }
            ]
          )
          for (const ar of assistantRows) {
            const parsed = safeJsonParse(ar.payload_json)
            const txt = extractBodyText(parsed) || ar.payload_json
            for (const line of txt.split(/\r?\n/)) {
              const fp = normalizeEchoFingerprint(line.replace(/^[#>*\-\s]+/, ''))
              if (fp.length >= 14) assistantFingerprints.add(fp)
            }
          }
        } catch {
          /* journal_items may not exist in minimal synthetic fixtures */
        }
      }

      const seenWxTimestamps = new Set<string>()

      for (const row of submissionRows) {
        const body = safeJsonParse(row.admission_body_json)
        const text = extractBodyText(body)
        const sess = sessionMeta.get(row.session_id) ?? { conversationName: '', botId: '' }
        const botResolved = resolveBotFromSessionMeta(row.session_id)
        const typedBy =
          body?.typedBy && typeof body.typedBy === 'object' && !Array.isArray(body.typedBy)
            ? (body.typedBy as Record<string, unknown>).by
            : null

        if (text.includes('📱 **微信消息**') || text.includes('微信附件消息')) {
          if (text.includes('微信附件消息')) {
            wxAttachments++
            continue
          }
          const match = WX_DATE_RE.exec(text)
          let msgHour = toShanghaiParts(row.submitted_at).hour
          let msgTimestamp = row.submitted_at
          let wxUniqueKey = `${row.session_id}:${row.message_id}`

          if (match) {
            const wxDateSlash = match[1]
            const hh = Number(match[2])
            const mm = Number(match[3])
            const ss = Number(match[4])
            const fullStamp = `${wxDateSlash} ${match[2]}:${match[3]}:${match[4]}`

            if (wxDateSlash !== slashPrefix) {
              continue
            }
            if (seenWxTimestamps.has(fullStamp)) {
              continue
            }
            seenWxTimestamps.add(fullStamp)
            msgHour = hh
            const [y, m, d] = date.split('-').map(Number)
            msgTimestamp = fromShanghaiParts(y, m, d, hh, mm, ss)
            wxUniqueKey = fullStamp.replace(/[^\d]/g, '')
          }

          wx++
          bumpHour(msgHour, 'wx')
          recordSessionOwnerMessage(row.session_id, 'wx', msgTimestamp)

          const cleanWxBody = extractWeChatMessageBody(text)
          const summary = firstLineSummary(cleanWxBody || text, 110)
          timeline.push({
            id: `wx:${wxUniqueKey}`,
            channel: 'wx',
            channelLabel: CHANNEL_LABELS.wx,
            timestamp: msgTimestamp,
            timeStr: formatLocalTime(msgTimestamp),
            sessionId: row.session_id,
            sessionTitle: sess.conversationName || '微信消息会话',
            summary: summary || '（微信文本消息）'
          })

          const wxFp = normalizeEchoFingerprint(cleanWxBody)
          const isEcho =
            isBotEchoMessage(cleanWxBody) ||
            (wxFp.length >= 14 && assistantFingerprints.has(wxFp))

          rawChannelMessages.push({
            id: `wx:${date}:${wxUniqueKey}`,
            kind: 'wx_directive',
            channel: 'wx',
            sessionId: row.session_id,
            sessionTitle: sess.conversationName || '微信消息会话',
            botId: botResolved.botId,
            botName: botResolved.botName,
            title: firstLineSummary(cleanWxBody || text, 96) || '（微信文本消息）',
            rawText: cleanWxBody || text,
            timestamp: msgTimestamp,
            isSubstantive: !isEcho && isSubstantiveCommand(cleanWxBody),
            isBotEcho: isEcho
          })
          continue
        }

        if (text.includes(WORKER_PROMPT_MARKER)) {
          worker++
          continue
        }

        if (text.includes('──── From:') || text.includes('Agent mail')) {
          botMail++
          continue
        }

        if (typedBy === 'device') {
          mb++
          bumpHour(toShanghaiParts(row.submitted_at).hour, 'mb')
          recordSessionOwnerMessage(row.session_id, 'mb', row.submitted_at)
          const summary = firstLineSummary(text, 110) || '（手机端消息）'
          timeline.push({
            id: `mb:${row.session_id}:${row.message_id}`,
            channel: 'mb',
            channelLabel: CHANNEL_LABELS.mb,
            timestamp: row.submitted_at,
            timeStr: formatLocalTime(row.submitted_at),
            sessionId: row.session_id,
            sessionTitle: sess.conversationName || 'Orca 手机会话',
            summary
          })

          rawChannelMessages.push({
            id: `mb:${date}:${row.session_id}:${row.message_id}`,
            kind: 'mb_command',
            channel: 'mb',
            sessionId: row.session_id,
            sessionTitle: sess.conversationName || 'Orca 手机会话',
            botId: botResolved.botId,
            botName: botResolved.botName,
            title: firstLineSummary(text, 96) || '（手机端消息）',
            rawText: text,
            timestamp: row.submitted_at,
            isSubstantive: isSubstantiveCommand(text),
            isBotEcho: false
          })
          continue
        }

        if (typedBy === 'host') {
          if (
            sess.conversationName === 'Tidy-up' ||
            sess.conversationName === 'Look around' ||
            text.trim() === 'Orca restarted.'
          ) {
            continue
          }
          pc++
          bumpHour(toShanghaiParts(row.submitted_at).hour, 'pc')
          recordSessionOwnerMessage(row.session_id, 'pc', row.submitted_at)
          const summary = firstLineSummary(text, 110) || '（电脑端消息）'
          timeline.push({
            id: `pc:${row.session_id}:${row.message_id}`,
            channel: 'pc',
            channelLabel: CHANNEL_LABELS.pc,
            timestamp: row.submitted_at,
            timeStr: formatLocalTime(row.submitted_at),
            sessionId: row.session_id,
            sessionTitle: sess.conversationName || 'Orca 电脑会话',
            summary
          })

          rawChannelMessages.push({
            id: `pc:${date}:${row.session_id}:${row.message_id}`,
            kind: 'pc_command',
            channel: 'pc',
            sessionId: row.session_id,
            sessionTitle: sess.conversationName || 'Orca 电脑会话',
            botId: botResolved.botId,
            botName: botResolved.botName,
            title: firstLineSummary(text, 96) || '（电脑端消息）',
            rawText: text,
            timestamp: row.submitted_at,
            isSubstantive: isSubstantiveCommand(text),
            isBotEcho: false
          })
        }
      }
    } catch {
      warnings.push('无法读取会话库（agent-session-domain.db），对话统计已降级为空')
    }
  } else {
    warnings.push('未检测到本机会话库（agent-session-domain.db），对话统计已降级为空')
  }

  // Sort timeline chronologically
  timeline.sort((a, b) => a.timestamp - b.timestamp)

  // Build continuous hourly chart series
  const activeHours = [...hourBuckets.keys()]
  const minHour = activeHours.length > 0 ? Math.min(Math.min(...activeHours), 8) : 8
  const maxHour = activeHours.length > 0 ? Math.max(Math.max(...activeHours), 23) : 23
  const hourly: HourlyPoint[] = []
  for (let h = minHour; h <= maxHour; h++) {
    const bucket = hourBuckets.get(h) ?? { pc: 0, wx: 0, mb: 0 }
    hourly.push({
      hour: String(h).padStart(2, '0'),
      pc: bucket.pc,
      wx: bucket.wx,
      mb: bucket.mb,
      total: bucket.pc + bucket.wx + bucket.mb
    })
  }
  const hourlySummary = buildHourlySummary(hourly)

  // 4. Read bot-items.sqlite (strictly read-only)
  let tasksDone = 0
  let tasksNeedsYou = 0
  let tasksActive = 0
  let tasksCanceled = 0
  let ownerActions = 0
  let needsYouEvents = 0
  const botWorkloadMap = new Map<string, BotWorkload>()
  const decisionEvents: DecisionEvent[] = []
  const allEntriesMap = new Map<string, ConfirmEntry>()
  const dayItemChatIds = new Set<string>()
  const chatToBotId = new Map<string, string>()

  type CollectedItemMeta = {
    entryId: string
    uid: string
    number?: number
    botId: string
    botName: string
    chatId: string
    title: string
    doneMeans: string
    sourceKind: string
    sourceTitle: string
    createdAt: number
    closedAt?: number
    date: string
  }
  const collectedItemsMeta: CollectedItemMeta[] = []

  if (existsSync(paths.itemsDbPath)) {
    try {
      const [dayItems, openCrossDayItems, eventRows, itemDateRows, madeEventRows] =
        await queryReadOnlyBatch<
          [ItemRow[], ItemRow[], ItemEventRow[], ItemDateRow[], MadeEventRow[]]
        >(paths.itemsDbPath, [
          {
            sql: `
            SELECT uid, number, owner_bot_id, chat_id, source, title, status, created_at, updated_at, closed_at
            FROM items
            WHERE (created_at >= ? AND created_at < ?)
               OR (updated_at >= ? AND updated_at < ?)
               OR (closed_at >= ? AND closed_at < ?)
            ORDER BY COALESCE(updated_at, created_at) DESC
          `,
            params: [startMs, effectiveEndMs, startMs, effectiveEndMs, startMs, effectiveEndMs]
          },
          {
            sql: `
            SELECT uid, number, owner_bot_id, chat_id, source, title, status, created_at, updated_at, closed_at
            FROM items
            WHERE status IN ('planned', 'working', 'waiting', 'needs_you')
              AND created_at < ?
            ORDER BY updated_at DESC
          `,
            params: [effectiveEndMs]
          },
          {
            sql: `
            SELECT e.id, e.item_uid, e.kind, e.actor, e.data, e.created_at,
                   i.number AS item_number, i.owner_bot_id AS owner_bot_id, i.title AS item_title
            FROM item_events e
            LEFT JOIN items i ON i.uid = e.item_uid
            WHERE e.created_at >= ? AND e.created_at < ?
            ORDER BY e.created_at DESC
          `,
            params: [startMs, effectiveEndMs]
          },
          {
            sql: 'SELECT created_at FROM items'
          },
          {
            sql: "SELECT item_uid, data FROM item_events WHERE kind = 'made'"
          }
        ])

      // Also read optional done_means column and dispatch item_links when present in real Orca schema
      const itemDoneMeans = new Map<string, string>()
      const itemCloseNotes = new Map<string, string>()
      for (const me of madeEventRows) {
        if (typeof me.item_uid !== 'string' || !me.item_uid) continue
        const parsed = safeJsonParse(me.data)
        if (typeof parsed?.doneMeans === 'string' && parsed.doneMeans.trim()) {
          itemDoneMeans.set(me.item_uid, parsed.doneMeans.trim())
        }
      }

      const itemLinksMap = new Map<string, Array<{ kind: string; ref: string }>>()
      const itemDispatchLinkCounts = new Map<string, number>()
      try {
        const [cols] = await queryReadOnlyBatch<[TableInfoRow[]]>(paths.itemsDbPath, [
          { sql: 'PRAGMA table_info(items)' }
        ])
        const colNames = new Set(cols.map((c) => c.name))
        if (colNames.has('done_means')) {
          const [dmRows] = await queryReadOnlyBatch<[{ uid: string; done_means: string | null }[]]>(
            paths.itemsDbPath,
            [{ sql: 'SELECT uid, done_means FROM items WHERE done_means IS NOT NULL' }]
          )
          for (const r of dmRows) {
            if (r.uid && r.done_means && r.done_means.trim() && !itemDoneMeans.has(r.uid)) {
              itemDoneMeans.set(r.uid, r.done_means.trim())
            }
          }
        }
        if (colNames.has('close_note')) {
          const [cnRows] = await queryReadOnlyBatch<[{ uid: string; close_note: string | null }[]]>(
            paths.itemsDbPath,
            [{ sql: 'SELECT uid, close_note FROM items WHERE close_note IS NOT NULL' }]
          )
          for (const r of cnRows) {
            if (r.uid && r.close_note && r.close_note.trim()) {
              itemCloseNotes.set(r.uid, r.close_note.trim())
            }
          }
        }
      } catch {
        /* ignore optional column check */
      }

      try {
        const [linkRows] = await queryReadOnlyBatch<[ItemLinkRow[]]>(paths.itemsDbPath, [
          {
            sql: 'SELECT item_uid, kind, ref FROM item_links'
          }
        ])
        for (const lr of linkRows) {
          if (!lr.item_uid || !lr.kind || !lr.ref) continue
          let arr = itemLinksMap.get(lr.item_uid)
          if (!arr) {
            arr = []
            itemLinksMap.set(lr.item_uid, arr)
          }
          arr.push({ kind: lr.kind, ref: lr.ref })
          if (lr.kind === 'dispatch') {
            itemDispatchLinkCounts.set(lr.item_uid, (itemDispatchLinkCounts.get(lr.item_uid) ?? 0) + 1)
          }
        }
      } catch {
        /* item_links table may not exist in synthetic fixtures */
      }

      // Fetch full event trajectories for all relevant items (read-only) so cross-day items
      // retain complete progress milestones, images, and deliverables.
      const allRelevantItems = [...dayItems, ...openCrossDayItems]
      const relevantUids = [...new Set(allRelevantItems.map((it) => it.uid).filter(Boolean))]
      const itemFullEventsMap = new Map<string, RawItemEventRow[]>()
      if (relevantUids.length > 0) {
        try {
          const placeholders = relevantUids.map(() => '?').join(',')
          const [fullEvRows] = await queryReadOnlyBatch<[RawItemEventRow[]]>(paths.itemsDbPath, [
            {
              sql: `
                SELECT id, item_uid, kind, actor, data, created_at
                FROM item_events
                WHERE item_uid IN (${placeholders})
                ORDER BY created_at ASC, id ASC
              `,
              params: relevantUids
            }
          ])
          for (const fe of fullEvRows) {
            if (!fe.item_uid) continue
            let arr = itemFullEventsMap.get(fe.item_uid)
            if (!arr) {
              arr = []
              itemFullEventsMap.set(fe.item_uid, arr)
            }
            arr.push(fe)
          }
        } catch {
          /* Best-effort full event history */
        }
      }

      // Read orchestration.db (strictly read-only, graceful no-op if absent or schema differs)
      const dispatchStateMap = new Map<
        string,
        { state: string; stage: string; worktreePath?: string; createdAtMs: number; updatedAtMs: number }
      >()
      const dispatchMessagesMap = new Map<
        string,
        Array<{ body: string; reportPath?: string; subject: string; createdAtMs: number }>
      >()
      const requestIdMessagesMap = new Map<
        string,
        Array<{ body: string; subject: string; createdAtMs: number }>
      >()
      const handoffMessagesMap = new Map<
        string,
        { subject: string; body: string; createdAtMs: number }
      >()
      if (paths.orchestrationDbPath && existsSync(paths.orchestrationDbPath)) {
        try {
          const [wdRows, msgRows] = await queryReadOnlyBatch<[WorkerDispatchRow[], OrchMessageRow[]]>(
            paths.orchestrationDbPath,
            [
              {
                sql: `
                  SELECT dispatch_id, state, stage, start_options, created_at, updated_at
                  FROM worker_dispatches
                  ORDER BY updated_at DESC
                  LIMIT 400
                `
              },
              {
                sql: `
                  SELECT id, type, subject, body, payload, created_at
                  FROM messages
                  WHERE type IN ('worker_done', 'status', 'handoff')
                  ORDER BY sequence DESC
                  LIMIT 800
                `
              }
            ]
          )
          for (const wd of wdRows) {
            if (!wd.dispatch_id) continue
            const opts = safeJsonParse(wd.start_options)
            const wt = typeof opts?.worktree === 'string' ? extractWorkspacePath(opts.worktree) ?? undefined : undefined
            if (wt) knownWorkspaces.add(wt)
            dispatchStateMap.set(wd.dispatch_id, {
              state: typeof wd.state === 'string' ? wd.state : '',
              stage: typeof wd.stage === 'string' ? wd.stage : '',
              createdAtMs: parseOrchTimestampMs(wd.created_at),
              updatedAtMs: parseOrchTimestampMs(wd.updated_at),
              ...(wt ? { worktreePath: wt } : {})
            })
          }
          for (const m of msgRows) {
            const payload = safeJsonParse(m.payload)
            const body = typeof m.body === 'string' ? m.body : ''
            const subject = typeof m.subject === 'string' ? m.subject : ''
            const createdAtMs = parseOrchTimestampMs(m.created_at)
            if (m.type === 'handoff' && typeof m.id === 'string' && m.id) {
              handoffMessagesMap.set(m.id, { subject, body, createdAtMs })
              continue
            }
            const reportPath =
              typeof payload?.reportPath === 'string' && payload.reportPath.trim()
                ? payload.reportPath.trim()
                : undefined
            const dId = typeof payload?.dispatchId === 'string' ? payload.dispatchId.trim() : ''
            if (dId) {
              let list = dispatchMessagesMap.get(dId)
              if (!list) {
                list = []
                dispatchMessagesMap.set(dId, list)
              }
              list.push({ body, subject, createdAtMs, ...(reportPath ? { reportPath } : {}) })
            }
            const reqId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : ''
            if (reqId) {
              let list = requestIdMessagesMap.get(reqId)
              if (!list) {
                list = []
                requestIdMessagesMap.set(reqId, list)
              }
              list.push({ body, subject, createdAtMs })
            }
          }
        } catch {
          /* orchestration.db may be absent or have a different schema; degrade gracefully */
        }
      }

      // Backfill historical owner submission channels for any item chat_id absent from today's window
      const missingChatIds = new Set<string>()
      for (const it of allRelevantItems) {
        if (typeof it.chat_id === 'string' && it.chat_id && !sessionOwnerMessages.has(it.chat_id)) {
          missingChatIds.add(it.chat_id)
        }
        if (typeof it.chat_id === 'string' && it.chat_id && typeof it.owner_bot_id === 'string' && it.owner_bot_id) {
          chatToBotId.set(it.chat_id, it.owner_bot_id)
        }
      }
      if (missingChatIds.size > 0 && existsSync(paths.sessionDbPath)) {
        try {
          const ids = [...missingChatIds]
          const placeholders = ids.map(() => '?').join(',')
          const [histSubs] = await queryReadOnlyBatch<[SubmissionRow[]]>(paths.sessionDbPath, [
            {
              sql: `
                SELECT session_id, message_id, MIN(submitted_at) AS submitted_at, admission_body_json
                FROM journal_submission_attempts
                WHERE session_id IN (${placeholders}) AND submitted_at < ?
                GROUP BY session_id, message_id
                ORDER BY submitted_at ASC
              `,
              params: [...ids, effectiveEndMs]
            }
          ])
          for (const hs of histSubs) {
            const b = safeJsonParse(hs.admission_body_json)
            const txt = extractBodyText(b)
            const conv = sessionMeta.get(hs.session_id)?.conversationName ?? ''
            const tb =
              b?.typedBy && typeof b.typedBy === 'object' && !Array.isArray(b.typedBy)
                ? (b.typedBy as Record<string, unknown>).by
                : null
            const ch = classifyOwnerSubmission(txt, tb, conv)
            if (ch) {
              let list = sessionOwnerMessages.get(hs.session_id)
              if (!list) {
                list = []
                sessionOwnerMessages.set(hs.session_id, list)
              }
              list.push({ channel: ch, timestamp: hs.submitted_at })
            }
          }
        } catch {
          /* Best-effort historical channel lookup */
        }
      }

      for (const r of itemDateRows) {
        if (typeof r.created_at === 'number' && Number.isFinite(r.created_at) && r.created_at > 0) {
          availableDateSet.add(formatLocalDate(r.created_at))
        }
      }

      const itemEventCounts = new Map<string, number>()
      const itemWorkerCounts = new Map<string, number>()
      for (const ev of eventRows) {
        const evUid = typeof ev.item_uid === 'string' ? ev.item_uid : ''
        if (!evUid) continue
        const evKind = typeof ev.kind === 'string' ? ev.kind : ''
        const evData = typeof ev.data === 'string' ? ev.data : ''
        itemEventCounts.set(evUid, (itemEventCounts.get(evUid) ?? 0) + 1)
        if (/worker|dispatch|spawn/i.test(evKind) || /worker/i.test(evData)) {
          itemWorkerCounts.set(evUid, (itemWorkerCounts.get(evUid) ?? 0) + 1)
        }
      }

      const processItem = (item: ItemRow, isCrossDayQuery: boolean) => {
        const uid = typeof item.uid === 'string' && item.uid ? item.uid : ''
        if (!uid) return
        const entryId = `item:${uid}`
        if (allEntriesMap.has(entryId)) return
        if (isCrossDayQuery) {
          const saved = confirmStore[entryId]
          if (saved && saved.date && saved.date !== date) return
        }

        const status =
          typeof item.status === 'string' && item.status
            ? item.status
            : isCrossDayQuery
              ? 'waiting'
              : 'working'
        const title =
          typeof item.title === 'string' && item.title.trim() ? item.title : '（无标题事项）'
        const botId =
          typeof item.owner_bot_id === 'string' && item.owner_bot_id ? item.owner_bot_id : ''
        const chatId = typeof item.chat_id === 'string' ? item.chat_id : ''
        const createdAt =
          typeof item.created_at === 'number' && Number.isFinite(item.created_at)
            ? item.created_at
            : now
        const updatedAt =
          typeof item.updated_at === 'number' && Number.isFinite(item.updated_at)
            ? item.updated_at
            : createdAt
        const closedAt =
          typeof item.closed_at === 'number' && Number.isFinite(item.closed_at)
            ? item.closed_at
            : undefined
        const itemNum =
          typeof item.number === 'number' && Number.isFinite(item.number) ? item.number : undefined

        if (!isCrossDayQuery) {
          if (status === 'done') tasksDone++
          else if (status === 'needs_you') tasksNeedsYou++
          else if (status === 'canceled') tasksCanceled++
          else tasksActive++

          const wlBotId = botId || 'unknown'
          const wlBotName = formatBotLabel(botId, botNames)
          const wl = botWorkloadMap.get(wlBotId) ?? {
            botId: wlBotId,
            name: wlBotName,
            count: 0,
            done: 0,
            needsYou: 0,
            active: 0,
            canceled: 0
          }
          wl.count++
          if (status === 'done') wl.done++
          else if (status === 'needs_you') wl.needsYou++
          else if (status === 'canceled') wl.canceled++
          else wl.active++
          botWorkloadMap.set(wlBotId, wl)

          if (chatId) dayItemChatIds.add(chatId)
        }

        const itemDate = formatLocalDate(createdAt)
        const botName = formatBotLabel(botId, botNames)
        const sourceObj = safeJsonParse(item.source)
        const sourceKind = typeof sourceObj?.kind === 'string' ? sourceObj.kind : ''
        const sourceTitle = typeof sourceObj?.title === 'string' ? sourceObj.title : ''
        const chInfo = resolveItemChannel(chatId, createdAt, sourceObj, sessionOwnerMessages)
        const doneMeans = itemDoneMeans.get(uid) ?? ''
        const analysisText = doneMeans ? `${title}\n${doneMeans}` : title
        const workerSignals = Math.max(
          itemWorkerCounts.get(uid) ?? 0,
          itemDispatchLinkCounts.get(uid) ?? 0
        )

        // Primary timestamp is createdAt; if updatedAt falls on a different day from viewDate,
        // display explicit MM-DD HH:mm update label to prevent time-travel confusion.
        const updatedDate = formatLocalDate(updatedAt)
        let updatedTimeStr: string | undefined
        if (updatedAt > createdAt + 60_000 && updatedDate !== date) {
          updatedTimeStr = `${formatTimeForView(updatedAt, date)} 更新`
        }

        allEntriesMap.set(
          entryId,
          enrichEntry({
            id: entryId,
            kind: 'item',
            isCommand: true,
            title,
            rawText: title,
            analysisText,
            sessionId: chatId || undefined,
            sessionTitle: sourceTitle || undefined,
            channel: chInfo.channel,
            channelLabel: chInfo.channelLabel,
            botId,
            botName,
            status,
            statusLabel: STATUS_LABELS[status] ?? status,
            date: itemDate,
            crossDay: isCrossDayQuery ? true : itemDate !== date,
            itemNumber: itemNum,
            issuedAt: createdAt,
            timestamp: createdAt,
            closedAt,
            updatedTimeStr,
            eventCount: itemEventCounts.get(uid) ?? 0,
            relatedWorkerCount: workerSignals
          })
        )

        collectedItemsMeta.push({
          entryId,
          uid,
          number: itemNum,
          botId,
          botName,
          chatId,
          title,
          doneMeans,
          sourceKind,
          sourceTitle,
          createdAt,
          closedAt,
          date: itemDate
        })
      }

      for (const item of dayItems) processItem(item, false)
      for (const item of openCrossDayItems) processItem(item, true)

      // Pre-extract referenced msg_xxx / ctx_xxx IDs and high-confidence project seeds per item
      const itemRefIdsMap = new Map<string, Set<string>>()
      const itemProjectsMap = new Map<string, Set<string>>()
      const discoveredProjectNames = new Set<string>()
      for (const ws of knownWorkspaces) {
        const trimmedWs = ws.replace(/[\\/]+$/, '')
        // Only seed concrete project directories (depth >= 2, never top-level drive containers or generic dirs)
        if (/^[A-Za-z]:[\\/][^\\/]+$/.test(trimmedWs)) continue
        const base = trimmedWs.split(/[\\/]/).pop() ?? ''
        const normBase = normalizeProjectCandidate(base)
        if (normBase) discoveredProjectNames.add(normBase)
      }
      for (const m of collectedItemsMeta) {
        const refIds = new Set<string>()
        const collectIds = (s: string) => {
          if (!s) return
          for (const hit of s.matchAll(MSG_ID_REF_RE)) refIds.add(hit[1])
          for (const hit of s.matchAll(DISPATCH_ID_REF_RE)) refIds.add(hit[1])
        }
        collectIds(m.doneMeans)
        collectIds(itemCloseNotes.get(m.uid) ?? '')
        for (const lk of itemLinksMap.get(m.uid) ?? []) {
          if (lk.kind === 'dispatch' && lk.ref) refIds.add(lk.ref)
        }
        for (const ev of itemFullEventsMap.get(m.uid) ?? []) {
          const evData = safeJsonParse(ev.data)
          if (!evData) continue
          if (ev.kind === 'linked' && Array.isArray(evData.links)) {
            for (const rawLk of evData.links) {
              if (typeof rawLk === 'string' && rawLk.startsWith('dispatch:')) {
                refIds.add(rawLk.slice('dispatch:'.length))
              }
            }
          }
          if (typeof evData.text === 'string') collectIds(evData.text)
          if (typeof evData.note === 'string') collectIds(evData.note)
        }
        itemRefIdsMap.set(m.uid, refIds)
        // Only inject high-confidence seeds into global discoveredProjectNames (never bare kebab prose!)
        const highConfSeeds = extractHighConfidenceProjectSeeds(
          `${m.title} ${m.sourceTitle} ${m.doneMeans}`
        )
        for (const seed of highConfSeeds) discoveredProjectNames.add(seed)
      }
      for (const m of collectedItemsMeta) {
        itemProjectsMap.set(
          m.uid,
          extractProjectProperNouns(
            `${m.title} ${m.sourceTitle} ${m.doneMeans}`,
            discoveredProjectNames
          )
        )
      }

      // Detect derived specialist Bot sub-items under chief assistant items:
      // Priority 1: Exact shared msg_xxx / ctx_xxx reference (relaxed conflict check)
      // Priority 2: Exact orchestration.db handoff dispatch record (relaxed conflict check)
      // Priority 3: Exact same chat_id when unambiguous (relaxed conflict check)
      // Priority 4: Stopword-stripped title similarity fallback with strict superset project-name conflict veto
      const parentToChildrenUids = new Map<string, string[]>()
      const chiefItems = collectedItemsMeta.filter((m) => botInfo.chiefBotIds.has(m.botId))
      if (chiefItems.length > 0) {
        const chiefTitleBigrams = new Map<string, Set<string>>()
        for (const c of chiefItems) {
          chiefTitleBigrams.set(c.entryId, extractSubMatchBigrams(c.title))
        }
        for (const m of collectedItemsMeta) {
          if (botInfo.chiefBotIds.has(m.botId)) continue
          const isChiefDispatchedTitle = botInfo.chiefBotNames.some(
            (cn) => m.sourceTitle.startsWith(`${cn}:`) || m.sourceTitle.startsWith(`${cn}：`)
          )
          if (m.sourceKind !== 'home' && !isChiefDispatchedTitle) continue

          const entry = allEntriesMap.get(m.entryId)
          if (!entry) continue
          entry.isSubItem = true

          const subProjects = itemProjectsMap.get(m.uid) ?? new Set<string>()
          const subRefIds = itemRefIdsMap.get(m.uid) ?? new Set<string>()
          const subTitleBg = extractSubMatchBigrams(`${m.title} ${m.sourceTitle}`)
          let bestParent: CollectedItemMeta | null = null

          // Priority 1: Direct shared msg_xxx / ctx_xxx between chief and sub-item
          if (subRefIds.size > 0) {
            for (const c of chiefItems) {
              const chiefProjects = itemProjectsMap.get(c.uid) ?? new Set<string>()
              if (hasExplicitProjectConflict(subProjects, chiefProjects)) continue
              const chiefRefIds = itemRefIdsMap.get(c.uid)
              if (!chiefRefIds) continue
              let shared = false
              for (const rid of subRefIds) {
                if (chiefRefIds.has(rid)) {
                  shared = true
                  break
                }
              }
              if (shared) {
                bestParent = c
                break
              }
            }
          }

          // Priority 2: Orchestration handoff record referenced by chief item right before sub-item creation
          if (!bestParent && handoffMessagesMap.size > 0) {
            let bestHandoffScore = 0
            for (const c of chiefItems) {
              const chiefProjects = itemProjectsMap.get(c.uid) ?? new Set<string>()
              if (hasExplicitProjectConflict(subProjects, chiefProjects)) continue
              const chiefRefIds = itemRefIdsMap.get(c.uid)
              if (!chiefRefIds) continue
              for (const rid of chiefRefIds) {
                const ho = handoffMessagesMap.get(rid)
                if (!ho || !ho.createdAtMs) continue
                const delta = m.createdAt - ho.createdAtMs
                if (delta < -60_000 || delta > 15 * 60_000) continue
                const hoProjects = extractProjectProperNouns(
                  `${ho.subject} ${ho.body.slice(0, 400)}`,
                  discoveredProjectNames
                )
                if (hasExplicitProjectConflict(subProjects, hoProjects)) continue
                const hoOverlap = bigramOverlap(subTitleBg, extractSubMatchBigrams(ho.subject))
                const sharedProj =
                  subProjects.size > 0 && [...subProjects].every((p) => hoProjects.has(p))
                if (hoOverlap < 2 && !sharedProj) continue
                const proximityBoost = Math.max(0, 15 - Math.floor(Math.abs(delta) / 60_000))
                const score = hoOverlap * 10 + (sharedProj ? 25 : 0) + proximityBoost
                if (score > bestHandoffScore) {
                  bestHandoffScore = score
                  bestParent = c
                }
              }
            }
          }

          // Priority 3: Exact same chat_id (when unambiguous and not explicitly conflicting)
          if (!bestParent && m.chatId) {
            const sameChatChiefs = chiefItems.filter((c) => {
              if (c.chatId !== m.chatId) return false
              const chiefProjects = itemProjectsMap.get(c.uid) ?? new Set<string>()
              return !hasExplicitProjectConflict(subProjects, chiefProjects)
            })
            if (sameChatChiefs.length === 1) {
              bestParent = sameChatChiefs[0]
            }
          }

          // Priority 4: Stopword-stripped title similarity fallback with strict project-name conflict veto
          if (!bestParent) {
            let bestScore = 0
            let bestTimeDist = Number.POSITIVE_INFINITY
            for (const c of chiefItems) {
              const chiefProjects = itemProjectsMap.get(c.uid) ?? new Set<string>()
              if (hasProjectConflict(subProjects, chiefProjects)) continue
              const timeDelta = m.createdAt - c.createdAt
              if (timeDelta < -30 * 60_000 || timeDelta > 48 * 3600_000) continue
              const overlap = bigramOverlap(subTitleBg, chiefTitleBigrams.get(c.entryId)!)
              const mentionsBot = m.botName && c.doneMeans.includes(m.botName) ? 1 : 0
              const sharedProj =
                subProjects.size > 0 && [...subProjects].every((p) => chiefProjects.has(p))
              const tightNamedDispatch =
                overlap >= 2 && mentionsBot > 0 && timeDelta >= -60_000 && timeDelta <= 30 * 60_000
              if (overlap < 3 && !tightNamedDispatch && !(sharedProj && overlap >= 2)) continue
              const score = overlap + mentionsBot + (sharedProj ? 2 : 0)
              const timeDist = Math.abs(timeDelta)
              if (score > bestScore || (score === bestScore && timeDist < bestTimeDist)) {
                bestScore = score
                bestTimeDist = timeDist
                bestParent = c
              }
            }
          }

          if (bestParent) {
            if (bestParent.number) entry.parentItemNumber = bestParent.number
            const parentEntry = allEntriesMap.get(bestParent.entryId)
            if (parentEntry) {
              parentEntry.subItemCount = (parentEntry.subItemCount ?? 0) + 1
            }
            let children = parentToChildrenUids.get(bestParent.uid)
            if (!children) {
              children = []
              parentToChildrenUids.set(bestParent.uid, children)
            }
            children.push(m.uid)
          }
        }
      }

      // Enrich every formal item with objective progress+ETA, multi-source deliverables, and latestSummary
      // (aggregating main item + linked specialist sub-items + orchestration worker dispatches).
      const knownWorkspaceList = [...knownWorkspaces]
      const metaByUid = new Map<string, CollectedItemMeta>()
      for (const m of collectedItemsMeta) metaByUid.set(m.uid, m)

      for (const meta of collectedItemsMeta) {
        const entry = allEntriesMap.get(meta.entryId)
        if (!entry) continue

        const childUids = parentToChildrenUids.get(meta.uid) ?? []
        const scopeUids = [meta.uid, ...childUids]

        const dlvSources: DeliverableTextSource[] = []
        const explicitLinks: Array<{ kind: string; ref: string }> = []
        const dispatchIds = new Set<string>()
        const referencedMsgIds = new Set<string>()
        const progressChunks: string[] = []
        let latestWaitingNote = ''
        let mainEnteredWaiting = false
        let mainWaitingNoteCleared = false
        let summaryCandidates: Array<{ ts: number; priority: number; text: string }> = []

        for (const uid of scopeUids) {
          const isChild = uid !== meta.uid
          const closeNote = itemCloseNotes.get(uid)
          if (closeNote) {
            dlvSources.push({ text: closeNote, source: isChild ? 'sub:close_note' : 'close_note' })
            summaryCandidates.push({ ts: now, priority: isChild ? 2 : 3, text: closeNote })
            for (const m of closeNote.matchAll(MSG_ID_REF_RE)) referencedMsgIds.add(m[1])
            for (const m of closeNote.matchAll(DISPATCH_ID_REF_RE)) dispatchIds.add(m[1])
          }

          const dm = itemDoneMeans.get(uid)
          if (dm) {
            dlvSources.push({
              text: dm,
              source: isChild ? 'sub:done_means' : 'done_means',
              requireExisting: true
            })
          }

          for (const lk of itemLinksMap.get(uid) ?? []) {
            explicitLinks.push(lk)
            if (lk.kind === 'dispatch' && lk.ref) {
              dispatchIds.add(lk.ref)
            }
          }

          const evList = itemFullEventsMap.get(uid) ?? []
          for (const ev of evList) {
            const evData = safeJsonParse(ev.data)
            const evActor = safeJsonParse(ev.actor)
            if (!evData) continue
            const isOwnerActor = evActor?.kind === 'owner'

            if (ev.kind === 'linked' && Array.isArray(evData.links)) {
              for (const rawLk of evData.links) {
                if (typeof rawLk === 'string' && rawLk.startsWith('dispatch:')) {
                  dispatchIds.add(rawLk.slice('dispatch:'.length))
                }
              }
            }

            const textVal = typeof evData.text === 'string' ? evData.text.trim() : ''
            const noteVal = typeof evData.note === 'string' ? evData.note.trim() : ''
            const imagesArr = Array.isArray(evData.images)
              ? (evData.images as Array<{ path?: string }>)
              : undefined

            // Unconditionally update latestWaitingNote whenever main item enters `waiting`
            // (empty note clears stale earlier dispatch note so fake countdown is never shown).
            if (ev.kind === 'status' && (evData.to === 'waiting' || evData.status === 'waiting')) {
              if (!isChild) {
                mainEnteredWaiting = true
                latestWaitingNote = noteVal
                mainWaitingNoteCleared = noteVal.length === 0
              } else if (!mainEnteredWaiting && noteVal && !latestWaitingNote) {
                latestWaitingNote = noteVal
              }
            }

            if (textVal || (imagesArr && imagesArr.length > 0)) {
              dlvSources.push({
                text: textVal,
                source: isChild ? `sub:${ev.kind}` : ev.kind,
                timestamp: ev.created_at,
                ...(imagesArr ? { images: imagesArr } : {})
              })
              if (ev.kind !== 'made') {
                progressChunks.push(textVal)
                // Collect substantive summary candidates (prefer non-attachment bot comments)
                if (textVal && !textVal.startsWith('@') && !textVal.startsWith('You said in chat:')) {
                  summaryCandidates.push({
                    ts: ev.created_at,
                    priority: isOwnerActor ? 0 : isChild ? 1 : 2,
                    text: textVal
                  })
                }
              }
              for (const m of textVal.matchAll(MSG_ID_REF_RE)) referencedMsgIds.add(m[1])
              for (const m of textVal.matchAll(DISPATCH_ID_REF_RE)) dispatchIds.add(m[1])
            }

            if (noteVal) {
              dlvSources.push({
                text: noteVal,
                source: isChild ? `sub:${ev.kind}:note` : `${ev.kind}:note`,
                timestamp: ev.created_at
              })
              progressChunks.push(noteVal)
              summaryCandidates.push({
                ts: ev.created_at,
                priority: isChild ? 0 : 1,
                text: noteVal
              })
              for (const m of noteVal.matchAll(MSG_ID_REF_RE)) referencedMsgIds.add(m[1])
              for (const m of noteVal.matchAll(DISPATCH_ID_REF_RE)) dispatchIds.add(m[1])
            }
          }
        }

        // Pull orchestration.db worker dispatches & worker_done/botAnswer texts
        let dispatchCompleted = 0
        let dispatchTotal = 0
        const subUnitTimeline: Array<{ createdAt: number; completedAt?: number }> = []
        for (const dId of dispatchIds) {
          const wd = dispatchStateMap.get(dId)
          if (wd) {
            dispatchTotal++
            const settled = SETTLED_DISPATCH_STATES.has(wd.state)
            if (settled) {
              dispatchCompleted++
            }
            if (wd.createdAtMs > 0) {
              subUnitTimeline.push({
                createdAt: wd.createdAtMs,
                ...(settled && wd.updatedAtMs > 0 ? { completedAt: wd.updatedAtMs } : {})
              })
            }
            if (wd.worktreePath) {
              dlvSources.push({
                text: wd.worktreePath,
                source: 'orchestration:worktree',
                timestamp: wd.updatedAtMs || wd.createdAtMs || undefined,
                requireExisting: true
              })
            }
          }
          for (const msg of dispatchMessagesMap.get(dId) ?? []) {
            if (msg.body) {
              dlvSources.push({
                text: msg.body,
                source: 'orchestration:worker_done',
                timestamp: msg.createdAtMs || undefined
              })
              progressChunks.push(msg.body)
              summaryCandidates.push({
                ts: msg.createdAtMs || meta.createdAt + 1,
                priority: 1,
                text: msg.body
              })
            }
            if (msg.reportPath) {
              dlvSources.push({
                text: msg.reportPath,
                source: 'orchestration:report',
                timestamp: msg.createdAtMs || undefined,
                requireExisting: true
              })
            }
          }
        }

        for (const msgId of referencedMsgIds) {
          for (const msg of requestIdMessagesMap.get(msgId) ?? []) {
            if (msg.body) {
              dlvSources.push({
                text: msg.body,
                source: 'orchestration:botAnswer',
                timestamp: msg.createdAtMs || undefined
              })
              progressChunks.push(msg.body)
            }
          }
        }

        // Compute sub-unit completion ratio (child sub-items + unique worker dispatches)
        let subItemsDone = 0
        for (const cUid of childUids) {
          const cEntry = allEntriesMap.get(`item:${cUid}`)
          const cMeta = metaByUid.get(cUid)
          const done = Boolean(cEntry && (cEntry.status === 'done' || cEntry.status === 'canceled'))
          if (done) subItemsDone++
          if (cMeta) {
            subUnitTimeline.push({
              createdAt: cMeta.createdAt,
              ...(done && cMeta.closedAt ? { completedAt: cMeta.closedAt } : {})
            })
          }
        }
        const subUnitsTotal = childUids.length + dispatchTotal
        const subUnitsCompleted = subItemsDone + dispatchCompleted

        // Detect sequential follow-up wave (e.g. a later sub-unit started AFTER an earlier sub-unit finished)
        // so progress NEVER regresses when dispatching review/polish follow-up sub-tasks.
        let minStagePercent: number | undefined
        if (subUnitsCompleted >= 1 && subUnitsTotal >= 2 && subUnitTimeline.length >= 2) {
          const earliestCompleted = subUnitTimeline
            .map((u) => u.completedAt)
            .filter((t): t is number => typeof t === 'number' && t > 0)
            .reduce((acc, t) => Math.min(acc, t), Number.POSITIVE_INFINITY)
          const latestCreated = subUnitTimeline.reduce((acc, u) => Math.max(acc, u.createdAt), 0)
          if (earliestCompleted < Number.POSITIVE_INFINITY && latestCreated >= earliestCompleted) {
            minStagePercent = 75
          }
        }

        entry.progress = analyzeProgressAndEta({
          status: entry.status,
          difficultyLevel: entry.difficulty.level,
          createdAt: meta.createdAt,
          nowMs: now,
          hasDispatch: dispatchIds.size > 0 || childUids.length > 0 || referencedMsgIds.size > 0,
          subUnitsTotal,
          subUnitsCompleted,
          latestProgressText: progressChunks.join('\n'),
          waitingNote: latestWaitingNote,
          waitingNoteExplicitlyCleared: mainWaitingNoteCleared,
          ...(minStagePercent !== undefined ? { minStagePercent } : {})
        })

        const deliverables = mineDeliverables({
          sources: dlvSources,
          explicitLinks,
          knownWorkspaces: knownWorkspaceList
        })
        if (deliverables.length > 0) {
          entry.deliverables = deliverables
        }

        if (summaryCandidates.length > 0) {
          summaryCandidates.sort((a, b) => b.priority - a.priority || b.ts - a.ts)
          const cleaned = stripInternalIdsFromSummary(summaryCandidates[0].text, 220)
          if (cleaned) {
            entry.latestSummary = cleaned
          }
        }
      }

      for (const ev of eventRows) {
        const evUid = typeof ev.item_uid === 'string' ? ev.item_uid : ''
        const evKind = typeof ev.kind === 'string' ? ev.kind : ''
        const evCreatedAt =
          typeof ev.created_at === 'number' && Number.isFinite(ev.created_at) ? ev.created_at : now
        const actor = safeJsonParse(ev.actor)
        const data = safeJsonParse(ev.data)
        const isOwner = actor?.kind === 'owner'
        const isNeedsYou =
          evKind === 'status' && (data?.to === 'needs_you' || data?.status === 'needs_you')

        const itemNumber = typeof ev.item_number === 'number' ? ev.item_number : 0
        const itemTitle =
          typeof ev.item_title === 'string' && ev.item_title.trim()
            ? ev.item_title
            : `事项 ${evUid.slice(0, 8)}`
        const botId = typeof ev.owner_bot_id === 'string' ? ev.owner_bot_id : ''
        const botName = formatBotLabel(botId, botNames)

        if (isOwner) {
          ownerActions++
          const desc = describeOwnerEvent(evKind, data)
          decisionEvents.push({
            id: `ev:owner:${ev.id}`,
            itemUid: evUid,
            itemNumber,
            itemTitle,
            botId,
            botName,
            kind: 'owner_action',
            eventKind: evKind,
            label: desc.label,
            note: desc.note,
            createdAt: evCreatedAt,
            timeStr: formatLocalTime(evCreatedAt)
          })
        }

        if (isNeedsYou) {
          needsYouEvents++
          const note =
            typeof data?.note === 'string'
              ? firstLineSummary(data.note, 90)
              : typeof data?.cause === 'string'
                ? firstLineSummary(data.cause, 90)
                : ''
          decisionEvents.push({
            id: `ev:needs:${ev.id}`,
            itemUid: evUid,
            itemNumber,
            itemTitle,
            botId,
            botName,
            kind: 'needs_you',
            eventKind: evKind,
            label: '进入 Needs you 卡点',
            note,
            createdAt: evCreatedAt,
            timeStr: formatLocalTime(evCreatedAt)
          })
        }
      }
    } catch {
      warnings.push('无法读取事项库（bot-items.sqlite），任务与决策统计已降级为空')
    }
  } else {
    warnings.push('未检测到本机事项库（bot-items.sqlite），任务与决策统计已降级为空')
  }

  // 5. Merge 3-channel messages into allEntries, promoting ONLY genuine unfiled leads
  //    (sessions with NO formal Orca item on `date`, 1 representative lead per session, zero AI echoes).
  const promotedUnfiledSessions = new Set<string>()
  for (const msg of rawChannelMessages) {
    if (allEntriesMap.has(msg.id)) continue

    // Backfill botId from chatToBotId if sessionMeta didn't have launchDirectory/botId
    let botId = msg.botId
    let botName = msg.botName
    if (!botId && chatToBotId.has(msg.sessionId)) {
      botId = chatToBotId.get(msg.sessionId)!
      botName = formatBotLabel(botId, botNames)
    }

    const sessionHasItem = dayItemChatIds.has(msg.sessionId)
    const alreadyConfirmed = Boolean(confirmStore[msg.id])
    let isUnfiledLead = false
    if (
      !msg.isBotEcho &&
      !sessionHasItem &&
      isUnfiledLeadCandidate(msg.rawText) &&
      (!promotedUnfiledSessions.has(msg.sessionId) || alreadyConfirmed)
    ) {
      isUnfiledLead = true
      promotedUnfiledSessions.add(msg.sessionId)
    }

    const status = msg.isBotEcho
      ? 'bot_echo'
      : isUnfiledLead
        ? msg.kind === 'wx_directive'
          ? 'wx_direct'
          : msg.kind
        : msg.isSubstantive
          ? 'chat_turn'
          : 'chat_ack'

    const msgEntry = enrichEntry({
      id: msg.id,
      kind: msg.kind,
      isCommand: isUnfiledLead,
      isUnfiledLead,
      isBotEcho: msg.isBotEcho,
      title: msg.title,
      rawText: msg.rawText,
      sessionId: msg.sessionId,
      sessionTitle: msg.sessionTitle,
      channel: msg.channel,
      channelLabel: CHANNEL_LABELS[msg.channel],
      botId,
      botName,
      status,
      statusLabel: STATUS_LABELS[status] ?? status,
      date,
      crossDay: false,
      issuedAt: msg.timestamp,
      timestamp: msg.timestamp
    })
    if (isUnfiledLead && msg.rawText) {
      const leadDlvs = mineDeliverables({
        sources: [{ text: msg.rawText, source: 'lead', requireExisting: true }],
        knownWorkspaces: [...knownWorkspaces]
      })
      if (leadDlvs.length > 0) {
        msgEntry.deliverables = leadDlvs
      }
    }
    allEntriesMap.set(msg.id, msgEntry)
  }

  const allEntries = [...allEntriesMap.values()].sort((a, b) => {
    const rankDiff = statusSortRank(a) - statusSortRank(b)
    if (rankDiff !== 0) return rankDiff
    return b.timestamp - a.timestamp
  })

  // Focused "今日任务" stream: formal Orca items + genuine unfiled leads
  const confirmations = allEntries.filter((e) => e.kind === 'item' || e.isUnfiledLead)
  const primaryConfirmations = confirmations.filter((e) => !e.isSubItem)
  const satisfaction = computeSatisfactionStats(allEntries)

  const botWorkload = [...botWorkloadMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name)
  )
  const ownerTotal = pc + wx + mb
  const tasksTotal = tasksDone + tasksNeedsYou + tasksActive + tasksCanceled
  const completionPct = tasksTotal > 0 ? Math.round((tasksDone / tasksTotal) * 1000) / 10 : 0
  const decisionsTotal = ownerActions + needsYouEvents + rules.length
  const backgroundTotal = botMail + worker
  const rawWakeups = ownerTotal + backgroundTotal

  const activePendingCount = primaryConfirmations.filter((c) => !c.finished).length
  const pendingRatingCount = primaryConfirmations.filter((c) => c.finished && !c.confirmed).length
  const unconfirmedCount = activePendingCount + pendingRatingCount

  const availableDates = [...availableDateSet]
    .filter((d) => isValidDateKey(d))
    .sort((a, b) => b.localeCompare(a))

  return {
    date,
    today,
    generatedAt: now,
    availableDates,
    warnings,
    kpi: {
      ownerMessages: {
        total: ownerTotal,
        pc,
        wx,
        mb,
        wxAttachments,
        distinctSessions: distinctSessionIds.size
      },
      tasks: {
        total: tasksTotal,
        done: tasksDone,
        needsYou: tasksNeedsYou,
        active: tasksActive,
        canceled: tasksCanceled,
        completionPct
      },
      decisions: {
        total: decisionsTotal,
        ownerActions,
        needsYouEvents,
        rules: rules.length
      },
      background: {
        total: backgroundTotal,
        botMail,
        worker
      },
      funnel: {
        rawWakeups,
        ownerMessages: ownerTotal,
        tasks: tasksTotal,
        decisions: decisionsTotal
      }
    },
    satisfaction,
    settings: {
      autoSyncCalendar
    },
    hourly,
    hourlySummary,
    botWorkload,
    rules,
    decisionEvents,
    timeline,
    confirmations,
    allEntries,
    activePendingCount,
    pendingRatingCount,
    todayActivePendingCount: activePendingCount,
    todayPendingRatingCount: pendingRatingCount,
    unconfirmedCount,
    todayUnconfirmedCount: unconfirmedCount,
    primaryMemorySource: memoryInfo.source
  }
}
