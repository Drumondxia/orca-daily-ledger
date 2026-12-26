import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import {
  analyzeDeadline,
  analyzeDifficulty,
  analyzeProgressAndEta,
  cleanTextForAnalysis,
  fromShanghaiParts,
  isBotEchoMessage,
  isBulkCalendarSyncCandidate,
  isSubstantiveCommand
} from './analyzer.ts'
import {
  buildExpectedCalendarTitle,
  extractEventRefFromOutput,
  resolveOrcaCliPath,
  sanitizeCalendarText,
  syncEntryToCalendar,
  type CalendarExecutor
} from './calendar.ts'
import {
  classifyPathKind,
  mineDeliverables,
  SAFE_DIRECT_OPEN_EXTENSIONS,
  safeOpenDeliverable,
  stripInternalIdsFromSummary,
  type OpenExecOptions,
  type OpenExecutor
} from './deliverables.ts'
import {
  collectDailyLedger,
  extractProjectProperNouns,
  extractSubMatchBigrams,
  extractWeChatMessageBody,
  formatLocalDate,
  hasExplicitProjectConflict,
  hasProjectConflict,
  parseLocalDateBounds,
  parseMemoryRules
} from './ledger.ts'
import {
  resolveLocalDataPaths,
  resolveOrcaBotsDir,
  resolveOrcaDataDir,
  resolvePrimaryMemoryPath
} from './paths.ts'
import { queryReadOnlyBatch } from './sqlite.ts'

function createSyntheticFixtureDir(year = 2026, month = 10, day = 15) {
  const root = mkdtempSync(path.join(tmpdir(), 'orca-daily-ledger-test-'))
  const orcaDir = path.join(root, 'orca-data')
  const botsDir = path.join(root, 'bots')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(path.join(botsDir, 'bot-10'), { recursive: true })
  mkdirSync(path.join(botsDir, 'win-bot-1'), { recursive: true })

  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  const prevDd = String(day - 1).padStart(2, '0')
  const nextDd = String(day + 1).padStart(2, '0')
  const dateKey = `${year}-${mm}-${dd}`
  const prevDateKey = `${year}-${mm}-${prevDd}`
  const nextDateKey = `${year}-${mm}-${nextDd}`
  const dateSlash = `${year}/${mm}/${dd}`
  const prevDateSlash = `${year}/${mm}/${prevDd}`

  writeFileSync(
    path.join(botsDir, 'bot-10', 'bot.json'),
    JSON.stringify({ id: 'bot-chief', name: 'Synthetic Chief Bot' }),
    'utf8'
  )
  writeFileSync(
    path.join(botsDir, 'win-bot-1', 'bot.json'),
    JSON.stringify({ id: 'bot-code', name: 'Synthetic Code Bot' }),
    'utf8'
  )

  writeFileSync(
    path.join(botsDir, 'bot-10', 'MEMORY.md'),
    [
      '# Synthetic Memory',
      `- ${prevDateKey} Old rule from previous day`,
      `- ${dateKey} **检索规范**：优先检查本地合成知识库索引再扩展。`,
      `- ${dateKey} 【任务闭环】所有合成测试任务需经确认后归档。`,
      `- ${dateKey} 通用规则：保持只读模式访问原生数据库。`,
      `- ${nextDateKey} Next day synthetic rule`
    ].join('\n'),
    'utf8'
  )

  const sessionDbPath = path.join(orcaDir, 'agent-session-domain.db')
  const sdb = new DatabaseSync(sessionDbPath)
  sdb.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE journal_submission_attempts (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      attempt_sequence INTEGER NOT NULL,
      submitted_at INTEGER NOT NULL,
      admission_body_json TEXT
    );
  `)

  const insertSession = sdb.prepare(
    'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
  )
  insertSession.run('sess-pc-1', JSON.stringify({ conversationName: 'Synthetic Feature Session', location: 'local' }))
  insertSession.run('sess-tidy', JSON.stringify({ conversationName: 'Tidy-up', location: 'local' }))
  insertSession.run('sess-look', JSON.stringify({ conversationName: 'Look around', location: 'local' }))
  insertSession.run('sess-wx', JSON.stringify({ conversationName: 'Synthetic Chief Home', location: { botId: 'bot-chief' } }))
  insertSession.run('sess-mb', JSON.stringify({ conversationName: 'Synthetic Mobile Check', location: 'local' }))
  insertSession.run('sess-unfiled', JSON.stringify({ conversationName: 'Unfiled Direct Session', location: { botId: 'bot-chief' } }))

  const insertSub = sdb.prepare(
    'INSERT INTO journal_submission_attempts (session_id, message_id, attempt_sequence, submitted_at, admission_body_json) VALUES (?, ?, ?, ?, ?)'
  )

  const ts = (d: number, hour: number, min: number, sec = 0) =>
    new Date(year, month - 1, d, hour, min, sec, 0).getTime()

  // 1. Previous day 23:59:59 (excluded by local day boundary)
  insertSub.run(
    'sess-pc-1',
    'msg-prev-day',
    1,
    ts(day - 1, 23, 59, 59),
    JSON.stringify({ blocks: [{ type: 'text', text: 'Previous day message' }], typedBy: { by: 'host' } })
  )

  // 2. Desktop messages + duplicate attempt + trivial ack
  insertSub.run(
    'sess-pc-1',
    'msg-pc-1',
    1,
    ts(day, 9, 10),
    JSON.stringify({ blocks: [{ type: 'text', text: '今天帮我改造合成看板前端页面' }], typedBy: { by: 'host' } })
  )
  insertSub.run(
    'sess-pc-1',
    'msg-pc-1',
    2,
    ts(day, 9, 10, 5),
    JSON.stringify({ blocks: [{ type: 'text', text: '今天帮我改造合成看板前端页面' }], typedBy: { by: 'host' } })
  )
  insertSub.run(
    'sess-pc-1',
    'msg-pc-2',
    1,
    ts(day, 11, 20),
    JSON.stringify({ blocks: [{ type: 'text', text: '收到' }], typedBy: { by: 'host' } })
  )

  // 3. Noise host rows (stripped)
  insertSub.run(
    'sess-tidy',
    'msg-tidy',
    1,
    ts(day, 9, 30),
    JSON.stringify({ blocks: [{ type: 'text', text: 'Auto tidy up' }], typedBy: { by: 'host' } })
  )
  insertSub.run(
    'sess-look',
    'msg-look',
    1,
    ts(day, 9, 31),
    JSON.stringify({ blocks: [{ type: 'text', text: 'Auto look around' }], typedBy: { by: 'host' } })
  )
  insertSub.run(
    'sess-pc-1',
    'msg-restart',
    1,
    ts(day, 9, 32),
    JSON.stringify({ blocks: [{ type: 'text', text: 'Orca restarted.' }], typedBy: { by: 'host' } })
  )

  // 4. Mobile message (typedBy.by === 'device')
  insertSub.run(
    'sess-mb',
    'msg-mb-1',
    1,
    ts(day, 18, 15),
    JSON.stringify({ blocks: [{ type: 'text', text: '明早帮我查一下合成进度' }], typedBy: { by: 'device' } })
  )

  // 4b. Unfiled session (no formal item on this day) -> first substantive directive becomes 1 unfiled lead
  insertSub.run(
    'sess-unfiled',
    'msg-unfiled-1',
    1,
    ts(day, 19, 10),
    JSON.stringify({ blocks: [{ type: 'text', text: '请帮我核对合成服务器证书续期清单' }], typedBy: { by: 'host' } })
  )
  insertSub.run(
    'sess-unfiled',
    'msg-unfiled-2',
    1,
    ts(day, 19, 15),
    JSON.stringify({ blocks: [{ type: 'text', text: '顺便再检查一下备用域名解析记录' }], typedBy: { by: 'host' } })
  )

  // 5. WeChat messages wrapped inside mail envelope:
  const wxValid = [
    '──── From: bot-wx (synthetic) ────',
    'Subject: wechat',
    `📱 **微信消息**（${dateSlash} 15:05:10）`,
    '',
    '请把今天的合成报表整理成清单发给我',
    '---',
    '_说明：自动转发_'
  ].join('\n')
  insertSub.run('sess-wx', 'msg-wx-1', 1, ts(day, 15, 5, 12), JSON.stringify({ blocks: [{ type: 'text', text: wxValid }] }))

  // Duplicate WeChat message with identical inner timestamp (deduped)
  insertSub.run('sess-wx', 'msg-wx-1-dup', 1, ts(day, 15, 6, 0), JSON.stringify({ blocks: [{ type: 'text', text: wxValid }] }))

  // Cross-day retry WeChat message (skipped)
  const wxCrossDay = [
    '──── From: bot-wx (synthetic) ────',
    `📱 **微信消息**（${prevDateSlash} 22:10:00）`,
    '',
    '昨天重试的微信旧消息',
    '---'
  ].join('\n')
  insertSub.run('sess-wx', 'msg-wx-old', 1, ts(day, 8, 0, 5), JSON.stringify({ blocks: [{ type: 'text', text: wxCrossDay }] }))

  // Trivial WeChat ack (counts in wx KPI & 全部对话, filtered out from 任务与命令)
  const wxAck = [`📱 **微信消息**（${dateSlash} 16:00:00）`, '', '好的', '---'].join('\n')
  insertSub.run('sess-wx', 'msg-wx-ack', 1, ts(day, 16, 0, 2), JSON.stringify({ blocks: [{ type: 'text', text: wxAck }] }))

  // WeChat attachment (counted in wxAttachments, not wx text)
  const wxAttach = `📱 **微信消息**（${dateSlash} 16:05:00）\n微信附件消息：synthetic-photo.jpg`
  insertSub.run('sess-wx', 'msg-wx-att', 1, ts(day, 16, 5, 2), JSON.stringify({ blocks: [{ type: 'text', text: wxAttach }] }))

  // 6. Background coordination: Worker dispatch & Bot mail
  insertSub.run(
    'sess-worker',
    'msg-worker-1',
    1,
    ts(day, 10, 0),
    JSON.stringify({
      blocks: [{ type: 'text', text: 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker\nTask: synthetic' }]
    })
  )
  insertSub.run(
    'sess-mail',
    'msg-mail-1',
    1,
    ts(day, 10, 5),
    JSON.stringify({ blocks: [{ type: 'text', text: '──── From: bot-chief ────\nPlease run synthetic build' }] })
  )
  insertSub.run(
    'sess-mail',
    'msg-mail-2',
    1,
    ts(day, 10, 10),
    JSON.stringify({ blocks: [{ type: 'text', text: 'Agent mail update: synthetic done' }] })
  )

  // 7. Next day 00:00:00 (excluded)
  insertSub.run(
    'sess-pc-1',
    'msg-next-day',
    1,
    ts(day + 1, 0, 0, 0),
    JSON.stringify({ blocks: [{ type: 'text', text: 'Next day midnight message' }], typedBy: { by: 'host' } })
  )

  sdb.close()

  const itemsDbPath = path.join(orcaDir, 'bot-items.sqlite')
  const idb = new DatabaseSync(itemsDbPath)
  idb.exec(`
    CREATE TABLE items (
      uid TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE,
      owner_bot_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE TABLE item_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_uid TEXT NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)

  const insItem = idb.prepare(
    'INSERT INTO items (uid, number, owner_bot_id, chat_id, source, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
  insItem.run('item-1', 101, 'bot-code', 'sess-pc-1', JSON.stringify({ kind: 'chat', title: 'Synthetic Feature Session' }), '立刻处理合成配置检查', 'done', ts(day, 9, 15), ts(day, 10, 30), ts(day, 10, 30))
  insItem.run('item-2', 102, 'bot-chief', 'sess-wx', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '三模型深度调研方案确认', 'needs_you', ts(day, 15, 10), ts(day, 15, 20), null)
  insItem.run('item-3', 103, 'bot-code', 'sess-mb', JSON.stringify({ kind: 'chat', title: 'Synthetic Mobile Check' }), '整理逐字稿与周报笔记', 'working', ts(day, 18, 20), ts(day, 18, 25), null)
  // Cross-day open item
  insItem.run('item-old-open', 99, 'bot-chief', 'sess-pc-1', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '跨日等待审批事项', 'waiting', ts(day - 1, 14, 0), ts(day - 1, 15, 0), null)

  const insEv = idb.prepare(
    'INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)'
  )
  insEv.run('item-1', 'status', JSON.stringify({ kind: 'owner' }), JSON.stringify({ from: 'needs_you', to: 'done', note: 'Approved synthetic delivery' }), ts(day, 10, 30))
  insEv.run('item-2', 'status', JSON.stringify({ kind: 'bot' }), JSON.stringify({ from: 'working', to: 'needs_you', note: 'Please pick synthetic option A or B' }), ts(day, 15, 20))
  insEv.run('item-2', 'commented', JSON.stringify({ kind: 'owner' }), JSON.stringify({ text: 'Choose synthetic option A' }), ts(day, 15, 25))
  idb.close()

  return {
    root,
    dateKey,
    paths: {
      orcaDataDir: orcaDir,
      sessionDbPath,
      itemsDbPath,
      botsDir,
      primaryMemoryPath: path.join(botsDir, 'bot-10', 'MEMORY.md')
    },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('dynamic path resolution supports Windows, macOS, Linux, and env overrides', () => {
  const winHome = path.win32.join('C:', 'Users', 'demo')
  const winAppData = path.win32.join(winHome, 'AppData', 'Roaming')
  assert.equal(
    resolveOrcaDataDir({ platform: 'win32', env: { APPDATA: winAppData }, home: winHome }),
    path.win32.join(winAppData, 'orca')
  )
  assert.equal(
    resolveOrcaDataDir({ platform: 'darwin', env: {}, home: '/Users/demo' }),
    '/Users/demo/Library/Application Support/orca'
  )
  assert.equal(
    resolveOrcaDataDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/home/demo/.cfg' }, home: '/home/demo' }),
    '/home/demo/.cfg/orca'
  )
  assert.equal(
    resolveOrcaBotsDir({ platform: 'darwin', env: {}, home: '/Users/demo' }),
    '/Users/demo/.orca/bots'
  )
  const override = resolveLocalDataPaths({
    platform: 'linux',
    env: { ORCA_USER_DATA_PATH: '/tmp/custom-orca', ORCA_BOTS_DIR: '/tmp/custom-bots' },
    home: '/home/demo'
  })
  assert.equal(override.sessionDbPath, '/tmp/custom-orca/agent-session-domain.db')
  assert.equal(override.itemsDbPath, '/tmp/custom-orca/bot-items.sqlite')
  assert.equal(override.primaryMemoryPath, '/tmp/custom-bots/bot-10/MEMORY.md')
})

test('isSubstantiveCommand filters trivial short acknowledgements while preserving actionable directives', () => {
  for (const trivial of ['好', '好的', '收到', '嗯', '嗯嗯', '谢谢', 'OK', 'ok.', '行', '1', '可以', '辛苦了！']) {
    assert.equal(isSubstantiveCommand(trivial), false, `Expected "${trivial}" to be filtered as trivial`)
  }
  for (const cmd of ['查一下今日排班', '把逐字稿整理成公众号文章', '立刻处理插件打包', '明天上午开会前发我PPT']) {
    assert.equal(isSubstantiveCommand(cmd), true, `Expected "${cmd}" to be kept as substantive command`)
  }
})

test('analyzeDifficulty classifies simple / medium / complex with keywords, worker signals, and manual overrides', () => {
  const simple = analyzeDifficulty('帮我查一下今天的配置状态')
  assert.equal(simple.level, 'simple')
  assert.equal(simple.icon, '⚡')
  assert.equal(simple.source, 'auto')

  const medium = analyzeDifficulty('把这份逐字稿改成公众号文章并整理笔记')
  assert.equal(medium.level, 'medium')
  assert.equal(medium.icon, '🔧')

  const complex = analyzeDifficulty('做一次三模型深度调研并设计自研插件架构')
  assert.equal(complex.level, 'complex')
  assert.equal(complex.icon, '🔥')

  // Worker signal escalation
  const escalated = analyzeDifficulty('帮我查一下状态', { relatedWorkerCount: 2 })
  assert.equal(escalated.level, 'complex')

  // Manual override
  const manual = analyzeDifficulty('三模型深度调研', { manualLevel: 'simple' })
  assert.equal(manual.level, 'simple')
  assert.equal(manual.source, 'manual')
})

test('analyzeDeadline parses explicit Asia/Shanghai time phrases, difficulty defaults, overdue detection, and manual override', () => {
  // Base reference: 2026-12-25 (Friday) 10:00 Asia/Shanghai
  const issued10am = fromShanghaiParts(2026, 12, 25, 10, 0)
  const nowNoon = fromShanghaiParts(2026, 12, 25, 12, 0)

  // 1. 立刻 -> +30m (10:30), overdue at 12:00
  const imm = analyzeDeadline('立刻处理这个告警', issued10am, 'simple', { nowMs: nowNoon, refDateStr: '2026-12-25' })
  assert.equal(imm.iso, '2026-12-25T10:30')
  assert.equal(imm.source, 'explicit')
  assert.equal(imm.overdue, true)

  // Completed item is never overdue
  const immDone = analyzeDeadline('立刻处理这个告警', issued10am, 'simple', { nowMs: nowNoon, refDateStr: '2026-12-25', completed: true })
  assert.equal(immDone.overdue, false)

  // 2. 今天 / 今晚 / 下班前 -> 21:00
  const todayDl = analyzeDeadline('今天把这份报告发我', issued10am, 'medium', { nowMs: nowNoon, refDateStr: '2026-12-25' })
  assert.equal(todayDl.iso, '2026-12-25T21:00')
  assert.equal(todayDl.source, 'explicit')
  assert.equal(todayDl.overdue, false)

  // 2b. Late evening >= 21:00 deferral
  const issued2130 = fromShanghaiParts(2026, 12, 25, 21, 30)
  const lateToday = analyzeDeadline('今晚把脚本修好', issued2130, 'simple', { nowMs: issued2130, refDateStr: '2026-12-25' })
  assert.equal(lateToday.iso, '2026-12-25T23:00')

  const issued2230 = fromShanghaiParts(2026, 12, 25, 22, 30)
  const veryLateToday = analyzeDeadline('今天处理完', issued2230, 'simple', { nowMs: issued2230, refDateStr: '2026-12-25' })
  assert.equal(veryLateToday.iso, '2026-12-25T23:30')

  // 3. 明早 -> +1d 12:00, 明天 -> +1d 18:00, 明晚 -> +1d 21:00
  assert.equal(analyzeDeadline('明早给我看结果', issued10am, 'simple', { nowMs: nowNoon }).iso, '2026-12-26T12:00')
  assert.equal(analyzeDeadline('明天整理完成', issued10am, 'medium', { nowMs: nowNoon }).iso, '2026-12-26T18:00')
  assert.equal(analyzeDeadline('明晚最终确认', issued10am, 'medium', { nowMs: nowNoon }).iso, '2026-12-26T21:00')

  // 4. 周X / 下周 / X月X日 / X号 / X点前
  // 2026-12-25 is Friday; 下周一 is 2026-12-28
  assert.equal(analyzeDeadline('下周一上午10点前提交', issued10am, 'medium', { nowMs: nowNoon }).iso, '2026-12-28T10:00')
  assert.equal(analyzeDeadline('12月30日下午3点前发我', issued10am, 'medium', { nowMs: nowNoon }).iso, '2026-12-30T15:00')
  assert.equal(analyzeDeadline('28号交初稿', issued10am, 'medium', { nowMs: nowNoon }).iso, '2026-12-28T18:00')
  assert.equal(analyzeDeadline('17点前把清单给我', issued10am, 'simple', { nowMs: nowNoon }).iso, '2026-12-25T17:00')

  // 5. Estimated defaults by difficulty when no explicit time phrase
  const estSimple = analyzeDeadline('检查配置文件', issued10am, 'simple', { nowMs: nowNoon })
  assert.equal(estSimple.source, 'estimated')
  assert.equal(estSimple.iso, '2026-12-25T12:00')

  const estMediumMorning = analyzeDeadline('改写公众号文章', issued10am, 'medium', { nowMs: nowNoon })
  assert.equal(estMediumMorning.source, 'estimated')
  assert.equal(estMediumMorning.iso, '2026-12-25T22:00')

  const estMediumEvening = analyzeDeadline('改写公众号文章', fromShanghaiParts(2026, 12, 25, 19, 0), 'medium', { nowMs: fromShanghaiParts(2026, 12, 25, 19, 0) })
  assert.equal(estMediumEvening.iso, '2026-12-26T18:00')

  const estComplex = analyzeDeadline('全站重构与三模型深研', issued10am, 'complex', { nowMs: nowNoon })
  assert.equal(estComplex.source, 'estimated')
  assert.equal(estComplex.iso, '2026-12-27T18:00')

  // 6. Manual override wins over explicit text
  const manual = analyzeDeadline('立刻处理', issued10am, 'simple', {
    nowMs: nowNoon,
    manualDeadlineIso: '2026-12-29T16:30'
  })
  assert.equal(manual.source, 'manual')
  assert.equal(manual.iso, '2026-12-29T16:30')
  assert.equal(manual.overdue, false)

  // 7. Regression: false-positive guards for 1号店 / 105号工位 / 3点建议 / 今日头条
  for (const text of [
    '帮我查下1号店订单',
    '处理105号工位设备报修',
    '提炼3点核心建议',
    '生成一篇今日头条文章'
  ]) {
    const res = analyzeDeadline(text, issued10am, 'medium', {
      nowMs: nowNoon,
      refDateStr: '2026-12-25'
    })
    assert.equal(
      res.source,
      'estimated',
      `Expected "${text}" not to falsely match explicit deadline (got ${res.matchedPhrase ?? res.iso})`
    )
  }

  // Positive counterparts still match explicit deadlines accurately
  assert.equal(
    analyzeDeadline('本月28号完成审阅', issued10am, 'medium', { nowMs: nowNoon }).iso,
    '2026-12-28T18:00'
  )
  assert.equal(
    analyzeDeadline('9点整开会讨论', fromShanghaiParts(2026, 12, 25, 8, 0), 'simple', {
      nowMs: fromShanghaiParts(2026, 12, 25, 8, 10)
    }).iso,
    '2026-12-25T09:00'
  )
  assert.equal(
    analyzeDeadline('今日完成周报整理', issued10am, 'medium', { nowMs: nowNoon }).iso,
    '2026-12-25T21:00'
  )
})

test('extractEventRefFromOutput ignores Orca RPC envelope request UUIDs and reads only result payload', () => {
  // Standard Orca RPC envelope with top-level transient request UUID
  assert.equal(
    extractEventRefFromOutput(
      JSON.stringify({
        id: 'req-uuid-should-ignore',
        ok: true,
        result: { ref: 'calendar:primary:event:mock-evt-001' },
        _meta: { version: 1 }
      })
    ),
    'calendar:primary:event:mock-evt-001'
  )

  // Nested result.event.ref
  assert.equal(
    extractEventRefFromOutput(
      JSON.stringify({
        id: 'req-uuid-2',
        ok: true,
        result: { event: { ref: 'calendar:primary:event:mock-evt-002' } },
        _meta: {}
      })
    ),
    'calendar:primary:event:mock-evt-002'
  )

  // RPC envelope missing event ref in result MUST NOT fall back to top-level request id
  assert.equal(
    extractEventRefFromOutput(
      JSON.stringify({
        id: 'req-uuid-only',
        ok: true,
        result: {}
      })
    ),
    null
  )

  // RPC error envelope returns null
  assert.equal(
    extractEventRefFromOutput(
      JSON.stringify({
        id: 'req-uuid-err',
        ok: false,
        error: 'calendar unavailable'
      })
    ),
    null
  )
})

test('calendar sanitization, CLI path resolution, and idempotent create/update with forced Asia/Shanghai', async () => {
  // Dynamic CLI locator
  assert.equal(
    resolveOrcaCliPath({ env: { ORCA_CLI_COMMAND: '/custom/bin/orca' }, fileExists: () => false }),
    '/custom/bin/orca'
  )
  const winHome = path.win32.join('C:', 'Users', 'demo')
  const winLocalAppData = path.win32.join(winHome, 'AppData', 'Local')
  assert.equal(
    resolveOrcaCliPath({
      platform: 'win32',
      env: { LOCALAPPDATA: winLocalAppData, PATH: '' },
      home: winHome,
      fileExists: () => false
    }),
    path.win32.join(winLocalAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  )
  assert.equal(
    resolveOrcaCliPath({
      platform: 'darwin',
      env: { PATH: '' },
      home: '/Users/demo',
      fileExists: () => false
    }),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )

  // Privacy redaction (synthetic tokens assembled dynamically to avoid false-positive static scanner hits)
  const fakePhone = ['138', '0000', '5678'].join('')
  const fakeId = ['110101', '19900101', '123X'].join('')
  const fakeEmail = ['demo', 'example.com'].join('@')
  const fakeKey = ['sk', 'abcdef1234567890'].join('-')
  const fakeBareToken = ['token', 'abc987xyz'].join('=')
  const fakeAuth = ['auth', 'secret999'].join(':')
  const fakeUserPathWin = ['C:', 'Users', 'demo', 'secret.txt'].join('\\')
  const fakeUserPathSlash = ['C:', 'Users', 'demo', 'docs', 'plan.md'].join('/')
  const dirty = `联系 ${fakePhone} 身份证 ${fakeId} 邮箱 ${fakeEmail} 密钥 ${fakeKey} ${fakeBareToken} ${fakeAuth} 路径 ${fakeUserPathWin} 以及 ${fakeUserPathSlash}`
  const clean = sanitizeCalendarText(dirty, 300)
  assert.ok(!clean.includes(fakePhone))
  assert.ok(!clean.includes(fakeId))
  assert.ok(!clean.includes(fakeEmail))
  assert.ok(!clean.includes(fakeKey))
  assert.ok(!clean.includes('abc987xyz'))
  assert.ok(!clean.includes('secret999'))
  assert.ok(!clean.includes('demo'))
  assert.ok(clean.includes('[手机已脱敏]'))
  assert.ok(clean.includes('[证件号已脱敏]'))
  assert.ok(clean.includes('[邮箱已脱敏]'))
  assert.ok(clean.includes('[密钥已脱敏]'))
  assert.ok(clean.includes('[本机路径]'))

  // Mocked CLI returning realistic Orca RPC envelopes (with top-level request UUIDs that must be ignored)
  const calls: Array<{ cmd: string; args: readonly string[] }> = []
  let reqSeq = 0
  const mockExec: CalendarExecutor = async (cmd, args) => {
    calls.push({ cmd, args: [...args] })
    reqSeq++
    if (args[1] === 'create') {
      return {
        stdout: JSON.stringify({
          id: `req-uuid-create-${reqSeq}`,
          ok: true,
          result: { ref: 'calendar:primary:event:mock-evt-001' },
          _meta: {}
        })
      }
    }
    return {
      stdout: JSON.stringify({
        id: `req-uuid-update-${reqSeq}`,
        ok: true,
        result: { event: { ref: args[2] } },
        _meta: {}
      })
    }
  }

  const fakePhone2 = ['139', '0000', '1111'].join('')
  const baseEntry = {
    id: 'item:demo-1',
    kind: 'item' as const,
    isCommand: true,
    title: `--leading-dash 整理报告并联系 ${fakePhone2}`,
    channel: 'wx' as const,
    channelLabel: '微信 ClawBot',
    botId: 'bot-1',
    botName: 'Synthetic Bot',
    status: 'working',
    statusLabel: '推进中',
    date: '2026-12-25',
    crossDay: false,
    itemNumber: undefined as number | undefined,
    timestamp: fromShanghaiParts(2026, 12, 25, 10, 0),
    timeStr: '10:00',
    confirmed: false,
    difficulty: analyzeDifficulty('整理报告'),
    deadline: analyzeDeadline('今晚完成', fromShanghaiParts(2026, 12, 25, 10, 0), 'medium', {
      nowMs: fromShanghaiParts(2026, 12, 25, 11, 0),
      refDateStr: '2026-12-25'
    })
  }

  // 1st sync -> create with --tz Asia/Shanghai and --title=... / --body=... (safe for leading `--`)
  const res1 = await syncEntryToCalendar(baseEntry, undefined, { exec: mockExec, cliPath: 'mock-orca', now: 1000 })
  assert.equal(res1.action, 'created')
  assert.equal(res1.record.eventRef, 'calendar:primary:event:mock-evt-001')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[1], 'create')
  const tzIdx1 = calls[0].args.indexOf('--tz')
  assert.equal(calls[0].args[tzIdx1 + 1], 'Asia/Shanghai')
  const titleArg1 = calls[0].args.find((a) => a.startsWith('--title='))
  assert.ok(titleArg1 && titleArg1.startsWith('--title=--leading-dash '))
  assert.ok(!titleArg1.includes(fakePhone2))
  assert.ok(calls[0].args.some((a) => a.startsWith('--body=')))

  // 2nd sync unchanged -> idempotent skip (0 new CLI calls)
  const res2 = await syncEntryToCalendar(baseEntry, res1.record, { exec: mockExec, cliPath: 'mock-orca', now: 2000 })
  assert.equal(res2.action, 'skipped')
  assert.equal(calls.length, 1)

  // 3rd sync after completion with 90分 -> update existing ref, title prefixed with ✅ [90分]
  const scoredEntry = { ...baseEntry, confirmed: true, score: 90, comment: '清晰高效' }
  const res3 = await syncEntryToCalendar(scoredEntry, res1.record, { exec: mockExec, cliPath: 'mock-orca', now: 3000 })
  assert.equal(res3.action, 'updated')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].args[1], 'update')
  assert.equal(calls[1].args[2], 'calendar:primary:event:mock-evt-001')
  const tzIdx2 = calls[1].args.indexOf('--tz')
  assert.equal(calls[1].args[tzIdx2 + 1], 'Asia/Shanghai')
  const titleArg2 = calls[1].args.find((a) => a.startsWith('--title='))
  assert.equal(titleArg2, `--title=${buildExpectedCalendarTitle(scoredEntry)}`)
  assert.ok(titleArg2.startsWith('--title=✅ [90分] '))

  // 4th sync when only comment changes -> syncedBody detects change and updates body!
  const updatedCommentEntry = { ...scoredEntry, comment: '补充复盘说明' }
  const res4 = await syncEntryToCalendar(updatedCommentEntry, res3.record, { exec: mockExec, cliPath: 'mock-orca', now: 4000 })
  assert.equal(res4.action, 'updated')
  assert.equal(calls.length, 3)
  const bodyArg4 = calls[2].args.find((a) => a.startsWith('--body='))
  assert.ok(bodyArg4 && bodyArg4.includes('补充复盘说明'))
})

test('extractWeChatMessageBody and parseMemoryRules parse structured synthetic text cleanly', () => {
  const raw = [
    '──── From: bot-x ────',
    '📱 **微信消息**（2026/10/15 10:11:12）',
    '',
    '第一行合成内容',
    '第二行合成内容',
    '---',
    '_说明：末尾注释_'
  ].join('\n')
  assert.equal(extractWeChatMessageBody(raw), '第一行合成内容 第二行合成内容')

  const rules = parseMemoryRules(
    [
      '- 2026-10-15 **分工原则**：专职干活。',
      '- 2026-10-15 【只读铁律】禁止写入原库。',
      '- 2026-10-15 纯文本长期铁律不带标签',
      '- 2026-10-14 其他日期应忽略'
    ].join('\n'),
    '2026-10-15'
  )
  assert.equal(rules.length, 3)
  assert.equal(rules[0].tag, '分工原则')
  assert.equal(rules[0].text, '专职干活。')
  assert.equal(rules[1].tag, '只读铁律')
  assert.equal(rules[2].tag, '长期铁律 #3')
})

test('2026-12-25 data regression: exact KPIs, 3-channel command filtering, ordering, and satisfaction stats', async () => {
  const fx = createSyntheticFixtureDir(2026, 12, 25)
  try {
    const bounds = parseLocalDateBounds('2026-12-25')
    assert.equal(bounds.date, '2026-12-25')
    assert.equal(bounds.slashPrefix, '2026/12/25')
    assert.equal(formatLocalDate(bounds.startMs), '2026-12-25')
    assert.equal(formatLocalDate(bounds.endMs - 1), '2026-12-25')

    const snap = await collectDailyLedger({
      date: '2026-12-25',
      now: fromShanghaiParts(2026, 12, 25, 20, 0),
      paths: fx.paths
    })

    assert.deepEqual(snap.warnings, [])
    // KPI regression: 4 pc (msg-pc-1 deduped + msg-pc-2 + 2 unfiled), 2 wx (valid + ack), 1 mb = 7; 1 attachment
    assert.equal(snap.kpi.ownerMessages.pc, 4)
    assert.equal(snap.kpi.ownerMessages.wx, 2)
    assert.equal(snap.kpi.ownerMessages.mb, 1)
    assert.equal(snap.kpi.ownerMessages.total, 7)
    assert.equal(snap.kpi.ownerMessages.wxAttachments, 1)

    // Background coordination: 1 worker + 2 botMail = 3
    assert.equal(snap.kpi.background.worker, 1)
    assert.equal(snap.kpi.background.botMail, 2)
    assert.equal(snap.kpi.background.total, 3)
    assert.equal(snap.kpi.funnel.rawWakeups, 10)

    // Tasks on 2026-12-25: 3 items
    assert.equal(snap.kpi.tasks.total, 3)
    assert.equal(snap.kpi.tasks.done, 1)
    assert.equal(snap.kpi.tasks.needsYou, 1)
    assert.equal(snap.kpi.tasks.active, 1)

    // Decisions: 2 owner actions + 1 needs_you event + 3 MEMORY rules = 6
    assert.equal(snap.kpi.decisions.ownerActions, 2)
    assert.equal(snap.kpi.decisions.needsYouEvents, 1)
    assert.equal(snap.kpi.decisions.rules, 3)
    assert.equal(snap.kpi.decisions.total, 6)

    // P0-2 Stream filtering:
    // 4 Orca items (3 day + 1 cross-day) + 1 unfiled lead (grouped from sess-unfiled's 2 turns) = 5 in confirmations
    // Same-session chat turns (sess-pc-1, sess-wx, sess-mb) stay in allEntries ("全部三端对话"), NOT flooding confirmations!
    assert.equal(snap.confirmations.length, 5)
    assert.equal(snap.allEntries.length, 11)
    // P0-3: item-1 is status==='done' (finished, awaiting rating) -> activePendingCount === 4, pendingRatingCount === 1
    assert.equal(snap.activePendingCount, 4)
    assert.equal(snap.pendingRatingCount, 1)
    assert.equal(snap.unconfirmedCount, 5)

    // Active needs_you Orca item (#102) sorts FIRST ahead of working/waiting/unfiled leads/done items!
    assert.equal(snap.confirmations[0].id, 'item:item-2')
    assert.equal(snap.confirmations[0].status, 'needs_you')
    const unfiledLead = snap.confirmations.find((c) => c.isUnfiledLead)!
    assert.ok(unfiledLead)
    assert.equal(unfiledLead.statusLabel, '未立项线索')
    assert.equal(unfiledLead.botName, 'Synthetic Chief Bot')
    // Unfiled lead sorts AFTER formal active items (#102 needs_you, #103 working, #99 waiting)
    assert.ok(snap.confirmations.indexOf(unfiledLead) >= 3)

    // P0-3: Archived done item (#101 "立刻处理") MUST NOT be flagged overdue!
    const doneItem = snap.confirmations.find((c) => c.id === 'item:item-1')!
    assert.equal(doneItem.finished, true)
    assert.equal(doneItem.deadline.overdue, false)
    assert.equal(doneItem.closedTimeStr, '10:30')

    // Satisfaction statistics with scored confirmations (100, 80, 60)
    const ratedSnap = await collectDailyLedger({
      date: '2026-12-25',
      now: fromShanghaiParts(2026, 12, 25, 20, 5),
      paths: fx.paths,
      confirmStore: {
        'item:item-1': { confirmedAt: 1, date: '2026-12-25', score: 100, comment: '秒级响应' },
        'item:item-3': { confirmedAt: 2, date: '2026-12-25', score: 80 },
        'item:item-2': { confirmedAt: 3, date: '2026-12-25', score: 60, comment: '调研结论还不够具体' }
      }
    })
    assert.equal(ratedSnap.unconfirmedCount, 2)
    assert.equal(ratedSnap.activePendingCount, 2)
    assert.equal(ratedSnap.pendingRatingCount, 0)
    assert.equal(ratedSnap.satisfaction.ratedCount, 3)
    assert.equal(ratedSnap.satisfaction.averageScore, 80)
    assert.equal(ratedSnap.satisfaction.highScoreCount, 2)
    assert.equal(ratedSnap.satisfaction.lowScoreCount, 1)
    assert.equal(ratedSnap.satisfaction.byBot.length, 2)
    assert.equal(ratedSnap.satisfaction.byBot[0].botName, 'Synthetic Code Bot')
    assert.equal(ratedSnap.satisfaction.byBot[0].averageScore, 90)
    assert.equal(ratedSnap.satisfaction.lowScoreItems.length, 1)
    assert.equal(ratedSnap.satisfaction.lowScoreItems[0].score, 60)
    assert.equal(ratedSnap.satisfaction.lowScoreItems[0].comment, '调研结论还不够具体')
  } finally {
    fx.cleanup()
  }
})

test('cross-day rated items do not pollute future dates satisfaction stats or low-score alerts', async () => {
  const fx = createSyntheticFixtureDir(2026, 12, 20)
  try {
    // Open item-old-open (from 2026-12-19) was completed and rated 50分 on 2026-12-20
    const confirmStore = {
      'item:item-old-open': {
        confirmedAt: fromShanghaiParts(2026, 12, 20, 19, 0),
        date: '2026-12-20',
        score: 50,
        comment: '历史遗留低分项'
      }
    }

    // On 2026-12-20 itself: counted properly
    const dec20 = await collectDailyLedger({
      date: '2026-12-20',
      now: fromShanghaiParts(2026, 12, 20, 21, 0),
      paths: fx.paths,
      confirmStore
    })
    assert.equal(dec20.satisfaction.ratedCount, 1)
    assert.equal(dec20.satisfaction.averageScore, 50)
    assert.equal(dec20.satisfaction.lowScoreCount, 1)

    // On a fresh future date 2026-12-26: already-settled 2026-12-20 item MUST NOT pollute stats!
    const dec26 = await collectDailyLedger({
      date: '2026-12-26',
      now: fromShanghaiParts(2026, 12, 26, 10, 0),
      paths: fx.paths,
      confirmStore
    })
    assert.equal(dec26.satisfaction.ratedCount, 0)
    assert.equal(dec26.satisfaction.averageScore, null)
    assert.equal(dec26.satisfaction.lowScoreCount, 0)
    assert.ok(!dec26.confirmations.some((c) => c.id === 'item:item-old-open'))
  } finally {
    fx.cleanup()
  }
})

test('parseLocalDateBounds rejects invalid rollover dates and NULL item titles do not crash table collection', async () => {
  const fallbackNow = fromShanghaiParts(2026, 12, 26, 9, 0)
  assert.equal(parseLocalDateBounds('2026-99-99', fallbackNow).date, '2026-12-26')
  assert.equal(parseLocalDateBounds('2026-02-30', fallbackNow).date, '2026-12-26')
  assert.equal(parseLocalDateBounds('2026-12-25', fallbackNow).date, '2026-12-25')

  const root = mkdtempSync(path.join(tmpdir(), 'orca-daily-ledger-null-row-'))
  try {
    const itemsDbPath = path.join(root, 'bot-items.sqlite')
    const idb = new DatabaseSync(itemsDbPath)
    idb.exec(`
      CREATE TABLE items (
        uid TEXT PRIMARY KEY,
        number INTEGER,
        owner_bot_id TEXT,
        chat_id TEXT,
        source TEXT,
        title TEXT,
        status TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        closed_at INTEGER
      );
      CREATE TABLE item_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_uid TEXT,
        kind TEXT,
        actor TEXT,
        data TEXT,
        created_at INTEGER
      );
    `)
    const t = fromShanghaiParts(2026, 12, 25, 10, 0)
    idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'null-title-item',
      1,
      null,
      null,
      null,
      null,
      'working',
      t,
      t,
      null
    )
    idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'good-item',
      2,
      'bot-a',
      'chat-1',
      null,
      '正常事项标题',
      'done',
      t + 1000,
      t + 2000,
      t + 2000
    )
    idb.close()

    const snap = await collectDailyLedger({
      date: '2026-12-25',
      now: fromShanghaiParts(2026, 12, 25, 18, 0),
      paths: {
        orcaDataDir: root,
        sessionDbPath: path.join(root, 'missing-session.db'),
        itemsDbPath,
        botsDir: path.join(root, 'missing-bots'),
        primaryMemoryPath: path.join(root, 'missing-mem.md')
      }
    })

    // items table did NOT degrade — both rows collected cleanly
    assert.equal(snap.kpi.tasks.total, 2)
    assert.ok(snap.confirmations.some((c) => c.id === 'item:null-title-item' && c.title === '（无标题事项）'))
    assert.ok(snap.confirmations.some((c) => c.id === 'item:good-item' && c.title === '正常事项标题'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gracefully degrades without throwing when databases and MEMORY.md are missing or corrupted', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'orca-daily-ledger-missing-'))
  try {
    const corruptDb = path.join(root, 'corrupt.db')
    writeFileSync(corruptDb, 'not a sqlite database', 'utf8')

    const snap = await collectDailyLedger({
      date: '2026-10-15',
      now: new Date(2026, 9, 15, 12, 0, 0).getTime(),
      paths: {
        orcaDataDir: root,
        sessionDbPath: corruptDb,
        itemsDbPath: path.join(root, 'missing-items.sqlite'),
        botsDir: path.join(root, 'missing-bots'),
        primaryMemoryPath: path.join(root, 'missing-MEMORY.md')
      }
    })

    assert.equal(snap.kpi.ownerMessages.total, 0)
    assert.equal(snap.kpi.tasks.total, 0)
    assert.equal(snap.kpi.decisions.total, 0)
    assert.equal(snap.confirmations.length, 0)
    assert.equal(snap.satisfaction.ratedCount, 0)
    assert.equal(snap.satisfaction.averageScore, null)
    assert.ok(snap.warnings.length >= 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sqlite helper enforces strict read-only mode and refuses any write statement', async () => {
  const fx = createSyntheticFixtureDir()
  try {
    await assert.rejects(
      () =>
        queryReadOnlyBatch(fx.paths.itemsDbPath, [
          { sql: "DELETE FROM items WHERE uid = 'item-1'" }
        ]),
      /readonly/i
    )
  } finally {
    fx.cleanup()
  }
})

test('panel.css defines only --dl-* custom properties with zero self-reference cycles', () => {
  const cssPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel.css')
  const css = readFileSync(cssPath, 'utf8')
  const declRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g
  const defined = new Map<string, string[]>()

  for (const match of css.matchAll(declRe)) {
    const prop = match[1]
    const value = match[2]
    assert.ok(
      prop.startsWith('--dl-'),
      `Custom property ${prop} must use --dl- prefix to avoid colliding with Orca theme tokens`
    )
    const refs = [...value.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])
    assert.ok(
      !refs.includes(prop),
      `Self-referencing CSS custom property detected: ${prop} references var(${prop})`
    )
    const existing = defined.get(prop) ?? []
    existing.push(...refs)
    defined.set(prop, existing)
  }

  assert.ok(defined.size >= 15, 'Expected --dl-* theme variables in panel.css')

  for (const start of defined.keys()) {
    const visiting = new Set<string>()
    const stack = [start]
    while (stack.length > 0) {
      const curr = stack.pop()!
      if (visiting.has(curr)) continue
      visiting.add(curr)
      for (const next of defined.get(curr) ?? []) {
        assert.notEqual(next, start, `Transitive CSS custom property cycle involving ${start}`)
        if (defined.has(next)) stack.push(next)
      }
    }
  }
})


test('P1-2 analyzer accuracy: strips quotes/URLs/Bilibili wrappers, enforces word boundaries, scores tools/delegation, and blocks deadline false positives', () => {
  // Markdown quote with package slug `ahang008.review-board` must NOT trigger `review` -> medium
  const quotedInstall = '> ahang008.review-board\n\n先装这个看看吧'
  assert.equal(cleanTextForAnalysis(quotedInstall), '先装这个看看吧')
  assert.equal(analyzeDifficulty(quotedInstall).level, 'simple')

  // Bilibili wrapper & URL stripped
  const biliShare = '【普通人做一人公司怎么赚钱-哔哩哔哩】 https://b23.tv/demo123 帮我看下这个视频'
  assert.ok(!cleanTextForAnalysis(biliShare).includes('哔哩哔哩'))
  assert.ok(!cleanTextForAnalysis(biliShare).includes('https://'))

  // Tool/recording/transcript/screenshot item (like #24) MUST be medium (not simple)
  const videoTool = analyzeDifficulty('微信视频号一键录制与文稿抽图工具\n安装 ffmpeg 并交付录制转写抽图工具')
  assert.equal(videoTool.level, 'medium')

  // Chinese Bot delegation signal escalates simple -> medium
  const delegated = analyzeDifficulty('派单给代码Bot帮我改个配置开关')
  assert.equal(delegated.level, 'medium')

  const issued = fromShanghaiParts(2026, 12, 25, 10, 0)
  const lateNow = fromShanghaiParts(2026, 12, 26, 10, 0)

  // Pure questions never alarm overdue or parse weak time words as hard deadlines
  const pureQ = analyzeDeadline('还有哪些主题可以用啊？', issued, 'simple', {
    nowMs: lateNow,
    refDateStr: '2026-12-25'
  })
  assert.equal(pureQ.source, 'estimated')
  assert.equal(pureQ.overdue, false)

  // Narrative "今天我教你的话" and pasted news "12月24日停运" MUST NOT become explicit deadlines
  const narrativeToday = analyzeDeadline('今天我教你的话特别多，回头复盘一下', issued, 'medium', {
    nowMs: issued,
    refDateStr: '2026-12-25'
  })
  assert.equal(narrativeToday.source, 'estimated')

  const pastedNews = analyzeDeadline('该服务将于12月24日停运，请帮我了解替代方案', issued, 'medium', {
    nowMs: issued,
    refDateStr: '2026-12-25'
  })
  assert.equal(pastedNews.source, 'estimated')

  // Bot echo detector catches forwarded AI summaries
  assert.equal(isBotEchoMessage('【核心结论】多 Bot 解决注意力上限问题'), true)
  assert.equal(isBotEchoMessage('太赞了！你直接手搓了一个实拍，瞬间看懂——'), true)
  assert.equal(isBotEchoMessage('帮我整理今天的复盘清单'), false)
})

test('P0-2/P0-5/P1-3/P2-1 regressions: true channel attribution, cross-day timestamps, botName decoupling, sub-item folding, cross-day rating consistency, and dynamic MEMORY.md', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'orca-daily-ledger-v021-reg-'))
  try {
    const orcaDir = path.join(root, 'orca')
    const botsDir = path.join(root, 'bots')
    mkdirSync(orcaDir, { recursive: true })
    mkdirSync(path.join(botsDir, 'custom-chief'), { recursive: true })
    mkdirSync(path.join(botsDir, 'custom-code'), { recursive: true })

    // P2-1: Dynamic chief assistant discovery with NO bot-10 folder
    writeFileSync(
      path.join(botsDir, 'custom-chief', 'bot.json'),
      JSON.stringify({ id: 'chief-id', name: 'Win 首席助理' }),
      'utf8'
    )
    writeFileSync(
      path.join(botsDir, 'custom-chief', 'MEMORY.md'),
      '- 2026-12-25 **动态发现**：不硬编码目录名。\n',
      'utf8'
    )
    writeFileSync(
      path.join(botsDir, 'custom-code', 'bot.json'),
      JSON.stringify({ id: 'code-id', name: 'Win 代码 Bot' }),
      'utf8'
    )

    const discoveredMem = resolvePrimaryMemoryPath(botsDir, 'win32')
    assert.equal(discoveredMem, path.win32.join(botsDir, 'custom-chief', 'MEMORY.md'))
    const fallbackMem = resolvePrimaryMemoryPath(path.join(root, 'empty-bots'), 'darwin')
    assert.equal(fallbackMem, path.posix.join(path.join(root, 'empty-bots'), 'bot-10', 'MEMORY.md'))

    const sessionDbPath = path.join(orcaDir, 'agent-session-domain.db')
    const sdb = new DatabaseSync(sessionDbPath)
    sdb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
      CREATE TABLE journal_submission_attempts (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        attempt_sequence INTEGER NOT NULL,
        submitted_at INTEGER NOT NULL,
        admission_body_json TEXT
      );
    `)
    // PC session whose title literally includes "微信" (like #41)
    sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
      'sess-pc-wechat-title',
      JSON.stringify({
        conversationName: '处理微信发送的插件安装说明',
        launchDirectory: path.join(root, '.orca', 'bots', 'custom-chief')
      })
    )
    // Unattributed session titled "Home" (must NEVER become botName "Home"!)
    sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
      'sess-home-unknown',
      JSON.stringify({ conversationName: 'Home', location: { workspaceKind: 'folder' } })
    )
    const dec25_2340 = fromShanghaiParts(2026, 12, 25, 23, 40)
    const dec25_2343 = fromShanghaiParts(2026, 12, 25, 23, 43)
    const dec26_0841 = fromShanghaiParts(2026, 12, 26, 8, 41)

    sdb.prepare('INSERT INTO journal_submission_attempts VALUES (?, ?, ?, ?, ?)').run(
      'sess-pc-wechat-title',
      'm-pc-1',
      1,
      dec25_2340,
      JSON.stringify({ blocks: [{ type: 'text', text: '在电脑端聊微信插件安装方案' }], typedBy: { by: 'host' } })
    )
    // Unfiled lead in "Home" session + bot echo in same session
    sdb.prepare('INSERT INTO journal_submission_attempts VALUES (?, ?, ?, ?, ?)').run(
      'sess-home-unknown',
      'm-home-1',
      1,
      fromShanghaiParts(2026, 12, 25, 19, 20),
      JSON.stringify({
        blocks: [{ type: 'text', text: '📱 **微信消息**（2026/12/25 19:20:00）\n\n【核心结论】多 Bot 解决注意力上限\n---' }]
      })
    )
    sdb.prepare('INSERT INTO journal_submission_attempts VALUES (?, ?, ?, ?, ?)').run(
      'sess-home-unknown',
      'm-home-2',
      1,
      fromShanghaiParts(2026, 12, 25, 19, 25),
      JSON.stringify({
        blocks: [{ type: 'text', text: '请帮我整理一份未立项的新设备采购清单' }],
        typedBy: { by: 'host' }
      })
    )
    sdb.close()

    const itemsDbPath = path.join(orcaDir, 'bot-items.sqlite')
    const idb = new DatabaseSync(itemsDbPath)
    idb.exec(`
      CREATE TABLE items (
        uid TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        owner_bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER
      );
      CREATE TABLE item_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_uid TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
    // Item #41 created 12-25 23:43, updated 12-26 08:41, source title mentions 微信
    idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'u41',
      41,
      'chief-id',
      'sess-pc-wechat-title',
      JSON.stringify({ kind: 'chat', title: '处理微信发送的插件安装说明' }),
      '自研 Orca 插件：每日决策战报看板',
      'waiting',
      dec25_2343,
      dec26_0841,
      null
    )
    // Specialist sub-item under #41 in Home Chat
    idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'u42',
      42,
      'code-id',
      'sess-code-home',
      JSON.stringify({ kind: 'home', title: 'Home Chat' }),
      '开发自研 Orca 插件：每日决策战报看板实现',
      'done',
      dec25_2343 + 60_000,
      dec25_2343 + 600_000,
      dec25_2343 + 600_000
    )
    idb.prepare('INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'u41',
      'made',
      JSON.stringify({ kind: 'bot' }),
      JSON.stringify({ doneMeans: '由 Win 代码 Bot 完成插件开发与交付' }),
      dec25_2343
    )
    idb.close()

    // P1-3: Rate #41 on 2026-12-26 (cross-day), AND rate the unattributed "Home" lead 80分
    const snap25 = await collectDailyLedger({
      date: '2026-12-25',
      now: fromShanghaiParts(2026, 12, 26, 11, 0),
      paths: {
        orcaDataDir: orcaDir,
        sessionDbPath,
        itemsDbPath,
        botsDir,
        primaryMemoryPath: discoveredMem
      },
      confirmStore: {
        'item:u41': { confirmedAt: dec26_0841, date: '2026-12-26', score: 90 },
        'pc:2026-12-25:sess-home-unknown:m-home-2': {
          confirmedAt: fromShanghaiParts(2026, 12, 25, 20, 0),
          date: '2026-12-25',
          score: 80
        }
      }
    })

    // P2-1: Dynamic rule loaded from custom-chief/MEMORY.md
    assert.equal(snap25.rules.length, 1)
    assert.equal(snap25.primaryMemorySource, 'custom-chief/MEMORY.md')

    // P0-5: #41 is attributed to PC (NOT WeChat!) and shows 23:43 + explicit 12-26 08:41 更新
    const item41 = snap25.confirmations.find((c) => c.id === 'item:u41')!
    assert.equal(item41.channel, 'pc')
    assert.equal(item41.channelLabel, 'Orca 电脑端')
    assert.equal(item41.timeStr, '23:43')
    assert.equal(item41.updatedTimeStr, '12-26 08:41 更新')
    assert.equal(item41.subItemCount, 1)

    // P0-2: Specialist sub-item #42 linked to #41
    const item42 = snap25.confirmations.find((c) => c.id === 'item:u42')!
    assert.equal(item42.isSubItem, true)
    assert.equal(item42.parentItemNumber, 41)

    // P0-2: Bot echo excluded from confirmations; "Home" never leaks into botName or Tab 2 byBot!
    assert.ok(!snap25.confirmations.some((c) => c.isBotEcho))
    const homeLead = snap25.confirmations.find((c) => c.id === 'pc:2026-12-25:sess-home-unknown:m-home-2')!
    assert.equal(homeLead.botName, '未归属会话')
    assert.equal(homeLead.sessionTitle, 'Home')
    assert.ok(!snap25.satisfaction.byBot.some((b) => b.botName === 'Home' || b.botName === '未归属会话'))

    // P1-3: Cross-day rated #41 (90分) + homeLead (80分) are BOTH counted consistently in 12-25 KPI (avg 85)!
    assert.equal(snap25.satisfaction.ratedCount, 2)
    assert.equal(snap25.satisfaction.averageScore, 85)
    assert.equal(snap25.satisfaction.byBot.length, 1)
    assert.equal(snap25.satisfaction.byBot[0].botName, 'Win 首席助理')
    assert.equal(snap25.satisfaction.byBot[0].averageScore, 90)

    // P0-1: isBulkCalendarSyncCandidate strictly excludes done/confirmed/leads
    assert.equal(isBulkCalendarSyncCandidate(item41, '2026-12-25'), false) // confirmed
    assert.equal(isBulkCalendarSyncCandidate(item42, '2026-12-25'), false) // status === 'done'
    assert.equal(isBulkCalendarSyncCandidate(homeLead, '2026-12-25'), false) // kind !== 'item'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.3.0 analyzeProgressAndEta derives objective stage milestones and non-negative Asia/Shanghai ETAs', () => {
  const t0 = fromShanghaiParts(2026, 12, 26, 10, 0)
  const t10 = fromShanghaiParts(2026, 12, 26, 10, 10)
  const t90 = fromShanghaiParts(2026, 12, 26, 11, 30)

  // 1. planned -> 10%
  const pPlanned = analyzeProgressAndEta({
    status: 'planned',
    difficultyLevel: 'medium',
    createdAt: t0,
    nowMs: t10
  })
  assert.equal(pPlanned.percent, 10)
  assert.equal(pPlanned.remainingPercent, 90)
  assert.ok(pPlanned.etaText.includes('预计完成：约') && pPlanned.etaText.includes('分钟后'))
  assert.ok(!pPlanned.etaText.includes('-'))

  // 2. working without dispatch -> 20%
  const pInitial = analyzeProgressAndEta({
    status: 'working',
    difficultyLevel: 'simple',
    createdAt: t0,
    nowMs: fromShanghaiParts(2026, 12, 26, 10, 2)
  })
  assert.equal(pInitial.percent, 20)
  assert.equal(pInitial.remainingPercent, 80)

  // 3. Dispatched to specialist Bot (future-tense blind review note MUST NOT prematurely jump to 68%)
  const pDispatched = analyzeProgressAndEta({
    status: 'waiting',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t10,
    hasDispatch: true,
    waitingNote: '已派单给 Win 代码 Bot 升级插件，经独立跨模型盲测通过后自动回传唤醒'
  })
  assert.ok(pDispatched.percent >= 35 && pDispatched.percent <= 45)
  assert.ok(pDispatched.etaText.includes('预计完成：约'))
  assert.ok(pDispatched.etaClock && /^\d{2}:\d{2}$/.test(pDispatched.etaClock))

  // 4. Multiple sub-units dynamic ratio: 30% + 55% * (3/4) = 71% (capped <= 90%)
  const pMulti = analyzeProgressAndEta({
    status: 'working',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t10,
    subUnitsTotal: 4,
    subUnitsCompleted: 3
  })
  assert.equal(pMulti.percent, 71)
  assert.equal(pMulti.remainingPercent, 29)

  // 4b. Multi-unit completion capped at <= 90%
  const pMultiAllDone = analyzeProgressAndEta({
    status: 'working',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t10,
    subUnitsTotal: 3,
    subUnitsCompleted: 3
  })
  assert.ok(pMultiAllDone.percent <= 90)

  // 5. Review / first draft milestone -> 65-70%
  const pReview = analyzeProgressAndEta({
    status: 'working',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t10,
    hasDispatch: true,
    latestProgressText: '首版已完成，已启动独立跨模型盲审实测'
  })
  assert.ok(pReview.percent >= 65 && pReview.percent <= 70)

  // 6. Polish / fix after audit -> 80-85%; exceeding baseline duration -> honest closing text (never negative!)
  const pPolishOverdue = analyzeProgressAndEta({
    status: 'waiting',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t90,
    hasDispatch: true,
    waitingNote: '已按 Gemini Carbon High 独立审核报告退回 Win 代码 Bot 修复 4 项 P0'
  })
  assert.ok(pPolishOverdue.percent >= 80 && pPolishOverdue.percent <= 85)
  assert.equal(pPolishOverdue.etaText, '收尾阶段 · 随时可交付')
  assert.equal(pPolishOverdue.isClosing, true)

  // 7. waiting on external/owner reply -> honest waiting message
  const pWaitOwner = analyzeProgressAndEta({
    status: 'waiting',
    difficultyLevel: 'medium',
    createdAt: t0,
    nowMs: t10,
    waitingNote: '等待主人登录确认授权后继续'
  })
  assert.equal(pWaitOwner.etaText, '等待外部/主人回复')
  assert.equal(pWaitOwner.isWaitingExternal, true)

  // 8. needs_you -> 92% + honest waiting reply
  const pNeedsYou = analyzeProgressAndEta({
    status: 'needs_you',
    difficultyLevel: 'medium',
    createdAt: t0,
    nowMs: t10
  })
  assert.equal(pNeedsYou.percent, 92)
  assert.equal(pNeedsYou.remainingPercent, 8)
  assert.equal(pNeedsYou.etaText, '等待外部/主人回复')

  // 9. done -> 100%
  const pDone = analyzeProgressAndEta({
    status: 'done',
    difficultyLevel: 'medium',
    createdAt: t0,
    nowMs: t10
  })
  assert.equal(pDone.percent, 100)
  assert.equal(pDone.remainingPercent, 0)
})

test('v0.3.0 mineDeliverables extracts 5 kinds, resolves dynamic workspace sync paths, filters internal noise, demotes reference links, and strips internal IDs', () => {
  const syncRoot = 'E:\\demo-workspace\\Sync Vault'
  const vaultSubDir = `${syncRoot}\\2026年度技术架构方案`
  const projDir = 'E:\\demo-workspace\\Workspace\\demo-app'
  const docsDir = `${projDir}\\docs`
  const htmlReport = `${vaultSubDir}\\demo-report.html`
  const docManual = `${docsDir}\\使用说明书.md`
  const imgShot = `${projDir}\\preview.png`
  const noiseDispatch = 'E:\\demo-workspace\\scratch\\dispatch_001.md'
  const noiseFix = 'E:\\demo-workspace\\scratch\\fix_p0.md'
  const noiseSpec = 'E:\\demo-workspace\\scratch\\v030-spec.md'
  const noiseReply = 'E:\\demo-workspace\\scratch\\reply-chief.md'
  const noiseSys = 'E:\\demo-workspace\\.system_generated\\output.txt'
  const noiseAcp = path.win32.join('C:', 'Users', 'demo', 'AppData', 'Roaming', 'orca', 'acp-temp', 'tmp-file.md')
  const missingDoc = `${docsDir}\\moved-report.docx`

  const mockFs = new Map<string, 'file' | 'dir'>([
    [syncRoot, 'dir'],
    [vaultSubDir, 'dir'],
    [projDir, 'dir'],
    [docsDir, 'dir'],
    [htmlReport, 'file'],
    [docManual, 'file'],
    [imgShot, 'file'],
    [noiseDispatch, 'file'],
    [noiseFix, 'file'],
    [noiseSpec, 'file'],
    [noiseReply, 'file'],
    [noiseSys, 'file'],
    [noiseAcp, 'file']
  ])

  const deliverables = mineDeliverables({
    platform: 'win32',
    knownWorkspaces: [`uuid-1::${syncRoot}`, `uuid-2::${projDir}`],
    explicitLinks: [{ kind: 'pr', ref: 'https://github.com/example/demo-app/pull/42' }],
    fileExists: (p) => mockFs.has(p),
    fileStat: (p) => {
      const k = mockFs.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    },
    listSubDirs: (p) => (p === syncRoot ? ['2026年度技术架构方案'] : []),
    sources: [
      {
        source: 'commented',
        text: [
          '参考视频 https://www.bilibili.com/video/BV1xx411c7mD',
          '新版预览已启动在 http://127.0.0.1:8001/board（可对比）',
          `看板 ${htmlReport}，文档 ${docManual}`,
          '已存入 Sync Vault 2026年度技术架构方案 目录',
          `内部过程文件 ${noiseDispatch} ${noiseFix} ${noiseSpec} ${noiseReply} ${noiseSys} ${noiseAcp}`,
          `已移动旧稿 ${missingDoc}`
        ].join('\n'),
        images: [{ path: imgShot }]
      }
    ]
  })

  // Own website (localhost + GitHub PR) comes FIRST, ahead of html/doc/image/folder, and Bilibili is demoted to reference!
  assert.equal(deliverables[0].kind, 'website')
  assert.equal(deliverables[0].target, 'http://127.0.0.1:8001/board')
  assert.ok(!deliverables[0].isReference)

  const prItem = deliverables.find((d) => d.target.includes('/pull/42'))!
  assert.equal(prItem.kind, 'website')
  assert.ok(prItem.label.includes('PR'))

  const htmlItem = deliverables.find((d) => d.kind === 'html')!
  assert.equal(htmlItem.exists, true)
  assert.equal(htmlItem.label, 'demo-report.html')

  const docItem = deliverables.find((d) => d.kind === 'doc' && d.exists)!
  assert.equal(docItem.label, '使用说明书.md')

  const imgItem = deliverables.find((d) => d.kind === 'image')!
  assert.equal(imgItem.exists, true)

  const folderItem = deliverables.find((d) => d.kind === 'folder' && d.target.includes('2026年度技术架构方案'))!
  assert.equal(folderItem.exists, true)

  // Bilibili reference URL is demoted AFTER own deliverables and flagged isReference
  const biliItem = deliverables.find((d) => d.target.includes('bilibili.com'))!
  assert.equal(biliItem.isReference, true)
  assert.ok(deliverables.indexOf(biliItem) > deliverables.indexOf(folderItem))

  // Missing file is preserved with exists: false (no crash)
  const missingItem = deliverables.find((d) => d.target.includes('moved-report.docx'))!
  assert.equal(missingItem.exists, false)

  // Internal scratch, acp-temp & .system_generated files are STRICTLY filtered out
  assert.ok(!deliverables.some((d) => d.target.includes('dispatch_001.md')))
  assert.ok(!deliverables.some((d) => d.target.includes('fix_p0.md')))
  assert.ok(!deliverables.some((d) => d.target.includes('v030-spec.md')))
  assert.ok(!deliverables.some((d) => d.target.includes('reply-chief.md')))
  assert.ok(!deliverables.some((d) => d.target.includes('.system_generated')))
  assert.ok(!deliverables.some((d) => d.target.includes('acp-temp')))

  // Summary internal ID stripping
  const rawSummary =
    '已派单给 Win 代码 Bot（msg_8d948495be3b），启动独立核验（dispatch:ctx_7b7bfbce7fc0），会话 orca_session_id:2180750e-ae7d-4b78-be08-28db3bccb78a 结论已落盘。'
  const cleanSummary = stripInternalIdsFromSummary(rawSummary)
  assert.ok(!cleanSummary.includes('msg_8d948495be3b'))
  assert.ok(!cleanSummary.includes('ctx_7b7bfbce7fc0'))
  assert.ok(!cleanSummary.includes('orca_session_id'))
  assert.ok(cleanSummary.includes('已派单给 Win 代码 Bot'))
  assert.ok(cleanSummary.includes('结论已落盘'))
})

test('v0.3.0 safeOpenDeliverable strictly validates protocols, downgrades dangerous extensions, supports Chinese+space Windows paths without shell, and handles missing files (100% mocked)', async () => {
  const calls: Array<{ cmd: string; args: readonly string[]; opts?: OpenExecOptions }> = []
  const mockExec: OpenExecutor = async (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts })
  }

  // 1. Website allowlist: allow http/https, block javascript:/file:/data:
  const okWeb = await safeOpenDeliverable(
    { kind: 'website', target: 'http://127.0.0.1:8000/board' },
    { platform: 'win32', exec: mockExec }
  )
  assert.equal(okWeb.ok, true)
  assert.equal(okWeb.action, 'opened')
  assert.equal(calls[0].cmd, 'rundll32.exe')
  assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', 'http://127.0.0.1:8000/board'])

  for (const badUrl of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,hi', 'cmd://calc']) {
    const blocked = await safeOpenDeliverable(
      { kind: 'website', target: badUrl },
      { platform: 'win32', exec: mockExec }
    )
    assert.equal(blocked.ok, false)
    assert.equal(blocked.action, 'blocked')
  }
  assert.equal(calls.length, 1) // Zero OS calls for blocked protocols!

  // 2. Chinese + space Windows path: direct open & reveal (zero shell concatenation!)
  const spaceDoc = 'E:\\Sync Vault\\03_Docs\\AI 看板说明书.md'
  const mockFs = new Map<string, 'file' | 'dir'>([
    [spaceDoc, 'file'],
    ['E:\\Sync Vault\\03_Docs', 'dir'],
    ['E:\\Workspace\\demo-app\\run.exe', 'file'],
    ['E:\\Workspace\\demo-app\\setup.ps1', 'file'],
    ['E:\\Workspace\\demo-app\\start.bat', 'file'],
    ['E:\\Workspace\\demo-app\\hook.js', 'file'],
    ['E:\\Workspace\\demo-app\\deploy.sh', 'file']
  ])
  const fsOpts = {
    platform: 'win32' as const,
    exec: mockExec,
    fileExists: (p: string) => mockFs.has(p),
    fileStat: (p: string) => {
      const k = mockFs.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    }
  }

  const openRes = await safeOpenDeliverable({ kind: 'doc', target: spaceDoc, mode: 'open' }, fsOpts)
  assert.equal(openRes.ok, true)
  assert.equal(openRes.action, 'opened')
  assert.equal(calls[calls.length - 1].cmd, 'explorer.exe')
  assert.deepEqual(calls[calls.length - 1].args, [`"${spaceDoc}"`])
  assert.equal(calls[calls.length - 1].opts?.windowsVerbatimArguments, true)

  const revealRes = await safeOpenDeliverable({ kind: 'doc', target: spaceDoc, mode: 'reveal' }, fsOpts)
  assert.equal(revealRes.ok, true)
  assert.equal(revealRes.action, 'revealed')
  assert.equal(calls[calls.length - 1].cmd, 'explorer.exe')
  assert.deepEqual(calls[calls.length - 1].args, [`/select,"${spaceDoc}"`])
  assert.equal(calls[calls.length - 1].opts?.windowsVerbatimArguments, true)

  // 3. Dangerous extensions (.exe / .ps1 / .bat / .js / .sh) MUST NEVER run directly; forced downgrade to reveal!
  for (const danger of [
    'E:\\Workspace\\demo-app\\run.exe',
    'E:\\Workspace\\demo-app\\setup.ps1',
    'E:\\Workspace\\demo-app\\start.bat',
    'E:\\Workspace\\demo-app\\hook.js',
    'E:\\Workspace\\demo-app\\deploy.sh'
  ]) {
    const res = await safeOpenDeliverable({ kind: 'doc', target: danger, mode: 'open' }, fsOpts)
    assert.equal(res.ok, true)
    assert.equal(res.action, 'revealed')
    assert.equal(res.downgradedToReveal, true)
    assert.equal(calls[calls.length - 1].cmd, 'explorer.exe')
    assert.deepEqual(calls[calls.length - 1].args, [`/select,"${danger}"`])
    assert.equal(calls[calls.length - 1].opts?.windowsVerbatimArguments, true)
  }

  // 4. Missing path returns friendly missing payload without invoking OS launcher
  const countBeforeMissing = calls.length
  const missingRes = await safeOpenDeliverable(
    { kind: 'doc', target: 'E:\\Sync Vault\\missing-file.md', mode: 'open' },
    fsOpts
  )
  assert.equal(missingRes.ok, false)
  assert.equal(missingRes.missing, true)
  assert.equal(calls.length, countBeforeMissing)
})

test('v0.3.0 panel UI removes primary green completion button for working/waiting/planned items and keeps it for done/needs_you/leads', () => {
  const panelTsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'panel.ts')
  const panelSrc = readFileSync(panelTsPath, 'utf8')
  assert.ok(panelSrc.includes("item.status === 'working' || item.status === 'waiting' || item.status === 'planned'"))
  assert.ok(panelSrc.includes('} else if (!inProgress) {'))
  assert.ok(panelSrc.includes('提前手动结项并评分'))
  assert.ok(panelSrc.includes('progress-box'))
  assert.ok(panelSrc.includes('details-drawer'))
  assert.ok(panelSrc.includes("ledger.openDeliverable"))
})

test('v0.3.0 collector integrates orchestration.db read-only and degrades gracefully when orchestration.db is absent or malformed', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'orca-v030-orch-test-'))
  try {
    const orcaDir = path.join(root, 'orca-data')
    const botsDir = path.join(root, 'bots')
    const demoProject = path.join(root, 'Projects', 'demo-v030')
    mkdirSync(orcaDir, { recursive: true })
    mkdirSync(path.join(botsDir, 'bot-10'), { recursive: true })
    mkdirSync(demoProject, { recursive: true })
    const reportHtml = path.join(demoProject, 'report.html')
    writeFileSync(reportHtml, '<h1>Report</h1>', 'utf8')
    writeFileSync(
      path.join(botsDir, 'bot-10', 'bot.json'),
      JSON.stringify({ id: 'bot-chief', name: 'Win 首席助理' }),
      'utf8'
    )

    const sessionDbPath = path.join(orcaDir, 'agent-session-domain.db')
    const sdb = new DatabaseSync(sessionDbPath)
    sdb.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
      CREATE TABLE journal_submission_attempts (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, attempt_sequence INTEGER NOT NULL,
        submitted_at INTEGER NOT NULL, admission_body_json TEXT
      );
    `)
    sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
      's1',
      JSON.stringify({ conversationName: 'Demo', launchDirectory: demoProject })
    )
    sdb.close()

    const itemsDbPath = path.join(orcaDir, 'bot-items.sqlite')
    const idb = new DatabaseSync(itemsDbPath)
    idb.exec(`
      CREATE TABLE items (
        uid TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, owner_bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        done_means TEXT, close_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER
      );
      CREATE TABLE item_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL, kind TEXT NOT NULL,
        actor TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE item_links (
        item_uid TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, added_event INTEGER NOT NULL
      );
    `)
    const t0 = fromShanghaiParts(2026, 12, 26, 10, 0)
    idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'u-work',
      77,
      'bot-chief',
      's1',
      JSON.stringify({ kind: 'chat', title: 'Demo' }),
      '推进中带 Worker 的合成任务',
      'working',
      '输出交互看板',
      null,
      t0,
      t0 + 60_000,
      null
    )
    idb.prepare('INSERT INTO item_links VALUES (?, ?, ?, ?)').run('u-work', 'dispatch', 'ctx_demo001', 1)
    idb.prepare('INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'u-work',
      'commented',
      JSON.stringify({ kind: 'bot' }),
      JSON.stringify({ text: '已派单给 Worker（dispatch:ctx_demo001），首版出图已提交盲审' }),
      t0 + 120_000
    )
    idb.close()

    const orchDbPath = path.join(orcaDir, 'orchestration.db')
    const odb = new DatabaseSync(orchDbPath)
    odb.exec(`
      CREATE TABLE worker_dispatches (
        dispatch_id TEXT PRIMARY KEY, state TEXT NOT NULL, stage TEXT NOT NULL,
        start_options TEXT, created_at TEXT, updated_at TEXT
      );
      CREATE TABLE messages (
        id TEXT NOT NULL, type TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
        payload TEXT, sequence INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT
      );
    `)
    odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?, ?, ?, ?)').run(
      'ctx_demo001',
      'ready',
      'input_accepted',
      JSON.stringify({ worktree: `id-1::${demoProject}` }),
      '2026-12-26 02:00:00',
      '2026-12-26 02:05:00'
    )
    odb.prepare('INSERT INTO messages (id, type, subject, body, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'msg_wd1',
      'worker_done',
      'Demo done',
      `已完成看板并开放 http://127.0.0.1:8090/view 与 https://github.com/example/demo-v030/pull/9`,
      JSON.stringify({ dispatchId: 'ctx_demo001' }),
      '2026-12-26 02:06:00'
    )
    odb.close()

    const snap = await collectDailyLedger({
      date: '2026-12-26',
      now: fromShanghaiParts(2026, 12, 26, 10, 10),
      paths: {
        orcaDataDir: orcaDir,
        sessionDbPath,
        itemsDbPath,
        orchestrationDbPath: orchDbPath,
        botsDir,
        primaryMemoryPath: path.join(botsDir, 'bot-10', 'MEMORY.md')
      }
    })
    assert.deepEqual(snap.warnings, [])
    const entry = snap.confirmations.find((c) => c.id === 'item:u-work')!
    assert.ok(entry.progress)
    assert.ok(entry.progress.percent >= 65 && entry.progress.percent <= 75)
    assert.ok(entry.deliverables && entry.deliverables.length >= 2)
    assert.equal(entry.deliverables[0].kind, 'website')
    assert.equal(entry.deliverables[0].target, 'http://127.0.0.1:8090/view')
    assert.ok(entry.deliverables.some((d) => d.target.includes('/pull/9')))
    assert.ok(entry.latestSummary && !entry.latestSummary.includes('ctx_demo001'))

    // Graceful degradation when orchestration.db has unexpected schema
    writeFileSync(orchDbPath, 'not-a-valid-sqlite-file', 'utf8')
    const degraded = await collectDailyLedger({
      date: '2026-12-26',
      now: fromShanghaiParts(2026, 12, 26, 10, 10),
      paths: {
        orcaDataDir: orcaDir,
        sessionDbPath,
        itemsDbPath,
        orchestrationDbPath: orchDbPath,
        botsDir,
        primaryMemoryPath: path.join(botsDir, 'bot-10', 'MEMORY.md')
      }
    })
    assert.deepEqual(degraded.warnings, [])
    assert.ok(degraded.confirmations.find((c) => c.id === 'item:u-work')?.progress)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P0-1 & P1-1 security regressions: blocks NTFS ::$DATA & trailing dot/space, enforces strict safe extension allowlist, quotes Win32 comma paths, and blocks URL control chars', async () => {
  const calls: Array<{ cmd: string; args: readonly string[]; opts?: OpenExecOptions }> = []
  const mockExec: OpenExecutor = async (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts })
  }

  const commaDir = 'E:\\Sync Vault\\0630,产品评审会'
  const commaDoc = `${commaDir}\\评审报告,终版.docx`
  const mockFs = new Map<string, 'file' | 'dir'>([
    [commaDir, 'dir'],
    [commaDoc, 'file'],
    ['E:\\Workspace\\demo-app\\payload.exe', 'file'],
    ['E:\\Workspace\\demo-app\\script.wsf', 'file'],
    ['E:\\Workspace\\demo-app\\shortcut.url', 'file'],
    ['E:\\Workspace\\demo-app\\runner.py', 'file'],
    ['E:\\Workspace\\demo-app\\runner.pyw', 'file'],
    ['E:\\Workspace\\demo-app\\pkg.jar', 'file'],
    ['E:\\Workspace\\demo-app\\setup.inf', 'file'],
    ['E:\\Workspace\\demo-app\\archive.zip', 'file'],
    ['E:\\Workspace\\demo-app\\Makefile', 'file']
  ])
  const fsOpts = {
    platform: 'win32' as const,
    exec: mockExec,
    fileExists: (p: string) => mockFs.has(p),
    fileStat: (p: string) => {
      const k = mockFs.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    }
  }

  // 1. NTFS ADS ::$DATA & trailing dot/space bypasses MUST be blocked with zero OS calls
  for (const bypass of [
    'E:\\Workspace\\demo-app\\payload.exe::$DATA',
    'E:\\Workspace\\demo-app\\report.pdf:hidden.exe',
    'E:\\Workspace\\demo-app\\payload.exe.',
    'E:\\Workspace\\demo-app\\payload.exe ',
    'E:\\Workspace\\demo-app\\payload.exe . '
  ]) {
    const res = await safeOpenDeliverable({ kind: 'doc', target: bypass, mode: 'open' }, fsOpts)
    assert.equal(res.ok, false, `Expected bypass "${bypass}" to be blocked`)
    assert.equal(res.action, 'blocked')
  }
  assert.equal(calls.length, 0)

  // 2. Website URLs containing whitespace, tab, or control characters MUST be rejected
  for (const badUrl of [
    'http://127.0.0.1:8000/board?a=1 b',
    'http://127.0.0.1:8000/board\t',
    'http://127.0.0.1:8000/board\x07',
    'https://example.com/a\x1fb'
  ]) {
    const res = await safeOpenDeliverable({ kind: 'website', target: badUrl }, fsOpts)
    assert.equal(res.ok, false, `Expected bad URL "${JSON.stringify(badUrl)}" to be blocked`)
    assert.equal(res.action, 'blocked')
  }
  assert.equal(calls.length, 0)

  // 3. Strict allowlist: non-allowlisted extensions & extensionless files MUST downgrade to reveal
  for (const unsafeFile of [
    'E:\\Workspace\\demo-app\\payload.exe',
    'E:\\Workspace\\demo-app\\script.wsf',
    'E:\\Workspace\\demo-app\\shortcut.url',
    'E:\\Workspace\\demo-app\\runner.py',
    'E:\\Workspace\\demo-app\\runner.pyw',
    'E:\\Workspace\\demo-app\\pkg.jar',
    'E:\\Workspace\\demo-app\\setup.inf',
    'E:\\Workspace\\demo-app\\archive.zip',
    'E:\\Workspace\\demo-app\\Makefile'
  ]) {
    const res = await safeOpenDeliverable({ kind: 'doc', target: unsafeFile, mode: 'open' }, fsOpts)
    assert.equal(res.ok, true)
    assert.equal(res.action, 'revealed', `Expected "${unsafeFile}" to downgrade to reveal`)
    assert.equal(res.downgradedToReveal, true)
  }
  assert.ok(SAFE_DIRECT_OPEN_EXTENSIONS.has('.docx'))
  assert.ok(!SAFE_DIRECT_OPEN_EXTENSIONS.has('.exe'))
  assert.ok(!SAFE_DIRECT_OPEN_EXTENSIONS.has('.py'))

  // 4. classifyPathKind NEVER falls back to classifying executables/scripts as 'doc'
  const fileStat = { isFile: () => true, isDirectory: () => false }
  const fakeSharedScript = path.win32.join('C:', 'Users', 'demo', '.orca', 'shared-scripts', 'content_preflight.py')
  for (const execPath of [
    'E:\\Workspace\\demo-recorder\\dist\\RecorderOffline.exe',
    'E:\\Workspace\\demo-capture\\run_capture.bat',
    'E:\\Workspace\\focus-timer\\launch.vbs',
    'E:\\Workspace\\focus-timer\\scripts\\build_win.ps1',
    'E:\\Workspace\\focus-timer\\scripts\\build_mac.sh',
    fakeSharedScript
  ]) {
    assert.equal(classifyPathKind(execPath, fileStat), null, `Expected "${execPath}" not to be classified as doc`)
  }
  assert.equal(classifyPathKind(commaDoc, fileStat), 'doc')

  // 5. P1-1: Win32 explorer.exe explicitly quotes comma-containing directory & file paths verbatim
  const openDirRes = await safeOpenDeliverable({ kind: 'folder', target: commaDir, mode: 'open' }, fsOpts)
  assert.equal(openDirRes.ok, true)
  assert.equal(openDirRes.action, 'opened')
  assert.equal(calls[calls.length - 1].cmd, 'explorer.exe')
  assert.deepEqual(calls[calls.length - 1].args, [`"${commaDir}"`])
  assert.equal(calls[calls.length - 1].opts?.windowsVerbatimArguments, true)

  const openFileRes = await safeOpenDeliverable({ kind: 'doc', target: commaDoc, mode: 'open' }, fsOpts)
  assert.equal(openFileRes.ok, true)
  assert.equal(openFileRes.action, 'opened')
  assert.equal(calls[calls.length - 1].cmd, 'explorer.exe')
  assert.deepEqual(calls[calls.length - 1].args, [`"${commaDoc}"`])
  assert.equal(calls[calls.length - 1].opts?.windowsVerbatimArguments, true)
})

test('P0-2, P1-2, P1-3 & P2-1 regressions: preserves formal attachments, dedupes workspace copy, decodes file:///, sorts recency-first, filters noise/bad paths, and cleans paren punctuation', () => {
  const winUserHome = path.win32.join('C:', 'Users', 'demo')
  const attDir = path.win32.join(winUserHome, 'AppData', 'Roaming', 'orca', 'agent-session-attachments')
  const attWord1 = `${attDir}\\u1\\04_开源项目_协作规范与贡献指南（中文版+英文版）_V2.0.docx`
  const attWord2 = `${attDir}\\u2\\06_开源项目_发版核对清单（含3步回滚速查卡）_V2.0.docx`
  const attHtml = `${attDir}\\u3\\Q4架构演进深度调研_团队汇报与决策看板.html`
  const attMd = `${attDir}\\u4\\L3深度综合调研总报告_前端状态管理演进_基础版.md`
  const attDupDoc = `${attDir}\\u5\\shared_report.docx`
  const wsDupDoc = 'E:\\Sync Vault\\项目目录\\shared_report.docx'
  const quotedSpaceDoc = 'E:\\Sync Vault\\专项 计划\\2026 架构方案.docx'
  const fileUrlDoc = 'E:\\Sync Vault\\项目材料\\发布审查表.pdf'
  const attWrapperTxt = `${attDir}\\u6\\reply_to_chief.txt`
  const attWrapperMd = `${attDir}\\u7\\prompt_context.md`
  const beforeImg = 'E:\\Workspace\\demo-portal\\preview-shots\\before\\01_login.png'
  const afterImg = 'E:\\Workspace\\demo-portal\\preview-shots\\after\\01_login.png'
  const noiseSrcHtml = 'E:\\Workspace\\orca-daily-ledger\\src\\panel.html'
  const noiseChatScratch = path.win32.join(winUserHome, 'AppData', 'Roaming', 'orca', 'chat-scratch', 'abc', 'preview.html')
  const noiseBrain = path.win32.join(winUserHome, 'AppData', 'Roaming', 'orca', 'agy-sessions', 's1', 'brain', 'b1', 'audit.md')
  const noiseWinGet = path.win32.join(winUserHome, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages', 'ffmpeg', 'ffmpeg.exe')
  const noiseWinSys = 'C:\\Windows\\System32'
  const noiseDesktop = path.win32.join(winUserHome, 'Desktop')
  const noiseProjects = path.win32.join('E:', 'Projects')
  const noiseSyncRoot = 'E:\\Sync Vault'
  const noiseSyncWeekday = 'E:\\Sync Vault\\周三'
  const sharedScriptProse = `${path.win32.join(winUserHome, '.orca', 'shared-scripts')} 下的 content_preflight.py、README.md`

  const mockFs = new Map<string, 'file' | 'dir'>([
    [attWord1, 'file'],
    [attWord2, 'file'],
    [attHtml, 'file'],
    [attMd, 'file'],
    [attDupDoc, 'file'],
    [wsDupDoc, 'file'],
    [quotedSpaceDoc, 'file'],
    [fileUrlDoc, 'file'],
    [attWrapperTxt, 'file'],
    [attWrapperMd, 'file'],
    [beforeImg, 'file'],
    [afterImg, 'file'],
    [noiseSrcHtml, 'file'],
    [noiseChatScratch, 'file'],
    [noiseBrain, 'file'],
    [noiseWinGet, 'file'],
    [noiseWinSys, 'dir'],
    [noiseDesktop, 'dir'],
    [noiseProjects, 'dir'],
    [noiseSyncRoot, 'dir'],
    [noiseSyncWeekday, 'dir']
  ])

  const deliverables = mineDeliverables({
    platform: 'win32',
    knownWorkspaces: ['E:\\Sync Vault'],
    fileExists: (p) => mockFs.has(p),
    fileStat: (p) => {
      const k = mockFs.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    },
    sources: [
      {
        source: 'commented',
        timestamp: 1_000,
        text: [
          '早期预览端口 http://127.0.0.1:8001/board',
          `改造前截图 ${beforeImg}，CSP 域名 https://www.youtube-nocookie.com/`,
          `过程噪音 ${noiseSrcHtml} ${noiseChatScratch} ${noiseBrain} ${noiseWinGet} ${noiseWinSys}`,
          `裸根目录 ${noiseDesktop} ${noiseProjects} ${noiseSyncRoot}`,
          `坏路径防回归：data:\\app\\data、只绑 localhost；${noiseDesktop}、C；E:\\Sync Vault\\归档目录\\{Draft；Sync Vault 周三 安排；${sharedScriptProse}`
        ].join('\n')
      },
      {
        source: 'commented',
        timestamp: 2_000,
        text: [
          '正式服务已切换至 http://127.0.0.1:8000/board（临时 8001 预览已关闭）',
          `@${attWord1}`,
          `@${attWord2}`,
          `@${attHtml}`,
          `@${attMd}`,
          `@${attDupDoc}`,
          `@${attWrapperTxt}`,
          `@${attWrapperMd}`,
          `@"${quotedSpaceDoc}"`,
          `工作区副本 ${wsDupDoc}`,
          `导出链接 file:///E:/Sync%20Vault/%E9%A1%B9%E7%9B%AE%E6%9D%90%E6%96%99/%E5%8F%91%E5%B8%83%E5%AE%A1%E6%9F%A5%E8%A1%A8.pdf`,
          `改造后截图 ${afterImg}`
        ].join('\n')
      }
    ]
  })

  // Recency-first & closed-port demotion: 8000 MUST rank FIRST, 8001 demoted after active docs/images!
  assert.equal(deliverables[0].kind, 'website')
  assert.equal(deliverables[0].target, 'http://127.0.0.1:8000/board')
  const idx8000 = deliverables.findIndex((d) => d.target === 'http://127.0.0.1:8000/board')
  const idx8001 = deliverables.findIndex((d) => d.target === 'http://127.0.0.1:8001/board')
  assert.ok(idx8000 === 0 && idx8001 > idx8000)

  // P0-2: Formal attachments with full-width parens, quoted spaces, and file:/// decoded paths are ALL preserved
  assert.ok(deliverables.some((d) => d.target === attWord1))
  assert.ok(deliverables.some((d) => d.target === attWord2))
  assert.ok(deliverables.some((d) => d.target === attHtml && d.kind === 'html'))
  assert.ok(deliverables.some((d) => d.target === attMd && d.kind === 'doc'))
  assert.ok(deliverables.some((d) => d.target === quotedSpaceDoc && d.kind === 'doc'))
  assert.ok(deliverables.some((d) => d.target === fileUrlDoc && d.kind === 'doc'))

  // Workspace copy wins over identical-basename attachment copy
  assert.ok(deliverables.some((d) => d.target === wsDupDoc))
  assert.ok(!deliverables.some((d) => d.target === attDupDoc))

  // Prompt wrappers in agent-session-attachments are filtered out
  assert.ok(!deliverables.some((d) => d.target === attWrapperTxt))
  assert.ok(!deliverables.some((d) => d.target === attWrapperMd))

  // P1-2: before/ comparison image filtered out, after/ kept
  assert.ok(!deliverables.some((d) => d.target === beforeImg))
  assert.ok(deliverables.some((d) => d.target === afterImg))

  // P1-3: All process noise, bare root dirs, CSP domain, and glued bad paths are strictly filtered
  for (const forbidden of [
    'youtube-nocookie',
    'src\\panel.html',
    'chat-scratch',
    'agy-sessions',
    'WinGet',
    'System32',
    'a:\\app\\data',
    '、',
    '{Draft',
    '下的',
    '周三'
  ]) {
    assert.ok(
      !deliverables.some((d) => d.target.includes(forbidden)),
      `Expected forbidden token "${forbidden}" to be filtered out`
    )
  }
  assert.ok(!deliverables.some((d) => d.target === noiseDesktop || d.target === noiseProjects || d.target === noiseSyncRoot))

  // P2-1: stripInternalIdsFromSummary strips 4-char IDs and cleans orphaned paren punctuation
  const cleanedSummary = stripInternalIdsFromSummary(
    '已按独立审核意见完成修复（dispatch:ctx_a1b2，Gemini Carbon High），主单 msg_9z8y 同步关闭（task_4321）。'
  )
  assert.ok(!cleanedSummary.includes('ctx_a1b2'))
  assert.ok(!cleanedSummary.includes('msg_9z8y'))
  assert.ok(!cleanedSummary.includes('task_4321'))
  assert.ok(!cleanedSummary.includes('（，'))
  assert.ok(cleanedSummary.includes('（Gemini Carbon High）'))
})

test('P0-3 & P1-4 regressions: dynamic project extractor prevents cross-project sub-item contamination, clears stale waiting notes, uses full cycle milestones, and keeps subTotal 1->2 monotonic', async () => {
  // 1. Unit checks for dynamic project conflict veto & stopword stripping (zero hardcoded repo lists!)
  assert.equal(hasProjectConflict(extractProjectProperNouns('Codex Astra 盲审巡逻 alpha-meet'), extractProjectProperNouns('三纸带风车 Logo 重绘（Codex Astra）')), true)
  assert.equal(hasProjectConflict(extractProjectProperNouns('alpha-meet 与 alpha-web 补齐 DECISIONS.md'), extractProjectProperNouns('alpha-meet 全站清新审美重塑')), true)
  assert.equal(hasProjectConflict(extractProjectProperNouns('新建 GitHub 私有仓 example/doc-renamer'), extractProjectProperNouns('笔记工具（notebox）合入 main')), true)
  assert.equal(hasProjectConflict(extractProjectProperNouns('notebox 合入 main'), extractProjectProperNouns('笔记工具（notebox）合入 main')), false)
  assert.equal(hasProjectConflict(extractProjectProperNouns('修复 `billing-api` 鉴权 bug'), extractProjectProperNouns('更新 Workspace/portal-ui 暗色主题')), true)
  assert.equal(hasProjectConflict(extractProjectProperNouns('修复 `portal-ui` 样式'), extractProjectProperNouns('更新 Workspace/portal-ui 暗色主题')), false)
  // Stopwords stripped from model names & generic dev verbs
  assert.equal(extractSubMatchBigrams('Codex Astra 合入 main 推送 GitHub 盲审').size, 0)

  // 2. P1-4: Monotonic progress on subTotal: 1 -> 2 (75% MUST NOT regress to 58%)
  const t0 = fromShanghaiParts(2026, 12, 26, 10, 0)
  const t15 = fromShanghaiParts(2026, 12, 26, 10, 15)
  const pOneDone = analyzeProgressAndEta({
    status: 'working',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t15,
    subUnitsTotal: 1,
    subUnitsCompleted: 1
  })
  assert.equal(pOneDone.percent, 75)

  const pTwoWithOneDone = analyzeProgressAndEta({
    status: 'working',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t15,
    subUnitsTotal: 2,
    subUnitsCompleted: 1
  })
  assert.ok(
    pTwoWithOneDone.percent >= pOneDone.percent,
    `Expected subTotal 1->2 progress (${pTwoWithOneDone.percent}%) not to regress below ${pOneDone.percent}%`
  )

  const pTwoWithReview = analyzeProgressAndEta({
    status: 'waiting',
    difficultyLevel: 'complex',
    createdAt: t0,
    nowMs: t15,
    subUnitsTotal: 2,
    subUnitsCompleted: 1,
    waitingNote: '已派单给独立盲审复审子单'
  })
  assert.ok(pTwoWithReview.percent >= 78)

  // 3. End-to-end collector regression: cross-project isolation + cleared empty waiting note + full-cycle milestones (>6 events)
  const root = mkdtempSync(path.join(tmpdir(), 'orca-p03-p14-reg-'))
  try {
    const orcaDir = path.join(root, 'orca')
    const botsDir = path.join(root, 'bots')
    mkdirSync(orcaDir, { recursive: true })
    mkdirSync(path.join(botsDir, 'chief'), { recursive: true })
    mkdirSync(path.join(botsDir, 'code'), { recursive: true })
    writeFileSync(path.join(botsDir, 'chief', 'bot.json'), JSON.stringify({ id: 'bot-chief', name: 'Win 首席助理' }), 'utf8')
    writeFileSync(path.join(botsDir, 'code', 'bot.json'), JSON.stringify({ id: 'bot-code', name: 'Win 代码 Bot' }), 'utf8')

    const itemsDbPath = path.join(orcaDir, 'bot-items.sqlite')
    const idb = new DatabaseSync(itemsDbPath)
    idb.exec(`
      CREATE TABLE items (
        uid TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, owner_bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        done_means TEXT, close_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER
      );
      CREATE TABLE item_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL, kind TEXT NOT NULL,
        actor TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `)
    const insItem = idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const insEv = idb.prepare('INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)')

    // Chief #37 (Logo), #34 (alpha-meet), #56 (notebox), #88 (empty waiting note + >6 events)
    insItem.run('u34', 34, 'bot-chief', 'c34', JSON.stringify({ kind: 'chat', title: 'Meet' }), 'alpha-meet 全站清新审美重塑（Claude Opus 5.5）', 'done', 'alpha-meet 重塑', null, t0, t0 + 1000, t0 + 1000)
    insItem.run('u37', 37, 'bot-chief', 'c37', JSON.stringify({ kind: 'chat', title: 'Logo' }), '「StarWind」三纸带互锁风车 Logo 严对称重绘（Codex Astra）', 'needs_you', 'Logo 重绘', null, t0, t0 + 1000, null)
    insItem.run('u56', 56, 'bot-chief', 'c56', JSON.stringify({ kind: 'chat', title: 'Notebox' }), '云笔记同步工具（notebox）119 份模板合入 main 并推送 GitHub', 'done', 'notebox 合入 main', null, t0, t0 + 1000, t0 + 1000)
    insItem.run('u88', 88, 'bot-chief', 'c88', JSON.stringify({ kind: 'chat', title: 'WaitTest' }), '测试无备注 waiting 与长事件链单调进度', 'waiting', '完成验证', null, t0, t0 + 20_000, null)

    // Specialist sub-items
    insItem.run('u42', 42, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), 'Codex Astra 盲审巡逻并整改 alpha-meet V2 分支', 'done', 'alpha-meet 盲审', null, t0 + 60_000, t0 + 120_000, t0 + 120_000)
    insItem.run('u47', 47, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '为 alpha-meet 与 alpha-web 补齐 DECISIONS.md 并推送 main', 'done', 'alpha-meet 与 alpha-web', null, t0 + 70_000, t0 + 130_000, t0 + 130_000)
    insItem.run('u61', 61, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '新建 GitHub 私有仓 example/doc-renamer 并推送 main', 'done', 'doc-renamer', null, t0 + 80_000, t0 + 140_000, t0 + 140_000)
    insItem.run('u58', 58, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), 'notebox 合入 feat/templates-copy 至 main 并推送 origin/main', 'done', 'notebox 合入', null, t0 + 90_000, t0 + 150_000, t0 + 150_000)

    // Item #88: early dispatch waiting note + review milestone, followed by 8 chatter comments, then status->waiting with NO note!
    insEv.run('u88', 'status', JSON.stringify({ kind: 'bot' }), JSON.stringify({ from: 'working', to: 'waiting', note: '已派单给 Win 代码 Bot 处理' }), t0 + 1000)
    insEv.run('u88', 'commented', JSON.stringify({ kind: 'bot' }), JSON.stringify({ text: '首版已完成，已启动独立跨模型盲审实测' }), t0 + 2000)
    for (let i = 1; i <= 8; i++) {
      insEv.run('u88', 'commented', JSON.stringify({ kind: 'bot' }), JSON.stringify({ text: `补充记录 ${i}` }), t0 + 2000 + i * 1000)
    }
    // Re-enter waiting with EMPTY note -> MUST clear stale dispatch note so no fake countdown appears!
    insEv.run('u88', 'status', JSON.stringify({ kind: 'bot' }), JSON.stringify({ from: 'working', to: 'waiting' }), t0 + 15_000)
    idb.close()

    const snap = await collectDailyLedger({
      date: '2026-12-26',
      now: t15,
      paths: {
        orcaDataDir: orcaDir,
        sessionDbPath: path.join(orcaDir, 'missing.db'),
        itemsDbPath,
        botsDir,
        primaryMemoryPath: path.join(botsDir, 'chief', 'MEMORY.md')
      }
    })

    // #42 attaches to #34 (alpha-meet), NEVER to #37 (Logo)!
    const sub42 = snap.confirmations.find((c) => c.itemNumber === 42)!
    assert.equal(sub42.parentItemNumber, 34)
    const chief37 = snap.confirmations.find((c) => c.itemNumber === 37)!
    assert.equal(chief37.subItemCount ?? 0, 0)

    // #47 (dual alpha-meet + alpha-web) does NOT attach to #34 (alpha-meet only)
    const sub47 = snap.confirmations.find((c) => c.itemNumber === 47)!
    assert.equal(sub47.parentItemNumber, undefined)

    // #58 attaches to #56 (notebox), #61 (doc-renamer) NEVER attaches to #56!
    const sub58 = snap.confirmations.find((c) => c.itemNumber === 58)!
    assert.equal(sub58.parentItemNumber, 56)
    const sub61 = snap.confirmations.find((c) => c.itemNumber === 61)!
    assert.notEqual(sub61.parentItemNumber, 56)

    // #88 keeps >=68% review watermark despite 8 subsequent comments (> slice(-6)), AND shows honest waiting external (no fake countdown!)
    const item88 = snap.confirmations.find((c) => c.itemNumber === 88)!
    assert.ok(item88.progress && item88.progress.percent >= 68, `Expected #88 progress >= 68%, got ${item88.progress?.percent}`)
    assert.equal(item88.progress.isWaitingExternal, true)
    assert.equal(item88.progress.etaText, '等待外部/主人回复')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('P1-2, P1-5 & P2-2 panel UI regressions: Top 6 deliverable folding, unified sub-item count scope, and single-deliverable details button', () => {
  const panelTsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'panel.ts')
  const panelSrc = readFileSync(panelTsPath, 'utf8')
  assert.ok(panelSrc.includes('TOP_DELIVERABLES_LIMIT = 6'))
  assert.ok(panelSrc.includes('toggle-all-dlvs-btn'))
  assert.ok(panelSrc.includes('展开全部'))
  assert.ok(panelSrc.includes('主单 ${primaryActiveCount}'))
  assert.ok(panelSrc.includes('顶栏仅计主单'))
  assert.ok(panelSrc.includes('extraDetailsBtn'))
})

test('open-source audit P0-1 regression: tightens dynamic project extraction and preserves exact msg/ctx parent-child links for Chinese chief items and technical sub-items', async () => {
  // 1. Code identifiers, non-repo slash phrases, and common hyphenated tech terms MUST NOT be extracted as projects
  const noisyTechText =
    '修复 `mineDeliverables`、`close_note`、`updateTaskMeta` 在 Asia/Shanghai 时区下的 OAuth2/OIDC 流程，优化 PDF/Word 导出与 refresh-token、border-radius、font-size、rate-limit、source-map 样式'
  assert.deepEqual([...extractProjectProperNouns(noisyTechText)], [])

  // Explicit high-confidence project seeds still extract cleanly
  assert.ok(extractProjectProperNouns('新建仓库 https://github.com/example/demo-auth').has('demo-auth'))
  assert.ok(extractProjectProperNouns('更新 Workspace/auth-service 登录模块').has('auth-service'))
  assert.ok(extractProjectProperNouns('盲审巡逻 alpha-meet 分支').has('alpha-meet'))

  // Tiered conflict helpers:
  // - Relaxed (Priority 1/2/3): allows Chinese chief (empty set) -> English-repo sub-item; blocks disjoint explicit repos
  assert.equal(hasExplicitProjectConflict(new Set(['auth-service']), new Set()), false)
  assert.equal(hasExplicitProjectConflict(new Set(['auth-service']), new Set(['billing-api'])), true)
  assert.equal(hasExplicitProjectConflict(new Set(['auth-service', 'portal-ui']), new Set(['auth-service'])), false)
  // - Strict (Priority 4 fuzzy): blocks empty chief -> repo sub-item & requires superset
  assert.equal(hasProjectConflict(new Set(['auth-service']), new Set()), true)

  // 2. End-to-end collector regression:
  //    (a) Chinese chief item #10 + English-repo sub-item #11 linked via shared msg_auth01 -> MUST attach!
  //    (b) Same-repo chief item #20 + sub-item #21 mentioning `mineDeliverables`, `close_note`, Asia/Shanghai, refresh-token -> MUST attach!
  //    (c) Cross-repo fuzzy title mismatch (#30 beta-web vs #31 gamma-cli, no shared IDs) -> MUST remain isolated!
  const root = mkdtempSync(path.join(tmpdir(), 'orca-audit-p01-reg-'))
  try {
    const orcaDir = path.join(root, 'orca')
    const botsDir = path.join(root, 'bots')
    mkdirSync(orcaDir, { recursive: true })
    mkdirSync(path.join(botsDir, 'chief'), { recursive: true })
    mkdirSync(path.join(botsDir, 'code'), { recursive: true })
    writeFileSync(path.join(botsDir, 'chief', 'bot.json'), JSON.stringify({ id: 'bot-chief', name: '主控助理 Bot' }), 'utf8')
    writeFileSync(path.join(botsDir, 'code', 'bot.json'), JSON.stringify({ id: 'bot-code', name: '代码研发 Bot' }), 'utf8')

    const itemsDbPath = path.join(orcaDir, 'bot-items.sqlite')
    const idb = new DatabaseSync(itemsDbPath)
    idb.exec(`
      CREATE TABLE items (
        uid TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, owner_bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        done_means TEXT, close_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER
      );
      CREATE TABLE item_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL, kind TEXT NOT NULL,
        actor TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `)
    const insItem = idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const insEv = idb.prepare('INSERT INTO item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)')
    const t0 = fromShanghaiParts(2026, 12, 26, 10, 0)

    // (a) Chinese product chief #10 + English repo sub-item #11 sharing msg_auth01 / ctx_auth01
    insItem.run('c10', 10, 'bot-chief', 'chat10', JSON.stringify({ kind: 'chat', title: '登录体验优化' }), '优化登录鉴权与单点登录体验', 'working', '完成 OAuth2/OIDC 鉴权改造', null, t0, t0 + 1000, null)
    insEv.run('c10', 'commented', JSON.stringify({ kind: 'bot' }), JSON.stringify({ text: '已派单给代码研发 Bot（msg_auth01，dispatch:ctx_auth01）' }), t0 + 2000)
    insItem.run('s11', 11, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '重构 Workspace/auth-service 的 OAuth2/OIDC 与 refresh-token 轮换', 'done', '关联 msg_auth01', null, t0 + 3000, t0 + 4000, t0 + 4000)

    // (b) Same-repo chief #20 + sub-item #21 with code identifiers & CSS/tech hyphenated terms (title match)
    insItem.run('c20', 20, 'bot-chief', 'chat20', JSON.stringify({ kind: 'chat', title: '看板修复' }), '修复 daily-ledger 看板成果挖掘与排版问题', 'working', '由代码研发 Bot 修复', null, t0 + 5000, t0 + 6000, null)
    insItem.run('s21', 21, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '修复 daily-ledger 的 `mineDeliverables`、`close_note` 与 Asia/Shanghai 下 border-radius 排版问题', 'done', '修复 refresh-token 与 source-map 提示', null, t0 + 7000, t0 + 8000, t0 + 8000)

    // (c) Cross-repo fuzzy mismatch (#30 beta-web vs #31 gamma-cli, no shared IDs)
    insItem.run('c30', 30, 'bot-chief', 'chat30', JSON.stringify({ kind: 'chat', title: '部署任务' }), '完成 beta-web 项目自动化构建部署流程', 'working', '完成部署', null, t0 + 9000, t0 + 10000, null)
    insItem.run('s31', 31, 'bot-code', 'chome', JSON.stringify({ kind: 'home', title: 'Home Chat' }), '完成 gamma-cli 项目自动化构建部署流程', 'done', '完成部署', null, t0 + 11000, t0 + 12000, t0 + 12000)
    idb.close()

    const snap = await collectDailyLedger({
      date: '2026-12-26',
      now: t0 + 60_000,
      paths: {
        orcaDataDir: orcaDir,
        sessionDbPath: path.join(orcaDir, 'missing.db'),
        itemsDbPath,
        botsDir,
        primaryMemoryPath: path.join(botsDir, 'chief', 'MEMORY.md')
      }
    })

    const sub11 = snap.confirmations.find((c) => c.itemNumber === 11)!
    assert.equal(sub11.parentItemNumber, 10, 'Chinese chief item must link to English-repo sub-item via shared msg_xxx')

    const sub21 = snap.confirmations.find((c) => c.itemNumber === 21)!
    assert.equal(sub21.parentItemNumber, 20, 'Sub-item with code identifiers and tech slugs must link to same-repo parent')

    const sub31 = snap.confirmations.find((c) => c.itemNumber === 31)!
    assert.notEqual(sub31.parentItemNumber, 30, 'Cross-repo fuzzy match must still be vetoed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('open-source audit P1-1, P1-2 & P2-1 regressions: preserves repo/worktree folders, blocks cross-workspace leakage, and extracts space-root subdirs with empty knownWorkspaces', () => {
  // P1-1: Concrete depth >= 2 repo & worktree dirs MUST be extracted even when present in knownWorkspaces,
  //       while bare drive containers and sync/vault roots remain blocked!
  const bareProjects = 'E:\\Projects'
  const bareSyncRoot = 'E:\\Sync Vault'
  const nestedSyncRoot = 'E:\\demo-workspace\\Sync Vault'
  const newRepoDir = 'E:\\Workspace\\demo-new-repo'
  const worktreeDir = 'E:\\Workspace\\demo-app\\.worktrees\\feat-oauth'

  const fsP11 = new Map<string, 'file' | 'dir'>([
    [bareProjects, 'dir'],
    [bareSyncRoot, 'dir'],
    [nestedSyncRoot, 'dir'],
    [newRepoDir, 'dir'],
    [worktreeDir, 'dir']
  ])
  const dlvsP11 = mineDeliverables({
    platform: 'win32',
    knownWorkspaces: [bareProjects, bareSyncRoot, nestedSyncRoot, newRepoDir, worktreeDir],
    fileExists: (p) => fsP11.has(p),
    fileStat: (p) => {
      const k = fsP11.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    },
    sources: [
      {
        source: 'close_note',
        text: `已初始化新建项目仓 ${newRepoDir}（忽略裸容器 ${bareProjects}、${bareSyncRoot}、${nestedSyncRoot}）`
      },
      {
        source: 'orchestration:worktree',
        text: worktreeDir,
        requireExisting: true
      }
    ]
  })
  assert.ok(dlvsP11.some((d) => d.kind === 'folder' && d.target === newRepoDir))
  assert.ok(dlvsP11.some((d) => d.kind === 'folder' && d.target === worktreeDir))
  assert.ok(!dlvsP11.some((d) => d.target === bareProjects))
  assert.ok(!dlvsP11.some((d) => d.target === bareSyncRoot))
  assert.ok(!dlvsP11.some((d) => d.target === nestedSyncRoot))

  // P1-2: Generic dir names (`orca`, `main`, `bots`, `bot-10`) and unrelated workspaces MUST NEVER leak files/dirs!
  const orcaDir = 'E:\\AppData\\Roaming\\orca'
  const unrelatedRepo = 'E:\\Workspace\\unrelated-repo'
  const unrelatedScripts = `${unrelatedRepo}\\scripts`
  const unrelatedLicense = `${unrelatedRepo}\\LICENSE`
  const fsP12 = new Map<string, 'file' | 'dir'>([
    [orcaDir, 'dir'],
    [unrelatedRepo, 'dir'],
    [unrelatedScripts, 'dir'],
    [unrelatedLicense, 'file']
  ])
  const dlvsP12 = mineDeliverables({
    platform: 'win32',
    knownWorkspaces: [orcaDir, unrelatedRepo],
    fileExists: (p) => fsP12.has(p),
    fileStat: (p) => {
      const k = fsP12.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    },
    sources: [
      {
        source: 'commented',
        text: '请检查 orca scripts 与 unrelated-repo scripts 及 unrelated-repo LICENSE 校验状态'
      }
    ]
  })
  assert.ok(!dlvsP12.some((d) => d.target === unrelatedScripts))
  assert.ok(!dlvsP12.some((d) => d.target === unrelatedLicense))

  // P2-1: Even when `knownWorkspaces` is empty, space-containing sync root files & extensionless subdirs are extracted!
  const spaceFile = 'E:\\Sync Vault\\reports\\summary.md'
  const spaceSubDir1 = 'E:\\Sync Vault\\2026年度架构方案'
  const spaceSubDir2 = 'E:\\My Notes\\Q4复盘'
  const fsP21 = new Map<string, 'file' | 'dir'>([
    ['E:\\Sync Vault', 'dir'],
    ['E:\\Sync Vault\\reports', 'dir'],
    [spaceFile, 'file'],
    [spaceSubDir1, 'dir'],
    ['E:\\My Notes', 'dir'],
    [spaceSubDir2, 'dir']
  ])
  const dlvsP21 = mineDeliverables({
    platform: 'win32',
    knownWorkspaces: [],
    fileExists: (p) => fsP21.has(p),
    fileStat: (p) => {
      const k = fsP21.get(p)
      return k ? { isFile: () => k === 'file', isDirectory: () => k === 'dir' } : null
    },
    sources: [
      {
        source: 'close_note',
        text: `已输出 ${spaceFile}，完整交付目录位于 ${spaceSubDir1} 与 ${spaceSubDir2}`
      }
    ]
  })
  assert.ok(dlvsP21.some((d) => d.kind === 'doc' && d.target === spaceFile))
  assert.ok(dlvsP21.some((d) => d.kind === 'folder' && d.target === spaceSubDir1))
  assert.ok(dlvsP21.some((d) => d.kind === 'folder' && d.target === spaceSubDir2))
})
