import { unwatchFile, watchFile } from 'node:fs'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  ACTIVE_ITEM_STATUSES,
  isBulkCalendarSyncCandidate,
  MAX_BULK_CALENDAR_SYNC,
  parseShanghaiDateTime
} from './analyzer.ts'
import {
  defaultCalendarExec,
  resolveOrcaCliPath,
  syncEntryToCalendar,
  type CalendarExecutor
} from './calendar.ts'
import {
  defaultOpenExec,
  safeOpenDeliverable,
  type OpenExecutor
} from './deliverables.ts'
import {
  collectDailyLedger,
  formatLocalDate,
  isValidDateKey,
  sanitizeCalendarStore,
  sanitizeConfirmStore,
  sanitizeLedgerSettings,
  sanitizeOverrideStore
} from './ledger.ts'
import { resolveLocalDataPaths, type LocalDataPaths } from './paths.ts'
import type {
  CalendarSyncStore,
  ConfirmStore,
  DailyLedgerSnapshot,
  DeliverableKind,
  DifficultyLevel,
  LedgerSettings,
  OpenDeliverableOutput,
  SyncCalendarOutput,
  TaskOverrideStore,
  ToggleConfirmOutput,
  UpdateSettingsOutput,
  UpdateTaskMetaOutput
} from './protocol.ts'

export const CONFIRM_STORE_KEY = 'daily-ledger.confirmations.v1'
export const OVERRIDE_STORE_KEY = 'daily-ledger.overrides.v1'
export const CALENDAR_STORE_KEY = 'daily-ledger.calendar.v1'
export const SETTINGS_STORE_KEY = 'daily-ledger.settings.v1'
export const STATUS_BAR_ID = 'daily-ledger-badge'

const DEFAULT_POLL_MS = 60_000
const WATCH_INTERVAL_MS = 3_500
const VALID_DIFFICULTIES = new Set<DifficultyLevel>(['simple', 'medium', 'complex'])
const VALID_DELIVERABLE_KINDS = new Set<DeliverableKind>([
  'website',
  'html',
  'doc',
  'image',
  'folder'
])

export type WorkerStartOptions = {
  paths?: Partial<LocalDataPaths>
  clock?: () => number
  pollIntervalMs?: number
  watchFiles?: boolean
  calendarExec?: CalendarExecutor
  orcaCliPath?: string
  openExec?: OpenExecutor
  openPlatform?: NodeJS.Platform
}

let activeStop: (() => Promise<void>) | null = null

export function formatStatusBarPayload(
  todayActivePendingCount: number,
  todayPendingRatingCount = 0
): {
  id: string
  text: string
  icon: 'bar-chart-3' | 'check'
  tone: 'warning' | 'neutral' | 'success'
  tooltip: string
  visible: boolean
} {
  if (todayActivePendingCount > 0) {
    const suffix = todayPendingRatingCount > 0 ? ` · 待评 ${todayPendingRatingCount}` : ''
    return {
      id: STATUS_BAR_ID,
      text: `战报 · 待处理 ${todayActivePendingCount}${suffix}`,
      icon: 'bar-chart-3',
      tone: 'warning',
      tooltip: `今日还有 ${todayActivePendingCount} 项推进中/待办，${todayPendingRatingCount} 项已完工待评价，点击打开每日决策战报`,
      visible: true
    }
  }
  if (todayPendingRatingCount > 0) {
    return {
      id: STATUS_BAR_ID,
      text: `战报 · 待评价 ${todayPendingRatingCount}`,
      icon: 'bar-chart-3',
      tone: 'neutral',
      tooltip: `今日待办已清零，还有 ${todayPendingRatingCount} 项已完工待评价，点击打开每日决策战报`,
      visible: true
    }
  }
  return {
    id: STATUS_BAR_ID,
    text: '今日已清零',
    icon: 'check',
    tone: 'success',
    tooltip: '今日战报待处理与待评价已全部清零，点击打开每日决策战报',
    visible: true
  }
}

function makeParamError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = 'invalid_params'
  return err
}

export function startWorker(
  orca: OrcaWorkerApi,
  options: WorkerStartOptions = {}
): () => Promise<void> {
  const clock = options.clock ?? (() => Date.now())
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS
  const shouldWatch = options.watchFiles ?? pollIntervalMs > 0
  const calendarExec = options.calendarExec ?? defaultCalendarExec
  const cliPath = options.orcaCliPath ?? resolveOrcaCliPath()
  const openExec = options.openExec ?? defaultOpenExec
  const openPlatform = options.openPlatform ?? process.platform
  const resolvedDefault = resolveLocalDataPaths()
  const paths: LocalDataPaths = {
    orcaDataDir: options.paths?.orcaDataDir ?? resolvedDefault.orcaDataDir,
    sessionDbPath: options.paths?.sessionDbPath ?? resolvedDefault.sessionDbPath,
    itemsDbPath: options.paths?.itemsDbPath ?? resolvedDefault.itemsDbPath,
    orchestrationDbPath:
      options.paths?.orchestrationDbPath ?? resolvedDefault.orchestrationDbPath,
    botsDir: options.paths?.botsDir ?? resolvedDefault.botsDir,
    primaryMemoryPath: options.paths?.primaryMemoryPath ?? resolvedDefault.primaryMemoryPath
  }

  let disposed = false
  let lastStatusSignature = ''
  let confirmStore: ConfirmStore = {}
  let overrideStore: TaskOverrideStore = {}
  let calendarStore: CalendarSyncStore = {}
  let settings: LedgerSettings = { autoSyncCalendar: false }
  let storesLoaded = false
  let storesLoadPromise: Promise<void> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined

  // Separate queues: fast local metadata mutations vs slow external `orca calendar` CLI calls.
  // Read-only `ledger.read` NEVER waits on `calendarSerial` so UI stays responsive during syncs.
  let metaQueue: Promise<unknown> = Promise.resolve()
  const metaSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = metaQueue.then(fn, fn)
    metaQueue = next.catch(() => undefined)
    return next
  }

  let calendarQueue: Promise<unknown> = Promise.resolve()
  const calendarSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = calendarQueue.then(fn, fn)
    calendarQueue = next.catch(() => undefined)
    return next
  }

  // Per-entry in-flight lock to prevent duplicate concurrent calendar pushes on double-click
  const inFlightCalendarIds = new Set<string>()

  async function ensureStoresLoaded(): Promise<void> {
    if (storesLoaded) return
    if (storesLoadPromise) return storesLoadPromise
    storesLoadPromise = (async () => {
      const [rawConfirm, rawOverride, rawCal, rawSettings] = await Promise.all([
        orca.storage.get(CONFIRM_STORE_KEY).catch(() => undefined),
        orca.storage.get(OVERRIDE_STORE_KEY).catch(() => undefined),
        orca.storage.get(CALENDAR_STORE_KEY).catch(() => undefined),
        orca.storage.get(SETTINGS_STORE_KEY).catch(() => undefined)
      ])
      confirmStore = sanitizeConfirmStore(rawConfirm)
      overrideStore = sanitizeOverrideStore(rawOverride)
      calendarStore = sanitizeCalendarStore(rawCal)
      settings = sanitizeLedgerSettings(rawSettings)
      storesLoaded = true
    })().finally(() => {
      storesLoadPromise = null
    })
    return storesLoadPromise
  }

  async function saveConfirmStore(next: ConfirmStore): Promise<void> {
    confirmStore = next
    storesLoaded = true
    await orca.storage.set(CONFIRM_STORE_KEY, next as unknown as JsonValue)
  }

  async function saveOverrideStore(next: TaskOverrideStore): Promise<void> {
    overrideStore = next
    storesLoaded = true
    await orca.storage.set(OVERRIDE_STORE_KEY, next as unknown as JsonValue)
  }

  async function saveCalendarStore(next: CalendarSyncStore): Promise<void> {
    calendarStore = next
    storesLoaded = true
    await orca.storage.set(CALENDAR_STORE_KEY, next as unknown as JsonValue)
  }

  async function saveSettings(next: LedgerSettings): Promise<void> {
    settings = next
    storesLoaded = true
    await orca.storage.set(SETTINGS_STORE_KEY, next as unknown as JsonValue)
  }

  async function updateStatusBar(
    todayActivePendingCount: number,
    todayPendingRatingCount: number
  ): Promise<void> {
    if (disposed) return
    const payload = formatStatusBarPayload(todayActivePendingCount, todayPendingRatingCount)
    const sig = `${payload.text}|${payload.tone}|${payload.tooltip}`
    if (sig === lastStatusSignature) return
    try {
      await orca.host.call('statusBar.update', payload)
      lastStatusSignature = sig
    } catch {
      /* Status bar updates are desktop-only; degrade gracefully if unavailable */
    }
  }

  async function collectForDate(targetDate: string, now: number): Promise<DailyLedgerSnapshot> {
    return collectDailyLedger({
      date: targetDate,
      now,
      paths,
      confirmStore,
      overrideStore,
      calendarStore,
      settings
    })
  }

  /**
   * When autoSyncCalendar is explicitly enabled by the user, only sync genuinely NEW
   * same-day active formal items created after enabling (never backfill historical tasks),
   * persisting each eventRef incrementally right after creation.
   */
  async function runAutoSyncIfEnabled(
    todaySnap: DailyLedgerSnapshot,
    now: number
  ): Promise<boolean> {
    if (!settings.autoSyncCalendar) return false
    const enabledAt = settings.autoSyncEnabledAt ?? now
    const knownSet = new Set(settings.autoSyncKnownIds ?? [])
    const candidates = todaySnap.confirmations
      .filter(
        (entry) =>
          entry.kind === 'item' &&
          ACTIVE_ITEM_STATUSES.has(entry.status) &&
          !entry.confirmed &&
          entry.date === todaySnap.today &&
          entry.timestamp >= enabledAt &&
          !knownSet.has(entry.id) &&
          !calendarStore[entry.id] &&
          !inFlightCalendarIds.has(entry.id)
      )
      .slice(0, MAX_BULK_CALENDAR_SYNC)
    if (candidates.length === 0) return false

    return calendarSerial(async () => {
      let changed = false
      for (const entry of candidates) {
        if (calendarStore[entry.id] || inFlightCalendarIds.has(entry.id)) continue
        inFlightCalendarIds.add(entry.id)
        try {
          const res = await syncEntryToCalendar(entry, calendarStore[entry.id], {
            exec: calendarExec,
            cliPath,
            now
          })
          // Incremental persistence right after each event creation/update
          await saveCalendarStore({ ...calendarStore, [entry.id]: res.record })
          knownSet.add(entry.id)
          await saveSettings({
            ...settings,
            autoSyncKnownIds: [...knownSet].slice(-2000)
          })
          changed = true
        } catch (err) {
          orca.log?.(
            `[daily-ledger] auto-sync failed for ${entry.id}: ${err instanceof Error ? err.message : String(err)}`
          )
        } finally {
          inFlightCalendarIds.delete(entry.id)
        }
      }
      return changed
    })
  }

  async function buildSnapshot(
    requestedDate?: string,
    allowAutoSync = true
  ): Promise<DailyLedgerSnapshot> {
    await ensureStoresLoaded()
    const now = clock()
    const today = formatLocalDate(now)
    const targetDate = requestedDate || today

    let todaySnap = await collectForDate(today, now)
    if (allowAutoSync && settings.autoSyncCalendar) {
      const synced = await runAutoSyncIfEnabled(todaySnap, now)
      if (synced) {
        todaySnap = await collectForDate(today, now)
      }
    }

    const snapshot = targetDate === today ? todaySnap : await collectForDate(targetDate, now)
    snapshot.todayActivePendingCount = todaySnap.activePendingCount
    snapshot.todayPendingRatingCount = todaySnap.pendingRatingCount
    snapshot.todayUnconfirmedCount = todaySnap.unconfirmedCount
    await updateStatusBar(todaySnap.activePendingCount, todaySnap.pendingRatingCount)
    return snapshot
  }

  async function syncTodayStatus(notifyPanels = false): Promise<DailyLedgerSnapshot | null> {
    if (disposed) return null
    const snap = await buildSnapshot(undefined, true)
    if (notifyPanels && !disposed) {
      orca.panels.post('ledger.updated', {
        at: snap.generatedAt,
        todayUnconfirmedCount: snap.todayUnconfirmedCount,
        todayActivePendingCount: snap.todayActivePendingCount,
        todayPendingRatingCount: snap.todayPendingRatingCount
      })
    }
    return snap
  }

  async function updateSyncedCalendarIfPresent(
    entryId: string,
    targetDate: string,
    now: number
  ): Promise<string | undefined> {
    const existing = calendarStore[entryId]
    if (!existing?.eventRef) return undefined
    return calendarSerial(async () => {
      const latest = calendarStore[entryId]
      if (!latest?.eventRef) return undefined
      const snap = await collectForDate(targetDate, now)
      const entry = snap.allEntries.find((e) => e.id === entryId)
      if (!entry) return undefined
      if (inFlightCalendarIds.has(entryId)) return undefined
      inFlightCalendarIds.add(entryId)
      try {
        const res = await syncEntryToCalendar(entry, latest, {
          exec: calendarExec,
          cliPath,
          now
        })
        if (res.action !== 'skipped') {
          await saveCalendarStore({ ...calendarStore, [entryId]: res.record })
        }
        return undefined
      } catch (err) {
        return err instanceof Error ? err.message : 'Google 日历更新失败'
      } finally {
        inFlightCalendarIds.delete(entryId)
      }
    })
  }

  // Strictly non-blocking read path: never queues behind slow `calendarSerial` subprocesses
  const readHandle = orca.panels.handle('ledger.read', async (input) => {
    return buildSnapshot(input?.date, true)
  })

  // Independent lightweight deliverable opener: NEVER queues behind `calendarSerial` or blocks `ledger.read`
  const openDeliverableHandle = orca.panels.handle(
    'ledger.openDeliverable',
    async (input): Promise<OpenDeliverableOutput> => {
      if (!input || !VALID_DELIVERABLE_KINDS.has(input.kind) || typeof input.target !== 'string') {
        throw makeParamError('invalid deliverable parameters')
      }
      const mode = input.mode === 'reveal' ? 'reveal' : 'open'
      try {
        return await safeOpenDeliverable(
          { kind: input.kind, target: input.target, mode },
          { exec: openExec, platform: openPlatform }
        )
      } catch (err) {
        return {
          ok: false,
          action: 'blocked',
          message: `打开失败：${err instanceof Error ? err.message : '未知错误'}`
        }
      }
    }
  )

  const toggleHandle = orca.panels.handle('ledger.toggleConfirm', async (input) => {
    return metaSerial<ToggleConfirmOutput>(async () => {
      if (!input || typeof input.entryId !== 'string' || !input.entryId.trim()) {
        throw makeParamError('invalid entryId')
      }
      const entryId = input.entryId.trim()
      const confirmed = Boolean(input.confirmed)
      let score: number | undefined
      if (input.score !== undefined && input.score !== null) {
        if (
          typeof input.score !== 'number' ||
          !Number.isInteger(input.score) ||
          input.score < 0 ||
          input.score > 100
        ) {
          throw makeParamError('score must be an integer between 0 and 100')
        }
        score = input.score
      }
      const comment =
        typeof input.comment === 'string' && input.comment.trim()
          ? input.comment.trim().slice(0, 300)
          : undefined

      await ensureStoresLoaded()
      const now = clock()
      const current = { ...confirmStore }
      const targetDate =
        typeof input.date === 'string' && isValidDateKey(input.date)
          ? input.date
          : formatLocalDate(now)

      if (confirmed) {
        current[entryId] = {
          confirmedAt: now,
          date: targetDate,
          ...(score !== undefined ? { score } : {}),
          ...(comment ? { comment } : {})
        }
      } else {
        delete current[entryId]
      }
      await saveConfirmStore(current)

      const calendarWarning = await updateSyncedCalendarIfPresent(entryId, targetDate, now)

      const snapshot = await buildSnapshot(targetDate, false)
      if (!disposed) {
        orca.panels.post('ledger.updated', {
          at: now,
          todayUnconfirmedCount: snapshot.todayUnconfirmedCount,
          todayActivePendingCount: snapshot.todayActivePendingCount,
          todayPendingRatingCount: snapshot.todayPendingRatingCount
        })
      }

      return {
        ok: true,
        entryId,
        confirmed,
        ...(score !== undefined ? { score } : {}),
        ...(comment ? { comment } : {}),
        ...(calendarWarning ? { calendarWarning } : {}),
        unconfirmedCount: snapshot.unconfirmedCount,
        todayUnconfirmedCount: snapshot.todayUnconfirmedCount,
        snapshot
      }
    })
  })

  const updateMetaHandle = orca.panels.handle('ledger.updateTaskMeta', async (input) => {
    return metaSerial<UpdateTaskMetaOutput>(async () => {
      if (!input || typeof input.entryId !== 'string' || !input.entryId.trim()) {
        throw makeParamError('invalid entryId')
      }
      const entryId = input.entryId.trim()
      if (input.deadlineIso !== undefined && input.deadlineIso !== null) {
        if (
          typeof input.deadlineIso !== 'string' ||
          parseShanghaiDateTime(input.deadlineIso) === null
        ) {
          throw makeParamError('deadlineIso must be YYYY-MM-DDTHH:mm in Asia/Shanghai')
        }
      }
      if (input.difficulty !== undefined && input.difficulty !== null) {
        if (!VALID_DIFFICULTIES.has(input.difficulty)) {
          throw makeParamError('difficulty must be simple, medium, or complex')
        }
      }

      await ensureStoresLoaded()
      const now = clock()
      const targetDate = input.date || formatLocalDate(now)
      const nextOverrides = { ...overrideStore }
      const existing = nextOverrides[entryId] ?? { updatedAt: now }
      const updated = { ...existing, updatedAt: now }

      if (input.deadlineIso === null) {
        delete updated.deadlineIso
      } else if (typeof input.deadlineIso === 'string') {
        updated.deadlineIso = input.deadlineIso.trim()
      }

      if (input.difficulty === null) {
        delete updated.difficulty
      } else if (typeof input.difficulty === 'string') {
        updated.difficulty = input.difficulty
      }

      if (!updated.deadlineIso && !updated.difficulty) {
        delete nextOverrides[entryId]
      } else {
        nextOverrides[entryId] = updated
      }
      await saveOverrideStore(nextOverrides)

      const calendarWarning = await updateSyncedCalendarIfPresent(entryId, targetDate, now)

      const snapshot = await buildSnapshot(targetDate, false)
      if (!disposed) {
        orca.panels.post('ledger.updated', {
          at: now,
          todayUnconfirmedCount: snapshot.todayUnconfirmedCount,
          todayActivePendingCount: snapshot.todayActivePendingCount,
          todayPendingRatingCount: snapshot.todayPendingRatingCount
        })
      }

      return {
        ok: true,
        entryId,
        ...(calendarWarning ? { calendarWarning } : {}),
        snapshot
      }
    })
  })

  // Dedicated `calendarSerial` queue + per-task concurrency guard + incremental persistence per event
  const syncCalendarHandle = orca.panels.handle('ledger.syncCalendar', async (input) => {
    const mode = input?.mode ?? (input?.entryId ? 'single' : 'day_unsynced')
    const singleId = mode === 'single' ? input?.entryId?.trim() || '' : ''
    if (mode === 'single' && singleId && inFlightCalendarIds.has(singleId)) {
      const snapshot = await buildSnapshot(input?.date, false)
      return {
        ok: true,
        created: 0,
        updated: 0,
        skipped: 1,
        failed: 0,
        errors: [],
        snapshot
      }
    }

    return calendarSerial<SyncCalendarOutput>(async () => {
      await ensureStoresLoaded()
      const now = clock()
      const targetDate = input?.date || formatLocalDate(now)
      const snapBefore = await collectForDate(targetDate, now)

      let targets =
        mode === 'single'
          ? snapBefore.allEntries.filter((e) => e.id === singleId)
          : snapBefore.confirmations.filter((e) =>
              isBulkCalendarSyncCandidate(e, snapBefore.date)
            )

      if (mode === 'day_unsynced' && Array.isArray(input?.entryIds) && input.entryIds.length > 0) {
        const allowed = new Set(input.entryIds)
        targets = targets.filter((e) => allowed.has(e.id))
      }

      if (mode === 'day_unsynced' && targets.length > MAX_BULK_CALENDAR_SYNC) {
        targets = targets.slice(0, MAX_BULK_CALENDAR_SYNC)
      }

      if (mode === 'single' && targets.length === 0) {
        throw makeParamError('target entry not found')
      }

      let created = 0
      let updated = 0
      let skipped = 0
      let failed = 0
      const errors: string[] = []

      for (const entry of targets) {
        if (inFlightCalendarIds.has(entry.id)) {
          skipped++
          continue
        }
        inFlightCalendarIds.add(entry.id)
        try {
          const res = await syncEntryToCalendar(entry, calendarStore[entry.id], {
            exec: calendarExec,
            cliPath,
            now
          })
          if (res.action === 'created') {
            created++
            // Persist IMMEDIATELY after every single created event to avoid duplicates on crash/cancel
            await saveCalendarStore({ ...calendarStore, [entry.id]: res.record })
          } else if (res.action === 'updated') {
            updated++
            await saveCalendarStore({ ...calendarStore, [entry.id]: res.record })
          } else {
            skipped++
          }
        } catch (err) {
          failed++
          errors.push(
            `${entry.title.slice(0, 24)}：${err instanceof Error ? err.message : '同步失败'}`
          )
        } finally {
          inFlightCalendarIds.delete(entry.id)
        }
      }

      const snapshot = await buildSnapshot(targetDate, false)
      if (!disposed) {
        orca.panels.post('ledger.updated', {
          at: now,
          todayUnconfirmedCount: snapshot.todayUnconfirmedCount,
          todayActivePendingCount: snapshot.todayActivePendingCount,
          todayPendingRatingCount: snapshot.todayPendingRatingCount
        })
      }

      return {
        ok: failed === 0,
        created,
        updated,
        skipped,
        failed,
        errors,
        snapshot
      }
    })
  })

  const updateSettingsHandle = orca.panels.handle('ledger.updateSettings', async (input) => {
    return metaSerial<UpdateSettingsOutput>(async () => {
      await ensureStoresLoaded()
      const now = clock()
      const today = formatLocalDate(now)
      const targetDate = input?.date || today
      const enable = Boolean(input?.autoSyncCalendar)

      if (enable && !settings.autoSyncCalendar) {
        const todaySnap = await collectForDate(today, now)
        const existingIds = todaySnap.allEntries.map((e) => e.id)
        await saveSettings({
          autoSyncCalendar: true,
          autoSyncEnabledAt: now,
          autoSyncKnownIds: existingIds.slice(-2000)
        })
      } else if (!enable) {
        await saveSettings({
          ...settings,
          autoSyncCalendar: false
        })
      }

      const snapshot = await buildSnapshot(targetDate, false)
      return {
        ok: true,
        autoSyncCalendar: settings.autoSyncCalendar,
        snapshot
      }
    })
  })

  const refreshCmd = orca.commands.register('refresh', async () => {
    const snap = await syncTodayStatus(true)
    const active = snap?.todayActivePendingCount ?? 0
    const pendingRating = snap?.todayPendingRatingCount ?? 0
    if (active > 0) {
      return `每日决策战报已刷新 · 今日待处理 ${active} 项（待评价 ${pendingRating} 项）`
    }
    if (pendingRating > 0) {
      return `每日决策战报已刷新 · 待办清零，待评价 ${pendingRating} 项`
    }
    return '每日决策战报已刷新 · 今日已清零'
  })

  const watchedStoreKeys = new Set([
    CONFIRM_STORE_KEY,
    OVERRIDE_STORE_KEY,
    CALENDAR_STORE_KEY,
    SETTINGS_STORE_KEY
  ])

  const storageSub = orca.storage.onDidChange?.(({ key }) => {
    if (disposed || !watchedStoreKeys.has(key)) return
    storesLoaded = false
    void syncTodayStatus(true)
  })

  const watchedPaths = [
    paths.sessionDbPath,
    `${paths.sessionDbPath}-wal`,
    paths.itemsDbPath,
    `${paths.itemsDbPath}-wal`,
    paths.orchestrationDbPath,
    `${paths.orchestrationDbPath}-wal`,
    paths.primaryMemoryPath
  ]

  const onFileChanged = () => {
    if (disposed || debounceTimer) return
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void syncTodayStatus(true)
    }, 600)
  }

  if (shouldWatch) {
    for (const filePath of watchedPaths) {
      try {
        watchFile(filePath, { interval: WATCH_INTERVAL_MS, persistent: false }, onFileChanged)
      } catch {
        /* File watching is best-effort */
      }
    }
  }

  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      void syncTodayStatus(false)
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  // Initial background status bar sync
  void syncTodayStatus(false)

  return async () => {
    disposed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearInterval(pollTimer)
    if (shouldWatch) {
      for (const filePath of watchedPaths) {
        try {
          unwatchFile(filePath, onFileChanged)
        } catch {
          /* ignore */
        }
      }
    }
    readHandle.dispose()
    openDeliverableHandle.dispose()
    toggleHandle.dispose()
    updateMetaHandle.dispose()
    syncCalendarHandle.dispose()
    updateSettingsHandle.dispose()
    refreshCmd.dispose()
    storageSub?.dispose()
    await Promise.all([metaQueue.catch(() => undefined), calendarQueue.catch(() => undefined)])
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeStop) {
    void activeStop()
    activeStop = null
  }
  activeStop = startWorker(orca)
}

export async function deactivate(): Promise<void> {
  if (activeStop) {
    const stop = activeStop
    activeStop = null
    await stop()
  }
}
