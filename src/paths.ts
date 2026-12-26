import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'

export type PathOptions = {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
}

function envGet(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key]
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/**
 * Dynamically resolve the local Orca user-data directory across Windows, macOS, and Linux.
 * Never hardcodes any personal or machine-specific path.
 */
export function resolveOrcaDataDir(options: PathOptions = {}): string {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform

  const override = envGet(env, 'ORCA_USER_DATA_PATH')
  if (override) return override

  if (platform === 'win32') {
    const appData = envGet(env, 'APPDATA') || path.win32.join(home, 'AppData', 'Roaming')
    return path.win32.join(appData, 'orca')
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'orca')
  }
  const xdg = envGet(env, 'XDG_CONFIG_HOME') || path.posix.join(home, '.config')
  return path.posix.join(xdg, 'orca')
}

/**
 * Dynamically resolve the `~/.orca/bots` directory containing `bot.json` and `MEMORY.md`.
 */
export function resolveOrcaBotsDir(options: PathOptions = {}): string {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform

  const override = envGet(env, 'ORCA_BOTS_DIR')
  if (override) return override

  return platform === 'win32'
    ? path.win32.join(home, '.orca', 'bots')
    : path.posix.join(home, '.orca', 'bots')
}

/**
 * Dynamically discover the primary chief assistant Bot's `MEMORY.md` by scanning `botsDir/<dir>/bot.json`.
 * Prioritizes bots whose name indicates a chief/main assistant (with platform affinity on Windows/macOS and newest mtime),
 * falling back gracefully to `bot-10/MEMORY.md` when none is found.
 */
const CHIEF_ASSISTANT_NAME_RE = /首席助理|主控助理|chief\s*assistant|main\s*assistant/i

export function resolvePrimaryMemoryPath(
  botsDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const joiner = platform === 'win32' ? path.win32.join : path.posix.join
  const fallback = joiner(botsDir, 'bot-10', 'MEMORY.md')

  if (!botsDir || !existsSync(botsDir)) {
    return fallback
  }

  type Candidate = {
    dirName: string
    memPath: string
    platformScore: number
    mtimeMs: number
  }

  const chiefCandidates: Candidate[] = []
  try {
    const entries = readdirSync(botsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const botJsonPath = joiner(botsDir, entry.name, 'bot.json')
      const memPath = joiner(botsDir, entry.name, 'MEMORY.md')
      if (!existsSync(botJsonPath) || !existsSync(memPath)) continue
      try {
        const parsed = JSON.parse(readFileSync(botJsonPath, 'utf8')) as { name?: unknown }
        const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
        if (!name || !CHIEF_ASSISTANT_NAME_RE.test(name)) continue
        let platformScore = 0
        if (platform === 'win32') {
          if (/\bwin\b|windows/i.test(name)) platformScore = 2
          else if (!/\bmac\b|macos/i.test(name)) platformScore = 1
        } else if (platform === 'darwin') {
          if (/\bmac\b|macos/i.test(name)) platformScore = 2
          else if (!/\bwin\b|windows/i.test(name)) platformScore = 1
        } else {
          platformScore = 1
        }
        let mtimeMs = 0
        try {
          mtimeMs = statSync(memPath).mtimeMs
        } catch {
          mtimeMs = 0
        }
        chiefCandidates.push({ dirName: entry.name, memPath, platformScore, mtimeMs })
      } catch {
        /* Skip malformed bot.json */
      }
    }
  } catch {
    return fallback
  }

  if (chiefCandidates.length > 0) {
    chiefCandidates.sort(
      (a, b) =>
        b.platformScore - a.platformScore ||
        b.mtimeMs - a.mtimeMs ||
        a.dirName.localeCompare(b.dirName)
    )
    return chiefCandidates[0].memPath
  }

  return fallback
}

export type LocalDataPaths = {
  orcaDataDir: string
  sessionDbPath: string
  itemsDbPath: string
  orchestrationDbPath: string
  botsDir: string
  primaryMemoryPath: string
}

export function resolveLocalDataPaths(options: PathOptions = {}): LocalDataPaths {
  const orcaDataDir = resolveOrcaDataDir(options)
  const botsDir = resolveOrcaBotsDir(options)
  const platform = options.platform ?? process.platform
  const joiner = platform === 'win32' ? path.win32.join : path.posix.join

  return {
    orcaDataDir,
    sessionDbPath: joiner(orcaDataDir, 'agent-session-domain.db'),
    itemsDbPath: joiner(orcaDataDir, 'bot-items.sqlite'),
    orchestrationDbPath: joiner(orcaDataDir, 'orchestration.db'),
    botsDir,
    primaryMemoryPath: resolvePrimaryMemoryPath(botsDir, platform)
  }
}
