#!/usr/bin/env node
/**
 * 跟屁虫 AI 综合平台 — Local Bridge 本地桥接守护进程
 *
 * 用途：
 * 跑在用户本地电脑上，主动发起出站 HTTPS/SSE 连接云端平台（无需公网 IP / 无需开端口）。
 * - 电脑开机启动：自动上报本地智能体（如 Codex CLI）在线，监听云端派活/交接事件。
 * - 收到任务唤醒：在本地执行配置的 CLI 命令或脚本，将输出自动回写为云端共享任务产物。
 * - 电脑关机：云端平台与云端 BOT 照常 24x7 运行，本地任务排队等待下次开机自动接续。
 *
 * 用法：
 *   PLATFORM_URL=https://bot.example.com AGENT_TOKEN=gpc_ag_xxx LOCAL_CMD="codex exec" node bridge/local-bridge.mjs
 */

import { spawn } from 'node:child_process'

const PLATFORM_URL = (process.env.PLATFORM_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const AGENT_TOKEN = process.env.AGENT_TOKEN || ''
const LOCAL_CMD = process.env.LOCAL_CMD || ''

if (!AGENT_TOKEN) {
  console.error('请设置环境变量 AGENT_TOKEN（通过 node src/server.mjs token <agentId> 生成）')
  process.exit(1)
}

async function api(path, body) {
  const res = await fetch(`${PLATFORM_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${AGENT_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return res.json()
}

function runLocalCommand(cmd, stdinText) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out.trim() || '(执行完成，无标准输出)')
      else reject(new Error(`退出码 ${code}\n${err || out}`))
    })
    child.stdin.end(stdinText)
  })
}

async function handleDispatch(payload) {
  const { taskId, contextPack, prompt } = payload
  console.log(`[Bridge] 收到任务 #${taskId} 唤醒：${contextPack?.title || ''}`)

  await api(`/api/agent/tasks/${taskId}/claim`, {}).catch(() => {})

  if (!LOCAL_CMD) {
    console.log('[Bridge] 未配置 LOCAL_CMD，已领取任务并打印上下文包供本地接管。')
    console.log(contextPack?.markdown || '')
    return
  }

  try {
    const input = `${contextPack?.markdown || ''}\n\n---\n最新指令：${prompt || ''}`
    const output = await runLocalCommand(LOCAL_CMD, input)
    await api(`/api/agent/tasks/${taskId}/artifact`, {
      title: `本地执行产物（${LOCAL_CMD}）`,
      kind: 'code',
      content: output,
      requestReview: false
    })
    console.log(`[Bridge] 任务 #${taskId} 产物已回传云端`)
  } catch (e) {
    await api(`/api/agent/tasks/${taskId}/message`, {
      content: `本地执行异常：${e.message}`
    }).catch(() => {})
    console.error(`[Bridge] 任务 #${taskId} 执行失败:`, e.message)
  }
}

async function connectLoop() {
  while (true) {
    try {
      console.log(`[Bridge] 正在连接云端平台 ${PLATFORM_URL}/api/bridge/stream ...`)
      const res = await fetch(`${PLATFORM_URL}/api/bridge/stream`, {
        headers: { Authorization: `Bearer ${AGENT_TOKEN}` }
      })
      if (!res.ok || !res.body) throw new Error(`连接失败 HTTP ${res.status}`)
      console.log('[Bridge] 已上线，等待云端派活与交接...')

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() || ''
        for (const frame of frames) {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data:'))
          if (!dataLine) continue
          const payload = JSON.parse(dataLine.slice(5).trim())
          if (payload.event === 'dispatch') {
            handleDispatch(payload)
          }
        }
      }
    } catch (err) {
      console.error('[Bridge] 连接断开，5 秒后重连：', err.message)
    }
    await new Promise((r) => setTimeout(r, 5000))
  }
}

connectLoop()
