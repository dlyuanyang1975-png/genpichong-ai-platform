import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pidFile = join(__dirname, '..', 'data', 'server.pid')

if (existsSync(pidFile)) {
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  if (pid > 0) {
    try { process.kill(pid) } catch {}
  }
  try { unlinkSync(pidFile) } catch {}
}
