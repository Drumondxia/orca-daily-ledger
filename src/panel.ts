import { isBulkCalendarSyncCandidate, MAX_BULK_CALENDAR_SYNC } from './analyzer.ts'
import type {
  Channel,
  ConfirmEntry,
  DailyLedgerSnapshot,
  DeliverableItem,
  DeliverableKind,
  DifficultyLevel
} from './protocol.ts'

type TabId = 'tasks' | 'overview' | 'decisions'
type StreamMode = 'tasks' | 'all_chat'
type StatusFilter = 'active' | 'pending_rating' | 'rated' | 'all'
type ChannelFilter = 'all' | Channel

const QUICK_SCORES = [100, 90, 80, 60, 50] as const
const TOP_DELIVERABLES_LIMIT = 6

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function cssVar(name: string, fallback: string): string {
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return val || fallback
}

function formatClockTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

let snapshot: DailyLedgerSnapshot | null = null
let selectedDate = ''
let activeTab: TabId = 'tasks'
let streamMode: StreamMode = 'tasks'
let showSubItems = false
let statusFilter: StatusFilter = 'all'
let channelFilter: ChannelFilter = 'all'
let loadSeq = 0
let busyIds = new Set<string>()
let batchSyncing = false

// Active inline editor / confirmation / details drawer state
let ratingEntryId: string | null = null
let ratingDraftScore = 90
let ratingDraftComment = ''
let editingDeadlineId: string | null = null
let editingDeadlineDraft = ''
let editingDifficultyId: string | null = null
let viewingDetailsId: string | null = null
const expandedDeliverablesIds = new Set<string>()
let confirmBulkSyncOpen = false
let pendingRefresh = false
let toastTimer: ReturnType<typeof setTimeout> | undefined
let resizeTimer: ReturnType<typeof setTimeout> | undefined

function resetDrawers(): void {
  ratingEntryId = null
  ratingDraftComment = ''
  editingDeadlineId = null
  editingDeadlineDraft = ''
  editingDifficultyId = null
  viewingDetailsId = null
  expandedDeliverablesIds.clear()
  confirmBulkSyncOpen = false
}

function isUserEditingOrDrawerOpen(): boolean {
  if (
    ratingEntryId ||
    editingDeadlineId ||
    editingDifficultyId ||
    viewingDetailsId ||
    confirmBulkSyncOpen
  ) {
    return true
  }
  const active = document.activeElement as HTMLElement | null
  if (!active) return false
  const tag = active.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
    return true
  }
  return false
}

function updatePendingRefreshIndicator(): void {
  const pill = $('pendingRefreshPill')
  if (!pill) return
  pill.hidden = !pendingRefresh
}

function flushPendingRefreshIfIdle(): void {
  if (!pendingRefresh || isUserEditingOrDrawerOpen()) return
  pendingRefresh = false
  updatePendingRefreshIndicator()
  void loadLedger(selectedDate || undefined, false)
}

function showToast(message: string, tone: 'info' | 'ok' | 'warn' = 'info'): void {
  const box = $('actionToast')
  box.hidden = false
  box.className = `toast-box${tone === 'ok' ? ' ok' : tone === 'warn' ? ' warn' : ''}`
  box.textContent = message
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    box.hidden = true
  }, 5500)
}

function statusBadgeClass(entry: ConfirmEntry): string {
  if (entry.confirmed) return 'badge-done'
  if (entry.isUnfiledLead) return 'badge-lead'
  if (!entry.isCommand && entry.kind !== 'item') return 'badge-ack'
  if (entry.status === 'needs_you') return 'badge-need'
  if (entry.status === 'done' || entry.status === 'canceled') return 'badge-sub'
  if (entry.kind === 'wx_directive') return 'badge-wx'
  if (entry.kind === 'mb_command') return 'badge-mb'
  return 'badge-wait'
}

function statusBadgeLabel(entry: ConfirmEntry): string {
  if (entry.confirmed) return '已评价'
  if (entry.status === 'done') return '已完工·待评'
  if (entry.status === 'canceled') return '已取消'
  if (entry.isUnfiledLead) return '未立项线索'
  return entry.statusLabel
}

function channelBadgeClass(channel: Channel | 'unknown'): string {
  if (channel === 'pc') return 'badge-pc'
  if (channel === 'wx') return 'badge-wx'
  if (channel === 'mb') return 'badge-mb'
  return 'badge-wait'
}

function scoreToneClass(score: number): string {
  if (score >= 80) return 'score-high'
  if (score > 70) return 'score-mid'
  return 'score-low'
}

function isInProgressItem(item: ConfirmEntry): boolean {
  return (
    !item.confirmed &&
    item.kind === 'item' &&
    (item.status === 'working' || item.status === 'waiting' || item.status === 'planned')
  )
}

function shouldShowProgressBox(item: ConfirmEntry): boolean {
  return (
    !item.confirmed &&
    item.kind === 'item' &&
    Boolean(item.progress) &&
    (item.status === 'working' ||
      item.status === 'waiting' ||
      item.status === 'planned' ||
      item.status === 'needs_you')
  )
}

function deliverableKindIcon(kind: DeliverableKind): string {
  if (kind === 'website') return '🌐'
  if (kind === 'html') return '📊'
  if (kind === 'doc') return '📄'
  if (kind === 'image') return '🖼️'
  return '📁'
}

function directDeliverableLabel(dlv: DeliverableItem): string {
  if (dlv.kind === 'website') return dlv.isReference ? '🌐 打开参考' : '🌐 打开网站'
  if (dlv.kind === 'html') return '📊 打开报告'
  if (dlv.kind === 'doc') return '📄 看成果'
  if (dlv.kind === 'image') return '🖼️ 看图'
  return '📁 开目录'
}

function getBulkCalendarTargets(data: DailyLedgerSnapshot): ConfirmEntry[] {
  return data.confirmations
    .filter((e) => isBulkCalendarSyncCandidate(e, data.date))
    .slice(0, MAX_BULK_CALENDAR_SYNC)
}

function renderHeader(data: DailyLedgerSnapshot): void {
  const isToday = data.date === data.today
  const subText = `${isToday ? '今日实时' : '历史回溯'} · 北京时间 Asia/Shanghai · 刷新于 ${formatClockTime(data.generatedAt)}`
  const titleEl = $('pageTitle')
  titleEl.textContent = `${data.date} 决策战报`
  titleEl.title = subText
  $('pageSub').textContent = subText

  const pill = $('todayPill')
  const viewActive = data.activePendingCount
  const viewRating = data.pendingRatingCount
  const prefix = isToday ? '今日实时 · ' : '当日'
  if (viewActive > 0 && viewRating > 0) {
    pill.textContent = `${prefix}推进中 ${viewActive} · 待评 ${viewRating}`
    pill.className = 'status-pill warn'
  } else if (viewActive > 0) {
    pill.textContent = `${prefix}推进中 ${viewActive}`
    pill.className = 'status-pill warn'
  } else if (viewRating > 0) {
    pill.textContent = `${prefix}待评 ${viewRating}`
    pill.className = 'status-pill'
  } else {
    pill.textContent = isToday ? '今日已清零' : '当日已清零'
    pill.className = 'status-pill ok'
  }
  pill.title = isToday
    ? `今日实时：推进中 ${data.todayActivePendingCount} 项，待评价 ${data.todayPendingRatingCount} 项`
    : `当前视图（${data.date}）：推进中 ${viewActive} 项，待评价 ${viewRating} 项；今日实时：推进中 ${data.todayActivePendingCount} · 待评 ${data.todayPendingRatingCount}`

  $('tabTasksCount').textContent = String(data.activePendingCount)
  updatePendingRefreshIndicator()

  const select = $<HTMLSelectElement>('dateSelect')
  const optionsHtml = data.availableDates
    .map((d) => {
      const label = d === data.today ? `${d} (今日)` : d
      return `<option value="${esc(d)}"${d === data.date ? ' selected' : ''}>${esc(label)}</option>`
    })
    .join('')
  if (select.innerHTML !== optionsHtml) {
    select.innerHTML = optionsHtml
  }
  select.value = data.date

  const idx = data.availableDates.indexOf(data.date)
  $<HTMLButtonElement>('prevDayBtn').disabled = idx < 0 || idx >= data.availableDates.length - 1
  $<HTMLButtonElement>('nextDayBtn').disabled = idx <= 0
  $('todayBtn').hidden = isToday

  const warnBox = $('warningBox')
  if (data.warnings.length > 0) {
    warnBox.hidden = false
    warnBox.textContent = `降级提示：${data.warnings.join('；')}`
  } else {
    warnBox.hidden = true
    warnBox.textContent = ''
  }
}

function renderCompactKpis(data: DailyLedgerSnapshot): void {
  const primaryList = data.confirmations.filter((e) => !e.isSubItem)
  const activeCount = data.activePendingCount
  const pendingRatingCount = data.pendingRatingCount
  const ratedCount = primaryList.filter((e) => e.confirmed).length
  const overdueActive = primaryList.filter((e) => !e.finished && e.deadline.overdue).length

  const pendingSubText =
    overdueActive > 0
      ? `含 ${overdueActive} 项超期 · 待评 ${pendingRatingCount} · 已评 ${ratedCount}`
      : `待评价 ${pendingRatingCount} · 已评价 ${ratedCount}`
  $('kpiPendingVal').textContent = String(activeCount)
  $('kpiPendingSub').textContent = pendingSubText
  $('kpiPendingCell').title = `推进中/待办 ${activeCount} 项（${pendingSubText}）`

  const sat = data.satisfaction
  const satValEl = $('kpiSatVal')
  if (sat.averageScore !== null) {
    satValEl.innerHTML = `${esc(String(sat.averageScore))}<span class="kpi-unit">分</span>`
    satValEl.style.color =
      sat.averageScore >= 80
        ? 'var(--dl-c2)'
        : sat.averageScore > 70
          ? 'var(--dl-c3)'
          : 'var(--dl-c5)'
    const satSub =
      `已评 ${sat.ratedCount} 件` +
      (sat.lowScoreCount > 0 ? ` · ${sat.lowScoreCount} 项待改` : ' · 表现稳健')
    $('kpiSatSub').textContent = satSub
    $('kpiSatCell').title = `平均满意度 ${sat.averageScore} 分（${satSub}）`
  } else {
    satValEl.textContent = '--'
    satValEl.style.color = ''
    $('kpiSatSub').textContent = '已评 0 件 · 点「✓ 完成」打分'
    $('kpiSatCell').title = '暂无评分，点击卡片「✓ 完成」即可打分'
  }

  const { ownerMessages, decisions } = data.kpi
  const attachSuffix = ownerMessages.wxAttachments > 0 ? ` (+${ownerMessages.wxAttachments}图)` : ''
  const ownerSub = `电脑 ${ownerMessages.pc} · 微信 ${ownerMessages.wx} · 手机 ${ownerMessages.mb}${attachSuffix}`
  $('kpiOwnerVal').textContent = String(ownerMessages.total)
  $('kpiOwnerSub').textContent = ownerSub
  $('kpiOwnerCell').title = `三端亲自对话 ${ownerMessages.total} 条（${ownerSub}）`

  const decSub = `拍板 ${decisions.ownerActions} · 卡点 ${decisions.needsYouEvents} · 铁律 ${decisions.rules}`
  $('kpiDecisionVal').textContent = String(decisions.total)
  $('kpiDecisionSub').textContent = decSub
  $('kpiDecisionCell').title = `决策与铁律 ${decisions.total} 条（${decSub}）`
}

function renderBulkConfirmBar(data: DailyLedgerSnapshot, bulkTargets: ConfirmEntry[]): void {
  const bar = $('bulkConfirmBar')
  if (!confirmBulkSyncOpen) {
    bar.hidden = true
    bar.innerHTML = ''
    return
  }

  if (bulkTargets.length === 0) {
    bar.hidden = false
    bar.innerHTML = `
      <div class="bulk-confirm-head">当日无待推送的未完结正式事项单</div>
      <div class="bulk-confirm-actions">
        <button type="button" class="card-btn" id="cancelBulkSyncBtn">关闭</button>
      </div>
    `
    return
  }

  const createCount = bulkTargets.filter((e) => !e.calendarSync?.synced).length
  const updateCount = bulkTargets.length - createCount
  const totalEligible = data.confirmations.filter((e) =>
    isBulkCalendarSyncCandidate(e, data.date)
  ).length
  const capHint =
    totalEligible > MAX_BULK_CALENDAR_SYNC
      ? `（共 ${totalEligible} 条，本次按安全上限仅推前 ${MAX_BULK_CALENDAR_SYNC} 条）`
      : ''

  const listItems = bulkTargets
    .map((e) => {
      const tag = e.calendarSync?.synced ? '[更新]' : '[新建]'
      const num = e.itemNumber ? `#${e.itemNumber} ` : ''
      return `<li><strong>${tag}</strong> ${esc(num + e.title)} <span class="time-chip">(${esc(e.deadline.display)})</span></li>`
    })
    .join('')

  bar.hidden = false
  bar.innerHTML = `
    <div class="bulk-confirm-head">确认推送至 Google 日历（Asia/Shanghai）：新建 ${createCount} 条 · 更新 ${updateCount} 条${esc(capHint)}</div>
    <ul class="bulk-confirm-list">${listItems}</ul>
    <div class="bulk-confirm-actions">
      <button type="button" class="primary-btn" id="confirmBulkSyncBtn" ${batchSyncing ? 'disabled' : ''}>${batchSyncing ? '推送中…' : `确认推送 (${bulkTargets.length})`}</button>
      <button type="button" class="card-btn" id="cancelBulkSyncBtn" ${batchSyncing ? 'disabled' : ''}>取消</button>
    </div>
  `
}

function renderTasksTab(data: DailyLedgerSnapshot): void {
  const primaryList = data.confirmations.filter((e) => !e.isSubItem)
  const subItemsCount = data.confirmations.length - primaryList.length
  const primaryTasksCount = primaryList.length
  const primaryActiveCount = primaryList.filter((e) => !e.finished).length
  const primaryPendingRatingCount = primaryList.filter((e) => e.finished && !e.confirmed).length
  const primaryRatedCount = primaryList.filter((e) => e.confirmed).length
  const includingSubs = streamMode === 'tasks' && showSubItems && subItemsCount > 0

  const baseList =
    streamMode === 'tasks'
      ? showSubItems
        ? data.confirmations
        : primaryList
      : data.allEntries

  const activeCount = baseList.filter((e) => !e.finished).length
  const pendingRatingCount = baseList.filter((e) => e.finished && !e.confirmed).length
  const ratedCount = baseList.filter((e) => e.confirmed).length
  const totalCount = baseList.length

  document.querySelectorAll<HTMLButtonElement>('#streamModeSwitch .seg-btn').forEach((btn) => {
    const mode = btn.dataset.mode as StreamMode
    btn.classList.toggle('active', mode === streamMode)
    if (mode === 'tasks') btn.textContent = `今日任务 (${showSubItems ? data.confirmations.length : primaryTasksCount})`
    if (mode === 'all_chat') btn.textContent = `全部三端对话 (${data.allEntries.length})`
  })

  const subToggleBtn = $<HTMLButtonElement>('toggleSubItemsBtn')
  if (streamMode === 'tasks' && subItemsCount > 0) {
    subToggleBtn.hidden = false
    subToggleBtn.classList.toggle('active', showSubItems)
    subToggleBtn.textContent = showSubItems
      ? `已含子单 (${subItemsCount})`
      : `+ 专职子单 (${subItemsCount})`
  } else {
    subToggleBtn.hidden = true
  }

  document.querySelectorAll<HTMLButtonElement>('#statusFilters .pill-btn').forEach((btn) => {
    const sf = btn.dataset.sfilter as StatusFilter
    btn.classList.toggle('active', sf === statusFilter)
    if (sf === 'active') {
      btn.textContent = includingSubs
        ? `推进中/待办 (${activeCount} · 主单 ${primaryActiveCount})`
        : `推进中/待办 (${activeCount})`
    }
    if (sf === 'pending_rating') {
      btn.textContent = includingSubs
        ? `已完工·待评价 (${pendingRatingCount} · 主单 ${primaryPendingRatingCount})`
        : `已完工·待评价 (${pendingRatingCount})`
    }
    if (sf === 'rated') {
      btn.textContent = includingSubs
        ? `已评价 (${ratedCount} · 主单 ${primaryRatedCount})`
        : `已评价 (${ratedCount})`
    }
    if (sf === 'all') {
      btn.textContent = includingSubs ? `全部 (${totalCount} · 含子单)` : `全部 (${totalCount})`
    }
  })

  const bulkTargets = getBulkCalendarTargets(data)
  $('unsyncedCountBadge').textContent = String(bulkTargets.length)
  const syncDayBtn = $<HTMLButtonElement>('syncDayCalBtn')
  syncDayBtn.disabled = batchSyncing || bulkTargets.length === 0

  const autoSyncToggle = $<HTMLInputElement>('autoSyncToggle')
  autoSyncToggle.checked = Boolean(data.settings.autoSyncCalendar)

  renderBulkConfirmBar(data, bulkTargets)

  const filtered = baseList.filter((entry) => {
    if (statusFilter === 'active') return !entry.finished
    if (statusFilter === 'pending_rating') return entry.finished && !entry.confirmed
    if (statusFilter === 'rated') return entry.confirmed
    return true
  })

  const overdueCount = filtered.filter((e) => !e.finished && e.deadline.overdue).length
  const summaryEl = $('tasksSummaryText')
  const metaBar = summaryEl.closest('.tasks-meta-bar')
  if (metaBar) {
    metaBar.classList.toggle('is-sub-scope', includingSubs)
  }
  summaryEl.textContent = includingSubs
    ? `显示 ${filtered.length} 项（含专职子单 · 顶栏仅计主单：推进中 ${primaryActiveCount} · 待评 ${primaryPendingRatingCount}）`
    : `显示 ${filtered.length} 项（推进中 ${activeCount} · 待评价 ${pendingRatingCount} · 已评价 ${ratedCount}` +
      (overdueCount > 0 ? ` · 超期 ${overdueCount}` : '') +
      '）'

  const listEl = $('taskList')
  if (filtered.length === 0) {
    listEl.innerHTML =
      statusFilter === 'active' && totalCount > 0
        ? '<div class="empty-state">当日推进中/待办已全部清零！可切换「已完工·待评价」或「已评价」复盘</div>'
        : '<div class="empty-state">当前筛选条件下暂无事项记录</div>'
    return
  }

  listEl.innerHTML = filtered.map((item) => renderTaskCardHtml(item)).join('')
}

function renderTaskCardHtml(item: ConfirmEntry): string {
  const prefix = item.itemNumber ? `#${item.itemNumber} ` : ''
  const busy = busyIds.has(item.id)
  const isArchivedUnrated = !item.confirmed && (item.status === 'done' || item.status === 'canceled')
  const cardClasses = [
    'task-card',
    item.confirmed ? 'is-completed' : '',
    isArchivedUnrated ? 'is-archived-unrated' : '',
    !item.finished && item.deadline.overdue ? 'is-overdue' : '',
    !item.finished && item.status === 'needs_you' ? 'is-needs-you' : ''
  ]
    .filter(Boolean)
    .join(' ')

  const crossTag = item.crossDay
    ? `<span class="badge badge-cross">跨日 · ${esc(item.date)}</span>`
    : ''
  const subCountTag =
    item.subItemCount && item.subItemCount > 0
      ? `<span class="badge badge-sub">含 ${item.subItemCount} 专职子单</span>`
      : ''
  const parentTag = item.parentItemNumber
    ? `<span class="badge badge-sub">子单 ← #${item.parentItemNumber}</span>`
    : item.isSubItem
      ? `<span class="badge badge-sub">专职子单</span>`
      : ''
  const statusTag = `<span class="badge ${statusBadgeClass(item)}">${esc(statusBadgeLabel(item))}</span>`

  // Calendar sync button state
  const cal = item.calendarSync
  let calBtnLabel = '📅 推日历'
  let calBtnCls = 'card-btn cal-btn'
  let calTitle = `将 Deadline（${item.deadline.iso} Asia/Shanghai）推送到 Google 日历`
  if (cal?.synced && cal.stale) {
    calBtnLabel = '📅 更新日历'
    calBtnCls = 'card-btn cal-btn cal-stale'
    calTitle = `Deadline 或评分已变化，点击更新 Google 日历事件 (${cal.eventRef ?? ''})`
  } else if (cal?.synced) {
    calBtnLabel = '📅 已同步'
    calBtnCls = 'card-btn cal-btn cal-synced'
    calTitle = `已同步至 Google 日历（${cal.syncedDeadline ?? ''} Asia/Shanghai）`
  }

  // Completion / Score / Deliverable primary action routing (v0.3.0)
  const inProgress = isInProgressItem(item)
  const allDlvs = item.deliverables ?? []
  const availableDlvs = allDlvs.filter((d) => d.exists)
  const hasDetailsInfo =
    item.kind === 'item' || allDlvs.length > 0 || Boolean(item.latestSummary)
  const isDetailsOpen = viewingDetailsId === item.id

  let deliverableBtnHtml = ''
  if (availableDlvs.length === 1) {
    const single = availableDlvs[0]
    const extraDetailsBtn =
      inProgress || Boolean(item.latestSummary) || allDlvs.length > 1
        ? `<button type="button" class="card-btn toggle-details-btn${isDetailsOpen ? ' is-open' : ''}" data-entry-id="${esc(item.id)}" title="查看进展摘要、成果详情${inProgress ? '与提前结项入口' : ''}" ${busy ? 'disabled' : ''}>📋 详情</button>`
        : ''
    deliverableBtnHtml = `
      <button type="button" class="card-btn dlv-btn direct-dlv-btn" data-entry-id="${esc(item.id)}" data-dlv-kind="${esc(single.kind)}" data-dlv-target="${esc(single.target)}" title="一键打开：${esc(single.target)}（点击「📋 详情」或标题可看进展摘要）" ${busy ? 'disabled' : ''}>${esc(directDeliverableLabel(single))}</button>
      ${extraDetailsBtn}
    `
  } else if (availableDlvs.length >= 2) {
    deliverableBtnHtml = `
      <button type="button" class="card-btn dlv-btn toggle-details-btn${isDetailsOpen ? ' is-open' : ''}" data-entry-id="${esc(item.id)}" title="展开查看 ${availableDlvs.length} 项成果与进展详情" ${busy ? 'disabled' : ''}>📂 成果 (${availableDlvs.length})</button>
    `
  } else if (inProgress || allDlvs.length > 0 || item.latestSummary) {
    deliverableBtnHtml = `
      <button type="button" class="card-btn toggle-details-btn${isDetailsOpen ? ' is-open' : ''}" data-entry-id="${esc(item.id)}" title="查看进展摘要与详情" ${busy ? 'disabled' : ''}>📋 详情</button>
    `
  }

  let rightStatusHtml = ''
  if (item.confirmed) {
    const scorePill =
      typeof item.score === 'number'
        ? `<span class="score-pill ${scoreToneClass(item.score)}">⭐ ${item.score} 分</span>`
        : `<span class="score-pill score-high">✅ 已完成</span>`
    rightStatusHtml = `
      ${scorePill}
      <button type="button" class="card-btn edit-score-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>改分</button>
      <button type="button" class="card-btn undo-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>撤销</button>
    `
  } else if (!inProgress) {
    // Only show green completion/rating button on done (archived-unrated), needs_you, or unfiled leads!
    const doneLabel = isArchivedUnrated ? '✓ 验收评分' : '✓ 完成'
    rightStatusHtml = `
      <button type="button" class="card-btn done-btn open-rating-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>${doneLabel}</button>
    `
  }

  // Real-time Progress Bar + ETA module for working / waiting / planned / needs_you
  let progressBoxHtml = ''
  if (shouldShowProgressBox(item) && item.progress) {
    const p = item.progress
    const boxTone =
      item.status === 'needs_you'
        ? ' is-needs-you'
        : item.status === 'waiting'
          ? ' is-waiting'
          : ''
    progressBoxHtml = `
      <div class="progress-box${boxTone}" data-progress-entry="${esc(item.id)}">
        <div class="progress-head">
          <span class="progress-pct">已完成 <strong>${p.percent}%</strong> · 还剩 ${p.remainingPercent}%</span>
          <span class="progress-eta">
            <span>${esc(p.etaText)}</span>
            ${p.isEstimate ? '<span class="progress-est-tag">阶段估算</span>' : ''}
          </span>
        </div>
        <div class="progress-track" role="progressbar" aria-valuenow="${p.percent}" aria-valuemin="0" aria-valuemax="100" aria-label="任务进度 ${p.percent}%">
          <div class="progress-fill" style="width:${p.percent}%;"></div>
        </div>
        <div class="progress-stage">当前阶段：${esc(p.stageLabel)}</div>
      </div>
    `
  }

  // Deadline / Archived completion badge
  let deadlineChipHtml = ''
  if (isArchivedUnrated) {
    const closedLabel = item.closedTimeStr ? `✓ 已于 ${item.closedTimeStr} 完工` : '✓ 已归档完工'
    deadlineChipHtml = `
      <button type="button" class="meta-chip deadline-chip is-archived" data-entry-id="${esc(item.id)}" title="事项已归档完工（原截止 ${esc(item.deadline.iso)}），点击可调整时间">
        ${esc(closedLabel)}
      </button>
    `
  } else {
    const dlPrefix = !item.finished && item.deadline.overdue ? '⚠️ 已超期 · ' : '⏰ '
    const dlTitle =
      `建议截止：${item.deadline.iso} (Asia/Shanghai) · 来源：${item.deadline.sourceLabel}` +
      (item.deadline.matchedPhrase ? `（识别词：${item.deadline.matchedPhrase}）` : '') +
      ' · 点击内联改期或恢复自动'
    deadlineChipHtml = `
      <button type="button" class="meta-chip deadline-chip${!item.finished && item.deadline.overdue ? ' is-overdue' : ''}" data-entry-id="${esc(item.id)}" title="${esc(dlTitle)}">
        ${esc(dlPrefix + item.deadline.display)} <span class="chip-src">· ${esc(item.deadline.sourceLabel)}</span>
      </button>
    `
  }

  const diffTitle = `难易度：${item.difficulty.label}（${item.difficulty.estimate}）· 依据：${item.difficulty.reason} · 点击手动校准或恢复自动`

  // Inline editors
  let drawerHtml = ''
  if (ratingEntryId === item.id) {
    const quickBtns = QUICK_SCORES.map((s) => {
      const selected = ratingDraftScore === s ? ' selected' : ''
      const lowOpt = s <= 60 ? ' low-opt' : ''
      return `<button type="button" class="score-quick-btn${selected}${lowOpt}" data-entry-id="${esc(item.id)}" data-score="${s}">${s} 分</button>`
    }).join('')
    drawerHtml = `
      <div class="inline-drawer rating-drawer" data-drawer-entry="${esc(item.id)}">
        <div class="inline-drawer-title">满意度评分（提交后标记完成并持久化）</div>
        <div class="score-quick-row">
          ${quickBtns}
          <span class="panel-note">自定义：</span>
          <input type="number" class="dl-input score-num-input" data-role="score-input" min="0" max="100" step="1" value="${ratingDraftScore}" aria-label="自定义满意度分数" />
          <span class="panel-note">分</span>
        </div>
        <div class="inline-drawer-row">
          <input type="text" class="dl-input comment-input" data-role="comment-input" maxlength="300" placeholder="可选：一句话点评（亮点或扣分原因）" value="${esc(ratingDraftComment)}" />
          <button type="button" class="primary-btn submit-rating-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>✓ 提交完成</button>
          <button type="button" class="card-btn cancel-drawer-btn">取消</button>
        </div>
      </div>
    `
  } else if (editingDeadlineId === item.id) {
    const dtVal = editingDeadlineDraft || item.deadline.iso
    drawerHtml = `
      <div class="inline-drawer deadline-drawer" data-drawer-entry="${esc(item.id)}">
        <div class="inline-drawer-title">调整建议截止时间（北京时间 Asia/Shanghai）</div>
        <div class="inline-drawer-row">
          <input type="datetime-local" class="dl-input" data-role="deadline-input" value="${esc(dtVal)}" />
          <button type="button" class="primary-btn save-deadline-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>保存改期</button>
          <button type="button" class="card-btn reset-deadline-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''} title="清除手动改期，恢复智能预估">↺ 恢复自动</button>
          <button type="button" class="card-btn cancel-drawer-btn">取消</button>
        </div>
      </div>
    `
  } else if (editingDifficultyId === item.id) {
    const levels: Array<{ level: DifficultyLevel; label: string }> = [
      { level: 'simple', label: '⚡ 简单（5–15 分钟）' },
      { level: 'medium', label: '🔧 中等（30–90 分钟）' },
      { level: 'complex', label: '🔥 复杂（半天～多日）' }
    ]
    const btns = levels
      .map(
        (lv) =>
          `<button type="button" class="score-quick-btn pick-diff-btn${item.difficulty.level === lv.level ? ' selected' : ''}" data-entry-id="${esc(item.id)}" data-level="${lv.level}">${lv.label}</button>`
      )
      .join('')
    drawerHtml = `
      <div class="inline-drawer diff-drawer" data-drawer-entry="${esc(item.id)}">
        <div class="inline-drawer-title">手动校准难易度（点击立即保存并联动重算智能 Deadline）</div>
        <div class="inline-drawer-row">
          ${btns}
          <button type="button" class="card-btn reset-diff-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''} title="清除手动校准，恢复自动评估">↺ 恢复自动</button>
          <button type="button" class="card-btn cancel-drawer-btn">取消</button>
        </div>
      </div>
    `
  } else if (isDetailsOpen) {
    const summaryText = item.latestSummary || '暂无补充进展摘要（任务推进或完工后将自动聚合结论）'
    const isExpandedAll = expandedDeliverablesIds.has(item.id)
    const hasOverflowDlvs = allDlvs.length > TOP_DELIVERABLES_LIMIT
    const visibleDlvs =
      hasOverflowDlvs && !isExpandedAll ? allDlvs.slice(0, TOP_DELIVERABLES_LIMIT) : allDlvs
    const dlvRowsHtml =
      visibleDlvs.length > 0
        ? visibleDlvs
            .map((dlv) => {
              const icon = deliverableKindIcon(dlv.kind)
              const refBadge = dlv.isReference
                ? '<span class="badge badge-sub">参考链接</span>'
                : ''
              const missingBadge = !dlv.exists
                ? '<span class="badge badge-ack">路径已移动</span>'
                : ''
              const revealBtn =
                dlv.exists && dlv.kind !== 'website' && dlv.kind !== 'folder'
                  ? `<button type="button" class="card-btn dlv-reveal-btn" data-dlv-kind="${esc(dlv.kind)}" data-dlv-target="${esc(dlv.target)}" title="在文件夹中高亮定位">定位文件夹</button>`
                  : ''
              return `
                <div class="deliverable-row${dlv.exists ? '' : ' is-missing'}">
                  <div class="deliverable-info">
                    <div class="deliverable-label-line">
                      <span>${icon} ${esc(dlv.label)}</span>
                      ${refBadge}
                      ${missingBadge}
                    </div>
                    <div class="deliverable-target" title="${esc(dlv.target)}">${esc(dlv.target)}</div>
                  </div>
                  <div class="deliverable-btns">
                    <button type="button" class="card-btn dlv-open-btn${dlv.exists ? ' dlv-btn' : ''}" data-dlv-kind="${esc(dlv.kind)}" data-dlv-target="${esc(dlv.target)}" ${dlv.exists ? '' : 'disabled'}>打开</button>
                    ${revealBtn}
                  </div>
                </div>
              `
            })
            .join('')
        : '<div class="panel-note">暂未提取到可直达的网站、文档、图片或目录成果</div>'

    const expandToggleHtml = hasOverflowDlvs
      ? `
        <button type="button" class="card-btn toggle-all-dlvs-btn" data-entry-id="${esc(item.id)}">
          ${isExpandedAll ? `收起至精选前 ${TOP_DELIVERABLES_LIMIT} 项` : `展开全部 ${allDlvs.length} 项（已精选核心前 ${TOP_DELIVERABLES_LIMIT} 项）`}
        </button>
      `
      : ''

    const earlyFooterHtml = inProgress
      ? `
        <div class="details-footer">
          <span class="panel-note">任务仍在推进中；如确需提前结项：</span>
          <button type="button" class="early-complete-btn" data-entry-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>提前手动结项并评分</button>
        </div>
      `
      : ''

    drawerHtml = `
      <div class="inline-drawer details-drawer" data-drawer-entry="${esc(item.id)}">
        <div class="details-head">
          <span class="inline-drawer-title">📂 成果与进展详情</span>
          <button type="button" class="card-btn cancel-drawer-btn">收起</button>
        </div>
        <div class="details-section-label">最新进展 / 交付摘要</div>
        <div class="details-summary">${esc(summaryText)}</div>
        <div class="details-section-label">成果清单（${availableDlvs.length} 项可用${allDlvs.length > availableDlvs.length ? ` · ${allDlvs.length - availableDlvs.length} 项已移动` : ''}${hasOverflowDlvs && !isExpandedAll ? ` · 当前展示精选 Top ${TOP_DELIVERABLES_LIMIT}` : ''}）</div>
        <div class="deliverable-list">${dlvRowsHtml}</div>
        ${expandToggleHtml}
        ${earlyFooterHtml}
      </div>
    `
  }

  const timeChipText = item.updatedTimeStr
    ? `${item.timeStr} · ${item.updatedTimeStr}`
    : item.timeStr

  const titleHtml = hasDetailsInfo
    ? `<span class="task-title is-clickable toggle-details-btn" role="button" tabindex="0" data-entry-id="${esc(item.id)}" title="点击展开成果与进展详情">${esc(prefix + item.title)}</span>`
    : `<span class="task-title">${esc(prefix + item.title)}</span>`

  return `
    <article class="${cardClasses}" data-entry-id="${esc(item.id)}">
      <div class="task-top">
        <div class="task-title-wrap">
          ${titleHtml}
          ${statusTag}
          ${subCountTag}
          ${parentTag}
          ${crossTag}
        </div>
        <div class="task-actions">
          ${deliverableBtnHtml}
          <button type="button" class="${calBtnCls}" data-entry-id="${esc(item.id)}" title="${esc(calTitle)}" ${busy ? 'disabled' : ''}>${calBtnLabel}</button>
          ${rightStatusHtml}
        </div>
      </div>

      ${progressBoxHtml}

      <div class="task-meta-row">
        <span class="badge ${channelBadgeClass(item.channel)}">${esc(item.channelLabel)}</span>
        <span>${esc(item.botName)}</span>
        <span class="time-chip">${esc(timeChipText)}</span>
        ${deadlineChipHtml}
        <button type="button" class="meta-chip diff-chip diff-${item.difficulty.level}" data-entry-id="${esc(item.id)}" title="${esc(diffTitle)}">
          ${esc(item.difficulty.icon)} ${esc(item.difficulty.label)} · ${esc(item.difficulty.estimate)}
        </button>
      </div>

      <div class="task-reason">
        <span class="reason-text" title="依据：${esc(item.difficulty.reason)}">依据：${esc(item.difficulty.reason)}</span>
        ${item.comment ? `<span class="owner-comment">💬 ${esc(item.comment)}</span>` : ''}
      </div>

      ${drawerHtml}
    </article>
  `
}

function renderSatisfactionStats(data: DailyLedgerSnapshot): void {
  const sat = data.satisfaction
  const avgText = sat.averageScore !== null ? `${sat.averageScore} 分` : '--'
  const highPct = sat.ratedCount > 0 ? Math.round((sat.highScoreCount / sat.ratedCount) * 100) : 0

  $('satOverviewNote').textContent =
    sat.ratedCount > 0
      ? `当前视图已评 ${sat.ratedCount} 件 · 平均 ${sat.averageScore} 分 · ≥80分占比 ${highPct}%`
      : '暂无已打分事项，在「今日任务」点击「✓ 完成」即可打分统计'

  $('satMiniPills').innerHTML = `
    <span class="sat-mini">均分 ${esc(avgText)}</span>
    <span class="sat-mini">已评 ${sat.ratedCount} 件</span>
    <span class="sat-mini">低分提醒 ${sat.lowScoreCount}</span>
  `

  const botBars = $('botSatBars')
  if (sat.byBot.length === 0) {
    botBars.innerHTML = '<div class="empty-state">暂无按 Bot 满意度评分数据</div>'
  } else {
    botBars.innerHTML = sat.byBot
      .map((b) => {
        const pct = Math.max(4, Math.min(100, b.averageScore))
        const col =
          b.averageScore >= 85
            ? 'var(--dl-c2)'
            : b.averageScore > 70
              ? 'var(--dl-c1)'
              : 'var(--dl-c5)'
        return `
          <div class="hbar-row" title="${esc(b.botName)}：均分 ${b.averageScore} 分（已评 ${b.ratedCount} 件）">
            <div class="hbar-name">${esc(b.botName)} (${b.ratedCount})</div>
            <div class="hbar-track"><div class="hbar-fill" style="width:${pct}%;background:${col};"></div></div>
            <div class="hbar-num" style="color:${col};">${b.averageScore}分</div>
          </div>
        `
      })
      .join('')
  }

  const lowList = $('lowScoreList')
  if (sat.lowScoreItems.length === 0) {
    lowList.innerHTML =
      sat.ratedCount > 0
        ? '<div class="empty-state">暂无 ≤ 70 分低分项，整体交付满意</div>'
        : '<div class="empty-state">打分后若出现 ≤ 70 分事项，将自动汇总于此提醒复盘改进</div>'
  } else {
    lowList.innerHTML = sat.lowScoreItems
      .map((item) => {
        const prefix = item.itemNumber ? `#${item.itemNumber} ` : ''
        return `
          <div class="low-score-card">
            <div class="row-top">
              <span class="score-pill score-low">${item.score} 分</span>
              <span class="row-title">${esc(prefix + item.title)}</span>
            </div>
            <div class="row-summary">
              ${esc(item.botName)} · ${esc(item.timeStr)}${item.comment ? ` · 点评：${esc(item.comment)}` : ' · （未填扣分原因）'}
            </div>
          </div>
        `
      })
      .join('')
  }
}

function renderHourlyChart(data: DailyLedgerSnapshot): void {
  const hours = data.hourly
  const firstH = hours[0]?.hour ?? '08'
  const lastH = hours[hours.length - 1]?.hour ?? '23'
  $('hourlyTitle').textContent = `全天 ${firstH}:00–${lastH}:00 三端对话节奏（悬停柱子看明细）`
  $('hourlyNote').textContent = data.hourlySummary
  $('lgPc').textContent = String(data.kpi.ownerMessages.pc)
  $('lgWx').textContent = String(data.kpi.ownerMessages.wx)
  $('lgMb').textContent = String(data.kpi.ownerMessages.mb)

  const svg = document.getElementById('hourlyChart') as unknown as SVGSVGElement
  const tip = $('chartTooltip')
  const c1 = cssVar('--dl-c1', '#38bdf8')
  const c2 = cssVar('--dl-c2', '#22c55e')
  const c3 = cssVar('--dl-c3', '#f59e0b')
  const mutedFg = cssVar('--dl-muted-fg', '#9ca3af')
  const borderCol = cssVar('--dl-edge', '#272e40')

  const containerW = svg.parentElement?.clientWidth || window.innerWidth
  const isNarrow = containerW > 0 && containerW <= 460

  const W = isNarrow ? 360 : 760
  const H = isNarrow ? 195 : 205
  const padL = isNarrow ? 26 : 32
  const padR = isNarrow ? 8 : 12
  const padT = isNarrow ? 18 : 16
  const padB = isNarrow ? 26 : 28
  const fontSize = isNarrow ? 11 : 10
  const xLabelStride = isNarrow ? (hours.length > 14 ? 3 : 2) : 1

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const rawMax = Math.max(4, ...hours.map((h) => h.total))
  const stepUnit = rawMax <= 8 ? 2 : rawMax <= 20 ? 5 : Math.ceil(rawMax / 4 / 5) * 5
  const maxVal = Math.max(stepUnit * 4, Math.ceil(rawMax / stepUnit) * stepUnit)

  const ticks: number[] = []
  for (let v = 0; v <= maxVal; v += stepUnit) ticks.push(v)

  let html = ''
  for (const v of ticks) {
    const y = padT + plotH - (v / maxVal) * plotH
    html += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${borderCol}" ${v === 0 ? '' : 'stroke-dasharray="3 3"'} stroke-width="1"/>`
    html += `<text x="${padL - 5}" y="${y + 4}" text-anchor="end" font-size="${fontSize}" fill="${mutedFg}">${v}</text>`
  }

  const step = plotW / Math.max(1, hours.length)
  const barW = Math.min(isNarrow ? 16 : 24, step * 0.65)

  hours.forEach((d, idx) => {
    const cx = padL + idx * step + step / 2
    const x = cx - barW / 2
    let curY = padT + plotH

    const segs = [
      { v: d.pc, col: c1 },
      { v: d.wx, col: c2 },
      { v: d.mb, col: c3 }
    ]
    for (const s of segs) {
      if (s.v > 0) {
        const bh = (s.v / maxVal) * plotH
        curY -= bh
        html += `<rect x="${x}" y="${curY}" width="${barW}" height="${bh}" rx="2" fill="${s.col}" />`
      }
    }

    if (d.total > 0 && (!isNarrow || d.total >= 3 || idx % 2 === 0)) {
      html += `<text x="${cx}" y="${curY - 4}" text-anchor="middle" font-size="${fontSize - 0.5}" font-weight="700" fill="${mutedFg}">${d.total}</text>`
    }
    if (idx % xLabelStride === 0 || idx === hours.length - 1) {
      const lbl = isNarrow ? `${d.hour}h` : `${d.hour}点`
      html += `<text x="${cx}" y="${H - 7}" text-anchor="middle" font-size="${fontSize}" fill="${mutedFg}">${lbl}</text>`
    }
    html += `<rect class="hit" data-idx="${idx}" x="${padL + idx * step}" y="${padT}" width="${step}" height="${plotH}" fill="transparent" style="cursor:pointer"/>`
  })

  svg.innerHTML = html

  svg.querySelectorAll<SVGRectElement>('.hit').forEach((el) => {
    el.addEventListener('mouseenter', () => {
      const d = hours[Number(el.dataset.idx)]
      if (!d) return
      tip.innerHTML = `<strong>${esc(d.hour)}:00–${esc(d.hour)}:59（共 ${d.total} 条）</strong><br/>电脑端：${d.pc} · 微信：${d.wx} · 手机端：${d.mb}`
      tip.style.opacity = '1'
    })
    el.addEventListener('mousemove', (e) => {
      const box = svg.parentElement?.getBoundingClientRect()
      if (!box) return
      let left = e.clientX - box.left + 10
      if (left + 190 > box.width) left = e.clientX - box.left - 195
      tip.style.left = `${Math.max(4, left)}px`
      tip.style.top = `${Math.max(4, e.clientY - box.top - 48)}px`
    })
    el.addEventListener('mouseleave', () => {
      tip.style.opacity = '0'
    })
  })
}

function renderBotBars(data: DailyLedgerSnapshot): void {
  const { tasks } = data.kpi
  $('botBarsTitle').textContent = `各常驻 Bot 当日任务承接量（共 ${tasks.total} 项）`

  const palette = ['var(--dl-c1)', 'var(--dl-c2)', 'var(--dl-c3)', 'var(--dl-c4)', 'var(--dl-c5)']
  const listEl = $('botBars')
  if (data.botWorkload.length === 0) {
    listEl.innerHTML = '<div class="empty-state">当日暂无 Bot 事项单记录</div>'
  } else {
    const maxCount = Math.max(1, ...data.botWorkload.map((b) => b.count))
    listEl.innerHTML = data.botWorkload
      .map((b, i) => {
        const pct = Math.max(4, Math.round((b.count / maxCount) * 1000) / 10)
        const col = palette[i % palette.length]
        return `
          <div class="hbar-row" title="${esc(b.name)}：共 ${b.count} 项（已归档 ${b.done} · 待拍板 ${b.needsYou} · 推进中 ${b.active}）">
            <div class="hbar-name">${esc(b.name)}</div>
            <div class="hbar-track"><div class="hbar-fill" style="width:${pct}%;background:${col};"></div></div>
            <div class="hbar-num">${b.count}</div>
          </div>
        `
      })
      .join('')
  }

  const donePct = tasks.total > 0 ? (tasks.done / tasks.total) * 100 : 0
  const needPct = tasks.total > 0 ? (tasks.needsYou / tasks.total) * 100 : 0
  const activePct = tasks.total > 0 ? ((tasks.active + tasks.canceled) / tasks.total) * 100 : 0

  $('statusStrip').innerHTML = `
    <div style="display:flex;justify-content:space-between;font-size:11px;">
      <strong>当前任务闭环进度</strong>
      <span class="panel-note">已完成 ${tasks.completionPct}%（${tasks.done}/${tasks.total}）</span>
    </div>
    <div class="seg-bar">
      <div class="seg" style="width:${donePct}%;background:var(--dl-c2);" title="已归档: ${tasks.done}"></div>
      <div class="seg" style="width:${needPct}%;background:var(--dl-c3);" title="待你拍板: ${tasks.needsYou}"></div>
      <div class="seg" style="width:${activePct}%;background:var(--dl-c1);" title="推进中: ${tasks.active}"></div>
    </div>
    <div class="legend">
      <span class="legend-item"><span class="dot" style="background:var(--dl-c2);"></span>已归档 ${tasks.done}</span>
      <span class="legend-item"><span class="dot" style="background:var(--dl-c3);"></span>待你拍板 ${tasks.needsYou}</span>
      <span class="legend-item"><span class="dot" style="background:var(--dl-c1);"></span>推进中 ${tasks.active}</span>
    </div>
  `
}

function renderFunnel(data: DailyLedgerSnapshot): void {
  const { funnel, ownerMessages, tasks, decisions, background } = data.kpi
  const base = Math.max(1, funnel.rawWakeups)
  const pct = (n: number) => Math.min(100, Math.round((n / base) * 1000) / 10)
  const bgPct = funnel.rawWakeups > 0 ? Math.round((background.total / funnel.rawWakeups) * 100) : 0

  const steps = [
    {
      label: '1. 全系统原始唤醒总次数',
      num: funnel.rawWakeups,
      color: 'var(--dl-muted-fg)',
      width: funnel.rawWakeups > 0 ? 100 : 0,
      desc: `其中 ${bgPct}%（${background.total} 次）是 Bot 互调与 Worker 派单，已自动剥离噪音`
    },
    {
      label: '2. 剥离噪音 → 真实主人对话',
      num: funnel.ownerMessages,
      color: 'var(--dl-c1)',
      width: pct(funnel.ownerMessages),
      desc: `覆盖微信 ${ownerMessages.wx} 条 + 手机 ${ownerMessages.mb} 条 + 电脑 ${ownerMessages.pc} 条（涉及 ${ownerMessages.distinctSessions} 个会话）`
    },
    {
      label: '3. 沉淀为可追踪任务单',
      num: funnel.tasks,
      color: 'var(--dl-c2)',
      width: pct(funnel.tasks),
      desc: `当日推进 ${tasks.total} 项任务，目前 ${tasks.done} 项已归档（闭环率 ${tasks.completionPct}%）`
    },
    {
      label: '4. 关键决策与长期新铁律',
      num: funnel.decisions,
      color: 'var(--dl-c3)',
      width: pct(funnel.decisions),
      desc: `${decisions.ownerActions} 次事项卡拍板 + ${decisions.needsYouEvents} 次 Needs you 卡点 + ${decisions.rules} 条写入 MEMORY.md 铁律`
    }
  ]

  $('funnelList').innerHTML = steps
    .map(
      (s) => `
      <div class="funnel-step">
        <div class="funnel-top">
          <span class="funnel-label">${esc(s.label)}</span>
          <span class="funnel-num" style="color:${s.color};">${s.num}</span>
        </div>
        <div class="funnel-desc">${esc(s.desc)}</div>
        <div class="funnel-meter"><div style="width:${s.width}%;background:${s.color};"></div></div>
      </div>
    `
    )
    .join('')
}

function renderDecisionsTab(data: DailyLedgerSnapshot): void {
  $('rulesTitle').textContent = `当日新增长期铁律（共 ${data.rules.length} 条）`
  $('rulesSourceNote').textContent = data.primaryMemorySource
    ? `自动提取自 ~/.orca/bots/${data.primaryMemorySource}`
    : '自动提取自主控 Bot MEMORY.md'

  const ruleList = $('ruleList')
  if (data.rules.length === 0) {
    ruleList.innerHTML = `<div class="empty-state">${esc(data.date)} 暂无写入 MEMORY.md 的新铁律</div>`
  } else {
    ruleList.innerHTML = data.rules
      .map(
        (r) => `
        <div class="rule-card">
          <div class="rule-tag">${esc(r.tag)}</div>
          <div class="rule-text">${esc(r.text)}</div>
        </div>
      `
      )
      .join('')
  }

  $('decisionsTitle').textContent = `当日主人拍板与 Needs you 决策点（共 ${data.decisionEvents.length} 条）`
  const eventList = $('decisionEventList')
  if (data.decisionEvents.length === 0) {
    eventList.innerHTML = `<div class="empty-state">${esc(data.date)} 暂无事项卡拍板或 Needs you 事件</div>`
  } else {
    eventList.innerHTML = data.decisionEvents
      .map((ev) => {
        const badgeCls = ev.kind === 'owner_action' ? 'badge-done' : 'badge-need'
        const numPrefix = ev.itemNumber > 0 ? `#${ev.itemNumber} ` : ''
        return `
          <div class="event-row">
            <div class="row-top">
              <span class="time-chip">${esc(ev.timeStr)}</span>
              <span class="badge ${badgeCls}">${esc(ev.label)}</span>
              <span class="panel-note">${esc(ev.botName)}</span>
            </div>
            <div class="row-title">${esc(numPrefix + ev.itemTitle)}</div>
            ${ev.note ? `<div class="row-summary">${esc(ev.note)}</div>` : ''}
          </div>
        `
      })
      .join('')
  }

  renderTimeline(data)
}

function renderTimeline(data: DailyLedgerSnapshot): void {
  const filtered =
    channelFilter === 'all' ? data.timeline : data.timeline.filter((m) => m.channel === channelFilter)
  $('timelineTitle').textContent = `当日三端对话时间线（显示 ${filtered.length} / 共 ${data.timeline.length} 条）`

  const container = $('timelineList')
  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state">当前筛选条件下暂无对话记录</div>'
    return
  }

  container.innerHTML = filtered
    .map(
      (m) => `
      <div class="tl-row">
        <div class="row-top">
          <span class="time-chip">${esc(m.timeStr)}</span>
          <span class="badge ${channelBadgeClass(m.channel)}">${esc(m.channelLabel)}</span>
          <span class="row-title">${esc(m.sessionTitle)}</span>
        </div>
        <div class="row-summary">${esc(m.summary)}</div>
      </div>
    `
    )
    .join('')
}

function renderAll(): void {
  if (!snapshot) return
  renderHeader(snapshot)
  renderCompactKpis(snapshot)
  renderTasksTab(snapshot)
  renderSatisfactionStats(snapshot)
  renderHourlyChart(snapshot)
  renderBotBars(snapshot)
  renderFunnel(snapshot)
  renderDecisionsTab(snapshot)
}

let previewInitApplied = false

async function loadLedger(date?: string, refresh = false): Promise<void> {
  const seq = ++loadSeq
  const refreshBtn = $<HTMLButtonElement>('refreshBtn')
  refreshBtn.disabled = true
  refreshBtn.textContent = '刷新中…'
  try {
    const next = await orca.plugin.request('ledger.read', {
      ...(date ? { date } : {}),
      refresh
    })
    // Latest-wins concurrency guard: never drop a user date switch, discard stale responses
    if (seq !== loadSeq) return
    snapshot = next
    selectedDate = next.date
    pendingRefresh = false
    updatePendingRefreshIndicator()

    if (!previewInitApplied) {
      const previewHook = (
        window as unknown as {
          __DAILY_LEDGER_PREVIEW_INIT__?: (snap: DailyLedgerSnapshot) => {
            ratingEntryId?: string
            ratingDraftScore?: number
            ratingDraftComment?: string
            viewingDetailsId?: string
            confirmBulkSyncOpen?: boolean
            statusFilter?: StatusFilter
            activeTab?: TabId
          } | void
        }
      ).__DAILY_LEDGER_PREVIEW_INIT__
      if (previewHook) {
        previewInitApplied = true
        const init = previewHook(next)
        if (init?.ratingEntryId) {
          ratingEntryId = init.ratingEntryId
          if (typeof init.ratingDraftScore === 'number') ratingDraftScore = init.ratingDraftScore
          if (typeof init.ratingDraftComment === 'string') ratingDraftComment = init.ratingDraftComment
        }
        if (init?.viewingDetailsId) viewingDetailsId = init.viewingDetailsId
        if (init?.confirmBulkSyncOpen) confirmBulkSyncOpen = true
        if (init?.statusFilter) statusFilter = init.statusFilter
        if (init?.activeTab) activeTab = init.activeTab
      }
    }
    renderAll()
  } catch (err) {
    if (seq !== loadSeq) return
    const warnBox = $('warningBox')
    warnBox.hidden = false
    warnBox.textContent = `加载失败：${err instanceof Error ? err.message : '未知错误'}`
  } finally {
    if (seq === loadSeq) {
      refreshBtn.disabled = false
      refreshBtn.textContent = '刷新'
    }
  }
}

async function submitCompletion(entryId: string, score: number, comment: string): Promise<void> {
  if (busyIds.has(entryId)) return
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 0 || score > 100) {
    showToast('请输入 0–100 的整数满意度评分', 'warn')
    return
  }
  busyIds.add(entryId)
  renderAll()
  try {
    const res = await orca.plugin.request('ledger.toggleConfirm', {
      entryId,
      confirmed: true,
      score,
      ...(comment.trim() ? { comment: comment.trim() } : {}),
      date: selectedDate || undefined
    })
    snapshot = res.snapshot
    selectedDate = res.snapshot.date
    ratingEntryId = null
    ratingDraftComment = ''
    if (res.calendarWarning) {
      showToast(`已完成评分 ${score} 分，但日历更新失败：${res.calendarWarning}`, 'warn')
    } else {
      showToast(`已标记完成 · 满意度 ${score} 分（已持久化）`, 'ok')
    }
  } catch (err) {
    showToast(`评分保存失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
  } finally {
    busyIds.delete(entryId)
    renderAll()
    flushPendingRefreshIfIdle()
  }
}

async function undoCompletion(entryId: string): Promise<void> {
  if (busyIds.has(entryId)) return
  busyIds.add(entryId)
  renderAll()
  try {
    const res = await orca.plugin.request('ledger.toggleConfirm', {
      entryId,
      confirmed: false,
      date: selectedDate || undefined
    })
    snapshot = res.snapshot
    selectedDate = res.snapshot.date
    if (ratingEntryId === entryId) ratingEntryId = null
    showToast('已撤销评价状态', 'info')
  } catch (err) {
    showToast(`撤销失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
  } finally {
    busyIds.delete(entryId)
    renderAll()
    flushPendingRefreshIfIdle()
  }
}

async function saveTaskMeta(
  entryId: string,
  patch: { deadlineIso?: string | null; difficulty?: DifficultyLevel | null }
): Promise<void> {
  if (busyIds.has(entryId)) return
  busyIds.add(entryId)
  renderAll()
  try {
    const res = await orca.plugin.request('ledger.updateTaskMeta', {
      entryId,
      ...patch,
      date: selectedDate || undefined
    })
    snapshot = res.snapshot
    selectedDate = res.snapshot.date
    editingDeadlineId = null
    editingDeadlineDraft = ''
    editingDifficultyId = null
    if (res.calendarWarning) {
      showToast(`已保存本地调整，但日历同步更新失败：${res.calendarWarning}`, 'warn')
    } else if (patch.deadlineIso === null) {
      showToast('已恢复智能预估截止时间', 'ok')
    } else if (patch.difficulty === null) {
      showToast('已恢复自动评估难易度并重算智能 Deadline', 'ok')
    } else if (patch.deadlineIso) {
      showToast('已更新建议截止时间并持久化', 'ok')
    } else {
      showToast('已校准难易度并联动重算智能 Deadline', 'ok')
    }
  } catch (err) {
    showToast(`保存失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
  } finally {
    busyIds.delete(entryId)
    renderAll()
    flushPendingRefreshIfIdle()
  }
}

async function syncSingleCalendar(entryId: string): Promise<void> {
  if (busyIds.has(entryId)) return
  busyIds.add(entryId)
  renderAll()
  try {
    const res = await orca.plugin.request('ledger.syncCalendar', {
      entryId,
      mode: 'single',
      date: selectedDate || undefined
    })
    snapshot = res.snapshot
    selectedDate = res.snapshot.date
    if (!res.ok && res.errors.length > 0) {
      showToast(`日历同步失败：${res.errors[0]}`, 'warn')
    } else if (res.created > 0) {
      showToast('已推送到 Google 日历（Asia/Shanghai）', 'ok')
    } else if (res.updated > 0) {
      showToast('已更新 Google 日历事件（Asia/Shanghai）', 'ok')
    } else {
      showToast('该事项已是最新同步状态，无需重复创建', 'info')
    }
  } catch (err) {
    showToast(`日历同步失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
  } finally {
    busyIds.delete(entryId)
    renderAll()
    flushPendingRefreshIfIdle()
  }
}

async function executeConfirmedBulkCalendarSync(): Promise<void> {
  if (batchSyncing || !snapshot) return
  const targets = getBulkCalendarTargets(snapshot)
  if (targets.length === 0) {
    confirmBulkSyncOpen = false
    renderTasksTab(snapshot)
    return
  }
  batchSyncing = true
  renderTasksTab(snapshot)
  try {
    const res = await orca.plugin.request('ledger.syncCalendar', {
      mode: 'day_unsynced',
      date: selectedDate || undefined,
      entryIds: targets.map((t) => t.id)
    })
    snapshot = res.snapshot
    selectedDate = res.snapshot.date
    confirmBulkSyncOpen = false
    if (res.failed > 0) {
      showToast(
        `批量同步完成：新建 ${res.created} · 更新 ${res.updated} · 失败 ${res.failed}（${res.errors[0] ?? ''}）`,
        'warn'
      )
    } else {
      showToast(
        `已幂等同步 Google 日历（Asia/Shanghai）：新建 ${res.created} · 更新 ${res.updated} · 跳过 ${res.skipped}`,
        'ok'
      )
    }
  } catch (err) {
    showToast(`批量同步失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
  } finally {
    batchSyncing = false
    renderAll()
    flushPendingRefreshIfIdle()
  }
}

async function openDeliverableAction(
  kind: DeliverableKind,
  target: string,
  mode: 'open' | 'reveal' = 'open'
): Promise<void> {
  try {
    const res = await orca.plugin.request('ledger.openDeliverable', { kind, target, mode })
    if (!res.ok) {
      showToast(res.message || '无法打开该成果', 'warn')
    } else if (res.downgradedToReveal) {
      showToast(res.message, 'info')
    } else {
      showToast(res.message, 'ok')
    }
  } catch (err) {
    showToast(`打开失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
  }
}

async function toggleAutoSync(enabled: boolean): Promise<void> {
  try {
    const res = await orca.plugin.request('ledger.updateSettings', {
      autoSyncCalendar: enabled,
      date: selectedDate || undefined
    })
    snapshot = res.snapshot
    selectedDate = res.snapshot.date
    showToast(
      enabled
        ? '已开启自动同步：仅对后续新产生的当日正式事项自动推送日历（不刷历史事项）'
        : '已关闭自动同步新 Deadline',
      'info'
    )
    renderAll()
  } catch (err) {
    showToast(`设置保存失败：${err instanceof Error ? err.message : '未知错误'}`, 'warn')
    renderAll()
  }
}

function bindEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.tab as TabId
      if (!next) return
      activeTab = next
      document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((b) => {
        const isActive = b.dataset.tab === activeTab
        b.classList.toggle('active', isActive)
        b.setAttribute('aria-selected', String(isActive))
      })
      document.querySelectorAll<HTMLElement>('.tab-pane').forEach((p) => {
        p.classList.toggle('active', p.id === `pane-${activeTab}`)
      })
      if (activeTab === 'overview' && snapshot) {
        renderHourlyChart(snapshot)
      }
    })
  })

  $<HTMLSelectElement>('dateSelect').addEventListener('change', (e) => {
    const nextDate = (e.target as HTMLSelectElement).value
    if (nextDate && nextDate !== selectedDate) {
      resetDrawers()
      void loadLedger(nextDate, false)
    }
  })

  $('prevDayBtn').addEventListener('click', () => {
    if (!snapshot) return
    const idx = snapshot.availableDates.indexOf(snapshot.date)
    if (idx >= 0 && idx + 1 < snapshot.availableDates.length) {
      resetDrawers()
      void loadLedger(snapshot.availableDates[idx + 1], false)
    }
  })

  $('nextDayBtn').addEventListener('click', () => {
    if (!snapshot) return
    const idx = snapshot.availableDates.indexOf(snapshot.date)
    if (idx > 0) {
      resetDrawers()
      void loadLedger(snapshot.availableDates[idx - 1], false)
    }
  })

  $('todayBtn').addEventListener('click', () => {
    if (!snapshot) return
    resetDrawers()
    void loadLedger(snapshot.today, false)
  })

  $('refreshBtn').addEventListener('click', () => {
    pendingRefresh = false
    updatePendingRefreshIndicator()
    void loadLedger(selectedDate || undefined, true)
  })

  $('pendingRefreshPill').addEventListener('click', () => {
    pendingRefresh = false
    updatePendingRefreshIndicator()
    void loadLedger(selectedDate || undefined, true)
  })

  document.querySelectorAll<HTMLButtonElement>('#streamModeSwitch .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.mode as StreamMode
      if (!next) return
      streamMode = next
      if (snapshot) renderTasksTab(snapshot)
    })
  })

  $('toggleSubItemsBtn').addEventListener('click', () => {
    showSubItems = !showSubItems
    if (snapshot) renderTasksTab(snapshot)
  })

  document.querySelectorAll<HTMLButtonElement>('#statusFilters .pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.sfilter as StatusFilter
      if (!next) return
      statusFilter = next
      if (snapshot) renderTasksTab(snapshot)
    })
  })

  // Bulk calendar push MUST open inline confirmation bar first (zero direct execution!)
  $('syncDayCalBtn').addEventListener('click', () => {
    if (!snapshot || batchSyncing) return
    confirmBulkSyncOpen = !confirmBulkSyncOpen
    renderTasksTab(snapshot)
    if (!confirmBulkSyncOpen) flushPendingRefreshIfIdle()
  })

  $('bulkConfirmBar').addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (!target || !snapshot) return
    if (target.closest('#confirmBulkSyncBtn')) {
      void executeConfirmedBulkCalendarSync()
      return
    }
    if (target.closest('#cancelBulkSyncBtn')) {
      confirmBulkSyncOpen = false
      renderTasksTab(snapshot)
      flushPendingRefreshIfIdle()
    }
  })

  $<HTMLInputElement>('autoSyncToggle').addEventListener('change', (e) => {
    void toggleAutoSync((e.target as HTMLInputElement).checked)
  })

  document.querySelectorAll<HTMLButtonElement>('#channelFilters .pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ch = btn.dataset.channel as ChannelFilter
      if (!ch) return
      channelFilter = ch
      document.querySelectorAll<HTMLButtonElement>('#channelFilters .pill-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.channel === channelFilter)
      })
      if (snapshot) renderTimeline(snapshot)
    })
  })

  // Delegated interactions inside Tab 1 Task List
  $('taskList').addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (!target || !snapshot) return

    const directDlvBtn = target.closest<HTMLButtonElement>('.direct-dlv-btn')
    if (directDlvBtn?.dataset.dlvKind && directDlvBtn.dataset.dlvTarget) {
      void openDeliverableAction(
        directDlvBtn.dataset.dlvKind as DeliverableKind,
        directDlvBtn.dataset.dlvTarget,
        'open'
      )
      return
    }

    const dlvOpenBtn = target.closest<HTMLButtonElement>('.dlv-open-btn')
    if (dlvOpenBtn?.dataset.dlvKind && dlvOpenBtn.dataset.dlvTarget) {
      void openDeliverableAction(
        dlvOpenBtn.dataset.dlvKind as DeliverableKind,
        dlvOpenBtn.dataset.dlvTarget,
        'open'
      )
      return
    }

    const dlvRevealBtn = target.closest<HTMLButtonElement>('.dlv-reveal-btn')
    if (dlvRevealBtn?.dataset.dlvKind && dlvRevealBtn.dataset.dlvTarget) {
      void openDeliverableAction(
        dlvRevealBtn.dataset.dlvKind as DeliverableKind,
        dlvRevealBtn.dataset.dlvTarget,
        'reveal'
      )
      return
    }

    const toggleAllDlvsBtn = target.closest<HTMLButtonElement>('.toggle-all-dlvs-btn')
    if (toggleAllDlvsBtn?.dataset.entryId) {
      const id = toggleAllDlvsBtn.dataset.entryId
      if (expandedDeliverablesIds.has(id)) {
        expandedDeliverablesIds.delete(id)
      } else {
        expandedDeliverablesIds.add(id)
      }
      renderTasksTab(snapshot)
      return
    }

    const toggleDetailsEl = target.closest<HTMLElement>('.toggle-details-btn')
    if (toggleDetailsEl?.dataset.entryId) {
      const id = toggleDetailsEl.dataset.entryId
      ratingEntryId = null
      editingDeadlineId = null
      editingDeadlineDraft = ''
      editingDifficultyId = null
      if (viewingDetailsId === id) {
        viewingDetailsId = null
        expandedDeliverablesIds.delete(id)
      } else {
        viewingDetailsId = id
      }
      renderTasksTab(snapshot)
      if (!viewingDetailsId) flushPendingRefreshIfIdle()
      return
    }

    const openRatingBtn = target.closest<HTMLButtonElement>(
      '.open-rating-btn, .edit-score-btn, .early-complete-btn'
    )
    if (openRatingBtn) {
      const id = openRatingBtn.dataset.entryId || ''
      const entry = snapshot.allEntries.find((x) => x.id === id)
      if (!entry) return
      editingDeadlineId = null
      editingDeadlineDraft = ''
      editingDifficultyId = null
      viewingDetailsId = null
      ratingEntryId = ratingEntryId === id ? null : id
      ratingDraftScore = typeof entry.score === 'number' ? entry.score : 90
      ratingDraftComment = entry.comment ?? ''
      renderTasksTab(snapshot)
      if (!ratingEntryId) flushPendingRefreshIfIdle()
      return
    }

    const undoBtn = target.closest<HTMLButtonElement>('.undo-btn')
    if (undoBtn?.dataset.entryId) {
      void undoCompletion(undoBtn.dataset.entryId)
      return
    }

    const calBtn = target.closest<HTMLButtonElement>('.cal-btn')
    if (calBtn?.dataset.entryId) {
      void syncSingleCalendar(calBtn.dataset.entryId)
      return
    }

    const deadlineChip = target.closest<HTMLButtonElement>('.deadline-chip')
    if (deadlineChip?.dataset.entryId) {
      const id = deadlineChip.dataset.entryId
      const entry = snapshot.allEntries.find((x) => x.id === id)
      ratingEntryId = null
      editingDifficultyId = null
      viewingDetailsId = null
      editingDeadlineId = editingDeadlineId === id ? null : id
      editingDeadlineDraft = editingDeadlineId && entry ? entry.deadline.iso : ''
      renderTasksTab(snapshot)
      if (!editingDeadlineId) flushPendingRefreshIfIdle()
      return
    }

    const diffChip = target.closest<HTMLButtonElement>('.diff-chip')
    if (diffChip?.dataset.entryId) {
      const id = diffChip.dataset.entryId
      ratingEntryId = null
      editingDeadlineId = null
      editingDeadlineDraft = ''
      viewingDetailsId = null
      editingDifficultyId = editingDifficultyId === id ? null : id
      renderTasksTab(snapshot)
      if (!editingDifficultyId) flushPendingRefreshIfIdle()
      return
    }

    const quickScoreBtn = target.closest<HTMLButtonElement>('.score-quick-btn:not(.pick-diff-btn)')
    if (quickScoreBtn?.dataset.score) {
      const val = Number(quickScoreBtn.dataset.score)
      if (Number.isFinite(val)) {
        ratingDraftScore = val
        const drawer = quickScoreBtn.closest<HTMLElement>('.rating-drawer')
        const scoreInput = drawer?.querySelector<HTMLInputElement>('[data-role="score-input"]')
        if (scoreInput) scoreInput.value = String(val)
        drawer?.querySelectorAll<HTMLButtonElement>('.score-quick-btn').forEach((b) => {
          b.classList.toggle('selected', Number(b.dataset.score) === val)
        })
      }
      return
    }

    const submitRatingBtn = target.closest<HTMLButtonElement>('.submit-rating-btn')
    if (submitRatingBtn?.dataset.entryId) {
      const drawer = submitRatingBtn.closest<HTMLElement>('.rating-drawer')
      const scoreInput = drawer?.querySelector<HTMLInputElement>('[data-role="score-input"]')
      const commentInput = drawer?.querySelector<HTMLInputElement>('[data-role="comment-input"]')
      const comment = commentInput ? commentInput.value : ratingDraftComment
      if (scoreInput) {
        const raw = scoreInput.value.trim()
        if (!raw || scoreInput.validity.badInput || !/^\d+$/.test(raw)) {
          showToast('请输入 0–100 的整数满意度评分', 'warn')
          return
        }
        const parsed = Number(raw)
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
          showToast('请输入 0–100 的整数满意度评分', 'warn')
          return
        }
        void submitCompletion(submitRatingBtn.dataset.entryId, parsed, comment)
        return
      }
      void submitCompletion(submitRatingBtn.dataset.entryId, ratingDraftScore, comment)
      return
    }

    const saveDeadlineBtn = target.closest<HTMLButtonElement>('.save-deadline-btn')
    if (saveDeadlineBtn?.dataset.entryId) {
      const drawer = saveDeadlineBtn.closest<HTMLElement>('.deadline-drawer')
      const dtInput = drawer?.querySelector<HTMLInputElement>('[data-role="deadline-input"]')
      const val = (dtInput?.value || editingDeadlineDraft).trim()
      if (!val) {
        showToast('请选择有效的截止日期时间', 'warn')
        return
      }
      void saveTaskMeta(saveDeadlineBtn.dataset.entryId, { deadlineIso: val })
      return
    }

    const resetDeadlineBtn = target.closest<HTMLButtonElement>('.reset-deadline-btn')
    if (resetDeadlineBtn?.dataset.entryId) {
      void saveTaskMeta(resetDeadlineBtn.dataset.entryId, { deadlineIso: null })
      return
    }

    const pickDiffBtn = target.closest<HTMLButtonElement>('.pick-diff-btn')
    if (pickDiffBtn?.dataset.entryId && pickDiffBtn.dataset.level) {
      void saveTaskMeta(pickDiffBtn.dataset.entryId, {
        difficulty: pickDiffBtn.dataset.level as DifficultyLevel
      })
      return
    }

    const resetDiffBtn = target.closest<HTMLButtonElement>('.reset-diff-btn')
    if (resetDiffBtn?.dataset.entryId) {
      void saveTaskMeta(resetDiffBtn.dataset.entryId, { difficulty: null })
      return
    }

    if (target.closest('.cancel-drawer-btn')) {
      resetDrawers()
      renderTasksTab(snapshot)
      flushPendingRefreshIfIdle()
    }
  })

  $('taskList').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const target = e.target as HTMLElement | null
    const toggleDetailsEl = target?.closest<HTMLElement>('.task-title.toggle-details-btn')
    if (toggleDetailsEl?.dataset.entryId && snapshot) {
      e.preventDefault()
      const id = toggleDetailsEl.dataset.entryId
      ratingEntryId = null
      editingDeadlineId = null
      editingDeadlineDraft = ''
      editingDifficultyId = null
      viewingDetailsId = viewingDetailsId === id ? null : id
      renderTasksTab(snapshot)
      if (!viewingDetailsId) flushPendingRefreshIfIdle()
    }
  })

  $('taskList').addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement | null
    if (!target) return
    if (target.dataset.role === 'score-input') {
      const raw = target.value.trim()
      const drawer = target.closest<HTMLElement>('.rating-drawer')
      if (!raw || target.validity.badInput || !/^\d+$/.test(raw)) {
        drawer?.querySelectorAll<HTMLButtonElement>('.score-quick-btn').forEach((b) => {
          b.classList.remove('selected')
        })
        return
      }
      const val = Number(raw)
      if (Number.isInteger(val) && val >= 0 && val <= 100) {
        ratingDraftScore = val
        drawer?.querySelectorAll<HTMLButtonElement>('.score-quick-btn').forEach((b) => {
          b.classList.toggle('selected', Number(b.dataset.score) === val)
        })
      } else {
        drawer?.querySelectorAll<HTMLButtonElement>('.score-quick-btn').forEach((b) => {
          b.classList.remove('selected')
        })
      }
    } else if (target.dataset.role === 'comment-input') {
      ratingDraftComment = target.value
    } else if (target.dataset.role === 'deadline-input') {
      editingDeadlineDraft = target.value
    }
  })

  // Flush deferred WAL refresh once focus leaves inputs with no open drawers
  document.addEventListener('focusout', () => {
    setTimeout(() => flushPendingRefreshIfIdle(), 50)
  })

  orca.on('theme', () => {
    if (snapshot) renderHourlyChart(snapshot)
  })

  // P1-1: Never interrupt active IME/input or open inline drawers during background WAL updates
  orca.plugin.on('ledger.updated', () => {
    if (isUserEditingOrDrawerOpen()) {
      pendingRefresh = true
      updatePendingRefreshIndicator()
      return
    }
    void loadLedger(selectedDate || undefined, false)
  })

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      if (isUserEditingOrDrawerOpen()) {
        pendingRefresh = true
        updatePendingRefreshIndicator()
        return
      }
      void loadLedger(selectedDate || undefined, false)
    }
  })

  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (snapshot && activeTab === 'overview') {
        renderHourlyChart(snapshot)
      }
    }, 120)
  })
}

bindEvents()
void loadLedger()
