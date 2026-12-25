#!/usr/bin/env node
/**
 * 跟屁虫（Muse）免配置任务助手脚本：
 * 跟屁虫无需配置 MCP，直接运行本脚本即可：
 *   node scripts/muse-inbox.mjs list                          # 查看指派给跟屁虫的任务
 *   node scripts/muse-inbox.mjs claim <taskId>                # 领取任务并打印完整上下文与共享记忆
 *   node scripts/muse-inbox.mjs reply <taskId> "回复内容"      # 直接回写回复到平台聊天框
 *   node scripts/muse-inbox.mjs artifact <taskId> "标题" "正文" # 提交阶段产物
 *   node scripts/muse-inbox.mjs handoff <taskId> <toBotId> "下一步目标" # 直接交接给下一个 BOT
 */

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const BASE = (process.env.PLATFORM_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const TOKEN = (process.env.AGENT_TOKEN || readFileSync(join(ROOT, 'data', '.muse-token'), 'utf8')).trim()

async function api(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.error || JSON.stringify(data)}`)
  return data
}

const [, , cmd, arg1, arg2, arg3] = process.argv

try {
  if (cmd === 'list') {
    const tasks = await api('/api/agent/tasks?mine=1')
    console.log(JSON.stringify(tasks, null, 2))
  } else if (cmd === 'claim' && arg1) {
    const res = await api(`/api/agent/tasks/${arg1}/claim`, {})
    console.log(res.contextPack.markdown)
  } else if (cmd === 'context' && arg1) {
    const pack = await api(`/api/agent/tasks/${arg1}/context`)
    console.log(pack.markdown)
  } else if (cmd === 'reply' && arg1 && arg2) {
    const res = await api(`/api/agent/tasks/${arg1}/message`, { content: arg2 })
    console.log('已回写到平台聊天框:', res.id)
  } else if (cmd === 'artifact' && arg1 && arg2 && arg3) {
    const res = await api(`/api/agent/tasks/${arg1}/artifact`, { title: arg2, content: arg3, kind: 'text' })
    console.log('已提交产物到任务 #' + res.id)
  } else if (cmd === 'handoff' && arg1 && arg2) {
    const res = await api(`/api/agent/tasks/${arg1}/handoff`, { toAgentId: arg2, nextGoal: arg3 || '' })
    console.log(`已直接交接任务 #${arg1} 给 ${arg2}`)
  } else {
    console.log('用法: node scripts/muse-inbox.mjs <list|claim|context|reply|artifact|handoff> ...')
  }
} catch (err) {
  console.error('执行失败:', err.message)
  process.exit(1)
}
