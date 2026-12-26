import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import * as path from 'node:path'
import type { DeliverableItem, DeliverableKind, OpenDeliverableOutput } from './protocol.ts'

export type OpenExecOptions = {
  windowsVerbatimArguments?: boolean
}

export type OpenExecutor = (
  command: string,
  args: readonly string[],
  options?: OpenExecOptions
) => Promise<void>

export const DANGEROUS_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.msi',
  '.scr',
  '.com',
  '.js',
  '.mjs',
  '.cjs',
  '.sh',
  '.hta',
  '.lnk',
  '.reg',
  '.dll',
  '.wsf',
  '.wsh',
  '.pif',
  '.cpl',
  '.scf',
  '.url',
  '.jar',
  '.py',
  '.pyw',
  '.inf'
])

const HTML_EXTENSIONS = new Set(['.html', '.htm'])
const DOC_EXTENSIONS = new Set(['.docx', '.doc', '.md', '.pdf', '.xlsx', '.xls', '.pptx', '.ppt', '.csv', '.txt'])
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'])

/**
 * Strict allowlist of safe document/media file extensions allowed for direct OS open.
 * Every other extension (including executables, scripts, archives, or extensionless files)
 * is unconditionally downgraded to `reveal` (highlight in Explorer/Finder).
 */
export const SAFE_DIRECT_OPEN_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.md',
  '.txt',
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.csv',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.gif'
])

const FORMAL_ATTACHMENT_DOC_EXTENSIONS = new Set([
  '.docx',
  '.doc',
  '.pdf',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.html',
  '.htm',
  '.csv'
])

const NOISE_URL_HOSTS = new Set([
  'youtube-nocookie.com',
  'www.youtube-nocookie.com'
])

const REFERENCE_HOSTS = new Set([
  'bilibili.com',
  'www.bilibili.com',
  'm.bilibili.com',
  'b23.tv',
  'mp.weixin.qq.com',
  'youtube.com',
  'www.youtube.com',
  'youtu.be',
  'zhihu.com',
  'www.zhihu.com',
  'zhuanlan.zhihu.com',
  'xiaohongshu.com',
  'www.xiaohongshu.com',
  'douyin.com',
  'www.douyin.com',
  'weibo.com',
  'www.weibo.com',
  'toutiao.com',
  'www.toutiao.com',
  'arxiv.org',
  'doi.org'
])

const NOISE_PATH_PATTERNS: RegExp[] = [
  /(?:^|[\\/])\.system_generated(?:[\\/]|$)/i,
  /(?:^|[\\/])node_modules(?:[\\/]|$)/i,
  /(?:^|[\\/])acp-temp(?:[\\/]|$)/i,
  /(?:^|[\\/])\.git(?:[\\/]|$)/i,
  /(?:^|[\\/])__pycache__(?:[\\/]|$)/i,
  /(?:^|[\\/])\.venv(?:[\\/]|$)/i,
  /(?:^|[\\/])(?:scratch|chat-scratch)(?:[\\/]|$)/i,
  /(?:^|[\\/])AppData[\\/]Local[\\/](?:Temp|Microsoft[\\/]WinGet)(?:[\\/]|$)/i,
  /^[A-Za-z]:[\\/]Windows(?:[\\/]|$)/i,
  /(?:^|[\\/])src(?:[\\/]|$)/i,
  /(?:^|[\\/])agy-sessions(?:[\\/]|$)/i,
  /(?:^|[\\/])brain(?:[\\/]|$)/i,
  /(?:^|[\\/])\.orca[\\/]bots[\\/]/i,
  /\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$/i,
  /(?:^|[\\/])bot\.json$/i,
  /(?:^|[\\/])(?:SOUL|MEMORY)\.md$/i,
  /\.\.\./,
  /[、{}]/
]

const GENERIC_BARE_ROOT_PATTERNS: RegExp[] = [
  /^[A-Za-z]:[\\/]?$/,
  /^[A-Za-z]:[\\/]Users(?:[\\/][^\\/]+(?:[\\/](?:Desktop|Downloads|Documents))?)?$/i,
  /^[A-Za-z]:[\\/](?:Projects|Workspace|Obsidian|Notes|Sync)$/i,
  /^\/(?:Users|home)(?:\/[^/]+(?:\/(?:Desktop|Downloads|Documents))?)?$/i
]

const BEFORE_OR_DRAFT_IMAGE_RE =
  /(?:[\\/]before[\\/]|[_-]before\.(?:png|jpe?g|webp|svg|gif)$|[\\/](?:draft|drafts|old|archive)[\\/]|(?:初稿|草稿|draft)\.(?:png|jpe?g|webp|svg|gif)$)/i

const ATTACHMENT_DIR_RE = /(?:^|[\\/])agent-session-attachments(?:[\\/]|$)/i

const ATTACHMENT_PROMPT_WRAPPER_NAME_RE =
  /^(?:prompt|dispatch|fix|reply|spec|context|message|pasted|clipboard|input|note|item\d+-note|orca-paste)(?:[-_ .]|$)|^[0-9a-f-]{16,}\.(?:txt|md)$/i

const TRAILING_PUNCT_RE = /[)`'"”’】》>\].,，、。；;：:!?！？]+$/

export function isAttachmentPromptWrapper(targetPath: string): boolean {
  if (!ATTACHMENT_DIR_RE.test(targetPath)) return false
  const base = path.basename(targetPath)
  const ext = path.extname(base).toLowerCase()
  if (ext === '.txt') return true
  if (ext === '.md') {
    return ATTACHMENT_PROMPT_WRAPPER_NAME_RE.test(base)
  }
  return false
}

export function isGenericBareRootDir(targetPath: string): boolean {
  const cleaned = targetPath.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return true
  for (const re of GENERIC_BARE_ROOT_PATTERNS) {
    if (re.test(cleaned)) return true
  }
  return false
}

export function isNoisePath(targetPath: string, isImage = false): boolean {
  const normalized = targetPath.trim()
  if (!normalized) return true
  if (isGenericBareRootDir(normalized)) return true
  // Reject prose glued into space-containing path segments (e.g. "shared-scripts 下的 content_preflight.py")
  if (/\s(?:下的|里的|中的|内的|以及|或者)\s/.test(normalized)) return true
  for (const re of NOISE_PATH_PATTERNS) {
    if (re.test(normalized)) return true
  }
  const ext = path.extname(normalized).toLowerCase()
  if ((isImage || IMAGE_EXTENSIONS.has(ext)) && BEFORE_OR_DRAFT_IMAGE_RE.test(normalized)) {
    return true
  }
  if (ATTACHMENT_DIR_RE.test(normalized)) {
    if (isImage || IMAGE_EXTENSIONS.has(ext)) return false
    if (FORMAL_ATTACHMENT_DOC_EXTENSIONS.has(ext)) return false
    if (ext === '.md' && !isAttachmentPromptWrapper(normalized)) return false
    return true
  }
  return false
}

export function isNoiseUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr)
    const host = u.hostname.toLowerCase()
    if (NOISE_URL_HOSTS.has(host)) return true
    for (const nh of NOISE_URL_HOSTS) {
      if (host.endsWith(`.${nh}`)) return true
    }
    return false
  } catch {
    return true
  }
}

export function isReferenceUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr)
    const host = u.hostname.toLowerCase()
    if (REFERENCE_HOSTS.has(host)) return true
    for (const ref of REFERENCE_HOSTS) {
      if (host.endsWith(`.${ref}`)) return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * Strip internal Orca message/dispatch/session identifiers from delivery summaries
 * so the owner can read the conclusion cleanly without internal ID noise.
 */
export function stripInternalIdsFromSummary(raw: string, maxLen = 220): string {
  let out = raw.replace(/\r?\n+/g, ' ')
  // Remove parenthesized internal IDs first: （msg_xxx）、(dispatch:ctx_xxx)、(orca_session_id:...)
  out = out.replace(
    /[（(]\s*(?:(?:msg|ctx|task)_[a-z0-9]{4,}|dispatch\s*:\s*ctx_[a-z0-9]{4,}|orca_session_id\s*:\s*[a-z0-9-]{8,})\s*[)）]/gi,
    ''
  )
  // Remove standalone internal IDs (uniform {4,} length threshold)
  out = out.replace(/\bdispatch\s*:\s*ctx_[a-z0-9]{4,}\b/gi, '')
  out = out.replace(/\borca_session_id\s*:\s*[a-z0-9-]{8,}\b/gi, '')
  out = out.replace(/\b(?:msg|ctx|task)_[a-z0-9]{4,}\b/gi, '')
  // Strip lightweight markdown markers while preserving readable content
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
  // Clean up orphaned leading/trailing punctuation inside parentheses (e.g. "（，Gemini..." -> "（Gemini...")
  out = out.replace(/([（(])\s*[，,、；;：:]+\s*/g, '$1')
  out = out.replace(/\s*[，,、；;：:]+\s*([)）])/g, '$1')
  // Clean up dangling empty parens / redundant punctuation
  out = out.replace(/[（(]\s*[，,、；;：:]*\s*[)）]/g, '')
  out = out.replace(/([，,；;])\s*[，,；;]+/g, '$1')
  out = out.replace(/\s+/g, ' ').trim()
  if (out.length <= maxLen) return out
  return out.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…'
}

export type DeliverableTextSource = {
  text: string
  source: string
  /** Optional event timestamp (ms) for recency-first deliverable ordering. */
  timestamp?: number
  /** If true, missing local paths are not emitted (e.g., done_means wish-list). */
  requireExisting?: boolean
  images?: Array<{ path?: string }>
}

export type MineDeliverablesInput = {
  sources: readonly DeliverableTextSource[]
  explicitLinks?: ReadonlyArray<{ kind: string; ref: string }>
  knownWorkspaces?: readonly string[]
  platform?: NodeJS.Platform
  fileExists?: (p: string) => boolean
  fileStat?: (p: string) => { isFile: () => boolean; isDirectory: () => boolean } | null
  readTextFile?: (p: string) => string | null
  listSubDirs?: (p: string) => string[]
}

function defaultListSubDirs(p: string): string[] {
  try {
    return readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .slice(0, 60)
  } catch {
    return []
  }
}

function defaultFileStat(p: string): { isFile: () => boolean; isDirectory: () => boolean } | null {
  try {
    const s = statSync(p)
    return {
      isFile: () => s.isFile(),
      isDirectory: () => s.isDirectory()
    }
  } catch {
    return null
  }
}

function defaultReadSmallText(p: string): string | null {
  try {
    const s = statSync(p)
    if (!s.isFile() || s.size > 256 * 1024) return null
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

function cleanMatchedToken(raw: string): string {
  let out = raw.trim().replace(/^[`'"（(【\[]+/, '')
  out = out.replace(/[.,，、。；;：:!?！？`'"”’》>\]）)】)]+$/, (tail) => {
    // Preserve balanced closing brackets/parens that belong to the filename itself
    return tail
  })
  // Strip trailing non-bracket punctuation first
  out = out.replace(/[`'"”’》>.,，、。；;：:!?！？]+$/, '')
  // Balance trailing closing parens/brackets only if unmatched
  let changed = true
  while (changed) {
    changed = false
    if (out.endsWith(')') && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) {
      out = out.slice(0, -1)
      changed = true
    } else if (out.endsWith('）') && (out.match(/（/g)?.length ?? 0) < (out.match(/）/g)?.length ?? 0)) {
      out = out.slice(0, -1)
      changed = true
    } else if (out.endsWith('】') && (out.match(/【/g)?.length ?? 0) < (out.match(/】/g)?.length ?? 0)) {
      out = out.slice(0, -1)
      changed = true
    } else if (out.endsWith(']') && (out.match(/\[/g)?.length ?? 0) < (out.match(/\]/g)?.length ?? 0)) {
      out = out.slice(0, -1)
      changed = true
    } else if (TRAILING_PUNCT_RE.test(out) && !/[)）\]】]$/.test(out)) {
      out = out.replace(TRAILING_PUNCT_RE, '')
      changed = true
    }
  }
  return out.trim()
}

export function classifyPathKind(
  targetPath: string,
  stat: { isFile: () => boolean; isDirectory: () => boolean } | null
): DeliverableKind | null {
  if (stat?.isDirectory()) return 'folder'
  const ext = path.extname(targetPath).toLowerCase()
  if (HTML_EXTENSIONS.has(ext)) return 'html'
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (DOC_EXTENSIONS.has(ext)) return 'doc'
  // Never fall back to classifying executables/scripts (.exe/.bat/.vbs/.ps1/.sh/.dll/.py/etc.) or unknown files as 'doc'
  if (stat?.isFile()) return null
  if (!ext) return 'folder'
  return null
}

function isAbsoluteForPlatform(p: string, platform: NodeJS.Platform): boolean {
  if (!p || p.includes('\0')) return false
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
  }
  return path.posix.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)
}

function normalizePathForPlatform(p: string, platform: NodeJS.Platform): string {
  const cleaned = p.trim()
  if (platform === 'win32' || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    const norm = path.win32.normalize(cleaned.replaceAll('/', '\\'))
    return /^[A-Za-z]:\\$/.test(norm) ? norm : norm.replace(/\\+$/, '')
  }
  const norm = path.posix.normalize(cleaned)
  return norm === '/' ? norm : norm.replace(/\/+$/, '')
}

function buildWebsiteLabel(urlStr: string, isRef: boolean): string {
  try {
    const u = new URL(urlStr)
    const hostPort = u.host
    const pathname = u.pathname && u.pathname !== '/' ? u.pathname : ''
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
      return `本地服务 ${hostPort}${pathname}`.slice(0, 44)
    }
    if (u.hostname.toLowerCase() === 'github.com') {
      const segs = pathname.split('/').filter(Boolean)
      if (segs.length >= 4 && segs[2] === 'pull') {
        return `GitHub PR ${segs[1]}#${segs[3]}`
      }
      if (segs.length >= 2) {
        return `GitHub ${segs[0]}/${segs[1]}`
      }
    }
    const short = `${hostPort}${pathname}`.slice(0, 40)
    return isRef ? `参考链接 · ${short}` : short
  } catch {
    return urlStr.slice(0, 40)
  }
}

function buildPathLabel(targetPath: string, kind: DeliverableKind): string {
  const norm = targetPath.replace(/[\\/]+$/, '')
  const parts = norm.split(/[\\/]/).filter(Boolean)
  const base = parts[parts.length - 1] || norm
  if (kind === 'folder') {
    if (parts.length >= 2) {
      return `${parts[parts.length - 2]}/${base}`
    }
    return base
  }
  return base
}

/**
 * Extract clean absolute workspace roots from raw `agent_session_records` / `worker_dispatches` strings.
 * Handles Orca's `<uuid>::<path>` format without hardcoding any user or drive paths.
 */
export function extractWorkspacePath(raw: string): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const idx = trimmed.indexOf('::')
  const candidate = idx >= 0 ? trimmed.slice(idx + 2).trim() : trimmed
  if (!candidate) return null
  if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('/')) {
    return candidate
  }
  return null
}

const SYNC_DIR_HINT_RE = /obsidian|vault|notes|sync|同步|知识库|文档/i
const SYNC_VAULT_ROOT_RE = /obsidian|vault|同步|知识库|(?:^|[\s_-])sync(?:$|[\s_-])/i
const EXCLUDED_REL_ROOT_BASES_RE =
  /^(?:users|home|desktop|downloads|documents|projects|workspace|workspaces|repos|tmp|var|opt|src|app|docs|orca|appdata|roaming|local|main|master|dev|develop|release|worktrees|bots|bot-\d+|chat-scratch|acp-temp)$/i

function isBareContainerOrSyncRoot(normPath: string): boolean {
  const trimmed = normPath.replace(/[\\/]+$/, '')
  if (!trimmed) return true
  // Top-level drive container / sync root (depth === 1 on Windows, e.g. "E:\Projects", "E:\Sync Vault")
  if (/^[A-Za-z]:[\\/][^\\/]+$/.test(trimmed)) return true
  // Explicit sync/vault root directory (e.g. "E:\demo-workspace\Sync Vault"), never concrete depth >= 2 project repos
  const base = trimmed.split(/[\\/]/).pop() ?? ''
  if (SYNC_VAULT_ROOT_RE.test(base)) return true
  return false
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findSyncRoots(knownWorkspaces: readonly string[]): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  for (const ws of knownWorkspaces) {
    const extracted = extractWorkspacePath(ws) ?? ws
    if (!extracted) continue
    const key = extracted.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const base = extracted.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
    if (SYNC_DIR_HINT_RE.test(base)) {
      roots.unshift(extracted)
    } else {
      roots.push(extracted)
    }
  }
  return roots
}

const HTTP_URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\u4e00-\u9fff\uff00-\uffef()[\]{}]+/gi
const FILE_URL_RE = /file:\/\/\/([A-Za-z]:\/[^\s<>"'`\r\n{}，,、。；;]+|[^\s<>"'`\r\n{}，,、。；;]+)/gi
const BARE_LOCALHOST_RE = /(?<![A-Za-z0-9/:.-])(?:127\.0\.0\.1|localhost):(\d{2,5})(\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?/gi

// Safe path character & balanced bracket groups (allow paired (...)/(...)/【...】 inside filenames; exclude 、 and {})
const WIN_CHAR = '[^\\\\/:*?"<>|\\r\\n`"\'，,、。；;：:！!？?{}\\[\\]()（）【】\\s]'
const PAREN_GROUP =
  '(?:\\([^\\\\/:*?"<>|\\r\\n`"\'，,、。；;{}()\\s]+\\)|（[^\\\\/:*?"<>|\\r\\n`"\'，,、。；;{}（）\\s]+）|【[^\\\\/:*?"<>|\\r\\n`"\'，,、。；;{}【】\\s]+】)'
const WIN_NO_SPACE_SEG = `(?:${WIN_CHAR}|${PAREN_GROUP})+`

// Matches Windows absolute paths without spaces (left-bounded to block "data:/app/data" -> "a:/app/data")
const WIN_ABS_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_./\\\\-])[A-Za-z]:(?:\\\\(?:${WIN_NO_SPACE_SEG}\\\\)*${WIN_NO_SPACE_SEG}|\\/(?:${WIN_NO_SPACE_SEG}\\/)*${WIN_NO_SPACE_SEG})`,
  'g'
)

// Capture Windows paths allowing at most 1-2 spaces per segment (e.g. "D:\Sync Vault\AI 看板说明书.md") without swallowing prose or 、/{}
const WIN_SEG = `${WIN_NO_SPACE_SEG}(?: (?!下的\\s|里的\\s|中的\\s|内的\\s)${WIN_NO_SPACE_SEG}){0,2}`
const WIN_SPACE_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_./\\\\-])[A-Za-z]:[\\\\/](?:${WIN_SEG}[\\\\/])*${WIN_SEG}\\.(?:html|htm|docx|doc|md|pdf|xlsx|xls|pptx|ppt|csv|txt|png|jpg|jpeg|webp|svg|gif)(?=$|[\\s\`"'，,、。；;）)】\\]：:！!？?{}])`,
  'gi'
)
// Matches drive-level single-space root subdirectories (e.g. "E:\Sync Vault\2026年度架构方案"); requires real disk existence!
const WIN_DRIVE_SINGLE_SPACE_DIR_RE = new RegExp(
  `(?<![A-Za-z0-9_./\\\\-])[A-Za-z]:[\\\\/]${WIN_NO_SPACE_SEG} ${WIN_NO_SPACE_SEG}(?:[\\\\/]${WIN_NO_SPACE_SEG})+`,
  'g'
)
const POSIX_ABS_PATH_RE =
  /(?:^|[\s(`"'：:（【])(\/(?:Users|home|tmp|var|opt|srv|Volumes|mnt)\/[^\s`"'<>|*?，,、。；;{}）)】\]]+)/g
// Generic relative path with slash and known extension (e.g. "docs/release/REPORT.md")
const REL_SLASH_FILE_RE = new RegExp(
  `(?:^|[\\s\`"'（(【：:])(${WIN_NO_SPACE_SEG}(?:[\\\\/]${WIN_NO_SPACE_SEG})+\\.(?:html|htm|docx|doc|md|pdf|xlsx|xls|pptx|ppt|csv|txt|png|jpg|jpeg|webp|svg|gif))(?=$|[\\s\`"'，,、。；;）)】\\]：:！!？?{}])`,
  'gi'
)
// Support both @"path with spaces" and @C:\path\with（parens）.docx
const AT_ATTACHMENT_RE = /@(?:"([^"\r\n]+)"|([A-Za-z]:[\\/][^\s\r\n]+|\/[^\s\r\n]+))/g

const CLOSED_PORT_RE_1 =
  /(?:临时|旧|原|预览)[^。\n，,；;]{0,14}?(?<!\d)(\d{4,5})(?!\d)[^。\n，,；;]{0,14}?(?:已关闭|已停用|已停止|已下线|停掉)/g
const CLOSED_PORT_RE_2 =
  /(?<!\d)(\d{4,5})(?!\d)\s*(?:端口|预览|服务)?\s*(?:已关闭|已停用|已停止|已下线)/g
const CLOSED_PORT_RE_3 =
  /(?:关闭|停用|下线)(?:了)?\s*(?:临时|旧)?\s*(?:端口)?\s*(?<!\d)(\d{4,5})(?!\d)/g

const KIND_ORDER: Record<DeliverableKind, number> = {
  website: 1,
  html: 2,
  doc: 3,
  image: 4,
  folder: 5
}

function computeSourceRecency(src: DeliverableTextSource, index: number): number {
  if (src.source === 'close_note') return 9_000_000_000_000_000
  if (src.source === 'sub:close_note') return 8_000_000_000_000_000
  if (src.source.includes('done_means')) return 0
  if (typeof src.timestamp === 'number' && Number.isFinite(src.timestamp) && src.timestamp > 0) {
    return src.timestamp * 1000 + index
  }
  return (index + 1) * 1000
}

function detectClosedLocalPorts(sources: readonly DeliverableTextSource[]): Set<string> {
  const closed = new Set<string>()
  for (const src of sources) {
    if (!src.text) continue
    for (const re of [CLOSED_PORT_RE_1, CLOSED_PORT_RE_2, CLOSED_PORT_RE_3]) {
      for (const m of src.text.matchAll(re)) {
        if (m[1]) closed.add(m[1])
      }
    }
  }
  return closed
}

/**
 * Strictly read-only multi-source deliverable miner.
 * Scans main + sub-item text, close_note, done_means, item_links, images, and orchestration results,
 * verifies real filesystem existence, filters internal scratch/system noise, and sorts by priority & recency.
 */
export function mineDeliverables(input: MineDeliverablesInput): DeliverableItem[] {
  const platform = input.platform ?? process.platform
  const checkExists = input.fileExists ?? existsSync
  const checkStat = input.fileStat ?? defaultFileStat
  const readText = input.readTextFile ?? defaultReadSmallText
  const listDirs = input.listSubDirs ?? defaultListSubDirs

  type RankedDeliverable = {
    item: DeliverableItem
    recency: number
    isClosedPort: boolean
  }

  const results: RankedDeliverable[] = []
  const seenByKey = new Map<string, RankedDeliverable>()
  const discoveredParentRoots = new Set<string>()

  const allKnownRoots = findSyncRoots(input.knownWorkspaces ?? [])
  // Only block bare top-level containers & sync/vault roots; NEVER block depth >= 2 project repos or Git worktrees!
  const blockedBareRootSet = new Set(
    allKnownRoots
      .map((r) => normalizePathForPlatform(r, platform))
      .filter((r) => isBareContainerOrSyncRoot(r))
      .map((r) => r.toLowerCase())
  )
  const dynamicSpaceRootPatterns: RegExp[] = []
  const seenSpaceRootPatternKeys = new Set<string>()
  const addSpaceRootPattern = (normRoot: string) => {
    if (!/\s/.test(normRoot) || !/^[A-Za-z]:[\\/]/.test(normRoot)) return
    const key = normRoot.toLowerCase()
    if (seenSpaceRootPatternKeys.has(key)) return
    seenSpaceRootPatternKeys.add(key)
    const escapedRoot = escapeRegExp(normRoot).replace(/\\\\/g, '[\\\\/]')
    dynamicSpaceRootPatterns.push(
      new RegExp(`(?<![A-Za-z0-9_./\\\\-])${escapedRoot}(?:[\\\\/]${WIN_NO_SPACE_SEG})+`, 'gi')
    )
  }

  const dynamicRelRootMatchers: Array<{
    root: string
    base: string
    isSyncRoot: boolean
    re: RegExp
    hasSlashRe: RegExp
  }> = []
  const seenBaseForRel = new Set<string>()
  const addRelRootMatcher = (normRoot: string) => {
    const base = normRoot.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
    const baseLower = base.toLowerCase()
    if (base.length < 2 || seenBaseForRel.has(baseLower) || EXCLUDED_REL_ROOT_BASES_RE.test(base)) {
      return
    }
    const isSyncRoot = SYNC_DIR_HINT_RE.test(base)
    seenBaseForRel.add(baseLower)
    const escapedBase = escapeRegExp(base).replace(/\s+/g, '\\s*')
    dynamicRelRootMatchers.push({
      root: normRoot,
      base,
      isSyncRoot,
      re: new RegExp(
        `(?:^|[\\s\`"'（(【：:])${escapedBase}(?:[\\\\/ ]+([^\\r\\n\`"'<>|*?，,、。；;{}）)】\\]：:！!？?]{2,120}))`,
        'gi'
      ),
      hasSlashRe: new RegExp(`${escapedBase}\\s*[\\\\/]`, 'i')
    })
  }

  for (const root of allKnownRoots) {
    const normRoot = normalizePathForPlatform(root, platform)
    addSpaceRootPattern(normRoot)
    addRelRootMatcher(normRoot)
  }

  // Expand @<attachment> references first so closed-port scan and path mining see all sources
  const expandedSources: Array<{ src: DeliverableTextSource; recency: number }> = []
  for (let i = 0; i < input.sources.length; i++) {
    const src = input.sources[i]
    expandedSources.push({ src, recency: computeSourceRecency(src, i) })
  }

  const closedLocalPorts = detectClosedLocalPorts(input.sources)

  const addWebsite = (rawUrl: string, source: string, recency: number) => {
    const cleaned = cleanMatchedToken(rawUrl)
    if (!cleaned) return
    let parsed: URL
    try {
      parsed = new URL(cleaned)
    } catch {
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
    const href = parsed.href
    if (isNoiseUrl(href)) return
    const dedupKey = `website:${href.toLowerCase().replace(/\/$/, '')}`
    const existing = seenByKey.get(dedupKey)
    if (existing) {
      if (recency > existing.recency) {
        existing.recency = recency
        existing.item.source = source
      }
      return
    }
    const isRef = isReferenceUrl(href)
    const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    const isClosedPort = Boolean(isLocal && parsed.port && closedLocalPorts.has(parsed.port))
    const entry: RankedDeliverable = {
      item: {
        id: `dlv:web:${results.length + 1}`,
        kind: 'website',
        label: buildWebsiteLabel(href, isRef),
        target: href,
        exists: true,
        ...(isRef ? { isReference: true } : {}),
        source
      },
      recency,
      isClosedPort
    }
    seenByKey.set(dedupKey, entry)
    results.push(entry)
  }

  const addLocalPath = (
    rawPath: string,
    source: string,
    opts: { requireExisting?: boolean; forceImage?: boolean; recency?: number } = {}
  ) => {
    const cleaned = cleanMatchedToken(rawPath)
    if (!cleaned || !isAbsoluteForPlatform(cleaned, platform)) return
    const normalized = normalizePathForPlatform(cleaned, platform)
    if (isNoisePath(normalized, Boolean(opts.forceImage))) return
    if (blockedBareRootSet.has(normalized.toLowerCase())) return

    const recency = opts.recency ?? 0
    const dedupKey = `path:${platform === 'win32' || /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized}`
    const existing = seenByKey.get(dedupKey)
    if (existing) {
      if (recency > existing.recency) {
        existing.recency = recency
        existing.item.source = source
      }
      return
    }

    const exists = checkExists(normalized)
    if (!exists && opts.requireExisting) return
    const stat = exists ? checkStat(normalized) : null
    const kind = opts.forceImage ? 'image' : classifyPathKind(normalized, stat)
    if (!kind) return

    // Skip non-existent extensionless folder guesses (almost always truncated regex fragments)
    if (!exists && kind === 'folder') return

    if (exists) {
      const parentDir = path.dirname(normalized)
      if (parentDir && parentDir !== normalized) discoveredParentRoots.add(parentDir)
    }

    const entry: RankedDeliverable = {
      item: {
        id: `dlv:${kind}:${results.length + 1}`,
        kind,
        label: buildPathLabel(normalized, kind),
        target: normalized,
        exists,
        source
      },
      recency,
      isClosedPort: false
    }
    seenByKey.set(dedupKey, entry)
    results.push(entry)
  }

  // 1. Explicit item_links first
  for (const link of input.explicitLinks ?? []) {
    if (!link.ref) continue
    if (link.kind === 'url' || link.kind === 'pr') {
      if (/^https?:\/\//i.test(link.ref)) {
        addWebsite(link.ref, `link:${link.kind}`, 500)
      }
    } else if (link.kind === 'file') {
      addLocalPath(link.ref, 'link:file', { requireExisting: false, recency: 500 })
    }
  }

  // Handle @<attachment> references:
  // - Retain formal documents/HTML/images and named business .md files in agent-session-attachments
  // - Only read/expand internal temporary prompt wrapper .txt/.md files without emitting them
  const scannedAttachments = new Set<string>()
  for (const { src, recency } of [...expandedSources]) {
    if (!src.text) continue
    for (const m of src.text.matchAll(AT_ATTACHMENT_RE)) {
      const attPath = cleanMatchedToken(m[1] ?? m[2] ?? '')
      if (!attPath) continue
      const key = attPath.toLowerCase()
      const ext = path.extname(attPath).toLowerCase()
      if (IMAGE_EXTENSIONS.has(ext)) {
        addLocalPath(attPath, src.source, { forceImage: true, requireExisting: false, recency })
        continue
      }
      if (FORMAL_ATTACHMENT_DOC_EXTENSIONS.has(ext)) {
        addLocalPath(attPath, src.source, { requireExisting: false, recency })
        continue
      }
      if (ext === '.md') {
        if (!isAttachmentPromptWrapper(attPath)) {
          addLocalPath(attPath, src.source, { requireExisting: false, recency })
          continue
        }
      } else if (ext === '.txt' && !ATTACHMENT_DIR_RE.test(attPath)) {
        addLocalPath(attPath, src.source, { requireExisting: false, recency })
        continue
      }
      if ((ext === '.txt' || ext === '.md') && !scannedAttachments.has(key)) {
        scannedAttachments.add(key)
        const content = readText(attPath)
        if (content) {
          expandedSources.push({
            src: {
              text: content,
              source: `${src.source}:attachment`,
              requireExisting: src.requireExisting,
              timestamp: src.timestamp
            },
            recency
          })
        }
      }
    }
  }

  // 2. Scan all text & image sources
  for (const { src, recency } of expandedSources) {
    for (const img of src.images ?? []) {
      if (typeof img?.path === 'string' && img.path.trim()) {
        addLocalPath(img.path, `${src.source}:image`, {
          forceImage: true,
          requireExisting: false,
          recency
        })
      }
    }

    const text = src.text
    if (!text) continue

    // 2a. Full HTTP(S) URLs
    for (const m of text.matchAll(HTTP_URL_RE)) {
      addWebsite(m[0], src.source, recency)
    }

    // 2a2. file:/// URLs -> decode & convert to local path
    for (const m of text.matchAll(FILE_URL_RE)) {
      let decoded = m[1] ?? ''
      try {
        decoded = decodeURIComponent(decoded)
      } catch {
        /* keep raw if malformed percent encoding */
      }
      if (!decoded) continue
      const localPath = /^[A-Za-z]:\//.test(decoded)
        ? decoded.replaceAll('/', '\\')
        : decoded.startsWith('/')
          ? decoded
          : `/${decoded}`
      addLocalPath(localPath, src.source, { requireExisting: src.requireExisting, recency })
    }

    // 2b. Bare 127.0.0.1:port / localhost:port
    for (const m of text.matchAll(BARE_LOCALHOST_RE)) {
      addWebsite(`http://${m[0]}`, src.source, recency)
    }

    // 2c. Windows paths with spaces to known file extensions (highest specificity first)
    for (const m of text.matchAll(WIN_SPACE_PATH_RE)) {
      addLocalPath(m[0], src.source, { requireExisting: src.requireExisting, recency })
      // Register verified space-containing ancestor roots so extensionless subdirs under them
      // are also discovered even when `knownWorkspaces` did not include the sync root!
      const cleanedFile = cleanMatchedToken(m[0])
      if (cleanedFile && isAbsoluteForPlatform(cleanedFile, platform)) {
        const normFile = normalizePathForPlatform(cleanedFile, platform)
        if (checkExists(normFile)) {
          let cur = path.win32.dirname(normFile)
          while (cur && !/^[A-Za-z]:\\?$/.test(cur)) {
            if (/\s/.test(cur)) {
              addSpaceRootPattern(cur)
              const base = cur.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
              if (SYNC_DIR_HINT_RE.test(base)) {
                addRelRootMatcher(cur)
              }
            }
            const next = path.win32.dirname(cur)
            if (next === cur) break
            cur = next
          }
        }
      }
    }

    // 2d. Dynamically matched space-containing workspace/ancestor directory paths + verified drive-level single-space subdirs
    for (const rootRe of dynamicSpaceRootPatterns) {
      for (const m of text.matchAll(rootRe)) {
        addLocalPath(m[0], src.source, { requireExisting: src.requireExisting, recency })
      }
    }
    for (const m of text.matchAll(WIN_DRIVE_SINGLE_SPACE_DIR_RE)) {
      const cleanedDir = cleanMatchedToken(m[0])
      if (!cleanedDir || !isAbsoluteForPlatform(cleanedDir, platform)) continue
      const normDir = normalizePathForPlatform(cleanedDir, platform)
      const st = checkExists(normDir) ? checkStat(normDir) : null
      if (st?.isDirectory()) {
        addLocalPath(normDir, src.source, { requireExisting: true, recency })
      }
    }

    // 2e. Standard Windows absolute paths
    for (const m of text.matchAll(WIN_ABS_PATH_RE)) {
      addLocalPath(m[0], src.source, { requireExisting: src.requireExisting, recency })
    }

    // 2f. POSIX absolute paths
    for (const m of text.matchAll(POSIX_ABS_PATH_RE)) {
      if (m[1]) addLocalPath(m[1], src.source, { requireExisting: src.requireExisting, recency })
    }

    // 2g. Smart dynamic relative resolution strictly scoped to EACH matcher's own root (ZERO cross-workspace leakage!)
    const syncSearchRoots = [...allKnownRoots, ...discoveredParentRoots]
    const joiner = platform === 'win32' ? path.win32.join : path.posix.join
    for (const matcher of dynamicRelRootMatchers) {
      for (const m of text.matchAll(matcher.re)) {
        const fullMatch = m[0] ?? ''
        const hasExplicitSlash = matcher.hasSlashRe.test(fullMatch)
        // Space-separated (no-slash) relative resolution is ONLY enabled for sync/knowledge-base roots!
        if (!hasExplicitSlash && !matcher.isSyncRoot) continue
        const subRelRaw = cleanMatchedToken(m[1] ?? '')
        if (!subRelRaw) continue
        // Skip prose / bare weekday phrases following a workspace name when there is no path separator
        if (
          !hasExplicitSlash &&
          (subRelRaw.length < 4 ||
            /^(?:周[一二三四五六日天]|星期[一二三四五六日天]|今天|明天|昨天|目录|文件|里面?|没有|已经|还有|同步|和|与|及|内|中|上|下|的)/.test(
              subRelRaw
            ))
        ) {
          continue
        }
        const firstToken = subRelRaw.split(/\s+/)[0] ?? ''
        const allowFirstToken =
          firstToken.length >= 4 &&
          !/^(?:周[一二三四五六日天]|星期[一二三四五六日天]|今天|明天|昨天|目录|文件|里面?|没有|已经|还有|同步)/.test(
            firstToken
          )
        const subVariants = [
          subRelRaw,
          subRelRaw.replace(/\s+/g, path.sep),
          ...(allowFirstToken ? [firstToken] : [])
        ].filter(Boolean)
        const root = matcher.root
        let matched = false
        for (const variant of subVariants) {
          const candidate = joiner(root, variant)
          if (checkExists(candidate)) {
            addLocalPath(candidate, `${src.source}:resolved`, { requireExisting: true, recency })
            matched = true
            break
          }
          for (const subDir of listDirs(root)) {
            const nested = joiner(root, subDir, variant)
            if (checkExists(nested)) {
              addLocalPath(nested, `${src.source}:resolved`, { requireExisting: true, recency })
              matched = true
              break
            }
          }
          if (matched) break
        }
      }
    }

    // 2h. Generic relative slash file paths (e.g. "docs/release/SYNC_REPORT.md")
    for (const m of text.matchAll(REL_SLASH_FILE_RE)) {
      const relPath = cleanMatchedToken(m[1] ?? '')
      if (!relPath || isAbsoluteForPlatform(relPath, platform)) continue
      for (const root of syncSearchRoots) {
        const candidate = joiner(root, relPath)
        if (checkExists(candidate)) {
          addLocalPath(candidate, `${src.source}:resolved`, { requireExisting: true, recency })
          break
        }
      }
    }
  }

  // 3. Dedupe agent-session-attachments copies (doc / html / image) when an identical filename
  //    already exists in a workspace / Obsidian directory (preferring the workspace/Obsidian path).
  const realFileNames = new Set<string>()
  for (const r of results) {
    if (r.item.kind !== 'website' && r.item.kind !== 'folder' && r.item.exists && !ATTACHMENT_DIR_RE.test(r.item.target)) {
      realFileNames.add(path.basename(r.item.target).toLowerCase())
    }
  }
  const deduped = results.filter((r) => {
    if (r.item.kind !== 'website' && r.item.kind !== 'folder' && ATTACHMENT_DIR_RE.test(r.item.target)) {
      return !realFileNames.has(path.basename(r.item.target).toLowerCase())
    }
    return true
  })

  // Disambiguate identical file basenames
  const labelCounts = new Map<string, number>()
  for (const r of deduped) {
    if (r.item.kind !== 'website' && r.item.kind !== 'folder') {
      const key = `${r.item.kind}:${r.item.label.toLowerCase()}`
      labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1)
    }
  }
  for (const r of deduped) {
    if (r.item.kind !== 'website' && r.item.kind !== 'folder') {
      const key = `${r.item.kind}:${r.item.label.toLowerCase()}`
      if ((labelCounts.get(key) ?? 0) > 1) {
        const parts = r.item.target.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
        if (parts.length >= 2) {
          r.item.label = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
        }
      }
    }
  }

  // 4. Sort deliverables:
  //    own active website -> html -> doc -> image -> folder -> closed temp port / reference website -> missing.
  //    Within the same tier, sort by recency DESC (close_note > latest event > earlier event).
  const sortScore = (r: RankedDeliverable): number => {
    const item = r.item
    const base = item.kind === 'website' && item.isReference ? 60 : KIND_ORDER[item.kind] * 10
    const missingPenalty = item.exists ? 0 : 100
    const closedPortPenalty = r.isClosedPort ? 45 : 0
    let subBoost = 0
    if (item.kind === 'doc') {
      if (SYNC_DIR_HINT_RE.test(item.target) || /[\\/]docs[\\/]/i.test(item.target)) subBoost = -2
      else if (/(?:README|DECISIONS)\.md$/i.test(item.target)) subBoost = 2
    }
    if (item.kind === 'website' && !item.isReference && !r.isClosedPort) {
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(item.target)) subBoost = -2
    }
    return missingPenalty + closedPortPenalty + base + subBoost
  }

  deduped.sort((a, b) => {
    const diff = sortScore(a) - sortScore(b)
    if (diff !== 0) return diff
    return b.recency - a.recency
  })

  // Re-index deterministic IDs after sorting
  return deduped.map((r, idx) => ({
    ...r.item,
    id: `dlv:${r.item.kind}:${idx + 1}`
  }))
}

/**
 * Default zero-shell OS launcher using `spawn(..., { shell: false, detached: true })`.
 * Never invokes a command shell, never hangs waiting for GUI applications to exit.
 */
export const defaultOpenExec: OpenExecutor = (command, args, options = {}) => {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      shell: false,
      detached: true,
      stdio: 'ignore',
      ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    })
    let settled = false
    child.once('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    })
  })
}

export type SafeOpenOptions = {
  platform?: NodeJS.Platform
  exec?: OpenExecutor
  fileExists?: (p: string) => boolean
  fileStat?: (p: string) => { isFile: () => boolean; isDirectory: () => boolean } | null
}

/**
 * Safely open or reveal a deliverable without shell concatenation.
 * - `website`: strict `http:` / `https:` URL allowlist with whitespace & control-char rejection.
 * - `folder`: absolute existing directory (quoted verbatim on Win32 so commas never split args).
 * - `html` / `doc` / `image`: absolute existing file; blocks Windows NTFS ADS (`::$DATA`) and
 *   trailing space/dot bypasses; ONLY strict safe document/media allowlist extensions may open
 *   directly—all others unconditionally downgrade to `reveal` (highlight in Explorer/Finder).
 */
export async function safeOpenDeliverable(
  input: { kind: DeliverableKind; target: string; mode?: 'open' | 'reveal' },
  options: SafeOpenOptions = {}
): Promise<OpenDeliverableOutput> {
  const platform = options.platform ?? process.platform
  const execFn = options.exec ?? defaultOpenExec
  const checkExists = options.fileExists ?? existsSync
  const checkStat = options.fileStat ?? defaultFileStat
  const mode = input.mode === 'reveal' ? 'reveal' : 'open'
  const untrimmedTarget = typeof input.target === 'string' ? input.target : ''
  const rawTarget = untrimmedTarget.trim()

  if (!rawTarget || untrimmedTarget.includes('\0') || /[\r\n]/.test(untrimmedTarget)) {
    return { ok: false, action: 'blocked', message: '目标路径或链接无效' }
  }

  if (input.kind === 'website') {
    if (/[\s\x00-\x1f\x7f]/.test(untrimmedTarget) || /[\s\x00-\x1f\x7f]/.test(rawTarget)) {
      return { ok: false, action: 'blocked', message: '安全拦截：链接包含空白或控制字符，已拒绝打开' }
    }
    let parsed: URL
    try {
      parsed = new URL(rawTarget)
    } catch {
      return { ok: false, action: 'blocked', message: '链接格式无效，已拒绝打开' }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        action: 'blocked',
        message: `安全拦截：仅允许 http/https 链接，已拒绝 ${parsed.protocol}`
      }
    }
    if (platform === 'win32') {
      await execFn('rundll32.exe', ['url.dll,FileProtocolHandler', parsed.href])
    } else if (platform === 'darwin') {
      await execFn('open', [parsed.href])
    } else {
      await execFn('xdg-open', [parsed.href])
    }
    return { ok: true, action: 'opened', message: '已在默认浏览器打开链接' }
  }

  // Local path checks
  if (/[\x00-\x1f\x7f]/.test(untrimmedTarget)) {
    return { ok: false, action: 'blocked', message: '路径包含非法控制字符，已拒绝打开' }
  }
  if (!isAbsoluteForPlatform(rawTarget, platform)) {
    return { ok: false, action: 'blocked', message: '安全拦截：仅允许打开绝对路径' }
  }
  if (rawTarget.includes('"')) {
    return { ok: false, action: 'blocked', message: '路径包含非法字符，已拒绝打开' }
  }

  // Win32 NTFS ADS (::$DATA / extra colons beyond drive letter) & trailing dot/space bypass guards
  if (platform === 'win32') {
    const afterDrive = /^[A-Za-z]:/.test(rawTarget) ? rawTarget.slice(2) : rawTarget
    if (afterDrive.includes(':')) {
      return {
        ok: false,
        action: 'blocked',
        message: '安全拦截：禁止打开包含冒号或 NTFS 数据流（ADS）的路径'
      }
    }
    if (/[. ]+$/.test(untrimmedTarget) || /[. ]+$/.test(rawTarget)) {
      return {
        ok: false,
        action: 'blocked',
        message: '安全拦截：禁止打开以空格或点结尾的 Windows 路径'
      }
    }
  }

  const normalized = normalizePathForPlatform(rawTarget, platform)
  if (platform === 'win32') {
    const normAfterDrive = /^[A-Za-z]:/.test(normalized) ? normalized.slice(2) : normalized
    if (normAfterDrive.includes(':') || /[. ]+$/.test(normalized)) {
      return {
        ok: false,
        action: 'blocked',
        message: '安全拦截：规范化后的路径包含非法 Windows 特征，已拒绝打开'
      }
    }
  }

  if (!checkExists(normalized)) {
    return {
      ok: false,
      action: 'blocked',
      missing: true,
      message: '文件或目录已移动/不存在'
    }
  }

  const stat = checkStat(normalized)
  if (!stat) {
    return {
      ok: false,
      action: 'blocked',
      missing: true,
      message: '无法读取目标状态，文件或目录可能已移动'
    }
  }

  const revealFile = async (downgraded: boolean): Promise<OpenDeliverableOutput> => {
    if (platform === 'win32') {
      await execFn('explorer.exe', [`/select,"${normalized}"`], {
        windowsVerbatimArguments: true
      })
    } else if (platform === 'darwin') {
      await execFn('open', ['-R', normalized])
    } else {
      await execFn('xdg-open', [path.dirname(normalized)])
    }
    return {
      ok: true,
      action: 'revealed',
      ...(downgraded ? { downgradedToReveal: true } : {}),
      message: downgraded
        ? '安全提示：非安全白名单文件禁止直接运行，已在文件夹中高亮定位'
        : '已在文件夹中高亮定位'
    }
  }

  const openWinOrPosixPath = async (targetPath: string): Promise<void> => {
    if (platform === 'win32') {
      await execFn('explorer.exe', [`"${targetPath}"`], {
        windowsVerbatimArguments: true
      })
    } else if (platform === 'darwin') {
      await execFn('open', [targetPath])
    } else {
      await execFn('xdg-open', [targetPath])
    }
  }

  if (input.kind === 'folder') {
    if (!stat.isDirectory()) {
      return {
        ok: false,
        action: 'blocked',
        missing: true,
        message: '目标不是有效目录'
      }
    }
    await openWinOrPosixPath(normalized)
    return { ok: true, action: 'opened', message: '已在文件管理器打开目录' }
  }

  // html / doc / image
  if (!stat.isFile()) {
    if (stat.isDirectory()) {
      await openWinOrPosixPath(normalized)
      return { ok: true, action: 'opened', message: '已在文件管理器打开目录' }
    }
    return {
      ok: false,
      action: 'blocked',
      missing: true,
      message: '文件已移动或不可访问'
    }
  }

  // Strict allowlist: ONLY safe document/media extensions may be opened directly!
  const ext = path.extname(normalized).toLowerCase()
  if (!ext || !SAFE_DIRECT_OPEN_EXTENSIONS.has(ext)) {
    return revealFile(true)
  }

  if (mode === 'reveal') {
    return revealFile(false)
  }

  // Safe file direct open (zero shell concatenation, verbatim quoted on Win32 to protect commas & spaces)
  await openWinOrPosixPath(normalized)
  return { ok: true, action: 'opened', message: '已调用系统默认应用打开成果' }
}
