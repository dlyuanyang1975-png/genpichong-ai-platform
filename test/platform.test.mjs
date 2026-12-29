import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createPlatformServer } from '../src/server.mjs'
import { initDb } from '../src/db.mjs'
import { createAuth, validateAdminPassword } from '../src/auth.mjs'
import { validateLocalCli, buildLocalCliArgs, isUnsafeAutoApproveEnabled, buildSafeChildEnv } from '../src/adapters/local-cli.mjs'
import { parseWechatCommand, resolveWechatBotAlias } from '../src/wechat-ilink.mjs'
import { prepareLaunchEnv, parseEnvLines, hasAdminInDb } from '../scripts/launch-local.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function makeTempDir(prefix = 'gpc-test-') {
  try {
    return mkdtempSync(join(tmpdir(), prefix))
  } catch {
    return mkdtempSync(join(process.cwd(), `.${prefix}`))
  }
}

function startTestServer(dataDir = ':memory:') {
  const { server, db, auth, adapters } = createPlatformServer({
    dataDir,
    env: { ADMIN_USER: 'admin', ADMIN_PASSWORD: 'test-password-123' }
  })
  const localCliDispatches = []
  // 测试环境中用轻量桩替换外部 local-cli 子进程，避免真实拉起 agy.exe/codex.cmd 导致测试挂起或产生副作用
  adapters.register({
    type: 'local-cli',
    label: 'local-cli (test stub)',
    deliveryMode: 'push',
    async dispatch(payload, config = {}, agent) {
      localCliDispatches.push({ agentId: agent.id, cli: config.cli || 'codex', event: payload.event, taskId: payload.taskId })
      return {
        delivered: true,
        async: false,
        mode: 'local-cli-stub',
        note: `stubbed dispatch to ${agent.id}`
      }
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      const baseUrl = `http://127.0.0.1:${port}`
      resolve({
        baseUrl,
        db,
        auth,
        adapters,
        localCliDispatches,
        close: () => new Promise((r) => {
          server.closeAllConnections?.()
          server.close(() => {
            db.close()
            r()
          })
        })
      })
    })
  })
}

async function loginAsAdmin(baseUrl, { completeInitialPasswordChange = true, initialPassword = 'test-password-123', nextPassword = 'rotated-strong-password-456' } = {}) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: initialPassword })
  })
  assert.equal(res.status, 200)
  let cookie = res.headers.get('set-cookie').split(';')[0]
  const loginData = await res.json()
  let csrf = loginData.csrf
  const req = async (path, { method = 'GET', body, cookieOverride, csrfOverride } = {}) => {
    const headers = { Cookie: cookieOverride ?? cookie }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (method !== 'GET') headers['X-CSRF-Token'] = csrfOverride ?? csrf
    const r = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const setCookie = r.headers.get('set-cookie')
    const data = await r.json().catch(() => ({}))
    return { status: r.status, data, setCookie }
  }
  const updateSession = (setCookie, nextCsrf) => {
    if (setCookie) cookie = setCookie.split(';')[0]
    if (nextCsrf) csrf = nextCsrf
  }
  if (completeInitialPasswordChange && loginData.mustChangePassword) {
    const changed = await req('/api/auth/password', {
      method: 'POST',
      body: { oldPassword: initialPassword, newPassword: nextPassword }
    })
    assert.equal(changed.status, 200)
    assert.equal(changed.data.mustChangePassword, false)
    assert.ok(changed.setCookie && changed.setCookie.includes('gpc_sid='))
    assert.ok(changed.data.csrf)
    updateSession(changed.setCookie, changed.data.csrf)
  }
  return {
    req,
    loginData,
    getCookie: () => cookie,
    getCsrf: () => csrf,
    updateSession
  }
}

test('完整业务链路：订阅派活、动态换主导、BOT直连交接、共享记忆注入与评审分离强校验', async () => {
  const srv = await startTestServer()
  try {
    const admin = await loginAsAdmin(srv.baseUrl)

    // 1. 拉取初始化快照，验证默认 9 个 BOT 编队就绪且国内大厂预设齐全
    const boot = await admin.req('/api/bootstrap')
    assert.equal(boot.status, 200)
    const ids = boot.data.agents.map((a) => a.id)
    assert.deepEqual(ids, ['muse', 'codex', 'gpt', 'grok', 'claude', 'antigravity', 'gemini', 'deepseek', 'minimax', 'dot'])
    assert.ok(boot.data.providerPresets.some((p) => p.name.includes('豆包')))
    assert.ok(boot.data.providerPresets.some((p) => p.name.includes('DeepSeek')))

    // 2. 创建共享任务并指派 Muse（订阅直达模式）主导，验证自动生成 Context Pack 派活包
    const created = await admin.req('/api/tasks', {
      method: 'POST',
      body: { title: '调研多智能体交接体验', goal: '整理3条核心优化点', leadAgentId: 'muse' }
    })
    assert.equal(created.status, 201)
    assert.equal(created.data.task.lead.agent_id, 'muse')
    assert.equal(created.data.dispatch.mode, 'subscription')
    assert.ok(created.data.dispatch.clipboardPrompt.includes('先架构、后动手'))

    const taskId = created.data.task.id

    // 3. 随时换主导：从 GROK BOT 切换给 Codex
    const switched = await admin.req(`/api/tasks/${taskId}/role`, {
      method: 'POST',
      body: { agentId: 'codex', role: 'lead' }
    })
    assert.equal(switched.status, 200)
    assert.equal(switched.data.lead.agent_id, 'codex')

    // 4. 签发最小权限 Token，模拟 Codex 提交产物并直接交接给反重力（不写交接日志）
    const codexToken = srv.auth.issueAgentToken('codex')
    const agToken = srv.auth.issueAgentToken('antigravity')

    const artRes = await fetch(`${srv.baseUrl}/api/agent/tasks/${taskId}/artifact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${codexToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '核心代码补丁', kind: 'code', content: 'export const ok = true', requestReview: true })
    })
    assert.equal(artRes.status, 200)

    // 5. 评审分离强校验：Codex 试图验收自己提交的产物 -> 必须 403 拦截！
    const selfReview = await fetch(`${srv.baseUrl}/api/agent/tasks/${taskId}/review`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${codexToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: '自己给自己通过' })
    })
    assert.equal(selfReview.status, 403)
    const selfReviewJson = await selfReview.json()
    assert.equal(selfReviewJson.code, 'REVIEW_SEPARATION_VIOLATION')

    // 6. BOT 间直接交接：Codex 转交给反重力，反重力通过 MCP 读取 Context Pack 并验收通过
    const handoffRes = await fetch(`${srv.baseUrl}/api/agent/tasks/${taskId}/handoff`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${codexToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ toAgentId: 'antigravity', nextGoal: '请复核代码补丁并给出结论' })
    })
    assert.equal(handoffRes.status, 200)
    const handoffJson = await handoffRes.json()
    assert.equal(handoffJson.task.lead.agent_id, 'antigravity')
    assert.ok(handoffJson.contextPack.markdown.includes('核心代码补丁'))
    assert.equal(srv.localCliDispatches.some((d) => d.agentId === 'antigravity' && d.event === 'task.handoff'), true)

    // 7. 通过标准 MCP JSON-RPC 2.0 端点执行评审通过（非作者反重力验收 -> 允许）
    const mcpReview = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'review_task',
          arguments: { taskId, decision: 'approve', comment: '跨智能体验收通过' }
        }
      })
    })
    assert.equal(mcpReview.status, 200)
    const mcpJson = await mcpReview.json()
    assert.ok(!mcpJson.result.isError)
    const reviewedTask = JSON.parse(mcpJson.result.content[0].text)
    assert.equal(reviewedTask.status, 'done')

    // 8. 额度自动倒计时复位验证
    const pastQuota = await admin.req('/api/quotas', {
      method: 'POST',
      body: {
        id: 'q-test-reset',
        name: '测试自动复位订阅',
        agentIds: ['grok'],
        status: 'exhausted',
        resetIntervalHours: 2,
        nextResetAt: Date.now() - 1000
      }
    })
    assert.equal(pastQuota.status, 200)
    assert.equal(pastQuota.data.status, 'abundant')

    // 9. 插件式热扩展：不改核心代码，直接新增一个国内大厂 BOT（豆包）
    const addedBot = await admin.req('/api/agents', {
      method: 'POST',
      body: {
        id: 'doubao',
        name: '豆包',
        avatar: '🫘',
        adapterType: 'subscription-web',
        adapterConfig: { launchUrl: 'https://www.doubao.com' },
        capabilities: ['中文写作', '快速检索']
      }
    })
    assert.equal(addedBot.status, 201)
    assert.equal(addedBot.data.id, 'doubao')

    // 10. 项目工作区隔离护栏：严禁绑定原有雏形目录或密钥目录
    const blockedProj = await admin.req('/api/projects', {
      method: 'POST',
      body: { name: '非法目录测试', workspaceDir: 'C:\\workspaces\\genpichong-ai-platform' }
    })
    assert.equal(blockedProj.status, 403)
    assert.equal(blockedProj.data.code, 'WORKSPACE_GUARD_BLOCKED')

    // 11. local-cli 白名单校验：拒绝任意未注册命令
    assert.doesNotThrow(() => validateLocalCli('codex'))
    assert.doesNotThrow(() => validateLocalCli('agy'))
    assert.throws(() => validateLocalCli('powershell'), /安全白名单拦截/)

    // 12. 评审分离边界：仅发消息未交产物 或 仅提交 verdict 不误判为产出作者
    const t2 = await admin.req('/api/tasks', {
      method: 'POST',
      body: { title: '评审分离边界测试', goal: '验证 verdict 不污染作者集合', leadAgentId: 'muse' }
    })
    const t2Id = t2.data.task.id
    await admin.req(`/api/tasks/${t2Id}/message`, {
      method: 'POST',
      body: { actorType: 'agent', actorId: 'antigravity', content: '仅发表评论，未提交产物' }
    })
    const okReview = await fetch(`${srv.baseUrl}/api/agent/tasks/${t2Id}/review`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'reject', comment: '需补充产物' })
    })
    assert.equal(okReview.status, 200)
    // 提交过 verdict 的验收员依然不被算作产出作者，可再次验收通过
    const okReviewAgain = await fetch(`${srv.baseUrl}/api/agent/tasks/${t2Id}/review`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: '复核通过' })
    })
    assert.equal(okReviewAgain.status, 200)
  } finally {
    await srv.close()
  }
})

test('文件数据库 WAL 模式、索引、外键与并发只读验证', async () => {
  const tempDir = makeTempDir('gpc-wal-')
  const dataDir = join(tempDir, 'data')
  let srv
  let reader
  try {
    const db = initDb(dataDir)
    try {
      const dbFile = join(dataDir, 'platform.db')
      assert.equal(existsSync(dbFile), true)

      const journalMode = db.prepare('PRAGMA journal_mode').get()
      assert.equal(String(journalMode.journal_mode).toLowerCase(), 'wal')

      const foreignKeys = db.prepare('PRAGMA foreign_keys').get()
      assert.equal(foreignKeys.foreign_keys, 1)

      const busyTimeout = db.prepare('PRAGMA busy_timeout').get()
      assert.equal(busyTimeout.timeout, 5000)

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_tp_task_active', 'idx_te_task', 'idx_ta_task', 'idx_mem_project')")
        .all()
        .map((r) => r.name)
        .sort()
      assert.deepEqual(indexes, ['idx_mem_project', 'idx_ta_task', 'idx_te_task', 'idx_tp_task_active'])
    } finally {
      db.close()
    }

    // 启动文件库服务并验证写入后 WAL 模式下并发只读连接可正常读取
    srv = await startTestServer(dataDir)
    const admin = await loginAsAdmin(srv.baseUrl)
    const created = await admin.req('/api/tasks', {
      method: 'POST',
      body: { title: 'WAL 文件库并发验证', goal: '验证 WAL 读写', leadAgentId: 'codex' }
    })
    assert.equal(created.status, 201)

    reader = new DatabaseSync(join(dataDir, 'platform.db'), { readOnly: true })
    const readerJournalMode = reader.prepare('PRAGMA journal_mode').get()
    assert.equal(String(readerJournalMode.journal_mode).toLowerCase(), 'wal')
    assert.equal(existsSync(join(dataDir, 'platform.db-wal')), true)
    assert.equal(hasAdminInDb(dataDir), true)
    const row = reader.prepare('SELECT title FROM tasks WHERE id = ?').get(created.data.task.id)
    assert.equal(row.title, 'WAL 文件库并发验证')
  } finally {
    try { reader?.close() } catch {}
    if (srv) await srv.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('launch-local 安全整改：禁止初始密码明文写入 .env.local 并自动清理历史明文', () => {
  const tempDir = makeTempDir('gpc-launch-')
  const dataDir = join(tempDir, 'data')
  const envFile = join(tempDir, '.env.local')
  try {
    // 1. 全新环境无管理员且未提供 ADMIN_PASSWORD：生成非敏感 .env.local 且拒绝启动，绝不写入密码
    assert.throws(() => {
      prepareLaunchEnv({ dataDir, envFile, baseEnv: {} })
    }, /首次启动未检测到管理员账号/)
    assert.equal(existsSync(envFile), true)
    const generatedRaw = readFileSync(envFile, 'utf8')
    assert.equal(/ADMIN_PASSWORD/.test(generatedRaw), false)
    assert.deepEqual(parseEnvLines(generatedRaw), {
      HOST: '127.0.0.1',
      PORT: '3080',
      ADMIN_USER: 'admin'
    })

    // 1.5 无管理员时，即使 .env.local 残留明文 ADMIN_PASSWORD，也必须无条件拒绝读取并立即清除
    writeFileSync(envFile, 'HOST=127.0.0.1\nPORT=3080\nADMIN_USER=admin\nADMIN_PASSWORD=should-never-be-read\n', 'utf8')
    assert.throws(() => {
      prepareLaunchEnv({ dataDir, envFile, baseEnv: {} })
    }, /首次启动未检测到管理员账号/)
    assert.equal(/ADMIN_PASSWORD/.test(readFileSync(envFile, 'utf8')), false)

    // 2. 首次启动通过内存环境变量传入 ADMIN_PASSWORD：可正常透传，且仍不写入 .env.local
    const firstBoot = prepareLaunchEnv({
      dataDir,
      envFile,
      baseEnv: { ADMIN_PASSWORD: 'ephemeral-init-password' }
    })
    assert.equal(firstBoot.adminExists, false)
    assert.equal(firstBoot.env.ADMIN_PASSWORD, 'ephemeral-init-password')
    assert.equal(/ADMIN_PASSWORD/.test(readFileSync(envFile, 'utf8')), false)

    // 3. 管理员已入库后，若 .env.local 存在历史明文 ADMIN_PASSWORD，启动器必须自动清除但保留代理等配置
    const db = initDb(dataDir)
    try {
      createAuth(db, firstBoot.env)
    } finally {
      db.close()
    }
    writeFileSync(
      envFile,
      'HOST=127.0.0.1\nPORT=3080\nADMIN_USER=admin\nADMIN_PASSWORD=legacy-plaintext\nHTTP_PROXY=http://127.0.0.1:7890\n',
      'utf8'
    )
    const secondBoot = prepareLaunchEnv({ dataDir, envFile, baseEnv: {} })
    assert.equal(secondBoot.adminExists, true)
    assert.equal(secondBoot.env.ADMIN_PASSWORD, undefined)
    const cleanedRaw = readFileSync(envFile, 'utf8')
    assert.equal(/ADMIN_PASSWORD/.test(cleanedRaw), false)
    assert.deepEqual(parseEnvLines(cleanedRaw), {
      HOST: '127.0.0.1',
      PORT: '3080',
      ADMIN_USER: 'admin',
      HTTP_PROXY: 'http://127.0.0.1:7890'
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('开源安全默认：local-cli 全分支权限开关校验、覆盖优先级与模型名拦截', () => {
  const tempDir = makeTempDir('gpc-cli-args-')
  try {
    // 1. 默认状态（无 config 开关、无环境变量）：codex / agy / claude / gemini / mmx / grok 严禁出现跳过权限参数
    assert.equal(isUnsafeAutoApproveEnabled({}, {}), false)
    const agyDefault = buildLocalCliArgs({ cli: 'agy', promptText: 'hello', workDir: '/tmp/work', env: {} })
    assert.equal(agyDefault.unsafeAutoApprove, false)
    assert.equal(agyDefault.args.includes('--dangerously-skip-permissions'), false)

    const codexDefault = buildLocalCliArgs({ cli: 'codex', promptText: 'hello', outFile: 'out.txt', env: {} })
    assert.equal(codexDefault.unsafeAutoApprove, false)
    assert.equal(codexDefault.args.some((a) => a.includes('approval_policy')), false)

    const claudeDefault = buildLocalCliArgs({ cli: 'claude', promptText: 'hello', env: {} })
    assert.equal(claudeDefault.unsafeAutoApprove, false)
    assert.equal(claudeDefault.args.includes('--dangerously-skip-permissions'), false)

    const geminiDefault = buildLocalCliArgs({ cli: 'gemini', promptText: 'hello', env: {} })
    assert.equal(geminiDefault.unsafeAutoApprove, false)
    assert.equal(geminiDefault.args.some((a) => /dangerously|approval_policy|yolo/i.test(a)), false)

    const mmxDefault = buildLocalCliArgs({ cli: 'mmx', promptText: 'hello', tempDir, env: {} })
    assert.equal(mmxDefault.unsafeAutoApprove, false)
    assert.equal(mmxDefault.args.some((a) => /dangerously|approval_policy|yolo/i.test(a)), false)

    const grokDefault = buildLocalCliArgs({ cli: 'grok', promptText: 'hello', tempDir, env: {} })
    assert.equal(grokDefault.unsafeAutoApprove, false)
    assert.equal(grokDefault.args.some((a) => /dangerously|approval_policy|yolo/i.test(a)), false)

    // 2. 环境变量显式开启 LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE=1
    const agyEnvOn = buildLocalCliArgs({
      cli: 'agy',
      promptText: 'hello',
      workDir: '/tmp/work',
      env: { LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1' }
    })
    assert.equal(agyEnvOn.unsafeAutoApprove, true)
    assert.equal(agyEnvOn.args.includes('--dangerously-skip-permissions'), true)

    const codexEnvOn = buildLocalCliArgs({
      cli: 'codex',
      promptText: 'hello',
      outFile: 'out.txt',
      env: { LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1' }
    })
    assert.equal(codexEnvOn.unsafeAutoApprove, true)
    assert.equal(codexEnvOn.args.includes('approval_policy="never"'), true)

    const claudeEnvOn = buildLocalCliArgs({
      cli: 'claude',
      promptText: 'hello',
      env: { LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1' }
    })
    assert.equal(claudeEnvOn.unsafeAutoApprove, true)
    assert.equal(claudeEnvOn.args.includes('--dangerously-skip-permissions'), true)

    // gemini / mmx / grok 即使环境变量开启也不注入任何显式跳过权限参数
    for (const cliName of ['gemini', 'mmx', 'grok']) {
      const res = buildLocalCliArgs({
        cli: cliName,
        promptText: 'hello',
        tempDir,
        env: { LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1' }
      })
      assert.equal(res.args.some((a) => /dangerously|approval_policy|yolo/i.test(a)), false)
    }

    // 3. 单智能体显式关闭（allowUnsafeAutoApprove: false）必须能覆盖环境变量
    const agyExplicitOff = buildLocalCliArgs({
      cli: 'agy',
      config: { allowUnsafeAutoApprove: false },
      promptText: 'hello',
      workDir: '/tmp/work',
      env: { LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1' }
    })
    assert.equal(agyExplicitOff.unsafeAutoApprove, false)
    assert.equal(agyExplicitOff.args.includes('--dangerously-skip-permissions'), false)

    const claudeExplicitOff = buildLocalCliArgs({
      cli: 'claude',
      config: { allowUnsafeAutoApprove: false },
      promptText: 'hello',
      env: { LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1' }
    })
    assert.equal(claudeExplicitOff.unsafeAutoApprove, false)
    assert.equal(claudeExplicitOff.args.includes('--dangerously-skip-permissions'), false)

    // 4. 单智能体显式开启（allowUnsafeAutoApprove: true）在无环境变量时生效
    const codexExplicitOn = buildLocalCliArgs({
      cli: 'codex',
      config: { allowUnsafeAutoApprove: true },
      promptText: 'hello',
      outFile: 'out.txt',
      env: {}
    })
    assert.equal(codexExplicitOn.unsafeAutoApprove, true)
    assert.equal(codexExplicitOn.args.includes('approval_policy="never"'), true)

    const claudeExplicitOn = buildLocalCliArgs({
      cli: 'claude',
      config: { allowUnsafeAutoApprove: true },
      promptText: 'hello',
      env: {}
    })
    assert.equal(claudeExplicitOn.unsafeAutoApprove, true)
    assert.equal(claudeExplicitOn.args.includes('--dangerously-skip-permissions'), true)

    // 5. 模型名非法字符校验
    assert.throws(() => buildLocalCliArgs({
      cli: 'codex',
      config: { model: 'gpt-5 & calc.exe' },
      promptText: 'hello',
      outFile: 'out.txt',
      env: {}
    }), /模型名称包含非法字符/)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('开源安全加固：拒绝示例/占位符/弱初始密码，强制首次改密并轮换/注销多会话', async () => {
  // 1. 弱密码、历史文档示例密码与占位符校验
  for (const weak of [
    'change-me-strong-password',
    'your-strong-password',
    'Your#UniqueInitPass2026',
    'Your#UniquePass2026',
    'Your#DevPassword2026',
    '<REPLACE_WITH_YOUR_STRONG_PASSWORD>',
    'REPLACE_WITH_YOUR_STRONG_PASSWORD',
    '<请替换为你自己的强密码>',
    '[placeholder-password]',
    '{your-init-password}',
    'admin123',
    '12345678',
    'short7',
    'aaaaaaaa'
  ]) {
    assert.throws(() => validateAdminPassword(weak, 'admin'), /弱密码|占位符|长度至少|相同字符/, `应拒绝弱密码/示例密码: ${weak}`)
  }
  assert.throws(() => validateAdminPassword('myadminname', 'myadminname'), /不能与用户名相同/)

  // 1.5 文档守卫：README / CONTRIBUTING / launch-local 中所有 ADMIN_PASSWORD="..." 示例值均不可通过初始化校验
  for (const relPath of ['README.md', 'CONTRIBUTING.md', join('scripts', 'launch-local.mjs')]) {
    const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
    const matches = [...content.matchAll(/ADMIN_PASSWORD="([^"]+)"/g)]
    assert.ok(matches.length > 0, `${relPath} 应包含 ADMIN_PASSWORD 占位示例`)
    for (const m of matches) {
      assert.throws(() => validateAdminPassword(m[1], 'admin'), /弱密码|占位符/, `${relPath} 中的示例值 ${m[1]} 不应通过校验`)
    }
  }

  // 2. 启动初始化阶段直接拦截示例密码与占位符
  for (const blocked of ['change-me-strong-password', 'Your#UniqueInitPass2026', '<REPLACE_WITH_YOUR_STRONG_PASSWORD>']) {
    assert.throws(() => createPlatformServer({
      dataDir: ':memory:',
      env: { ADMIN_USER: 'admin', ADMIN_PASSWORD: blocked }
    }), /禁止使用示例密码/)
  }

  const tempDir = makeTempDir('gpc-weak-launch-')
  try {
    for (const blocked of ['change-me-strong-password', 'Your#UniqueInitPass2026', '<REPLACE_WITH_YOUR_STRONG_PASSWORD>']) {
      assert.throws(() => prepareLaunchEnv({
        dataDir: join(tempDir, 'data'),
        envFile: join(tempDir, '.env.local'),
        baseEnv: { ADMIN_PASSWORD: blocked }
      }), /禁止使用示例密码/)
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }

  // 3. 首次登录返回 mustChangePassword=true，修改前拦截业务 API；多会话下改密后旧会话全部注销且当前会话轮换凭证
  const srv = await startTestServer(':memory:')
  try {
    const sessionA = await loginAsAdmin(srv.baseUrl, { completeInitialPasswordChange: false })
    const sessionB = await loginAsAdmin(srv.baseUrl, { completeInitialPasswordChange: false })
    assert.equal(sessionA.loginData.mustChangePassword, true)
    assert.equal(sessionB.loginData.mustChangePassword, true)

    const oldCookieA = sessionA.getCookie()
    const oldCsrfA = sessionA.getCsrf()

    const meBefore = await sessionA.req('/api/auth/me')
    assert.equal(meBefore.status, 200)
    assert.equal(meBefore.data.mustChangePassword, true)

    const blockedBootstrap = await sessionA.req('/api/bootstrap')
    assert.equal(blockedBootstrap.status, 403)
    assert.equal(blockedBootstrap.data.code, 'PASSWORD_CHANGE_REQUIRED')

    const blockedTasks = await sessionB.req('/api/tasks')
    assert.equal(blockedTasks.status, 403)
    assert.equal(blockedTasks.data.code, 'PASSWORD_CHANGE_REQUIRED')

    // 禁止改回原密码、示例密码或弱密码
    const samePwd = await sessionA.req('/api/auth/password', {
      method: 'POST',
      body: { oldPassword: 'test-password-123', newPassword: 'test-password-123' }
    })
    assert.equal(samePwd.status, 400)
    assert.equal(samePwd.data.code, 'PASSWORD_UNCHANGED')

    const weakNewPwd = await sessionA.req('/api/auth/password', {
      method: 'POST',
      body: { oldPassword: 'test-password-123', newPassword: 'Your#UniqueInitPass2026' }
    })
    assert.equal(weakNewPwd.status, 400)
    assert.equal(weakNewPwd.data.code, 'WEAK_ADMIN_PASSWORD')

    // 会话 A 修改为独立强密码：应下发新 Cookie 与新 CSRF，立即注销会话 A 旧凭证与会话 B 全部凭证
    const okChange = await sessionA.req('/api/auth/password', {
      method: 'POST',
      body: { oldPassword: 'test-password-123', newPassword: 'BrandNew#StrongPass2026' }
    })
    assert.equal(okChange.status, 200)
    assert.equal(okChange.data.mustChangePassword, false)
    assert.ok(okChange.setCookie && okChange.setCookie.includes('gpc_sid='))
    assert.ok(okChange.data.csrf)
    const rotatedCookieA = okChange.setCookie.split(';')[0]
    assert.notEqual(rotatedCookieA, oldCookieA, '改密后必须轮换当前会话 sid')
    assert.notEqual(okChange.data.csrf, oldCsrfA, '改密后必须轮换当前会话 CSRF 令牌')

    // 会话 A 的旧 Cookie 必须失效
    const staleACheck = await sessionA.req('/api/bootstrap', { cookieOverride: oldCookieA })
    assert.equal(staleACheck.status, 401)
    assert.equal(staleACheck.data.code, 'UNAUTHORIZED')

    // 会话 B 的旧 Cookie 必须彻底失效（严禁自动解除改密限制继续访问）
    const staleBMe = await sessionB.req('/api/auth/me')
    assert.equal(staleBMe.status, 200)
    assert.equal(staleBMe.data.authenticated, false)
    const staleBBootstrap = await sessionB.req('/api/bootstrap')
    assert.equal(staleBBootstrap.status, 401)
    assert.equal(staleBBootstrap.data.code, 'UNAUTHORIZED')

    // 使用新 Cookie 但携带旧 CSRF 必须被 403 拦截
    sessionA.updateSession(okChange.setCookie, okChange.data.csrf)
    const staleCsrfWrite = await sessionA.req('/api/tasks', {
      method: 'POST',
      csrfOverride: oldCsrfA,
      body: { title: '旧CSRF测试', goal: '应被拒绝', leadAgentId: 'muse' }
    })
    assert.equal(staleCsrfWrite.status, 403)
    assert.equal(staleCsrfWrite.data.code, 'INVALID_CSRF')

    // 使用刷新后的新 Cookie + 新 CSRF 可正常访问读写接口
    const allowedBootstrap = await sessionA.req('/api/bootstrap')
    assert.equal(allowedBootstrap.status, 200)
    const allowedWrite = await sessionA.req('/api/tasks', {
      method: 'POST',
      body: { title: '刷新会话后建任务', goal: '验证新凭证可用', leadAgentId: 'muse' }
    })
    assert.equal(allowedWrite.status, 201)

    // 4. 非首次日常改密：同样注销其他并发会话并轮换当前会话凭证
    const sessionC = await loginAsAdmin(srv.baseUrl, {
      completeInitialPasswordChange: false,
      initialPassword: 'BrandNew#StrongPass2026'
    })
    assert.equal(sessionC.loginData.mustChangePassword, false)
    const secondRotate = await sessionA.req('/api/auth/password', {
      method: 'POST',
      body: { oldPassword: 'BrandNew#StrongPass2026', newPassword: 'SecondRotated#Pass2026!' }
    })
    assert.equal(secondRotate.status, 200)
    assert.notEqual(secondRotate.setCookie.split(';')[0], rotatedCookieA)
    const kickedC = await sessionC.req('/api/bootstrap')
    assert.equal(kickedC.status, 401)
  } finally {
    await srv.close()
  }

  // 5. 直接调用 createAuth 内存库验证多会话注销（无论是否传 currentSid，旧会话绝不残留）
  const memDb = initDb(':memory:')
  try {
    const auth = createAuth(memDb, { ADMIN_USER: 'admin', ADMIN_PASSWORD: 'Init#DirectPass99' })
    const s1 = auth.login('admin', 'Init#DirectPass99')
    const s2 = auth.login('admin', 'Init#DirectPass99')
    assert.equal(auth.getSession({ headers: { cookie: `gpc_sid=${s1.sid}` } })?.mustChangePassword, true)
    assert.equal(auth.getSession({ headers: { cookie: `gpc_sid=${s2.sid}` } })?.mustChangePassword, true)

    // 未传 currentSid 直接改密：所有旧会话全部注销
    const resNoSid = auth.changePassword('admin', 'Init#DirectPass99', 'Rotated#DirectPass88')
    assert.equal(resNoSid.ok, true)
    assert.equal(resNoSid.revokedSessions, 2)
    assert.equal(auth.getSession({ headers: { cookie: `gpc_sid=${s1.sid}` } }), null)
    assert.equal(auth.getSession({ headers: { cookie: `gpc_sid=${s2.sid}` } }), null)

    // 传入 currentSid 改密：注销全部旧会话并仅返回一个全新有效会话
    const s3 = auth.login('admin', 'Rotated#DirectPass88')
    const s4 = auth.login('admin', 'Rotated#DirectPass88')
    const resWithSid = auth.changePassword('admin', 'Rotated#DirectPass88', 'Rotated#DirectPass77', {
      currentSid: s3.sid
    })
    assert.equal(resWithSid.revokedSessions, 2)
    assert.ok(resWithSid.sid && resWithSid.sid !== s3.sid && resWithSid.sid !== s4.sid)
    assert.equal(auth.getSession({ headers: { cookie: `gpc_sid=${s3.sid}` } }), null)
    assert.equal(auth.getSession({ headers: { cookie: `gpc_sid=${s4.sid}` } }), null)
    const activeNew = auth.getSession({ headers: { cookie: `gpc_sid=${resWithSid.sid}` } })
    assert.equal(activeNew?.username, 'admin')
    assert.equal(activeNew?.mustChangePassword, false)
  } finally {
    memDb.close()
  }
})

test('开源安全加固：local-cli 子进程环境变量白名单隔离（禁止继承平台敏感变量与跨厂商密钥）', () => {
  const baseEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/tester',
    SYSTEMROOT: 'C:\\Windows',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    ADMIN_USER: 'admin',
    ADMIN_PASSWORD: 'TopSecret#AdminPassword',
    AGENT_TOKEN: 'gpc_ag_secret_token',
    LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE: '1',
    PLATFORM_URL: 'http://127.0.0.1:3080',
    OPENAI_API_KEY: 'sk-openai-dummy',
    ANTHROPIC_API_KEY: 'sk-ant-dummy',
    GEMINI_API_KEY: 'gm-dummy',
    XAI_API_KEY: 'xai-dummy',
    MINIMAX_API_KEY: 'mmx-dummy',
    UNRELATED_SECRET: 'must-not-leak'
  }

  const codexEnv = buildSafeChildEnv('codex', {}, baseEnv)
  assert.equal(codexEnv.PATH, baseEnv.PATH)
  assert.equal(codexEnv.HOME, baseEnv.HOME)
  assert.equal(codexEnv.HTTPS_PROXY, baseEnv.HTTPS_PROXY)
  assert.equal(codexEnv.OPENAI_API_KEY, baseEnv.OPENAI_API_KEY)
  for (const forbidden of [
    'ADMIN_USER', 'ADMIN_PASSWORD', 'AGENT_TOKEN', 'LOCAL_CLI_ALLOW_UNSAFE_AUTO_APPROVE',
    'PLATFORM_URL', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'MINIMAX_API_KEY', 'UNRELATED_SECRET'
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(codexEnv, forbidden), false, `codex 不应继承 ${forbidden}`)
  }

  const claudeEnv = buildSafeChildEnv('claude', { proxyUrl: 'http://127.0.0.1:9999' }, baseEnv)
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, baseEnv.ANTHROPIC_API_KEY)
  assert.equal(claudeEnv.HTTP_PROXY, 'http://127.0.0.1:9999')
  assert.equal(claudeEnv.HTTPS_PROXY, 'http://127.0.0.1:9999')
  assert.equal(Object.prototype.hasOwnProperty.call(claudeEnv, 'OPENAI_API_KEY'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(claudeEnv, 'ADMIN_PASSWORD'), false)

  const grokEnv = buildSafeChildEnv('grok', {}, baseEnv)
  assert.equal(grokEnv.XAI_API_KEY, baseEnv.XAI_API_KEY)
  assert.equal(Object.prototype.hasOwnProperty.call(grokEnv, 'ANTHROPIC_API_KEY'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(grokEnv, 'ADMIN_PASSWORD'), false)

  const geminiEnv = buildSafeChildEnv('gemini', {}, baseEnv)
  assert.equal(geminiEnv.GEMINI_API_KEY, baseEnv.GEMINI_API_KEY)
  assert.equal(Object.prototype.hasOwnProperty.call(geminiEnv, 'OPENAI_API_KEY'), false)

  const mmxEnv = buildSafeChildEnv('mmx', {}, baseEnv)
  assert.equal(mmxEnv.MINIMAX_API_KEY, baseEnv.MINIMAX_API_KEY)
  assert.equal(Object.prototype.hasOwnProperty.call(mmxEnv, 'XAI_API_KEY'), false)
})

test('AgentTeams 三机制：停滞可视与单步重试、步骤级局部重跑、单 BOT 转向/叫停不影响并行', async () => {
  const srv = await startTestServer(':memory:')
  try {
    const admin = await loginAsAdmin(srv.baseUrl)

    const created = await admin.req('/api/tasks', {
      method: 'POST',
      body: { title: '多步骤局部重跑验证', goal: '验证步骤级局部重跑与单点转向', leadAgentId: 'muse' }
    })
    assert.equal(created.status, 201)
    const taskId = created.data.task.id

    await admin.req(`/api/tasks/${taskId}/steps`, { method: 'POST', body: { id: 'step_1', title: '步骤1', ownerAgentId: 'muse', status: 'done' } })
    await admin.req(`/api/tasks/${taskId}/steps`, { method: 'POST', body: { id: 'step_2', title: '步骤2', ownerAgentId: 'muse', dependsOn: ['step_1'], status: 'done' } })
    await admin.req(`/api/tasks/${taskId}/steps`, { method: 'POST', body: { id: 'step_3', title: '步骤3', ownerAgentId: 'dot', dependsOn: ['step_2'], status: 'done' } })
    await admin.req(`/api/tasks/${taskId}/steps`, { method: 'POST', body: { id: 'step_4', title: '独立并行步骤4', ownerAgentId: 'dot', dependsOn: [], status: 'done' } })

    const rerun = await admin.req(`/api/tasks/${taskId}/steps/step_2/rerun`, {
      method: 'POST',
      body: { instruction: '更新步骤2要求', cascade: true, dispatch: false }
    })
    assert.equal(rerun.status, 200)
    assert.deepEqual(rerun.data.affectedStepIds.sort(), ['step_2', 'step_3'])
    assert.deepEqual(rerun.data.preservedStepIds.sort(), ['step_1', 'step_4'])
    const byId = Object.fromEntries(rerun.data.task.steps.map((x) => [x.id, x]))
    assert.equal(byId.step_1.status, 'done')
    assert.equal(byId.step_4.status, 'done')
    assert.equal(byId.step_2.status, 'running')
    assert.equal(byId.step_3.status, 'rerun_needed')

    const stalled = await admin.req(`/api/tasks/${taskId}/steps/step_2`, {
      method: 'PATCH',
      body: { status: 'stalled', stallReason: 'timeout: 等待超时' }
    })
    assert.equal(stalled.status, 200)
    assert.equal(stalled.data.task.stallReason, 'timeout: 等待超时')

    const retried = await admin.req(`/api/tasks/${taskId}/steps/step_2/retry`, {
      method: 'POST',
      body: { instruction: '带新指令单步重试', dispatch: false }
    })
    assert.equal(retried.status, 200)
    assert.equal(retried.data.step.status, 'running')
    assert.equal(retried.data.step.stallReason, '')
    assert.equal(retried.data.task.stallReason, '')

    const parallelTask = await admin.req('/api/tasks', {
      method: 'POST',
      body: { title: '独立并行任务', goal: '不受单点叫停影响', leadAgentId: 'dot' }
    })
    const stopped = await admin.req(`/api/tasks/${taskId}/agents/muse/steer`, {
      method: 'POST',
      body: { action: 'stop', instruction: '单点叫停', dispatch: false }
    })
    assert.equal(stopped.status, 200)
    assert.deepEqual(stopped.data.scopedTo, { taskId, agentId: 'muse' })
    const parallelCheck = await admin.req(`/api/tasks/${parallelTask.data.task.id}`)
    assert.equal(parallelCheck.data.stallReason, '')

    const steered = await admin.req(`/api/tasks/${taskId}/agents/muse/steer`, {
      method: 'POST',
      body: { action: 'steer', instruction: '继续按新方向执行', dispatch: false }
    })
    assert.equal(steered.status, 200)
    assert.equal(steered.data.task.stallReason, '')
  } finally {
    await srv.close()
  }
})

test('微信官方 iLink 通道：多 BOT 指令路由解析、状态脱敏与防休眠配置校验', async () => {
  assert.equal(resolveWechatBotAlias('反重力'), 'antigravity')
  assert.equal(resolveWechatBotAlias('Claude'), 'claude')
  assert.deepEqual(parseWechatCommand('/help'), { type: 'help' })
  assert.deepEqual(parseWechatCommand('/status'), { type: 'status' })
  assert.deepEqual(parseWechatCommand('/switch codex'), { type: 'switch', rawTarget: 'codex', agentId: 'codex' })
  assert.deepEqual(parseWechatCommand('/handoff claude draft spec'), { type: 'handoff', rawTarget: 'claude', agentId: 'claude', nextGoal: 'draft spec' })
  assert.deepEqual(parseWechatCommand('@grok check latest release'), { type: 'mention', agentId: 'grok', prompt: 'check latest release' })
  assert.deepEqual(parseWechatCommand('plain prompt'), { type: 'message', prompt: 'plain prompt' })

  const srv = await startTestServer(':memory:')
  try {
    const admin = await loginAsAdmin(srv.baseUrl)
    const st = await admin.req('/api/wechat/status')
    assert.equal(st.status, 200)
    assert.equal(st.data.connected, false)
    assert.equal('botToken' in st.data, false, '严禁向前端暴露 botToken')

    const updated = await admin.req('/api/wechat/config', {
      method: 'PATCH',
      body: { defaultAgentId: 'claude', keepAwake: true }
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.data.defaultAgentId, 'claude')
    assert.equal(updated.data.keepAwake, true)

    const museTokRes = await admin.req('/api/agents/muse/token', { method: 'POST', body: {} })
    const museTok = museTokRes.data.token
    const listBots = await fetch(`${srv.baseUrl}/api/agent/agents`, { headers: { Authorization: `Bearer ${museTok}` } })
    assert.equal(listBots.status, 200)
    const bots = await listBots.json()
    assert.ok(bots.some((b) => b.id === 'codex'))

    const remoteTask = await fetch(`${srv.baseUrl}/api/agent/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${museTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Muse Remote Orchestration Test', goal: 'Draft checklist', leadAgentId: 'dot', dispatch: false })
    })
    assert.equal(remoteTask.status, 201)
    const remoteTaskJson = await remoteTask.json()
    assert.equal(remoteTaskJson.task.lead.agent_id, 'dot')

    const fetchDetail = await fetch(`${srv.baseUrl}/api/agent/tasks/${remoteTaskJson.task.id}`, {
      headers: { Authorization: `Bearer ${museTok}` }
    })
    assert.equal(fetchDetail.status, 200)
    const detailJson = await fetchDetail.json()
    assert.equal(detailJson.id, remoteTaskJson.task.id)

    // 代理地址防 .env.local 配置注入与协议白名单校验
    const badProxy1 = await admin.req('/api/settings', {
      method: 'PATCH',
      body: { proxyUrl: 'http://127.0.0.1:7890\nADMIN_PASSWORD=hacked' }
    })
    assert.equal(badProxy1.status, 400)
    assert.equal(badProxy1.data.code, 'INVALID_PROXY_URL')

    const badProxy2 = await admin.req('/api/settings', {
      method: 'PATCH',
      body: { proxyUrl: 'file:///etc/passwd' }
    })
    assert.equal(badProxy2.status, 400)
    assert.equal(badProxy2.data.code, 'INVALID_PROXY_URL')
  } finally {
    await srv.close()
  }
})
