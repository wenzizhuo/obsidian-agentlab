import { existsSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Vault } from "obsidian"

export function vaultRoot(base: string) {
  const root = resolve(base, "..")
  const expected = join(root, "vault")
  if (!existsSync(join(root, ".desk", "cards")) || !existsSync(expected) ||
      realpathSync.native(base) !== realpathSync.native(expected)) {
    throw new Error("AgentDesk 库路径不匹配，请打开数据目录下的 vault 文件夹：" + expected)
  }
  return root
}

export function cardFile(vault: Pick<Vault, "getFileByPath">, id: string) {
  const file = vault.getFileByPath("cards/" + id + ".md")
  if (!file?.stat.size) throw new Error("卡片 " + id + " 未索引或为空，请稍后重试或运行 desk rebuild")
  return file
}
