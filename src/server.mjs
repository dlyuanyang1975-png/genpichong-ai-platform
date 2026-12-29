import http from 'node:http'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initDb } from './db.mjs'
import { createAuth } from './auth.mjs'
import { createEngine, HttpError } from './engine.mjs'
import { createAdapterRegistry } from './adapters/index.mjs'
import { handleMcpRequest } from './mcp.mjs'
import { createWechatIlinkGateway } from './wechat-ilink.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(__dirname, '..', 'public')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
}

export function createPlatformServer(options = {}) {
  const env = options.env || process.env
  const db = initDb(options.dataDir || env.DATA_DIR || 'data')
  const auth = createAuth(db, env)

  // SSE 实时推送客户端映射（res -> { username, sid }）
  const sseClients = new Map()
  function broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients.keys()) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  // Local Bridge 守护进程长连接集合（agentId -> Set<res>）
  const bridgeStreams = new Map()
  const bridgeHub = {
    isConnected(agentId) {
      return (bridgeStreams.get(agentId)?.size || 0) > 0
    },
    pushToAgent(agentId, payload) {
      const set = bridgeStreams.get(agentId)
      if (!set || set.size === 0) return false
      const frame = `data: ${JSON.stringify(payload)}\n\n`
      for (const res of set) {
        try {
          res.write(frame)
        } catch {
          set.delete(res)
        }
      }
      return set.size > 0
    }
  }

  const engine = createEngine(db, { onBroadcast: broadcast })

  const HANDOFF_TARGET_ALIASES = [
    ['antigravity', ['antigravity', '反重力']],
    ['codex', ['codex']],
    ['grok', ['grok bot', 'grok']],
    ['gpt', ['chatgpt', 'gpt']],
    ['gemini', ['gemini']],
    ['deepseek', ['deepseek']],
    ['minimax', ['minimax']],
    ['muse', ['muse', '跟屁虫']],
    ['dot', ['dot', '狗腿子']]
  ]

  function detectUserHandoffIntent(text, currentAgentId) {
    const s = String(text || '').trim()
    if (!/(转交给|转给|交给|移交给|移交|派给|交给平台上的|转到)/.test(s)) return null
    const lower = s.toLowerCase()
    for (const [agentId, aliases] of HANDOFF_TARGET_ALIASES) {
      if (agentId === currentAgentId) continue
      if (aliases.some((alias) => lower.includes(alias))) {
        return { toAgentId: agentId, nextGoal: s }
      }
    }
    return null
  }

  async function processAgentReply(taskId, agentId, rawReply, handoffDepth = 0) {
    const text = String(rawReply || '')
    const match = text.match(/\[\[HANDOFF:([a-z0-9_-]+)\|([^\]]+)\]\]/i)
    const cleanReply = match ? text.replace(match[0], '').trim() : text.trim()

    if (cleanReply) {
      engine.postMessage(taskId, { actorType: 'agent', actorId: agentId, content: cleanReply })
      wechatIlink?.notifyTaskReply(taskId, agentId, cleanReply).catch(() => {})
    }

    if (match) {
      const toAgentId = match[1].trim().toLowerCase()
      const nextGoal = match[2].trim()
      if (handoffDepth >= 3) {
        engine.postMessage(taskId, {
          actorType: 'system',
          actorId: agentId,
          content: `⚠️ 已达到单轮自动连续交接上限（3次），请人工确认后再继续转交至 ${toAgentId}`
        })
        return
      }
      if (toAgentId === agentId) return
      try {
        const result = engine.handoffTask(taskId, {
          fromActorType: 'agent',
          fromActorId: agentId,
          toAgentId,
          nextGoal,
          artifactTitle: `${agentId} 交接方案`,
          artifactContent: cleanReply || nextGoal
        })
        const target = engine.getAgentForDispatch(toAgentId)
        if (target) {
          const dispatch = await adapters.dispatch(target, {
            event: 'task.handoff',
            taskId,
            prompt: nextGoal,
            contextPack: result.contextPack,
            handoffDepth: handoffDepth + 1
          })
          if (dispatch?.reply) {
            await processAgentReply(taskId, target.id, dispatch.reply, handoffDepth + 1)
          }
        }
      } catch (err) {
        engine.postMessage(taskId, {
          actorType: 'system',
          actorId: agentId,
          content: `⚠️ 自动交接至 ${toAgentId} 失败：${err.message}`
        })
      }
    }
  }

  const adapters = createAdapterRegistry(bridgeHub, {
    onStatus(taskId, agentId, text) {
      try {
        engine.recordActivity(taskId, { agentId, clearStall: true })
        engine.postMessage(taskId, { actorType: 'system', actorId: agentId, content: text })
      } catch {}
    },
    onStream(taskId, agentId, partial) {
      if (partial) {
        try { engine.recordActivity(taskId, { agentId, clearStall: true }) } catch {}
      }
      broadcast('task:stream', { taskId, agentId, content: partial })
    },
    onStall(taskId, agentId, info = {}) {
      try {
        engine.markStalled(taskId, { agentId, stepId: info.stepId || '', reason: info.reason || 'stalled', detail: info.detail || '' })
      } catch {}
    },
    onReply(taskId, agentId, reply, handoffDepth = 0) {
      try {
        if (!/^⚠️/.test(String(reply || ''))) {
          engine.recordActivity(taskId, { agentId, clearStall: true })
        }
      } catch {}
      processAgentReply(taskId, agentId, reply, handoffDepth).catch(() => {})
    }
  })

  const wechatIlink = createWechatIlinkGateway({
    dataDir: options.dataDir || env.DATA_DIR || 'data',
    engine,
    onBroadcast: broadcast,
    async onDispatchMessage({ taskId, agentId, prompt, isNewTask }) {
      if (!isNewTask) {
        engine.postMessage(taskId, { actorType: 'user', actorId: 'user', targetAgentId: agentId, content: `[WeChat] ${prompt}` })
      }
      const target = engine.getAgentForDispatch(agentId)
      if (!target) throw new Error(`未知智能体: ${agentId}`)
      const contextPack = engine.buildContextPack(taskId, prompt)
      const dispatch = await adapters.dispatch(target, {
        event: isNewTask ? 'task.created' : 'task.message',
        taskId,
        prompt,
        contextPack
      })
      if (dispatch?.reply) {
        await processAgentReply(taskId, target.id, dispatch.reply, 0)
      } else if (dispatch?.delivered === false && dispatch?.note) {
        await wechatIlink.notifyTaskReply(taskId, target.id, `⚠️ ${dispatch.note}`)
      }
    },
    async onHandoff({ taskId, toAgentId, nextGoal }) {
      const curTask = engine.getTask(taskId, true)
      const prevAgentMsgs = curTask.events.filter((e) => e.actor_type === 'agent' && e.content.length > 20)
      const latest = prevAgentMsgs[prevAgentMsgs.length - 1]
      const result = engine.handoffTask(taskId, {
        fromActorType: curTask.lead ? 'agent' : 'user',
        fromActorId: curTask.lead?.agent_id || 'user',
        toAgentId,
        nextGoal,
        artifactTitle: latest ? `${latest.actor_id} 阶段输出` : '',
        artifactContent: latest ? latest.content : ''
      })
      const target = engine.getAgentForDispatch(toAgentId)
      if (target) {
        const dispatch = await adapters.dispatch(target, {
          event: 'task.handoff',
          taskId,
          prompt: nextGoal,
          contextPack: result.contextPack,
          handoffDepth: 1
        })
        if (dispatch?.reply) {
          await processAgentReply(taskId, target.id, dispatch.reply, 1)
        }
      }
    }
  })

  async function readJsonBody(req, maxBytes = 1024 * 1024) {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > maxBytes) throw new HttpError(413, '请求体过大')
    }
    if (!raw.trim()) return {}
    try {
      return JSON.parse(raw)
    } catch {
      throw new HttpError(400, '请求体不是合法 JSON')
    }
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    })
    res.end(JSON.stringify(data))
  }

  function requireUser(req, checkCsrf = false, { allowPendingPasswordChange = false } = {}) {
    const session = auth.getSession(req)
    if (!session) throw new HttpError(401, '请先登录', 'UNAUTHORIZED')
    if (checkCsrf) {
      const token = req.headers['x-csrf-token']
      if (!token || token !== session.csrf) {
        throw new HttpError(403, 'CSRF 校验失败，请刷新页面重试', 'INVALID_CSRF')
      }
    }
    if (session.mustChangePassword && !allowPendingPasswordChange) {
      throw new HttpError(403, '首次登录请先修改初始管理员密码', 'PASSWORD_CHANGE_REQUIRED')
    }
    return session
  }

  function requireAgent(req, scope) {
    const agent = auth.authenticateAgent(req, scope)
    if (!agent) throw new HttpError(401, '无效的智能体令牌', 'UNAUTHORIZED_AGENT')
    return agent
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const pathname = url.pathname
    const method = req.method

    // 安全头
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')

    try {
      // ----------------------------------------------------------------
      // 1. 健康检查
      // ----------------------------------------------------------------
      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, mode: 'local-subscription-ready', time: Date.now() })
      }

      // ----------------------------------------------------------------
      // 2. 认证接口（登录 / 登出 / 当前会话）
      // ----------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req)
        const ip = req.socket?.remoteAddress || 'local'
        const result = auth.login(body.username, body.password, ip)
        return sendJson(res, 200, {
          username: result.username,
          csrf: result.csrf,
          mustChangePassword: result.mustChangePassword
        }, { 'Set-Cookie': result.cookie })
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const session = auth.getSession(req)
        if (!session) return sendJson(res, 200, { authenticated: false })
        return sendJson(res, 200, {
          authenticated: true,
          username: session.username,
          csrf: session.csrf,
          mustChangePassword: session.mustChangePassword
        })
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const session = requireUser(req, true, { allowPendingPasswordChange: true })
        auth.logout(session.sid)
        for (const [sseRes, meta] of sseClients) {
          if (meta.sid === session.sid) {
            sseClients.delete(sseRes)
            try { sseRes.end() } catch {}
          }
        }
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'gpc_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' })
      }

      if (method === 'POST' && pathname === '/api/auth/password') {
        const session = requireUser(req, true, { allowPendingPasswordChange: true })
        const body = await readJsonBody(req)
        const result = auth.changePassword(session.username, body.oldPassword, body.newPassword, {
          currentSid: session.sid
        })
        for (const [sseRes, meta] of sseClients) {
          if (meta.username !== session.username) continue
          if (meta.sid === session.sid && result.sid) {
            meta.sid = result.sid
          } else {
            sseClients.delete(sseRes)
            try { sseRes.end() } catch {}
          }
        }
        const extraHeaders = result.cookie ? { 'Set-Cookie': result.cookie } : {}
        return sendJson(res, 200, {
          ok: result.ok,
          mustChangePassword: result.mustChangePassword,
          csrf: result.csrf
        }, extraHeaders)
      }

      // ----------------------------------------------------------------
      // 3. 标准 MCP Server 端点（供支持 MCP 的智能体直连）
      // ----------------------------------------------------------------
      if (method === 'POST' && pathname === '/mcp') {
        const agent = requireAgent(req, 'task:read')
        const body = await readJsonBody(req)
        const rpcRes = handleMcpRequest(body, agent, engine, adapters)
        return sendJson(res, 200, rpcRes)
      }

      // ----------------------------------------------------------------
      // 4. Local Bridge 长连接通道（SSE）
      // ----------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/bridge/stream') {
        const agent = requireAgent(req, 'task:read')
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        if (!bridgeStreams.has(agent.id)) bridgeStreams.set(agent.id, new Set())
        bridgeStreams.get(agent.id).add(res)
        engine.setAgentPresence(agent.id, 'online')
        res.write(`data: ${JSON.stringify({ event: 'connected', agentId: agent.id })}\n\n`)

        const heartbeat = setInterval(() => {
          try { res.write(': ping\n\n') } catch {}
        }, 25_000)

        req.on('close', () => {
          clearInterval(heartbeat)
          bridgeStreams.get(agent.id)?.delete(res)
          if (!bridgeHub.isConnected(agent.id)) {
            engine.setAgentPresence(agent.id, 'offline')
          }
        })
        return
      }

      // ----------------------------------------------------------------
      // 5. 智能体专用 REST API（支持收件箱、交接、产物、评审、共享记忆）
      // ----------------------------------------------------------------
      if (pathname.startsWith('/api/agent/')) {
        if (method === 'GET' && pathname === '/api/agent/agents') {
          requireAgent(req, 'task:read')
          return sendJson(res, 200, engine.listAgents().map((a) => ({
            id: a.id,
            name: a.name,
            avatar: a.avatar,
            adapterType: a.adapterType,
            capabilities: a.capabilities,
            onlineStatus: a.onlineStatus,
            activeTaskCount: a.activeTaskCount,
            quotas: a.quotas
          })))
        }

        if (method === 'GET' && pathname === '/api/agent/tasks') {
          const agent = requireAgent(req, 'task:read')
          const onlyMine = url.searchParams.get('mine') !== '0'
          const status = url.searchParams.get('status') || undefined
          return sendJson(res, 200, engine.listTasks({ agentId: onlyMine ? agent.id : undefined, status }))
        }

        if (method === 'POST' && pathname === '/api/agent/tasks') {
          const caller = requireAgent(req, 'task:write')
          const body = await readJsonBody(req)
          const leadAgentId = body.leadAgentId || body.agentId || ''
          const task = engine.createTask({
            projectId: body.projectId || 'default',
            parentId: body.parentId || null,
            title: body.title || String(body.goal || body.prompt || '').slice(0, 40) || '外部调度任务',
            goal: body.goal || body.prompt || '',
            leadAgentId: leadAgentId || caller.id,
            collaboratorIds: Array.isArray(body.collaboratorIds) ? body.collaboratorIds : [],
            priority: body.priority || 'normal',
            createdBy: caller.id
          })
          let dispatch = null
          const targetId = leadAgentId || caller.id
          if (targetId && targetId !== caller.id && body.dispatch !== false) {
            const target = engine.getAgentForDispatch(targetId)
            if (target) {
              const contextPack = engine.buildContextPack(task.id, body.prompt || body.goal || task.title)
              dispatch = await adapters.dispatch(target, {
                event: 'task.created',
                taskId: task.id,
                prompt: body.prompt || body.goal || task.title,
                contextPack
              }).catch((err) => ({ delivered: false, error: err.message }))
              if (dispatch?.reply) {
                await processAgentReply(task.id, target.id, dispatch.reply, 0)
              } else if (dispatch?.error) {
                engine.postMessage(task.id, { actorType: 'agent', actorId: target.id, content: `⚠️ 调用失败：${dispatch.error}` })
              }
            }
          }
          return sendJson(res, 201, { task: engine.getTask(task.id, true), dispatch })
        }

        const taskGetMatch = pathname.match(/^\/api\/agent\/tasks\/(\d+)$/)
        if (taskGetMatch && method === 'GET') {
          requireAgent(req, 'task:read')
          return sendJson(res, 200, engine.getTask(Number(taskGetMatch[1]), true))
        }

        const taskActionMatch = pathname.match(/^\/api\/agent\/tasks\/(\d+)\/(context|claim|message|artifact|handoff|review|dispatch)$/)
        if (taskActionMatch) {
          const [, idStr, action] = taskActionMatch
          const taskId = Number(idStr)

          if (method === 'GET' && action === 'context') {
            requireAgent(req, 'task:read')
            return sendJson(res, 200, engine.buildContextPack(taskId))
          }
          if (method === 'POST' && action === 'dispatch') {
            const caller = requireAgent(req, 'task:write')
            const body = await readJsonBody(req)
            const targetId = body.agentId || body.toAgentId
            if (!targetId) throw new HttpError(400, '缺少目标智能体 agentId')
            const target = engine.getAgentForDispatch(targetId)
            if (!target) throw new HttpError(404, `未找到目标 BOT: ${targetId}`)
            const prompt = String(body.prompt || body.content || '').trim()
            if (prompt) {
              engine.postMessage(taskId, { actorType: 'agent', actorId: caller.id, targetAgentId: target.id, content: prompt })
            }
            const contextPack = engine.buildContextPack(taskId, prompt)
            const dispatch = await adapters.dispatch(target, {
              event: 'task.dispatch',
              taskId,
              prompt: prompt || contextPack.goal || contextPack.title,
              contextPack
            }).catch((err) => ({ delivered: false, error: err.message }))
            if (dispatch?.reply) {
              await processAgentReply(taskId, target.id, dispatch.reply, 0)
            }
            return sendJson(res, 200, { task: engine.getTask(taskId, true), dispatch })
          }
          if (method === 'POST' && action === 'claim') {
            const agent = requireAgent(req, 'task:write')
            return sendJson(res, 200, engine.claimTask(taskId, agent.id))
          }
          if (method === 'POST' && action === 'message') {
            const agent = requireAgent(req, 'task:write')
            const body = await readJsonBody(req)
            return sendJson(res, 200, engine.postMessage(taskId, { actorType: 'agent', actorId: agent.id, content: body.content }))
          }
          if (method === 'POST' && action === 'artifact') {
            const agent = requireAgent(req, 'task:write')
            const body = await readJsonBody(req)
            return sendJson(res, 200, engine.submitArtifact(taskId, {
              authorType: 'agent',
              authorId: agent.id,
              kind: body.kind || 'text',
              title: body.title,
              content: body.content,
              requestReview: Boolean(body.requestReview)
            }))
          }
          if (method === 'POST' && action === 'handoff') {
            const agent = requireAgent(req, 'task:handoff')
            const body = await readJsonBody(req)
            const result = engine.handoffTask(taskId, {
              fromActorType: 'agent',
              fromActorId: agent.id,
              toAgentId: body.toAgentId,
              nextGoal: body.nextGoal || '',
              artifactTitle: body.artifactTitle || '',
              artifactContent: body.artifactContent || ''
            })
            const targetAgent = engine.listAgents().find((a) => a.id === body.toAgentId)
            const dispatch = targetAgent
              ? await adapters.dispatch(targetAgent, {
                  event: 'task.handoff',
                  taskId,
                  prompt: body.nextGoal || '',
                  contextPack: result.contextPack
                })
              : null
            return sendJson(res, 200, { ...result, dispatch })
          }
          if (method === 'POST' && action === 'review') {
            const agent = requireAgent(req, 'task:write')
            const body = await readJsonBody(req)
            return sendJson(res, 200, engine.reviewTask(taskId, {
              reviewerType: 'agent',
              reviewerId: agent.id,
              decision: body.decision,
              comment: body.comment || ''
            }))
          }
        }

        if (method === 'GET' && pathname === '/api/agent/memories') {
          requireAgent(req, 'memory:read')
          const projectId = url.searchParams.get('projectId') || 'default'
          const query = url.searchParams.get('q') || undefined
          return sendJson(res, 200, engine.listMemories({ projectId, query }))
        }

        if (method === 'POST' && pathname === '/api/agent/memories') {
          const agent = requireAgent(req, 'memory:write')
          const body = await readJsonBody(req)
          return sendJson(res, 201, engine.addMemory({ ...body, createdBy: agent.id }))
        }

        throw new HttpError(404, '未找到智能体 API 路径')
      }

      // ----------------------------------------------------------------
      // 6. 使用者前端 API（需登录 Cookie + 写操作 CSRF）
      // ----------------------------------------------------------------
      if (pathname === '/api/events' && method === 'GET') {
        const session = requireUser(req, false)
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        sseClients.set(res, { username: session.username, sid: session.sid })
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`)
        const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 25_000)
        req.on('close', () => {
          clearInterval(ping)
          sseClients.delete(res)
        })
        return
      }

      if (pathname.startsWith('/api/')) {
        const isWrite = method !== 'GET'
        requireUser(req, isWrite)

        // 平台系统设置（代理 / 超时 / 导出备份）
        if (method === 'GET' && pathname === '/api/settings') {
          return sendJson(res, 200, {
            proxyUrl: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '',
            cliTimeoutSec: Number(process.env.CLI_TIMEOUT_SEC || 180),
            version: '2.0.0',
            dataDir: options.dataDir || env.DATA_DIR || 'data'
          })
        }
        if (method === 'PATCH' && pathname === '/api/settings') {
          const body = await readJsonBody(req)
          const rawProxy = String(body.proxyUrl || '').trim()
          if (/[\r\n\0]/.test(rawProxy)) {
            throw new HttpError(400, '代理地址包含非法控制字符或换行符', 'INVALID_PROXY_URL')
          }
          let proxyUrl = ''
          if (rawProxy) {
            let parsed
            try { parsed = new URL(rawProxy) } catch { throw new HttpError(400, '代理地址不是合法的 URL', 'INVALID_PROXY_URL') }
            if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
              throw new HttpError(400, '代理地址仅支持 http:// 或 https:// 协议', 'INVALID_PROXY_URL')
            }
            proxyUrl = parsed.origin + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '')
          }
          const cliTimeoutSec = Math.max(30, Math.min(600, Number(body.cliTimeoutSec || 180)))
          if (proxyUrl) {
            process.env.HTTP_PROXY = proxyUrl
            process.env.HTTPS_PROXY = proxyUrl
          } else {
            delete process.env.HTTP_PROXY
            delete process.env.HTTPS_PROXY
          }
          process.env.CLI_TIMEOUT_SEC = String(cliTimeoutSec)
          // 同步持久化到 .env.local（若存在），同时确保不保留明文 ADMIN_PASSWORD
          const envPath = join(__dirname, '..', '.env.local')
          if (existsSync(envPath)) {
            const lines = readFileSync(envPath, 'utf8')
              .split(/\r?\n/)
              .filter((l) => l.trim() && !/^(HTTP_PROXY|HTTPS_PROXY|CLI_TIMEOUT_SEC|ADMIN_PASSWORD)\s*=/.test(l.trim()))
            if (proxyUrl) {
              lines.push(`HTTP_PROXY=${proxyUrl}`, `HTTPS_PROXY=${proxyUrl}`)
            }
            lines.push(`CLI_TIMEOUT_SEC=${cliTimeoutSec}`)
            writeFileSync(envPath, lines.join('\n') + '\n', 'utf8')
          }
          return sendJson(res, 200, { ok: true, proxyUrl, cliTimeoutSec })
        }
        if (method === 'GET' && pathname === '/api/export') {
          const projects = engine.listProjects()
          const agents = engine.listAgents()
          const quotas = engine.listQuotas()
          const tasks = engine.listTasks({}).map((t) => engine.getTask(t.id, true))
          const memories = projects.flatMap((p) => engine.listMemories({ projectId: p.id }))
          return sendJson(res, 200, {
            exportedAt: new Date().toISOString(),
            version: '2.0.0',
            projects,
            agents,
            quotas,
            memories,
            tasks
          })
        }

        // 总览快照
        if (method === 'GET' && pathname === '/api/bootstrap') {
          const projectId = url.searchParams.get('projectId') || 'default'
          return sendJson(res, 200, {
            projects: engine.listProjects(),
            agents: engine.listAgents(),
            tasks: engine.listTasks({ projectId }),
            quotas: engine.listQuotas(),
            memories: engine.listMemories({ projectId }),
            adapterTypes: adapters.listTypes(),
            providerPresets: adapters.presets
          })
        }

        // 项目（支持本地工作区绑定与安全护栏）
        if (method === 'POST' && pathname === '/api/projects') {
          return sendJson(res, 201, engine.createProject(await readJsonBody(req)))
        }
        const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/)
        if (projectMatch && method === 'PATCH') {
          return sendJson(res, 200, engine.updateProject(decodeURIComponent(projectMatch[1]), await readJsonBody(req)))
        }

        // 智能体管理（插件式热注册）
        if (method === 'GET' && pathname === '/api/agents') {
          return sendJson(res, 200, engine.listAgents())
        }
        if (method === 'POST' && pathname === '/api/agents') {
          return sendJson(res, 201, engine.registerAgent(await readJsonBody(req)))
        }
        const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)(\/token)?$/)
        if (agentMatch) {
          const [, agentId, tokenPart] = agentMatch
          if (method === 'POST' && tokenPart === '/token') {
            const body = await readJsonBody(req)
            const token = auth.issueAgentToken(agentId, body.scopes)
            return sendJson(res, 200, { agentId, token })
          }
          if (method === 'PATCH' && !tokenPart) {
            return sendJson(res, 200, engine.updateAgent(agentId, await readJsonBody(req)))
          }
        }

        // 任务 CRUD 与协作编排
        if (method === 'GET' && pathname === '/api/tasks') {
          return sendJson(res, 200, engine.listTasks({
            projectId: url.searchParams.get('projectId') || undefined,
            agentId: url.searchParams.get('agentId') || undefined,
            status: url.searchParams.get('status') || undefined
          }))
        }
        if (method === 'POST' && pathname === '/api/tasks') {
          const body = await readJsonBody(req)
          const task = engine.createTask({ ...body, createdBy: 'user' })
          let dispatch = null
          if (body.leadAgentId) {
            const lead = engine.getAgentForDispatch(body.leadAgentId)
            if (lead) {
              const contextPack = engine.buildContextPack(task.id, body.goal || '')
              dispatch = await adapters.dispatch(lead, {
                event: 'task.created',
                taskId: task.id,
                prompt: body.goal || body.title,
                contextPack
              }).catch((err) => ({ delivered: false, error: err.message }))
              if (dispatch?.reply) {
                await processAgentReply(task.id, lead.id, dispatch.reply, 0)
              } else if (dispatch?.error) {
                engine.postMessage(task.id, { actorType: 'agent', actorId: lead.id, content: `⚠️ 调用失败：${dispatch.error}` })
              } else if (dispatch?.delivered === false && dispatch?.note) {
                engine.postMessage(task.id, { actorType: 'system', actorId: lead.id, content: `⚠️ ${dispatch.note}` })
              }
            }
          }
          return sendJson(res, 201, { task: engine.getTask(task.id, true), dispatch })
        }

        // 步骤级依赖、停滞观测、单步重试与局部重跑（借鉴 AgentTeams v1.3）
        const stepListMatch = pathname.match(/^\/api\/tasks\/(\d+)\/steps$/)
        if (stepListMatch) {
          const taskId = Number(stepListMatch[1])
          if (method === 'GET') return sendJson(res, 200, engine.listTaskSteps(taskId))
          if (method === 'POST') {
            const body = await readJsonBody(req)
            const step = engine.addTaskStep(taskId, body)
            return sendJson(res, 201, { step, task: engine.getTask(taskId, true) })
          }
        }

        const stepActionMatch = pathname.match(/^\/api\/tasks\/(\d+)\/steps\/([^/]+)(?:\/(retry|rerun))?$/)
        if (stepActionMatch) {
          const taskId = Number(stepActionMatch[1])
          const stepId = decodeURIComponent(stepActionMatch[2])
          const stepAction = stepActionMatch[3] || ''
          const body = await readJsonBody(req)

          if (method === 'PATCH' && !stepAction) {
            const step = engine.updateTaskStep(taskId, stepId, body)
            return sendJson(res, 200, { step, task: engine.getTask(taskId, true) })
          }

          if (method === 'POST' && stepAction === 'retry') {
            const result = engine.retryStep(taskId, stepId, body)
            const ownerId = result.step.ownerAgentId || result.task.lead?.agent_id
            let dispatch = null
            if (ownerId && body.dispatch !== false) {
              const target = engine.getAgentForDispatch(ownerId)
              if (target) {
                dispatch = await adapters.dispatch(target, {
                  event: 'task.step_retry',
                  taskId,
                  stepId,
                  prompt: body.instruction || result.step.instruction || result.step.title,
                  contextPack: result.contextPack
                }).catch((err) => ({ delivered: false, error: err.message }))
                if (dispatch?.reply) await processAgentReply(taskId, target.id, dispatch.reply, 0)
              }
            }
            return sendJson(res, 200, { ...result, task: engine.getTask(taskId, true), dispatch })
          }

          if (method === 'POST' && stepAction === 'rerun') {
            const result = engine.rerunFromStep(taskId, stepId, body)
            const ownerId = result.targetStep.ownerAgentId || result.task.lead?.agent_id
            let dispatch = null
            if (ownerId && body.dispatch !== false) {
              const target = engine.getAgentForDispatch(ownerId)
              if (target) {
                dispatch = await adapters.dispatch(target, {
                  event: 'task.step_rerun',
                  taskId,
                  stepId,
                  prompt: body.instruction || result.targetStep.instruction || result.targetStep.title,
                  contextPack: result.contextPack
                }).catch((err) => ({ delivered: false, error: err.message }))
                if (dispatch?.reply) await processAgentReply(taskId, target.id, dispatch.reply, 0)
              }
            }
            return sendJson(res, 200, { ...result, task: engine.getTask(taskId, true), dispatch })
          }
        }

        // 单 BOT 转向 / 叫停（作用域严格限定为 (taskId, agentId)，不影响并行中的其他 BOT）
        const steerMatch = pathname.match(/^\/api\/tasks\/(\d+)\/agents\/([^/]+)\/steer$/)
        if (steerMatch && method === 'POST') {
          const taskId = Number(steerMatch[1])
          const agentId = decodeURIComponent(steerMatch[2])
          const body = await readJsonBody(req)
          const action = body.action === 'stop' ? 'stop' : 'steer'
          const instruction = String(body.instruction || '').trim()
          const target = engine.getAgentForDispatch(agentId)
          if (!target) throw new HttpError(404, `未知智能体: ${agentId}`)

          const interruptResult = await adapters.interrupt(target, taskId, instruction || (action === 'stop' ? '用户单点叫停' : '用户单点转向'))
          let dispatch = null

          if (action === 'stop') {
            engine.markStalled(taskId, { agentId, stepId: body.stepId || '', reason: 'manual_stopped', detail: instruction || '已单点叫停该 BOT，并行任务不受影响' })
            engine.postMessage(taskId, {
              actorType: 'system',
              actorId: agentId,
              targetAgentId: agentId,
              content: `🛑 已单点叫停 ${target.name}${instruction ? `（备注：${instruction}）` : ''}，其他并行 BOT 不受影响继续运行。`
            })
          } else {
            if (!instruction) throw new HttpError(400, '转向指令不能为空')
            engine.recordActivity(taskId, { agentId, stepId: body.stepId || '', clearStall: true })
            engine.postMessage(taskId, {
              actorType: 'user',
              actorId: 'user',
              targetAgentId: agentId,
              content: `🧭 [单点转向 → ${target.name}] ${instruction}`
            })
            const contextPack = engine.buildContextPack(taskId, instruction)
            if (body.dispatch !== false) {
              dispatch = await adapters.dispatch(target, {
                event: 'task.steer',
                taskId,
                stepId: body.stepId || '',
                prompt: instruction,
                contextPack
              }).catch((err) => ({ delivered: false, error: err.message }))
              if (dispatch?.reply) await processAgentReply(taskId, target.id, dispatch.reply, 0)
            }
          }

          return sendJson(res, 200, {
            ok: true,
            action,
            scopedTo: { taskId, agentId },
            interrupted: Boolean(interruptResult?.interrupted),
            dispatch,
            task: engine.getTask(taskId, true)
          })
        }

        const taskMatch = pathname.match(/^\/api\/tasks\/(\d+)(?:\/(context|message|role|handoff|artifact|review|status|dispatch|compact))?$/)
        if (taskMatch) {
          const [, idStr, action] = taskMatch
          const taskId = Number(idStr)

          if (method === 'GET' && !action) return sendJson(res, 200, engine.getTask(taskId, true))
          if (method === 'GET' && action === 'context') return sendJson(res, 200, engine.buildContextPack(taskId))

          const body = await readJsonBody(req)
          if (method === 'POST' && action === 'message') {
            const event = engine.postMessage(taskId, {
              actorType: body.actorType || 'user',
              actorId: body.actorId || 'user',
              targetAgentId: body.targetAgentId || '',
              content: body.content
            })

            // 若用户直接口头指示“把方案/任务转给某某BOT”，平台直接执行原子交接并唤醒目标BOT，不依赖上游模型是否吐出协议标记
            const directIntent = (body.actorType || 'user') === 'user'
              ? detectUserHandoffIntent(body.content, body.dispatchToAgentId || body.targetAgentId || '')
              : null
            if (directIntent) {
              const curTask = engine.getTask(taskId, true)
              const prevAgentMsgs = curTask.events.filter((e) => e.actor_type === 'agent' && e.content.length > 40)
              const latestSubstantive = prevAgentMsgs[prevAgentMsgs.length - 1]
              const result = engine.handoffTask(taskId, {
                fromActorType: curTask.lead ? 'agent' : 'user',
                fromActorId: curTask.lead?.agent_id || 'user',
                toAgentId: directIntent.toAgentId,
                nextGoal: directIntent.nextGoal,
                artifactTitle: latestSubstantive ? `${latestSubstantive.actor_id} 上游方案/评估` : '',
                artifactContent: latestSubstantive ? latestSubstantive.content : ''
              })
              const target = engine.getAgentForDispatch(directIntent.toAgentId)
              let dispatch = null
              if (target) {
                dispatch = await adapters.dispatch(target, {
                  event: 'task.handoff',
                  taskId,
                  prompt: directIntent.nextGoal,
                  contextPack: result.contextPack,
                  handoffDepth: 1
                }).catch((err) => ({ delivered: false, error: err.message }))
                if (dispatch?.reply) {
                  await processAgentReply(taskId, target.id, dispatch.reply, 1)
                }
              }
              return sendJson(res, 200, { event, task: engine.getTask(taskId, true), dispatch, autoHandedOffTo: directIntent.toAgentId })
            }

            let dispatch = null
            if (body.dispatchToAgentId) {
              const target = engine.getAgentForDispatch(body.dispatchToAgentId)
              if (target) {
                const contextPack = engine.buildContextPack(taskId, body.content)
                dispatch = await adapters.dispatch(target, {
                  event: 'task.message',
                  taskId,
                  prompt: body.content,
                  contextPack
                }).catch((err) => ({ delivered: false, error: err.message }))
                if (dispatch?.reply) {
                  await processAgentReply(taskId, target.id, dispatch.reply, 0)
                } else if (dispatch?.error) {
                  engine.postMessage(taskId, { actorType: 'agent', actorId: target.id, content: `⚠️ 调用失败：${dispatch.error}` })
                } else if (dispatch?.delivered === false && dispatch?.note) {
                  engine.postMessage(taskId, { actorType: 'system', actorId: target.id, content: `⚠️ ${dispatch.note}` })
                }
              }
            }
            return sendJson(res, 200, { event, task: engine.getTask(taskId, true), dispatch })
          }

          if (method === 'POST' && action === 'role') {
            return sendJson(res, 200, engine.assignRole(taskId, {
              agentId: body.agentId,
              role: body.role,
              assignedBy: 'user'
            }))
          }

          if (method === 'POST' && action === 'handoff') {
            const result = engine.handoffTask(taskId, {
              fromActorType: body.fromActorType || 'user',
              fromActorId: body.fromActorId || 'user',
              toAgentId: body.toAgentId,
              nextGoal: body.nextGoal || '',
              artifactTitle: body.artifactTitle || '',
              artifactContent: body.artifactContent || '',
              keepAsCollaborator: body.keepAsCollaborator !== false
            })
            const target = engine.listAgents().find((a) => a.id === body.toAgentId)
            const dispatch = target
              ? await adapters.dispatch(target, {
                  event: 'task.handoff',
                  taskId,
                  prompt: body.nextGoal || '',
                  contextPack: result.contextPack
                }).catch((err) => ({ delivered: false, error: err.message }))
              : null
            return sendJson(res, 200, { ...result, dispatch })
          }

          if (method === 'POST' && action === 'artifact') {
            return sendJson(res, 200, engine.submitArtifact(taskId, {
              authorType: body.authorType || 'agent',
              authorId: body.authorId || 'user',
              kind: body.kind || 'text',
              title: body.title,
              content: body.content,
              requestReview: Boolean(body.requestReview)
            }))
          }

          if (method === 'POST' && action === 'review') {
            return sendJson(res, 200, engine.reviewTask(taskId, {
              reviewerType: body.reviewerType || 'user',
              reviewerId: body.reviewerId || 'user',
              decision: body.decision,
              comment: body.comment || ''
            }))
          }

          if (method === 'POST' && action === 'compact') {
            return sendJson(res, 200, engine.compactTask(taskId, { actorType: 'user', actorId: 'user' }))
          }

          if (method === 'POST' && action === 'status') {
            return sendJson(res, 200, engine.updateTaskStatus(taskId, {
              status: body.status,
              actorType: 'user',
              actorId: 'user',
              reason: body.reason || ''
            }))
          }

          if (method === 'POST' && action === 'dispatch') {
            const target = engine.listAgents().find((a) => a.id === body.agentId)
            if (!target) throw new HttpError(404, '未找到目标 BOT')
            const contextPack = engine.buildContextPack(taskId, body.prompt || '')
            const dispatch = await adapters.dispatch(target, {
              event: 'task.dispatch',
              taskId,
              prompt: body.prompt || '',
              contextPack
            })
            return sendJson(res, 200, { dispatch, contextPack })
          }
        }

        // 微信官方 iLink 通道管理（扫码绑定 / 断连 / 默认 BOT 与防休眠）
        if (method === 'GET' && pathname === '/api/wechat/status') {
          return sendJson(res, 200, wechatIlink.getStatus())
        }
        if (method === 'POST' && pathname === '/api/wechat/qr') {
          return sendJson(res, 200, await wechatIlink.startQrLogin())
        }
        if (method === 'POST' && pathname === '/api/wechat/disconnect') {
          return sendJson(res, 200, wechatIlink.disconnect())
        }
        if (method === 'PATCH' && pathname === '/api/wechat/config') {
          return sendJson(res, 200, wechatIlink.updateConfig(await readJsonBody(req)))
        }

        // 额度管理
        if (method === 'GET' && pathname === '/api/quotas') {
          return sendJson(res, 200, engine.listQuotas())
        }
        if (method === 'POST' && pathname === '/api/quotas') {
          return sendJson(res, 200, engine.upsertQuota(await readJsonBody(req)))
        }

        // 共享记忆管理
        if (method === 'GET' && pathname === '/api/memories') {
          return sendJson(res, 200, engine.listMemories({
            projectId: url.searchParams.get('projectId') || 'default',
            kind: url.searchParams.get('kind') || undefined,
            query: url.searchParams.get('q') || undefined
          }))
        }
        if (method === 'POST' && pathname === '/api/memories') {
          return sendJson(res, 201, engine.addMemory({ ...(await readJsonBody(req)), createdBy: 'user' }))
        }
        const memMatch = pathname.match(/^\/api\/memories\/(\d+)$/)
        if (memMatch && method === 'PATCH') {
          return sendJson(res, 200, engine.updateMemory(Number(memMatch[1]), await readJsonBody(req)))
        }

        throw new HttpError(404, `未找到接口: ${method} ${pathname}`)
      }

      // ----------------------------------------------------------------
      // 7. 静态前端托管（PWA）
      // ----------------------------------------------------------------
      if (method === 'GET') {
        const cleanPath = pathname === '/' ? '/index.html' : pathname
        const filePath = join(PUBLIC_DIR, cleanPath.replace(/^\/+/, ''))
        if (filePath.startsWith(PUBLIC_DIR) && existsSync(filePath)) {
          const ext = extname(filePath)
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store'
          })
          res.end(readFileSync(filePath))
          return
        }
      }

      throw new HttpError(404, '页面不存在')
    } catch (err) {
      const status = err?.status || 500
      if (status === 500) console.error('[Server Error]', err)
      sendJson(res, status, {
        error: err?.message || '服务器内部错误',
        code: err?.code || 'ERROR'
      })
    }
  }

  const server = http.createServer(handleRequest)
  server.on('close', () => wechatIlink.stop())
  return { server, db, auth, engine, adapters, wechatIlink }
}

// CLI 直接运行入口
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const { server, auth } = createPlatformServer()

  if (process.argv[2] === 'token') {
    const agentId = process.argv[3]
    if (!agentId) {
      console.error('用法：node src/server.mjs token <agentId>')
      process.exit(1)
    }
    console.log(auth.issueAgentToken(agentId))
    process.exit(0)
  }

  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT || 3080)
  server.listen(port, host, () => {
    console.log(`跟屁虫 AI 综合平台 v2 已启动：http://${host}:${port}`)
  })
}
