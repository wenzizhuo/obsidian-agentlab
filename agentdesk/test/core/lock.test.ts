import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { hostname } from "node:os"
import { join } from "node:path"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { initDataDir, read_card, upsert_card } from "../../src/core/api.js"
import { withWriteLock } from "../../src/core/lock.js"

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, "lock-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await initDataDir(dir)
  return { dir, path: join(dir, ".desk/.write.lock") }
}

test("six independent Node processes append without losing updates", async t => {
  const { dir, path } = await fixture(t)
  const root = await upsert_card(dir, { kind: "hub", title: "project", code: "ad-test" })
  const { id } = await upsert_card(dir, { parent: root.id, title: "shared" })
  const source = `
    import { append_record } from "./src/core/api.ts"
    const [dir, ref, summary] = process.argv.slice(1)
    await append_record(dir, { ref, summary })
  `
  const labels = Array.from({ length: 6 }, (_, i) => "writer-" + i)
  const results = await Promise.allSettled(labels.map(label => promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source, dir, id, label],
    { cwd: join(import.meta.dirname, "../.."), windowsHide: true, timeout: 20000 })))
  for (const result of results) if (result.status === "rejected") throw result.reason
  const { records } = read_card(dir, { ref: id })
  assert.deepEqual(records.map(r => r.summary).sort(), labels)
  assert.equal(new Set(records.map(r => r.id)).size, 6)
  for (const r of records) assert.match(r.id, /^r_[a-z0-9]{4,6}$/)
  assert.equal(existsSync(path), false)
})

test("expired and dead locks recover, live lock times out, exceptions release", async t => {
  const { dir, path } = await fixture(t)
  writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: Date.now() - 60000 }))
  assert.equal(await withWriteLock(dir, () => 42), 42)
  const { stdout } = await promisify(execFile)(process.execPath, ["-p", "process.pid"])
  writeFileSync(path, JSON.stringify({ pid: Number(stdout), host: hostname(), acquiredAt: Date.now() }))
  await withWriteLock(dir, async () => {
    await assert.rejects(withWriteLock(dir, () => {}, { timeoutMs: 25 }), /timeout/)
  })
  await assert.rejects(withWriteLock(dir, () => { throw new Error("failed") }), /failed/)
  assert.equal(existsSync(path), false)
})

test("release preserves another acquisition even with the same PID", async t => {
  const { dir, path } = await fixture(t)
  const replacement = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), host: hostname(), token: "new" })
  await withWriteLock(dir, () => writeFileSync(path, replacement))
  assert.equal(readFileSync(path, "utf8"), replacement)
})
