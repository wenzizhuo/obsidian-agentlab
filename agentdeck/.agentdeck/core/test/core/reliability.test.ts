import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claimPaths, claimPathsInTransaction, heartbeatClaims, listActiveClaims, releaseClaims } from "../../src/core/claims.js";
import { DatabaseSync } from "node:sqlite";
import { findVaultCard } from "../../src/core/card-policy.js";
import { scanWorkbenchCards } from "../../src/core/workbench.js";
import { openDatabase } from "../../src/core/database.js";

function fixture(t: TestContext) {
  const projectRoot = mkdtempSync(join(tmpdir(), "deck-lease-"));
  // The stdio child may briefly retain its working directory during Windows teardown.
  t.after(() => rm(projectRoot, {recursive:true, force:true, maxRetries:8, retryDelay:100}));
  const dir = join(projectRoot, "Projects", "Demo");
  mkdirSync(dir, {recursive:true});
  const file = join(dir,"ad-ab.1_Card.md");
  const body = [
    "---", "task_id: test-1", "code: ad-ab.1", "aliases: [ad-ab.3, ad-ab.4]",
    "workspace: " + JSON.stringify(projectRoot.replaceAll("\\","/")+"/"),
    "status: open", "# manual comment", "title: Card", "---", "handwritten line", "",
  ].join("\n");
  writeFileSync(file, body);
  const input = {projectRoot, taskRef:"ad-ab.1", agent:"codex", interactive:true, sessionId:"one",
    paths:["src/a.ts","src/b.ts"], intent:"test",sourceRoot:projectRoot};
  return {projectRoot, file, input, body};
}

test("new stdio server releases two leases using the native workspace spelling", async t => {
  const {projectRoot,input} = fixture(t);
  const client = new Client({name:"test",version:"1"});
  await client.connect(new StdioClientTransport({
    command:process.execPath,
    args:["--import",new URL("../../node_modules/tsx/dist/loader.mjs",import.meta.url).href,
      fileURLToPath(new URL("../../src/mcp/server.ts",import.meta.url))],
    cwd:projectRoot,env:{...getDefaultEnvironment(),AGENTDECK_AGENT:"codex"}
  }));
  try {
    const {sessionId,paths,intent,taskRef}=input;
    const call=async (name:string,args:Record<string,unknown>)=>{
      const result=await client.callTool({name,arguments:args});
      assert.ok(!result.isError,JSON.stringify(result.content));
      return JSON.stringify(result.content);
    };
    assert.match(await call("claim",{sessionId,paths,intent,taskRef}), /Claimed/);
    assert.match(await call("heartbeat",{sessionId}), /Refreshed 2/);
    assert.match(await call("release",{sessionId:"other",paths}),/Released 0/);
    assert.equal(listActiveClaims(projectRoot).length,2);
    assert.match(await call("release",{sessionId,paths}), /Released 2/);
    assert.equal(listActiveClaims(projectRoot).length,0);
    assert.match(await call("release",{sessionId,paths}), /Released 0/);
  } finally {await client.close();}
});

test("rollback and committed claims leave Markdown and ownership unchanged", t => {
  const {projectRoot,input,file,body}=fixture(t);
  const db=openDatabase(projectRoot);
  try {
    db.exec("BEGIN IMMEDIATE");
    claimPathsInTransaction(db,input);
    db.exec("ROLLBACK");
  } finally {db.close();}
  assert.equal(readFileSync(file,"utf8"),body);
  assert.equal(listActiveClaims(projectRoot).length,0);
  claimPaths(input);
  assert.equal(readFileSync(file,"utf8"),body);
});

test("workspace, owner, subset and expiration are independent", t => {
  const {input,projectRoot}=fixture(t);
  claimPaths(input);
  const other={...input, sourceRoot:join(projectRoot,"other")};
  assert.equal(releaseClaims(other),0);
  assert.equal(releaseClaims({...input,paths:["src/a.ts"]}),1);
  const db=openDatabase(projectRoot);
  try {db.exec("UPDATE claims SET expires_at='2000-01-01'");} finally {db.close();}
  assert.equal(heartbeatClaims(input),0);
  assert.equal(listActiveClaims(projectRoot).length,0);
});

test("inconsistent IDs, ambiguous references and terminal cards fail closed", t => {
  const {input,file,body}=fixture(t);
  assert.throws(()=>claimPaths({...input,taskId:"test-1",taskRef:"ad-ab.7"}));
  writeFileSync(file,body.replace("status: open","status: completed"));
  assert.throws(()=>claimPaths(input),/completed/);
  writeFileSync(file,body);
  writeFileSync(file+"-second.md",body.replace("test-1","test-2"));
  assert.throws(()=>claimPaths(input),/ambiguous/i);
});


test("shared references resolve to the same record, edits invalidate workbench data", t => {
  const {projectRoot,file}=fixture(t);
  const sample=JSON.parse(readFileSync(new URL("../fixtures/identity-cards.json",import.meta.url),"utf8"));
  const item=join(projectRoot,"Projects","Demo","ad-demo.7_Item.md");
  writeFileSync(item,sample.body);
  for (const ref of sample.refs) assert.equal(findVaultCard(projectRoot,ref)?.taskId,"rec-7",ref);
  const state=()=>scanWorkbenchCards(projectRoot).find(row=>row.taskId==="test-1")?.status;
  assert.equal(state(),"open");
  assert.equal(state(),"open");
  writeFileSync(file,readFileSync(file,"utf8").replace("status: open","status: todo"));
  assert.equal(state(),"todo");
});

test("migration failure rolls back, retry and repeated opens preserve data, future versions refuse writes", t => {
  const {projectRoot}=fixture(t);
  const file=join(projectRoot,".agentdeck/state/agentdeck.db");
  const db=openDatabase(projectRoot);
  db.exec("UPDATE schema_info SET version=5");
  db.exec("CREATE TRIGGER abort_upgrade BEFORE UPDATE ON schema_info BEGIN SELECT RAISE(ABORT, 'mock failure'); END");
  db.exec("DROP INDEX claims_expires_at");
  db.close();
  assert.throws(()=>openDatabase(projectRoot),/mock failure/);
  const old=new DatabaseSync(file);
  assert.equal(old.prepare("SELECT version FROM schema_info").get()?.version,5);
  assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name='claims_expires_at'").get(),undefined);
  old.exec("DROP TRIGGER abort_upgrade");
  old.close();
  openDatabase(projectRoot).close();
  const current=openDatabase(projectRoot);
  assert.ok(current.prepare("SELECT 1 FROM sqlite_master WHERE name='claims_expires_at'").get());
  assert.equal(current.prepare("PRAGMA quick_check").get()?.quick_check,"ok");
  assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(),[]);
  current.exec("UPDATE schema_info SET version=9999");
  current.close();
  assert.throws(()=>openDatabase(projectRoot),/Newer/);
});

test("legacy root spelling and cross-root release isolation", t => {
  const {projectRoot,input}=fixture(t);
  claimPaths(input);
  const db=openDatabase(projectRoot);
  try {
    db.prepare("UPDATE claims SET source_root=?").run(projectRoot.replaceAll("\\","/")+"/");
    db.prepare("UPDATE claims SET source_root=? WHERE path_pattern='src/b.ts'").run(join(projectRoot,"other"));
  } finally {db.close();}
  assert.equal(releaseClaims(input),1);
  assert.deepEqual(listActiveClaims(projectRoot).map(c=>c.path),["src/b.ts"]);
  assert.equal(releaseClaims({...input,sourceRoot:join(projectRoot,"other")}),1);
});

test("manual card edits after lease commit remain untouched", t => {
  const {input,file,body,projectRoot}=fixture(t);
  const db=openDatabase(projectRoot);
  const after: Array<() => void> = [];
  try {
    db.exec("BEGIN IMMEDIATE");
    claimPathsInTransaction(db,input,after);
    db.exec("COMMIT");
  } finally {db.close();}
  const edited=body+"Added after commit\n";
  writeFileSync(file,edited);
  assert.equal(after.length,0);
  assert.equal(readFileSync(file,"utf8"),edited);
  assert.equal(listActiveClaims(projectRoot).length,2);
  assert.equal(releaseClaims(input),2);
});

test("long frontmatter cannot hide a terminal state from the lease gate", t => {
  const {input,file,body}=fixture(t);
  writeFileSync(file,body.replace("status: open","notes: " + "x".repeat(20000) + "\nstatus: closed"));
  assert.throws(()=>claimPaths(input),/closed/);
});
