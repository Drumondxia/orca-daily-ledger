import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export type SqlParam = string | number
type SqliteModule = typeof import('node:sqlite')

let cachedSqliteModule: Promise<SqliteModule | null> | undefined

function loadNodeSqlite(): Promise<SqliteModule | null> {
  return (cachedSqliteModule ??= import('node:sqlite').catch(() => null))
}

function interpolateSql(query: string, params: readonly SqlParam[]): string {
  if (!params.length) return query
  let idx = 0
  let out = ''
  let inQuote = false
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]
    if (inQuote) {
      out += ch
      if (ch === "'") {
        if (query[i + 1] === "'") {
          out += "'"
          i++
        } else {
          inQuote = false
        }
      }
      continue
    }
    if (ch === "'") {
      inQuote = true
      out += ch
      continue
    }
    if (ch === '?') {
      if (idx >= params.length) throw new Error('sqlite param count mismatch')
      const val = params[idx++]
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) throw new Error('invalid numeric sql param')
        out += String(val)
      } else if (typeof val === 'string' && !val.includes('\0')) {
        out += `'${val.replaceAll("'", "''")}'`
      } else {
        throw new Error('invalid string sql param')
      }
      continue
    }
    out += ch
  }
  if (inQuote || idx !== params.length) throw new Error('sqlite param interpolation failed')
  return out
}

function queryViaCli<T>(dbPath: string, query: string, params: readonly SqlParam[]): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const sql = interpolateSql(query, params)
    execFile(
      '/usr/bin/sqlite3',
      ['-init', '/dev/null', '-readonly', '-json', '-cmd', '.timeout 1500', dbPath, sql],
      { timeout: 8000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err)
        const trimmed = stdout.trim()
        if (!trimmed) return resolve([])
        try {
          const parsed = JSON.parse(trimmed)
          resolve(Array.isArray(parsed) ? (parsed as T[]) : [])
        } catch (parseErr) {
          reject(parseErr)
        }
      }
    )
  })
}

export type ReadOnlyQuerySpec = {
  sql: string
  params?: readonly SqlParam[]
}

/**
 * Execute one or more strictly read-only SQLite SELECT queries against a local database.
 * Uses SQLite read-only mode (`mode=ro` / `readOnly: true`) with busy timeout and WAL tolerance,
 * never creating, modifying, or holding locks on Orca's native databases.
 */
export async function queryReadOnlyBatch<T extends readonly Record<string, unknown>[][]>(
  dbPath: string,
  queries: readonly ReadOnlyQuerySpec[],
  timeoutMs = 1500
): Promise<T> {
  if (!dbPath || !existsSync(dbPath)) {
    throw new Error(`database not found: ${dbPath}`)
  }

  const sqlite = await loadNodeSqlite()
  if (sqlite?.DatabaseSync) {
    // Open strictly read-only with URI mode=ro + readOnly flag + busy timeout for WAL safety.
    const fileUrl = `${pathToFileURL(dbPath).href}?mode=ro`
    let db: InstanceType<SqliteModule['DatabaseSync']> | undefined
    try {
      try {
        db = new sqlite.DatabaseSync(fileUrl, { readOnly: true, timeout: timeoutMs })
      } catch {
        // Fallback to plain path with readOnly: true if URI handling differs on a runtime.
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs })
      }
      const results: Record<string, unknown>[][] = []
      for (const spec of queries) {
        const stmt = db.prepare(spec.sql)
        const rows = stmt.all(...(spec.params ?? []))
        results.push(rows.map((r) => ({ ...(r as Record<string, unknown>) })))
      }
      return results as unknown as T
    } finally {
      try {
        db?.close()
      } catch {
        /* ignore close errors */
      }
    }
  }

  if (process.platform === 'win32') {
    throw new Error('node:sqlite is unavailable on this runtime')
  }

  const results: Record<string, unknown>[][] = []
  for (const spec of queries) {
    const rows = await queryViaCli<Record<string, unknown>>(dbPath, spec.sql, spec.params ?? [])
    results.push(rows)
  }
  return results as unknown as T
}
