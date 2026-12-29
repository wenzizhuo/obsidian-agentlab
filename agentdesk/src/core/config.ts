import { existsSync, readFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { writeFileAtomic } from "./store.js"
import type { Actor } from "./types.js"

export interface MachineConfig {
  dataDir?: string
  publicUrl?: string
  mcpToken?: string
  oauth?: unknown
  defaultActor?: Actor
  [key: string]: unknown
}
const configPath = () => join(homedir(), ".agentdesk.json")

export function readMachineConfig(): MachineConfig {
  const path = configPath()
  if (!existsSync(path)) return {}
  const config = JSON.parse(readFileSync(path, "utf8"))
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Invalid machine configuration: " + path)
  }
  return config
}

export function writeMachineConfig(patch: MachineConfig) {
  mkdirSync(homedir(), { recursive: true })
  writeFileAtomic(configPath(), JSON.stringify({ ...readMachineConfig(), ...patch }, null, 2) + "\n")
}

export function resolveDataDir(cliHome?: string): string {
  const dir = cliHome?.trim() || process.env.AGENTDESK_HOME?.trim() || readMachineConfig().dataDir?.trim()
  if (!dir) throw new Error("Set --home, AGENTDESK_HOME or dataDir in ~/.agentdesk.json")
  return resolve(dir)
}

export function toolHubScript(config = readMachineConfig()): string {
  return process.env.AGENTDESK_TOOLHUB_SCRIPT?.trim() ||
    (typeof config.toolHubScript === "string" ? config.toolHubScript.trim() : "")
}

// Use an argument vector, never a shell command or a path supplied by a vault.
export function quotaCommand(config = readMachineConfig()): string[] | undefined {
  const args = config.quotaCommand
  if (!Array.isArray(args) || !args.length || !args.every(arg => typeof arg === "string") ||
      !args[0].trim()) return undefined
  return args
}
