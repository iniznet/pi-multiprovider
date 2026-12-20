import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, type Model, type Provider } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { afterAll, describe, expect, it, vi } from 'vitest'

const previousAgentDir = process.env.PI_CODING_AGENT_DIR
const agentDir = mkdtempSync(join(tmpdir(), 'pi-multiprovider-switch-compact-'))
process.env.PI_CODING_AGENT_DIR = agentDir
const { MultiAuthStore } = await import('../src/index.ts')
const { default: multiprovider } = await import('../extensions/multiprovider.ts')

const model: Model<'probe-api'> = {
  id: 'probe-model',
  name: 'Probe Model',
  api: 'probe-api',
  provider: 'example',
  baseUrl: 'https://example.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 100,
}

const store = new MultiAuthStore()
await store.addAccount('example', {
  label: 'Work', credential: { type: 'api_key', key: 'k-work' },
  pool: { policy: 'priority', includeUpstream: false, affinity: true },
})
await store.addAccount('example', {
  label: 'Personal', credential: { type: 'api_key', key: 'k-personal' },
})

afterAll(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  rmSync(agentDir, { recursive: true, force: true })
})

interface Harness {
  ctx: ExtensionContext & { model?: Model<'probe-api'> }
  compact: ReturnType<typeof vi.fn>
  notifications: string[]
  start(): Promise<void>
  switchAccount(args: string): Promise<void>
}

async function launch({ tokens = 300_000 }: { tokens?: number | null } = {}): Promise<Harness> {
  const notifications: string[] = []
  const compact = vi.fn()
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<void> | void)[]>()
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
  const registry = new Map<string, Provider<'probe-api'>>()
  const bus = new Map<string, Set<(value: unknown) => void>>()
  const baseProvider = createProvider<'probe-api'>({
    id: 'example', name: 'Example', models: [model],
    auth: { apiKey: { name: 'Example key', async resolve() { return undefined } } },
    api: {
      stream() { throw new Error('not used') },
      streamSimple() { throw new Error('not used') },
    },
  }) as Provider<'probe-api'>
  registry.set('example', baseProvider)

  const ctx = {
    ui: {
      notify(message: string) { notifications.push(message) },
      async select() { return undefined },
      async input() { return undefined },
      async confirm() { return false },
      async custom() { return undefined },
    },
    mode: 'tui',
    hasUI: true,
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 'session-1', getEntries: () => [] },
    modelRegistry: {
      getProvider: (id: string) => registry.get(id),
      getAll: () => [model],
      getApiKeyAndHeaders: async () => ({ ok: true }),
    },
    model: undefined as Model<'probe-api'> | undefined,
    isIdle: () => true,
    getContextUsage: () => (tokens === null ? undefined : {
      tokens, contextWindow: 1_000_000, percent: tokens / 10_000,
    }),
    compact,
    getSystemPrompt: () => '',
  } as unknown as Harness['ctx']

  const pi = {
    events: {
      emit(name: string, value: unknown) {
        for (const callback of bus.get(name) ?? []) callback(value)
      },
      on(name: string, callback: (value: unknown) => void) {
        const listeners = bus.get(name) ?? new Set<(value: unknown) => void>()
        listeners.add(callback)
        bus.set(name, listeners)
        return () => listeners.delete(callback)
      },
    },
    on(name: string, handler: () => Promise<void> | void) {
      const list = handlers.get(name) ?? []
      list.push(handler as (event: unknown, ctx: unknown) => Promise<void> | void)
      handlers.set(name, list)
    },
    registerProvider(provider: Provider<'probe-api'>) { registry.set(provider.id, provider) },
    unregisterProvider(id: string) { registry.delete(id) },
    getAllTools: () => [],
    registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, def)
    },
    appendEntry() {},
  }
  await multiprovider(pi as unknown as ExtensionAPI)
  return {
    ctx,
    compact,
    notifications,
    async start() {
      ctx.model = model
      for (const handler of handlers.get('session_start') ?? []) {
        await handler({ type: 'session_start', reason: 'startup' }, ctx)
      }
    },
    async switchAccount(args: string) {
      const command = commands.get('switch-account')
      if (command === undefined) throw new Error('/switch-account is not registered')
      await command.handler(args, ctx)
    },
  }
}

const settle = () => new Promise(resolve => { setTimeout(resolve, 20) })

describe('switch-time compaction threshold', () => {
  it('compacts after an account-changing switch when context exceeds the default 250k threshold', async () => {
    const live = await launch({ tokens: 300_000 })
    await live.start()
    await live.switchAccount('personal')
    await vi.waitFor(() => expect(live.compact).toHaveBeenCalledTimes(1))
    expect(live.compact.mock.calls[0]?.[0]).toMatchObject({
      onComplete: expect.any(Function),
      onError: expect.any(Function),
    })
    expect(live.notifications.some(message => message.includes('Switched to Personal'))).toBe(true)
  })

  it('skips compaction at the threshold', async () => {
    const live = await launch({ tokens: 250_000 })
    await live.start()
    await live.switchAccount('personal')
    await settle()
    expect(live.compact).not.toHaveBeenCalled()
  })

  it('skips compaction when usage is unknown, the account is unchanged, or selection goes automatic', async () => {
    const unknown = await launch({ tokens: null })
    await unknown.start()
    await unknown.switchAccount('personal')
    await settle()
    expect(unknown.compact).not.toHaveBeenCalled()

    const live = await launch({ tokens: 300_000 })
    await live.start()
    await live.switchAccount('personal')
    await vi.waitFor(() => expect(live.compact).toHaveBeenCalledTimes(1))
    live.compact.mockClear()
    await live.switchAccount('personal')
    await settle()
    expect(live.compact).not.toHaveBeenCalled()
    await live.switchAccount('automatic')
    await settle()
    expect(live.compact).not.toHaveBeenCalled()
  })

  it('honours 0 as disabled', async () => {
    await store.updateSchedulerSettings({ switchCompactTokens: 0 })
    const live = await launch({ tokens: 900_000 })
    await live.start()
    await live.switchAccount('personal')
    await settle()
    expect(live.compact).not.toHaveBeenCalled()
  })
})
