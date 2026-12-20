import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync, existsSync, type Stats } from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promptToSessionTitle } from './translate/prompt.js'
import { expandHome, getAgentDir } from './pi-settings.js'

export type PiSessionListItem = {
  sessionId: string
  cwd: string
  title: string | null
  updatedAt: string | null
  sessionFile: string
}

const DEFAULT_TAIL_BYTES = 256 * 1024
const DEFAULT_HEAD_BYTES = 64 * 1024

function readSessionDirFromSettings(agentDir: string): string | null {
  const settingsPath = join(agentDir, 'settings.json')
  try {
    if (!existsSync(settingsPath)) return null
    const raw = readFileSync(settingsPath, 'utf8')
    const data = JSON.parse(raw) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null

    const sessionDir = (data as Record<string, unknown>).sessionDir
    if (typeof sessionDir !== 'string' || !sessionDir.trim()) return null

    const dir = expandHome(sessionDir)
    return isAbsolute(dir) ? dir : resolve(agentDir, dir)
  } catch {
    return null
  }
}

export function getPiSessionsDir(): string {
  const agentDir = getAgentDir()
  return readSessionDirFromSettings(agentDir) ?? join(agentDir, 'sessions')
}

function walkJsonlFiles(dir: string, out: string[]) {
  let entries: import('node:fs').Dirent[]
  try {
    // Force string names.
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }) as unknown as import('node:fs').Dirent[]
  } catch {
    return
  }

  for (const e of entries) {
    const name = typeof (e as any).name === 'string' ? (e as any).name : String((e as any).name)
    const p = join(dir, name)
    if (e.isDirectory()) walkJsonlFiles(p, out)
    else if (e.isFile() && name.endsWith('.jsonl')) out.push(p)
  }
}

function readFirstLine(path: string): string | null {
  // Avoid reading the whole file.
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n <= 0) return null
    const s = buf.subarray(0, n).toString('utf-8')
    const idx = s.indexOf('\n')
    return idx === -1 ? s.trim() : s.slice(0, idx).trim()
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function readTail(path: string, tailBytes = DEFAULT_TAIL_BYTES): string {
  const st = statSync(path)
  const start = Math.max(0, st.size - tailBytes)
  const len = st.size - start

  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(len)
    const n = readSync(fd, buf, 0, buf.length, start)
    return buf.subarray(0, n).toString('utf-8')
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function parseSessionHeader(firstLine: string): { sessionId: string; cwd: string } | null {
  try {
    const obj = JSON.parse(firstLine) as any
    if (obj?.type !== 'session') return null
    const sessionId = typeof obj?.id === 'string' ? obj.id : null
    const cwd = typeof obj?.cwd === 'string' ? obj.cwd : null
    if (!sessionId || !cwd) return null
    return { sessionId, cwd }
  } catch {
    return null
  }
}

function parseSessionInfoName(line: string): string | null {
  if (!line.includes('"session_info"')) return null
  try {
    const obj = JSON.parse(line.trim()) as any
    return obj?.type === 'session_info' && typeof obj?.name === 'string' ? obj.name.trim() : null
  } catch {
    return null
  }
}

function pickTitleFromTail(tail: string): string | null {
  // Try to find the *latest* session_info entry (stores the user-provided name).
  const lines = tail.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const name = parseSessionInfoName(lines[i])
    if (name !== null) return name
  }
  return null
}

function scanLines(path: string, visit: (line: string) => boolean): void {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES)
    const decoder = new StringDecoder('utf8')
    let leftover = ''
    let offset = 0
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, offset)
      if (n <= 0) break
      offset += n
      const lines = (leftover + decoder.write(buf.subarray(0, n))).split(/\r?\n/)
      leftover = lines.pop() ?? ''
      for (const line of lines) if (visit(line)) return
    }
    visit(leftover + decoder.end())
  } finally {
    try {
      closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function scanSessionInfoNameFromFile(path: string): string | null {
  // Fallback when the session_info entry is older than our tail window.
  let lastName: string | null = null
  scanLines(path, line => {
    lastName = parseSessionInfoName(line) ?? lastName
    return false
  })
  return lastName
}

function pickUpdatedAtFromTail(tail: string): string | null {
  // pi's `/resume` effectively orders sessions by last *message* activity.
  // We scan backwards and pick the timestamp of the most recent entry with type === "message".
  const lines = tail.split(/\r?\n/)

  // 1) Prefer the most recent message entry.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      if (obj?.type !== 'message') continue
      const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null
      if (!ts) continue
      const d = new Date(ts)
      if (Number.isFinite(d.getTime())) return d.toISOString()
    } catch {
      // ignore
    }
  }

  // 2) Fallback: any valid timestamp (covers sessions that somehow have no messages).
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line) as any
      const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null
      if (!ts) continue
      const d = new Date(ts)
      if (Number.isFinite(d.getTime())) return d.toISOString()
    } catch {
      // ignore
    }
  }

  return null
}

function titleFromUserMessage(line: string): string | null {
  try {
    const obj = JSON.parse(line.trim()) as any
    if (obj?.type !== 'message' || obj?.message?.role !== 'user') return null
    const content = obj?.message?.content
    if (typeof content === 'string') return promptToSessionTitle([{ type: 'text', text: content }])
    if (!Array.isArray(content)) return null
    return promptToSessionTitle(
      content.filter(
        (block: unknown): block is { type: 'text'; text: string } =>
          typeof block === 'object' &&
          block !== null &&
          'type' in block &&
          block.type === 'text' &&
          'text' in block &&
          typeof block.text === 'string'
      )
    )
  } catch {
    return null
  }
}

function pickFallbackTitleFromHead(path: string): string | null {
  // Fallback to first user message; stop reading as soon as it is found.
  let title: string | null = null
  let count = 0
  scanLines(path, line => {
    if (!line.trim()) return false
    if (++count > 2000) return true
    title = titleFromUserMessage(line) || null
    return title !== null
  })
  return title
}

/** Throws on I/O errors so the session list does not cache a failed read. */
function readTitle(path: string, tail: string): string | null {
  const name = pickTitleFromTail(tail) ?? scanSessionInfoNameFromFile(path)
  return name || pickFallbackTitleFromHead(path)
}

export function readPiSessionTitle(path: string): string | null {
  try {
    return readTitle(path, readTail(path))
  } catch {
    return null
  }
}

type SessionHeader = { sessionId: string; cwd: string }

/**
 * What the list knows about one session file, read lazily in increasing cost:
 * the header (first line) on every scan of a new or changed file, `updatedAt`
 * (the tail) only for sessions in the requested cwd, and `title` (possibly the
 * whole file) only for sessions on the requested page. A field left undefined
 * has not been read yet. `staleTitle` is the title the previous version of the
 * file had, shown while its new title cannot be read.
 */
type CachedSession = {
  ino: number
  mtimeMs: number
  ctimeMs: number
  size: number
  mtime: string
  header: SessionHeader | null
  updatedAt?: string
  title?: string | null
  staleTitle?: string | null
}

let sessionCache = new Map<string, CachedSession>()

function isUnchanged(cached: CachedSession, st: Stats): boolean {
  return (
    cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size
  )
}

/**
 * Stats every session file and reads the header of each new or changed one.
 * A file whose header cannot be read is left out and read again next time.
 */
function scanSessions(): Array<[string, CachedSession & { header: SessionHeader }]> {
  const files: string[] = []
  walkJsonlFiles(getPiSessionsDir(), files)

  const next = new Map<string, CachedSession>()
  for (const file of files) {
    let st: Stats
    try {
      st = statSync(file)
    } catch {
      continue
    }

    const hit = sessionCache.get(file)
    if (hit && isUnchanged(hit, st)) {
      next.set(file, hit)
      continue
    }

    let header: SessionHeader | null
    try {
      const first = readFirstLine(file)
      header = first ? parseSessionHeader(first) : null
    } catch {
      continue
    }
    next.set(file, {
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      mtime: st.mtime.toISOString(),
      header,
      staleTitle: hit?.title ?? hit?.staleTitle
    })
  }
  sessionCache = next

  return [...next].filter(
    (entry): entry is [string, CachedSession & { header: SessionHeader }] => entry[1].header !== null
  )
}

/**
 * Reads the tail for `updatedAt` and, when `withTitle` is set, the title.
 * Returns false when the file could not be read; nothing is cached then, so
 * the next list retries it.
 */
function readDetails(file: string, entry: CachedSession, withTitle: boolean): boolean {
  try {
    const tail = readTail(file)
    entry.updatedAt ??= pickUpdatedAtFromTail(tail) ?? entry.mtime
    if (withTitle && entry.title === undefined) entry.title = readTitle(file, tail)
    return true
  } catch {
    return false
  }
}

function toItem(file: string, entry: CachedSession & { header: SessionHeader }): PiSessionListItem {
  return {
    sessionId: entry.header.sessionId,
    cwd: entry.header.cwd,
    title: entry.title !== undefined ? entry.title : (entry.staleTitle ?? null),
    updatedAt: entry.updatedAt ?? entry.mtime,
    sessionFile: file
  }
}

export type PiSessionPage = { sessions: PiSessionListItem[]; total: number }

/**
 * One page of sessions, most recent first, optionally only those started in
 * `cwd`. Sessions outside `cwd` cost one header read, and titles are read only
 * for the returned page, so a fresh process can answer a page quickly even
 * when the store holds gigabytes of other projects' history.
 */
export function listPiSessionPage(params: { cwd?: string; start: number; size: number }): PiSessionPage {
  const unreadable = new Set<string>()
  const matching = scanSessions().filter(([, entry]) => params.cwd === undefined || entry.header.cwd === params.cwd)
  for (const [file, entry] of matching) {
    if (entry.updatedAt === undefined && !readDetails(file, entry, false)) unreadable.add(file)
  }

  const sorted = matching
    .map(([file, entry]) => ({ file, entry, updatedAt: entry.updatedAt ?? entry.mtime }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const page = sorted.slice(params.start, params.start + params.size)
  for (const { file, entry } of page) {
    if (!unreadable.has(file) && entry.title === undefined) readDetails(file, entry, true)
  }
  return { sessions: page.map(({ file, entry }) => toItem(file, entry)), total: sorted.length }
}

/** Every session with its title, most recent first. */
export function listPiSessions(): PiSessionListItem[] {
  return listPiSessionPage({ start: 0, size: Number.POSITIVE_INFINITY }).sessions
}

/** Where a session lives, from headers alone. */
export function findPiSession(sessionId: string): { sessionId: string; cwd: string; sessionFile: string } | null {
  const found = scanSessions().find(([, entry]) => entry.header.sessionId === sessionId)
  return found ? { sessionId, cwd: found[1].header.cwd, sessionFile: found[0] } : null
}

export function findPiSessionFile(sessionId: string): string | null {
  return findPiSession(sessionId)?.sessionFile ?? null
}
