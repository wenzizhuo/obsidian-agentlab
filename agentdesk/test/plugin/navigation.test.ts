import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { TFile } from "obsidian"
import { cardFile, vaultRoot } from "../../src/plugin/navigation.js"

test("only the rendered vault may bind to the sibling card store", t => {
  const root = mkdtempSync(join(tmpdir(), "desk-nav-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const path of ["vault", "AgentDesk", ".desk/cards"]) mkdirSync(join(root, path), { recursive: true })
  assert.equal(vaultRoot(join(root, "vault")), root)
  assert.throws(() => vaultRoot(join(root, "AgentDesk")), /路径/)
})

test("navigation requires a populated indexed file and never creates one", () => {
  const file = { stat: { size: 32959 } } as TFile
  const vault = { getFileByPath: (path: string) => path === "cards/57d5159e.md" ? file : null }
  assert.equal(cardFile(vault, "57d5159e"), file)
  assert.throws(() => cardFile(vault, "91382fda"), /未索引/)
  file.stat.size = 0
  assert.throws(() => cardFile(vault, "57d5159e"), /为空/)
})
