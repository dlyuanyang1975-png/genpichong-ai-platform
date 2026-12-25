import { existsSync, writeFileSync, readFileSync, mkdirSync, openSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { validateAdminPassword } from '../src/auth.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const ENV_FILE = join(ROOT, '.env.local')
const DATA_DIR = join(ROOT, 'data')

export function parseEnvLines(raw) {
  const parsed = {}
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim()
      const v = trimmed.slice(eq + 1).trim()
      if (k) parsed[k] = v
    }
  }
  return parsed
}

export function sanitizeEnvContent(raw) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      return !/^ADMIN_PASSWORD\s*=/.test(trimmed)
    })
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

export function hasAdminInDb(dataDir = DATA_DIR) {
  const dbPath = join(dataDir, 'platform.db')
  if (!existsSync(dbPath)) return false
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admins'")
      .get()
    if (!table) return false
    const row = db.prepare('SELECT COUNT(*) AS c FROM admins').get()
    return Number(row?.c || 0) > 0
  } catch {
    return false
  } finally {
    try { db?.close() } catch {}
  }
}

export function stripPlaintextPasswordFromEnvFile(envFile = ENV_FILE) {
  if (!existsSync(envFile)) return false
  const raw = readFileSync(envFile, 'utf8')
  if (!/^\s*ADMIN_PASSWORD\s*=/m.test(raw)) return false
  writeFileSync(envFile, sanitizeEnvContent(raw), 'utf8')
  return true
}

export function prepareLaunchEnv({
  dataDir = DATA_DIR,
  envFile = ENV_FILE,
  baseEnv = process.env
} = {}) {
  mkdirSync(dataDir, { recursive: true })

  // .env.local 仅保存非敏感默认配置，绝不生成或持久化 ADMIN_PASSWORD 明文
  if (!existsSync(envFile)) {
    const defaults = [
      'HOST=127.0.0.1',
      'PORT=3080',
      'ADMIN_USER=admin'
    ].join('\n') + '\n'
    writeFileSync(envFile, defaults, 'utf8')
  }

  const raw = readFileSync(envFile, 'utf8')
  const fileEnv = parseEnvLines(raw)
  const adminExists = hasAdminInDb(dataDir)
  const env = { ...baseEnv }

  for (const [k, v] of Object.entries(fileEnv)) {
    // 无条件禁止从配置文件读取明文管理员密码，仅允许首次通过进程环境变量传入
    if (k === 'ADMIN_PASSWORD') continue
    if (!env[k]) env[k] = v
  }

  // 无条件清理配置文件中任何历史遗留的明文 ADMIN_PASSWORD
  stripPlaintextPasswordFromEnvFile(envFile)

  if (adminExists) {
    delete env.ADMIN_PASSWORD
  } else if (!env.ADMIN_PASSWORD) {
    throw new Error(
      '首次启动未检测到管理员账号。为避免明文密码落盘，请通过环境变量 ADMIN_PASSWORD 传入自定义强初始密码（仅首次需要，请替换占位符），例如：$env:ADMIN_PASSWORD="<REPLACE_WITH_YOUR_STRONG_PASSWORD>"; node scripts/launch-local.mjs'
    )
  } else {
    validateAdminPassword(env.ADMIN_PASSWORD, env.ADMIN_USER || 'admin')
  }

  return {
    env,
    adminExists,
    hadPasswordInEnvFile: Object.prototype.hasOwnProperty.call(fileEnv, 'ADMIN_PASSWORD')
  }
}

function openBrowser(targetUrl) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', targetUrl], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore'
    }).unref()
  }
}

async function isHealthy(url) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })
    return res.ok
  } catch {
    return false
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  let launchState
  try {
    launchState = prepareLaunchEnv()
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }

  const { env, hadPasswordInEnvFile } = launchState
  const host = env.HOST || '127.0.0.1'
  const port = env.PORT || '3080'
  const url = `http://${host}:${port}`

  // 若后台服务已在运行，直接打开浏览器，避免重复启动报错
  if (await isHealthy(url)) {
    openBrowser(url)
    process.exit(0)
  }

  const logFd = openSync(join(DATA_DIR, 'server.log'), 'a')
  const child = spawn(process.execPath, [join(ROOT, 'src', 'server.mjs')], {
    cwd: ROOT,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd]
  })
  writeFileSync(join(DATA_DIR, 'server.pid'), String(child.pid), 'utf8')
  child.unref()

  // 等待服务就绪后清理任何临时残留的明文密码并自动打开浏览器
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200))
    if (await isHealthy(url)) {
      if (hadPasswordInEnvFile && hasAdminInDb(DATA_DIR)) {
        stripPlaintextPasswordFromEnvFile(ENV_FILE)
      }
      break
    }
  }
  openBrowser(url)
  process.exit(0)
}
