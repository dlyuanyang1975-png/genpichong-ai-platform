import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto'

export const randomHex = (bytes = 32) => randomBytes(bytes).toString('hex')
export const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex')

export const MIN_ADMIN_PASSWORD_LENGTH = 8
export const FORBIDDEN_ADMIN_PASSWORDS = new Set([
  'change-me-strong-password',
  'your-strong-password',
  'your#uniqueinitpass2026',
  'your#uniquepass2026',
  'your#devpassword2026',
  '<replace_with_your_strong_password>',
  'replace_with_your_strong_password',
  'replace-with-your-strong-password',
  'your-unique-password',
  'example-password',
  'changeme',
  'change-me',
  'password',
  'password123',
  'admin',
  'admin123',
  'admin1234',
  'admin123456',
  'administrator',
  'root',
  '123456',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty',
  'qwerty123',
  'letmein',
  'welcome',
  'default'
])

export const FORBIDDEN_ADMIN_PASSWORD_PATTERNS = [
  /^<.+>$/,
  /^\[.+\]$/,
  /^\{.+\}$/,
  /replace[-_]?with|placeholder|change[-_]?me|your#|your[-_](strong|unique|init|dev|admin)|example[-_]?pass|请替换/i
]

export function validateAdminPassword(password, username = '') {
  const raw = String(password ?? '')
  const trimmed = raw.trim()
  if (!trimmed) {
    const err = new Error('管理员密码不能为空')
    err.status = 400
    err.code = 'WEAK_ADMIN_PASSWORD'
    throw err
  }
  if (raw.length < MIN_ADMIN_PASSWORD_LENGTH) {
    const err = new Error(`管理员密码长度至少为 ${MIN_ADMIN_PASSWORD_LENGTH} 位`)
    err.status = 400
    err.code = 'WEAK_ADMIN_PASSWORD'
    throw err
  }
  const lower = trimmed.toLowerCase()
  if (
    FORBIDDEN_ADMIN_PASSWORDS.has(lower) ||
    FORBIDDEN_ADMIN_PASSWORD_PATTERNS.some((re) => re.test(trimmed))
  ) {
    const err = new Error('禁止使用示例密码、占位符或常见弱密码，请设置独立的强管理员密码')
    err.status = 400
    err.code = 'WEAK_ADMIN_PASSWORD'
    throw err
  }
  if (username && lower === String(username).trim().toLowerCase()) {
    const err = new Error('管理员密码不能与用户名相同')
    err.status = 400
    err.code = 'WEAK_ADMIN_PASSWORD'
    throw err
  }
  if (/^(.)\1+$/.test(trimmed)) {
    const err = new Error('管理员密码过于简单，不能全部由相同字符组成')
    err.status = 400
    err.code = 'WEAK_ADMIN_PASSWORD'
    throw err
  }
}

export function createAuth(db, env = process.env) {
  let admin = db.prepare('SELECT * FROM admins LIMIT 1').get()
  if (!admin) {
    const username = env.ADMIN_USER || 'admin'
    const password = env.ADMIN_PASSWORD
    if (!password) {
      throw new Error('首次启动请设置环境变量 ADMIN_PASSWORD（可选 ADMIN_USER，默认 admin）')
    }
    validateAdminPassword(password, username)
    const salt = randomHex(16)
    const hash = scryptSync(password, salt, 64)
    db.prepare('INSERT INTO admins (username, salt, password_hash, must_change_password, created_at) VALUES (?, ?, ?, 1, ?)')
      .run(username, salt, hash, Date.now())
    admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(username)
  }

  const sessions = new Map()
  const loginAttempts = new Map()

  const cleanupTimer = setInterval(() => {
    const now = Date.now()
    for (const [sid, s] of sessions) {
      if (s.expiresAt < now) sessions.delete(sid)
    }
    loginAttempts.clear()
  }, 60_000)
  cleanupTimer.unref?.()

  const isSecure = env.SECURE_COOKIE === '1'

  function checkRateLimit(ip) {
    const count = (loginAttempts.get(ip) || 0) + 1
    loginAttempts.set(ip, count)
    return count <= 20
  }

  function issueSession(username, mustChangePassword, passwordSalt) {
    const sid = randomHex(32)
    const csrf = randomHex(24)
    const maxAgeSec = 86400 * 7
    sessions.set(sid, {
      username,
      csrf,
      mustChangePassword: Boolean(mustChangePassword),
      passwordSalt,
      expiresAt: Date.now() + maxAgeSec * 1000
    })
    const cookie = `gpc_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isSecure ? '; Secure' : ''}`
    return { sid, csrf, username, mustChangePassword: Boolean(mustChangePassword), cookie }
  }

  function login(username, password, ip = 'unknown') {
    if (!checkRateLimit(ip)) {
      const err = new Error('登录尝试过于频繁，请 1 分钟后重试')
      err.status = 429
      throw err
    }
    const row = db.prepare('SELECT * FROM admins WHERE username = ?').get(username || '')
    if (!row) {
      const err = new Error('账号或密码错误')
      err.status = 401
      throw err
    }
    const derived = scryptSync(String(password || ''), row.salt, 64)
    const expected = Buffer.from(row.password_hash)
    if (derived.length !== expected.length || !timingSafeEqual(derived, expected)) {
      const err = new Error('账号或密码错误')
      err.status = 401
      throw err
    }
    return issueSession(row.username, Boolean(row.must_change_password), row.salt)
  }

  function getSession(req) {
    const cookieHeader = req.headers.cookie || ''
    const match = cookieHeader.match(/(?:^|;\s*)gpc_sid=([a-f0-9]{64})(?:;|$)/)
    if (!match) return null
    const session = sessions.get(match[1])
    if (!session || session.expiresAt < Date.now()) {
      sessions.delete(match[1])
      return null
    }
    const row = db.prepare('SELECT salt, must_change_password FROM admins WHERE username = ?').get(session.username)
    if (!row || row.salt !== session.passwordSalt) {
      sessions.delete(match[1])
      return null
    }
    const mustChangePassword = Boolean(row.must_change_password)
    session.mustChangePassword = mustChangePassword
    return {
      sid: match[1],
      username: session.username,
      csrf: session.csrf,
      mustChangePassword,
      expiresAt: session.expiresAt
    }
  }

  function logout(sid) {
    if (sid) sessions.delete(sid)
  }

  function issueAgentToken(agentId, scopes) {
    const agent = db.prepare('SELECT id FROM agents WHERE id = ?').get(agentId)
    if (!agent) {
      const err = new Error(`未知智能体: ${agentId}`)
      err.status = 404
      throw err
    }
    const rawToken = `gpc_ag_${randomHex(28)}`
    const scopeJson = JSON.stringify(
      scopes || ['task:read', 'task:write', 'task:handoff', 'memory:read', 'memory:write']
    )
    db.prepare('UPDATE agents SET token_hash = ?, token_scopes = ? WHERE id = ?')
      .run(sha256(rawToken), scopeJson, agentId)
    return rawToken
  }

  function authenticateAgent(req, requiredScope) {
    const authHeader = req.headers.authorization || ''
    const match = /^Bearer\s+(gpc_ag_[a-f0-9]{56})$/.exec(authHeader.trim())
    if (!match) return null
    const hash = sha256(match[1])
    const agent = db.prepare('SELECT id, name, token_scopes, enabled FROM agents WHERE token_hash = ?').get(hash)
    if (!agent || !agent.enabled) return null
    const scopes = JSON.parse(agent.token_scopes || '[]')
    if (requiredScope && !scopes.includes(requiredScope) && !scopes.includes('*')) {
      const err = new Error(`智能体令牌缺少权限: ${requiredScope}`)
      err.status = 403
      throw err
    }
    db.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').run(Date.now(), agent.id)
    return { id: agent.id, name: agent.name, scopes }
  }

  function changePassword(username, oldPassword, newPassword, { currentSid } = {}) {
    validateAdminPassword(newPassword, username)
    if (String(oldPassword || '') === String(newPassword || '')) {
      const err = new Error('新密码不能与当前密码相同')
      err.status = 400
      err.code = 'PASSWORD_UNCHANGED'
      throw err
    }
    const row = db.prepare('SELECT * FROM admins WHERE username = ?').get(username)
    if (!row) {
      const err = new Error('账号不存在')
      err.status = 404
      throw err
    }
    const derived = scryptSync(String(oldPassword || ''), row.salt, 64)
    const expected = Buffer.from(row.password_hash)
    if (derived.length !== expected.length || !timingSafeEqual(derived, expected)) {
      const err = new Error('当前密码不正确')
      err.status = 401
      throw err
    }
    const newSalt = randomHex(16)
    const newHash = scryptSync(String(newPassword), newSalt, 64)
    db.prepare('UPDATE admins SET salt = ?, password_hash = ?, must_change_password = 0 WHERE username = ?')
      .run(newSalt, newHash, username)

    const hasValidCurrentSession = Boolean(
      currentSid && sessions.get(currentSid)?.username === username
    )
    let revokedSessions = 0
    for (const [sid, s] of sessions) {
      if (s.username === username) {
        sessions.delete(sid)
        revokedSessions += 1
      }
    }

    if (hasValidCurrentSession) {
      const refreshed = issueSession(username, false, newSalt)
      return {
        ok: true,
        mustChangePassword: false,
        sid: refreshed.sid,
        csrf: refreshed.csrf,
        cookie: refreshed.cookie,
        revokedSessions
      }
    }
    return { ok: true, mustChangePassword: false, revokedSessions }
  }

  return {
    login,
    getSession,
    logout,
    changePassword,
    issueAgentToken,
    authenticateAgent
  }
}
