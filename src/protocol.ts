export type Channel = 'pc' | 'wx' | 'mb'

export type DifficultyLevel = 'simple' | 'medium' | 'complex'
export type DifficultySource = 'auto' | 'manual'
export type DeadlineSource = 'explicit' | 'estimated' | 'manual'

export type TaskDifficulty = {
  level: DifficultyLevel
  label: string
  icon: string
  estimate: string
  reason: string
  source: DifficultySource
}

export type TaskDeadline = {
  iso: string
  timestamp: number
  display: string
  source: DeadlineSource
  sourceLabel: string
  matchedPhrase?: string
  overdue: boolean
}

export type TaskProgress = {
  percent: number
  remainingPercent: number
  stageLabel: string
  etaText: string
  etaClock?: string
  isWaitingExternal?: boolean
  isClosing?: boolean
  isEstimate: boolean
}

export type DeliverableKind = 'website' | 'html' | 'doc' | 'image' | 'folder'

export type DeliverableItem = {
  id: string
  kind: DeliverableKind
  label: string
  target: string
  exists: boolean
  isReference?: boolean
  source?: string
}

export type CalendarSyncRecord = {
  eventRef: string
  syncedDeadline: string
  syncedTitle: string
  syncedBody?: string
  syncedAt: number
}

export type TaskCalendarStatus = {
  synced: boolean
  stale: boolean
  eventRef?: string
  syncedDeadline?: string
  syncedTitle?: string
  syncedAt?: number
}

export type HourlyPoint = {
  hour: string
  pc: number
  wx: number
  mb: number
  total: number
}

export type BotWorkload = {
  botId: string
  name: string
  count: number
  done: number
  needsYou: number
  active: number
  canceled: number
}

export type BotSatisfaction = {
  botId: string
  botName: string
  ratedCount: number
  averageScore: number
}

export type LowScoreItem = {
  id: string
  title: string
  botId: string
  botName: string
  score: number
  comment: string
  timeStr: string
  itemNumber?: number
}

export type SatisfactionStats = {
  ratedCount: number
  averageScore: number | null
  highScoreCount: number
  lowScoreCount: number
  byBot: BotSatisfaction[]
  lowScoreItems: LowScoreItem[]
}

export type RuleItem = {
  id: string
  date: string
  tag: string
  text: string
  source: string
}

export type DecisionEvent = {
  id: string
  itemUid: string
  itemNumber: number
  itemTitle: string
  botId: string
  botName: string
  kind: 'owner_action' | 'needs_you'
  eventKind: string
  label: string
  note: string
  createdAt: number
  timeStr: string
}

export type TimelineMessage = {
  id: string
  channel: Channel
  channelLabel: string
  timestamp: number
  timeStr: string
  sessionId: string
  sessionTitle: string
  summary: string
}

export type ConfirmEntryKind = 'item' | 'wx_directive' | 'pc_command' | 'mb_command'

export type ConfirmEntry = {
  id: string
  kind: ConfirmEntryKind
  isCommand: boolean
  isUnfiledLead?: boolean
  isSubItem?: boolean
  parentItemNumber?: number
  subItemCount?: number
  isBotEcho?: boolean
  title: string
  rawText?: string
  sessionId?: string
  sessionTitle?: string
  channel: Channel | 'unknown'
  channelLabel: string
  botId: string
  botName: string
  status: string
  statusLabel: string
  finished: boolean
  date: string
  crossDay: boolean
  itemNumber?: number
  timestamp: number
  timeStr: string
  closedAt?: number
  closedTimeStr?: string
  updatedTimeStr?: string
  confirmed: boolean
  confirmedAt?: number
  confirmedDate?: string
  score?: number
  comment?: string
  difficulty: TaskDifficulty
  deadline: TaskDeadline
  progress?: TaskProgress
  deliverables?: DeliverableItem[]
  latestSummary?: string
  calendarSync?: TaskCalendarStatus
}

export type ConfirmRecord = {
  confirmedAt: number
  date: string
  score?: number
  comment?: string
}

export type ConfirmStore = Record<string, ConfirmRecord>

export type TaskOverrideRecord = {
  deadlineIso?: string
  difficulty?: DifficultyLevel
  updatedAt: number
}

export type TaskOverrideStore = Record<string, TaskOverrideRecord>

export type CalendarSyncStore = Record<string, CalendarSyncRecord>

export type LedgerSettings = {
  autoSyncCalendar: boolean
  autoSyncEnabledAt?: number
  autoSyncKnownIds?: string[]
}

export type DailyLedgerSnapshot = {
  date: string
  today: string
  generatedAt: number
  availableDates: string[]
  warnings: string[]
  kpi: {
    ownerMessages: {
      total: number
      pc: number
      wx: number
      mb: number
      wxAttachments: number
      distinctSessions: number
    }
    tasks: {
      total: number
      done: number
      needsYou: number
      active: number
      canceled: number
      completionPct: number
    }
    decisions: {
      total: number
      ownerActions: number
      needsYouEvents: number
      rules: number
    }
    background: {
      total: number
      botMail: number
      worker: number
    }
    funnel: {
      rawWakeups: number
      ownerMessages: number
      tasks: number
      decisions: number
    }
  }
  satisfaction: SatisfactionStats
  settings: {
    autoSyncCalendar: boolean
  }
  hourly: HourlyPoint[]
  hourlySummary: string
  botWorkload: BotWorkload[]
  rules: RuleItem[]
  decisionEvents: DecisionEvent[]
  timeline: TimelineMessage[]
  /** Focused task list (formal Orca items + small number of genuine unfiled leads). */
  confirmations: ConfirmEntry[]
  /** Complete stream including all 3-channel chat turns (for "全部三端对话"). */
  allEntries: ConfirmEntry[]
  /** Truly unfinished active tasks (!finished) in confirmations. */
  activePendingCount: number
  /** Archived/done tasks awaiting owner rating (finished && !confirmed) in confirmations. */
  pendingRatingCount: number
  todayActivePendingCount: number
  todayPendingRatingCount: number
  unconfirmedCount: number
  todayUnconfirmedCount: number
  primaryMemorySource?: string
}

export type LedgerReadInput = {
  date?: string
  refresh?: boolean
}

export type ToggleConfirmInput = {
  entryId: string
  confirmed: boolean
  date?: string
  score?: number
  comment?: string
}

export type ToggleConfirmOutput = {
  ok: boolean
  entryId: string
  confirmed: boolean
  score?: number
  comment?: string
  calendarWarning?: string
  unconfirmedCount: number
  todayUnconfirmedCount: number
  snapshot: DailyLedgerSnapshot
}

export type UpdateTaskMetaInput = {
  entryId: string
  date?: string
  deadlineIso?: string | null
  difficulty?: DifficultyLevel | null
}

export type UpdateTaskMetaOutput = {
  ok: boolean
  entryId: string
  calendarWarning?: string
  snapshot: DailyLedgerSnapshot
}

export type SyncCalendarInput = {
  entryId?: string
  entryIds?: string[]
  mode?: 'single' | 'day_unsynced'
  date?: string
}

export type SyncCalendarOutput = {
  ok: boolean
  created: number
  updated: number
  skipped: number
  failed: number
  errors: string[]
  snapshot: DailyLedgerSnapshot
}

export type UpdateSettingsInput = {
  autoSyncCalendar: boolean
  date?: string
}

export type UpdateSettingsOutput = {
  ok: boolean
  autoSyncCalendar: boolean
  snapshot: DailyLedgerSnapshot
}

export type OpenDeliverableInput = {
  kind: DeliverableKind
  target: string
  mode?: 'open' | 'reveal'
}

export type OpenDeliverableOutput = {
  ok: boolean
  action: 'opened' | 'revealed' | 'blocked'
  downgradedToReveal?: boolean
  missing?: boolean
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'ledger.read': { input?: LedgerReadInput; output: DailyLedgerSnapshot }
    'ledger.toggleConfirm': { input: ToggleConfirmInput; output: ToggleConfirmOutput }
    'ledger.updateTaskMeta': { input: UpdateTaskMetaInput; output: UpdateTaskMetaOutput }
    'ledger.syncCalendar': { input: SyncCalendarInput; output: SyncCalendarOutput }
    'ledger.updateSettings': { input: UpdateSettingsInput; output: UpdateSettingsOutput }
    'ledger.openDeliverable': { input: OpenDeliverableInput; output: OpenDeliverableOutput }
  }
  interface PluginPanelEvents {
    'ledger.updated': {
      at: number
      todayUnconfirmedCount: number
      todayActivePendingCount?: number
      todayPendingRatingCount?: number
    }
  }
}
