import {
  createAssistantMessageEventStream,
  createProvider,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type AuthContext,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type StopReason,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import {
  captureVirtualModelTemplate,
  createVirtualIntegrations,
  createVirtualProvider,
  healVirtualTemplates,
  virtualBackendAccountId,
  type FailoverInfo,
  MultiProviderService,
  virtualSchedulerId,
  type VirtualProviderConfig,
  type VirtualProviderDependencies,
  type VirtualServedInfo,
} from '../src/index.ts'
import type { ProviderHeaders } from '@earendil-works/pi-ai'

// pi-ai attaches transformHeaders via ModelsRequestTransforms at the runtime
// boundary; the test backend handlers observe the merged options object.
type CapturedOptions = SimpleStreamOptions & {
  transformHeaders?: (headers: ProviderHeaders) => ProviderHeaders | Promise<ProviderHeaders>
}

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const modelA: Model<'test-api'> = {
  id: 'model-a',
  name: 'Model A',
  api: 'test-api',
  provider: 'prov-a',
  baseUrl: 'https://a.invalid',
  reasoning: false,
  thinkingLevelMap: { high: 'high-effort', off: null },
  input: ['text'],
  cost: zeroCost,
  contextWindow: 1_000,
  maxTokens: 100,
}

const modelB: Model<'test-api'> = {
  ...modelA,
  id: 'model-b',
  name: 'Model B',
  provider: 'prov-b',
  baseUrl: 'https://b.invalid',
}

const config: VirtualProviderConfig = {
  id: 'pooled',
  label: 'Pooled',
  models: [{
    id: 'ultra',
    backends: [
      { providerId: 'prov-a', modelId: 'model-a' },
      { providerId: 'prov-b', modelId: 'model-b' },
    ],
  }],
}

const context: TranscriptContext = normalizeContext({ messages: [] })

const authContext: AuthContext = {
  async env() {
    return undefined
  },
  async fileExists() {
    return false
  },
}

function message(
  stopReason: StopReason,
  options: { text?: string; errorMessage?: string } = {},
): AssistantMessage {
  return {
    role: 'assistant',
    content: options.text === undefined ? [] : [{ type: 'text', text: options.text }],
    api: 'test-api',
    provider: 'prov-a',
    model: 'model-a',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(options.errorMessage === undefined ? {} : { errorMessage: options.errorMessage }),
    timestamp: Date.now(),
  }
}

function finishWithText(stream: AssistantMessageEventStream, text: string): void {
  const done = message('stop', { text })
  stream.push({ type: 'text_start', contentIndex: 0, partial: done })
  stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: done })
  stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: done })
  stream.push({ type: 'done', reason: 'stop', message: done })
  stream.end(done)
}

function finishWithError(stream: AssistantMessageEventStream, errorMessage: string): void {
  const failed = message('error', { errorMessage })
  stream.push({ type: 'error', reason: 'error', error: failed })
  stream.end(failed)
}

function okStream(text: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  finishWithText(stream, text)
  return stream
}

function errorStream(errorMessage: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  finishWithError(stream, errorMessage)
  return stream
}

type Handler = (
  model: Model<'test-api'>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream

interface Attempt {
  provider: string
  model: string
  apiKey?: string
  baseUrl?: string
}

function backend(id: string, model: Model<'test-api'>, handler: Handler): Provider<Api> {
  return createProvider<'test-api'>({
    id,
    name: id.toUpperCase(),
    auth: {
      apiKey: {
        name: 'key',
        async resolve() {
          return { auth: { apiKey: 'ambient-' + id }, source: 'test' }
        },
      },
    },
    models: [model],
    api: {
      stream: (receivedModel, _context, options) => handler(receivedModel as Model<'test-api'>, _context, options),
      streamSimple: (receivedModel, _context, options) => handler(receivedModel as Model<'test-api'>, _context, options),
    },
  })
}

function harness(
  handlers: { a: Handler; b: Handler },
  overrides: {
    missingProviders?: string[]
    isBackendConfigured?: (providerId: string) => boolean
    affinityKey?: string
    affinityKeyFn?: () => string
  } = {},
  options: {
    errorsBeforeSwitch?: number
    onFailover?: VirtualProviderDependencies['onFailover']
    deps?: Partial<VirtualProviderDependencies>
    now?: () => number
  } = {},
) {
  const attempts: Attempt[] = []
  const providers = new Map<string, Provider<Api>>([
    ['prov-a', backend('prov-a', modelA, (receivedModel, requestContext, options) => {
      const model = receivedModel as Model<'test-api'>
      attempts.push({
        provider: 'prov-a',
        model: model.id,
        ...(options?.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        baseUrl: model.baseUrl,
      })
      return handlers.a(model, requestContext, options)
    })],
    ['prov-b', backend('prov-b', modelB, (receivedModel, requestContext, options) => {
      const model = receivedModel as Model<'test-api'>
      attempts.push({
        provider: 'prov-b',
        model: model.id,
        ...(options?.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        baseUrl: model.baseUrl,
      })
      return handlers.b(model as Model<'test-api'>, requestContext, options)
    })],
  ])
  const service = new MultiProviderService({
    randomInt: () => 0,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.errorsBeforeSwitch === undefined ? {} : { errorsBeforeSwitch: options.errorsBeforeSwitch }),
  })
  for (const integration of createVirtualIntegrations(config)) {
    service.registerProvider(integration)
  }
  const deps: VirtualProviderDependencies = {
    ...(options.deps ?? {}),
    service,
    config,
    ...(options.onFailover === undefined ? {} : { onFailover: options.onFailover }),
    getAffinityKey: () =>
      overrides.affinityKeyFn?.() ?? overrides.affinityKey ?? 'session-1',
    getBackingProvider: providerId =>
      overrides.missingProviders?.includes(providerId) ? undefined : providers.get(providerId),
    resolveAmbientAuth: async providerId => ({ ok: true, apiKey: 'ambient-' + providerId }),
    isBackendConfigured: overrides.isBackendConfigured ?? (() => true),
  }
  const virtual = createVirtualProvider(deps)
  return { service, virtual, attempts, deps }
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe('affinity scope', () => {
  const served = { a: () => okStream('a'), b: () => okStream('b') }
  const providersOf = (attempts: Attempt[]) => attempts.map(attempt => attempt.provider)

  it('scopes stickiness to the requesting session when the caller declares one', async () => {
    // pi core carries the requesting session's id on the stream options, so a
    // host running nested AgentSessions (pi-fabric, a workflow runner) pins per
    // agent instead of every caller inheriting one host-session backend.
    const { virtual, attempts } = harness(served)
    const model = virtual.getModels()[0]!
    await collect(virtual.stream(model, context, { sessionId: 'agent-1' }))
    await collect(virtual.stream(model, context, { sessionId: 'agent-1' }))
    await collect(virtual.stream(model, context, { sessionId: 'agent-2' }))
    expect(providersOf(attempts)).toEqual(['prov-a', 'prov-a', 'prov-b'])
  })

  it('falls back to the host session identity when the caller declares none', async () => {
    const { virtual, attempts } = harness(served, { affinityKey: 'host-1' })
    const model = virtual.getModels()[0]!
    await collect(virtual.stream(model, context, { sessionId: '   ' }))
    await collect(virtual.stream(model, context, undefined))
    expect(providersOf(attempts)).toEqual(['prov-a', 'prov-a'])
  })

  it('rotates by policy rather than sharing one bucket with no identity at all', async () => {
    // An empty host key used to be a valid affinity key: every identity-less
    // caller would collide on it and inherit whichever backend came first.
    const { virtual, attempts } = harness(served, { affinityKey: '' })
    const model = virtual.getModels()[0]!
    await collect(virtual.stream(model, context, undefined))
    await collect(virtual.stream(model, context, undefined))
    expect(providersOf(attempts)).toEqual(['prov-a', 'prov-b'])
  })

  it('spreads across backends when the pool disables session affinity', async () => {
    const { virtual, service, attempts } = harness(served)
    const model = virtual.getModels()[0]!
    await service.updatePool(virtualSchedulerId('pooled', 'ultra'), { affinity: false })
    await collect(virtual.stream(model, context, { sessionId: 'agent-1' }))
    await collect(virtual.stream(model, context, { sessionId: 'agent-1' }))
    expect(providersOf(attempts)).toEqual(['prov-a', 'prov-b'])
  })

  it('keeps an explicit account pin authoritative with affinity disabled', async () => {
    const { virtual, service, attempts } = harness(served)
    const model = virtual.getModels()[0]!
    const schedulerId = virtualSchedulerId('pooled', 'ultra')
    await service.updatePool(schedulerId, { affinity: false })
    await service.pinAccount(
      schedulerId,
      'agent-1',
      virtualBackendAccountId({ providerId: 'prov-b', modelId: 'model-b' }),
    )
    await collect(virtual.stream(model, context, { sessionId: 'agent-1' }))
    await collect(virtual.stream(model, context, { sessionId: 'agent-1' }))
    expect(providersOf(attempts)).toEqual(['prov-b', 'prov-b'])
  })
})

describe('virtual providers', () => {
  it('registers one unbiased scheduler per virtual model', async () => {
    const service = new MultiProviderService()
    for (const integration of createVirtualIntegrations(config)) {
      service.registerProvider(integration)
    }
    const snapshot = await service.snapshot()
    expect(snapshot.providers).toHaveLength(1)
    expect(snapshot.providers[0]?.id).toBe(virtualSchedulerId('pooled', 'ultra'))
    expect(snapshot.providers[0]?.firstAccountBias).toBe(false)
    expect(snapshot.providers[0]?.accounts.map(account => account.id))
      .toEqual(['prov-a::model-a', 'prov-b::model-b'])
  })

  it('groups backends by provider and carries their concurrency caps', async () => {
    const service = new MultiProviderService({ randomInt: () => 0 })
    const grouped: VirtualProviderConfig = {
      id: 'pooled',
      label: 'Pooled',
      providerStrategy: 'round-robin',
      models: [{
        id: 'ultra',
        backends: [
          { providerId: 'prov-a', modelId: 'model-a', maxConcurrent: 2 },
          { providerId: 'prov-a', modelId: 'model-a-air' },
          { providerId: 'prov-b', modelId: 'model-a' },
        ],
      }],
    }
    for (const integration of createVirtualIntegrations(grouped)) {
      service.registerProvider(integration)
    }
    const poolId = virtualSchedulerId('pooled', 'ultra')
    // Mirrors what reconcile applies from the config on every load or edit.
    await service.updatePool(poolId, {
      policy: grouped.strategy ?? 'round-robin',
      groupPolicy: grouped.providerStrategy ?? null,
      affinity: false,
    })
    const pool = (await service.snapshot()).providers[0]!
    expect(pool.groupPolicy).toBe('round-robin')
    expect(pool.accounts.map(account => account.group)).toEqual(['prov-a', 'prov-a', 'prov-b'])
    expect(pool.accounts.map(account => account.maxConcurrent)).toEqual([2, undefined, undefined])

    const seen: string[] = []
    for (let index = 0; index < 4; index += 1) {
      const lease = await service.acquire({ providerId: poolId })
      seen.push(lease.accountId)
      lease.release({ status: 'success' })
    }
    // Provider level alternates; inside prov-a the model cursor advances on its
    // own schedule, so a backend with no cap stays reachable.
    expect(seen).toEqual([
      'prov-a::model-a', 'prov-b::model-a', 'prov-a::model-a-air', 'prov-b::model-a',
    ])
  })

  it('exposes virtual models templated from the first healthy backend', () => {
    const { virtual } = harness({ a: () => okStream('x'), b: () => okStream('x') })
    const models = virtual.getModels()
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: 'ultra',
      name: 'ultra',
      provider: 'pooled',
      api: 'test-api',
      baseUrl: 'https://a.invalid',
      contextWindow: 1_000,
    })
    // No reasoning backend -> the map is simply not advertised.
    expect(models[0]!.thinkingLevelMap).toBeUndefined()
  })

  it('falls back to the persisted backend template before backing providers register', () => {
    const virtual = createVirtualProvider({
      service: new MultiProviderService(),
      config: {
        id: 'pooled',
        label: 'Pooled',
        models: [{
          id: 'ultra',
          backends: [{
            providerId: 'prov-a',
            modelId: 'model-a',
            template: { ...captureVirtualModelTemplate(modelA), reasoning: true },
          }],
        }],
      },
      // Mirrors extension load: no backing provider is registered yet when pi
      // snapshots enabled/resumed-session models.
      getBackingProvider: () => undefined,
      getAffinityKey: () => 'session-1',
      resolveAmbientAuth: async () => ({ ok: true }),
    })
    expect(virtual.getModels()[0]).toMatchObject({
      id: 'ultra',
      provider: 'pooled',
      api: 'test-api',
      baseUrl: 'https://a.invalid',
      reasoning: true,
      // Single reasoning source: the identity map over the levels it supports
      // (off explicitly null on the source; minimal/low/medium/high pass).
      thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' },
      contextWindow: 1_000,
      maxTokens: 100,
    })
  })

  it('prefers the live backing model over the persisted template', () => {
    const virtual = createVirtualProvider({
      service: new MultiProviderService(),
      config: {
        id: 'pooled',
        label: 'Pooled',
        models: [{
          id: 'ultra',
          backends: [{
            providerId: 'prov-a',
            modelId: 'model-a',
            template: {
              ...captureVirtualModelTemplate(modelA),
              api: 'openai-completions',
              baseUrl: 'https://stored.invalid',
              reasoning: true,
              contextWindow: 5_000,
            },
          }],
        }],
      },
      getBackingProvider: providerId =>
        providerId === 'prov-a' ? backend('prov-a', modelA, () => okStream('x')) : undefined,
      getAffinityKey: () => 'session-1',
      resolveAmbientAuth: async () => ({ ok: true }),
    })
    expect(virtual.getModels()[0]).toMatchObject({
      api: 'test-api',
      baseUrl: 'https://a.invalid',
      reasoning: false,
      contextWindow: 1_000,
    })
    expect(virtual.getModels()[0]!.thinkingLevelMap).toBeUndefined()
  })

  it('ignores persisted templates on disabled backends', () => {
    const virtual = createVirtualProvider({
      service: new MultiProviderService(),
      config: {
        id: 'pooled',
        label: 'Pooled',
        models: [{
          id: 'ultra',
          backends: [
            { providerId: 'prov-a', modelId: 'model-a', enabled: false, template: { ...captureVirtualModelTemplate(modelA), reasoning: true } },
            { providerId: 'prov-b', modelId: 'model-b' },
          ],
        }],
      },
      getBackingProvider: () => undefined,
      getAffinityKey: () => 'session-1',
      resolveAmbientAuth: async () => ({ ok: true }),
    })
    const model = virtual.getModels()[0]!
    expect(model.reasoning).toBe(false)
    expect(model.thinkingLevelMap).toBeUndefined()
  })

  it('heals stored templates that predate compat flags', () => {
    const stale = { ...captureVirtualModelTemplate(modelA) }
    const fresh = { ...captureVirtualModelTemplate(modelA), compat: { supportsReasoningEffort: false } }
    const withTemplate: VirtualProviderConfig = {
      id: 'pooled',
      label: 'Pooled',
      models: [{ id: 'ultra', backends: [{ providerId: 'prov-a', modelId: 'model-a', template: stale }] }],
    }
    const healed = healVirtualTemplates(withTemplate, () => fresh)
    expect(healed?.models[0]?.backends[0]?.template?.compat).toEqual({ supportsReasoningEffort: false })
    // An operator edit is never overwritten: a template that already carries
    // compat is left exactly as stored.
    const after = healVirtualTemplates(
      { ...withTemplate, models: [{ id: 'ultra', backends: [{ providerId: 'prov-a', modelId: 'model-a', template: healed!.models[0]!.backends[0]!.template! }] }] },
      () => ({ ...fresh, compat: { supportsReasoningEffort: true } }),
    )
    expect(after).toBeUndefined()
    expect(healVirtualTemplates(withTemplate, () => stale)).toBeUndefined()
  })

  it('carries the backing model compat flags onto the virtual model', () => {
    // Providers shape the request through model.compat (e.g. opencode-go marks
    // a model that rejects native reasoning control). pi-ai falls back to
    // auto-detecting compat from the provider id + baseUrl, so a virtual model
    // without these flags could build a payload the backing provider rejects.
    const compatModel: Model<'openai-completions'> = {
      ...modelA,
      api: 'openai-completions',
      id: 'glm-5.3-flash',
      provider: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      compat: { supportsReasoningEffort: false },
    }
    const template = captureVirtualModelTemplate(compatModel)
    expect(template.compat).toEqual({ supportsReasoningEffort: false })
    // Captured by value: a later template edit must not mutate the live model.
    ;(template.compat as { supportsReasoningEffort?: boolean }).supportsReasoningEffort = true
    expect(compatModel.compat?.supportsReasoningEffort).toBe(false)

    const virtual = createVirtualProvider({
      service: new MultiProviderService(),
      config: {
        id: 'pooled',
        label: 'Pooled',
        models: [{ id: 'ultra', backends: [{ providerId: 'opencode-go', modelId: 'glm-5.3-flash', template }] }],
      },
      getBackingProvider: () => undefined,
      getAffinityKey: () => 'session-1',
      resolveAmbientAuth: async () => ({ ok: true }),
    })
    expect(virtual.getModels()[0]!.compat).toEqual({ supportsReasoningEffort: true })

    const plain = createVirtualProvider({
      service: new MultiProviderService(),
      config: {
        id: 'pooled',
        label: 'Pooled',
        models: [{ id: 'ultra', backends: [{ providerId: 'prov-a', modelId: 'model-a' }] }],
      },
      getBackingProvider: providerId =>
        providerId === 'prov-a' ? backend('prov-a', modelA, () => okStream('x')) : undefined,
      getAffinityKey: () => 'session-1',
      resolveAmbientAuth: async () => ({ ok: true }),
    })
    // A model with no compat keeps the key absent so pi-ai auto-detects as usual.
    expect(plain.getModels()[0]!.compat).toBeUndefined()
  })

  it('heals stored configs by filling missing templates from live backings', () => {
    const resolved = healVirtualTemplates(config, (providerId, modelId) =>
      providerId === 'prov-a' && modelId === 'model-a' ? captureVirtualModelTemplate(modelA) : undefined)
    expect(resolved).not.toBeUndefined()
    expect(resolved?.models[0]?.backends[0]?.template).toEqual(captureVirtualModelTemplate(modelA))
    expect(resolved?.models[0]?.backends[1]?.template).toBeUndefined()
    expect(healVirtualTemplates(config, () => undefined)).toBeUndefined()
  })

  it('round-robins backends across sessions and delegates with backing model and ambient auth', async () => {
    const { attempts, deps } = harness({
      a: () => okStream('from-a'),
      b: () => okStream('from-b'),
    })
    // One service, two sessions: the pool rotates while each session stays
    // pinned to its selected backend.
    const firstSession = createVirtualProvider({ ...deps, getAffinityKey: () => 'session-1' })
    const secondSession = createVirtualProvider({ ...deps, getAffinityKey: () => 'session-2' })
    const model = firstSession.getModels()[0]!
    const first = await collect(firstSession.stream(model, context))
    const second = await collect(secondSession.stream(model, context))
    expect(first.at(-1)).toMatchObject({ type: 'done' })
    expect(second.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-b'])
    expect(attempts.map(attempt => attempt.apiKey)).toEqual(['ambient-prov-a', 'ambient-prov-b'])
    expect(attempts.every(attempt => attempt.baseUrl?.startsWith('https://'))).toBe(true)
  })

  it('pins the session affinity key to the last healthy backend', async () => {
    const { virtual, attempts } = harness({
      a: () => okStream('from-a'),
      b: () => okStream('from-b'),
    })
    const model = virtual.getModels()[0]!
    await collect(virtual.stream(model, context))
    await collect(virtual.stream(model, context))
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-a'])
  })

  it('fails over to the next backend before output', async () => {
    const { virtual, attempts } = harness(
      { a: () => errorStream('HTTP 500 upstream'), b: () => okStream('from-b') },
      undefined,
      { errorsBeforeSwitch: 1 },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-b'])
  })

  it('fails over when a backend provider or model is unavailable', async () => {
    const { virtual, attempts } = harness(
      { a: () => okStream('from-a'), b: () => okStream('from-b') },
      { missingProviders: ['prov-a'] },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-b'])
  })

  it('replays the terminal error once every backend is exhausted', async () => {
    const { virtual, attempts } = harness(
      { a: () => errorStream('HTTP 500'), b: () => errorStream('HTTP 503') },
      undefined,
      { errorsBeforeSwitch: 1 },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(attempts).toHaveLength(2)
  })

  it('absorbs up to three backend errors before failing over', async () => {
    const { virtual, attempts } = harness({
      a: () => errorStream('HTTP 503'),
      b: () => okStream('from-b'),
    })
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-a', 'model-a', 'model-b'])
  })

  it('surfaces the buffered error when onFailover claims the transition', async () => {
    const hookCalls: FailoverInfo[] = []
    const { virtual, attempts } = harness(
      { a: () => errorStream('HTTP 500'), b: () => errorStream('HTTP 503') },
      {},
      {
        onFailover: info => {
          hookCalls.push(info)
          return true
        },
      },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-a', 'model-a'])
    expect(hookCalls).toEqual([expect.objectContaining({
      providerId: virtualSchedulerId('pooled', 'ultra'),
      fromAccountId: 'prov-a::model-a',
      failure: expect.objectContaining({ message: 'HTTP 500', outputStarted: false }),
      errorsOnAccount: 3,
    })])
  })

  it('classifies status-less transport failures as transient backend failures', () => {
    const [integration] = createVirtualIntegrations(config)
    const classify = (message: string) =>
      integration!.classifyFailure!({ message, outputStarted: false }, undefined as never)
    for (const message of [
      'Connection error.',
      'fetch failed',
      'Request timed out.',
      'terminated',
      'other side closed',
      'getaddrinfo ENOTFOUND api.example.invalid',
      'connect ECONNREFUSED 127.0.0.1:443',
      'upstream connect error or disconnect/reset before headers',
      'UND_ERR_SOCKET',
    ]) {
      expect(classify(message), message).toEqual({ kind: 'transient', retryable: true })
    }
    // Everything else keeps the scheduler's default status-based classification.
    expect(classify('HTTP 400 invalid request')).toBeUndefined()
    expect(classify('429 rate limit exceeded')).toBeUndefined()
  })

  it('fails over to the next backend after connection errors without an HTTP status', async () => {
    const { virtual, attempts } = harness({
      a: () => errorStream('Connection error.'),
      b: () => okStream('from-b'),
    })
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-a', 'model-a', 'model-b'])
  })

  it('lands the host retry on the next backend after a surfaced failover', async () => {
    let now = 1_000
    const { virtual, attempts } = harness(
      { a: () => errorStream('Connection error.'), b: () => okStream('from-b') },
      {},
      { onFailover: () => true, now: () => now },
    )
    const model = virtual.getModels()[0]!
    const first = await collect(virtual.stream(model, context))
    expect(first.at(-1)).toMatchObject({ type: 'error' })
    // The host's retry backoff outlasts the failed backend's short transient
    // cooldown; the session must not drift back to it.
    now += 60_000
    const retry = await collect(virtual.stream(model, context))
    expect(retry.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.map(attempt => attempt.model)).toEqual(['model-a', 'model-a', 'model-a', 'model-b'])
  })

  it('reports unconfigured auth when no backend provider is configured', async () => {
    const { virtual } = harness(
      { a: () => okStream('x'), b: () => okStream('x') },
      { isBackendConfigured: () => false },
    )
    await expect(
      virtual.auth.apiKey!.resolve({ ctx: authContext, signal: new AbortController().signal }),
    ).resolves.toBeUndefined()
  })

  it('attributes every yielded frame to the virtual model identity', async () => {
    const { virtual } = harness({ a: () => okStream('from-a'), b: () => okStream('from-b') })
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.length).toBeGreaterThan(0)
    for (const event of events) {
      if ('partial' in event) {
        expect(event.partial.provider).toBe('pooled')
        expect(event.partial.model).toBe('ultra')
      }
      if (event.type === 'done') {
        expect(event.message.provider).toBe('pooled')
        expect(event.message.model).toBe('ultra')
      }
    }
  })

  it('attributes failover frames to the virtual identity across backends', async () => {
    const { virtual } = harness(
      { a: () => errorStream('HTTP 500'), b: () => okStream('from-b') },
      undefined,
      { errorsBeforeSwitch: 1 },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    const done = events.at(-1)!
    if (done.type === 'done') {
      expect(done.message.provider).toBe('pooled')
      expect(done.message.model).toBe('ultra')
    }
    for (const event of events) {
      if ('partial' in event) {
        expect(event.partial.provider).toBe('pooled')
        expect(event.partial.model).toBe('ultra')
      }
    }
  })

  it('attributes replayed terminal errors to the virtual identity', async () => {
    const { virtual } = harness(
      { a: () => errorStream('HTTP 500'), b: () => errorStream('HTTP 503') },
      undefined,
      { errorsBeforeSwitch: 1 },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    const last = events.at(-1)!
    expect(last).toMatchObject({ type: 'error' })
    if (last.type === 'error') {
      expect(last.error.provider).toBe('pooled')
      expect(last.error.model).toBe('ultra')
    }
  })

  it('re-applies session-routing headers for the dispatched backend', async () => {
    // Mirrors the user-facing failure: a virtual model backed by opencode-go
    // must reach opencode.ai with x-opencode-session, even though pi core
    // computes those headers from the session model (the virtual identity).
    const opencodeModel: Model<'test-api'> = {
      ...modelA,
      id: 'glm-5.3-flash',
      name: 'GLM Flash',
      provider: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
    }
    const config: VirtualProviderConfig = {
      id: 'pooled',
      label: 'Pooled',
      models: [{ id: 'ultra', backends: [{ providerId: 'opencode-go', modelId: opencodeModel.id }] }],
    }
    const service = new MultiProviderService({ randomInt: () => 0 })
    for (const integration of createVirtualIntegrations(config)) {
      service.registerProvider(integration)
    }
    const captured: Array<CapturedOptions | undefined> = []
    const virtual = createVirtualProvider({
      service,
      config,
      getAffinityKey: () => 'session-1',
      getBackingProvider: () =>
        backend('opencode-go', opencodeModel, (_m, _c, options) => {
          captured.push(options as CapturedOptions | undefined)
          return okStream('x')
        }),
      resolveAmbientAuth: async () => ({ ok: true, apiKey: 'ambient' }),
    })
    await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(captured[0]?.transformHeaders).toBeDefined()
    const headers = await captured[0]!.transformHeaders!({ 'user-agent': 'test' })
    expect(headers['x-opencode-session']).toBe('session-1')
    expect(headers['x-opencode-client']).toBe('pi')
    expect(headers['user-agent']).toBe('test')
  })

  it('leaves non-session-routing backends untouched', async () => {
    const config: VirtualProviderConfig = {
      id: 'pooled',
      label: 'Pooled',
      models: [{ id: 'ultra', backends: [{ providerId: 'prov-a', modelId: modelA.id }] }],
    }
    const service = new MultiProviderService({ randomInt: () => 0 })
    for (const integration of createVirtualIntegrations(config)) {
      service.registerProvider(integration)
    }
    const captured: Array<CapturedOptions | undefined> = []
    const virtual = createVirtualProvider({
      service,
      config,
      getAffinityKey: () => 'session-1',
      getBackingProvider: () =>
        backend('prov-a', modelA, (_m, _c, options) => {
          captured.push(options as CapturedOptions | undefined)
          return okStream('x')
        }),
      resolveAmbientAuth: async () => ({ ok: true, apiKey: 'ambient' }),
    })
    await collect(virtual.stream(virtual.getModels()[0]!, context))
    const headers = (await captured[0]!.transformHeaders!({})) ?? {}
    expect(headers['x-opencode-session']).toBeUndefined()
    expect(headers['x-opencode-client']).toBeUndefined()
  })

  it('never overrides session-routing headers set upstream', async () => {
    const opencodeModel: Model<'test-api'> = {
      ...modelA,
      id: 'glm-5.3-flash',
      provider: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
    }
    const config: VirtualProviderConfig = {
      id: 'pooled',
      label: 'Pooled',
      models: [{ id: 'ultra', backends: [{ providerId: 'opencode-go', modelId: opencodeModel.id }] }],
    }
    const service = new MultiProviderService({ randomInt: () => 0 })
    for (const integration of createVirtualIntegrations(config)) {
      service.registerProvider(integration)
    }
    const captured: Array<CapturedOptions | undefined> = []
    const virtual = createVirtualProvider({
      service,
      config,
      getAffinityKey: () => 'session-1',
      getBackingProvider: () =>
        backend('opencode-go', opencodeModel, (_m, _c, options) => {
          captured.push(options as CapturedOptions | undefined)
          return okStream('x')
        }),
      resolveAmbientAuth: async () => ({ ok: true, apiKey: 'ambient' }),
    })
    await collect(virtual.stream(virtual.getModels()[0]!, context))
    const headers: ProviderHeaders = await captured[0]!.transformHeaders!({
      'x-opencode-session': 'pinned-elsewhere',
    })
    expect(headers['x-opencode-session']).toBe('pinned-elsewhere')
  })

  it('carries backend priority into the scheduler and honors the priority strategy', async () => {
    const config: VirtualProviderConfig = {
      id: 'pooled',
      label: 'Pooled',
      strategy: 'priority',
      models: [{
        id: 'ultra',
        backends: [
          { providerId: 'prov-a', modelId: 'model-a', priority: 5 },
          { providerId: 'prov-b', modelId: 'model-b' },
        ],
      }],
    }
    const service = new MultiProviderService({ randomInt: () => 0 })
    const integrations = createVirtualIntegrations(config)
    for (const integration of integrations) service.registerProvider(integration)
    // Mirrors refreshVirtual: the persisted strategy is applied to the pool
    // preference after registration.
    for (const integration of integrations) {
      await service.updatePool(integration.id, { policy: config.strategy ?? 'round-robin' })
    }
    const snapshot = await service.snapshot()
    expect(snapshot.providers[0]?.policy).toBe('priority')
    expect(snapshot.providers[0]?.accounts.map(account => account.priority)).toEqual([5, 0])
    const schedulerId = virtualSchedulerId('pooled', 'ultra')
    const first = await service.acquire({ providerId: schedulerId, affinityKey: 'session-1' })
    const second = await service.acquire({ providerId: schedulerId, affinityKey: 'session-2' })
    expect(first.accountId).toBe('prov-b::model-b')
    expect(second.accountId).toBe('prov-b::model-b')
    first.release({ status: 'success' })
    second.release({ status: 'success' })
  })

  it('reports placeholder auth once a backend is configured', async () => {
    const { virtual } = harness({ a: () => okStream('x'), b: () => okStream('x') })
    const resolution = await virtual.auth.apiKey!.resolve({
      ctx: authContext,
      signal: new AbortController().signal,
    })
    expect(resolution).toMatchObject({ auth: { apiKey: 'virtual-provider' }, source: 'virtual provider' })
  })

  it('advertises the union of thinking levels across enabled backends', () => {
    const reasoningA: Model<'test-api'> = {
      ...modelA,
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', max: 'max' },
    }
    const reasoningB: Model<'test-api'> = {
      ...modelB,
      reasoning: true,
      thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high' },
    }
    const virtual = createVirtualProvider({
      service: new MultiProviderService({ randomInt: () => 0 }),
      config: {
        id: 'pooled',
        label: 'Pooled',
        models: [{
          id: 'ultra',
          backends: [
            { providerId: 'prov-a', modelId: 'model-a' },
            { providerId: 'prov-b', modelId: 'model-b' },
          ],
        }],
      },
      getBackingProvider: providerId =>
        providerId === 'prov-a'
          ? backend('prov-a', reasoningA, () => okStream('x'))
          : backend('prov-b', reasoningB, () => okStream('x')),
      getAffinityKey: () => 'session-1',
      resolveAmbientAuth: async () => ({ ok: true }),
    })
    // Union of {low, high, max} and {minimal, low, medium, high}: every level
    // the pool can serve somewhere stays selectable ('off' is nulled on both,
    // 'xhigh' is never mapped, so neither is advertised).
    expect(virtual.getModels()[0]!.thinkingLevelMap).toEqual({
      off: null,
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      max: 'max',
    })
  })

  it('degrades the requested level instead of filtering backends out', async () => {
    // prov-a's model only maps low/medium. Selection must not filter on that:
    // the strategy picks, and the request's level moves to the nearest level
    // the picked backend can serve.
    const limitedA: Model<'test-api'> = {
      ...modelA,
      reasoning: true,
      thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: null },
    }
    const reasoningB: Model<'test-api'> = {
      ...modelB,
      reasoning: true,
      thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high' },
    }
    const httpAttempts: string[] = []
    const sentEfforts: Array<string | undefined> = []
    const served: VirtualServedInfo[] = []
    const flagged: string[] = []
    const effortOf = (options?: SimpleStreamOptions): string | undefined =>
      (options as { reasoningEffort?: string } | undefined)?.reasoningEffort
    const service = new MultiProviderService({ randomInt: () => 0 })
    for (const integration of createVirtualIntegrations(config)) service.registerProvider(integration)
    const virtual = createVirtualProvider({
      service,
      config,
      getAffinityKey: () => 'session-1',
      getBackingProvider: providerId =>
        providerId === 'prov-a'
          ? backend('prov-a', limitedA, (model, _context, options) => {
            httpAttempts.push('prov-a/model-a')
            sentEfforts.push(effortOf(options))
            return okStream('from-a')
          })
          : backend('prov-b', reasoningB, (model, _context, options) => {
            httpAttempts.push('prov-b/model-b')
            sentEfforts.push(effortOf(options))
            return okStream('from-b')
          }),
      resolveAmbientAuth: async () => ({ ok: true, apiKey: 'ambient' }),
      onBackendFatalMetadata: (providerId, modelId, level) => {
        flagged.push(providerId + '/' + modelId + '@' + (level ?? 'any'))
      },
      onBackendServed: info => { served.push(info) },
    })
    const model = virtual.getModels()[0]!
    // Unbiased rotation picks prov-a first, and prov-a cannot serve 'high'.
    const events = await collect(virtual.stream(model, context, { reasoningEffort: 'high' }))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(httpAttempts).toEqual(['prov-a/model-a'])
    // 'medium' is the nearest level prov-a maps below the requested 'high'.
    expect(sentEfforts).toEqual(['medium'])
    // A degraded request is not a rejection, so nothing gets flagged.
    expect(flagged).toEqual([])
    expect(served[0]).toMatchObject({
      providerId: 'prov-a',
      requestedLevel: 'high',
      servedLevel: 'medium',
    })
    // A level the backend does serve is sent untouched.
    await collect(virtual.stream(model, context, { reasoningEffort: 'low' }))
    expect(sentEfforts).toEqual(['medium', 'low'])
    expect(served.at(-1)).toMatchObject({ requestedLevel: 'low', servedLevel: 'low' })
  })


  it('reports which backend a request is dispatched to, including failovers', async () => {
    const served: VirtualServedInfo[] = []
    const { virtual } = harness(
      { a: () => errorStream('HTTP 500'), b: () => okStream('from-b') },
      {},
      {
        errorsBeforeSwitch: 1,
        deps: { onBackendServed: info => { served.push(info) } },
      },
    )
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    // The failed dispatch is reported first, then the backend that took over,
    // so a status line always names who is serving right now. The affinity key
    // rides along because that is what the shared attachment registry is keyed
    // by — the host cannot recompute it from the backend identity alone.
    expect(served).toEqual([
      { virtualProviderId: 'pooled', virtualModelId: 'ultra', providerId: 'prov-a', modelId: 'model-a', affinityKey: 'session-1' },
      { virtualProviderId: 'pooled', virtualModelId: 'ultra', providerId: 'prov-b', modelId: 'model-b', affinityKey: 'session-1' },
    ])
    // A caller that declares its own session (a nested agent) is reported under
    // that scope, not the host's.
    await collect(virtual.stream(virtual.getModels()[0]!, context, { sessionId: 'agent-9' }))
    expect(served.at(-1)).toMatchObject({ affinityKey: 'agent-9' })
  })

  it('allows non-reasoning backends to serve requests at any thinking level', async () => {
    const { virtual, attempts } = harness({ a: () => okStream('from-a'), b: () => okStream('x') })
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context, { reasoningEffort: 'high' }))
    expect(attempts.map(attempt => attempt.provider)).toEqual(['prov-a'])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('flags the provider on a quota failure and fails over, then skips it without HTTP', async () => {
    const blockedProviders = new Set<string>()
    let request = 0
    const { virtual, attempts } = harness(
      {
        // Session affinity pins request 1 to prov-a; its 402 on request 2
        // flags the whole provider so the failover lands on prov-b.
        a: () => {
          request += 1
          return request === 1
            ? okStream('from-a')
            : errorStream('402: {"message":"You are out of credits. Add more at https://hyper.charm.land"}')
        },
        b: () => okStream('from-b'),
      },
      {},
      {
        errorsBeforeSwitch: 1,
        deps: {
          isProviderBlocked: providerId => blockedProviders.has(providerId),
          onBackendQuotaFailure: providerId => { blockedProviders.add(providerId) },
        },
      },
    )
    // Request 1: prov-a serves and pins the session.
    let events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    // Request 2: prov-a 402s pre-output -> provider flagged -> failover to prov-b.
    events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(blockedProviders.has('prov-a')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    // Request 3: prov-a is quota-blocked -> skipped without an HTTP attempt.
    events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(blockedProviders.has('prov-a')).toBe(true)
    expect(attempts.filter(attempt => attempt.provider === 'prov-a')).toHaveLength(2)
    expect(attempts.filter(attempt => attempt.provider === 'prov-b')).toHaveLength(2)
    expect(attempts.at(-1)?.provider).toBe('prov-b')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('surfaces a clear error when every backend is quota-blocked', async () => {
    const blockedProviders = new Set(['prov-a', 'prov-b'])
    const { virtual, attempts } = harness(
      { a: () => okStream('x'), b: () => okStream('x') },
      {},
      {
        deps: {
          isProviderBlocked: providerId => blockedProviders.has(providerId),
        },
      },
    )
    // Terminal-error convention: the stream replays a clear quota-blocked
    // error event instead of throwing mid-iteration.
    const events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(attempts).toEqual([])
    const last = events.at(-1)!
    expect(last).toMatchObject({ type: 'error' })
    if (last.type === 'error') expect(last.error.errorMessage).toMatch(/quota-blocked/)
  })

  it('does not let a rejected level evict the pair at other levels', async () => {
    const flagged = new Set<string>()
    const { virtual, attempts } = harness(
      {
        a: (_model, _context, options) => (options as { reasoningEffort?: string } | undefined)?.reasoningEffort === 'high'
          ? errorStream('400: {"message":"native reasoning control reasoning_effort is not allowed"}')
          : okStream('from-a'),
        b: () => okStream('from-b'),
      },
      {},
      {
        errorsBeforeSwitch: 1,
        deps: {
          isModelFlagged: (providerId, modelId, level) =>
            flagged.has(providerId + '/' + modelId + '@any')
            || (level !== undefined && flagged.has(providerId + '/' + modelId + '@' + level)),
          onBackendFatalMetadata: (providerId, modelId, level) => {
            flagged.add(providerId + '/' + modelId + '@' + (level ?? 'any'))
          },
        },
      },
    )
    const model = virtual.getModels()[0]!
    // prov-a is picked first and rejects 'high'. The rejection is fatal, so the
    // request surfaces instead of failing over.
    await collect(virtual.stream(model, context, { reasoningEffort: 'high', sessionId: 's1' }))
    expect([...flagged]).toEqual(['prov-a/model-a@high'])
    // The same session at a level prov-a was never rejected at still uses it:
    // a flat pair flag used to evict the backend from the pool for every level.
    await collect(virtual.stream(model, context, { reasoningEffort: 'low', sessionId: 's1' }))
    expect(attempts.map(attempt => attempt.provider)).toEqual(['prov-a', 'prov-a'])
    // Back at the rejected level the pair is skipped without an HTTP attempt.
    await collect(virtual.stream(model, context, { reasoningEffort: 'high', sessionId: 's1' }))
    expect(attempts.map(attempt => attempt.provider)).toEqual(['prov-a', 'prov-a', 'prov-b'])
  })

  it('flags fatal metadata errors and skips the flagged pair afterwards', async () => {
    const flaggedPairs: string[] = []
    const flaggedSet = new Set<string>()
    let request = 0
    const { virtual, attempts } = harness(
      {
        // Session affinity pins request 1 to prov-a; its 400 invalid_request
        // on request 2 is fatal for the (provider, model) pair.
        a: () => {
          request += 1
          return request === 1
            ? okStream('from-a')
            : errorStream('400: {"type":"invalid_request_error","message":"native reasoning control reasoning_effort is not allowed"}')
        },
        b: () => okStream('from-b'),
      },
      {},
      {
        errorsBeforeSwitch: 1,
        deps: {
          isModelFlagged: (providerId, modelId) => flaggedSet.has(providerId + '/' + modelId),
          onBackendFatalMetadata: (providerId, modelId) => {
            flaggedSet.add(providerId + '/' + modelId)
            flaggedPairs.push(providerId + '/' + modelId)
          },
        },
      },
    )
    // Request 1: prov-a serves and pins the session.
    let events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    // Request 2: prov-a's 400 invalid_request is fatal for the pair -> surfaced.
    events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(flaggedSet.has('prov-a/model-a')).toBe(true)
    // Request 3: the flagged pair is skipped without an HTTP attempt.
    events = await collect(virtual.stream(virtual.getModels()[0]!, context))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(attempts.filter(attempt => attempt.provider === 'prov-a')).toHaveLength(2)
    expect(attempts.at(-1)?.provider).toBe('prov-b')
    expect(flaggedPairs).toEqual(['prov-a/model-a'])
  })
})
