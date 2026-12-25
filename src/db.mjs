import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export function initDb(dataDir = process.env.DATA_DIR || 'data') {
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true })
  }
  const dbPath = dataDir === ':memory:' ? ':memory:' : join(dataDir, 'platform.db')
  const db = new DatabaseSync(dbPath)

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    -- 管理员账号
    CREATE TABLE IF NOT EXISTS admins (
      username TEXT PRIMARY KEY,
      salt TEXT NOT NULL,
      password_hash BLOB NOT NULL,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    -- 项目空间（共享任务与共享记忆按项目归属，可绑定本地工作目录）
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      workspace_dir TEXT DEFAULT '',
      created_at INTEGER NOT NULL
    );

    -- 智能体注册表（不写死固定分工角色，仅存客观能力标签与插件通道配置）
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar TEXT DEFAULT '🤖',
      provider TEXT DEFAULT 'custom',
      adapter_type TEXT NOT NULL DEFAULT 'rest-inbox',
      adapter_config TEXT NOT NULL DEFAULT '{}',
      capabilities TEXT NOT NULL DEFAULT '[]',
      online_status TEXT NOT NULL DEFAULT 'offline',
      last_seen_at INTEGER DEFAULT 0,
      token_hash TEXT UNIQUE,
      token_scopes TEXT NOT NULL DEFAULT '["task:read","task:write","task:handoff","memory:read","memory:write"]',
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 100,
      created_at INTEGER NOT NULL
    );

    -- 额度/订阅登记表（一个订阅可关联一个或多个智能体）
    CREATE TABLE IF NOT EXISTS quota_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      agent_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'abundant', -- abundant(充裕) | tight(紧张) | exhausted(耗尽)
      remaining_hint TEXT DEFAULT '',
      reset_cycle TEXT DEFAULT 'manual',       -- manual | hourly | daily | weekly | monthly
      reset_interval_hours INTEGER DEFAULT 0,
      next_reset_at INTEGER DEFAULT 0,
      auto_fetch INTEGER NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    -- 共享任务主表
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending', -- pending | in_progress | in_review | blocked | done
      priority TEXT NOT NULL DEFAULT 'normal', -- low | normal | high | urgent
      created_by TEXT NOT NULL DEFAULT 'user',
      current_step_id TEXT NOT NULL DEFAULT '',
      last_activity_at INTEGER NOT NULL DEFAULT 0,
      stall_reason TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- 任务步骤与依赖表（借鉴 AgentTeams：停滞可视、单步重试、步骤级局部重跑）
    CREATE TABLE IF NOT EXISTS task_steps (
      id TEXT NOT NULL,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      owner_agent_id TEXT NOT NULL DEFAULT '',
      depends_on TEXT NOT NULL DEFAULT '[]', -- JSON array of upstream step IDs
      status TEXT NOT NULL DEFAULT 'pending', -- pending | running | stalled | stopped | done | rerun_needed
      instruction TEXT NOT NULL DEFAULT '',
      last_activity_at INTEGER NOT NULL DEFAULT 0,
      stall_reason TEXT NOT NULL DEFAULT '',
      output_artifact_id INTEGER REFERENCES task_artifacts(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_ts_task ON task_steps(task_id, seq);

    -- 任务动态参与关系（主导/配合/验收按任务临时指派，随时可换）
    CREATE TABLE IF NOT EXISTS task_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      role TEXT NOT NULL, -- lead | collaborator | reviewer
      is_active INTEGER NOT NULL DEFAULT 1,
      assigned_by TEXT NOT NULL DEFAULT 'user',
      assigned_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tp_task_active ON task_participants(task_id, is_active);

    -- 任务共享时间线（对话消息、系统交接事件、换主导事件、验收意见全部挂在任务下）
    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL, -- message | handoff | role_change | artifact | review | status_change | system
      actor_type TEXT NOT NULL, -- user | agent | system
      actor_id TEXT NOT NULL,
      target_agent_id TEXT DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      meta TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_te_task ON task_events(task_id, id);

    -- 任务结构化产物（代码、方案、文档链接、结论，用于随任务流转及评审分离作者追溯）
    CREATE TABLE IF NOT EXISTS task_artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      author_type TEXT NOT NULL, -- agent | user
      author_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'text', -- text | code | file | link | plan | verdict
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      round INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ta_task ON task_artifacts(task_id, id);

    -- 共享记忆（项目规范 canon / 关键决策 decision / 阶段事实 fact）
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'fact', -- canon | decision | fact
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      source_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      created_by TEXT NOT NULL DEFAULT 'user',
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mem_project ON memories(project_id, archived, pinned);
  `)

  // 无损迁移：为已有数据库补齐 admins.must_change_password、projects.workspace_dir 与 tasks 停滞观测列
  const adminCols = db.prepare('PRAGMA table_info(admins)').all().map((c) => c.name)
  if (!adminCols.includes('must_change_password')) {
    db.exec('ALTER TABLE admins ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0')
  }
  const projCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name)
  if (!projCols.includes('workspace_dir')) {
    db.exec("ALTER TABLE projects ADD COLUMN workspace_dir TEXT DEFAULT ''")
  }
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name)
  if (!taskCols.includes('current_step_id')) {
    db.exec("ALTER TABLE tasks ADD COLUMN current_step_id TEXT NOT NULL DEFAULT ''")
  }
  if (!taskCols.includes('last_activity_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0')
  }
  if (!taskCols.includes('stall_reason')) {
    db.exec("ALTER TABLE tasks ADD COLUMN stall_reason TEXT NOT NULL DEFAULT ''")
  }

  seedDefaults(db)
  return db
}

function seedDefaults(db) {
  const now = Date.now()

  // 预置默认项目
  const insertProject = db.prepare(
    'INSERT OR IGNORE INTO projects (id, name, description, created_at) VALUES (?, ?, ?, ?)'
  )
  insertProject.run('default', '跟屁虫 AI 综合平台', '多智能体协作壳与日常任务共享工作空间', now)
  insertProject.run('video-series', 'AI 教学视频', '抖音系列内容策划与脚本制作', now)

  // 首批 5 个智能体（注意：不写死固定角色，仅提供客观能力标签与默认推荐通道）
  const insertAgent = db.prepare(`
    INSERT OR IGNORE INTO agents
      (id, name, avatar, provider, adapter_type, adapter_config, capabilities, online_status, sort_order, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const defaultAgents = [
    [
      'muse', 'Muse（跟屁虫）', '🐛', 'muse', 'subscription-web',
      JSON.stringify({ launchUrl: '', subscription: '跟屁虫免费版', note: '走现有订阅/会话，也支持 MCP 或收件箱 API' }),
      JSON.stringify(['拆解任务', '文档策划', '信息整合', '综合协助']),
      'online', 10, now
    ],
    [
      'codex', 'Codex', '⚡', 'openai', 'local-cli',
      JSON.stringify({ cli: 'codex', launchUrl: 'https://chatgpt.com/codex', subscription: 'ChatGPT Plus 订阅（本地 CLI 自动回复）', note: '直接调用本机 Codex CLI，走 ChatGPT Plus 订阅，零 API 费自动回复' }),
      JSON.stringify(['代码开发', '重构调试', '脚本编写', '自动化测试']),
      'online', 20, now
    ],
    [
      'gpt', 'GPT', '💬', 'openai', 'local-cli',
      JSON.stringify({ cli: 'codex', model: 'gpt-6.3-astra', launchUrl: 'https://chatgpt.com', subscription: 'ChatGPT Plus 订阅（可选版本）', systemRole: '你是平台中的 GPT 通用智能体，擅长方案策划、写作润色、逻辑分析与日常问答。请用简洁清晰的简体中文直接回复。' }),
      JSON.stringify(['通用对话', '方案策划', '文案写作', '逻辑分析']),
      'online', 25, now
    ],
    [
      'grok', 'GROK BOT', '🚀', 'xai', 'local-cli',
      JSON.stringify({ cli: 'grok', launchUrl: 'https://grok.com', subscription: 'Grok Plus / SuperGrok（本地 Grok CLI 自动回复）', note: '走本地 Grok CLI 订阅登录，无需 API Key' }),
      JSON.stringify(['实时检索', '快速问答', '方案推演', '应急排查']),
      'online', 30, now
    ],
    [
      'claude', 'Claude Code', '🟠', 'anthropic', 'local-cli',
      JSON.stringify({ cli: 'claude', launchUrl: 'https://claude.ai', subscription: 'Claude Pro / Max 订阅（Claude Code CLI · 海外可用）', note: '面向海外及支持地区用户，安装 @anthropic-ai/claude-code 后走订阅登录直调' }),
      JSON.stringify(['深度编程', '代码审查', '长文写作', '系统架构']),
      'standby', 35, now
    ],
    [
      'antigravity', 'Antigravity（反重力）', '🌌', 'google', 'local-cli',
      JSON.stringify({ cli: 'agy', subscription: 'Google AI Pro 订阅（Antigravity agy CLI 自动回复）', note: '走 Google AI Pro 订阅，支持本地 agy CLI 自动回话' }),
      JSON.stringify(['架构设计', '全栈实现', '深度调研', '方案评审']),
      'online', 40, now
    ],
    [
      'gemini', 'Gemini', '✨', 'google', 'local-cli',
      JSON.stringify({ cli: 'agy', model: 'gemini-4-neon-medium', launchUrl: 'https://gemini.google.com', subscription: 'Google AI Pro 订阅（可选版本）', systemRole: '你是平台中的 Gemini 智能体，擅长长文档理解、资料汇总与综合分析。请用简洁清晰的简体中文直接回复。' }),
      JSON.stringify(['长文档分析', '资料汇总', '多角度调研', '通用问答']),
      'online', 45, now
    ],
    [
      'deepseek', 'DeepSeek', '🐋', 'deepseek', 'openai-compat',
      JSON.stringify({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', launchUrl: 'https://platform.deepseek.com/api_keys', subscription: 'DeepSeek API（2秒秒回 · 可切V3/R1）' }),
      JSON.stringify(['极速问答', '深度推理R1', '中文写作', '代码辅助']),
      'standby', 48, now
    ],
    [
      'minimax', 'MiniMax', '🎨', 'minimax', 'local-cli',
      JSON.stringify({ cli: 'mmx', launchUrl: 'https://agent.minimaxi.com', subscription: 'MiniMax 会员 / MiniMax Design（本地 mmx CLI）', systemRole: '你是平台中的 MiniMax 智能体，擅长创意设计文案、产品策划与中文综合任务。请用简洁清晰的简体中文直接回复。' }),
      JSON.stringify(['创意设计', '产品策划', '中文写作', '多模态辅助']),
      'standby', 49, now
    ],
    [
      'dot', 'DOT（狗腿子）', '🐶', 'dot', 'subscription-web',
      JSON.stringify({ launchUrl: 'https://chatgpt.com', subscription: 'ChatGPT Plus（狗腿子 / Custom GPT）', note: '轻量通用通道，能用上就用，不做定制耦合' }),
      JSON.stringify(['轻量化核对', '清单整理', '辅助文案']),
      'standby', 50, now
    ]
  ]

  for (const row of defaultAgents) {
    insertAgent.run(...row)
  }

  // 预置额度档案（先手动登记，支持倒计时自动复位，绝不含任何真实密钥）
  const insertQuota = db.prepare(`
    INSERT OR IGNORE INTO quota_profiles
      (id, name, agent_ids, status, remaining_hint, reset_cycle, reset_interval_hours, next_reset_at, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const defaultQuotas = [
    ['q-google', 'Google AI Pro（年会员）', JSON.stringify(['antigravity', 'gemini']), 'abundant', '本周额度充裕', 'weekly', 168, now + 7 * 86400_000, '覆盖 Antigravity / Gemini / Flow / NotebookLM', now],
    ['q-openai', 'ChatGPT Plus（月会员）', JSON.stringify(['codex', 'gpt']), 'abundant', '日常可用', 'daily', 24, now + 86400_000, '覆盖 GPT 本体与 Codex', now],
    ['q-grok', 'Grok Plus（月会员）', JSON.stringify(['grok']), 'tight', '请留意滚动窗口', 'hourly', 3, now + 3 * 3600_000, '覆盖 GROK BOT 与搜 X', now],
    ['q-claude', 'Claude Pro / Max（海外订阅）', JSON.stringify(['claude']), 'abundant', '海外用户可用', 'daily', 24, 0, '覆盖 Claude Code CLI', now],
    ['q-deepseek', 'DeepSeek API 余额', JSON.stringify(['deepseek']), 'abundant', '按量计费（待填 Key）', 'manual', 0, 0, '支持 V3 / R1 切换', now],
    ['q-minimax', 'MiniMax 会员点费', JSON.stringify(['minimax']), 'abundant', '会员点费可用', 'manual', 0, 0, 'MiniMax Design / mmx CLI 共用会员额度', now],
    ['q-muse', '跟屁虫（免费版）', JSON.stringify(['muse']), 'abundant', '基础可用', 'daily', 24, now + 86400_000, '暂未开通付费订阅', now],
    ['q-dot', 'DOT 通道', JSON.stringify(['dot']), 'abundant', '按需使用', 'manual', 0, 0, '轻量通道，不强依赖', now]
  ]
  for (const q of defaultQuotas) {
    insertQuota.run(...q)
  }

  // 预置核心共享记忆（项目铁律）
  const memCount = db.prepare('SELECT COUNT(*) AS c FROM memories').get().c
  if (memCount === 0) {
    const insertMem = db.prepare(`
      INSERT INTO memories (project_id, kind, title, content, tags, pinned, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertMem.run(
      'default', 'canon', '先架构、后动手',
      '所有重要功能先出架构方案并经管理员确认后再写代码；结论必须有依据，查不到就说查不到，不许编造。',
      JSON.stringify(['规范', '流程']), 1, 'user', now, now
    )
    insertMem.run(
      'default', 'canon', '生产隔离红线',
      '禁止在任务执行中触碰生产数据库或密钥目录；测试与开发仅在独立隔离工作区中运行。',
      JSON.stringify(['安全', '部署']), 1, 'user', now, now
    )
    insertMem.run(
      'default', 'decision', '分工不写死与评审分离',
      '平台不预设固定总指挥或固定程序员；主导/配合由使用者按任务临时指派且随时可换；产出方智能体禁止验收自己的产物。',
      JSON.stringify(['架构', '评审']), 1, 'user', now, now
    )
  }
}
