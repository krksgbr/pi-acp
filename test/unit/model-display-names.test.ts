import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { PiAcpAgent } from '../../src/acp/agent.js'
import { FakeAgentSideConnection, asAgentConn } from '../helpers/fakes.js'

class FakeSessions {
  constructor(private readonly session: any) {}

  async create() {
    return this.session
  }

  maybeGet(sessionId: string) {
    return sessionId === this.session.sessionId ? this.session : undefined
  }

  get(sessionId: string) {
    if (sessionId !== this.session.sessionId) throw new Error(`Unknown sessionId: ${sessionId}`)
    return this.session
  }
}

async function advertisedModels(models: any[], current: { provider: string; id: string }, cwd = process.cwd()) {
  const realSetTimeout = globalThis.setTimeout
  ;(globalThis as any).setTimeout = () => 0 as any
  try {
    const conn = new FakeAgentSideConnection()
    const session = {
      sessionId: 's1',
      cwd,
      proc: {
        async getAvailableThinkingLevels() {
          return ['off', 'low', 'medium', 'high']
        },
        async getAvailableModels() {
          return { models }
        },
        async getState() {
          return { thinkingLevel: 'medium', model: current }
        }
      },
      setStartupInfo() {},
      sendStartupInfoIfPending() {}
    }
    const agent = new PiAcpAgent(asAgentConn(conn), {} as any)
    ;(agent as any).sessions = new FakeSessions(session) as any
    const result = await agent.newSession({ cwd, mcpServers: [] } as any)
    const option = result.configOptions?.find(o => o.id === 'model') as any
    return { models: result.models!, options: option.options as { value: string; name: string }[] }
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
  }
}

// Some ACP clients (JetBrains IDEs) reject the whole model selector when any item's
// display name is blank or identical to its value, or when the current model is not listed.
test('model display names never equal their ids', async () => {
  const { options } = await advertisedModels(
    [
      { provider: 'centralgui', id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
      { provider: 'centralgui', id: 'no-name' },
      { provider: 'centralgui', id: 'blank-name', name: '   ' },
      { provider: 'anthropic', id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }
    ],
    { provider: 'anthropic', id: 'claude-sonnet-5-5' }
  )

  assert.deepEqual(options, [
    { value: 'centralgui/deepseek-v4.1-flash', name: 'deepseek-v4.1-flash (centralgui)', description: null },
    { value: 'centralgui/no-name', name: 'no-name (centralgui)', description: null },
    { value: 'centralgui/blank-name', name: 'blank-name (centralgui)', description: null },
    { value: 'anthropic/claude-sonnet-5-5', name: 'anthropic/Claude Sonnet 5.5', description: null }
  ])
  for (const o of options) {
    assert.notEqual(o.name.trim(), '')
    assert.notEqual(o.name, o.value)
  }
})

test('current model is always among the advertised models', async () => {
  const { models, options } = await advertisedModels([{ provider: 'test', id: 'alpha', name: 'Alpha' }], {
    provider: 'router',
    id: 'auto'
  })

  assert.equal(models.currentModelId, 'router/auto')
  assert.deepEqual(
    options.map(o => o.value),
    ['test/alpha', 'router/auto']
  )
  assert.ok(options.every(o => o.name !== o.value))
})

test('both selectors follow enabledModels in the session folder, retaining the current model', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'project-'))
  const globalDir = join(cwd, 'agent')
  const previous = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(cwd, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = globalDir
  const projectDir = join(cwd, '.pi')
  const catalog = ['a', 'b', 'c', 'd', 'local:latest', 'big[1m]'].map(id => ({ provider: 'test', id }))
  async function check(dir: string, enabledModels: string[], expected: string[]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabledModels }))
    const { models, options } = await advertisedModels(catalog, catalog[1], cwd)
    assert.equal(models.currentModelId, 'test/b')
    assert.deepEqual(
      models.availableModels.map(m => m.modelId),
      expected
    )
    assert.deepEqual(
      options.map(o => o.value),
      expected
    )
  }
  await check(globalDir, ['test/d', 'test/missing', 'test/a', 'test/d'], ['test/d', 'test/a', 'test/b'])
  await check(projectDir, ['test/c', 'test/b'], ['test/c', 'test/b'])
  await check(projectDir, ['test/local:latest', 'test/big[1m]'], ['test/local:latest', 'test/big[1m]', 'test/b'])
  const all = catalog.map(m => `test/${m.id}`)
  await check(projectDir, ['test/a', 'test/*'], all)
  await check(projectDir, [], all)
})
