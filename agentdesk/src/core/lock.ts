import { openSync, closeSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, fstatSync } from "node:fs"
import { join } from "node:path"
import { hostname } from "node:os"
import { randomUUID } from "node:crypto"

const host = hostname()
function snapshot(path: string) {
  try {
    const fd = openSync(path, "r")
    try {
      const stat = fstatSync(fd)
      return { raw: readFileSync(fd, "utf8"), ino: stat.ino, modified: stat.mtimeMs }
    } finally { closeSync(fd) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function stale(file: NonNullable<ReturnType<typeof snapshot>>, staleMs: number) {
  let owner
  try { owner = JSON.parse(file.raw) } catch { /* May still be writing. */ }
  const acquired = typeof owner?.acquiredAt === "number" ? owner.acquiredAt : Date.parse(owner?.acquiredAt)
  if (Date.now() - Math.min(file.modified, acquired || file.modified) > staleMs) return true
  if (owner?.host === host && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0) }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" }
  }
  return false
}

// Serialize removal so simultaneous stale readers cannot unlink a successor.
function removeOwned(path: string, raw: string, ino?: number) {
  const guard = path + ".removing"
  let fd
  try { fd = openSync(guard, "wx") }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const stuck = snapshot(guard)
    if (stuck && Date.now() - stuck.modified > 1500 && snapshot(guard)?.ino === stuck.ino) {
      unlinkSync(guard)
    }
    return false
  }
  try {
    const current = snapshot(path)
    if (current?.raw === raw && (ino === undefined || current.ino === ino)) unlinkSync(path)
    return true
  } finally {
    closeSync(fd)
    unlinkSync(guard)
  }
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
export async function withWriteLock<T>(dataDir: string, fn: () => Promise<T> | T,
  { timeoutMs = 5000, staleMs = 15000 } = {}): Promise<T> {
  const dir = join(dataDir, ".desk")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, ".write.lock")
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let fd
    try { fd = openSync(path, "wx") }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const file = snapshot(path)
      if (file && stale(file, staleMs) && removeOwned(path, file.raw, file.ino)) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("Write lock timeout: " + path)
      await pause(Math.min(remaining, 10 + Math.random() * 30))
      continue
    }
    let raw = ""
    let ino: number | undefined
    try {
      try {
        ino = fstatSync(fd).ino
        raw = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), host, token: randomUUID() })
        writeFileSync(fd, raw)
      } catch (error) {
        // A failed write can leave only a prefix of the ownership token.
        const partial = snapshot(path)
        if (partial && partial.ino === ino && raw.startsWith(partial.raw)) raw = partial.raw
        throw error
      } finally { closeSync(fd) }
      return await fn()
    } finally {
      while (ino !== undefined && !removeOwned(path, raw, ino)) await pause(10)
    }
  }
}
