import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, type Model, type Provider } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { afterAll, describe, expect, it } from 'vitest'

const previousAgentDir = process.env.PI_CODING_AGENT_DIR
const agentDir = mkdtempSync(join(tmpdir(), 'pi-multiprovider-vrename-'))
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

const baseProvider = createProvider<'probe-api'>({
  id: 'example', name: 'Example', models: [model],
  auth: { apiKey: { name: 'Example key', async resolve() { return undefined } } },
  api: {
    stream() { throw new Error('not used') },
    streamSimple() { throw new Error('not used') },
  },
}) as Provider<'probe-api'>

const store = new MultiAuthStore()
await store.saveVirtualProvider({
  id: 'jasedi',
  label: 'Jasedi',
  strategy: 'round-robin',
  models: [{ id: 'model-a', backends: [{ providerId: 'example', modelId: 'probe-model' }] }],
})
await store.recordSessionAttachment('jasedi::model-a', 'session-1',
  { accountId: 'example::probe-model', label: 'Example · probe-model', explicit: true })

afterAll(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  rmSync(agentDir, { recursive: true, force: true })
})

interface Harness {
  ctx: ExtensionContext
  registry: Map<string, Provider<'probe-api'>>
  notifications: string[]
  start(): Promise<void>
  runVprovider(): Promise<void>
}

async function launch(outcome: unknown): Promise<Harness> {
  const notifications: string[] = []
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<void> | void)[]>()
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
  const registry = new Map<string, Provider<'probe-api'>>([['example', baseProvider]])
  const bus = new Map<string, Set<(value: unknown) => void>>()
  const ctx = {
    ui: {
      notify(message: string) { notifications.push(message) },
      async select() { return undefined },
      async input() { return undefined },
      async confirm() { return false },
      async custom() { return outcome },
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
    getContextUsage: () => undefined,
    compact() {},
    getSystemPrompt: () => '',
  } as unknown as ExtensionContext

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
    registry,
    notifications,
    async start() {
      ;(ctx as ExtensionContext & { model?: Model<'probe-api'> }).model = model
      for (const handler of handlers.get('session_start') ?? []) {
        await handler({ type: 'session_start', reason: 'startup' }, ctx)
      }
    },
    async runVprovider() {
      const command = commands.get('vprovider')
      if (command === undefined) throw new Error('/vprovider is not registered')
      await command.handler('', ctx)
    },
  }
}

describe('/vprovider provider id rename', () => {
  it('renames store config, moves attachments, and registers only the new provider id', async () => {
    const live = await launch({
      kind: 'saved',
      previousId: 'jasedi',
      draft: {
        id: 'jasedi-ai',
        label: 'Jasedi AI',
        strategy: 'round-robin',
        models: [{ id: 'model-a', backends: [{ providerId: 'example', modelId: 'probe-model' }] }],
      },
    })
    await live.start()
    await live.runVprovider()
    const reread = new MultiAuthStore()
    expect(await reread.getVirtualProvider('jasedi')).toBeUndefined()
    expect((await reread.getVirtualProvider('jasedi-ai'))?.label).toBe('Jasedi AI')
    const attachments = await reread.listSessionAttachments()
    expect(attachments.find(entry => entry.poolId === 'jasedi-ai::model-a' && entry.key === 'session-1'))
      .toMatchObject({ accountId: 'example::probe-model' })
    expect(attachments.some(entry => entry.poolId.startsWith('jasedi::'))).toBe(false)
    expect(live.registry.has('jasedi')).toBe(false)
    expect(live.registry.has('jasedi-ai')).toBe(true)
    expect(live.registry.get('jasedi-ai')?.getModels().map(item => item.id)).toContain('model-a')
    expect(live.notifications.some(message =>
      message.includes('Renamed virtual provider "jasedi" to "jasedi-ai"'))).toBe(true)
  })
})
