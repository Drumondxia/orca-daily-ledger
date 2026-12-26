import type {
  ConfirmEntry,
  DeadlineSource,
  DifficultyLevel,
  TaskDeadline,
  TaskDifficulty,
  TaskProgress
} from './protocol.ts'

export const SHANGHAI_TIMEZONE = 'Asia/Shanghai'
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

export const ACTIVE_ITEM_STATUSES = new Set(['needs_you', 'working', 'waiting', 'planned'])
export const MAX_BULK_CALENDAR_SYNC = 15

/**
 * Strict guardrail for bulk Google Calendar push:
 * ONLY unfinished formal Orca items (`kind === 'item'`) in active states (`needs_you | working | waiting | planned`),
 * created on the target date, not yet confirmed, and either unsynced or stale.
 * Single-card manual push remains available on demand for any item.
 */
export function isBulkCalendarSyncCandidate(
  entry: Pick<ConfirmEntry, 'kind' | 'status' | 'confirmed' | 'date' | 'calendarSync'>,
  targetDate: string
): boolean {
  if (entry.kind !== 'item') return false
  if (!ACTIVE_ITEM_STATUSES.has(entry.status)) return false
  if (entry.confirmed) return false
  if (entry.date !== targetDate) return false
  return !entry.calendarSync?.synced || Boolean(entry.calendarSync.stale)
}

export type ShanghaiParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  /** 0 = Sunday .. 6 = Saturday */
  weekday: number
}

export function toShanghaiParts(ms: number): ShanghaiParts {
  const d = new Date(ms + SHANGHAI_OFFSET_MS)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay()
  }
}

export function fromShanghaiParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0
): number {
  return Date.UTC(year, month - 1, day, hour, minute, second, 0) - SHANGHAI_OFFSET_MS
}

export function formatShanghaiDate(ms: number): string {
  const p = toShanghaiParts(ms)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

export function formatShanghaiDateTime(ms: number): string {
  const p = toShanghaiParts(ms)
  return (
    `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}` +
    `T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
  )
}

export function parseShanghaiDateTime(iso: string): number | null {
  const m = ISO_DATETIME_RE.exec(iso.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null
  const ms = fromShanghaiParts(year, month, day, hour, minute, 0)
  // Verify calendar date didn't overflow (e.g. Feb 30)
  const check = toShanghaiParts(ms)
  if (check.year !== year || check.month !== month || check.day !== day) return null
  return ms
}

export function formatShanghaiDisplay(ms: number, refDateStr?: string): string {
  const p = toShanghaiParts(ms)
  const hhmm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`

  if (refDateStr && /^\d{4}-\d{2}-\d{2}$/.test(refDateStr)) {
    const [ry, rm, rd] = refDateStr.split('-').map(Number)
    const refMid = fromShanghaiParts(ry, rm, rd, 0, 0, 0)
    const targetMid = fromShanghaiParts(p.year, p.month, p.day, 0, 0, 0)
    const dayDiff = Math.round((targetMid - refMid) / 86_400_000)
    if (dayDiff === 0) return `今天 ${hhmm}`
    if (dayDiff === 1) return `明天 ${hhmm}`
    if (dayDiff === 2) return `后天 ${hhmm}`
    if (dayDiff === -1) return `昨天 ${hhmm}`
  }

  return `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${hhmm}`
}

/**
 * Strip Markdown blockquotes (`^>.*`), URLs, and Bilibili share-card title wrappers
 * (`【...-哔哩哔哩】`) before running keyword/deadline analysis so quoted context or
 * pasted links never falsely trigger difficulty or deadline rules.
 */
export function cleanTextForAnalysis(rawText: string): string {
  const lines = rawText.split(/\r?\n/)
  const nonQuoteLines = lines.filter((line) => !/^\s*>/.test(line))
  let body = nonQuoteLines.join('\n').trim()
  if (!body) {
    body = lines.map((line) => line.replace(/^\s*>\s*/, '')).join('\n').trim()
  }
  // Strip Bilibili share card titles 【...-哔哩哔哩】
  body = body.replace(/【[^】]{1,140}-哔哩哔哩】/g, ' ')
  // Strip http(s) and bare www URLs
  body = body.replace(/https?:\/\/[^\s\u4e00-\u9fff]+/gi, ' ')
  body = body.replace(/\bwww\.[^\s\u4e00-\u9fff]+/gi, ' ')
  return body.replace(/\s+/g, ' ').trim()
}

const TRIVIAL_ACK_SET = new Set([
  '1',
  '2',
  '好',
  '好的',
  '好滴',
  '好哒',
  '好嘞',
  '好呀',
  '嗯',
  '嗯嗯',
  '嗯哼',
  '哦',
  '哦哦',
  '行',
  '行的',
  '行吧',
  '可以',
  '可以的',
  '可以了',
  '收到',
  '收到了',
  '谢谢',
  '感谢',
  '多谢',
  '辛苦',
  '辛苦了',
  'ok',
  'okay',
  'yes',
  'no',
  'yep',
  'nope',
  'sure',
  'thanks',
  'thx',
  'got it',
  '明白',
  '明白了',
  '知道',
  '知道了',
  '了解',
  '了解了',
  '没问题',
  '没毛病',
  '赞',
  '棒',
  '牛',
  '哈哈',
  '哈哈哈',
  '晚安',
  '早安',
  '拜拜',
  '继续',
  '已经完成',
  '已完成',
  'go',
  'done'
])

const TRIVIAL_ACK_RE =
  /^(?:好|嗯|哦|行|收|谢|赞|棒|牛|哈|对|是|ok|yes|no|👍|👌|🙏|❤️|😂|😄|可以|收到|谢谢|辛苦|明白|知道|了解|没问题|继续|没错|太好|先这样|不用|算了|已经完成|可以了)+[啊呀呢吧了哒滴嘞的吗~～!！。.,，\s]*$/i

const ACTION_VERB_RE =
  /[查读写改做建发删装配修升推导截审核评跑测试刷重开关整总翻搜找问帮给请析算对比总结梳理安装部署检查验证推进处理生成制作设计]/

/**
 * Determine whether an owner message represents an actionable command/directive
 * rather than a trivial acknowledgement like "好 / 收到 / 嗯 / 谢谢 / OK / 行".
 */
export function isSubstantiveCommand(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length < 2) return false
  const stripped = cleaned.replace(/[。！!？?.,，~～…\s]+$/g, '').trim()
  if (stripped.length < 2) return false
  if (TRIVIAL_ACK_SET.has(stripped.toLowerCase())) return false
  if (stripped.length <= 12 && TRIVIAL_ACK_RE.test(stripped)) return false
  if (stripped.length <= 4 && !ACTION_VERB_RE.test(stripped)) return false
  return true
}

/**
 * Detect forwarded/echoed Bot replies that leaked back into inbound WeChat messages
 * (e.g. "【核心结论】...", "太赞了！你直接手搓了一个实拍...").
 */
export function isBotEchoMessage(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (/^(?:【核心结论】|【TL;DR】|【3\s*条最炸金句】|太赞了！你直接手搓了)/i.test(trimmed)) {
    return true
  }
  if (/^【[^】]{2,12}】/.test(trimmed) && /(?:【\d+\s*条|已拿你这|已为你|已帮你|瞬间看懂——)/.test(trimmed)) {
    return true
  }
  return false
}

const PURE_QUESTION_DELIVERY_RE =
  /(?:完成|交付|提交|发我|给我|做好|上线|部署|处理|整理|改好|重绘|发布|推送|截止|之前|前完成|归档|定稿|核对|确认|帮我|请把|麻烦|修复|安装|配置|登录|调好|转写|录制|制作|生成|整理成|写成|改成)/

/**
 * True when text is a pure inquiry / chat question with no concrete delivery or deadline verb.
 */
export function isPureQuestion(cleanedText: string): boolean {
  const trimmed = cleanedText.trim()
  if (!trimmed) return false
  const looksQuestion =
    /[？?]$/.test(trimmed) ||
    /(?:吗|呢|么|啊|呀)[？?]?$/.test(trimmed) ||
    /^(?:还有哪些|有没有|是不是|为什么|为啥|怎么看|是什么|什么是)/.test(trimmed)
  if (!looksQuestion) return false
  if (PURE_QUESTION_DELIVERY_RE.test(trimmed)) return false
  return true
}

const NON_LEAD_NOISE_RE =
  /^(?:不对|还是不对|里面.*错了|方式[A-Za-z0-9]+不行|应该已经可以了|我发图片给你了|对，?你再跑一下|这个.{0,12}已经发给你了|已经完成|可以了|不用了|先不急)/

/**
 * Determine whether a message from a session with NO formal Orca item on that day
 * qualifies as a genuine unfiled task lead (excluding greetings, error feedback,
 * status nudges, pure media/link shares, and echoed bot replies).
 */
export function isUnfiledLeadCandidate(rawText: string): boolean {
  if (!isSubstantiveCommand(rawText)) return false
  if (isBotEchoMessage(rawText)) return false
  const cleaned = cleanTextForAnalysis(rawText)
  if (cleaned.length < 4) return false
  if (NON_LEAD_NOISE_RE.test(cleaned)) return false
  // Pure attachment placeholder or pure link with no actionable request
  const withoutImgTag = cleaned.replace(/\[Image\s*#\d+\]/gi, '').trim()
  if (withoutImgTag.length < 4) return false
  if (isPureQuestion(withoutImgTag)) return false
  return true
}

export const DIFFICULTY_META: Record<
  DifficultyLevel,
  { label: string; icon: string; estimate: string }
> = {
  simple: { label: '简单', icon: '⚡', estimate: '5–15 分钟' },
  medium: { label: '中等', icon: '🔧', estimate: '30–90 分钟' },
  complex: { label: '复杂', icon: '🔥', estimate: '半天～多日' }
}

const COMPLEX_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /三模型|多模型|深度调研|深研|全景调研/i, reason: '涉及多模型/深度调研' },
  { re: /全站重构|全站清新|架构重构|整体重构|重构|架构设计|(?<![A-Za-z0-9_.-])architecture(?![A-Za-z0-9_.-])/i, reason: '涉及架构/全站级重构' },
  { re: /自研.{0,8}插件|新系统|搭建系统|插件升级|端到端|全流程|完整体系|完整迁移|桌面.{0,8}软件/i, reason: '涉及自研插件/新系统建设' },
  { re: /科研基金|国自然|标书|基金申报|系统综述|综述|(?<![A-Za-z0-9_.-])meta(?![A-Za-z0-9_.-])\s*分析|论文撰写/i, reason: '涉及科研基金/综述级产出' },
  { re: /多\s*bot\b|多智能体|协同|联调|(?<![A-Za-z0-9_.-])migration(?![A-Za-z0-9_.-])|数据库迁移|四路并行/i, reason: '涉及多 Bot 协同或迁移' },
  { re: /(?<![A-Za-z0-9_.-])(?:v0\.2|v1\.0|v2\.0)(?![A-Za-z0-9_.-])|里程碑|多阶段/i, reason: '涉及多模块版本升级' }
]

const MEDIUM_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /工具|录制|转写|抽图|部署|备案|插件|同步|日历|自动化|守护|重命名|归档|模板|打包|鉴权|持久化|视频号/i, reason: '涉及工具/插件/部署或流程集成' },
  { re: /写文章|改文章|文章|公众号|推文|长文|科普|润色|草稿|口播脚本|说明书/i, reason: '涉及文章撰写或改写' },
  { re: /逐字稿|纪要|笔记|整理成|清单|周报|日报|战报|报告|(?<![A-Za-z0-9_.-])ppt(?![A-Za-z0-9_.-])|汇总|培训/i, reason: '涉及逐字稿/笔记/报告整理' },
  { re: /(?<![A-Za-z0-9_.-])logo(?![A-Za-z0-9_.-])|海报|配图|视觉|设计|制作|重绘|版本/i, reason: '涉及视觉/多版本方案制作' },
  { re: /前端|界面|页面|看板|图表|样式|脚本|模块|接口|单测|测试|(?<![A-Za-z0-9_.-])(?:dashboard|refactor)(?![A-Za-z0-9_.-])/i, reason: '涉及单模块前端/脚本改造' },
  { re: /修复|优化|改造|升级|方案|对比|分析|评估|(?<![A-Za-z0-9_.-])review(?![A-Za-z0-9_.-])/i, reason: '涉及分析优化或模块改造' }
]

const SIMPLE_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /装插件|安装|配置|改个|改一下|小改|微调|开关|重启|关闭|开启/i, reason: '单配置/插件安装或微调' },
  { re: /查一下|查下|查询|看下|看看|帮我看|确认一下|问一下|翻译|转发|发一下|提醒|日程|(?<![A-Za-z0-9_.-])(?:status|check)(?![A-Za-z0-9_.-])/i, reason: '轻量查询/确认/问答' },
  { re: /导出|截图|列出|统计一下|删掉|撤销|清理/i, reason: '单文件/单步轻量操作' }
]

const DELEGATION_SIGNAL_RE = /(?:派单给.{0,16}bot|委派给|委派|由.{0,16}bot.{0,8}(?:完成|执行|处理)|交由.{0,16}bot|派发.{0,8}worker)/i

export type DifficultySignals = {
  relatedWorkerCount?: number
  eventCount?: number
  manualLevel?: DifficultyLevel
}

export function analyzeDifficulty(text: string, signals: DifficultySignals = {}): TaskDifficulty {
  if (signals.manualLevel && DIFFICULTY_META[signals.manualLevel]) {
    const meta = DIFFICULTY_META[signals.manualLevel]
    return {
      level: signals.manualLevel,
      label: meta.label,
      icon: meta.icon,
      estimate: meta.estimate,
      reason: '主人手动校准',
      source: 'manual'
    }
  }

  const normalized = cleanTextForAnalysis(text)
  const workers = signals.relatedWorkerCount ?? 0
  const events = signals.eventCount ?? 0
  const hasDelegationSignal = DELEGATION_SIGNAL_RE.test(normalized)

  let level: DifficultyLevel | null = null
  let reason = ''

  for (const p of COMPLEX_PATTERNS) {
    if (p.re.test(normalized)) {
      level = 'complex'
      reason = p.reason
      break
    }
  }

  if (!level) {
    for (const p of MEDIUM_PATTERNS) {
      if (p.re.test(normalized)) {
        level = 'medium'
        reason = p.reason
        break
      }
    }
  }

  if (!level) {
    for (const p of SIMPLE_PATTERNS) {
      if (p.re.test(normalized)) {
        level = 'simple'
        reason = p.reason
        break
      }
    }
  }

  // Fallback length heuristic when no keyword hit
  if (!level) {
    if (normalized.length >= 120) {
      level = 'complex'
      reason = '指令较长且含多项交付约束'
    } else if (normalized.length >= 36) {
      level = 'medium'
      reason = '含多项细节要求，预估单模块处理'
    } else {
      level = 'simple'
      reason = '简短明确指令，预估快速处理'
    }
  }

  // Escalate by Chinese delegation / worker / event complexity
  if (workers >= 2 || events >= 8) {
    if (level !== 'complex') {
      level = 'complex'
      reason = workers >= 2 ? `关联 ${workers} 个 Worker 协同` : `多轮交互事件（${events} 条）`
    } else if (workers >= 2) {
      reason = `${reason}（关联 ${workers} Worker）`
    }
  } else if ((workers >= 1 || events >= 4 || hasDelegationSignal) && level === 'simple') {
    level = 'medium'
    reason = hasDelegationSignal
      ? '涉及派单/委派专职 Bot 协同'
      : workers >= 1
        ? '已派发 Worker 推进'
        : `含 ${events} 条跟进事件`
  } else if (hasDelegationSignal && level === 'medium' && !reason.includes('协同')) {
    reason = `${reason}（含 Bot 协同派单）`
  }

  const meta = DIFFICULTY_META[level]
  return {
    level,
    label: meta.label,
    icon: meta.icon,
    estimate: meta.estimate,
    reason,
    source: 'auto'
  }
}

const DEADLINE_SOURCE_LABELS: Record<DeadlineSource, string> = {
  explicit: '原文指定',
  estimated: '智能预估',
  manual: '手动调整'
}

const WEEKDAY_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7
}

const CLOCK_QUANTIFIER_NOUNS =
  '(?:建议|意见|要求|结论|问题|原因|思考|想法|总结|核心|要点|说明|注意|原则|理由|改进|变化|发现|亮点|不足|体会|方向|思路)'

function parseExplicitClockTime(text: string): { hour: number; minute: number; phrase: string } | null {
  const periodClockRe =
    /(凌晨|早上|上午|中午|下午|傍晚|晚上|今晚|明早|明晚)?\s*(?<!\d)(\d{1,2})\s*[点時时](?:(\d{1,2})\s*分?|半)?(?:\s*([之以]?前|整|钟|开会|发|交|给|截止|左右))?/g

  for (const m1 of text.matchAll(periodClockRe)) {
    const period = m1[1] || ''
    const hourRaw = Number(m1[2])
    const hasMinuteOrHalf = Boolean(m1[3]) || m1[0].includes('半')
    const minute = m1[3] ? Number(m1[3]) : m1[0].includes('半') ? 30 : 0
    const contextSuffix = m1[4] || ''

    const afterText = text.slice((m1.index ?? 0) + m1[0].length).trimStart()
    if (!hasMinuteOrHalf && new RegExp(`^${CLOCK_QUANTIFIER_NOUNS}`).test(afterText)) {
      continue
    }
    if (!period && !hasMinuteOrHalf && !contextSuffix) {
      continue
    }

    let hour = hourRaw
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (
        (period === '下午' ||
          period === '傍晚' ||
          period === '晚上' ||
          period === '今晚' ||
          period === '明晚') &&
        hour >= 1 &&
        hour <= 11
      ) {
        hour += 12
      } else if (period === '中午' && hour >= 1 && hour <= 5) {
        hour += 12
      }
      if (hour <= 23) {
        return { hour, minute, phrase: m1[0].trim() }
      }
    }
  }

  const colonRe = /(?:(上午|下午|晚上|今晚|明早|明晚)\s*)?(?<!\d)(\d{1,2}):(\d{2})(?:\s*[之以]?前)?/
  const m2 = colonRe.exec(text)
  if (m2) {
    const period = m2[1] || ''
    let hour = Number(m2[2])
    const minute = Number(m2[3])
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (
        (period === '下午' || period === '晚上' || period === '今晚' || period === '明晚') &&
        hour >= 1 &&
        hour <= 11
      ) {
        hour += 12
      }
      if (hour <= 23) {
        return { hour, minute, phrase: m2[0].trim() }
      }
    }
  }

  return null
}

const DATE_DEADLINE_AFTER_RE =
  /^\s*(?:(?:凌晨|早上|上午|中午|下午|傍晚|晚上)\s*\d{1,2}\s*[点時时:]\d{0,2}\s*)?(?:前|之前|以前|内|底|截止|完成|交付|提交|发我|给我|交|上线|定稿|开会|汇报|审阅|评审|发布前)/
const DATE_DEADLINE_BEFORE_RE = /(?:截止|截至|最晚|不晚于|定在|安排在|限定在)\s*$/
const DATE_NEWS_AFTER_RE = /^\s*(?:停运|下线|停止服务|关闭|成立|出生|发布于|报道|快讯|发生|起正式)/

const TODAY_STRICT_PHRASE_RE =
  /(?:今晚|下班前|今夜前?|今天内|今日内|当天内|今天下班前|今日下班前|今天之前|今天以前|今天前|今日前|今天晚[上间]|今日晚[上间])/
const TODAY_CONTEXT_RE =
  /(今天|当天|今日(?!头条))(.{0,16})/

const TODAY_DELIVERY_AFTER_RE =
  /(?:内|之前|以前|前|下班前|截止|完成|做好|搞定|发我|给我|交|提交|上线|处理完|改完|跑完|整理完|推送|出稿|定稿|归档|改造|评估|整理|修好|交付|把)/

function parseExplicitDeadline(
  rawText: string,
  issuedAtMs: number
): { timestamp: number; matchedPhrase: string } | null {
  const cleaned = cleanTextForAnalysis(rawText)
  if (!cleaned || isPureQuestion(cleaned)) return null

  const base = toShanghaiParts(issuedAtMs)
  // For very long pasted content, scan only the head + tail where owner directives live
  const text =
    cleaned.length > 180 ? `${cleaned.slice(0, 110)} ${cleaned.slice(-70)}` : cleaned

  // 1. Immediate urgency: 立刻 / 马上 / 这会儿 / ASAP (with word boundary)
  const immediateMatch =
    /(立刻处理|马上处理|立刻|马上|这会儿|抓紧处理|(?<![A-Za-z0-9_.-])ASAP(?![A-Za-z0-9_.-]))/i.exec(
      text
    )
  if (immediateMatch) {
    const roundedMs = Math.ceil((issuedAtMs + 30 * 60 * 1000) / 60_000) * 60_000
    return { timestamp: roundedMs, matchedPhrase: immediateMatch[1] }
  }

  const explicitClock = parseExplicitClockTime(text)

  // 2. Explicit calendar date: YYYY年M月D日 / M月D日 / M月D号 — require deadline context!
  const fullDateRe = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g
  for (const fullDateMatch of text.matchAll(fullDateRe)) {
    const idx = fullDateMatch.index ?? 0
    const before = text.slice(Math.max(0, idx - 10), idx)
    const after = text.slice(idx + fullDateMatch[0].length, idx + fullDateMatch[0].length + 20)
    if (DATE_NEWS_AFTER_RE.test(after)) continue
    if (!DATE_DEADLINE_AFTER_RE.test(after) && !DATE_DEADLINE_BEFORE_RE.test(before)) {
      continue
    }

    const month = Number(fullDateMatch[2])
    const day = Number(fullDateMatch[3])
    let year = fullDateMatch[1] ? Number(fullDateMatch[1]) : base.year
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      if (!fullDateMatch[1]) {
        const candidate = fromShanghaiParts(year, month, day, 18, 0)
        if (issuedAtMs - candidate > 180 * 86_400_000) {
          year += 1
        }
      }
      const hour = explicitClock ? explicitClock.hour : 18
      const minute = explicitClock ? explicitClock.minute : 0
      const ts = fromShanghaiParts(year, month, day, hour, minute)
      const check = toShanghaiParts(ts)
      if (check.month === month && check.day === day) {
        const phrase = explicitClock
          ? `${fullDateMatch[0]} ${explicitClock.phrase}`
          : fullDateMatch[0]
        return { timestamp: ts, matchedPhrase: phrase.trim() }
      }
    }
  }

  // 3. Day of month: require month prefix (本月/下月/这个月/下个月) OR deadline suffix
  const dayOnlyRe =
    /(?:(本月|下月|这个月|下个月)\s*(?<!\d)(\d{1,2})\s*号|(?<!\d)(\d{1,2})\s*号\s*(前|之前|以前|内|底|完成|交|发|给|截止))/
  const dayOnlyMatch = dayOnlyRe.exec(text)
  if (dayOnlyMatch) {
    const monthPrefix = dayOnlyMatch[1] || ''
    const day = Number(dayOnlyMatch[2] || dayOnlyMatch[3])
    if (day >= 1 && day <= 31) {
      let year = base.year
      let month = base.month
      if (
        monthPrefix.startsWith('下') ||
        (!monthPrefix.startsWith('本') && !monthPrefix.startsWith('这') && day < base.day)
      ) {
        month += 1
        if (month > 12) {
          month = 1
          year += 1
        }
      }
      const hour = explicitClock ? explicitClock.hour : 18
      const minute = explicitClock ? explicitClock.minute : 0
      const ts = fromShanghaiParts(year, month, day, hour, minute)
      const check = toShanghaiParts(ts)
      if (check.day === day) {
        return { timestamp: ts, matchedPhrase: dayOnlyMatch[0].trim() }
      }
    }
  }

  // 4. Weekday: 本周X / 下周X / 周X / 星期X
  const weekdayRe = /(本周|这周|下周)?(?:周|星期)([一二三四五六日天])/
  const weekdayMatch = weekdayRe.exec(text)
  if (weekdayMatch) {
    const scope = weekdayMatch[1] || ''
    const targetDow = WEEKDAY_MAP[weekdayMatch[2]]
    const curDow = base.weekday === 0 ? 7 : base.weekday
    let deltaDays = targetDow - curDow
    if (scope === '下周') {
      deltaDays = 7 - curDow + targetDow
    } else if (scope === '本周' || scope === '这周') {
      deltaDays = targetDow - curDow
    } else if (deltaDays < 0) {
      deltaDays += 7
    }
    const hour = explicitClock ? explicitClock.hour : 18
    const minute = explicitClock ? explicitClock.minute : 0
    const ts = fromShanghaiParts(base.year, base.month, base.day + deltaDays, hour, minute)
    return { timestamp: ts, matchedPhrase: weekdayMatch[0] }
  }

  // 5. Generic 本周 / 下周
  const weekScopeMatch = /(下周|本周|这周)/.exec(text)
  if (weekScopeMatch) {
    const curDow = base.weekday === 0 ? 7 : base.weekday
    const deltaDays =
      weekScopeMatch[1] === '下周'
        ? 7 - curDow + 5
        : curDow <= 5
          ? 5 - curDow
          : 7 - curDow
    const hour = explicitClock ? explicitClock.hour : 18
    const minute = explicitClock ? explicitClock.minute : 0
    const ts = fromShanghaiParts(base.year, base.month, base.day + deltaDays, hour, minute)
    return { timestamp: ts, matchedPhrase: weekScopeMatch[1] }
  }

  // 6. Relative day phrases: 明早 / 明晚 / 明天 / 后天
  const tomorrowMorning = /(明早|明天早上|明天上午|明上午)/.exec(text)
  if (tomorrowMorning) {
    const hour = explicitClock ? explicitClock.hour : 12
    const minute = explicitClock ? explicitClock.minute : 0
    return {
      timestamp: fromShanghaiParts(base.year, base.month, base.day + 1, hour, minute),
      matchedPhrase: tomorrowMorning[1]
    }
  }

  const tomorrowEvening = /(明晚|明天晚上|明天晚)/.exec(text)
  if (tomorrowEvening) {
    const hour = explicitClock ? explicitClock.hour : 21
    const minute = explicitClock ? explicitClock.minute : 0
    return {
      timestamp: fromShanghaiParts(base.year, base.month, base.day + 1, hour, minute),
      matchedPhrase: tomorrowEvening[1]
    }
  }

  const tomorrowMatch = /(明天|次日)/.exec(text)
  if (tomorrowMatch) {
    const hour = explicitClock ? explicitClock.hour : 18
    const minute = explicitClock ? explicitClock.minute : 0
    return {
      timestamp: fromShanghaiParts(base.year, base.month, base.day + 1, hour, minute),
      matchedPhrase: tomorrowMatch[1]
    }
  }

  const dayAfterMatch = /(后天)/.exec(text)
  if (dayAfterMatch) {
    const hour = explicitClock ? explicitClock.hour : 18
    const minute = explicitClock ? explicitClock.minute : 0
    return {
      timestamp: fromShanghaiParts(base.year, base.month, base.day + 2, hour, minute),
      matchedPhrase: dayAfterMatch[1]
    }
  }

  // 6b. Strict today phrases: 今晚 / 下班前 / 今天内 / 今天...完成 (NOT narrative "今天我教你的话")
  const strictToday = TODAY_STRICT_PHRASE_RE.exec(text)
  const contextToday = !strictToday ? TODAY_CONTEXT_RE.exec(text) : null
  const todayMatchedPhrase = strictToday
    ? strictToday[0]
    : contextToday && (explicitClock || TODAY_DELIVERY_AFTER_RE.test(contextToday[2]))
      ? contextToday[1]
      : null

  if (todayMatchedPhrase) {
    if (explicitClock) {
      const ts = fromShanghaiParts(
        base.year,
        base.month,
        base.day,
        explicitClock.hour,
        explicitClock.minute
      )
      return {
        timestamp: ts,
        matchedPhrase: `${todayMatchedPhrase} ${explicitClock.phrase}`
      }
    }
    const today21 = fromShanghaiParts(base.year, base.month, base.day, 21, 0)
    if (issuedAtMs < today21) {
      return { timestamp: today21, matchedPhrase: todayMatchedPhrase }
    }
    const today23 = fromShanghaiParts(base.year, base.month, base.day, 23, 0)
    const deferred =
      base.hour < 22 ? today23 : Math.ceil((issuedAtMs + 60 * 60 * 1000) / 60_000) * 60_000
    return { timestamp: deferred, matchedPhrase: todayMatchedPhrase }
  }

  // 7. Standalone explicit clock time (e.g. "17点前给我", "下午4点半发我")
  if (explicitClock) {
    let ts = fromShanghaiParts(
      base.year,
      base.month,
      base.day,
      explicitClock.hour,
      explicitClock.minute
    )
    if (ts <= issuedAtMs) {
      ts = fromShanghaiParts(
        base.year,
        base.month,
        base.day + 1,
        explicitClock.hour,
        explicitClock.minute
      )
    }
    return { timestamp: ts, matchedPhrase: explicitClock.phrase }
  }

  return null
}

function estimateDefaultDeadline(issuedAtMs: number, level: DifficultyLevel): number {
  const base = toShanghaiParts(issuedAtMs)
  if (level === 'simple') {
    const plus2h = Math.ceil((issuedAtMs + 2 * 60 * 60 * 1000) / 60_000) * 60_000
    const today18 = fromShanghaiParts(base.year, base.month, base.day, 18, 0)
    if (base.hour >= 16 && base.hour < 18) return today18
    return plus2h
  }
  if (level === 'medium') {
    if (base.hour < 18) {
      return fromShanghaiParts(base.year, base.month, base.day, 22, 0)
    }
    return fromShanghaiParts(base.year, base.month, base.day + 1, 18, 0)
  }
  // complex -> +2 days 18:00
  return fromShanghaiParts(base.year, base.month, base.day + 2, 18, 0)
}

export type DeadlineAnalyzeOptions = {
  nowMs: number
  refDateStr?: string
  completed?: boolean
  manualDeadlineIso?: string
}

export function analyzeDeadline(
  text: string,
  issuedAtMs: number,
  difficultyLevel: DifficultyLevel,
  options: DeadlineAnalyzeOptions
): TaskDeadline {
  const refDateStr = options.refDateStr ?? formatShanghaiDate(options.nowMs)
  const cleaned = cleanTextForAnalysis(text)
  const suppressOverdue = Boolean(options.completed) || isPureQuestion(cleaned)

  if (options.manualDeadlineIso) {
    const manualMs = parseShanghaiDateTime(options.manualDeadlineIso)
    if (manualMs !== null) {
      const iso = formatShanghaiDateTime(manualMs)
      return {
        iso,
        timestamp: manualMs,
        display: formatShanghaiDisplay(manualMs, refDateStr),
        source: 'manual',
        sourceLabel: DEADLINE_SOURCE_LABELS.manual,
        overdue: !options.completed && options.nowMs > manualMs
      }
    }
  }

  const explicit = parseExplicitDeadline(text, issuedAtMs)
  if (explicit) {
    const iso = formatShanghaiDateTime(explicit.timestamp)
    return {
      iso,
      timestamp: explicit.timestamp,
      display: formatShanghaiDisplay(explicit.timestamp, refDateStr),
      source: 'explicit',
      sourceLabel: DEADLINE_SOURCE_LABELS.explicit,
      matchedPhrase: explicit.matchedPhrase,
      overdue: !suppressOverdue && options.nowMs > explicit.timestamp
    }
  }

  const estimatedMs = estimateDefaultDeadline(issuedAtMs, difficultyLevel)
  const iso = formatShanghaiDateTime(estimatedMs)
  return {
    iso,
    timestamp: estimatedMs,
    display: formatShanghaiDisplay(estimatedMs, refDateStr),
    source: 'estimated',
    sourceLabel: DEADLINE_SOURCE_LABELS.estimated,
    overdue: !suppressOverdue && options.nowMs > estimatedMs
  }
}

export const PROGRESS_BASE_MINUTES: Record<DifficultyLevel, number> = {
  simple: 8,
  medium: 25,
  complex: 50
}

const DISPATCH_SIGNAL_RE = /(?:已派单|派单给|开工|并行|已派发|拉起|启动.*worker|dispatch:ctx_)/i
const REVIEW_STAGE_RE =
  /(?:首版|出图|单测通过|启动独立.{0,16}审核|盲审|复审|破坏式实测|独立跨模型|独立异构模型|已逐张复核|实机截图|已出结论)/i
const POLISH_STAGE_RE =
  /(?:按.{0,24}审核.{0,12}修复|退回.{0,20}(?:修复|返修)|返修|二次复检|收尾|合入|修复闭环|复核通过|复测通过)/i
const WAITING_EXTERNAL_RE =
  /(?:等待.{0,14}(?:主人|用户|外部|审批|登录|授权|确认|回复|拍板|客户|同事|对方|人工)|请你.{0,12}(?:确认|登录|拍板|回复)|等你.{0,12}(?:拍板|体验|确认|回复))/i
const WAITING_BOT_RE =
  /(?:已派单给.{0,20}bot|退回.{0,20}bot|等待.{0,20}bot|已唤醒.{0,20}bot|派单给.{0,20}bot|dispatch:ctx_)/i

export type ProgressSignals = {
  status: string
  difficultyLevel: DifficultyLevel
  createdAt: number
  nowMs: number
  hasDispatch?: boolean
  subUnitsTotal?: number
  subUnitsCompleted?: number
  /** Concatenated full current-cycle progress comments/notes (excluding initial made/doneMeans wish-list). */
  latestProgressText?: string
  /** Latest status->waiting note when available (empty string if last waiting transition had no note). */
  waitingNote?: string
  /** True when the main item explicitly entered `waiting` with an empty note (clears stale dispatch note). */
  waitingNoteExplicitlyCleared?: boolean
  /** Optional monotonic floor derived from prior sequential sub-unit completions in the same cycle. */
  minStagePercent?: number
}

/**
 * Derive objective task progress percentage (0..100), stage label, and non-negative
 * Asia/Shanghai ETA strictly from real item events, sub-item completion ratio, and
 * orchestration worker dispatch states. Monotonically non-regressing within a cycle.
 */
export function analyzeProgressAndEta(signals: ProgressSignals): TaskProgress {
  const status = signals.status
  const nowMs = signals.nowMs
  const createdAt = Number.isFinite(signals.createdAt) ? signals.createdAt : nowMs

  if (status === 'done' || status === 'canceled') {
    return {
      percent: 100,
      remainingPercent: 0,
      stageLabel: status === 'canceled' ? '已取消' : '已完工',
      etaText: status === 'canceled' ? '已取消' : '已完工',
      isEstimate: false
    }
  }

  if (status === 'needs_you') {
    return {
      percent: 92,
      remainingPercent: 8,
      stageLabel: '交付已就绪，等待你的拍板',
      etaText: '等待外部/主人回复',
      isWaitingExternal: true,
      isEstimate: true
    }
  }

  const progressText = (signals.latestProgressText ?? '').trim()
  const waitingNote = (signals.waitingNote ?? '').trim()
  // Strip future-tense conditional clauses (e.g. "经独立跨模型盲测通过后自动回传", "完成后将拉独立盲测")
  // so initial dispatch notes do not prematurely trigger review/polish milestones.
  const stripFutureClauses = (s: string): string =>
    s
      .replace(/经.{0,24}(?:盲测|盲审|审核|复审|复核).{0,12}(?:后|再|唤醒)/g, ' ')
      .replace(/(?:完成后|完工回传|回传后|验收后).{0,36}/g, ' ')
      .replace(/待.{0,16}(?:后|再)(?:结项|验收|呈报|合入)/g, ' ')
  const combinedProgress = `${waitingNote}\n${progressText}`.trim()
  const actualStageProgress = stripFutureClauses(combinedProgress)
  const subTotal = Math.max(0, Math.floor(signals.subUnitsTotal ?? 0))
  const subDone = Math.max(0, Math.min(subTotal, Math.floor(signals.subUnitsCompleted ?? 0)))
  const hasDispatch =
    Boolean(signals.hasDispatch) || subTotal > 0 || DISPATCH_SIGNAL_RE.test(combinedProgress)
  const hasActiveSubUnit = subTotal > subDone

  let percent = 20
  let stageLabel = '已建单，准备拆解推进'

  if (status === 'planned') {
    percent = 10
    stageLabel = '已立项待启动'
  } else {
    // working / waiting: take monotonic high-water mark across dispatch, sub-unit ratio, and stage milestones
    if (hasDispatch) {
      percent = subTotal > 0 ? 40 : 38
      stageLabel = '已派单专职 Bot 研发推进中'
    }

    if (subTotal === 1 && subDone === 1) {
      percent = Math.max(percent, 75)
      stageLabel = '专职 Worker 已完工，主控核验收尾中'
    } else if (subTotal >= 2) {
      const ratioPct = Math.min(90, Math.round(30 + 55 * (subDone / subTotal)))
      // Prevent regression on subTotal: 1 -> 2 after 1st sub-unit already completed (75% must never drop to 58%)
      const sequentialFloor = subTotal === 2 && subDone === 1 ? 75 : 0
      const subPct = Math.max(ratioPct, sequentialFloor)
      if (subPct >= percent) {
        percent = subPct
        stageLabel =
          subTotal === 2 && subDone === 1
            ? '首轮子任务已完工，复审/收尾子单推进中（1/2）'
            : `多路子任务协同推进中（已完成 ${subDone}/${subTotal}）`
      }
    }

    if (REVIEW_STAGE_RE.test(actualStageProgress)) {
      const reviewWatermark = subDone >= 1 ? 78 : 68
      if (reviewWatermark >= percent) {
        percent = reviewWatermark
        stageLabel = /盲审|复审|审核|实测|跨模型|异构/.test(actualStageProgress)
          ? '独立跨模型盲审验证中'
          : '首版交付与验收核查中'
      }
    }

    if (POLISH_STAGE_RE.test(actualStageProgress)) {
      const polishWatermark = subDone >= 1 ? 84 : 82
      if (polishWatermark >= percent) {
        percent = polishWatermark
        stageLabel = /审核|盲审|复审|退回/.test(actualStageProgress)
          ? '独立跨模型盲审返修收尾'
          : '返修复检与合入收尾中'
      }
    }

    if (typeof signals.minStagePercent === 'number' && Number.isFinite(signals.minStagePercent)) {
      percent = Math.max(percent, Math.min(90, Math.round(signals.minStagePercent)))
    }

    percent = Math.max(10, Math.min(90, Math.round(percent)))
  }

  const remainingPercent = Math.max(0, 100 - percent)

  // Honest waiting-for-external/owner detection (never show fake countdown when waiting on human
  // or when main item re-entered waiting with no note and no active sub-unit!)
  const isWaitingExternal =
    status === 'waiting' &&
    ((WAITING_EXTERNAL_RE.test(waitingNote) && !WAITING_BOT_RE.test(waitingNote)) ||
      (Boolean(signals.waitingNoteExplicitlyCleared) && !waitingNote && !hasActiveSubUnit) ||
      (!hasDispatch && !WAITING_BOT_RE.test(waitingNote)))

  if (isWaitingExternal) {
    if (!stageLabel || stageLabel === '已建单，准备拆解推进') {
      stageLabel = '等待外部或主人回复确认'
    }
    return {
      percent,
      remainingPercent,
      stageLabel,
      etaText: '等待外部/主人回复',
      isWaitingExternal: true,
      isEstimate: true
    }
  }

  const baseMin = PROGRESS_BASE_MINUTES[signals.difficultyLevel] ?? 25
  const elapsedMin = Math.max(0, (nowMs - createdAt) / 60_000)

  if (elapsedMin >= baseMin) {
    return {
      percent,
      remainingPercent,
      stageLabel,
      etaText: '收尾阶段 · 随时可交付',
      isClosing: true,
      isEstimate: true
    }
  }

  const byPctMin = baseMin * (remainingPercent / 100)
  const byBudgetMin = Math.max(1, baseMin - elapsedMin)
  const remMin = Math.max(1, Math.round(byPctMin * 0.65 + byBudgetMin * 0.35))
  const etaMs = nowMs + remMin * 60_000
  const etaParts = toShanghaiParts(etaMs)
  const nowParts = toShanghaiParts(nowMs)
  const hhmm = `${String(etaParts.hour).padStart(2, '0')}:${String(etaParts.minute).padStart(2, '0')}`
  const crossesDay =
    etaParts.year !== nowParts.year ||
    etaParts.month !== nowParts.month ||
    etaParts.day !== nowParts.day
  const etaClock = crossesDay ? `明日 ${hhmm}` : hhmm

  return {
    percent,
    remainingPercent,
    stageLabel,
    etaText: `预计完成：约 ${remMin} 分钟后（约 ${etaClock}）`,
    etaClock,
    isEstimate: true
  }
}
