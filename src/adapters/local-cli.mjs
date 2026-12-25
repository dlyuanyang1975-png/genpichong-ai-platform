import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 本地订阅 CLI 直调适配器（零 API 费）：
 * 直接在后台调用本机已登录订阅的 CLI：
 * - codex  (ChatGPT Plus 订阅)
 * - gemini (Google 账号 / Google AI Pro 订阅)
 * - grok   (xAI SuperGrok / X Premium+ 订阅)
 * 执行完成后自动把最终回复写回共享任务聊天框，并通过 SSE 实时推送给前端。
 */
const HANDOFF_PROTOCOL_HINT = [
  '【平台原生直连交接协议】',
  '当用户要求你把当前任务、评估方案或修改意见转交给平台里的其他 BOT 时，不要去查代码找交接方式，也不要只说“我先查怎么转交”。',
  '你只需把交接内容整理清楚，并在回复最后单独加一行：[[HANDOFF:目标BOT_ID|给对方的明确下一步目标]]',
  '可用目标BOT_ID：antigravity（反重力）、codex（Codex）、gpt（GPT）、grok（GROK BOT）、gemini（Gemini）、deepseek（DeepSeek）、minimax（MiniMax）、muse（跟屁虫）、dot（DOT）。',
  '示例：[[HANDOFF:antigravity|请按以上评估意见先给出修改方案并修改平台代码]]。平台会自动完成交接并立刻唤醒对方接手。'
].join('\n')

export const ALLOWED_LOCAL_CLIS = new Set(['codex', 'agy', 'gemini', 'grok', 'mmx', 'claude'])
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]+$/

/**
 * 子进程环境变量安全白名单：
 * 仅透传操作系统/终端/代理基础变量及当前 CLI 专属认证变量，
 * 严禁把平台 ADMIN_PASSWORD、AGENT_TOKEN、其他厂商密钥等无关敏感变量泄漏给本地智能体子进程。
 */
const COMMON_CHILD_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'TZ',
  'TMP',
  'TEMP',
  'TMPDIR',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'PROGRAMDATA',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY'
])

const CLI_SPECIFIC_ENV_ALLOWLIST = {
  codex: new Set(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT', 'CODEX_HOME']),
  claude: new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']),
  gemini: new Set(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS', 'GEMINI_CLI_HOME']),
  agy: new Set(['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'AGY_HOME', 'ANTIGRAVITY_HOME']),
  grok: new Set(['XAI_API_KEY', 'GROK_API_KEY', 'GROK_HOME']),
  mmx: new Set(['MINIMAX_API_KEY', 'MINIMAX_GROUP_ID', 'MMX_HOME'])
}

export function buildSafeChildEnv(cli, config = {}, baseEnv = process.env) {
  validateLocalCli(cli)
  const cliAllow = CLI_SPECIFIC_ENV_ALLOWLIST[cli] || new Set()
  const childEnv = {}
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (COMMON_CHILD_ENV_ALLOWLIST.has(upper) || cliAllow.has(upper)) {
      childEnv[key] = value
    }
  }
  if (config.proxyUrl) {
    childEnv.HTTP_PROXY = config.proxyUrl
    childEnv.HTTPS_PROXY = config.proxyUrl
  }
  return childEnv
}

export function validateLocalCli(cli) {
  if (!ALLOWED_LOCAL_CLIS.has(cli)) {
    throw new Error(`安全白名单拦截：不支持未注册的本地命令 "${cli}"，仅允许：${[...ALLOWED_LOCAL_CLIS].join(', ')}`)
  }
}

export function validateModelName(model) {
  if (!model) return
  if (!SAFE_MODEL_RE.test(String(model))) {
    throw new Error(`模型名称包含非法字符："${model}"`)
  }
}

/**
 * 开源版默认关闭自动跳过权限确认（--dangerously-skip-permissions / approval_policy="never"）。
 * 仅当配置 allowUnsafeAutoApprove === true，或未显式关闭且环境变量 LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE=1 时开启。
 */
export function isUnsafeAutoApproveEnabled(config = {}, env = process.env) {
  if (typeof config.allowUnsafeAutoApprove === 'boolean') {
    return config.allowUnsafeAutoApprove
  }
  return env.LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE === '1'
}

export function buildLocalCliArgs({
  cli,
  config = {},
  speedMode = 'fast',
  promptText = '',
  workDir = process.cwd(),
  outFile = '',
  tempDir = '',
  env = process.env,
  isWin = process.platform === 'win32'
}) {
  validateLocalCli(cli)
  validateModelName(config.model)

  const unsafeAutoApprove = isUnsafeAutoApproveEnabled(config, env)
  let bin
  let args
  let useStdin = true
  let streamStdout = false

  if (cli === 'codex') {
    bin = isWin ? 'codex.cmd' : 'codex'
    const effort = speedMode === 'deep' ? 'high' : 'low'
    args = ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'workspace-write']
    if (unsafeAutoApprove) {
      args.push('-c', 'approval_policy="never"')
    }
    args.push('-c', `model_reasoning_effort="${effort}"`, '-o', outFile, '-')
    if (config.model) args.splice(1, 0, '-m', config.model)
  } else if (cli === 'agy') {
    const localAgy = isWin && env.LOCALAPPDATA
      ? join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')
      : 'agy'
    bin = isWin && existsSync(localAgy) ? localAgy : 'agy'
    const effort = speedMode === 'deep' ? 'high' : 'low'
    // agy 使用 shell: false 直接传参（Windows 支持至 32KB），截断至 20000 字避免超限且无需读写工作区外临时文件
    const agyPromptArg = promptText.length > 20000
      ? `${promptText.slice(0, 12000)}\n\n...(中间上下文已自动截断)...\n\n${promptText.slice(-6000)}`
      : promptText
    args = ['--sandbox', '--add-dir', workDir, '--output-format', 'stream-json', '-p', agyPromptArg]
    if (unsafeAutoApprove) {
      args.splice(1, 0, '--dangerously-skip-permissions')
    }
    if (speedMode === 'fast') args.unshift('--disable-slash-commands')
    if (config.model) {
      // agy 模型名本身已含档位后缀（如 -high/-medium/-low），不可同时传 --effort
      args.unshift('--model', config.model)
    } else {
      args.unshift('--effort', effort)
    }
    useStdin = false
    streamStdout = true
  } else if (cli === 'gemini') {
    bin = isWin ? 'gemini.cmd' : 'gemini'
    args = ['-p', '请根据标准输入里的完整任务上下文和用户最新指令直接给出回复。']
    if (config.model) args.push('-m', config.model)
    streamStdout = true
  } else if (cli === 'mmx') {
    const msgFile = join(tempDir, 'messages.json')
    writeFileSync(msgFile, JSON.stringify([{ role: 'user', content: promptText }]), 'utf8')
    bin = isWin ? 'mmx.cmd' : 'mmx'
    args = ['text', 'chat', '--messages-file', msgFile, '--stream']
    if (config.model) args.push('--model', config.model)
    useStdin = false
    streamStdout = true
  } else if (cli === 'claude') {
    bin = isWin ? 'claude.cmd' : 'claude'
    args = ['-p', '--output-format', 'text']
    if (config.model) args.push('--model', config.model)
    if (unsafeAutoApprove) {
      args.push('--dangerously-skip-permissions')
    }
    useStdin = true
    streamStdout = true
  } else if (cli === 'grok') {
    const promptFile = join(tempDir, 'prompt.txt')
    writeFileSync(promptFile, promptText, 'utf8')
    bin = isWin ? 'grok.cmd' : 'grok'
    const effort = speedMode === 'deep' ? 'high' : 'low'
    args = ['--prompt-file', promptFile, '--output-format', 'plain', '--reasoning-effort', effort]
    if (speedMode === 'fast') {
      args.push('--no-memory', '--no-plan', '--no-subagents')
    }
    if (config.model) args.push('-m', config.model)
    useStdin = false
    streamStdout = true
  }

  return { bin, args, useStdin, streamStdout, unsafeAutoApprove }
}

export function classifyStallReason(errMsg = '') {
  const s = String(errMsg || '')
  if (/402|payment required|spending-limit|quota|out of credits/i.test(s)) return 'quota_exhausted'
  if (/执行超时|timeout|timed out/i.test(s)) return 'timeout'
  if (/权限限制被拦截|permission|approval/i.test(s)) return 'permission_blocked'
  if (/not signed in|no credentials|unauthorized|401/i.test(s)) return 'auth_required'
  return 'cli_error'
}

export function createLocalCliAdapter({ onReply, onStatus, onStream, onStall }) {
  // 按 (taskId:agentId) 隔离执行句柄，保证单 BOT 转向/叫停不影响并行中的其他 BOT
  const activeRuns = new Map()
  const runKey = (taskId, agentId) => `${taskId}:${agentId}`

  function interrupt(taskId, agentId, reason = '人工叫停/转向') {
    const key = runKey(taskId, agentId)
    const entry = activeRuns.get(key)
    if (!entry) return { interrupted: false, key }
    entry.aborted = true
    entry.abortReason = reason
    try { entry.child?.kill() } catch {}
    activeRuns.delete(key)
    onStream?.(taskId, agentId, '')
    return { interrupted: true, key, reason }
  }

  return {
    type: 'local-cli',
    label: '本地订阅 CLI 直调（Codex / Gemini / Grok / MiniMax / Claude · 零 API 费自动回复）',
    deliveryMode: 'push',
    interrupt,
    listActiveRuns() {
      return [...activeRuns.entries()].map(([key, v]) => ({ key, taskId: v.taskId, agentId: v.agentId, stepId: v.stepId || '', startedAt: v.startedAt }))
    },

    async dispatch(payload, config = {}, agent) {
      const cli = config.cli || 'codex'
      validateLocalCli(cli)
      const speedMode = config.speedMode || 'fast' // fast(快速响应) | deep(深度思考)
      const taskId = payload.taskId
      const key = runKey(taskId, agent.id)
      if (activeRuns.has(key)) {
        interrupt(taskId, agent.id, '收到新指令，转向重跑')
      }

      const roleIntro = config.systemRole
        ? config.systemRole
        : '你是跟屁虫 AI 综合平台中的智能体。请直接用简洁清晰的简体中文回答用户问题或完成任务，不要输出多余的寒暄。'

      // 快速模式精简上下文体积，降低首字延迟；深度模式携带完整 Context Pack
      const ctxText = speedMode === 'fast'
        ? buildCompactContext(payload.contextPack)
        : (payload.contextPack?.markdown || '')

      const workspaceDir = payload.contextPack?.workspaceDir || ''
      const guardBlock = workspaceDir
        ? `【工作区隔离护栏】当前项目绑定本地工作目录：${workspaceDir}。仅允许在此工作目录内读取或处理本地测试/开发代码；严禁触碰任何生产数据库、密钥目录，严禁执行任何生产部署命令。`
        : ''

      const promptText = [
        roleIntro,
        HANDOFF_PROTOCOL_HINT,
        guardBlock,
        '',
        ctxText,
        '',
        '---',
        `用户最新指令：${payload.prompt || payload.contextPack?.goal || payload.contextPack?.title || ''}`
      ].filter(Boolean).join('\n')

      const modelTag = config.model ? ` · ${config.model}` : ''
      const modeTag = speedMode === 'deep' ? '深度' : '快速'
      const dirTag = workspaceDir ? ` · 工作区已绑定` : ''
      onStatus?.(taskId, agent.id, `⏳ 已唤醒本地 ${agent.name}（${modeTag}${modelTag}${dirTag}），正在响应...`)

      const runEntry = { taskId, agentId: agent.id, stepId: payload.stepId || '', child: null, aborted: false, startedAt: Date.now() }
      activeRuns.set(key, runEntry)

      const isTransientNetError = (msg = '') => /:\s*EOF\b|ECONNRESET|ETIMEDOUT|TLS handshake|connection reset|unexpected EOF/i.test(String(msg || ''))

      const executeWithAutoRetry = async (attempt = 1) => {
        try {
          return await runCliAsync({
            cli,
            config: workspaceDir ? { ...config, cwd: workspaceDir } : config,
            speedMode,
            promptText,
            onSpawn: (child) => { runEntry.child = child },
            onChunk: (partial) => {
              if (!runEntry.aborted) onStream?.(taskId, agent.id, partial)
            }
          })
        } catch (err) {
          if (!runEntry.aborted && attempt === 1 && isTransientNetError(err?.message)) {
            onStream?.(taskId, agent.id, '🔄 检测到代理网络抖动（EOF），1.5 秒后自动重试一次...')
            await new Promise((r) => setTimeout(r, 1500))
            if (runEntry.aborted) return ''
            return executeWithAutoRetry(2)
          }
          throw err
        }
      }

      // 异步后台执行，边收输出边通过 SSE 流式推送到聊天框
      executeWithAutoRetry(1)
        .then((reply) => {
          if (activeRuns.get(key) === runEntry) activeRuns.delete(key)
          onStream?.(taskId, agent.id, '') // 清空流式草稿气泡
          if (runEntry.aborted) return
          if (/权限限制被拦截/.test(String(reply || ''))) {
            onStall?.(taskId, agent.id, { reason: 'permission_blocked', detail: reply, stepId: payload.stepId || '' })
          }
          onReply?.(taskId, agent.id, reply || '（执行完成，但未返回文本内容）', payload.handoffDepth || 0)
        })
        .catch((err) => {
          if (activeRuns.get(key) === runEntry) activeRuns.delete(key)
          onStream?.(taskId, agent.id, '')
          if (runEntry.aborted) return
          const reason = classifyStallReason(err.message)
          onStall?.(taskId, agent.id, { reason, detail: err.message, stepId: payload.stepId || '' })
          onReply?.(taskId, agent.id, `⚠️ 本地 ${agent.name} 执行失败：${err.message}`, payload.handoffDepth || 0)
        })

      return {
        delivered: true,
        async: true,
        mode: 'local-cli',
        note: `已唤醒本地 ${agent.name}（${modeTag}模式），回复将实时出现在聊天框中`
      }
    },

    async healthCheck() {
      return { online: true, note: '本地 CLI 直调就绪' }
    }
  }
}

function buildCompactContext(pack) {
  if (!pack) return ''
  const canons = (pack.sharedMemory?.canons || []).map((m) => `- [铁律] ${m.title}：${m.content}`)
  const recent = (pack.recentEvents || []).slice(-6).map((e) => `- ${e.actor}：${e.content}`)
  const arts = (pack.artifacts || []).slice(-2).map((a) => `- [产物] ${a.title}：${String(a.content || '').slice(0, 400)}`)
  return [
    `任务 #${pack.taskId}：${pack.title}`,
    canons.length ? `项目铁律：\n${canons.join('\n')}` : '',
    arts.length ? `最近产物：\n${arts.join('\n')}` : '',
    recent.length ? `最近对话：\n${recent.join('\n')}` : ''
  ].filter(Boolean).join('\n\n')
}

function runCliAsync({ cli, config, speedMode = 'fast', promptText, onChunk, onSpawn }) {
  return new Promise((resolve, reject) => {
    try {
      validateLocalCli(cli)
    } catch (err) {
      return reject(err)
    }
    const workDir = config.cwd || process.cwd()
    const tempDir = mkdtempSync(join(tmpdir(), 'gpc-cli-'))
    const outFile = join(tempDir, 'last-message.txt')
    const isWin = process.platform === 'win32'
    const { bin, args, useStdin, streamStdout, unsafeAutoApprove } = buildLocalCliArgs({
      cli,
      config,
      speedMode,
      promptText,
      workDir,
      outFile,
      tempDir,
      env: process.env,
      isWin
    })

    if (unsafeAutoApprove) {
      console.warn(
        `[SECURITY WARNING] local-cli(${cli}) 已启用自动跳过权限确认（unsafeAutoApprove=true），工作目录：${workDir}。仅限本地隔离测试目录使用！`
      )
    }

    const childEnv = buildSafeChildEnv(cli, config, process.env)

    const child = spawn(bin, args, {
      cwd: workDir,
      env: childEnv,
      shell: isWin && cli !== 'agy',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    onSpawn?.(child)

    let stdout = ''
    let stderr = ''
    let agyLineBuf = ''
    let agyDeltaText = ''
    let agyFinalResponse = ''
    let agyDenied = []
    const timeoutSec = Number(process.env.CLI_TIMEOUT_SEC || 180)
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      cleanup()
      reject(new Error(`执行超时（超过 ${timeoutSec} 秒）`))
    }, Number(config.timeoutMs || timeoutSec * 1000))

    function cleanup() {
      clearTimeout(timer)
      try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
    }

    child.stdout.on('data', (d) => {
      const chunk = d.toString()
      stdout += chunk
      if (cli === 'agy') {
        agyLineBuf += chunk
        const lines = agyLineBuf.split(/\r?\n/)
        agyLineBuf = lines.pop() || ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) continue
          try {
            const obj = JSON.parse(trimmed)
            if (obj.event === 'init' && !agyDeltaText) {
              onChunk?.('🔄 已连上模型，正在思考与分析中...')
            } else if (obj.event === 'step_update' && obj.step_update) {
              const su = obj.step_update
              if (su.text_delta) {
                agyDeltaText += su.text_delta
                onChunk?.(agyDeltaText)
              } else if (su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response' && !agyDeltaText) {
                const label = su.tool_name ? `🔧 正在调用工具：${su.tool_name}...` : `🔧 正在执行步骤：${su.step_type}...`
                onChunk?.(label)
              }
            } else if (obj.event === 'result' && obj.result) {
              if (obj.result.response) {
                agyFinalResponse = String(obj.result.response).trim()
                onChunk?.(agyFinalResponse)
              }
              if (Array.isArray(obj.result.denied_actions) && obj.result.denied_actions.length) {
                agyDenied = obj.result.denied_actions.map((x) => x.display_name || x.action)
              }
            }
          } catch {}
        }
      } else if (streamStdout && stdout.trim()) {
        onChunk?.(stdout.trim())
      }
    })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.on('error', (err) => {
      cleanup()
      reject(err)
    })
    child.on('close', (code) => {
      let finalMsg = ''
      if (existsSync(outFile)) {
        finalMsg = readFileSync(outFile, 'utf8').trim()
      }
      if (cli === 'agy') {
        finalMsg = agyFinalResponse || agyDeltaText.trim() || ''
        if (!finalMsg && agyDenied.length) {
          finalMsg = `⚠️ 本轮执行因无头模式权限限制被拦截（${agyDenied.join('、')}），未返回最终文本。`
        }
      }
      cleanup()
      if (code === 0) {
        if (cli === 'agy') {
          resolve(finalMsg || '已完成处理（本轮无额外文本输出）。')
        } else {
          resolve(finalMsg || stdout.trim() || '已完成处理。')
        }
      } else {
        reject(new Error((stderr || finalMsg || stdout || `退出码 ${code}`).trim().slice(0, 500)))
      }
    })

    if (useStdin) {
      child.stdin.end(promptText)
    } else {
      child.stdin.end()
    }
  })
}
