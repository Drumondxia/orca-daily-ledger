import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { fromShanghaiParts } from './analyzer.ts'
import type { CalendarExecutor } from './calendar.ts'
import type { OpenExecOptions, OpenExecutor } from './deliverables.ts'
import {
  CALENDAR_STORE_KEY,
  CONFIRM_STORE_KEY,
  formatStatusBarPayload,
  OVERRIDE_STORE_KEY,
  SETTINGS_STORE_KEY,
  startWorker
} from './worker.ts'

function createWorkerFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'orca-daily-ledger-worker-test-'))
  const orcaDir = path.join(root, 'orca-data')
  const botsDir = path.join(root, 'bots')
  mkdirSync(orcaDir, { recursive: true })
  mkdirSync(path.join(botsDir, 'bot-10'), { recursive: true })

  writeFileSync(
    path.join(botsDir, 'bot-10', 'bot.json'),
    JSON.stringify({ id: 'bot-a', name: 'Worker Test Bot' }),
    'utf8'
  )
  writeFileSync(
    path.join(botsDir, 'bot-10', 'MEMORY.md'),
    '- 2026-11-20 测试规则：保持插件私有存储隔离。\n',
    'utf8'
  )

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
  const t = fromShanghaiParts(2026, 11, 20, 10, 0)
  sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
    's1',
    JSON.stringify({ conversationName: 'Synthetic Worker Chat' })
  )
  // Trivial ack so we have 1 actionable item + 1 trivial ack
  sdb.prepare('INSERT INTO journal_submission_attempts VALUES (?, ?, ?, ?, ?)').run(
    's1',
    'm1',
    1,
    t,
    JSON.stringify({ blocks: [{ type: 'text', text: '好的' }], typedBy: { by: 'host' } })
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
  idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'uid-1',
    1,
    'bot-a',
    's1',
    JSON.stringify({ kind: 'chat', title: 'Synthetic Worker Chat' }),
    '今天完成合成插件评估',
    'needs_you',
    t,
    t + 1000,
    null
  )
  // Cross-day historical item (must NOT be auto-synced when auto-sync is turned on!)
  const prevT = fromShanghaiParts(2026, 11, 19, 14, 0)
  idb.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'uid-old',
    0,
    'bot-a',
    's1',
    JSON.stringify({ kind: 'chat', title: 'Synthetic Worker Chat' }),
    '历史遗留事项',
    'waiting',
    prevT,
    prevT + 1000,
    null
  )
  idb.close()

  return {
    now: fromShanghaiParts(2026, 11, 20, 18, 0),
    paths: {
      orcaDataDir: orcaDir,
      sessionDbPath,
      itemsDbPath,
      botsDir,
      primaryMemoryPath: path.join(botsDir, 'bot-10', 'MEMORY.md')
    },
    addNewItem(uid: string, number: number, title: string, createdAt: number) {
      const db = new DatabaseSync(itemsDbPath)
      db.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        uid,
        number,
        'bot-a',
        's1',
        JSON.stringify({ kind: 'chat', title: 'Synthetic Worker Chat' }),
        title,
        'working',
        createdAt,
        createdAt,
        null
      )
      db.close()
    },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('formatStatusBarPayload formats active pending, pending rating, and zero states accurately', () => {
  const pendingBoth = formatStatusBarPayload(3, 5)
  assert.equal(pendingBoth.text, '战报 · 待处理 3 · 待评 5')
  assert.equal(pendingBoth.tone, 'warning')

  const pendingActiveOnly = formatStatusBarPayload(2, 0)
  assert.equal(pendingActiveOnly.text, '战报 · 待处理 2')
  assert.equal(pendingActiveOnly.tone, 'warning')

  const pendingRatingOnly = formatStatusBarPayload(0, 4)
  assert.equal(pendingRatingOnly.text, '战报 · 待评价 4')
  assert.equal(pendingRatingOnly.tone, 'neutral')

  const cleared = formatStatusBarPayload(0, 0)
  assert.equal(cleared.text, '今日已清零')
  assert.equal(cleared.tone, 'success')
})

test('worker persists satisfaction scores, deadline/difficulty overrides, and mocked Google Calendar idempotency across restarts', async () => {
  const fx = createWorkerFixture()
  try {
    const calendarCalls: Array<{ cmd: string; args: readonly string[] }> = []
    let eventSeq = 0
    const mockCalendarExec: CalendarExecutor = async (cmd, args) => {
      calendarCalls.push({ cmd, args: [...args] })
      if (args[1] === 'create') {
        eventSeq++
        return {
          stdout: JSON.stringify({
            id: `req-uuid-create-${eventSeq}`,
            ok: true,
            result: { ref: `calendar:primary:event:mock-${eventSeq}` },
            _meta: {}
          })
        }
      }
      return {
        stdout: JSON.stringify({
          id: `req-uuid-update-${calendarCalls.length}`,
          ok: true,
          result: { event: { ref: args[2] } },
          _meta: {}
        })
      }
    }

    const host = mockHost()
    let stop: (() => Promise<void>) | null = null

    const worker1 = await mountWorker(
      {
        default(orca) {
          stop = startWorker(orca, {
            paths: fx.paths,
            clock: () => fx.now,
            pollIntervalMs: 0,
            watchFiles: false,
            calendarExec: mockCalendarExec,
            orcaCliPath: 'mock-orca-cli'
          })
        },
        async deactivate() {
          if (stop) await stop()
        }
      },
      { host }
    )

    try {
      const initial = await worker1.request('ledger.read', { date: '2026-11-20' })
      // 2 actionable items (uid-1 + cross-day uid-old); trivial "好的" is excluded from confirmations
      assert.equal(initial.confirmations.length, 2)
      assert.equal(initial.allEntries.length, 3)
      assert.equal(initial.unconfirmedCount, 2)
      assert.equal(initial.settings.autoSyncCalendar, false)
      // Auto-sync is OFF by default -> zero calendar calls!
      assert.equal(calendarCalls.length, 0)

      // 1. Update deadline and difficulty manually -> persisted in OVERRIDE_STORE_KEY
      const metaRes = await worker1.request('ledger.updateTaskMeta', {
        entryId: 'item:uid-1',
        deadlineIso: '2026-11-20T22:30',
        difficulty: 'complex',
        date: '2026-11-20'
      })
      assert.equal(metaRes.ok, true)
      const updatedTask = metaRes.snapshot.confirmations.find((c) => c.id === 'item:uid-1')!
      assert.equal(updatedTask.deadline.iso, '2026-11-20T22:30')
      assert.equal(updatedTask.deadline.source, 'manual')
      assert.equal(updatedTask.difficulty.level, 'complex')
      assert.equal(updatedTask.difficulty.source, 'manual')

      // 2. Batch push today's unsynced deadlines -> ONLY pushes uid-1 (today), NOT cross-day uid-old!
      const batchRes = await worker1.request('ledger.syncCalendar', {
        mode: 'day_unsynced',
        date: '2026-11-20'
      })
      assert.equal(batchRes.ok, true)
      assert.equal(batchRes.created, 1)
      assert.equal(batchRes.updated, 0)
      assert.equal(calendarCalls.length, 1)
      assert.equal(calendarCalls[0].args[1], 'create')
      assert.equal(calendarCalls[0].args[calendarCalls[0].args.indexOf('--tz') + 1], 'Asia/Shanghai')
      assert.equal(calendarCalls[0].args[calendarCalls[0].args.indexOf('--start') + 1], '2026-11-20T22:30')

      // 3. Re-syncing the same item without changes is strictly idempotent (no new CLI call)
      const repeatRes = await worker1.request('ledger.syncCalendar', {
        entryId: 'item:uid-1',
        mode: 'single',
        date: '2026-11-20'
      })
      assert.equal(repeatRes.skipped, 1)
      assert.equal(calendarCalls.length, 1)

      // 4. Complete uid-1 with satisfaction score 90 + comment -> persists & auto-updates synced calendar event!
      const ratedRes = await worker1.request('ledger.toggleConfirm', {
        entryId: 'item:uid-1',
        confirmed: true,
        score: 90,
        comment: '响应快且质量高',
        date: '2026-11-20'
      })
      assert.equal(ratedRes.ok, true)
      assert.equal(ratedRes.score, 90)
      assert.equal(ratedRes.unconfirmedCount, 1)
      assert.equal(ratedRes.snapshot.satisfaction.ratedCount, 1)
      assert.equal(ratedRes.snapshot.satisfaction.averageScore, 90)
      // Existing calendar event updated (NOT duplicated!) with ✅ [90分] prefix and --tz Asia/Shanghai
      assert.equal(calendarCalls.length, 2)
      assert.equal(calendarCalls[1].args[1], 'update')
      assert.equal(calendarCalls[1].args[2], 'calendar:primary:event:mock-1')
      assert.equal(calendarCalls[1].args[calendarCalls[1].args.indexOf('--tz') + 1], 'Asia/Shanghai')
      const updTitleArg = calendarCalls[1].args.find((a) => a.startsWith('--title='))
      assert.ok(updTitleArg && updTitleArg.startsWith('--title=✅ [90分] '))

      // 5. Complete uid-old with low score 60 -> triggers lowScoreItems reminder & clears status bar!
      const lowRes = await worker1.request('ledger.toggleConfirm', {
        entryId: 'item:uid-old',
        confirmed: true,
        score: 60,
        comment: '跨日拖延需复盘',
        date: '2026-11-20'
      })
      assert.equal(lowRes.unconfirmedCount, 0)
      assert.equal(lowRes.todayUnconfirmedCount, 0)
      assert.equal(lowRes.snapshot.satisfaction.ratedCount, 2)
      assert.equal(lowRes.snapshot.satisfaction.averageScore, 75)
      assert.equal(lowRes.snapshot.satisfaction.lowScoreCount, 1)
      assert.equal(lowRes.snapshot.satisfaction.lowScoreItems[0].score, 60)
      // uid-old was never synced to calendar -> no calendar call triggered
      assert.equal(calendarCalls.length, 2)

      // Status bar updated to 今日已清零
      const barCalls = host.callsOf('statusBar.update') as { text?: string; tone?: string }[]
      assert.ok(barCalls.some((c) => c.text === '战报 · 待处理 2' && c.tone === 'warning'))
      assert.ok(barCalls.some((c) => c.text === '今日已清零' && c.tone === 'success'))

      // Verify all private storage keys persisted
      const storage = host.data().storage as Record<string, unknown>
      assert.ok(storage[CONFIRM_STORE_KEY])
      assert.ok(storage[OVERRIDE_STORE_KEY])
      assert.ok(storage[CALENDAR_STORE_KEY])

      assert.deepEqual(worker1.refusals, [])
    } finally {
      await worker1.deactivate()
    }

    // Simulate Orca restart and test persistence + autoSyncCalendar non-backfill policy
    const savedStorage = host.data().storage as Record<string, import('orca').JsonValue>
    const host2 = mockHost({ storage: savedStorage })
    let now2 = fx.now + 60_000
    let stop2: (() => Promise<void>) | null = null
    const worker2 = await mountWorker(
      {
        default(orca) {
          stop2 = startWorker(orca, {
            paths: fx.paths,
            clock: () => now2,
            pollIntervalMs: 0,
            watchFiles: false,
            calendarExec: mockCalendarExec,
            orcaCliPath: 'mock-orca-cli'
          })
        },
        async deactivate() {
          if (stop2) await stop2()
        }
      },
      { host: host2 }
    )

    try {
      const reloaded = await worker2.request('ledger.read', { date: '2026-11-20' })
      assert.equal(reloaded.unconfirmedCount, 0)
      assert.equal(reloaded.satisfaction.averageScore, 75)
      const t1 = reloaded.confirmations.find((c) => c.id === 'item:uid-1')!
      assert.equal(t1.score, 90)
      assert.equal(t1.comment, '响应快且质量高')
      assert.equal(t1.deadline.iso, '2026-11-20T22:30')
      assert.equal(t1.difficulty.level, 'complex')
      assert.equal(t1.calendarSync?.synced, true)

      // Turn ON autoSyncCalendar -> MUST NOT backfill any existing tasks!
      const callsBeforeAuto = calendarCalls.length
      const setRes = await worker2.request('ledger.updateSettings', {
        autoSyncCalendar: true,
        date: '2026-11-20'
      })
      assert.equal(setRes.autoSyncCalendar, true)
      assert.equal(calendarCalls.length, callsBeforeAuto)
      assert.ok(host2.data().storage[SETTINGS_STORE_KEY])

      // Now a brand-new same-day task arrives AFTER enabling autoSync -> automatically idempotently synced!
      now2 += 120_000
      fx.addNewItem('uid-fresh', 2, '今晚检查新产生的事项', now2)
      const afterNew = await worker2.request('ledger.read', { date: '2026-11-20' })
      assert.equal(calendarCalls.length, callsBeforeAuto + 1)
      assert.equal(calendarCalls[calendarCalls.length - 1].args[1], 'create')
      assert.equal(
        calendarCalls[calendarCalls.length - 1].args[
          calendarCalls[calendarCalls.length - 1].args.indexOf('--tz') + 1
        ],
        'Asia/Shanghai'
      )
      const freshEntry = afterNew.confirmations.find((c) => c.id === 'item:uid-fresh')!
      assert.equal(freshEntry.calendarSync?.synced, true)

      // Reading again does NOT duplicate calendar creation
      await worker2.request('ledger.read', { date: '2026-11-20' })
      assert.equal(calendarCalls.length, callsBeforeAuto + 1)

      // Invalid score (out of range, decimal, negative, non-number) & invalid deadlineIso fail cleanly
      for (const badScore of [105, -1, 88.5, Number.NaN, '' as unknown as number]) {
        await assert.rejects(
          () => worker2.request('ledger.toggleConfirm', { entryId: 'item:uid-fresh', confirmed: true, score: badScore }),
          (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
        )
      }
      await assert.rejects(
        () => worker2.request('ledger.updateTaskMeta', { entryId: 'item:uid-fresh', deadlineIso: 'bad-date' }),
        (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
      )

      assert.deepEqual(worker2.refusals, [])
    } finally {
      await worker2.deactivate()
    }
  } finally {
    fx.cleanup()
  }
})


test('P0-1 & P1-3 worker regressions: incremental calendar persistence on mid-batch crash, non-blocking ledger.read during slow sync, strict bulk scope/cap, and reset overrides', async () => {
  const fx = createWorkerFixture()
  try {
    // Add 2 more same-day items: one active working, one already done (must be excluded from bulk push!)
    fx.addNewItem('uid-2', 2, '今日整理接口文档', fx.now - 3600_000)
    const db = new DatabaseSync(fx.paths.itemsDbPath)
    db.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'uid-done',
      3,
      'bot-a',
      's1',
      JSON.stringify({ kind: 'chat', title: 'Synthetic Worker Chat' }),
      '已完工的历史任务单',
      'done',
      fx.now - 7200_000,
      fx.now - 3600_000,
      fx.now - 3600_000
    )
    db.close()

    const createdTitles: string[] = []
    let failSecondOnce = true
    let holdFirstResolve: (() => void) | null = null
    let holdFirstStarted: (() => void) | null = null
    const firstStartedPromise = new Promise<void>((resolve) => {
      holdFirstStarted = resolve
    })

    const mockExec: CalendarExecutor = async (_cmd, args) => {
      if (args[1] === 'create') {
        const titleArg = args.find((a) => a.startsWith('--title=')) ?? ''
        // Hold the very first call so we can prove ledger.read is NOT blocked by calendarSerial!
        if (createdTitles.length === 0 && holdFirstStarted) {
          holdFirstStarted()
          holdFirstStarted = null
          await new Promise<void>((resolve) => {
            holdFirstResolve = resolve
          })
        }
        if (createdTitles.length === 1 && failSecondOnce) {
          failSecondOnce = false
          throw new Error('simulated mid-batch calendar network error')
        }
        createdTitles.push(titleArg)
        return {
          stdout: JSON.stringify({
            id: `req-${createdTitles.length}`,
            ok: true,
            result: { ref: `calendar:primary:event:inc-${createdTitles.length}` }
          })
        }
      }
      return {
        stdout: JSON.stringify({
          id: 'req-upd',
          ok: true,
          result: { event: { ref: args[2] } }
        })
      }
    }

    const host = mockHost()
    let stop: (() => Promise<void>) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          stop = startWorker(orca, {
            paths: fx.paths,
            clock: () => fx.now,
            pollIntervalMs: 0,
            watchFiles: false,
            calendarExec: mockExec,
            orcaCliPath: 'mock-orca-cli'
          })
        },
        async deactivate() {
          if (stop) await stop()
        }
      },
      { host }
    )

    try {
      // 1. Start slow bulk calendar sync (blocks on item #1, fails on item #2, excludes uid-done & uid-old!)
      const bulkPromise = worker.request('ledger.syncCalendar', {
        mode: 'day_unsynced',
        date: '2026-11-20'
      })
      await firstStartedPromise

      // 2. P0-1.4: While calendar sync is blocked in-flight, ledger.read MUST resolve immediately!
      let readFinishedBeforeCal = false
      const readSnap = await worker.request('ledger.read', { date: '2026-11-20' })
      readFinishedBeforeCal = true
      assert.equal(readFinishedBeforeCal, true)
      assert.ok(readSnap.confirmations.length >= 3)

      // Release blocked calendar call
      holdFirstResolve!()
      const res1 = await bulkPromise
      // Item #1 succeeded, item #2 threw -> created: 1, failed: 1; uid-done & uid-old NOT touched!
      assert.equal(res1.created, 1)
      assert.equal(res1.failed, 1)

      // 3. P0-1.3: Verify item #1 eventRef was IMMEDIATELY persisted before item #2 threw!
      const storedAfterCrash = host.data().storage[CALENDAR_STORE_KEY] as Record<
        string,
        { eventRef: string }
      >
      assert.equal(Object.keys(storedAfterCrash).length, 1)
      assert.equal(storedAfterCrash['item:uid-1']?.eventRef, 'calendar:primary:event:inc-1')

      // 4. Re-running bulk sync MUST NOT duplicate item #1; only creates item #2!
      const res2 = await worker.request('ledger.syncCalendar', {
        mode: 'day_unsynced',
        date: '2026-11-20'
      })
      assert.equal(res2.ok, true)
      assert.equal(res2.created, 1)
      assert.equal(res2.failed, 0)
      assert.equal(createdTitles.length, 2)
      assert.ok(!createdTitles.some((t) => t.includes('已完工')))
      assert.ok(!createdTitles.some((t) => t.includes('历史遗留')))

      // 5. P1-3: Manual override -> reset with null restores automatic difficulty & deadline
      const setManual = await worker.request('ledger.updateTaskMeta', {
        entryId: 'item:uid-2',
        deadlineIso: '2026-11-25T15:00',
        difficulty: 'complex',
        date: '2026-11-20'
      })
      const manualItem = setManual.snapshot.confirmations.find((c) => c.id === 'item:uid-2')!
      assert.equal(manualItem.deadline.source, 'manual')
      assert.equal(manualItem.difficulty.source, 'manual')

      const resetRes = await worker.request('ledger.updateTaskMeta', {
        entryId: 'item:uid-2',
        deadlineIso: null,
        difficulty: null,
        date: '2026-11-20'
      })
      const autoItem = resetRes.snapshot.confirmations.find((c) => c.id === 'item:uid-2')!
      assert.equal(autoItem.difficulty.source, 'auto')
      assert.notEqual(autoItem.deadline.source, 'manual')
    } finally {
      await worker.deactivate()
    }
  } finally {
    fx.cleanup()
  }
})

test('v0.3.0 worker ledger.openDeliverable runs on an independent channel without blocking ledger.read or calendarSerial (100% mocked)', async () => {
  const fx = createWorkerFixture()
  try {
    const openCalls: Array<{ cmd: string; args: readonly string[]; opts?: OpenExecOptions }> = []
    const mockOpenExec: OpenExecutor = async (cmd, args, opts) => {
      openCalls.push({ cmd, args: [...args], opts })
    }

    let releaseCal: (() => void) | null = null
    let calStartedResolve: (() => void) | null = null
    const calStarted = new Promise<void>((resolve) => {
      calStartedResolve = resolve
    })
    const slowCalExec: CalendarExecutor = async () => {
      calStartedResolve?.()
      await new Promise<void>((resolve) => {
        releaseCal = resolve
      })
      return {
        stdout: JSON.stringify({
          id: 'req-slow-1',
          ok: true,
          result: { ref: 'calendar:primary:event:slow-1' }
        })
      }
    }

    const host = mockHost()
    let stop: (() => Promise<void>) | null = null
    const worker = await mountWorker(
      {
        default(orca) {
          stop = startWorker(orca, {
            paths: fx.paths,
            clock: () => fx.now,
            pollIntervalMs: 0,
            watchFiles: false,
            calendarExec: slowCalExec,
            orcaCliPath: 'mock-orca-cli',
            openExec: mockOpenExec,
            openPlatform: 'win32'
          })
        },
        async deactivate() {
          if (stop) await stop()
        }
      },
      { host }
    )

    try {
      // Block calendarSerial with a slow sync call
      const calPromise = worker.request('ledger.syncCalendar', {
        entryId: 'item:uid-1',
        mode: 'single',
        date: '2026-11-20'
      })
      await calStarted

      // While calendarSerial is blocked, ledger.openDeliverable AND ledger.read MUST complete immediately!
      const openWeb = await worker.request('ledger.openDeliverable', {
        kind: 'website',
        target: 'http://127.0.0.1:8001/board',
        mode: 'open'
      })
      assert.equal(openWeb.ok, true)
      assert.equal(openWeb.action, 'opened')
      assert.equal(openCalls.length, 1)
      assert.equal(openCalls[0].cmd, 'rundll32.exe')

      // Blocked dangerous protocol returns ok: false with zero OS calls
      const blockedProto = await worker.request('ledger.openDeliverable', {
        kind: 'website',
        target: 'javascript:alert(1)'
      })
      assert.equal(blockedProto.ok, false)
      assert.equal(blockedProto.action, 'blocked')
      assert.equal(openCalls.length, 1)

      // Dangerous script file on disk is downgraded to reveal
      const scriptFile = path.join(fx.paths.orcaDataDir, 'launch tool.bat')
      writeFileSync(scriptFile, '@echo off\n', 'utf8')
      const downgraded = await worker.request('ledger.openDeliverable', {
        kind: 'doc',
        target: scriptFile,
        mode: 'open'
      })
      assert.equal(downgraded.ok, true)
      assert.equal(downgraded.action, 'revealed')
      assert.equal(downgraded.downgradedToReveal, true)
      assert.equal(openCalls[1].cmd, 'explorer.exe')
      assert.deepEqual(openCalls[1].args, [`/select,"${scriptFile}"`])
      assert.equal(openCalls[1].opts?.windowsVerbatimArguments, true)

      // Invalid params rejected cleanly
      await assert.rejects(
        () =>
          worker.request('ledger.openDeliverable', {
            kind: 'invalid' as 'website',
            target: 'https://example.com'
          }),
        (err: unknown) => (err as { code?: string })?.code === 'invalid_params'
      )

      const snapWhileBlocked = await worker.request('ledger.read', { date: '2026-11-20' })
      assert.ok(snapWhileBlocked.confirmations.length >= 1)

      releaseCal!()
      const calRes = await calPromise
      assert.equal(calRes.created, 1)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    fx.cleanup()
  }
})
