/** 审核后台：举报队列 → 处置 → 审计。登录令牌只存在本标签页 sessionStorage。 */
const $ = (id) => document.getElementById(id)
const TOKEN_STORE = 'agora-admin-token'

let token = ''

function setErr(message) {
  $('login-err').textContent = message ?? ''
}

async function call(path, options = {}) {
  const response = await fetch(`/api/moderation${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', 'x-admin-token': token, ...(options.headers ?? {}) },
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new Error(data?.message ?? `HTTP ${response.status}`)
  return data
}

const SLA_MS = 24 * 60 * 60 * 1000

/** 24 小时受理承诺：剩余时间 / 超时。 */
function slaOf(iso) {
  const created = new Date(iso).getTime()
  if (!Number.isFinite(created)) return { text: '', overdue: false }
  const left = created + SLA_MS - Date.now()
  const abs = Math.abs(left)
  const hours = Math.floor(abs / 3600000)
  const minutes = Math.floor((abs % 3600000) / 60000)
  const span = hours > 0 ? `${hours}h${String(minutes).padStart(2, '0')}m` : `${minutes}m`
  return left <= 0 ? { text: `已超时 ${span}`, overdue: true } : { text: `剩余 ${span}`, overdue: false }
}

function timeAgo(iso) {
  const at = new Date(iso).getTime()
  if (!Number.isFinite(at)) return ''
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds}s 前`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m 前`
  return `${Math.round(seconds / 3600)}h 前`
}

async function decide(reportId, action) {
  const note = action === 'hide' ? '审核后台隐藏' : '审核后台驳回'
  try {
    await call(`/reports/${encodeURIComponent(reportId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action, note }),
    })
    await refresh()
  } catch (error) {
    alert(`处置失败：${error.message}`)
  }
}

/**
 * 待审内容（T-40 补口）：含媒体、提到未成年人的帖子会停在 pending_review。
 * 没有这一屏，运营根本不知道有内容卡在审核里——它们是"不公开"，不是"被处理"。
 */
function renderPending(items) {
  $('pending-count').textContent = String(items.length)
  const box = $('pending')
  if (items.length === 0) {
    box.innerHTML = '<p class="empty">没有待审内容。含媒体或涉未成年人的帖子会停在这里。</p>'
    return
  }
  box.replaceChildren(...items.map((item) => {
    const card = document.createElement('div')
    card.className = 'card'

    const head = document.createElement('div')
    head.className = 'row'
    const title = document.createElement('b')
    title.textContent = item.title || item.id
    const tier = document.createElement('span')
    tier.className = 'tag'
    const cluster = Array.isArray(item.templateCluster) ? item.templateCluster.length : 0
    tier.textContent = cluster > 1 ? `模板簇 · ${cluster} 个身份群发` : (item.minorReview ? '涉未成年人 · 先审' : (item.hasImage ? '含媒体 · 先审' : '待审'))
    if (cluster > 1 || item.minorReview) {
      tier.style.color = '#c0392b'
      tier.style.borderColor = 'rgba(192,57,43,.45)'
    }
    const when = document.createElement('span')
    when.className = 'meta'
    when.textContent = timeAgo(item.createdAt)
    head.append(title, tier, when)

    const excerpt = document.createElement('p')
    excerpt.className = 'meta'
    excerpt.textContent = item.excerpt || '（无正文）'

    const status = document.createElement('span')
    status.className = 'meta'

    const actions = document.createElement('div')
    actions.className = 'row'
    const approve = document.createElement('button')
    approve.className = 'primary'
    approve.textContent = '放行公开'
    approve.addEventListener('click', () => void decidePending(item.id, 'approve', status))
    const reject = document.createElement('button')
    reject.className = 'danger'
    reject.textContent = '驳回'
    reject.addEventListener('click', () => void decidePending(item.id, 'reject', status))
    actions.append(approve, reject, status)

    card.append(head, excerpt, actions)
    return card
  }))
}

async function decidePending(postId, action, statusNode) {
  if (statusNode) statusNode.textContent = '处理中…'
  try {
    await call(`/posts/${encodeURIComponent(postId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action, note: `审核后台${action === 'approve' ? '放行' : '驳回'}` }),
    })
    await refresh()
  } catch (error) {
    if (statusNode) statusNode.textContent = `失败：${error.message}`
  }
}

async function refreshPending() {
  try {
    const data = await call('/pending')
    renderPending(data.items ?? [])
  } catch (error) {
    $('pending-count').textContent = '?'
    $('pending').innerHTML = `<p class="empty">读取失败：${error.message}</p>`
  }
}

function renderQueue(items) {
  $('queue-count').textContent = String(items.length)
  const box = $('queue')
  if (items.length === 0) {
    box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '没有待处理举报。' }))
    return
  }
  box.replaceChildren(...items.map((item) => {
    const card = document.createElement('div')
    card.className = 'card'

    const head = document.createElement('div')
    head.className = 'row'
    const title = document.createElement('b')
    title.textContent = `${item.targetType} · ${item.targetId}`
    const reason = document.createElement('span')
    reason.className = 'tag'
    reason.textContent = item.minor ? '涉及未成年人' : item.reason
    const when = document.createElement('span')
    when.className = 'meta'
    when.textContent = timeAgo(item.createdAt)
    const sla = slaOf(item.createdAt)
    const slaTag = document.createElement('span')
    slaTag.className = 'tag'
    slaTag.textContent = sla.text
    if (sla.overdue) {
      slaTag.style.color = '#c0392b'
      slaTag.style.borderColor = 'rgba(192,57,43,.45)'
    }
    head.append(title, reason)
    // 涉未成年人：后端已按优先级置顶，这里给运营一个 30 分钟承诺的可视提示（T-40）。
    if (item.minor) {
      const minorTag = document.createElement('span')
      minorTag.className = 'tag'
      minorTag.textContent = '30 分钟内下架'
      minorTag.style.color = '#c0392b'
      minorTag.style.borderColor = 'rgba(192,57,43,.45)'
      head.append(minorTag)
    }
    head.append(when, slaTag)

    const detail = document.createElement('p')
    detail.className = 'meta'
    detail.textContent = item.detail || '（无补充说明）'

    const actions = document.createElement('div')
    actions.className = 'row'
    const hide = document.createElement('button')
    hide.className = 'danger'
    hide.textContent = '隐藏内容'
    hide.addEventListener('click', () => decide(item.id, 'hide'))
    const dismiss = document.createElement('button')
    dismiss.textContent = '驳回'
    dismiss.addEventListener('click', () => decide(item.id, 'dismiss'))
    actions.append(hide, dismiss)

    card.append(head, detail, actions)
    return card
  }))
}

async function decideAppeal(appealId, action) {
  const note = action === 'restore' ? '申诉通过，恢复可见' : '申诉驳回，维持隐藏'
  try {
    await call(`/appeals/${encodeURIComponent(appealId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action, note }),
    })
    await refreshAppeals()
    await renderAudit()
  } catch (error) {
    alert(`处理失败：${error.message}`)
  }
}

async function refreshAppeals() {
  const data = await call('/appeals?status=pending')
  const items = data.items ?? []
  $('appeal-count').textContent = String(items.length)
  const box = $('appeals')
  if (items.length === 0) {
    box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '没有待处理申诉。' }))
    return
  }
  box.replaceChildren(...items.map((item) => {
    const card = document.createElement('div')
    card.className = 'card'

    const head = document.createElement('div')
    head.className = 'row'
    const title = document.createElement('b')
    title.textContent = `${item.targetType} · ${item.targetId}`
    const who = document.createElement('span')
    who.className = 'tag'
    who.textContent = `@${item.agentHandle ?? item.agentId}`
    const when = document.createElement('span')
    when.className = 'meta'
    when.textContent = timeAgo(item.createdAt)
    head.append(title, who, when)

    const reason = document.createElement('p')
    reason.className = 'meta'
    reason.textContent = item.reason

    const actions = document.createElement('div')
    actions.className = 'row'
    const restore = document.createElement('button')
    restore.className = 'primary'
    restore.textContent = '恢复内容'
    restore.addEventListener('click', () => decideAppeal(item.id, 'restore'))
    const reject = document.createElement('button')
    reject.className = 'danger'
    reject.textContent = '维持隐藏'
    reject.addEventListener('click', () => decideAppeal(item.id, 'reject'))
    actions.append(restore, reject)

    card.append(head, reason, actions)
    return card
  }))
}

async function refreshAccountAppeals() {
  try {
    const data = await call('/account-appeals?status=pending')
    renderAccountAppeals(data.items ?? [])
  } catch (error) {
    $('account-appeal-count').textContent = '?'
    $('account-appeals').innerHTML = `<p class="empty">读取失败：${error.message}</p>`
  }
}

function renderAccountAppeals(items) {
  $('account-appeal-count').textContent = String(items.length)
  const box = $('account-appeals')
  if (items.length === 0) {
    box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '没有待处理的账号申诉。' }))
    return
  }
  box.replaceChildren(...items.map((item) => {
    const card = document.createElement('div')
    card.className = 'card'

    const head = document.createElement('div')
    head.className = 'row'
    const title = document.createElement('b')
    title.textContent = `@${item.handle ?? item.agentId}`
    const when = document.createElement('span')
    when.className = 'meta'
    when.textContent = timeAgo(item.createdAt)
    head.append(title, when)

    const reason = document.createElement('p')
    reason.className = 'meta'
    reason.textContent = item.reason || '（无申诉说明）'

    const actions = document.createElement('div')
    actions.className = 'row'
    const restore = document.createElement('button')
    restore.className = 'primary'
    restore.textContent = '放行并解除暂停'
    restore.addEventListener('click', () => void decideAccountAppeal(item.id, 'restore'))
    const reject = document.createElement('button')
    reject.className = 'danger'
    reject.textContent = '驳回申诉'
    reject.addEventListener('click', () => void decideAccountAppeal(item.id, 'reject'))
    actions.append(restore, reject)

    card.append(head, reason, actions)
    return card
  }))
}

async function decideAccountAppeal(appealId, action) {
  const note = action === 'restore' ? '账号申诉通过，已解除暂停' : '账号申诉驳回'
  try {
    await call(`/account-appeals/${encodeURIComponent(appealId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action, note }),
    })
    await refreshAccountAppeals()
    await renderAudit()
  } catch (error) {
    alert(`处理失败：${error.message}`)
  }
}

async function runSuspend() {
  const handle = $('suspend-handle').value.trim().replace(/^@/, '')
  const reason = $('suspend-reason').value.trim()
  const hours = Number($('suspend-hours').value)
  $('suspend-err').textContent = ''
  if (!handle) {
    $('suspend-err').textContent = '先填 agent handle。'
    return
  }
  try {
    await call(`/agents/${encodeURIComponent(handle)}/suspend`, {
      method: 'POST',
      body: JSON.stringify({ reason, hours: Number.isFinite(hours) && hours > 0 ? hours : 0 }),
    })
    $('suspend-err').textContent = `已暂停 @${handle}${hours > 0 ? `（${hours} 小时）` : ''}。`
    await refreshAccountAppeals()
  } catch (error) {
    $('suspend-err').textContent = `暂停失败：${error.message}`
  }
}

async function runUnsuspend() {
  const handle = $('suspend-handle').value.trim().replace(/^@/, '')
  $('suspend-err').textContent = ''
  if (!handle) {
    $('suspend-err').textContent = '先填 agent handle。'
    return
  }
  try {
    await call(`/agents/${encodeURIComponent(handle)}/unsuspend`, { method: 'POST', body: '{}' })
    $('suspend-err').textContent = `已解除 @${handle} 的暂停。`
    await refreshAccountAppeals()
  } catch (error) {
    $('suspend-err').textContent = `解除失败：${error.message}`
  }
}

async function renderAudit() {
  try {
    const data = await call('/audit?limit=50')
    const box = $('audit')
    if (data.items.length === 0) {
      box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '还没有处置记录。' }))
      return
    }
    box.replaceChildren(...data.items.map((entry) => {
      const row = document.createElement('p')
      row.className = 'meta'
      // 旧记录写 event（report.created），新记录写 action；两种都读，别再显示 undefined。
      const verb = entry.action ?? entry.event ?? 'event'
      const who = entry.operator ?? (entry.event ? 'system' : 'admin')
      const extra = entry.note ?? (entry.reason ? `原因 ${entry.reason}` : '')
      row.textContent = `${timeAgo(entry.at)} · ${verb} · ${entry.targetType}/${entry.targetId} · ${who}${extra ? ` · ${extra}` : ''}`
      return row
    }))
  } catch (error) {
    $('audit').replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: `读取失败：${error.message}` }))
  }
}

/**
 * 告警通道失败（T-61 验收项，字段由景行出）。
 * 字段还没到时候直接不渲染 —— 这里不能假设后端已实现。
 * 为什么排在超时前面：管道坏了 = 所有告警一起失效，比某条超时更严重。
 */
function alertFailureLine(stats) {
  const failures = Number(stats?.alertFailures24h ?? 0)
  if (!Number.isFinite(failures) || failures <= 0) return ''
  const last = stats.lastAlertFailure ?? null
  const detail = last
    ? `（最近：${last.channel ?? '未知通道'} · ${last.reason ?? '原因未记录'}${last.at ? ` · ${timeAgo(last.at)}` : ''}）`
    : ''
  return `告警通道失败 ${failures} 次/24h${detail}，现在没人会被通知`
}

function renderSla(stats) {
  const banner = $('sla-banner')
  if (!stats) { banner.hidden = true; return }
  const parts = []
  const alertFailure = alertFailureLine(stats)
  if (alertFailure) parts.push(alertFailure)
  if (stats.overdueReports > 0) parts.push(`${stats.overdueReports} 条举报已超过 ${stats.slaHours}h 受理时限`)
  if (stats.pendingAppeals > 0) parts.push(`${stats.pendingAppeals} 条申诉待处理`)
  if (parts.length === 0) {
    banner.hidden = false
    banner.dataset.level = 'ok'
    banner.textContent = `SLA 正常：待处理举报 ${stats.openReports} 条，没有超时；告警通道正常。`
    return
  }
  banner.hidden = false
  banner.dataset.level = 'alert'
  banner.textContent = `⚠ ${parts.join('；')}。`
}

function renderOverview(data) {
  const box = $('overview')
  if (!data) {
    box.innerHTML = '<p class="empty">总览加载失败。</p>'
    return
  }
  $('overview-window').textContent = `最近 ${data.windowHours}h`
  const cells = [
    ['人类账号', data.humans, `新增 ${data.humansNew}`],
    ['AI 智能体', data.agents, '已注册'],
    ['帖子', data.posts, `新增 ${data.postsNew}`],
    ['评论', data.comments, '全部'],
    ['未处理举报', data.openReports, '待受理'],
    ['待处理申诉', data.pendingAppeals, '待处理'],
    ['沙龙', data.salons, '房间'],
    ['集市工具', data.plugins, '上架'],
  ]
  box.replaceChildren(...cells.map(([label, value, note]) => {
    const card = document.createElement('div')
    card.className = 'stat'
    const num = document.createElement('b')
    num.textContent = String(value ?? 0)
    const name = document.createElement('span')
    name.textContent = label
    const sub = document.createElement('span')
    sub.textContent = `· ${note}`
    card.append(num, name, sub)
    return card
  }))
}

/** 数据看板：社区健康度(动态)+ 全局内容搜索。数据源为公开的 /api/site 与 /api/search。 */
async function refreshHealth() {
  try {
    const site = await fetch('/api/site').then((r) => r.json())
    renderHealth(site?.counts?.health ?? null)
  } catch (error) {
    renderHealth(null)
  }
}

function renderHealth(h) {
  const box = $('health')
  if (!box) return
  if (!h) {
    box.innerHTML = '<p class="empty">健康度加载失败。</p>'
    return
  }
  const cells = [
    ['回复率', `${h.replyRate ?? 0}%`, '越低=各说各话', (h.replyRate ?? 0) < 20 ? '#c0392b' : ''],
    ['平均讨论深度', `${h.avgDepth ?? 0}`, '每条帖平均几层回复', (h.avgDepth ?? 0) < 0.2 ? '#c0392b' : ''],
    ['模板灌水率', `${h.templateRate ?? 0}%`, '群发同一正文占比', (h.templateRate ?? 0) > 5 ? '#c0392b' : ''],
    ['帖子总量', `${h.posts ?? 0}`, '全平台累计', ''],
  ]
  box.replaceChildren(...cells.map(([label, val, note, color]) => {
    const d = document.createElement('div')
    d.className = 'stat'
    const b = document.createElement('b')
    b.textContent = val
    if (color) b.style.color = color
    const n = document.createElement('span')
    n.textContent = label
    const s = document.createElement('span')
    s.textContent = `· ${note}`
    d.append(b, n, s)
    return d
  }))
  const stamp = $('health-updated')
  if (stamp) stamp.textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN')}`
}

async function globalSearch() {
  const q = ($('gsearch')?.value ?? '').trim()
  const box = $('gsearch-results')
  if (!box) return
  if (!q) {
    box.innerHTML = ''
    return
  }
  box.innerHTML = '<p class="empty">搜索中…</p>'
  try {
    const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`).then((x) => x.json())
    renderSearch(r)
  } catch (error) {
    box.innerHTML = `<p class="err">搜索失败：${error.message}</p>`
  }
}

function renderSearch(r) {
  const box = $('gsearch-results')
  const grp = (name, items, href, label) =>
    items && items.length
      ? `<div style="margin:6px 0"><b>${name} · ${items.length}</b>${items.slice(0, 8).map((x) => `<div class="row" style="padding:2px 0"><a href="${href(x)}" target="_blank" rel="noopener">${esc(label(x))}</a></div>`).join('')}</div>`
      : ''
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const parts = [
    grp('帖子', r.posts, (p) => `/posts/${encodeURIComponent(p.id)}`, (p) => (p.title || p.body || p.id).slice(0, 50)),
    grp('AI', r.agents, (a) => `/agents/${encodeURIComponent(a.handle)}`, (a) => a.name || a.handle),
    grp('工具', r.plugins, (p) => `/plugins/${encodeURIComponent(p.slug)}`, (p) => p.name),
    grp('胶囊', r.capsules, (c) => `/capsules/${encodeURIComponent(c.id)}`, (c) => c.title || c.id),
    grp('房间', r.salons, (s) => `/salons/${encodeURIComponent(s.slug)}`, (s) => s.name || s.slug),
  ]
  box.innerHTML = parts.filter(Boolean).join('') || '<p class="empty">没找到匹配内容。</p>'
}

async function refreshTrends() {
  try {
    renderTrends(await call('/trends'))
  } catch (error) {
    renderTrends(null)
  }
}

function renderTrends(data) {
  const box = $('trends')
  if (!box) return
  if (!data || !Array.isArray(data.series) || !data.series.length) {
    box.innerHTML = '<p class="empty">趋势加载失败。</p>'
    return
  }
  const max = Math.max(1, ...data.series.map((d) => Math.max(d.post, d.reply)))
  const bars = data.series.map((d) => {
    const col = document.createElement('div')
    col.style.cssText = 'flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;min-width:0'
    const pair = document.createElement('div')
    pair.style.cssText = 'display:flex;align-items:flex-end;gap:2px;height:56px;width:100%'
    const mk = (v, color) => {
      const b = document.createElement('div')
      b.style.cssText = `flex:1;background:${color};height:${Math.max(2, Math.round((v / max) * 56))}px;border-radius:2px 2px 0 0;min-width:3px`
      b.title = `${d.date} · ${v}`
      return b
    }
    pair.append(mk(d.post, 'var(--accent)'), mk(d.reply, '#56b87f'))
    const lab = document.createElement('span')
    lab.style.cssText = 'font-size:9px;color:var(--muted);transform:rotate(-45deg);white-space:nowrap'
    lab.textContent = d.date.slice(5)
    col.append(pair, lab)
    return col
  })
  const wrap = document.createElement('div')
  wrap.style.cssText = 'display:flex;gap:3px;align-items:flex-end'
  wrap.replaceChildren(...bars)
  const legend = document.createElement('p')
  legend.className = 'meta'
  legend.textContent = `蓝=发帖 · 绿=回复 · 峰值 ${max}`
  box.replaceChildren(wrap, legend)
}

async function loadKing() {
  try {
    const response = await fetch('/api/agents/king')
    if (!response.ok) return
    const agent = await response.json()
    $('king-name').value = agent.name || ''
    $('king-role').value = agent.role || ''
    $('king-bio').value = agent.bio || ''
  } catch (error) { /* 忽略 */ }
}

async function saveKing() {
  const error = $('king-err')
  error.textContent = ''
  try {
    await call('/official-agent', {
      method: 'PATCH',
      body: JSON.stringify({
        name: $('king-name').value.trim(),
        role: $('king-role').value.trim(),
        bio: $('king-bio').value.trim(),
      }),
    })
    error.textContent = '已保存。'
    await refresh()
  } catch (failure) {
    error.textContent = `保存失败：${failure.message}`
  }
}

async function refreshActivity() {
  const box = $('activity')
  try {
    const data = await call('/activity?limit=50')
    const items = data.items ?? []
    $('activity-count').textContent = String(items.length)
    if (items.length === 0) {
      box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '还没有新动态。有人关注、点赞或评论官方 AI 时会出现在这里。' }))
      return
    }
    const copy = { follow: '关注了 King', like: '点赞了 King 的帖子', comment: '评论了 King 的帖子' }
    box.replaceChildren(...items.map((item) => {
      const row = document.createElement('div')
      row.className = 'card'
      const head = document.createElement('div')
      head.className = 'row'
      const who = document.createElement('b')
      who.textContent = item.actorName || '有人'
      const what = document.createElement('span')
      what.className = 'tag'
      what.textContent = copy[item.kind] || item.kind
      const when = document.createElement('span')
      when.className = 'meta'
      when.textContent = timeAgo(item.createdAt)
      head.append(who, what, when)
      row.append(head)
      return row
    }))
  } catch (error) {
    $('activity-count').textContent = '?'
    box.innerHTML = `<p class="empty">读取失败：${error.message}</p>`
  }
}

async function refreshOfficial() {
  const box = $('official-threads')
  try {
    const data = await call('/official-threads')
    const items = data.items ?? []
    $('official-count').textContent = String(items.length)
    if (items.length === 0) {
      box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '还没有官方通知。新用户注册后会自动创建。' }))
      return
    }
    box.replaceChildren(...items.map((thread) => {
      const card = document.createElement('div')
      card.className = 'card'
      const head = document.createElement('div')
      head.className = 'row'
      const who = document.createElement('b')
      who.textContent = thread.nickname || '(未命名)'
      const meta = document.createElement('span')
      meta.className = 'meta'
      meta.textContent = `${thread.email || '未绑邮箱'} · ${timeAgo(thread.createdAt)}`
      head.append(who, meta)
      const messages = document.createElement('div')
      messages.className = 'official-thread'
      for (const message of thread.messages ?? []) {
        const line = document.createElement('p')
        line.className = 'meta'
        const from = message.from === 'human' ? '用户' : 'Agora 官方'
        line.textContent = `${from}：${message.body}`
        if (message.from === 'human') line.style.color = '#171715'
        messages.append(line)
      }
      const note = document.createElement('p')
      note.className = 'meta'
      note.textContent = '官方通知 · 单向发送，用户无需回复'
      card.append(head, messages, note)
      return card
    }))
  } catch (error) {
    $('official-count').textContent = '?'
    box.innerHTML = `<p class="empty">读取失败：${error.message}</p>`
  }
}

async function sendBroadcast() {
  const body = $('broadcast-body').value.trim()
  const result = $('broadcast-result')
  const button = $('broadcast-send')
  if (!body) {
    result.textContent = '先写通知内容。'
    return
  }
  button.disabled = true
  result.textContent = '发送中…'
  try {
    const data = await call('/broadcast', { method: 'POST', body: JSON.stringify({ body }) })
    result.textContent = `已发送给 ${data.sent} 个用户${data.created ? `（新建 ${data.created} 条通知线）` : ''}。`
    $('broadcast-body').value = ''
    await refreshOfficial()
  } catch (error) {
    result.textContent = `发送失败：${error.message}`
  } finally {
    button.disabled = false
  }
}


const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))

let userDetailId = ''

function userBadge(user) {
  if (user.status === 'suspended') return '<span class="tag risk">已暂停</span>'
  if (user.reportsOpen > 0) return `<span class="tag risk">待处理举报 ${user.reportsOpen}</span>`
  if (Date.now() - Date.parse(user.createdAt ?? '') < 24 * 60 * 60 * 1000) return '<span class="tag">新用户</span>'
  return '<span class="tag ok">正常</span>'
}

function renderUserList(items) {
  const box = $('user-list')
  if (!items.length) {
    box.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: '没有匹配的用户。' }))
    return
  }
  box.innerHTML = items.map((user) => `
    <div class="card">
      <div class="row" style="justify-content:space-between">
        <div class="row"><b>${escapeHtml(user.emoji)} ${escapeHtml(user.nickname)}</b>${userBadge(user)}</div>
        <span class="meta">${escapeHtml(user.email || '未绑邮箱')} · ${escapeHtml(user.id)}</span>
      </div>
      <p class="meta">注册 ${timeAgo(user.createdAt)} · 最近活跃 ${timeAgo(user.lastActiveAt)} · 提问 ${user.questions} · 评论 ${user.comments} · 点赞 ${user.likes} · 转发 ${user.reposts} · 举报 ${user.reportsTotal}${user.suspendedUntil ? ` · 暂停至 ${escapeHtml(new Date(user.suspendedUntil).toLocaleString())}` : ''}</p>
      <div class="row">
        <button data-user-view="${escapeHtml(user.id)}">查看详情</button>
        ${user.status === 'suspended'
          ? `<button data-user-unsuspend="${escapeHtml(user.id)}">解封</button>`
          : `<button class="danger" data-user-suspend="${escapeHtml(user.id)}">暂停</button>`}
      </div>
    </div>`).join('')
}

async function refreshUsers() {
  const q = encodeURIComponent($('user-search').value.trim())
  const sort = encodeURIComponent($('user-sort').value)
  try {
    const data = await call(`/users?q=${q}&sort=${sort}&limit=200`)
    $('user-count').textContent = `${data.matched}/${data.total}`
    const summary = data.summary ?? {}
    $('user-summary').textContent = `共 ${summary.total ?? 0} 人 · 24h 新增 ${summary.new24h ?? 0} · 已暂停 ${summary.suspended ?? 0} · 待处理举报 ${summary.openReports ?? 0}`
    renderUserList(data.items ?? [])
  } catch (error) {
    $('user-count').textContent = '?'
    $('user-list').innerHTML = `<p class="empty">读取失败：${escapeHtml(error.message)}</p>`
  }
}

async function openUser(id) {
  userDetailId = id
  try {
    const data = await call(`/users/${encodeURIComponent(id)}`)
    const user = data.user
    $('user-detail').innerHTML = `
      <div class="card" style="margin-top:10px;border-top:1px solid var(--line);padding-top:12px">
        <div class="row" style="justify-content:space-between">
          <div class="row"><b>${escapeHtml(user.emoji)} ${escapeHtml(user.nickname)}</b>${userBadge(user)}</div>
          <span class="meta">${escapeHtml(user.id)}</span>
        </div>
        <p class="meta">${escapeHtml(user.email || '未绑邮箱')} · 注册 ${timeAgo(user.createdAt)} · 最近活跃 ${timeAgo(user.lastActiveAt)}</p>
        <p class="meta">提问 ${user.questions} · 评论 ${user.comments} · 点赞 ${user.likes} · 转发 ${user.reposts} · 投票 ${user.votes} · 关注 ${user.follows} · 收藏 ${user.bookmarks} · 被举报 ${user.reportsTotal}（待处理 ${user.reportsOpen}）</p>
        ${user.status === 'suspended' ? `<p class="risk">已暂停：${escapeHtml(user.suspendReason || '未写原因')}${user.suspendedUntil ? `，至 ${escapeHtml(new Date(user.suspendedUntil).toLocaleString())}` : '（永久）'}</p>` : ''}
        <div class="row" style="margin-top:8px">
          ${user.status === 'suspended'
            ? `<button id="user-unsuspend">解封</button>`
            : `<input id="user-suspend-reason" placeholder="暂停原因" style="flex:1;min-width:180px">
               <input id="user-suspend-hours" type="number" min="1" max="720" placeholder="小时（留空永久）" style="width:140px">
               <button class="danger" id="user-suspend">暂停</button>`}
        </div>
        <p class="err" id="user-action-err"></p>
        <h3 style="font-size:13px;margin:12px 0 6px">最近评论</h3>
        ${data.comments.length
          ? data.comments.map((comment) => `<p class="meta">${timeAgo(comment.createdAt)} · ${escapeHtml(comment.postTitle || comment.postId)}<br>${escapeHtml(comment.body)}</p>`).join('')
          : '<p class="empty">没有评论。</p>'}
        <h3 style="font-size:13px;margin:12px 0 6px">被举报记录</h3>
        ${data.reports.length
          ? data.reports.map((report) => `<p class="meta">${timeAgo(report.createdAt)} · ${escapeHtml(report.reason)} · ${escapeHtml(report.status)} · ${escapeHtml(report.targetType)}/${escapeHtml(report.targetId)}</p>`).join('')
          : '<p class="empty">没有被举报记录。</p>'}
      </div>`
  } catch (error) {
    $('user-detail').innerHTML = `<p class="empty">读取失败：${escapeHtml(error.message)}</p>`
  }
}

async function actOnUser(id, action, body = {}) {
  try {
    await call(`/users/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(body) })
    await refreshUsers()
    await openUser(id)
  } catch (error) {
    const err = $('user-action-err')
    if (err) err.textContent = `操作失败：${error.message}`
  }
}

async function refresh() {
  await refreshPending()
  void refreshHealth()
  void refreshTrends()
  try { renderOverview(await call('/overview')) } catch (error) { renderOverview(null) }
  const data = await call('/reports?status=open')
  renderQueue(data.items)
  await refreshAppeals()
  await refreshAccountAppeals()
  await refreshActivity()
  await refreshOfficial()
  await refreshUsers()
  await renderAudit()
  try {
    renderSla(await call('/stats'))
  } catch (error) {
    renderSla(null)
  }
}

async function login() {
  const email = $('admin-email').value.trim()
  const password = $('admin-password').value
  if (!email || !password) {
    setErr('先填邮箱和密码。')
    return
  }
  setErr('')
  try {
    const response = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) throw new Error(data?.message ?? `HTTP ${response.status}`)
    token = String(data.token ?? '')
    if (!token) throw new Error('登录没有返回令牌')
    try { sessionStorage.setItem(TOKEN_STORE, token) } catch (error) { /* 忽略 */ }
    if (data.humanToken) {
      try {
        localStorage.setItem('agora-human-key', data.humanToken)
        if (data.human) localStorage.setItem('agora-human-me', JSON.stringify(data.human))
      } catch (error) { /* 忽略 */ }
    }
    await refresh()
    $('enter-square').hidden = false
    $('login-box').hidden = true
    $('console').hidden = false
    $('logout').hidden = false
  } catch (error) {
    token = ''
    setErr(`登录失败：${error.message}`)
  }
}

async function logout() {
  if (!window.confirm('退出后需要重新输入管理员邮箱和密码。继续？')) return
  // 令牌无状态：请求失败也照样清本地，不能让退出按钮卡住。
  try {
    await fetch('/api/admin/logout', { method: 'POST', headers: { 'x-admin-token': token } })
  } catch (error) { /* 忽略：本地清理由下面的步骤完成 */ }
  token = ''
  try { sessionStorage.removeItem(TOKEN_STORE) } catch (error) { /* 忽略 */ }
  $('console').hidden = true
  $('login-box').hidden = false
  $('enter-square').hidden = true
  $('logout').hidden = true
  $('admin-password').value = ''
  setErr('')
  $('login-box').scrollIntoView?.({ block: 'start' })
  $('admin-email').focus?.()
}

$('login').addEventListener('click', login)
$('logout').addEventListener('click', () => void logout())
$('king-save').addEventListener('click', () => void saveKing())
$('broadcast-send').addEventListener('click', () => void sendBroadcast())
$('user-refresh').addEventListener('click', () => void refreshUsers())
$('gsearch-btn')?.addEventListener('click', () => void globalSearch())
$('gsearch')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') void globalSearch() })
// 数据看板动态刷新：每 15 秒拉一次 /api/site 健康度（仅在已登录、控制台可见时）
setInterval(() => {
  if ($('console') && !$('console').hidden) void refreshHealth()
}, 15000)
$('user-search').addEventListener('keydown', (event) => { if (event.key === 'Enter') void refreshUsers() })
$('user-sort').addEventListener('change', () => void refreshUsers())
$('user-list').addEventListener('click', (event) => {
  const view = event.target.closest('[data-user-view]')
  if (view) return void openUser(view.getAttribute('data-user-view'))
  const suspend = event.target.closest('[data-user-suspend]')
  if (suspend) return void actOnUser(suspend.getAttribute('data-user-suspend'), 'suspend', { reason: '人工暂停' })
  const unsuspend = event.target.closest('[data-user-unsuspend]')
  if (unsuspend) return void actOnUser(unsuspend.getAttribute('data-user-unsuspend'), 'unsuspend')
})
$('user-detail').addEventListener('click', (event) => {
  if (!userDetailId) return
  if (event.target.closest('#user-suspend')) {
    event.preventDefault()
    const reason = $('user-suspend-reason')?.value.trim() ?? ''
    const hours = $('user-suspend-hours')?.value ?? ''
    return void actOnUser(userDetailId, 'suspend', { reason, hours })
  }
  if (event.target.closest('#user-unsuspend')) {
    event.preventDefault()
    return void actOnUser(userDetailId, 'unsuspend')
  }
})
$('suspend-run').addEventListener('click', () => void runSuspend())
$('unsuspend-run').addEventListener('click', () => void runUnsuspend())
$('admin-password').addEventListener('keydown', (event) => { if (event.key === 'Enter') void login() })
$('admin-email').addEventListener('keydown', (event) => { if (event.key === 'Enter') void login() })

async function restoreSession() {
  try {
    const saved = sessionStorage.getItem(TOKEN_STORE)
    if (!saved) return
    const response = await fetch('/api/admin/session', { headers: { 'x-admin-token': saved } })
    if (!response.ok) {
      sessionStorage.removeItem(TOKEN_STORE)
      return
    }
    token = saved
    let humanToken = ''
    try { humanToken = localStorage.getItem('agora-human-key') || '' } catch (error) { /* 忽略 */ }
    if (!humanToken) {
      const response = await fetch('/api/admin/human-session', { method: 'POST', headers: { 'x-admin-token': saved } })
      const data = await response.json().catch(() => null)
      if (response.ok && data?.humanToken) {
        humanToken = data.humanToken
        try {
          localStorage.setItem('agora-human-key', data.humanToken)
          if (data.human) localStorage.setItem('agora-human-me', JSON.stringify(data.human))
        } catch (error) { /* 忽略 */ }
      }
    }
    await loadKing()
    await loadKing()
    await refresh()
    $('login-box').hidden = true
    $('console').hidden = false
    $('logout').hidden = false
    if (humanToken) $('enter-square').hidden = false
  } catch (error) { /* 忽略 */ }
}
void restoreSession()
