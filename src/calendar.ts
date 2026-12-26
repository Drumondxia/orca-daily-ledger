import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { SHANGHAI_TIMEZONE } from './analyzer.ts'
import type { CalendarSyncRecord, ConfirmEntry } from './protocol.ts'

export type CalendarCliResult = {
  stdout: string
  stderr?: string
}

export type CalendarExecutor = (
  command: string,
  args: readonly string[]
) => Promise<CalendarCliResult>

export type CliPathOptions = {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  fileExists?: (p: string) => boolean
}

function envGet(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key]
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/**
 * Dynamically locate the `orca` CLI executable without hardcoding personal user paths.
 * Priority: ORCA_CLI_COMMAND -> PATH -> OS standard install location -> 'orca'.
 */
export function resolveOrcaCliPath(options: CliPathOptions = {}): string {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const checkExists = options.fileExists ?? existsSync

  const explicit = envGet(env, 'ORCA_CLI_COMMAND')?.trim()
  if (explicit) return explicit

  const pathEnv = envGet(env, 'PATH') || ''
  const sep = platform === 'win32' ? ';' : ':'
  const joiner = platform === 'win32' ? path.win32.join : path.posix.join
  const binNames = platform === 'win32' ? ['orca.exe'] : ['orca']

  for (const dir of pathEnv.split(sep)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    for (const bin of binNames) {
      const candidate = joiner(cleanDir, bin)
      if (checkExists(candidate)) return candidate
    }
  }

  if (platform === 'win32') {
    const localAppData =
      envGet(env, 'LOCALAPPDATA') || path.win32.join(home, 'AppData', 'Local')
    const winFallback = path.win32.join(
      localAppData,
      'Programs',
      'orca',
      'resources',
      'bin',
      'orca.exe'
    )
    if (checkExists(winFallback)) return winFallback
    return winFallback
  }

  if (platform === 'darwin') {
    const macFallback = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (checkExists(macFallback)) return macFallback
    return macFallback
  }

  return 'orca'
}

/**
 * Sanitize title and body before sending to Google Calendar:
 * strips phones, Chinese ID cards, emails, API tokens/keys, JWTs, and local user paths,
 * then truncates safely to `maxLen`.
 */
export function sanitizeCalendarText(input: string, maxLen = 80): string {
  let out = input.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()

  // 1. Secrets / API tokens / JWTs / key-value credentials (including bare token=... / auth:...)
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[密钥已脱敏]')
  out = out.replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/gi, '[密钥已脱敏]')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[密钥已脱敏]')
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [密钥已脱敏]')
  out = out.replace(
    /\b(token|secret|apikey|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|pwd|auth)\s*[:=]\s*['"]?[^\s'"|;,]+['"]?/gi,
    '$1=[密钥已脱敏]'
  )

  // 2. Emails
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[邮箱已脱敏]')

  // 3. Chinese 18-digit ID card numbers
  out = out.replace(
    /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    '[证件号已脱敏]'
  )

  // 4. Chinese mobile phone numbers (11 digits starting 1[3-9])
  out = out.replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, '[手机已脱敏]')

  // 5. Local user directory paths (Windows backslash/forward-slash & macOS/Linux)
  out = out.replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'|]+/gi, '[本机路径]')
  out = out.replace(/\/(?:Users|home)\/[^/\s"'|]+/g, '[本机路径]')

  out = out.replace(/\s+/g, ' ').trim()
  if (!out) return '待办事项'
  if (out.length <= maxLen) return out
  return out.slice(0, Math.max(1, maxLen - 1)) + '…'
}

export function buildExpectedCalendarTitle(entry: Pick<ConfirmEntry, 'title' | 'confirmed' | 'score' | 'itemNumber'>): string {
  const rawTitle = entry.itemNumber ? `#${entry.itemNumber} ${entry.title}` : entry.title
  const cleanTitle = sanitizeCalendarText(rawTitle, 72)
  if (entry.confirmed) {
    if (typeof entry.score === 'number' && Number.isFinite(entry.score)) {
      return sanitizeCalendarText(`✅ [${Math.round(entry.score)}分] ${cleanTitle}`, 88)
    }
    return sanitizeCalendarText(`✅ ${cleanTitle}`, 88)
  }
  return cleanTitle
}

export function buildCalendarEventBody(entry: ConfirmEntry): string {
  const parts = [
    `难易度：${entry.difficulty.icon} ${entry.difficulty.label}（${entry.difficulty.estimate}，${entry.difficulty.reason}）`,
    `截止来源：${entry.deadline.sourceLabel}${entry.deadline.matchedPhrase ? `（${entry.deadline.matchedPhrase}）` : ''}`,
    `来源：${entry.channelLabel} · ${entry.botName}`
  ]
  if (entry.confirmed) {
    const scorePart = typeof entry.score === 'number' ? `${entry.score}分` : '已完成'
    const commentPart = entry.comment ? ` · 点评：${entry.comment}` : ''
    parts.push(`验收结果：${scorePart}${commentPart}`)
  }
  return sanitizeCalendarText(parts.join(' | '), 260)
}

const CALENDAR_REF_RE = /calendar:[^\s"'`,}]+:event:[^\s"'`,}]+/

function scanEventPayload(obj: unknown): string | null {
  if (typeof obj === 'string') {
    const m = CALENDAR_REF_RE.exec(obj)
    return m ? m[0] : null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>

  // 1. Prefer explicit event ref keys first
  for (const key of ['ref', 'eventRef', 'eventId']) {
    if (typeof rec[key] === 'string' && rec[key].trim().length > 0) {
      return rec[key].trim()
    }
  }

  // 2. Check nested event/data/item objects
  for (const nested of ['event', 'data', 'item']) {
    if (rec[nested] && typeof rec[nested] === 'object') {
      const found = scanEventPayload(rec[nested])
      if (found) return found
    }
  }

  // 3. Fall back to `id` only within the payload (never top-level RPC envelope)
  if (typeof rec.id === 'string' && rec.id.trim().length > 0) {
    return rec.id.trim()
  }

  return null
}

/**
 * Extract the calendar eventRef from `orca calendar create/update --json` output.
 * When stdout is a standard Orca RPC envelope (`{ id: "<request-uuid>", ok: true, result: {...}, _meta }`),
 * strictly ignores the top-level RPC request `id` and only reads from `result`.
 */
export function extractEventRefFromOutput(stdout: string): string | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null

  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      const isRpcEnvelope = typeof rec.ok === 'boolean' || 'result' in rec
      if (isRpcEnvelope) {
        if (rec.ok === false) return null
        return scanEventPayload(rec.result)
      }
      const found = scanEventPayload(rec)
      if (found) return found
    }
  } catch {
    /* Fall through to regex extraction for non-JSON CLI text */
    const refMatch = CALENDAR_REF_RE.exec(trimmed)
    return refMatch ? refMatch[0] : null
  }

  return null
}

/**
 * Strictly argument-array `execFile` executor — never concatenates shell strings.
 */
export const defaultCalendarExec: CalendarExecutor = (command, args) => {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message
          return reject(new Error(`orca calendar 执行失败: ${detail}`))
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

export type SyncEntryResult = {
  action: 'created' | 'updated' | 'skipped'
  record: CalendarSyncRecord
}

/**
 * Idempotently sync a single task's deadline to Google Calendar via `orca calendar`.
 * Always passes `--tz Asia/Shanghai` on both `create` and `update`.
 */
export async function syncEntryToCalendar(
  entry: ConfirmEntry,
  existing: CalendarSyncRecord | undefined,
  options: {
    exec?: CalendarExecutor
    cliPath?: string
    now?: number
  } = {}
): Promise<SyncEntryResult> {
  const execFn = options.exec ?? defaultCalendarExec
  const cliPath = options.cliPath ?? resolveOrcaCliPath()
  const now = options.now ?? Date.now()

  const title = buildExpectedCalendarTitle(entry)
  const start = entry.deadline.iso
  const body = buildCalendarEventBody(entry)

  if (existing?.eventRef) {
    const bodyMatches = existing.syncedBody === undefined || existing.syncedBody === body
    if (existing.syncedDeadline === start && existing.syncedTitle === title && bodyMatches) {
      return { action: 'skipped', record: existing }
    }
    const updateArgs = [
      'calendar',
      'update',
      existing.eventRef,
      `--title=${title}`,
      '--start',
      start,
      '--tz',
      SHANGHAI_TIMEZONE,
      `--body=${body}`,
      '--json'
    ]
    const res = await execFn(cliPath, updateArgs)
    const returnedRef = extractEventRefFromOutput(res.stdout) || existing.eventRef
    return {
      action: 'updated',
      record: {
        eventRef: returnedRef,
        syncedDeadline: start,
        syncedTitle: title,
        syncedBody: body,
        syncedAt: now
      }
    }
  }

  const createArgs = [
    'calendar',
    'create',
    `--title=${title}`,
    '--start',
    start,
    '--duration',
    '30m',
    '--tz',
    SHANGHAI_TIMEZONE,
    `--body=${body}`,
    '--json'
  ]
  const res = await execFn(cliPath, createArgs)
  const eventRef = extractEventRefFromOutput(res.stdout)
  if (!eventRef) {
    throw new Error('未能从 orca calendar create 输出中解析 eventRef')
  }
  return {
    action: 'created',
    record: {
      eventRef,
      syncedDeadline: start,
      syncedTitle: title,
      syncedBody: body,
      syncedAt: now
    }
  }
}
