import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

test("desk lifecycle, detail expansion, context, vault and local credentials", t => {
  const home = mkdtempSync(join(import.meta.dirname, "cli-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, "data")
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    [join(import.meta.dirname, "../../bin/desk.mjs"), "--json", ...args], {
      cwd: home, encoding: "utf8", input: '{"title":"task"}',
      env: { ...process.env, HOME: home, USERPROFILE: home, AGENTDESK_HOME: "" },
    }))
  run("init", "--home", dir, "--set-default")
  assert.ok(existsSync(join(dir, "vault/工作台.md")))
  const root = run("overview").projects[0]
  assert.equal(root.code, "ad-misc")
  assert.equal(root.title, "日常")
  const task = run("upsert", "--json-input", "-", "--parent", root.code)
  const { record_id } = run("append", task.code, "--summary", "ok", "--detail-title", "a",
    "--detail-body", "secret", "--detail-title", "b", "--detail-body", "next", "--status", "doing")
  const search = run("search", "secret", "--home", dir, "--project", root.id, "--ancestor", task.code,
    "--limit", "1", "--bm25-only", "--rebuild-index")
  assert.equal(search.mode, "bm25_only")
  assert.deepEqual(search.hits.map((h: { record_id: string }) => h.record_id), [record_id])
  const record = run("read", task.id).records[0]
  assert.deepEqual(record.actor, { env: "local", client: "CLI" })
  assert.ok(!("body" in record.details[0]))
  assert.equal(run("read", task.id, "--record-id", record_id).records[0].details[0].body, "secret")
  assert.equal(run("read", task.id, "--full").records[0].details[1].body, "next")
  run("upsert", "--ref", task.id, "--edit-record-id", record_id, "--summary", "edited")
  assert.equal(run("read", task.code).records[0].summary, "edited")
  assert.equal(run("overview").active_tasks[0].project.id, root.id)
  run("upsert", "--ref", task.id, "--status", "review")
  assert.equal(run("read", task.id).status, "review")
  for (const status of ["open", "doing", "running", "paused", "dropped", "done", "review"]) {
    run("append", task.id, "--summary", status, "--status", status)
    assert.equal(run("read", task.id).status, status)
  }
  assert.equal(run("overview").active_tasks[0].status, "review")
  assert.throws(() => run("upsert", "--ref", root.id, "--status", "review"), /Invalid status for hub/)
  run("context", "write", "a.md", "--content", "hello")
  assert.deepEqual(run("context", "list").files, ["a.md"])
  assert.equal(run("context", "read", "a.md").content, "hello")
  assert.equal(run("reprefix", root.code, "new").changed, 2)
  run("--home", dir, "init")
  assert.equal(run("read", "new.1").id, task.id)
  const orphan = join(dir, "vault/cards/orphan.md")
  writeFileSync(orphan, "")
  assert.equal(run("rebuild").count, 2)
  assert.ok(!existsSync(orphan))
  run("oauth", "init-admin", "--password", "private-admin")
  run("oauth", "add-client", "--client-id", "app", "--agent-id", "chat",
    "--redirect-uri", "https://example.org/cb", "--client-secret", "private-client")
  assert.deepEqual(run("oauth", "list-clients").clients, [
    { clientId: "app", agentId: "chat", redirectUris: ["https://example.org/cb"] }])
  const config = readFileSync(join(home, ".agentdesk.json"), "utf8")
  assert.match(config, /scrypt:/)
  assert.doesNotMatch(config, /private-/)
})
