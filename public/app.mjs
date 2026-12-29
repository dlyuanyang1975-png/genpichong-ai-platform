import { LANGUAGES, getSavedLang, setSavedLang, getLangDir, getSlashCommands, t } from './i18n.mjs'
import { initWebPet } from './web-pet.mjs'

const state = {
  lang: getSavedLang(),
  theme: localStorage.getItem('gpc_theme') || 'dark',
  fontSize: localStorage.getItem('gpc_font_size') || '14',
  sendKey: localStorage.getItem('gpc_send_key') || 'ctrl-enter', // ctrl-enter | enter
  csrf: '',
  username: '',
  projectId: 'default',
  projects: [],
  agents: [],
  tasks: [],
  quotas: [],
  memories: [],
  adapterTypes: [],
  providerPresets: [],
  selectedAgentId: 'muse',
  selectedTaskId: null,
  botTaskMemory: {}, // 记录每个 BOT 各自上次打开的任务 ID，切 BOT 时独立隔离不串台
  selectedTaskDetail: null,
  streamingByTask: {}, // { [taskId]: { agentId, content } } 实时流式输出草稿
  lastDispatch: null,
  inspectorTab: 'tasks',
  sse: null
}

const $ = (sel) => document.querySelector(sel)
const tr = (key) => t(state.lang, key)
const esc = (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

function applyUserPreferences() {
  document.documentElement.dataset.theme = state.theme === 'light' ? 'light' : 'dark'
  document.documentElement.style.setProperty('--font-size', `${Number(state.fontSize) || 14}px`)
}

function applyStaticI18n() {
  applyUserPreferences()
  document.documentElement.lang = state.lang
  document.documentElement.dir = getLangDir(state.lang)
  document.title = tr('appTitle')
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = tr(el.dataset.i18n)
  })
  const input = $('#composer-input')
  if (input) input.placeholder = tr('composerPlaceholder')
  const pwd = document.querySelector('#login-form input[name="password"]')
  if (pwd) pwd.placeholder = tr('passwordPlaceholder')
  const optsHtml = LANGUAGES.map((l) => `<option value="${l.code}" ${l.code === state.lang ? 'selected' : ''}>${l.label}</option>`).join('')
  for (const id of ['#login-lang-select', '#lang-select', '#top-lang-select']) {
    const sel = $(id)
    if (sel) {
      sel.innerHTML = optsHtml
      sel.onchange = (e) => {
        state.lang = e.target.value
        setSavedLang(state.lang)
        applyStaticI18n()
        if (state.username) {
          $('#user-label').textContent = `${tr('loggedInAs')}${state.username}`
          renderAll()
        }
      }
    }
  }
}

function toast(msg) {
  const el = $('#toast')
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => el.classList.add('hidden'), 2800)
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && state.csrf) headers['X-CSRF-Token'] = state.csrf
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`)
  return data
}

function formatResetCountdown(ts) {
  if (!ts) return tr('resetAnytime')
  if (ts <= Date.now()) return '已到重置时间'
  const diffMin = Math.round((ts - Date.now()) / 60_000)
  const d = new Date(ts)
  const exact = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (diffMin < 60) return `${diffMin}分钟后重置（${exact}）`
  const hours = Math.floor(diffMin / 60)
  if (hours < 48) return `${hours}小时后重置（${exact}）`
  const days = Math.floor(hours / 24)
  return `${days}天后重置（${exact}）`
}

function toDatetimeLocalValue(ts) {
  if (!ts || ts <= 0) return ''
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function quotaDotClass(status) {
  if (status === 'abundant') return 'dot-green'
  if (status === 'tight') return 'dot-yellow'
  if (status === 'exhausted') return 'dot-red'
  return 'dot-gray'
}

function quotaLabel(status) {
  return { abundant: tr('quotaAbundant'), tight: tr('quotaTight'), exhausted: tr('quotaExhausted') }[status] || tr('quotaUnknown')
}

function statusLabel(status) {
  return {
    pending: tr('statusPending'),
    in_progress: tr('statusInProgress'),
    in_review: tr('statusInReview'),
    blocked: tr('statusBlocked'),
    done: tr('statusDone')
  }[status] || status
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制到剪贴板，可直接粘贴给该 BOT')
  } catch {
    toast('复制失败，请手动选中复制')
  }
}

// ---------------- 初始化与实时推送 ----------------
async function init() {
  applyStaticI18n()
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  }
  const me = await api('/api/auth/me')
  if (!me.authenticated) {
    $('#login-form')?.classList.remove('hidden')
    $('#force-password-form')?.classList.add('hidden')
    $('#login-view').classList.remove('hidden')
    $('#app-view').classList.add('hidden')
    return
  }
  state.csrf = me.csrf
  state.username = me.username
  if (me.mustChangePassword) {
    $('#login-form')?.classList.add('hidden')
    $('#force-password-form')?.classList.remove('hidden')
    $('#login-view').classList.remove('hidden')
    $('#app-view').classList.add('hidden')
    return
  }
  $('#login-form')?.classList.remove('hidden')
  $('#force-password-form')?.classList.add('hidden')
  $('#user-label').textContent = `${tr('loggedInAs')}${me.username}`
  $('#login-view').classList.add('hidden')
  $('#app-view').classList.remove('hidden')
  initWebPet()
  await refreshAll()
  connectSse()
}

function connectSse() {
  if (state.sse) state.sse.close()
  const es = new EventSource('/api/events')
  state.sse = es
  const reload = () => refreshAll(false)
  for (const evt of ['task:created', 'task:updated', 'task:event', 'task:handoff', 'task:reviewed', 'agent:registered', 'agent:updated', 'agent:presence', 'quota:updated', 'memory:created', 'memory:updated']) {
    es.addEventListener(evt, reload)
  }
  es.addEventListener('task:stream', (e) => {
    try {
      const { taskId, agentId, content } = JSON.parse(e.data)
      if (!content) delete state.streamingByTask[taskId]
      else state.streamingByTask[taskId] = { agentId, content }
      if (taskId === state.selectedTaskId) renderTimeline()
    } catch {}
  })
  es.onerror = () => { $('#sse-dot').style.background = '#f59e0b' }
  es.onopen = () => { $('#sse-dot').style.background = '#22c55e' }
}

function tasksForAgent(agentId) {
  return state.tasks.filter((t) =>
    t.lead?.agent_id === agentId ||
    (t.collaborators || []).some((c) => c.agent_id === agentId)
  )
}

async function selectAgentWorkspace(agentId) {
  state.selectedAgentId = agentId
  state.lastDispatch = null
  const myTasks = tasksForAgent(agentId)
  const rememberedId = state.botTaskMemory[agentId]
  const validRemembered = myTasks.find((t) => t.id === rememberedId)
  const nextTaskId = validRemembered?.id || myTasks[0]?.id || null
  state.selectedTaskId = nextTaskId
  state.botTaskMemory[agentId] = nextTaskId
  if (nextTaskId) {
    state.selectedTaskDetail = await api(`/api/tasks/${nextTaskId}`).catch(() => null)
  } else {
    state.selectedTaskDetail = null
  }
  switchMobilePane('chat')
  renderAll()
}

async function refreshAll(resetSelection = false) {
  const data = await api(`/api/bootstrap?projectId=${encodeURIComponent(state.projectId)}`)
  Object.assign(state, {
    projects: data.projects,
    agents: data.agents,
    tasks: data.tasks,
    quotas: data.quotas,
    memories: data.memories,
    adapterTypes: data.adapterTypes,
    providerPresets: data.providerPresets
  })

  if (!state.agents.some((a) => a.id === state.selectedAgentId) && state.agents.length) {
    state.selectedAgentId = state.agents[0].id
  }

  const myTasks = tasksForAgent(state.selectedAgentId)
  if (resetSelection) {
    state.selectedTaskId = myTasks[0]?.id || null
  } else if (state.selectedTaskId && !myTasks.some((t) => t.id === state.selectedTaskId)) {
    // 严格隔离：当前 BOT 名下没有这个任务时，不串台展示其他 BOT 的任务
    state.selectedTaskId = myTasks[0]?.id || null
  } else if (!state.selectedTaskId && myTasks.length > 0 && state.botTaskMemory[state.selectedAgentId] !== null) {
    state.selectedTaskId = myTasks[0].id
  }

  if (state.selectedTaskId) {
    state.botTaskMemory[state.selectedAgentId] = state.selectedTaskId
    state.selectedTaskDetail = await api(`/api/tasks/${state.selectedTaskId}`).catch(() => null)
  } else {
    state.selectedTaskDetail = null
  }
  renderAll()
}

// ---------------- 渲染逻辑 ----------------
function renderAll() {
  renderProjects()
  renderBotList()
  renderChatHeader()
  renderTaskContextBar()
  renderTimeline()
  renderSubscriptionBar()
  renderSharedTasks()
  renderMemories()
  renderQuotas()
}

function renderProjects() {
  const sel = $('#project-select')
  sel.innerHTML = state.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === state.projectId ? 'selected' : ''}>${esc(p.name)}${p.workspaceDir ? ' 📁' : ''}</option>`).join('')
  const current = state.projects.find((p) => p.id === state.projectId)
  const banner = $('#project-banner')
  if (banner && current) {
    const langOpts = LANGUAGES.map((l) => `<option value="${l.code}" ${l.code === state.lang ? 'selected' : ''}>${l.label}</option>`).join('')
    banner.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap">
        <span style="color:#93c5fd;font-weight:700">${tr('currentProject')}${esc(current.name)}</span>
        <span class="muted">${current.workspaceDir ? `${tr('workspaceLabel')}${esc(current.workspaceDir)}` : tr('workspaceUnbound')}</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
        <button type="button" class="btn-ghost btn-xs" id="btn-banner-edit-proj">${tr('bindOrCreateProj')}</button>
        <select id="top-lang-select" class="project-select" style="width:auto;max-width:155px;margin:0;padding:3px 8px" aria-label="Language">${langOpts}</select>
      </div>
    `
    $('#btn-banner-edit-proj')?.addEventListener('click', () => openProjectModal('edit'))
    $('#top-lang-select')?.addEventListener('change', (e) => {
      state.lang = e.target.value
      setSavedLang(state.lang)
      applyStaticI18n()
      $('#user-label').textContent = `${tr('loggedInAs')}${state.username}`
      renderAll()
    })
  }
}

const BRAND_LOGOS = {
  muse: { src: '/icon.png', bg: '#0b1220', full: true },
  codex: { src: '/logos/openai.svg', bg: '#0f172a', invert: true },
  gpt: { src: '/logos/openai.svg', bg: '#10a37f', invert: true },
  grok: { src: '/logos/grok.svg', bg: '#000000', invert: true },
  antigravity: { src: '/logos/antigravity.svg', bg: '#ffffff' },
  gemini: { src: '/logos/gemini.svg', bg: '#ffffff' },
  claude: { src: '/logos/claude.svg', bg: '#fdf2ec' },
  deepseek: { src: '/logos/deepseek.svg', bg: '#eef2ff' },
  minimax: { src: '/logos/minimax.svg', bg: '#ffffff' },
  dot: { src: '/logos/openai.svg', bg: '#6366f1', invert: true },
  doubao: { src: '/logos/doubao.svg', bg: '#ffffff' },
  qwen: { src: '/logos/qwen.svg', bg: '#ffffff' },
  kimi: { src: '/logos/kimi.svg', bg: '#111827' },
  zhipu: { src: '/logos/zhipu.svg', bg: '#ffffff' }
}

function renderAgentAvatar(agent, size = '') {
  if (!agent) return `<span class="bot-avatar">🤖</span>`
  const key = String(agent.id || '').toLowerCase()
  const prov = String(agent.provider || '').toLowerCase()
  const logo = BRAND_LOGOS[key]
    || (prov === 'openai' ? BRAND_LOGOS.gpt
      : prov === 'anthropic' ? BRAND_LOGOS.claude
      : prov === 'xai' ? BRAND_LOGOS.grok
      : prov === 'google' ? BRAND_LOGOS.gemini
      : prov === 'deepseek' ? BRAND_LOGOS.deepseek
      : prov === 'minimax' ? BRAND_LOGOS.minimax
      : prov === 'bytedance' ? BRAND_LOGOS.doubao
      : prov === 'alibaba' ? BRAND_LOGOS.qwen
      : prov === 'moonshot' ? BRAND_LOGOS.kimi
      : prov === 'zhipu' ? BRAND_LOGOS.zhipu
      : null)
  if (!logo) return `<span class="bot-avatar">${esc(agent.avatar || '🤖')}</span>`
  const cls = ['brand-avatar', size, logo.full ? 'full' : '', logo.invert ? 'invert' : ''].filter(Boolean).join(' ')
  return `<span class="${cls}" style="background:${logo.bg}"><img src="${logo.src}" alt="${esc(agent.name || key)}" loading="lazy" /></span>`
}

function renderBotList() {
  const el = $('#bot-list')
  el.innerHTML = state.agents.map((a) => {
    const q = a.quotas?.[0]
    const dotCls = q ? quotaDotClass(q.status) : 'dot-gray'
    const qText = q ? `${quotaLabel(q.status)} · ${formatResetCountdown(q.nextResetAt)}` : tr('quotaUnknown')
    const active = a.id === state.selectedAgentId ? 'active' : ''
    return `
      <button class="bot-item ${active}" data-agent-id="${esc(a.id)}">
        ${renderAgentAvatar(a)}
        <div class="bot-meta">
          <div class="bot-name-row">
            <span class="bot-name">${esc(a.name)}</span>
            <span class="pill">${a.activeTaskCount} ${tr('tasksUnit')}</span>
          </div>
          <div class="bot-sub">
            <span class="dot ${dotCls}"></span>
            <span>${esc(qText)}</span>
          </div>
        </div>
      </button>
    `
  }).join('')
}

const CLI_MODEL_OPTIONS = {
  codex: [
    ['', '默认（订阅推荐）'],
    ['gpt-6.3-astra', 'gpt-6.3-astra'],
    ['gpt-6.2-astra', 'gpt-6.2-astra'],
    ['gpt-6.2-sol', 'gpt-6.2-sol'],
    ['gpt-6.1-terra', 'gpt-6.1-terra'],
    ['gpt-6-astra', 'gpt-6-astra'],
    ['gpt-5.6-luna', 'gpt-5.6-luna']
  ],
  agy: [
    ['', '默认（订阅推荐）'],
    ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
    ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
    ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
    ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
    ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
    ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
    ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
    ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
    ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
    ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)']
  ],
  grok: [
    ['', '默认（Grok 订阅推荐）'],
    ['grok-4', 'grok-4'],
    ['grok-3', 'grok-3'],
    ['grok-3-mini', 'grok-3-mini']
  ],
  deepseek: [
    ['deepseek-chat', 'DeepSeek-V3（快速通用）'],
    ['deepseek-reasoner', 'DeepSeek-R1（深度推理）']
  ],
  mmx: [
    ['', '默认（MiniMax-M3.1-Flash）'],
    ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash'],
    ['MiniMax-M2.5', 'MiniMax-M2.5'],
    ['MiniMax-M2.5-highspeed', 'MiniMax-M2.5-highspeed（极速）']
  ],
  claude: [
    ['', '默认（Claude Code 订阅推荐）'],
    ['opus', 'Claude Opus（旗舰深度）'],
    ['sonnet', 'Claude Sonnet（均衡主力）'],
    ['haiku', 'Claude Haiku（极速轻量）']
  ],
  claudeAgy: [
    ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High · 主力)'],
    ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
    ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low · 快速)'],
    ['claude-opus-5-5-high', 'Claude Opus 5.5 (High · 旗舰)'],
    ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
    ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)']
  ]
}

async function handleModelChange(agent, model) {
  try {
    await api(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      body: { adapterConfig: { ...agent.adapterConfig, model } }
    })
    toast(model ? `${agent.name} 模型已切换为 ${model}` : `${agent.name} 已恢复订阅默认模型`)
    await refreshAll()
  } catch (err) {
    toast(err.message)
  }
}

function renderChatHeader() {
  const agent = state.agents.find((a) => a.id === state.selectedAgentId)
  if (!agent) return
  const q = agent.quotas?.[0]
  const launchUrl = agent.adapterConfig?.launchUrl
  const subName = agent.adapterConfig?.subscription || agent.adapterType
  const cli = agent.adapterConfig?.cli
  const currentModel = agent.adapterConfig?.model || ''
  const modelKey = agent.adapterType === 'local-cli'
    ? (agent.id === 'claude' && cli === 'agy' ? 'claudeAgy' : cli)
    : (agent.provider === 'deepseek' ? 'deepseek' : null)
  const modelList = modelKey ? (CLI_MODEL_OPTIONS[modelKey] || [['', '默认']]) : null
  const modelOptions = modelList
    ? [
        ...modelList,
        ...(currentModel && !modelList.some(([v]) => v === currentModel) ? [[currentModel, currentModel]] : [])
      ].map(([v, label]) => `<option value="${esc(v)}" ${v === currentModel ? 'selected' : ''}>${esc(label)}</option>`).join('')
    : ''

  // 同步更新底部输入框正上方的高亮模型版本与速度档位选择器
  const wrap = $('#composer-model-wrap')
  const bottomSel = $('#composer-model-select')
  const speedSel = $('#composer-speed-select')
  if (wrap && bottomSel) {
    if (modelList) {
      wrap.classList.remove('hidden')
      bottomSel.innerHTML = modelOptions
      bottomSel.onchange = (e) => handleModelChange(agent, e.target.value)
      if (speedSel) {
        speedSel.value = agent.adapterConfig?.speedMode || 'fast'
        speedSel.onchange = async (e) => {
          const speedMode = e.target.value
          await api(`/api/agents/${agent.id}`, {
            method: 'PATCH',
            body: { adapterConfig: { ...agent.adapterConfig, speedMode } }
          })
          toast(speedMode === 'fast' ? `${agent.name} 已切到 ⚡ 快速响应模式` : `${agent.name} 已切到 🧠 深度思考模式`)
          await refreshAll()
        }
      }
    } else {
      wrap.classList.add('hidden')
      bottomSel.onchange = null
      if (speedSel) speedSel.onchange = null
    }
  }

  $('#chat-header').innerHTML = `
    <div class="chat-bot-info">
      ${renderAgentAvatar(agent, 'lg')}
      <div>
        <div style="font-weight:700;font-size:15px">${esc(agent.name)} <span class="pill">${esc(subName)}</span></div>
        <div class="muted">${agent.capabilities.map(esc).join(' · ') || '通用智能体'} ${q ? `| 额度：${quotaLabel(q.status)}（${esc(q.remainingHint || formatResetCountdown(q.nextResetAt))}）` : ''}</div>
      </div>
    </div>
    <div class="chat-actions">
      ${modelList ? `<select id="model-version-select" class="model-select" title="Switch model">${modelOptions}</select>` : ''}
      ${launchUrl ? `<a class="btn-ghost btn-sm" href="${esc(launchUrl)}" target="_blank" rel="noopener" style="text-decoration:none">${tr('openSubPage')}</a>` : ''}
      <button type="button" class="btn-ghost btn-sm" id="btn-bot-settings">${tr('botSettings')}</button>
    </div>
  `
  $('#model-version-select')?.addEventListener('change', (e) => handleModelChange(agent, e.target.value))
  $('#btn-bot-settings')?.addEventListener('click', () => openBotSettingsModal(agent))
}

function renderTaskContextBar() {
  const agent = state.agents.find((a) => a.id === state.selectedAgentId)
  const myTasks = tasksForAgent(state.selectedAgentId)
  const t = state.selectedTaskDetail
  const bar = $('#task-context-bar')
  if (!t) {
    bar.innerHTML = `
      <span class="muted">${esc(agent?.avatar || '🤖')} <strong>${esc(agent?.name || '')}</strong> 专属工作区 — 当前暂无会话，直接在下方说话即可开启新对话。</span>
      ${myTasks.length ? `<button type="button" class="btn-ghost btn-xs" id="btn-open-latest">打开最近任务 (#${myTasks[0].id})</button>` : ''}
    `
    $('#btn-open-latest')?.addEventListener('click', async () => {
      state.selectedTaskId = myTasks[0].id
      state.botTaskMemory[state.selectedAgentId] = myTasks[0].id
      state.selectedTaskDetail = await api(`/api/tasks/${myTasks[0].id}`)
      renderAll()
    })
    $('#send-mode-current-label').textContent = `${tr('createDedicatedTask')} ${agent?.name || ''}`
    return
  }
  $('#send-mode-current-label').textContent = `${tr('continueTask')} #${t.id} ${t.title.slice(0, 14)}`
  const collabNames = t.collaborators.map((c) => c.agent_name).join('、')
  const taskSwitcher = myTasks.length > 1
    ? `<select id="bot-task-switcher" class="project-select" style="max-width:170px">${myTasks.map((item) => `<option value="${item.id}" ${item.id === t.id ? 'selected' : ''}>#${item.id} ${esc(item.title.slice(0, 16))}</option>`).join('')}</select>`
    : `<strong>#${t.id} ${esc(t.title)}</strong>`
  const stallBadge = t.stallReason
    ? `<span class="pill" style="background:rgba(239,68,68,.15);color:#f87171;border:1px solid rgba(239,68,68,.35)" title="${esc(t.stallReason)}">⏸ 卡住：${esc(formatStallReason(t.stallReason))}</span>`
    : ''
  const stepBadge = t.stepCount > 0
    ? `<span class="pill">🪜 ${t.currentStepTitle ? esc(t.currentStepTitle) : `${t.stepCount} 步`}</span>`
    : ''
  const activityHint = t.lastActivityAt
    ? `<span class="muted" style="font-size:11px">上次活动 ${esc(formatRelativeTime(t.lastActivityAt))}</span>`
    : ''

  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
      ${taskSwitcher}
      <span class="pill pill-status-${esc(t.status)}">${statusLabel(t.status)}</span>
      <span class="pill pill-lead">${tr('leadLabel')}${esc(t.lead?.agent_name || tr('unassigned'))}</span>
      ${collabNames ? `<span class="pill">${tr('collabLabel')}${esc(collabNames)}</span>` : ''}
      ${stepBadge}
      ${stallBadge}
      ${activityHint}
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      <button type="button" class="btn-ghost btn-xs" id="btn-new-chat-here">${tr('newChatHere')}</button>
      <button type="button" class="btn-ghost btn-xs" id="btn-steps">🪜 步骤/重跑</button>
      <button type="button" class="btn-ghost btn-xs" id="btn-steer">🧭 转向/叫停</button>
      <button type="button" class="btn-ghost btn-xs" id="btn-copy-pack">${tr('copyPack')}</button>
      <button type="button" class="btn-ghost btn-xs" id="btn-switch-lead">${tr('switchLead')}</button>
      <button type="button" class="btn-ghost btn-xs" id="btn-handoff">${tr('handoff')}</button>
      <button type="button" class="btn-ghost btn-xs" id="btn-review">${tr('review')}</button>
    </div>
  `
  $('#bot-task-switcher')?.addEventListener('change', async (e) => {
    const id = Number(e.target.value)
    state.selectedTaskId = id
    state.botTaskMemory[state.selectedAgentId] = id
    state.selectedTaskDetail = await api(`/api/tasks/${id}`)
    renderAll()
  })
  $('#btn-new-chat-here')?.addEventListener('click', () => {
    state.selectedTaskId = null
    state.selectedTaskDetail = null
    state.botTaskMemory[state.selectedAgentId] = null
    renderAll()
    $('#composer-input').focus()
  })
  $('#btn-steps')?.addEventListener('click', () => openStepsModal(t))
  $('#btn-steer')?.addEventListener('click', () => openSteerModal(t))
  $('#btn-copy-pack')?.addEventListener('click', async () => {
    const pack = await api(`/api/tasks/${t.id}/context`)
    copyText(pack.markdown)
  })
  $('#btn-switch-lead')?.addEventListener('click', () => openSwitchLeadModal(t))
  $('#btn-handoff')?.addEventListener('click', () => openHandoffModal(t))
  $('#btn-review')?.addEventListener('click', () => openReviewModal(t))
}

function renderTimeline() {
  const el = $('#timeline')
  const t = state.selectedTaskDetail
  const agent = state.agents.find((a) => a.id === state.selectedAgentId)
  if (!t) {
    el.innerHTML = `
      <div class="msg msg-system" style="margin:auto;padding:20px 24px">
        <div style="display:flex;justify-content:center;margin-bottom:10px">${renderAgentAvatar(agent, 'xl')}</div>
        <div style="font-size:15px;font-weight:700;color:var(--text);margin-bottom:6px">${esc(agent?.name || 'BOT')} · ${tr('dedicatedTitle')}</div>
        <div>${tr('dedicatedDesc')}</div>
      </div>`
    return
  }

  const artifactsById = new Map(t.artifacts.map((a) => [a.id, a]))
  const stream = state.streamingByTask[t.id]
  const streamHtml = stream?.content ? (() => {
    const a = state.agents.find((x) => x.id === stream.agentId)
    const who = a ? `${a.avatar} ${a.name}（正在输出...）` : `${stream.agentId}（正在输出...）`
    return `<div class="msg msg-agent" style="border-color:var(--primary)"><div class="msg-head"><span>${esc(who)}</span><span>实时</span></div><div>${esc(stream.content)}</div></div>`
  })() : ''

  el.innerHTML = t.events.map((e) => {
    const time = new Date(e.created_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    if (e.actor_type === 'system' || ['system', 'role_change', 'handoff', 'status_change', 'review', 'compact'].includes(e.event_type)) {
      return `<div class="msg msg-system">[${time}] ${esc(e.content)}</div>`
    }
    const isUser = e.actor_type === 'user'
    const agent = state.agents.find((a) => a.id === e.actor_id)
    const who = isUser ? (state.username || '管理员') : (agent ? `${agent.avatar} ${agent.name}` : e.actor_id)
    const art = e.meta?.artifactId ? artifactsById.get(e.meta.artifactId) : null
    return `
      <div class="msg ${isUser ? 'msg-user' : 'msg-agent'}">
        <div class="msg-head"><span>${esc(who)}</span><span>${time}</span></div>
        <div>${esc(e.content)}</div>
        ${art ? `<div class="artifact-box"><strong>📦 ${esc(art.title)}</strong>\n${esc(art.content)}</div>` : ''}
      </div>
    `
  }).join('') + streamHtml
  el.scrollTop = el.scrollHeight
}

function renderSubscriptionBar() {
  const bar = $('#subscription-bar')
  const d = state.lastDispatch
  if (!d || !d.clipboardPrompt) {
    bar.classList.add('hidden')
    return
  }
  bar.classList.remove('hidden')
  bar.innerHTML = `
    <span>✨ ${esc(d.note || '已生成订阅派活上下文包（含共享记忆与上游产物）')}</span>
    <div style="display:flex;gap:6px">
      <button type="button" class="btn-primary btn-xs" id="btn-sub-copy">📋 复制派活包</button>
      ${d.launchUrl ? `<a class="btn-ghost btn-xs" href="${esc(d.launchUrl)}" target="_blank" rel="noopener" style="text-decoration:none">↗ 打开订阅页</a>` : ''}
      <button type="button" class="btn-ghost btn-xs" id="btn-sub-dismiss">收起</button>
    </div>
  `
  $('#btn-sub-copy')?.addEventListener('click', () => copyText(d.clipboardPrompt))
  $('#btn-sub-dismiss')?.addEventListener('click', () => { state.lastDispatch = null; renderSubscriptionBar() })
}

function renderSharedTasks() {
  $('#task-count-label').textContent = `${tr('sharedTasksCount')}（${state.tasks.length}）`
  const el = $('#shared-task-list')
  if (!state.tasks.length) {
    el.innerHTML = `<div class="muted">${tr('noSharedTasks')}</div>`
    return
  }
  el.innerHTML = state.tasks.map((t) => `
    <div class="card ${t.id === state.selectedTaskId ? 'selected' : ''}" data-task-id="${t.id}">
      <div class="card-title">#${t.id} ${esc(t.title)}</div>
      <div class="muted">${esc(t.goal || '无补充目标').slice(0, 70)}</div>
      <div class="card-row">
        <span class="pill pill-lead">👑 ${esc(t.lead?.agent_name || '未指派')}</span>
        <span class="pill pill-status-${esc(t.status)}">${statusLabel(t.status)}</span>
        ${t.stallReason ? `<span class="pill" style="background:rgba(239,68,68,.15);color:#f87171">⏸ 卡住</span>` : ''}
        <span class="muted">📦 ${t.artifactCount}</span>
      </div>
    </div>
  `).join('')
}

function renderMemories() {
  const el = $('#memory-list')
  const kindMap = { canon: '🔒 铁律', decision: '📌 决策', fact: '💡 事实' }
  el.innerHTML = state.memories.map((m) => `
    <div class="card" data-memory-id="${m.id}">
      <div class="card-row" style="margin-top:0;margin-bottom:4px">
        <span class="pill">${kindMap[m.kind] || m.kind}</span>
        ${m.pinned ? '<span class="pill">置顶</span>' : ''}
      </div>
      <div class="card-title">${esc(m.title)}</div>
      <div class="muted">${esc(m.content)}</div>
    </div>
  `).join('') || '<div class="muted">暂无共享记忆</div>'
}

function renderQuotas() {
  const el = $('#quota-list')
  el.innerHTML = state.quotas.map((q) => `
    <div class="card" data-quota-id="${esc(q.id)}">
      <div class="card-row" style="margin-top:0">
        <strong>${esc(q.name)}</strong>
        <span class="pill"><span class="dot ${quotaDotClass(q.status)}"></span> ${quotaLabel(q.status)}</span>
      </div>
      <div class="muted" style="margin-top:4px">${esc(q.remainingHint || '点击更新额度')} · ${formatResetCountdown(q.nextResetAt)}</div>
      ${q.notes ? `<div class="muted" style="margin-top:2px">${esc(q.notes)}</div>` : ''}
    </div>
  `).join('')
}

// ---------------- 弹窗辅助 ----------------
function openModal(title, bodyHtml, onSubmit, submitLabel = '确定') {
  const modal = $('#modal')
  $('#modal-title').textContent = title
  $('#modal-body').innerHTML = bodyHtml + `<div id="modal-error" class="error-text" style="margin-top:8px"></div>`
  $('#modal-footer').innerHTML = `
    <button type="button" class="btn-ghost" id="modal-cancel">取消</button>
    <button type="submit" class="btn-primary">${esc(submitLabel)}</button>
  `
  const form = $('#modal-form')
  form.onsubmit = async (e) => {
    e.preventDefault()
    const errEl = $('#modal-error')
    if (errEl) errEl.textContent = ''
    try {
      await onSubmit(new FormData(form))
      modal.close()
    } catch (err) {
      if (errEl) errEl.textContent = `⚠️ ${err.message}`
      toast(err.message)
    }
  }
  $('#modal-cancel').onclick = () => modal.close()
  $('#modal-close').onclick = () => modal.close()
  modal.showModal()
}

function formatRelativeTime(ts) {
  if (!ts) return '未知'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec} 秒前`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

function formatStallReason(reason) {
  const s = String(reason || '')
  if (s.startsWith('quota_exhausted')) return '额度不足'
  if (s.startsWith('timeout')) return '执行超时'
  if (s.startsWith('permission_blocked')) return '权限拦截'
  if (s.startsWith('auth_required')) return '需要重新登录'
  if (s.startsWith('manual_stopped')) return '已人工叫停'
  return s.slice(0, 28)
}

function openSteerModal(task) {
  const defaultAgentId = state.selectedAgentId || task.lead?.agent_id || state.agents[0]?.id || ''
  const opts = state.agents.map((a) => `<option value="${esc(a.id)}" ${a.id === defaultAgentId ? 'selected' : ''}>${esc(a.avatar)} ${esc(a.name)}</option>`).join('')
  openModal(`🧭 单 BOT 转向 / 叫停 — 任务 #${task.id}`, `
    <p class="muted" style="margin-top:0">作用域仅限当前选中的单个 BOT + 本任务，并行干活的其他 BOT 不受影响继续运行。</p>
    <label>目标智能体<select name="agentId">${opts}</select></label>
    <label>操作类型
      <select name="action">
        <option value="steer">🧭 中止当前执行并按新指令转向</option>
        <option value="stop">🛑 仅叫停该 BOT（保留其他并行任务）</option>
      </select>
    </label>
    <label>新指令 / 叫停备注<textarea name="instruction" rows="3" placeholder="转向时必填：例如“先别改前端，只修正数据库查询口径”"></textarea></label>
  `, async (fd) => {
    const agentId = fd.get('agentId')
    const action = fd.get('action')
    const instruction = String(fd.get('instruction') || '').trim()
    await api(`/api/tasks/${task.id}/agents/${encodeURIComponent(agentId)}/steer`, {
      method: 'POST',
      body: { action, instruction }
    })
    toast(action === 'stop' ? '已单点叫停该 BOT，并行任务不受影响' : '已向该 BOT 发送转向指令')
    await refreshAll()
  }, '立即执行')
}

function openStepsModal(task) {
  const steps = task.steps || []
  const stepStatusMap = {
    pending: '待执行',
    running: '进行中',
    stalled: '⏸ 卡住',
    stopped: '🛑 已叫停',
    done: '✅ 已完成',
    rerun_needed: '♻️ 待局部重跑'
  }
  const agentOpts = state.agents.map((a) => `<option value="${esc(a.id)}" ${a.id === (task.lead?.agent_id || state.selectedAgentId) ? 'selected' : ''}>${esc(a.avatar)} ${esc(a.name)}</option>`).join('')
  const stepsHtml = steps.length
    ? steps.map((s) => `
      <div class="card" style="margin-bottom:8px">
        <div class="card-row" style="margin-top:0">
          <strong>[${esc(s.id)}] ${esc(s.title)}</strong>
          <span class="pill">${stepStatusMap[s.status] || esc(s.status)}</span>
        </div>
        <div class="muted" style="font-size:12px;margin-top:4px">
          负责：${esc(s.ownerAgentId || '未指派')} · 依赖：${s.dependsOn.length ? esc(s.dependsOn.join(', ')) : '无（可并行）'} · 上次活动：${esc(formatRelativeTime(s.lastActivityAt))}
        </div>
        ${s.stallReason ? `<div class="error-text" style="font-size:12px;margin-top:4px">卡住原因：${esc(s.stallReason)}</div>` : ''}
        <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap">
          <button type="button" class="btn-ghost btn-xs step-retry-btn" data-step-id="${esc(s.id)}">🔁 带新指令单步重试</button>
          <button type="button" class="btn-ghost btn-xs step-rerun-btn" data-step-id="${esc(s.id)}">♻️ 从此步局部重跑</button>
          ${s.status !== 'done' ? `<button type="button" class="btn-ghost btn-xs step-done-btn" data-step-id="${esc(s.id)}">✅ 标为完成</button>` : ''}
        </div>
      </div>
    `).join('')
    : '<p class="muted" style="margin-top:0">该任务暂未拆分步骤。可在下方新增步骤并指定上游依赖，后续改方向时即可只重跑受影响步骤。</p>'

  openModal(`🪜 步骤与局部重跑 — 任务 #${task.id}`, `
    ${task.stallReason ? `<div class="error-text" style="margin-bottom:8px">当前任务停滞：${esc(task.stallReason)}（上次活动 ${esc(formatRelativeTime(task.lastActivityAt))}）</div>` : ''}
    <div id="steps-list-wrap">${stepsHtml}</div>
    <hr style="border:none;border-top:1px solid var(--border);margin:10px 0">
    <div style="font-weight:600;margin-bottom:6px">＋ 新增步骤</div>
    <label>步骤标题<input name="title" required placeholder="例如：视频第2段脚本重写 / 修正统计口径"></label>
    <label>负责 BOT<select name="ownerAgentId">${agentOpts}</select></label>
    <label>上游依赖步骤 ID（可选，逗号分隔，如 step_1）<input name="dependsOn" placeholder="留空表示可独立并行"></label>
    <label>执行指令（可选）<textarea name="instruction" rows="2" placeholder="本步具体要求"></textarea></label>
  `, async (fd) => {
    const deps = String(fd.get('dependsOn') || '').split(',').map((x) => x.trim()).filter(Boolean)
    await api(`/api/tasks/${task.id}/steps`, {
      method: 'POST',
      body: {
        title: fd.get('title'),
        ownerAgentId: fd.get('ownerAgentId'),
        dependsOn: deps,
        instruction: fd.get('instruction') || ''
      }
    })
    toast('步骤已添加')
    await refreshAll()
  }, '添加步骤')

  setTimeout(() => {
    document.querySelectorAll('.step-retry-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sid = btn.dataset.stepId
        const instruction = window.prompt(`为步骤 [${sid}] 输入更新后的重试指令（可留空沿用原指令）：`, '')
        if (instruction === null) return
        try {
          await api(`/api/tasks/${task.id}/steps/${encodeURIComponent(sid)}/retry`, {
            method: 'POST',
            body: { instruction }
          })
          $('#modal')?.close()
          toast(`已触发单步重试 [${sid}]`)
          await refreshAll()
        } catch (err) {
          toast(err.message)
        }
      })
    })
    document.querySelectorAll('.step-rerun-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sid = btn.dataset.stepId
        const instruction = window.prompt(`从步骤 [${sid}] 开始局部重跑（已完成且不受影响的步骤将保留），输入新指令：`, '')
        if (instruction === null) return
        try {
          const res = await api(`/api/tasks/${task.id}/steps/${encodeURIComponent(sid)}/rerun`, {
            method: 'POST',
            body: { instruction, cascade: true }
          })
          $('#modal')?.close()
          toast(`局部重跑已启动：重跑 ${res.affectedStepIds.join(', ')}；保留 ${res.preservedStepIds.join(', ') || '无'}`)
          await refreshAll()
        } catch (err) {
          toast(err.message)
        }
      })
    })
    document.querySelectorAll('.step-done-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sid = btn.dataset.stepId
        try {
          await api(`/api/tasks/${task.id}/steps/${encodeURIComponent(sid)}`, {
            method: 'PATCH',
            body: { status: 'done' }
          })
          $('#modal')?.close()
          toast(`步骤 [${sid}] 已标为完成`)
          await refreshAll()
        } catch (err) {
          toast(err.message)
        }
      })
    })
  }, 0)
}

function openSwitchLeadModal(task) {
  const opts = state.agents.map((a) => `<option value="${esc(a.id)}" ${task.lead?.agent_id === a.id ? 'selected' : ''}>${esc(a.avatar)} ${esc(a.name)}</option>`).join('')
  openModal(`换主导 / 指派配合 — 任务 #${task.id}`, `
    <label>选择智能体<select name="agentId">${opts}</select></label>
    <label>指派角色
      <select name="role">
        <option value="lead">👑 主导（立即接管主导权）</option>
        <option value="collaborator">🤝 配合（共同参与本任务）</option>
        <option value="reviewer">✅ 验收员（自动校验评审分离）</option>
      </select>
    </label>
  `, async (fd) => {
    await api(`/api/tasks/${task.id}/role`, { method: 'POST', body: { agentId: fd.get('agentId'), role: fd.get('role') } })
    toast('角色指派已更新')
    await refreshAll()
  }, '确认指派')
}

function openHandoffModal(task) {
  const opts = state.agents.map((a) => `<option value="${esc(a.id)}">${esc(a.avatar)} ${esc(a.name)}</option>`).join('')
  openModal(`BOT 间直接交接 — 任务 #${task.id}`, `
    <p class="muted" style="margin-top:0">无需写交接日志：上下文、共享记忆与产物将自动随任务交给下一位 BOT。</p>
    <label>交接给哪位 BOT<select name="toAgentId">${opts}</select></label>
    <label>下一步目标（可选）<input name="nextGoal" placeholder="例如：按上面方案实现代码并自测"></label>
    <label>顺带沉淀本阶段产物标题（可选）<input name="artifactTitle" placeholder="例如：架构定稿 / 初步排查结论"></label>
    <label>产物正文（可选）<textarea name="artifactContent" rows="3"></textarea></label>
  `, async (fd) => {
    const res = await api(`/api/tasks/${task.id}/handoff`, {
      method: 'POST',
      body: {
        fromActorType: task.lead ? 'agent' : 'user',
        fromActorId: task.lead?.agent_id || 'user',
        toAgentId: fd.get('toAgentId'),
        nextGoal: fd.get('nextGoal'),
        artifactTitle: fd.get('artifactTitle'),
        artifactContent: fd.get('artifactContent')
      }
    })
    state.selectedAgentId = fd.get('toAgentId')
    state.lastDispatch = res.dispatch || { clipboardPrompt: res.contextPack?.markdown, note: '交接完成，已生成接棒上下文包' }
    toast('交接成功！已自动切换到接棒 BOT')
    await refreshAll()
  }, '立即交接')
}

function openReviewModal(task) {
  const authors = task.artifactAuthors || []
  const reviewerOpts = [
    `<option value="user:user">👤 管理员本人（最高裁决权）</option>`,
    ...state.agents.map((a) => {
      const blocked = authors.includes(a.id)
      return `<option value="agent:${esc(a.id)}">${esc(a.avatar)} ${esc(a.name)}${blocked ? '（本任务产出方，服务端将拦截自审）' : ''}</option>`
    })
  ].join('')

  openModal(`验收任务 #${task.id}（评审分离强校验）`, `
    <p class="muted" style="margin-top:0">本任务产物提交方：${authors.length ? authors.join('、') : '暂无'}。写的人不能验自己。</p>
    <label>验收执行者<select name="reviewer">${reviewerOpts}</select></label>
    <label>验收结论
      <select name="decision">
        <option value="approve">✅ 验收通过（标记完成）</option>
        <option value="reject">↩️ 打回修改（退回进行中）</option>
      </select>
    </label>
    <label>验收意见<textarea name="comment" rows="3" placeholder="填写验收说明或打回原因"></textarea></label>
  `, async (fd) => {
    const [reviewerType, reviewerId] = String(fd.get('reviewer')).split(':')
    await api(`/api/tasks/${task.id}/review`, {
      method: 'POST',
      body: { reviewerType, reviewerId, decision: fd.get('decision'), comment: fd.get('comment') }
    })
    toast('验收结果已记录')
    await refreshAll()
  }, '提交验收')
}

function openAddBotModal() {
  const presetOpts = state.providerPresets.map((p, i) => `<option value="${i}">${esc(p.avatar)} ${esc(p.name)}</option>`).join('')
  const adapterOpts = state.adapterTypes.map((a) => `<option value="${esc(a.type)}">${esc(a.label)}</option>`).join('')
  openModal('接入新智能体（插件式通道）', `
    <label>一键套用预设（国内大厂 / 订阅 / MCP）
      <select id="preset-picker"><option value="">-- 自定义填写 --</option>${presetOpts}</select>
    </label>
    <label>BOT 名称<input name="name" required placeholder="例如：豆包 / 通义 / DeepSeek"></label>
    <label>图标 Emoji<input name="avatar" value="🤖"></label>
    <label>接入通道类型<select name="adapterType">${adapterOpts}</select></label>
    <label>订阅网页直达链接（走订阅模式填此项，无需 API Key）<input name="launchUrl" placeholder="https://..."></label>
    <label>能力标签（逗号分隔，仅作派活参考）<input name="capabilities" placeholder="调研,写作,代码"></label>
  `, async (fd) => {
    const caps = String(fd.get('capabilities') || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    await api('/api/agents', {
      method: 'POST',
      body: {
        name: fd.get('name'),
        avatar: fd.get('avatar') || '🤖',
        adapterType: fd.get('adapterType'),
        adapterConfig: { launchUrl: fd.get('launchUrl') || '' },
        capabilities: caps
      }
    })
    toast('新 BOT 已接入')
    await refreshAll()
  }, '立即接入')

  $('#preset-picker')?.addEventListener('change', (e) => {
    const idx = e.target.value
    if (idx === '') return
    const p = state.providerPresets[Number(idx)]
    const form = $('#modal-form')
    form.elements.name.value = p.name
    form.elements.avatar.value = p.avatar
    form.elements.adapterType.value = p.adapterType
    form.elements.launchUrl.value = p.defaultConfig?.launchUrl || ''
  })
}

function openBotSettingsModal(agent) {
  const adapterOpts = state.adapterTypes.map((a) => `<option value="${esc(a.type)}" ${a.type === agent.adapterType ? 'selected' : ''}>${esc(a.label)}</option>`).join('')
  const isApi = agent.adapterType === 'openai-compat'
  const hasApiKey = Boolean(agent.adapterConfig?.hasApiKey)
  openModal(`通道配置 — ${agent.name}`, `
    <label>接入通道<select name="adapterType">${adapterOpts}</select></label>
    <label>指定模型版本号（留空则走订阅默认，支持手填任意新版本号）<input name="model" value="${esc(agent.adapterConfig?.model || '')}" placeholder="例如：deepseek-chat / gpt-6.3-astra"></label>
    ${isApi ? `
      <label>API Base URL<input name="baseUrl" value="${esc(agent.adapterConfig?.baseUrl || '')}" placeholder="https://api.deepseek.com/v1"></label>
      <label>API Key${hasApiKey ? '（已配置，留空保持不变）' : ''}<input name="apiKey" type="password" placeholder="粘贴您的 sk-... 密钥"></label>
    ` : ''}
    <label>订阅网页直达地址<input name="launchUrl" value="${esc(agent.adapterConfig?.launchUrl || '')}" placeholder="https://..."></label>
    <label>所属订阅说明<input name="subscription" value="${esc(agent.adapterConfig?.subscription || '')}"></label>
    <div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border)">
      <div class="muted" style="margin-bottom:6px">如需接入 MCP / Local Bridge / 收件箱 API，可签发最小权限令牌：</div>
      <button type="button" class="btn-ghost btn-sm" id="btn-issue-token">🔑 签发 / 重置该 BOT 令牌</button>
      <div id="token-output" class="artifact-box hidden"></div>
    </div>
  `, async (fd) => {
    const nextConfig = {
      ...agent.adapterConfig,
      model: String(fd.get('model') || '').trim(),
      launchUrl: fd.get('launchUrl'),
      subscription: fd.get('subscription')
    }
    if (fd.get('baseUrl') !== null) nextConfig.baseUrl = String(fd.get('baseUrl') || '').trim()
    const newKey = String(fd.get('apiKey') || '').trim()
    if (newKey) nextConfig.apiKey = newKey
    await api(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      body: {
        adapterType: fd.get('adapterType'),
        adapterConfig: nextConfig
      }
    })
    toast('通道与模型配置已保存')
    await refreshAll()
  }, '保存配置')

  $('#btn-issue-token')?.addEventListener('click', async () => {
    const res = await api(`/api/agents/${agent.id}/token`, { method: 'POST', body: {} })
    const out = $('#token-output')
    out.classList.remove('hidden')
    out.textContent = `Bearer Token（仅显示一次，请妥善保存）：\n${res.token}`
  })
}

function openRecordBotReplyModal() {
  const agent = state.agents.find((a) => a.id === state.selectedAgentId)
  const task = state.selectedTaskDetail
  if (!task || !agent) return toast('请先选中一个共享任务')
  openModal(`录入 ${agent.name} 的回复/产物 — 任务 #${task.id}`, `
    <p class="muted" style="margin-top:0">把订阅页面里 ${esc(agent.name)} 的输出结果贴在这里，平台会自动记录作者归属并供下一个 BOT 接力。</p>
    <label>产物标题<input name="title" required value="${esc(agent.name)} 阶段输出"></label>
    <label>回复 / 产物正文<textarea name="content" rows="6" required placeholder="粘贴该 BOT 的输出内容..."></textarea></label>
    <label class="mode-pill"><input type="checkbox" name="requestReview" value="1"> 提交后直接流转到「待验收」</label>
  `, async (fd) => {
    await api(`/api/tasks/${task.id}/artifact`, {
      method: 'POST',
      body: {
        authorType: 'agent',
        authorId: agent.id,
        title: fd.get('title'),
        content: fd.get('content'),
        requestReview: fd.get('requestReview') === '1'
      }
    })
    toast(`已记录 ${agent.name} 的产出物`)
    await refreshAll()
  }, '录入产物')
}

function openNewMemoryModal() {
  openModal('新增项目共享记忆', `
    <label>类型
      <select name="kind">
        <option value="canon">🔒 铁律/规范（强注入）</option>
        <option value="decision">📌 关键决策</option>
        <option value="fact">💡 阶段事实</option>
      </select>
    </label>
    <label>标题<input name="title" required placeholder="例如：默认走订阅服务不走 API"></label>
    <label>内容<textarea name="content" rows="4" required></textarea></label>
    <label class="mode-pill"><input type="checkbox" name="pinned" value="1" checked> 置顶展示</label>
  `, async (fd) => {
    await api('/api/memories', {
      method: 'POST',
      body: { projectId: state.projectId, kind: fd.get('kind'), title: fd.get('title'), content: fd.get('content'), pinned: fd.get('pinned') === '1' }
    })
    toast('已存入共享记忆')
    await refreshAll()
  }, '保存记忆')
}

function openQuotaModal(q = null) {
  openModal(q ? `校准订阅额度与重置时间 — ${q.name}` : '登记订阅额度', `
    <p class="muted" style="margin-top:0">当前为手动校准模式：填入您账号实际显示的下一次重置日期时间，系统会精准倒计时并按周期自动滚动。</p>
    <label>订阅名称<input name="name" required value="${esc(q?.name || '')}" placeholder="例如：Grok Plus 月会员"></label>
    <label>当前额度状态
      <select name="status">
        <option value="abundant" ${q?.status === 'abundant' ? 'selected' : ''}>🟢 充裕</option>
        <option value="tight" ${q?.status === 'tight' ? 'selected' : ''}>🟡 紧张</option>
        <option value="exhausted" ${q?.status === 'exhausted' ? 'selected' : ''}>🔴 耗尽</option>
      </select>
    </label>
    <label>余量备注<input name="remainingHint" value="${esc(q?.remainingHint || '')}" placeholder="例如：本周额度足 / 剩约 20 次"></label>
    <label>下次确切重置时间（留空则不显示倒计时）
      <input name="nextResetLocal" type="datetime-local" value="${esc(toDatetimeLocalValue(q?.nextResetAt))}">
    </label>
    <label>自动重置周期（小时：日=24，周=168，月=720，手动=0）
      <input name="resetIntervalHours" type="number" min="0" value="${q?.resetIntervalHours ?? 0}">
    </label>
    <label>关联 BOT ID（逗号分隔）<input name="agentIds" value="${esc((q?.agentIds || []).join(','))}" placeholder="muse,codex"></label>
  `, async (fd) => {
    const localStr = String(fd.get('nextResetLocal') || '').trim()
    const nextResetAt = localStr ? new Date(localStr).getTime() : 0
    await api('/api/quotas', {
      method: 'POST',
      body: {
        id: q?.id,
        name: fd.get('name'),
        status: fd.get('status'),
        remainingHint: fd.get('remainingHint'),
        resetIntervalHours: Number(fd.get('resetIntervalHours') || 0),
        nextResetAt: Number.isFinite(nextResetAt) ? nextResetAt : 0,
        agentIds: String(fd.get('agentIds') || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      }
    })
    toast('✅ 额度与准确重置时间已保存')
    await refreshAll()
  }, '保存校准')
}

// ---------------- 事件绑定 ----------------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const fd = new FormData(e.target)
  $('#login-error').textContent = ''
  try {
    await api('/api/auth/login', { method: 'POST', body: { username: fd.get('username'), password: fd.get('password') } })
    await init()
  } catch (err) {
    $('#login-error').textContent = err.message
  }
})

$('#force-password-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const errEl = $('#force-password-error')
  errEl.textContent = ''
  const oldPassword = String(fd.get('oldPassword') || '')
  const newPassword = String(fd.get('newPassword') || '')
  const confirmPassword = String(fd.get('confirmPassword') || '')
  if (newPassword !== confirmPassword) {
    errEl.textContent = '两次输入的新密码不一致'
    return
  }
  try {
    const res = await api('/api/auth/password', { method: 'POST', body: { oldPassword, newPassword } })
    if (res?.csrf) state.csrf = res.csrf
    e.target.reset()
    toast('✅ 初始管理员密码已修改')
    await init()
  } catch (err) {
    errEl.textContent = err.message
  }
})

$('#btn-force-logout')?.addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {})
  state.sse?.close()
  await init()
})

$('#btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' })
  state.sse?.close()
  await init()
})

$('#project-select').addEventListener('change', async (e) => {
  state.projectId = e.target.value
  await refreshAll(true)
})

$('#bot-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-agent-id]')
  if (!btn) return
  await selectAgentWorkspace(btn.dataset.agentId)
})

$('#shared-task-list').addEventListener('click', async (e) => {
  const card = e.target.closest('[data-task-id]')
  if (!card) return
  const taskId = Number(card.dataset.taskId)
  const detail = await api(`/api/tasks/${taskId}`)
  if (detail?.lead?.agent_id) {
    state.selectedAgentId = detail.lead.agent_id
  }
  state.selectedTaskId = taskId
  state.botTaskMemory[state.selectedAgentId] = taskId
  state.selectedTaskDetail = detail
  switchMobilePane('chat')
  renderAll()
})

$('#quota-list').addEventListener('click', (e) => {
  const card = e.target.closest('[data-quota-id]')
  if (!card) return
  const q = state.quotas.find((item) => item.id === card.dataset.quotaId)
  if (q) openQuotaModal(q)
})

$('#composer-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const text = $('#composer-input').value.trim()
  if (!text) return
  const mode = document.querySelector('input[name="sendMode"]:checked')?.value || 'current'
  const myTasks = tasksForAgent(state.selectedAgentId)
  const isMyCurrentTask = state.selectedTaskId && myTasks.some((t) => t.id === state.selectedTaskId)
  try {
    if (mode === 'new' || !isMyCurrentTask) {
      const title = text.split('\n')[0].slice(0, 40)
      const res = await api('/api/tasks', {
        method: 'POST',
        body: { projectId: state.projectId, title, goal: text, leadAgentId: state.selectedAgentId }
      })
      state.selectedTaskId = res.task.id
      state.botTaskMemory[state.selectedAgentId] = res.task.id
      state.lastDispatch = res.dispatch
      document.querySelector('input[name="sendMode"][value="current"]').checked = true
      toast(`已在当前 BOT 专属界面新建任务 #${res.task.id}`)
    } else {
      const res = await api(`/api/tasks/${state.selectedTaskId}/message`, {
        method: 'POST',
        body: { content: text, targetAgentId: state.selectedAgentId, dispatchToAgentId: state.selectedAgentId }
      })
      state.lastDispatch = res.dispatch
    }
    $('#composer-input').value = ''
    await refreshAll()
  } catch (err) {
    toast(err.message)
  }
})

// ---------------- 斜杠命令快捷菜单（随当前 12 种语言自动切换） ----------------
let slashMatches = []
let slashIndex = 0

function hideSlashMenu() {
  slashMatches = []
  $('#slash-menu')?.classList.add('hidden')
}

function renderSlashMenu(filterText) {
  const menu = $('#slash-menu')
  if (!menu) return
  const q = filterText.toLowerCase()
  slashMatches = getSlashCommands(state.lang).filter(
    (c) => c.cmd.toLowerCase().startsWith(q) || c.alias.startsWith(q) || c.desc.toLowerCase().includes(q.slice(1))
  )
  if (!slashMatches.length) {
    menu.classList.add('hidden')
    return
  }
  if (slashIndex >= slashMatches.length) slashIndex = 0
  menu.classList.remove('hidden')
  menu.innerHTML = slashMatches.map((c, idx) => `
    <div class="slash-item ${idx === slashIndex ? 'active' : ''}" data-slash-idx="${idx}">
      <span class="slash-cmd">${esc(c.cmd)}</span>
      <span class="slash-desc">${esc(c.desc)}</span>
    </div>
  `).join('')
}

async function executeSlashCommand(item) {
  const input = $('#composer-input')
  hideSlashMenu()
  if (item.template) {
    input.value = item.template
    input.focus()
    return
  }
  input.value = ''
  const agent = state.agents.find((a) => a.id === state.selectedAgentId)
  switch (item.key) {
    case 'compact':
      if (state.selectedTaskDetail) {
        try {
          await api(`/api/tasks/${state.selectedTaskDetail.id}/compact`, { method: 'POST', body: {} })
          toast('📦 上下文已压缩，后续派活将提速省额度')
          await refreshAll()
        } catch (err) {
          toast(err.message)
        }
      } else {
        toast(tr('noSharedTasks'))
      }
      break
    case 'handoff':
      if (state.selectedTaskDetail) openHandoffModal(state.selectedTaskDetail)
      else toast(tr('noSharedTasks'))
      break
    case 'lead':
      if (state.selectedTaskDetail) openSwitchLeadModal(state.selectedTaskDetail)
      else toast(tr('noSharedTasks'))
      break
    case 'review':
      if (state.selectedTaskDetail) openReviewModal(state.selectedTaskDetail)
      else toast(tr('noSharedTasks'))
      break
    case 'new':
      state.selectedTaskId = null
      state.selectedTaskDetail = null
      state.botTaskMemory[state.selectedAgentId] = null
      renderAll()
      input.focus()
      break
    case 'memory':
      openNewMemoryModal()
      break
    case 'project':
      openProjectModal('create')
      break
    case 'settings':
      openSettingsModal()
      break
    case 'fast':
    case 'deep':
      if (agent) {
        await api(`/api/agents/${agent.id}`, {
          method: 'PATCH',
          body: { adapterConfig: { ...agent.adapterConfig, speedMode: item.key } }
        })
        toast(`${agent.name} → ${item.key === 'fast' ? tr('speedFast') : tr('speedDeep')}`)
        await refreshAll()
      }
      break
  }
}

$('#slash-menu')?.addEventListener('mousedown', (e) => {
  const row = e.target.closest('[data-slash-idx]')
  if (!row) return
  e.preventDefault()
  const item = slashMatches[Number(row.dataset.slashIdx)]
  if (item) executeSlashCommand(item)
})

$('#composer-input').addEventListener('input', (e) => {
  const val = e.target.value
  if (val.startsWith('/') && !val.includes('\n') && !val.includes(' ')) {
    slashIndex = 0
    renderSlashMenu(val)
  } else {
    hideSlashMenu()
  }
})

$('#composer-input').addEventListener('keydown', (e) => {
  if (slashMatches.length > 0 && !$('#slash-menu')?.classList.contains('hidden')) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      slashIndex = (slashIndex + 1) % slashMatches.length
      renderSlashMenu($('#composer-input').value)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      slashIndex = (slashIndex - 1 + slashMatches.length) % slashMatches.length
      renderSlashMenu($('#composer-input').value)
      return
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      executeSlashCommand(slashMatches[slashIndex])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      hideSlashMenu()
      return
    }
  }
  if (state.sendKey === 'enter') {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      $('#composer-form').requestSubmit()
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    $('#composer-form').requestSubmit()
  }
})

async function openSettingsModal() {
  const [srvSettings, wxStatus] = await Promise.all([
    api('/api/settings').catch(() => ({ proxyUrl: '', cliTimeoutSec: 180, version: '2.0.0', dataDir: 'data' })),
    api('/api/wechat/status').catch(() => ({ phase: 'idle', connected: false, defaultAgentId: 'antigravity', keepAwake: false }))
  ])
  const langOpts = LANGUAGES.map((l) => `<option value="${l.code}" ${l.code === state.lang ? 'selected' : ''}>${l.label}</option>`).join('')
  const wxBotOpts = state.agents.map((a) => `<option value="${esc(a.id)}" ${a.id === (wxStatus.defaultAgentId || 'antigravity') ? 'selected' : ''}>${esc(a.avatar)} ${esc(a.name)}</option>`).join('')
  const wxStatusText = wxStatus.connected
    ? `🟢 已连接微信（${esc(wxStatus.botId || '已授权')}${wxStatus.ownerBound ? ' · 已绑定主人' : ' · 请发一条消息绑定主人'}）`
    : (wxStatus.phase === 'qr_scaned' ? '📲 已扫码，请在手机微信上点确认' : (wxStatus.phase === 'qr_wait' ? '📱 请用手机微信扫描下方二维码' : '⚪ 未连接（随时可扫码接入；注意：同一微信号同一时间只能挂一个 ClawBot）'))
  openModal('⚙️ 平台设置中心', `
    <div style="display:flex;flex-direction:column;gap:14px">
      <section style="padding-bottom:10px;border-bottom:1px solid var(--border)">
        <div style="font-weight:700;margin-bottom:8px">🎨 外观与交互</div>
        <label>界面主题
          <select name="theme">
            <option value="dark" ${state.theme === 'dark' ? 'selected' : ''}>🌙 深色模式（星空暗黑）</option>
            <option value="light" ${state.theme === 'light' ? 'selected' : ''}>☀️ 浅色模式（清爽明亮）</option>
          </select>
        </label>
        <label>界面语言（12 种主流语言）
          <select name="lang">${langOpts}</select>
        </label>
        <label>界面字号
          <select name="fontSize">
            <option value="13" ${state.fontSize === '13' ? 'selected' : ''}>紧凑（13px）</option>
            <option value="14" ${state.fontSize === '14' ? 'selected' : ''}>标准（14px）</option>
            <option value="16" ${state.fontSize === '16' ? 'selected' : ''}>大字号（16px · 护眼）</option>
          </select>
        </label>
        <label>发送快捷键
          <select name="sendKey">
            <option value="ctrl-enter" ${state.sendKey === 'ctrl-enter' ? 'selected' : ''}>Ctrl + Enter 发送（Enter 换行）</option>
            <option value="enter" ${state.sendKey === 'enter' ? 'selected' : ''}>Enter 直接发送（Shift + Enter 换行）</option>
          </select>
        </label>
        <label>🐛 网页跟屁虫精灵彩蛋（游荡爬行 / 啃卡片 / 动鼠键逃回窝）
          <select name="webPet">
            <option value="on" ${localStorage.getItem('gpc_web_pet') !== 'off' ? 'selected' : ''}>开启（推荐）</option>
            <option value="off" ${localStorage.getItem('gpc_web_pet') === 'off' ? 'selected' : ''}>关闭（专注模式）</option>
          </select>
        </label>
        <label>⏱️ 精灵静置唤醒时间（秒，默认 30 秒，范围 5~600）
          <input name="webPetIdleSec" type="number" min="5" max="600" value="${Number(localStorage.getItem('gpc_web_pet_idle_sec')) || 30}">
        </label>
      </section>

      <section style="padding-bottom:10px;border-bottom:1px solid var(--border)">
        <div style="font-weight:700;margin-bottom:8px">📱 微信官方 iLink 一键接入（手机免 VPN · 指挥全平台 AI）</div>
        <div id="wx-status-line" class="muted" style="margin-bottom:8px">${wxStatusText}</div>
        ${wxStatus.lastError ? `<div class="error-text" style="margin-bottom:6px">${esc(wxStatus.lastError)}</div>` : ''}
        <div id="wx-qr-wrap" style="display:${wxStatus.qrContent ? 'flex' : 'none'};justify-content:center;margin:10px 0">
          ${wxStatus.qrContent ? `<img src="https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=6&data=${encodeURIComponent(wxStatus.qrContent)}" alt="WeChat QR" style="width:200px;height:200px;border-radius:10px;background:#fff;padding:6px" />` : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
          <button type="button" class="btn-primary btn-xs" id="btn-wx-qr">📱 ${wxStatus.connected ? '重新扫码绑定' : '生成微信扫码二维码'}</button>
          ${wxStatus.connected ? '<button type="button" class="btn-ghost btn-xs" id="btn-wx-disconnect">🔌 断开微信连接</button>' : ''}
        </div>
        <label>微信默认对话 AI（微信里可随时用 @claude / @codex / /切 / /交接 / /状态 / /帮助）
          <select name="wxDefaultAgentId">${wxBotOpts}</select>
        </label>
        <label class="mode-pill" style="margin-top:6px">
          <input type="checkbox" name="wxKeepAwake" value="1" ${wxStatus.keepAwake ? 'checked' : ''}>
          🔋 开启防休眠保护（平台运行时阻止电脑自动休眠，人在外面微信发活不掉线）
        </label>
      </section>

      <section style="padding-bottom:10px;border-bottom:1px solid var(--border)">
        <div style="font-weight:700;margin-bottom:8px">🌐 网络代理与本地 CLI 运行</div>
        <label>本机代理地址（留空则直连不走代理，即时生效并写入 .env.local）
          <input name="proxyUrl" value="${esc(srvSettings.proxyUrl || '')}" placeholder="例如：http://127.0.0.1:7890">
        </label>
        <label>本地 CLI 单次最大等待超时（秒，30~600）
          <input name="cliTimeoutSec" type="number" min="30" max="600" value="${esc(srvSettings.cliTimeoutSec || 180)}">
        </label>
      </section>

      <section style="padding-bottom:10px;border-bottom:1px solid var(--border)">
        <div style="font-weight:700;margin-bottom:8px">🔒 修改管理员密码（可选）</div>
        <label>当前密码<input name="oldPassword" type="password" placeholder="不改密码请留空"></label>
        <label>新密码（至少 8 位）<input name="newPassword" type="password" placeholder="不改密码请留空"></label>
      </section>

      <section>
        <div style="font-weight:700;margin-bottom:8px">💾 数据备份与关于</div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <span class="muted">版本 v${esc(srvSettings.version)} · 数据目录：${esc(srvSettings.dataDir)}</span>
          <button type="button" class="btn-ghost btn-sm" id="btn-export-backup">📥 一键导出全量 JSON 备份</button>
        </div>
      </section>
    </div>
  `, async (fd) => {
    state.theme = fd.get('theme') || 'dark'
    state.fontSize = fd.get('fontSize') || '14'
    state.sendKey = fd.get('sendKey') || 'ctrl-enter'
    state.lang = fd.get('lang') || state.lang
    localStorage.setItem('gpc_theme', state.theme)
    localStorage.setItem('gpc_font_size', state.fontSize)
    localStorage.setItem('gpc_send_key', state.sendKey)
    window.setGpcWebPetEnabled?.(fd.get('webPet') !== 'off')
    window.setGpcWebPetIdleSec?.(Number(fd.get('webPetIdleSec') || 30))
    setSavedLang(state.lang)
    applyStaticI18n()

    await api('/api/settings', {
      method: 'PATCH',
      body: {
        proxyUrl: fd.get('proxyUrl'),
        cliTimeoutSec: Number(fd.get('cliTimeoutSec') || 180)
      }
    })

    await api('/api/wechat/config', {
      method: 'PATCH',
      body: {
        defaultAgentId: fd.get('wxDefaultAgentId') || 'antigravity',
        keepAwake: fd.get('wxKeepAwake') === '1'
      }
    }).catch(() => {})

    const oldPassword = String(fd.get('oldPassword') || '')
    const newPassword = String(fd.get('newPassword') || '')
    if (oldPassword || newPassword) {
      const pwdRes = await api('/api/auth/password', { method: 'POST', body: { oldPassword, newPassword } })
      if (pwdRes?.csrf) state.csrf = pwdRes.csrf
      toast('✅ 设置与管理员密码均已更新')
    } else {
      toast('✅ 平台设置已保存并立即生效')
    }
    renderAll()
  }, '保存全部设置')

  $('#btn-export-backup')?.addEventListener('click', async () => {
    try {
      const data = await api('/api/export')
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `genpichong-backup-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(a.href)
      toast('✅ 备份文件已下载')
    } catch (err) {
      toast(err.message)
    }
  })

  let wxPollTimer = null
  const stopWxPoll = () => { if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null } }
  $('#modal')?.addEventListener('close', stopWxPoll, { once: true })

  $('#btn-wx-qr')?.addEventListener('click', async () => {
    const statusLine = $('#wx-status-line')
    const qrWrap = $('#wx-qr-wrap')
    try {
      if (statusLine) statusLine.textContent = '⏳ 正在向腾讯官方 iLink 申请扫码二维码...'
      const st = await api('/api/wechat/qr', { method: 'POST', body: {} })
      if (st.qrContent && qrWrap) {
        qrWrap.style.display = 'flex'
        qrWrap.innerHTML = `<img src="https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=6&data=${encodeURIComponent(st.qrContent)}" alt="WeChat QR" style="width:200px;height:200px;border-radius:10px;background:#fff;padding:6px" />`
      }
      if (statusLine) statusLine.textContent = '📱 请打开手机微信扫一扫并在手机上点确认'
      stopWxPoll()
      wxPollTimer = setInterval(async () => {
        try {
          const cur = await api('/api/wechat/status')
          if (cur.phase === 'qr_scaned' && statusLine) {
            statusLine.textContent = '📲 已扫码，请在手机微信上点确认登录'
          } else if (cur.connected) {
            stopWxPoll()
            if (qrWrap) qrWrap.style.display = 'none'
            if (statusLine) statusLine.textContent = `🟢 已连接微信（${cur.botId || '已授权'}）！现在可以直接在微信里发消息指挥全部 AI`
            toast('🎉 微信已成功接入全平台！')
          } else if (cur.lastError && cur.phase === 'idle') {
            stopWxPoll()
            if (statusLine) statusLine.textContent = `⚠️ ${cur.lastError}`
          }
        } catch {}
      }, 1800)
    } catch (err) {
      if (statusLine) statusLine.textContent = `⚠️ ${err.message}`
      toast(err.message)
    }
  })

  $('#btn-wx-disconnect')?.addEventListener('click', async () => {
    try {
      stopWxPoll()
      await api('/api/wechat/disconnect', { method: 'POST', body: {} })
      toast('已断开微信连接')
      $('#modal')?.close()
    } catch (err) {
      toast(err.message)
    }
  })
}

$('#btn-open-settings')?.addEventListener('click', openSettingsModal)

function openProjectModal(defaultMode = 'create') {
  const current = state.projects.find((p) => p.id === state.projectId)
  const isCreate = defaultMode === 'create'
  openModal('新建独立项目 / 绑定本地工作区', `
    <p class="muted" style="margin-top:0">新建后会自动切换到新项目的全新空白工作台（不会覆盖旧项目）。护栏已禁止系统目录、密钥目录和原有雏形目录。</p>
    <label>操作方式
      <select name="mode" id="proj-mode-select">
        <option value="create" ${isCreate ? 'selected' : ''}>＋ 新建独立项目（推荐）</option>
        <option value="edit" ${!isCreate ? 'selected' : ''}>✏️ 修改当前项目：${esc(current?.name || '')}</option>
      </select>
    </label>
    <label>项目名称<input name="name" required value="${isCreate ? '' : esc(current?.name || '')}" placeholder="例如：示例项目-本地测试"></label>
    <label>绑定本地工作目录（请填本地测试副本路径，留空则纯对话）<input name="workspaceDir" value="${isCreate ? '' : esc(current?.workspaceDir || '')}" placeholder="例如：D:\\workspaces\\demo-project 或 /path/to/workspace"></label>
    <label>项目说明<input name="description" value="${isCreate ? '' : esc(current?.description || '')}" placeholder="可选"></label>
  `, async (fd) => {
    const mode = fd.get('mode')
    const payload = {
      name: fd.get('name'),
      workspaceDir: fd.get('workspaceDir'),
      description: fd.get('description')
    }
    if (mode === 'create') {
      const created = await api('/api/projects', { method: 'POST', body: payload })
      state.projectId = created.id
      state.selectedTaskId = null
      state.selectedTaskDetail = null
      state.botTaskMemory = {}
      toast(`✅ 已新建并进入独立项目「${created.name}」`)
    } else {
      await api(`/api/projects/${encodeURIComponent(state.projectId)}`, { method: 'PATCH', body: payload })
      toast('✅ 当前项目配置已保存')
    }
    await refreshAll(true)
  }, '保存并进入')

  $('#proj-mode-select')?.addEventListener('change', (e) => {
    const form = $('#modal-form')
    if (e.target.value === 'create') {
      form.elements.name.value = ''
      form.elements.workspaceDir.value = ''
      form.elements.description.value = ''
    } else if (current) {
      form.elements.name.value = current.name || ''
      form.elements.workspaceDir.value = current.workspaceDir || ''
      form.elements.description.value = current.description || ''
    }
  })
}

$('#btn-add-bot').addEventListener('click', openAddBotModal)
$('#btn-project-settings').addEventListener('click', () => openProjectModal('create'))
$('#btn-record-bot-reply').addEventListener('click', openRecordBotReplyModal)
$('#btn-new-memory').addEventListener('click', openNewMemoryModal)
$('#btn-new-quota').addEventListener('click', () => openQuotaModal(null))
$('#btn-new-task').addEventListener('click', () => {
  document.querySelector('input[name="sendMode"][value="new"]').checked = true
  switchMobilePane('chat')
  $('#composer-input').focus()
  toast('已切换到“新共享任务”模式，直接输入内容发送即可')
})

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'))
    btn.classList.add('active')
    const tab = btn.dataset.tab
    $('#tab-tasks').classList.toggle('hidden', tab !== 'tasks')
    $('#tab-memories').classList.toggle('hidden', tab !== 'memories')
    $('#tab-quotas').classList.toggle('hidden', tab !== 'quotas')
  })
})

function switchMobilePane(name) {
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === name))
  document.querySelectorAll('.mobile-nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.paneTarget === name))
}
document.querySelectorAll('.mobile-nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchMobilePane(btn.dataset.paneTarget))
})

init()
