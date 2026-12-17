import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { findTaskCard, taskVault } from "./task-codes.js";

function folder(vault: string, id: string) {
  if (!/^[\w-]{1,128}$/.test(id)) throw new Error("Unsafe archive identity");
  let path = realpathSync(vault);
  for (const part of [".agentdeck","raw","by-id",id,"history"]) {
    path = join(path, part);
    if (existsSync(path) && realpathSync(path) !== resolve(path)) throw new Error("Unsafe archive link");
  }
  return path;
}

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

// DB timelines are regenerated from messages. Identical entries reuse immutable files.
export function archiveEntry(vault: string, id: string, body: string) {
  return store(folder(vault,id), body, ".md");
}

function store(dir: string, body: string, suffix: ".md" | ".index.md") {
  mkdirSync(dir, { recursive:true });
  const path = join(dir, digest(body)+suffix);
  if (!existsSync(path)) {
    const tmp = join(dir, randomUUID()+".tmp");
    try {
      writeFileSync(tmp, body, {flag:"wx"});
      renameSync(tmp,path);
    } finally { rmSync(tmp,{force:true}); }
  }
  if (realpathSync.native(path) !== path || readFileSync(path,"utf8") !== body) throw new Error("Archive verification failed");
  return pathToFileURL(path).href;
}

const pageLink = /^> - \[[^\n]*? × \d+\]\(<[^\n>]+\/([a-f0-9]{64})\.index\.md>\)$/gm;
const volumeLink = /\/([a-f0-9]{64})\.md>/g;

function verified(dir: string, hash: string, suffix: string) {
  const path = join(dir, hash + suffix);
  if (realpathSync.native(path) !== path) throw new Error("Unsafe archive file");
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== hash)
    throw new Error("Archive checksum mismatch " + hash);
  return bytes.toString("utf8");
}

export function expandArchive(vault: string, id: string, index: string) {
  if (!index.includes(".index.md>")) return index;
  const dir = folder(vault, id);
  if (index.split(".index.md>").length - 1 !== [...index.matchAll(pageLink)].length)
    throw new Error("Invalid history directory link");
  return index.replace(pageLink, (_, hash: string) => {
    const body = verified(dir, hash, ".index.md");
    if (body.includes(".index.md>") || !body.match(volumeLink))
      throw new Error("Invalid nested or empty history directory");
    return body.replace(/\n$/, "");
  });
}

export function paginateArchive(vault: string, id: string, index: string, label: string) {
  const out: string[] = [], batch: string[] = [];
  let count = 0;
  for (const line of index.split("\n")) {
    const n = line.match(volumeLink)?.length ?? 0;
    if (line.match(pageLink) && batch.length) return index;
    if (!batch.length && !n) { out.push(line); continue; }
    batch.push(line);
    count += n;
    if (count >= 100) {
      const uri = store(folder(vault,id), batch.join("\n")+"\n", ".index.md");
      out.push("> - [" + label + " × " + count + "](<" + uri + ">)");
      batch.length = count = 0;
    }
  }
  return [...out, ...batch].join("\n");
}

export function taskHistory(ref: string, root: string, query?: string, artifacts = false) {
  const vault = taskVault(root) ?? root;
  const card = findTaskCard(vault,ref);
  if (!card) throw new Error("Unknown task card " + ref);
  const raw = readFileSync(card.path,"utf8").replaceAll("\r\n","\n");
  const source = artifacts ? ["artifacts", ["artifacts","done"].map(key =>
    new RegExp("^<!-- ad:"+key+" -->\\n([\\s\\S]*?)^<!-- /ad:"+key+" -->","m").exec(raw)?.[1] ?? "").join("\n")] : ["card",raw];
  const index = /^<!-- ad:archive -->\n([\s\S]*?)^<!-- \/ad:archive -->/m.exec(raw)?.[1] ?? "";
  const needle = query?.toLowerCase();
  const results: string[] = [];
  function collect(source: string, body: string) {
    const found = needle ? body.split("\n").flatMap((line,i) =>
      line.toLowerCase().includes(needle) ? [String(i+1)+" "+line] : []).join("\n") : body;
    if (found) results.push("## "+source+"\n"+found);
  }
  if (artifacts) collect(source[0]!,source[1]!);
  else {
    let dir: string | undefined;
    const seen = new Set<string>();
    if (!index && raw.includes("<!-- ad:archive -->")) throw new Error("Broken archive index");
    const expanded = expandArchive(vault, card.task_id ?? "", index);
    // Search includes the original human-readable archive entries even after pagination.
    collect("card", expanded === index ? raw : raw.replace(index, () => expanded));
    const links = [...expanded.matchAll(volumeLink)];
    if (expanded.split(".md>").length - 1 !== links.length) throw new Error("Invalid archive volume link");
    for (const match of links) {
      const hash = match[1]!;
      if (seen.has(hash)) continue;
      seen.add(hash);
      dir ??= folder(vault, card.task_id ?? "");
      collect(hash, verified(dir, hash, ".md"));
    }
  }
  return results.join("\n");
}
