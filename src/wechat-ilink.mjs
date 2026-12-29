import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

const ILINK_BASE = 'https://ilinkai.weixin.qq.com'
const CHANNEL_VERSION = '1.0.3'

export const WECHAT_BOT_ALIASES = [
  ['claude', ['claude', 'claude code', '克劳德']],
  ['codex', ['codex']],
  ['gpt', ['gpt', 'chatgpt']],
  ['grok', ['grok', 'grok bot']],
  ['antigravity', ['antigravity', 'agy', '反重力']],
  ['gemini', ['gemini']],
  ['deepseek', ['deepseek', 'ds', '深度求索']],
  ['minimax', ['minimax', 'mmx']],
  ['muse', ['muse', '跟屁虫']],
  ['dot', ['dot']]
]

export function resolveWechatBotAlias(raw = '') {
  const token = String(raw || '').trim().toLowerCase()
  if (!token) return ''
  for (const [id, aliases] of WECHAT_BOT_ALIASES) {
    if (id === token || aliases.includes(token)) return id
  }
  return ''
}

/**
 * 解析微信入站指令（纯函数，便于单测）：
 * - /帮助 | /help
 * - /状态 | /status
 * - /新对话 | /new
 * - /切 <bot> | /switch <bot>
 * - /交接 <bot> [下一步目标] | /handoff <bot> [goal]
 * - @<bot> <消息正文>
 * - 普通文本 -> 发给当前默认 BOT
 */
export function parseWechatCommand(rawText = '') {
  const text = String(rawText || '').trim()
  if (!text) return { type: 'empty' }

  if (/^\/(help|帮助|\?)$/i.test(text)) return { type: 'help' }
  if (/^\/(status|状态|额度)$/i.test(text)) return { type: 'status' }
  if (/^\/(new|reset|新对话|重开)$/i.test(text)) return { type: 'new' }

  const swMatch = text.match(/^\/(?:切|切换|switch|use)\s+([^\s]+)\s*$/i)
  if (swMatch) {
    return { type: 'switch', rawTarget: swMatch[1], agentId: resolveWechatBotAlias(swMatch[1]) }
  }

  const hoMatch = text.match(/^\/(?:交接|转交|handoff)\s+([^\s]+)(?:\s+([\s\S]+))?$/i)
  if (hoMatch) {
    return {
      type: 'handoff',
      rawTarget: hoMatch[1],
      agentId: resolveWechatBotAlias(hoMatch[1]),
      nextGoal: String(hoMatch[2] || '').trim()
    }
  }

  const mentionMatch = text.match(/^[@＠]([^\s，,：:]+)[，,：:\s]+([\s\S]+)$/)
  if (mentionMatch) {
    const agentId = resolveWechatBotAlias(mentionMatch[1])
    if (agentId) {
      return { type: 'mention', agentId, prompt: mentionMatch[2].trim() }
    }
  }

  return { type: 'message', prompt: text }
}

function makeWechatUin() {
  const n = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(n), 'utf8').toString('base64')
}

function ilinkHeaders(botToken) {
  return {
    'Content-Type': 'application/json',
    'AuthorizationType': 'ilink_bot_token',
    'Authorization': `Bearer ${botToken}`,
    'X-WECHAT-UIN': makeWechatUin()
  }
}

export function createWechatIlinkGateway({
  dataDir = 'data',
  engine,
  onDispatchMessage,
  onHandoff,
  onBroadcast = () => {}
}) {
  const isMemory = dataDir === ':memory:'
  const stateFile = isMemory ? '' : join(dataDir, 'wechat-ilink.json')
  if (!isMemory) mkdirSync(dataDir, { recursive: true })

  function loadState() {
    const defaults = {
      botToken: '',
      botId: '',
      getUpdatesBuf: '',
      ownerUserId: '',
      defaultAgentId: 'antigravity',
      activeTaskId: null,
      keepAwake: false
    }
    if (!stateFile || !existsSync(stateFile)) return defaults
    try {
      return { ...defaults, ...JSON.parse(readFileSync(stateFile, 'utf8')) }
    } catch {
      return defaults
    }
  }

  function saveState() {
    if (!stateFile) return
    try {
      writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8')
    } catch {}
  }

  const state = loadState()
  let runtime = {
    phase: state.botToken ? 'connected' : 'idle',
    qrCode: '',
    qrContent: '',
    lastError: '',
    lastMessageAt: 0
  }

  let stopped = false
  let qrAbort = null
  let pollRunning = false
  let keepAwakeProc = null
  const seenMsgIds = new Set()
  const taskReplyRoute = new Map()

  function emitStatus() {
    onBroadcast('wechat:status', getStatus())
  }

  function getStatus() {
    return {
      phase: runtime.phase,
      connected: Boolean(state.botToken) && runtime.phase === 'connected',
      botId: state.botId || '',
      ownerBound: Boolean(state.ownerUserId),
      defaultAgentId: state.defaultAgentId || 'antigravity',
      activeTaskId: state.activeTaskId || null,
      qrContent: runtime.phase === 'qr_wait' || runtime.phase === 'qr_scaned' ? runtime.qrContent : '',
      lastError: runtime.lastError || '',
      lastMessageAt: runtime.lastMessageAt || 0,
      keepAwake: Boolean(state.keepAwake)
    }
  }

  function applyKeepAwake(enable) {
    state.keepAwake = Boolean(enable)
    saveState()
    if (keepAwakeProc) {
      try { keepAwakeProc.kill() } catch {}
      keepAwakeProc = null
    }
    if (state.keepAwake && process.platform === 'win32' && !isMemory) {
      const ps = `
        $sig = '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
        $t = Add-Type -MemberDefinition $sig -Name 'GpcWake' -Namespace 'Win32' -PassThru
        while ($true) { $t::SetThreadExecutionState(0x80000001) | Out-Null; Start-Sleep -Seconds 45 }
      `
      try {
        keepAwakeProc = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
          windowsHide: true,
          stdio: 'ignore'
        })
      } catch {}
    }
    emitStatus()
    return getStatus()
  }

  async function sendText(toUserId, contextToken, text) {
    if (!state.botToken || !toUserId || !contextToken) return false
    const cleanText = String(text || '').trim().slice(0, 3800) || '已完成处理。'
    const payload = {
      base_info: { channel_version: CHANNEL_VERSION },
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: `gpc-${Date.now()}-${randomUUID().slice(0, 8)}`,
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [{ type: 1, text_item: { text: cleanText } }]
      }
    }
    const res = await fetch(`${ILINK_BASE}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: ilinkHeaders(state.botToken),
      body: JSON.stringify(payload)
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`sendmessage HTTP ${res.status}: ${txt.slice(0, 160)}`)
    }
    return true
  }

  async function notifyTaskReply(taskId, agentId, reply) {
    const route = taskReplyRoute.get(Number(taskId))
    if (!route || !state.botToken) return false
    if (Date.now() - route.updatedAt > 20 * 3600_000) {
      taskReplyRoute.delete(Number(taskId))
      return false
    }
    const agent = engine.listAgents().find((a) => a.id === agentId)
    const header = agent ? `${agent.avatar} ${agent.name}` : agentId
    const formatted = `[${header}]\n${String(reply || '').trim()}`
    try {
      await sendText(route.toUserId, route.contextToken, formatted)
      return true
    } catch (err) {
      runtime.lastError = err.message
      emitStatus()
      return false
    }
  }

  async function handleIncoming(msg) {
    const fromUser = msg.from_user_id || ''
    const contextToken = msg.context_token || ''
    const msgId = String(msg.message_id || msg.msg_id || msg.client_id || `${fromUser}:${msg.create_time_ms || Date.now()}`)
    if (!fromUser || !contextToken) return
    if (msg.message_type && msg.message_type !== 1) return
    if (seenMsgIds.has(msgId)) return
    seenMsgIds.add(msgId)
    if (seenMsgIds.size > 500) {
      const first = seenMsgIds.values().next().value
      seenMsgIds.delete(first)
    }

    const userText = (msg.item_list || [])
      .filter((it) => it.type === 1 && it.text_item?.text)
      .map((it) => it.text_item.text.trim())
      .filter(Boolean)
      .join('\n')
      .trim()
    if (!userText) return

    if (!state.ownerUserId) {
      state.ownerUserId = fromUser
      saveState()
      emitStatus()
    } else if (state.ownerUserId !== fromUser) {
      return
    }

    runtime.lastMessageAt = Date.now()
    runtime.lastError = ''
    emitStatus()

    const cmd = parseWechatCommand(userText)
    const agents = engine.listAgents()

    if (cmd.type === 'help') {
      const names = agents.map((a) => `${a.avatar} ${a.id}（${a.name}）`).join('\n')
      await sendText(fromUser, contextToken, [
        '🐛 GenPiChong AI Workbench · WeChat Bridge',
        '',
        '• Direct text: send to current default AI',
        '• @claude / @codex / @grok / @antigravity / @deepseek + prompt: dispatch directly',
        '• /switch claude (/切 claude): switch default AI',
        '• /handoff codex <goal> (/交接 codex): atomic handoff to next AI',
        '• /status (/状态): check quotas & active task',
        '• /new (/新对话): start a fresh shared task',
        '',
        'Available BOTs:',
        names
      ].join('\n'))
      return
    }

    if (cmd.type === 'status') {
      const curAgent = agents.find((a) => a.id === state.defaultAgentId)
      const lines = agents.map((a) => {
        const q = a.quotas?.[0]
        const icon = q?.status === 'abundant' ? '🟢' : q?.status === 'tight' ? '🟡' : q?.status === 'exhausted' ? '🔴' : '⚪'
        return `${icon} ${a.name} (${a.id}) · ${q?.remainingHint || 'ready'}`
      })
      await sendText(fromUser, contextToken, [
        `📊 Status | Default: ${curAgent ? `${curAgent.avatar} ${curAgent.name}` : state.defaultAgentId}`,
        `📋 Active Task: ${state.activeTaskId ? `#${state.activeTaskId}` : 'None (auto-created on next message)'}`,
        '',
        ...lines
      ].join('\n'))
      return
    }

    if (cmd.type === 'new') {
      state.activeTaskId = null
      saveState()
      emitStatus()
      await sendText(fromUser, contextToken, '✅ Started a fresh shared task thread.')
      return
    }

    if (cmd.type === 'switch') {
      const target = agents.find((a) => a.id === cmd.agentId)
      if (!target) {
        await sendText(fromUser, contextToken, `⚠️ Unknown agent "${cmd.rawTarget}". Send /help to list available BOTs.`)
        return
      }
      state.defaultAgentId = target.id
      saveState()
      emitStatus()
      await sendText(fromUser, contextToken, `✅ Default WeChat AI switched to ${target.avatar} ${target.name}.`)
      return
    }

    if (cmd.type === 'handoff') {
      const target = agents.find((a) => a.id === cmd.agentId)
      if (!target) {
        await sendText(fromUser, contextToken, `⚠️ Unknown handoff target "${cmd.rawTarget}".`)
        return
      }
      if (!state.activeTaskId) {
        await sendText(fromUser, contextToken, '⚠️ No active task yet. Send a task message first.')
        return
      }
      taskReplyRoute.set(Number(state.activeTaskId), { toUserId: fromUser, contextToken, updatedAt: Date.now() })
      state.defaultAgentId = target.id
      saveState()
      await sendText(fromUser, contextToken, `🔄 Handing off task #${state.activeTaskId} to ${target.avatar} ${target.name}...`)
      try {
        await onHandoff?.({ taskId: state.activeTaskId, toAgentId: target.id, nextGoal: cmd.nextGoal || `Continue task #${state.activeTaskId}` })
      } catch (err) {
        await sendText(fromUser, contextToken, `⚠️ Handoff failed: ${err.message}`)
      }
      return
    }

    const targetAgentId = cmd.type === 'mention' ? cmd.agentId : (state.defaultAgentId || 'antigravity')
    const prompt = cmd.prompt || userText
    const target = agents.find((a) => a.id === targetAgentId) || agents[0]
    if (!target) return

    try {
      let taskId = state.activeTaskId
      if (taskId) {
        try { engine.getTask(taskId, false) } catch { taskId = null }
      }
      if (!taskId) {
        const created = engine.createTask({
          projectId: 'default',
          title: `[WeChat] ${prompt.slice(0, 32)}`,
          goal: prompt,
          leadAgentId: target.id,
          createdBy: 'user'
        })
        taskId = created.id
        state.activeTaskId = taskId
        saveState()
        emitStatus()
        taskReplyRoute.set(Number(taskId), { toUserId: fromUser, contextToken, updatedAt: Date.now() })
        if (target.adapterType === 'local-cli') {
          await sendText(fromUser, contextToken, `⏳ Dispatched to ${target.avatar} ${target.name} (local CLI, ~15-40s). Reply will arrive here automatically...`)
        }
        await onDispatchMessage?.({ taskId, agentId: target.id, prompt, isNewTask: true })
      } else {
        taskReplyRoute.set(Number(taskId), { toUserId: fromUser, contextToken, updatedAt: Date.now() })
        if (target.adapterType === 'local-cli') {
          await sendText(fromUser, contextToken, `⏳ Working with ${target.avatar} ${target.name}, reply will push here once ready...`)
        }
        await onDispatchMessage?.({ taskId, agentId: target.id, prompt, isNewTask: false })
      }
    } catch (err) {
      await sendText(fromUser, contextToken, `⚠️ Dispatch failed: ${err.message}`)
    }
  }

  async function startPolling() {
    if (pollRunning || !state.botToken || stopped || isMemory) return
    pollRunning = true
    runtime.phase = 'connected'
    runtime.lastError = ''
    emitStatus()
    while (!stopped && state.botToken) {
      try {
        const res = await fetch(`${ILINK_BASE}/ilink/bot/getupdates`, {
          method: 'POST',
          headers: ilinkHeaders(state.botToken),
          body: JSON.stringify({
            base_info: { channel_version: CHANNEL_VERSION },
            get_updates_buf: state.getUpdatesBuf || ''
          })
        })
        if (!res.ok) {
          runtime.lastError = `getupdates HTTP ${res.status}`
          emitStatus()
          await new Promise((r) => setTimeout(r, 3000))
          continue
        }
        const data = await res.json()
        if (data.ret === -14 || data.errcode === -14) {
          state.botToken = ''
          saveState()
          runtime.phase = 'idle'
          runtime.lastError = 'WeChat session expired or replaced by another client. Please scan QR again.'
          emitStatus()
          break
        }
        if (data.get_updates_buf) {
          state.getUpdatesBuf = data.get_updates_buf
          saveState()
        }
        for (const msg of data.msgs || []) {
          await handleIncoming(msg)
        }
      } catch (err) {
        if (!stopped) {
          runtime.lastError = err.message
          emitStatus()
          await new Promise((r) => setTimeout(r, 3000))
        }
      }
    }
    pollRunning = false
  }

  async function startQrLogin() {
    if (qrAbort) qrAbort.abort()
    qrAbort = new AbortController()
    const signal = qrAbort.signal

    const qrRes = await fetch(`${ILINK_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`, { signal })
    if (!qrRes.ok) throw new Error(`Failed to fetch WeChat QR (HTTP ${qrRes.status})`)
    const qr = await qrRes.json()
    if (!qr.qrcode || !qr.qrcode_img_content) {
      throw new Error('Invalid WeChat iLink QR response')
    }

    runtime.phase = 'qr_wait'
    runtime.qrCode = qr.qrcode
    runtime.qrContent = qr.qrcode_img_content
    runtime.lastError = ''
    emitStatus()

    ;(async () => {
      try {
        while (!signal.aborted && !stopped) {
          await new Promise((r) => setTimeout(r, 2000))
          if (signal.aborted || stopped) break
          const stRes = await fetch(`${ILINK_BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`, { signal })
          if (!stRes.ok) continue
          const st = await stRes.json()
          const s = st.status || 'wait'
          if (s === 'scaned') {
            runtime.phase = 'qr_scaned'
            emitStatus()
          } else if (s === 'confirmed' && st.bot_token) {
            state.botToken = st.bot_token
            state.botId = st.ilink_bot_id || ''
            state.getUpdatesBuf = ''
            saveState()
            runtime.phase = 'connected'
            runtime.qrCode = ''
            runtime.qrContent = ''
            runtime.lastError = ''
            emitStatus()
            startPolling().catch(() => {})
            return
          } else if (s === 'expired') {
            runtime.phase = 'idle'
            runtime.qrContent = ''
            runtime.lastError = 'QR code expired. Click to generate a new QR.'
            emitStatus()
            return
          }
        }
      } catch (err) {
        if (!signal.aborted) {
          runtime.phase = 'error'
          runtime.lastError = err.message
          emitStatus()
        }
      }
    })()

    return getStatus()
  }

  function disconnect() {
    if (qrAbort) { qrAbort.abort(); qrAbort = null }
    state.botToken = ''
    state.botId = ''
    state.ownerUserId = ''
    state.getUpdatesBuf = ''
    saveState()
    runtime.phase = 'idle'
    runtime.qrCode = ''
    runtime.qrContent = ''
    runtime.lastError = ''
    emitStatus()
    return getStatus()
  }

  function updateConfig({ defaultAgentId, keepAwake } = {}) {
    if (defaultAgentId) {
      const resolved = resolveWechatBotAlias(defaultAgentId) || defaultAgentId
      state.defaultAgentId = resolved
      saveState()
    }
    if (typeof keepAwake === 'boolean') {
      applyKeepAwake(keepAwake)
    } else {
      emitStatus()
    }
    return getStatus()
  }

  function stop() {
    stopped = true
    if (qrAbort) { qrAbort.abort(); qrAbort = null }
    if (keepAwakeProc) {
      try { keepAwakeProc.kill() } catch {}
      keepAwakeProc = null
    }
  }

  if (!isMemory && state.botToken) {
    startPolling().catch(() => {})
  }
  if (!isMemory && state.keepAwake) {
    applyKeepAwake(true)
  }

  return {
    getStatus,
    startQrLogin,
    disconnect,
    updateConfig,
    notifyTaskReply,
    stop
  }
}
