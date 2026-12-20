import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listPiSessionPage } from '../../src/acp/pi-sessions.js'

function writeSession(dir: string, id: string, cwd: string, minute: number): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  const ts = `2026-02-11T00:${String(minute).padStart(2, '0')}:00.000Z`
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: ts, cwd }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: ts, message: { role: 'user', content: `Prompt ${id}` } })
    ].join('\n') + '\n'
  )
  return file
}

test('listPiSessionPage reads only headers outside cwd, and titles only for the returned page', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-acp-test-'))
  const project = join(root, 'sessions', '--tmp-project--')
  const [a, b] = ['a', 'b', 'c'].map((id, i) => writeSession(project, id, '/tmp/project', i))
  const other = writeSession(join(root, 'sessions', '--tmp-other--'), 'x', '/tmp/other', 9)

  const opens = new Map<string, number>()
  const originalOpenSync = fs.openSync
  ;(fs as any).openSync = (path: fs.PathLike, ...rest: any[]) => {
    opens.set(String(path), (opens.get(String(path)) ?? 0) + 1)
    return (originalOpenSync as any)(path, ...rest)
  }
  syncBuiltinESMExports()

  const oldEnv = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root

  try {
    const page = listPiSessionPage({ cwd: '/tmp/project', start: 0, size: 1 })
    assert.deepEqual(
      page.sessions.map(s => [s.sessionId, s.title]),
      [['c', 'Prompt c']]
    )
    assert.equal(page.total, 3)
    // Another project's session: header only.
    assert.equal(opens.get(other), 1)
    // Sessions in cwd but off the page: header and tail, no title scan.
    assert.equal(opens.get(a), 2)
    assert.equal(opens.get(b), 2)
  } finally {
    ;(fs as any).openSync = originalOpenSync
    syncBuiltinESMExports()
    if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldEnv
    rmSync(root, { recursive: true, force: true })
  }
})
