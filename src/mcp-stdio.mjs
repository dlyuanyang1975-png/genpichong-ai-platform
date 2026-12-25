#!/usr/bin/env node
/**
 * 标准 MCP Stdio 桥接器（供支持 mcpServers Stdio 配置的桌面客户端直连）：
 * 适用于跟屁虫（Muse）、Codex、反重力（Antigravity）、Cursor 等桌面客户端。
 *
 * 配置示例（mcp.json）：
 * {
 *   "mcpServers": {
 *     "genpichong-platform": {
 *       "command": "node",
 *       "args": ["/path/to/genpichong-platform/src/mcp-stdio.mjs"],
 *       "env": {
 *         "PLATFORM_URL": "http://127.0.0.1:3080",
 *         "AGENT_TOKEN": "gpc_ag_你的智能体令牌"
 *       }
 *     }
 *   }
 * }
 */

import readline from 'node:readline'

const PLATFORM_URL = (process.env.PLATFORM_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const AGENT_TOKEN = process.env.AGENT_TOKEN || ''

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch {
    return
  }

  // MCP 通知类消息无需响应
  if (req.id === undefined || req.id === null) return

  try {
    const res = await fetch(`${PLATFORM_URL}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AGENT_TOKEN}`
      },
      body: JSON.stringify(req)
    })
    const data = await res.json()
    process.stdout.write(JSON.stringify(data) + '\n')
  } catch (err) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: `连接跟屁虫平台失败: ${err.message}` }
    }) + '\n')
  }
})
