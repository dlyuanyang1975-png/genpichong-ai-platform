import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 核心任务编排引擎：
 * - 共享任务与时间线
 * - 动态主导/配合指派与随时换主导
 * - BOT 间原子直接交接（不写交接日志）
 * - Context Pack 自动组装（共享记忆 + 上游产物 + 目标）
 * - 评审分离服务端强校验（产出方智能体严禁验收自己）
 * - 额度自动倒计时复位
 * - 项目本地工作区绑定 + 安全隔离护栏
 */

const BLOCKED_WORKSPACE_PATTERNS = [
  /^[a-z]:\\?$/i,
  /^c:\\windows(\\|$)/i,
  /^c:\\program files/i,
  /^\/(etc|root|sys|proc|dev)(\/|$)/i,
  /[\\/](secrets?|\.ssh|\.gnupg|\.aws)[\\/]?/i,
  /[\\/]genpichong-ai-platform([\\/]|$)/i
]

export function validateWorkspaceDir(rawDir) {
  const trimmed = String(rawDir || '').trim()
  if (!trimmed) return ''
  const abs = resolve(trimmed)
  for (const re of BLOCKED_WORKSPACE_PATTERNS) {
    if (re.test(abs)) {
      throw new HttpError(
        403,
        `安全隔离护栏拦截：禁止将系统目录、密钥目录或原有雏形目录绑定为项目工作区（${abs}）`,
        'WORKSPACE_GUARD_BLOCKED'
      )
    }
  }
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new HttpError(400, `指定的本地目录不存在或不是文件夹：${abs}`)
  }
  return abs
}

export class HttpError extends Error {
  constructor(status, message, code = 'ERROR') {
    super(message)
    this.status = status
    this.code = code
  }
}

const parseJson = (str, fallback) => {
  try {
    return JSON.parse(str)
  } catch {
    return fallback
  }
}

export function createEngine(db, { onBroadcast = () => {} } = {}) {
  const validStatuses = new Set(['pending', 'in_progress', 'in_review', 'blocked', 'done'])
  const validRoles = new Set(['lead', 'collaborator', 'reviewer'])

  // ------------------------------------------------------------------
  // 1. 项目与智能体管理
  // ------------------------------------------------------------------
  function listProjects() {
    return db.prepare('SELECT * FROM projects ORDER BY created_at ASC').all().map((p) => ({
      ...p,
      workspaceDir: p.workspace_dir || ''
    }))
  }

  function getProject(projectId) {
    const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId)
    return p ? { ...p, workspaceDir: p.workspace_dir || '' } : null
  }

  function createProject({ id, name, description = '', workspaceDir = '' }) {
    if (!name?.trim()) throw new HttpError(400, '项目名称不能为空')
    const safeDir = validateWorkspaceDir(workspaceDir)
    const pid = (id || name.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').slice(0, 32) || `p-${Date.now()}`)
    const now = Date.now()
    db.prepare('INSERT INTO projects (id, name, description, workspace_dir, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(pid, name.trim(), String(description || ''), safeDir, now)
    const project = getProject(pid)
    onBroadcast('project:created', project)
    return project
  }

  function updateProject(projectId, patch = {}) {
    const current = getProject(projectId)
    if (!current) throw new HttpError(404, `项目不存在: ${projectId}`)
    const safeDir = patch.workspaceDir !== undefined ? validateWorkspaceDir(patch.workspaceDir) : current.workspaceDir
    db.prepare('UPDATE projects SET name = ?, description = ?, workspace_dir = ? WHERE id = ?')
      .run(
        patch.name?.trim() || current.name,
        patch.description !== undefined ? String(patch.description) : current.description,
        safeDir,
        projectId
      )
    const updated = getProject(projectId)
    onBroadcast('project:updated', updated)
    return updated
  }

  function formatAgent(row, { includeSecrets = false } = {}) {
    if (!row) return null
    const cfg = parseJson(row.adapter_config, {})
    const safeCfg = includeSecrets ? cfg : { ...cfg, apiKey: undefined, hasApiKey: Boolean(cfg.apiKey) }
    return {
      id: row.id,
      name: row.name,
      avatar: row.avatar,
      provider: row.provider,
      adapterType: row.adapter_type,
      adapterConfig: safeCfg,
      capabilities: parseJson(row.capabilities, []),
      onlineStatus: row.online_status,
      lastSeenAt: row.last_seen_at,
      hasToken: Boolean(row.token_hash),
      enabled: Boolean(row.enabled),
      sortOrder: row.sort_order
    }
  }

  function getAgentForDispatch(agentId) {
    return formatAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId), { includeSecrets: true })
  }

  function listAgents() {
    refreshExpiredQuotas()
    const agents = db.prepare('SELECT * FROM agents ORDER BY sort_order ASC, created_at ASC').all().map(formatAgent)
    const quotas = listQuotas()
    const activeTasks = db.prepare(`
      SELECT tp.agent_id, tp.role, t.id AS task_id, t.title, t.status
      FROM task_participants tp
      JOIN tasks t ON t.id = tp.task_id
      WHERE tp.is_active = 1 AND t.status IN ('pending', 'in_progress', 'in_review', 'blocked')
    `).all()

    return agents.map((a) => {
      const matchedQuotas = quotas.filter((q) => q.agentIds.includes(a.id))
      const tasks = activeTasks.filter((t) => t.agent_id === a.id)
      return {
        ...a,
        quotas: matchedQuotas,
        activeTaskCount: tasks.length,
        activeTasks: tasks
      }
    })
  }

  function registerAgent({ id, name, avatar = '🤖', provider = 'custom', adapterType = 'openai-compat', adapterConfig = {}, capabilities = [] }) {
    if (!name?.trim()) throw new HttpError(400, '智能体名称不能为空')
    const aid = (id || name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 32) || `bot-${Date.now()}`)
    const exists = db.prepare('SELECT id FROM agents WHERE id = ?').get(aid)
    if (exists) throw new HttpError(409, `智能体 ID 已存在: ${aid}`)
    const now = Date.now()
    db.prepare(`
      INSERT INTO agents (id, name, avatar, provider, adapter_type, adapter_config, capabilities, online_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'standby', ?)
    `).run(
      aid,
      name.trim(),
      avatar || '🤖',
      provider,
      adapterType,
      JSON.stringify(adapterConfig || {}),
      JSON.stringify(Array.isArray(capabilities) ? capabilities : []),
      now
    )
    const agent = formatAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(aid))
    onBroadcast('agent:registered', agent)
    return agent
  }

  function updateAgent(agentId, patch = {}) {
    const current = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
    if (!current) throw new HttpError(404, `未知智能体: ${agentId}`)
    const currentCfg = parseJson(current.adapter_config, {})
    let nextCfg = currentCfg
    if (patch.adapterConfig !== undefined) {
      nextCfg = { ...currentCfg, ...patch.adapterConfig }
      delete nextCfg.hasApiKey
      if (!patch.adapterConfig.apiKey && currentCfg.apiKey) {
        nextCfg.apiKey = currentCfg.apiKey
      }
    }
    const next = {
      name: patch.name?.trim() || current.name,
      avatar: patch.avatar || current.avatar,
      provider: patch.provider || current.provider,
      adapter_type: patch.adapterType || current.adapter_type,
      adapter_config: JSON.stringify(nextCfg),
      capabilities: patch.capabilities !== undefined ? JSON.stringify(patch.capabilities) : current.capabilities,
      online_status: patch.onlineStatus || current.online_status,
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : current.enabled
    }
    db.prepare(`
      UPDATE agents
      SET name=?, avatar=?, provider=?, adapter_type=?, adapter_config=?, capabilities=?, online_status=?, enabled=?
      WHERE id=?
    `).run(next.name, next.avatar, next.provider, next.adapter_type, next.adapter_config, next.capabilities, next.online_status, next.enabled, agentId)
    const updated = formatAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId))
    onBroadcast('agent:updated', updated)
    return updated
  }

  function setAgentPresence(agentId, onlineStatus) {
    db.prepare('UPDATE agents SET online_status = ?, last_seen_at = ? WHERE id = ?')
      .run(onlineStatus, Date.now(), agentId)
    onBroadcast('agent:presence', { agentId, onlineStatus, at: Date.now() })
  }

  // ------------------------------------------------------------------
  // 2. 额度可见与自动倒计时复位
  // ------------------------------------------------------------------
  function refreshExpiredQuotas() {
    const now = Date.now()
    const expired = db.prepare(`
      SELECT * FROM quota_profiles
      WHERE next_reset_at > 0 AND next_reset_at <= ? AND reset_interval_hours > 0
    `).all(now)

    for (const q of expired) {
      const intervalMs = q.reset_interval_hours * 3600_000
      let nextReset = q.next_reset_at
      while (nextReset <= now) nextReset += intervalMs
      db.prepare(`
        UPDATE quota_profiles
        SET status = 'abundant', remaining_hint = '已按周期自动重置', next_reset_at = ?, updated_at = ?
        WHERE id = ?
      `).run(nextReset, now, q.id)
    }
  }

  function listQuotas() {
    refreshExpiredQuotas()
    return db.prepare('SELECT * FROM quota_profiles ORDER BY updated_at DESC').all().map((q) => ({
      id: q.id,
      name: q.name,
      agentIds: parseJson(q.agent_ids, []),
      status: q.status,
      remainingHint: q.remaining_hint,
      resetCycle: q.reset_cycle,
      resetIntervalHours: q.reset_interval_hours,
      nextResetAt: q.next_reset_at,
      autoFetch: Boolean(q.auto_fetch),
      notes: q.notes,
      updatedAt: q.updated_at
    }))
  }

  function upsertQuota(payload) {
    const now = Date.now()
    const id = payload.id || `q-${now}`
    const existing = db.prepare('SELECT * FROM quota_profiles WHERE id = ?').get(id)
    const status = ['abundant', 'tight', 'exhausted'].includes(payload.status) ? payload.status : 'abundant'
    const resetIntervalHours = Number(payload.resetIntervalHours ?? existing?.reset_interval_hours ?? 0)
    const nextResetAt = payload.nextResetAt !== undefined
      ? Number(payload.nextResetAt)
      : (resetIntervalHours > 0 ? now + resetIntervalHours * 3600_000 : Number(existing?.next_reset_at || 0))

    if (existing) {
      db.prepare(`
        UPDATE quota_profiles
        SET name=?, agent_ids=?, status=?, remaining_hint=?, reset_cycle=?, reset_interval_hours=?, next_reset_at=?, notes=?, updated_at=?
        WHERE id=?
      `).run(
        payload.name?.trim() || existing.name,
        JSON.stringify(payload.agentIds ?? parseJson(existing.agent_ids, [])),
        status,
        payload.remainingHint ?? existing.remaining_hint,
        payload.resetCycle ?? existing.reset_cycle,
        resetIntervalHours,
        nextResetAt,
        payload.notes ?? existing.notes,
        now,
        id
      )
    } else {
      if (!payload.name?.trim()) throw new HttpError(400, '额度档案名称不能为空')
      db.prepare(`
        INSERT INTO quota_profiles (id, name, agent_ids, status, remaining_hint, reset_cycle, reset_interval_hours, next_reset_at, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        payload.name.trim(),
        JSON.stringify(payload.agentIds || []),
        status,
        payload.remainingHint || '',
        payload.resetCycle || 'manual',
        resetIntervalHours,
        nextResetAt,
        payload.notes || '',
        now
      )
    }
    const list = listQuotas()
    onBroadcast('quota:updated', { id })
    return list.find((item) => item.id === id)
  }

  // ------------------------------------------------------------------
  // 3. 三层共享记忆（Canon / Decision / Fact）
  // ------------------------------------------------------------------
  function listMemories({ projectId = 'default', kind, query } = {}) {
    let sql = 'SELECT * FROM memories WHERE project_id = ? AND archived = 0'
    const params = [projectId]
    if (kind && ['canon', 'decision', 'fact'].includes(kind)) {
      sql += ' AND kind = ?'
      params.push(kind)
    }
    if (query?.trim()) {
      sql += ' AND (title LIKE ? OR content LIKE ? OR tags LIKE ?)'
      const like = `%${query.trim()}%`
      params.push(like, like, like)
    }
    sql += ' ORDER BY pinned DESC, CASE kind WHEN \'canon\' THEN 0 WHEN \'decision\' THEN 1 ELSE 2 END, updated_at DESC'
    return db.prepare(sql).all(...params).map((m) => ({
      ...m,
      tags: parseJson(m.tags, []),
      pinned: Boolean(m.pinned)
    }))
  }

  function addMemory({ projectId = 'default', kind = 'fact', title, content, tags = [], pinned = false, sourceTaskId = null, createdBy = 'user' }) {
    if (!title?.trim() || !content?.trim()) throw new HttpError(400, '记忆标题和内容不能为空')
    if (!['canon', 'decision', 'fact'].includes(kind)) throw new HttpError(400, '记忆类型必须为 canon / decision / fact')
    const now = Date.now()
    const res = db.prepare(`
      INSERT INTO memories (project_id, kind, title, content, tags, pinned, source_task_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(projectId, kind, title.trim(), content.trim(), JSON.stringify(tags), pinned ? 1 : 0, sourceTaskId, createdBy, now, now)
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(res.lastInsertRowid)
    const mem = { ...row, tags: parseJson(row.tags, []), pinned: Boolean(row.pinned) }
    onBroadcast('memory:created', mem)
    return mem
  }

  function updateMemory(memoryId, patch = {}) {
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId)
    if (!row) throw new HttpError(404, '记忆条目不存在')
    db.prepare(`
      UPDATE memories SET title=?, content=?, kind=?, pinned=?, archived=?, updated_at=? WHERE id=?
    `).run(
      patch.title?.trim() || row.title,
      patch.content?.trim() || row.content,
      patch.kind || row.kind,
      patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : row.pinned,
      patch.archived !== undefined ? (patch.archived ? 1 : 0) : row.archived,
      Date.now(),
      memoryId
    )
    const updated = db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId)
    onBroadcast('memory:updated', { id: Number(memoryId) })
    return { ...updated, tags: parseJson(updated.tags, []), pinned: Boolean(updated.pinned) }
  }

  // ------------------------------------------------------------------
  // 4. 共享任务、动态主导权、原子交接、Context Pack 与评审分离硬校验
  // ------------------------------------------------------------------
  function getTaskParticipants(taskId) {
    return db.prepare(`
      SELECT tp.id, tp.task_id, tp.agent_id, tp.role, tp.is_active, tp.assigned_by, tp.assigned_at,
             a.name AS agent_name, a.avatar AS agent_avatar
      FROM task_participants tp
      JOIN agents a ON a.id = tp.agent_id
      WHERE tp.task_id = ? AND tp.is_active = 1
      ORDER BY CASE tp.role WHEN 'lead' THEN 0 WHEN 'collaborator' THEN 1 ELSE 2 END, tp.assigned_at ASC
    `).all(taskId)
  }

  function getArtifactAuthorIds(taskId) {
    const rows = db.prepare(`
      SELECT DISTINCT author_id FROM task_artifacts
      WHERE task_id = ? AND author_type = 'agent' AND kind != 'verdict'
    `).all(taskId)
    return rows.map((r) => r.author_id)
  }

  function formatStep(row) {
    if (!row) return null
    return {
      id: row.id,
      taskId: row.task_id,
      seq: row.seq,
      title: row.title,
      ownerAgentId: row.owner_agent_id || '',
      dependsOn: parseJson(row.depends_on, []),
      status: row.status,
      instruction: row.instruction || '',
      lastActivityAt: row.last_activity_at || row.updated_at,
      stallReason: row.stall_reason || '',
      outputArtifactId: row.output_artifact_id || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  function listTaskSteps(taskId) {
    return db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY seq ASC, created_at ASC')
      .all(Number(taskId))
      .map(formatStep)
  }

  function hydrateTask(row, includeDetails = false) {
    if (!row) return null
    const participants = getTaskParticipants(row.id)
    const lead = participants.find((p) => p.role === 'lead') || null
    const collaborators = participants.filter((p) => p.role === 'collaborator')
    const reviewers = participants.filter((p) => p.role === 'reviewer')
    const artifactAuthors = getArtifactAuthorIds(row.id)
    const artifactCount = db.prepare('SELECT COUNT(*) AS c FROM task_artifacts WHERE task_id = ?').get(row.id).c
    const steps = listTaskSteps(row.id)
    const currentStep = steps.find((s) => s.id === row.current_step_id) || steps.find((s) => s.status === 'running' || s.status === 'stalled') || null

    const base = {
      id: row.id,
      projectId: row.project_id,
      parentId: row.parent_id,
      title: row.title,
      goal: row.goal,
      status: row.status,
      priority: row.priority,
      createdBy: row.created_by,
      currentStepId: row.current_step_id || currentStep?.id || '',
      currentStepTitle: currentStep?.title || '',
      lastActivityAt: row.last_activity_at || row.updated_at,
      stallReason: row.stall_reason || currentStep?.stallReason || '',
      stepCount: steps.length,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lead,
      collaborators,
      reviewers,
      artifactAuthors,
      artifactCount
    }

    if (!includeDetails) return base

    const events = db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC').all(row.id).map((e) => ({
      ...e,
      meta: parseJson(e.meta, {})
    }))
    const artifacts = db.prepare('SELECT * FROM task_artifacts WHERE task_id = ? ORDER BY id ASC').all(row.id)
    return { ...base, steps, events, artifacts }
  }

  function listTasks({ projectId, agentId, status } = {}) {
    let sql = 'SELECT * FROM tasks WHERE 1=1'
    const params = []
    if (projectId) {
      sql += ' AND project_id = ?'
      params.push(projectId)
    }
    if (status) {
      sql += ' AND status = ?'
      params.push(status)
    }
    if (agentId) {
      sql += ' AND id IN (SELECT task_id FROM task_participants WHERE agent_id = ? AND is_active = 1)'
      params.push(agentId)
    }
    sql += ' ORDER BY updated_at DESC, id DESC'
    return db.prepare(sql).all(...params).map((r) => hydrateTask(r, false))
  }

  function getTask(taskId, includeDetails = true) {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(Number(taskId))
    if (!row) throw new HttpError(404, `任务 #${taskId} 不存在`)
    return hydrateTask(row, includeDetails)
  }

  function addTaskEvent(taskId, { eventType, actorType, actorId, targetAgentId = '', content = '', meta = {} }) {
    const now = Date.now()
    const res = db.prepare(`
      INSERT INTO task_events (task_id, event_type, actor_type, actor_id, target_agent_id, content, meta, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(taskId, eventType, actorType, actorId, targetAgentId, content, JSON.stringify(meta), now)
    db.prepare('UPDATE tasks SET updated_at = ?, last_activity_at = ?, version = version + 1 WHERE id = ?').run(now, now, taskId)
    const event = db.prepare('SELECT * FROM task_events WHERE id = ?').get(res.lastInsertRowid)
    const formatted = { ...event, meta: parseJson(event.meta, {}) }
    onBroadcast('task:event', formatted)
    return formatted
  }

  function createTask({ projectId = 'default', parentId = null, title, goal = '', leadAgentId, collaboratorIds = [], priority = 'normal', createdBy = 'user' }) {
    if (!title?.trim()) throw new HttpError(400, '任务标题不能为空')
    const proj = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
    if (!proj) throw new HttpError(404, `项目不存在: ${projectId}`)

    const now = Date.now()
    const res = db.prepare(`
      INSERT INTO tasks (project_id, parent_id, title, goal, status, priority, created_by, last_activity_at, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, 1, ?, ?)
    `).run(projectId, parentId, title.trim(), String(goal || ''), priority, createdBy, now, now, now)
    const taskId = Number(res.lastInsertRowid)

    if (leadAgentId) {
      assignRole(taskId, { agentId: leadAgentId, role: 'lead', assignedBy: createdBy, silent: true })
    }
    for (const cid of collaboratorIds) {
      if (cid && cid !== leadAgentId) {
        assignRole(taskId, { agentId: cid, role: 'collaborator', assignedBy: createdBy, silent: true })
      }
    }

    addTaskEvent(taskId, {
      eventType: 'system',
      actorType: createdBy === 'user' ? 'user' : 'agent',
      actorId: createdBy,
      targetAgentId: leadAgentId || '',
      content: leadAgentId
        ? `创建共享任务，指派 ${leadAgentId} 主导`
        : '创建共享任务（暂未指派主导）'
    })

    const task = getTask(taskId, true)
    onBroadcast('task:created', task)
    return task
  }

  /**
   * 动态指派主导/配合/验收，支持随时换主导（含评审分离前置校验）
   */
  function assignRole(taskId, { agentId, role, assignedBy = 'user', silent = false }) {
    if (!validRoles.has(role)) throw new HttpError(400, '角色必须为 lead / collaborator / reviewer')
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(Number(taskId))
    if (!task) throw new HttpError(404, `任务 #${taskId} 不存在`)
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
    if (!agent) throw new HttpError(404, `未知智能体: ${agentId}`)

    // 评审分离硬校验：产出方智能体不能被指派为验收员
    if (role === 'reviewer') {
      const authors = getArtifactAuthorIds(task.id)
      if (authors.includes(agentId)) {
        throw new HttpError(
          403,
          `评审分离规则拦截：${agent.name} 是本任务产物的提交者，不能担任自己的验收员。请指派其他 BOT 或由管理员验收。`,
          'REVIEW_SEPARATION_VIOLATION'
        )
      }
    }

    const now = Date.now()
    let previousLead = null
    if (role === 'lead') {
      previousLead = db.prepare(`
        SELECT agent_id FROM task_participants
        WHERE task_id = ? AND role = 'lead' AND is_active = 1
      `).get(task.id)?.agent_id || null

      // 将原主导降级为非活跃（留痕），避免一任务双主导
      db.prepare(`
        UPDATE task_participants SET is_active = 0
        WHERE task_id = ? AND role = 'lead' AND is_active = 1
      `).run(task.id)
    }

    // 防止同一智能体同角色重复活跃
    db.prepare(`
      UPDATE task_participants SET is_active = 0
      WHERE task_id = ? AND agent_id = ? AND role = ? AND is_active = 1
    `).run(task.id, agentId, role)

    db.prepare(`
      INSERT INTO task_participants (task_id, agent_id, role, is_active, assigned_by, assigned_at)
      VALUES (?, ?, ?, 1, ?, ?)
    `).run(task.id, agentId, role, assignedBy, now)

    if (!silent) {
      const roleLabel = role === 'lead' ? '主导' : role === 'collaborator' ? '配合' : '验收'
      const msg = role === 'lead' && previousLead && previousLead !== agentId
        ? `主导权从 ${previousLead} 切换给 ${agent.name}`
        : `指派 ${agent.name} 为本任务${roleLabel}`
      addTaskEvent(task.id, {
        eventType: 'role_change',
        actorType: assignedBy === 'user' ? 'user' : 'agent',
        actorId: assignedBy,
        targetAgentId: agentId,
        content: msg,
        meta: { role, previousLead, newAgentId: agentId }
      })
    }

    const hydrated = getTask(task.id, true)
    onBroadcast('task:updated', hydrated)
    return hydrated
  }

  function claimTask(taskId, agentId) {
    const task = getTask(taskId, false)
    const isParticipant = [task.lead, ...task.collaborators].some((p) => p && p.agent_id === agentId)
    if (!isParticipant && task.lead) {
      throw new HttpError(403, '该任务当前由其他智能体主导，未授权领取')
    }
    if (!task.lead) {
      assignRole(task.id, { agentId, role: 'lead', assignedBy: agentId, silent: true })
    }
    const res = db.prepare(`
      UPDATE tasks SET status = 'in_progress', version = version + 1, updated_at = ?
      WHERE id = ? AND status IN ('pending', 'blocked')
    `).run(Date.now(), task.id)
    if (res.changes === 0 && task.status !== 'in_progress') {
      throw new HttpError(409, `任务当前状态为 ${task.status}，不可重复领取`)
    }
    addTaskEvent(task.id, {
      eventType: 'status_change',
      actorType: 'agent',
      actorId: agentId,
      content: `${agentId} 已领取任务并开始执行`,
      meta: { status: 'in_progress' }
    })
    return { task: getTask(task.id, true), contextPack: buildContextPack(task.id) }
  }

  function postMessage(taskId, { actorType = 'user', actorId = 'user', targetAgentId = '', content }) {
    if (!content?.trim()) throw new HttpError(400, '消息内容不能为空')
    getTask(taskId, false)
    return addTaskEvent(Number(taskId), {
      eventType: 'message',
      actorType,
      actorId,
      targetAgentId,
      content: content.trim()
    })
  }

  function submitArtifact(taskId, { authorType = 'agent', authorId, kind = 'text', title, content, requestReview = false }) {
    if (!title?.trim() || !content?.trim()) throw new HttpError(400, '产物标题和内容不能为空')
    const task = getTask(taskId, false)
    const now = Date.now()
    const res = db.prepare(`
      INSERT INTO task_artifacts (task_id, author_type, author_id, kind, title, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(task.id, authorType, authorId, kind, title.trim(), content.trim(), now)

    addTaskEvent(task.id, {
      eventType: 'artifact',
      actorType: authorType,
      actorId: authorId,
      content: `提交产物「${title.trim()}」`,
      meta: { artifactId: Number(res.lastInsertRowid), kind }
    })

    if (requestReview) {
      db.prepare('UPDATE tasks SET status = \'in_review\', updated_at = ?, version = version + 1 WHERE id = ?')
        .run(now, task.id)
      addTaskEvent(task.id, {
        eventType: 'status_change',
        actorType: authorType,
        actorId: authorId,
        content: '产物已就绪，流转至「待验收」',
        meta: { status: 'in_review' }
      })
    }

    const hydrated = getTask(task.id, true)
    onBroadcast('task:updated', hydrated)
    return hydrated
  }

  /**
   * BOT 间原子直接交接（无需交接日志，上下文与产物随任务走）
   */
  function handoffTask(taskId, { fromActorType = 'agent', fromActorId, toAgentId, nextGoal = '', artifactTitle = '', artifactContent = '', keepAsCollaborator = true }) {
    const task = getTask(taskId, false)
    const toAgent = db.prepare('SELECT * FROM agents WHERE id = ?').get(toAgentId)
    if (!toAgent) throw new HttpError(404, `交接目标智能体不存在: ${toAgentId}`)

    if (artifactTitle?.trim() && artifactContent?.trim()) {
      submitArtifact(task.id, {
        authorType: fromActorType,
        authorId: fromActorId,
        kind: 'text',
        title: artifactTitle,
        content: artifactContent,
        requestReview: false
      })
    }

    // 切换主导权到目标 BOT
    assignRole(task.id, { agentId: toAgentId, role: 'lead', assignedBy: fromActorId, silent: true })

    // 可选保留原 BOT 为配合者，方便后续协同
    if (keepAsCollaborator && fromActorType === 'agent' && fromActorId !== toAgentId) {
      assignRole(task.id, { agentId: fromActorId, role: 'collaborator', assignedBy: fromActorId, silent: true })
    }

    db.prepare(`
      UPDATE tasks SET status = 'in_progress', updated_at = ?, version = version + 1 WHERE id = ?
    `).run(Date.now(), task.id)

    addTaskEvent(task.id, {
      eventType: 'handoff',
      actorType: fromActorType,
      actorId: fromActorId,
      targetAgentId: toAgentId,
      content: nextGoal?.trim()
        ? `直接交接给 ${toAgent.name}，下一步目标：${nextGoal.trim()}`
        : `直接交接给 ${toAgent.name} 继续推进`,
      meta: { from: fromActorId, to: toAgentId, nextGoal: nextGoal.trim() }
    })

    const hydrated = getTask(task.id, true)
    const contextPack = buildContextPack(task.id, nextGoal)
    onBroadcast('task:handoff', { task: hydrated, toAgentId, contextPack })
    return { task: hydrated, contextPack }
  }

  /**
   * 验收结论提交（服务端硬性强制评审分离：写的人不能验自己；人类用户拥有终审权）
   */
  function reviewTask(taskId, { reviewerType = 'user', reviewerId = 'user', decision, comment = '' }) {
    if (!['approve', 'reject'].includes(decision)) {
      throw new HttpError(400, '验收结论必须为 approve（通过）或 reject（打回）')
    }
    const task = getTask(taskId, false)

    // 核心硬校验：若验收者是智能体，严禁验收自己产出过产物的任务
    if (reviewerType === 'agent') {
      const authors = getArtifactAuthorIds(task.id)
      if (authors.includes(reviewerId)) {
        throw new HttpError(
          403,
          `评审分离规则拦截：智能体 ${reviewerId} 提交过本任务产物，严禁自己验收自己！`,
          'REVIEW_SEPARATION_VIOLATION'
        )
      }
      // 自动登记其为本任务验收者
      assignRole(task.id, { agentId: reviewerId, role: 'reviewer', assignedBy: reviewerId, silent: true })
    }

    const nextStatus = decision === 'approve' ? 'done' : 'in_progress'
    const now = Date.now()
    db.prepare('UPDATE tasks SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?')
      .run(nextStatus, now, task.id)

    db.prepare(`
      INSERT INTO task_artifacts (task_id, author_type, author_id, kind, title, content, created_at)
      VALUES (?, ?, ?, 'verdict', ?, ?, ?)
    `).run(
      task.id,
      reviewerType,
      reviewerId,
      decision === 'approve' ? '验收通过' : '验收打回',
      comment?.trim() || (decision === 'approve' ? '已核验通过' : '需修改后重提'),
      now
    )

    addTaskEvent(task.id, {
      eventType: 'review',
      actorType: reviewerType,
      actorId: reviewerId,
      content: `${decision === 'approve' ? '✅ 验收通过' : '↩️ 验收打回'}${comment?.trim() ? `：${comment.trim()}` : ''}`,
      meta: { decision, nextStatus }
    })

    const hydrated = getTask(task.id, true)
    onBroadcast('task:reviewed', hydrated)
    return hydrated
  }

  function updateTaskStatus(taskId, { status, actorType = 'user', actorId = 'user', reason = '' }) {
    if (!validStatuses.has(status)) throw new HttpError(400, `非法任务状态: ${status}`)
    const task = getTask(taskId, false)
    if (status === 'done' && actorType === 'agent') {
      throw new HttpError(403, '智能体不能直接将任务标记为已完成，必须走验收流程（/review）', 'MUST_REVIEW')
    }
    db.prepare('UPDATE tasks SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?')
      .run(status, Date.now(), task.id)
    addTaskEvent(task.id, {
      eventType: 'status_change',
      actorType,
      actorId,
      content: `任务状态变更为「${status}」${reason ? `：${reason}` : ''}`,
      meta: { status }
    })
    const hydrated = getTask(task.id, true)
    onBroadcast('task:updated', hydrated)
    return hydrated
  }

  function compactTask(taskId, { actorType = 'user', actorId = 'user' } = {}) {
    const task = getTask(taskId, true)
    const oldEvents = task.events.filter((e) => e.event_type === 'message' || e.event_type === 'handoff' || e.event_type === 'review')
    if (oldEvents.length <= 2) {
      throw new HttpError(400, '当前对话还很短，暂不需要压缩上下文')
    }

    const digestLines = oldEvents.slice(-20).map((e) => {
      const who = e.actor_type === 'user' ? '管理员' : e.actor_id
      const snippet = String(e.content || '').replace(/\s+/g, ' ').slice(0, 120)
      return `- ${who}：${snippet}`
    })
    const artLines = task.artifacts.map((a) => `- [${a.kind}] ${a.title}（${a.author_id}）`)

    const summary = [
      `📦 已压缩历史上下文（共整理 ${oldEvents.length} 条记录，后续派活将从此摘要起算以提速省额度）：`,
      `【任务目标】${task.goal || task.title}`,
      artLines.length ? `【已沉淀产物】\n${artLines.join('\n')}` : '',
      `【历史要点】\n${digestLines.join('\n')}`
    ].filter(Boolean).join('\n')

    const event = addTaskEvent(task.id, {
      eventType: 'compact',
      actorType,
      actorId,
      content: summary,
      meta: { compactedCount: oldEvents.length }
    })
    return { event, task: getTask(task.id, true) }
  }

  /**
   * 组装标准化 Context Pack：让接手的 BOT 一眼看清前因后果，免写交接日志
   * 若存在 compact 压缩节点，则仅从最新压缩摘要起算，显著降低上下文长度与延迟
   */
  function buildContextPack(taskId, nextGoal = '') {
    const task = getTask(taskId, true)
    const project = getProject(task.projectId)
    const workspaceDir = project?.workspaceDir || ''
    const memories = listMemories({ projectId: task.projectId })
    const canons = memories.filter((m) => m.kind === 'canon')
    const decisions = memories.filter((m) => m.kind === 'decision').slice(0, 8)
    const facts = memories.filter((m) => m.kind === 'fact').slice(0, 8)

    const lastCompactIdx = task.events.map((e) => e.event_type).lastIndexOf('compact')
    const effectiveEvents = lastCompactIdx >= 0 ? task.events.slice(lastCompactIdx) : task.events.slice(-15)

    const recentEvents = effectiveEvents.map((e) => ({
      time: new Date(e.created_at).toISOString(),
      type: e.event_type,
      actor: `${e.actor_type}:${e.actor_id}`,
      content: e.content
    }))

    const artifacts = task.artifacts.map((a) => ({
      id: a.id,
      title: a.title,
      kind: a.kind,
      author: `${a.author_type}:${a.author_id}`,
      content: a.content
    }))

    const markdown = [
      `# 任务 #${task.id}：${task.title}`,
      `- 状态：${task.status} | 当前主导：${task.lead?.agent_name || '未指派'}`,
      `- 原始目标：${task.goal || '见时间线'}`,
      nextGoal ? `- 本次交接明确下一步：${nextGoal}` : '',
      '',
      '## 项目共享记忆（铁律与关键决策）',
      ...canons.map((m) => `- [铁律] ${m.title}：${m.content}`),
      ...decisions.map((m) => `- [决策] ${m.title}：${m.content}`),
      ...facts.map((m) => `- [事实] ${m.title}：${m.content}`),
      '',
      '## 上游产出物',
      ...(artifacts.length
        ? artifacts.map((a) => `### ${a.title}（${a.kind} · 作者 ${a.author}）\n${a.content}`)
        : ['暂无产物']),
      '',
      '## 最近进展时间线',
      ...recentEvents.map((e) => `- [${e.type}] ${e.actor}：${e.content}`)
    ].filter(Boolean).join('\n')

    return {
      taskId: task.id,
      projectId: task.projectId,
      workspaceDir,
      title: task.title,
      goal: task.goal,
      nextGoal,
      status: task.status,
      lead: task.lead,
      collaborators: task.collaborators,
      sharedMemory: { canons, decisions, facts },
      artifacts,
      recentEvents,
      markdown
    }
  }

  // ------------------------------------------------------------------
  // 5. 步骤级依赖、停滞可视、单步重试与局部重跑（借鉴 AgentTeams v1.3）
  // ------------------------------------------------------------------
  const validStepStatuses = new Set(['pending', 'running', 'stalled', 'stopped', 'done', 'rerun_needed'])

  function recordActivity(taskId, { stepId = '', agentId = '', clearStall = true } = {}) {
    const tid = Number(taskId)
    const task = db.prepare('SELECT id, current_step_id FROM tasks WHERE id = ?').get(tid)
    if (!task) return null
    const now = Date.now()
    const targetStepId = stepId || task.current_step_id || ''
    if (clearStall) {
      db.prepare('UPDATE tasks SET last_activity_at = ?, stall_reason = ?, current_step_id = COALESCE(NULLIF(?, \'\'), current_step_id) WHERE id = ?')
        .run(now, '', targetStepId, tid)
    } else {
      db.prepare('UPDATE tasks SET last_activity_at = ? WHERE id = ?').run(now, tid)
    }
    if (targetStepId) {
      db.prepare(`
        UPDATE task_steps
        SET last_activity_at = ?, updated_at = ?, stall_reason = CASE WHEN ? = 1 THEN '' ELSE stall_reason END
        WHERE task_id = ? AND id = ?
      `).run(now, now, clearStall ? 1 : 0, tid, targetStepId)
    } else if (agentId) {
      db.prepare(`
        UPDATE task_steps
        SET last_activity_at = ?, updated_at = ?, stall_reason = CASE WHEN ? = 1 THEN '' ELSE stall_reason END
        WHERE task_id = ? AND owner_agent_id = ? AND status IN ('running', 'stalled')
      `).run(now, now, clearStall ? 1 : 0, tid, agentId)
    }
    onBroadcast('task:activity', { taskId: tid, stepId: targetStepId, agentId, at: now })
    return { taskId: tid, stepId: targetStepId, at: now }
  }

  function markStalled(taskId, { stepId = '', agentId = '', reason = 'stalled', detail = '' } = {}) {
    const tid = Number(taskId)
    const task = db.prepare('SELECT id, current_step_id FROM tasks WHERE id = ?').get(tid)
    if (!task) return null
    const now = Date.now()
    const reasonText = detail ? `${reason}: ${String(detail).slice(0, 180)}` : String(reason || 'stalled')
    const targetStepId = stepId || task.current_step_id || ''
    db.prepare('UPDATE tasks SET stall_reason = ?, updated_at = ? WHERE id = ?').run(reasonText, now, tid)
    if (targetStepId) {
      db.prepare(`
        UPDATE task_steps SET status = 'stalled', stall_reason = ?, updated_at = ?
        WHERE task_id = ? AND id = ?
      `).run(reasonText, now, tid, targetStepId)
    } else if (agentId) {
      db.prepare(`
        UPDATE task_steps SET status = 'stalled', stall_reason = ?, updated_at = ?
        WHERE task_id = ? AND owner_agent_id = ? AND status = 'running'
      `).run(reasonText, now, tid, agentId)
    }
    onBroadcast('task:stalled', { taskId: tid, stepId: targetStepId, agentId, reason: reasonText, at: now })
    return getTask(tid, true)
  }

  function addTaskStep(taskId, { id, title, ownerAgentId = '', dependsOn = [], instruction = '', status = 'pending' } = {}) {
    const tid = Number(taskId)
    const task = getTask(tid, false)
    if (!title?.trim()) throw new HttpError(400, '步骤标题不能为空')
    if (!validStepStatuses.has(status)) throw new HttpError(400, `无效步骤状态: ${status}`)
    const existing = listTaskSteps(tid)
    const existingIds = new Set(existing.map((s) => s.id))
    const stepId = (id ? String(id).trim() : `step_${existing.length + 1}`)
    if (existingIds.has(stepId)) throw new HttpError(409, `步骤 ID 已存在: ${stepId}`)

    const deps = Array.isArray(dependsOn) ? dependsOn.map((d) => String(d).trim()).filter(Boolean) : []
    for (const dep of deps) {
      if (dep === stepId) throw new HttpError(400, '步骤不能依赖自身')
      if (!existingIds.has(dep)) throw new HttpError(400, `上游依赖步骤不存在: ${dep}`)
    }

    const owner = ownerAgentId || task.lead?.agent_id || ''
    const now = Date.now()
    const seq = existing.length + 1
    db.prepare(`
      INSERT INTO task_steps (id, task_id, seq, title, owner_agent_id, depends_on, status, instruction, last_activity_at, stall_reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
    `).run(stepId, tid, seq, title.trim(), owner, JSON.stringify(deps), status, String(instruction || ''), now, now, now)

    if (!task.currentStepId) {
      db.prepare('UPDATE tasks SET current_step_id = ?, updated_at = ? WHERE id = ?').run(stepId, now, tid)
    }
    addTaskEvent(tid, {
      eventType: 'system',
      actorType: 'system',
      actorId: 'system',
      targetAgentId: owner,
      content: `🪜 新增步骤 [${stepId}] ${title.trim()}${deps.length ? `（依赖：${deps.join(', ')}）` : ''}`,
      meta: { stepId, dependsOn: deps }
    })
    return formatStep(db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND id = ?').get(tid, stepId))
  }

  function updateTaskStep(taskId, stepId, patch = {}) {
    const tid = Number(taskId)
    const row = db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND id = ?').get(tid, stepId)
    if (!row) throw new HttpError(404, `步骤不存在: ${stepId}`)
    if (patch.status && !validStepStatuses.has(patch.status)) {
      throw new HttpError(400, `无效步骤状态: ${patch.status}`)
    }
    const now = Date.now()
    const nextStatus = patch.status || row.status
    const nextStall = patch.stallReason !== undefined
      ? String(patch.stallReason)
      : (nextStatus === 'done' || nextStatus === 'running' ? '' : row.stall_reason)
    db.prepare(`
      UPDATE task_steps
      SET title = ?, owner_agent_id = ?, status = ?, instruction = ?, stall_reason = ?,
          output_artifact_id = ?, last_activity_at = ?, updated_at = ?
      WHERE task_id = ? AND id = ?
    `).run(
      patch.title?.trim() || row.title,
      patch.ownerAgentId !== undefined ? String(patch.ownerAgentId) : row.owner_agent_id,
      nextStatus,
      patch.instruction !== undefined ? String(patch.instruction) : row.instruction,
      nextStall,
      patch.outputArtifactId !== undefined ? patch.outputArtifactId : row.output_artifact_id,
      now,
      now,
      tid,
      stepId
    )
    if (nextStatus === 'running') {
      db.prepare('UPDATE tasks SET current_step_id = ?, stall_reason = \'\', last_activity_at = ?, updated_at = ? WHERE id = ?')
        .run(stepId, now, now, tid)
    }
    onBroadcast('task:step_updated', { taskId: tid, stepId, status: nextStatus })
    return formatStep(db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND id = ?').get(tid, stepId))
  }

  function retryStep(taskId, stepId, { instruction = '', ownerAgentId = '' } = {}) {
    const tid = Number(taskId)
    const row = db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND id = ?').get(tid, stepId)
    if (!row) throw new HttpError(404, `步骤不存在: ${stepId}`)
    const now = Date.now()
    const nextOwner = ownerAgentId || row.owner_agent_id
    const nextInstruction = instruction?.trim() ? instruction.trim() : row.instruction

    db.prepare(`
      UPDATE task_steps
      SET owner_agent_id = ?, status = 'running', instruction = ?, stall_reason = '', last_activity_at = ?, updated_at = ?
      WHERE task_id = ? AND id = ?
    `).run(nextOwner, nextInstruction, now, now, tid, stepId)

    db.prepare(`
      UPDATE tasks SET status = 'in_progress', current_step_id = ?, stall_reason = '', last_activity_at = ?, updated_at = ?, version = version + 1
      WHERE id = ?
    `).run(stepId, now, now, tid)

    addTaskEvent(tid, {
      eventType: 'system',
      actorType: 'user',
      actorId: 'user',
      targetAgentId: nextOwner,
      content: `🔁 单步重试 [${stepId}] ${row.title}${instruction?.trim() ? ` · 新指令：${instruction.trim()}` : ''}`,
      meta: { stepId, action: 'retry' }
    })

    const step = formatStep(db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND id = ?').get(tid, stepId))
    const contextPack = buildContextPack(tid, `仅重试步骤 [${step.id}] ${step.title}：${nextInstruction || step.title}`)
    return { task: getTask(tid, true), step, contextPack }
  }

  function rerunFromStep(taskId, stepId, { instruction = '', cascade = true } = {}) {
    const tid = Number(taskId)
    const steps = listTaskSteps(tid)
    const target = steps.find((s) => s.id === stepId)
    if (!target) throw new HttpError(404, `步骤不存在: ${stepId}`)

    const affected = new Set([stepId])
    if (cascade !== false) {
      const queue = [stepId]
      while (queue.length) {
        const cur = queue.shift()
        for (const s of steps) {
          if (!affected.has(s.id) && s.dependsOn.includes(cur)) {
            affected.add(s.id)
            queue.push(s.id)
          }
        }
      }
    }

    const now = Date.now()
    const nextInstruction = instruction?.trim() ? instruction.trim() : target.instruction
    const tx = db.prepare('BEGIN')
    const commit = db.prepare('COMMIT')
    const rollback = db.prepare('ROLLBACK')
    tx.run()
    try {
      db.prepare(`
        UPDATE task_steps
        SET status = 'running', instruction = ?, stall_reason = '', last_activity_at = ?, updated_at = ?
        WHERE task_id = ? AND id = ?
      `).run(nextInstruction, now, now, tid, stepId)

      for (const sid of affected) {
        if (sid === stepId) continue
        db.prepare(`
          UPDATE task_steps
          SET status = 'rerun_needed', stall_reason = '', updated_at = ?
          WHERE task_id = ? AND id = ?
        `).run(now, tid, sid)
      }

      db.prepare(`
        UPDATE tasks SET status = 'in_progress', current_step_id = ?, stall_reason = '', last_activity_at = ?, updated_at = ?, version = version + 1
        WHERE id = ?
      `).run(stepId, now, now, tid)
      commit.run()
    } catch (err) {
      rollback.run()
      throw err
    }

    const affectedStepIds = [...affected]
    const preservedStepIds = steps.filter((s) => !affected.has(s.id)).map((s) => s.id)
    addTaskEvent(tid, {
      eventType: 'system',
      actorType: 'user',
      actorId: 'user',
      targetAgentId: target.ownerAgentId,
      content: `♻️ 局部重跑从 [${stepId}] ${target.title} 开始（重跑 ${affectedStepIds.join(', ')}；保留已完成/无关步骤 ${preservedStepIds.join(', ') || '无'}）${instruction?.trim() ? ` · 新指令：${instruction.trim()}` : ''}`,
      meta: { stepId, affectedStepIds, preservedStepIds, action: 'partial_rerun' }
    })

    const updatedTarget = formatStep(db.prepare('SELECT * FROM task_steps WHERE task_id = ? AND id = ?').get(tid, stepId))
    const contextPack = buildContextPack(tid, `局部重跑步骤 [${updatedTarget.id}] ${updatedTarget.title}：${nextInstruction || updatedTarget.title}`)
    return {
      task: getTask(tid, true),
      targetStep: updatedTarget,
      affectedStepIds,
      preservedStepIds,
      contextPack
    }
  }

  return {
    listProjects,
    getProject,
    createProject,
    updateProject,
    listAgents,
    getAgentForDispatch,
    registerAgent,
    updateAgent,
    setAgentPresence,
    listQuotas,
    upsertQuota,
    refreshExpiredQuotas,
    listMemories,
    addMemory,
    updateMemory,
    listTasks,
    getTask,
    createTask,
    assignRole,
    claimTask,
    postMessage,
    submitArtifact,
    handoffTask,
    reviewTask,
    updateTaskStatus,
    compactTask,
    buildContextPack,
    listTaskSteps,
    addTaskStep,
    updateTaskStep,
    recordActivity,
    markStalled,
    retryStep,
    rerunFromStep
  }
}
