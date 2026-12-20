import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ProviderResponse,
  type SimpleStreamOptions,
  type StopReason,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import {
  liftProvider,
  type FailoverInfo,
  MultiProviderService,
  type ProviderAccount,
} from '../src/index.ts'

const model: Model<'test-api'> = {
  id: 'same-model',
  name: 'Same Model',
  api: 'test-api',
  provider: 'same-provider',
  baseUrl: 'https://base.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000,
  maxTokens: 100,
}

function message(
  stopReason: StopReason,
  options: { text?: string; errorMessage?: string } = {},
): AssistantMessage {
  return {
    role: 'assistant',
    content: options.text === undefined ? [] : [{ type: 'text', text: options.text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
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

function finishWithError(
  stream: AssistantMessageEventStream,
  errorMessage: string,
): void {
  const failed = message('error', { errorMessage })
  stream.push({ type: 'error', reason: 'error', error: failed })
  stream.end(failed)
}

function finishWithText(stream: AssistantMessageEventStream, text: string): void {
  const done = message('stop', { text })
  stream.push({ type: 'text_start', contentIndex: 0, partial: done })
  stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: done })
  stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: done })
  stream.push({ type: 'done', reason: 'stop', message: done })
  stream.end(done)
}

type Handler = (
  requestModel: Model<'test-api'>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream

function baseProvider(handler: Handler) {
  return createProvider<'test-api'>({
    id: model.provider,
    name: 'Same Provider',
    auth: {
      apiKey: {
        name: 'Outer placeholder',
        async resolve() {
          return { auth: { apiKey: 'outer-placeholder' }, source: 'test' }
        },
      },
    },
    models: [model],
    api: {
      stream: handler,
      streamSimple: handler,
    },
  })
}

const accounts: ProviderAccount<string>[] = [
  { id: 'a', label: 'A', authKind: 'api-key', credentialRef: 'account-a' },
  { id: 'b', label: 'B', authKind: 'api-key', credentialRef: 'account-b' },
]

function setup(
  handler: Handler,
  options: {
    service?: MultiProviderService
    onFailover?: (info: FailoverInfo) => boolean | void
    affinityKey?: string | (() => string | undefined)
    hostAffinityKey?: () => string | undefined
    selectionBias?: 'first-account' | 'none'
  } = {},
) {
  // Default scheduler tolerance absorbs three errors per account; the
  // single-error failover tests opt into the original switch-on-first-error
  // behavior explicitly.
  const service = options.service
    ?? new MultiProviderService({ rateLimitCooldownMs: 60_000, errorsBeforeSwitch: 1 })
  service.registerProvider({
    id: model.provider,
    label: 'Same Provider',
    accounts: () => accounts,
    ...(options.selectionBias === undefined ? {} : { selectionBias: options.selectionBias }),
  })
  const affinityKeyOption = options.affinityKey === undefined
    ? undefined
    : typeof options.affinityKey === 'function'
      ? options.affinityKey
      : (() => options.affinityKey as string)
  const lifted = liftProvider<'test-api', string>(baseProvider(handler), service, {
    resolveAuth: account => ({
      auth: {
        apiKey: account.credentialRef,
        headers: { 'x-account': account.id },
        baseUrl: `https://${account.id}.invalid`,
      },
      env: { TEST_ACCOUNT: account.id },
      source: account.label,
    }),
    ...(options.onFailover === undefined ? {} : { onFailover: options.onFailover }),
    ...(affinityKeyOption === undefined ? {} : { affinityKey: affinityKeyOption }),
    ...(options.hostAffinityKey === undefined ? {} : { hostAffinityKey: options.hostAffinityKey }),
  })
  const models = createModels()
  models.setProvider(lifted)
  const selected = models.getModel(model.provider, model.id)
  if (selected === undefined) throw new Error('test model missing')
  return { service, models, selected }
}

describe('liftProvider', () => {
  it('pins per requesting session so nested agents do not share one account', async () => {
    const keys: Array<string | undefined> = []
    const handler: Handler = (_requestModel, _context, options) => {
      keys.push(options?.apiKey)
      const stream = createAssistantMessageEventStream()
      finishWithText(stream, 'ok')
      return stream
    }
    // Unbiased rotation, matching how virtual pools register: with the default
    // 'first-account' bias every new key would prefer the main account anyway.
    // The service is seeded because an unbiased rotation opens at a random
    // offset, which would make the expected order non-deterministic.
    const { models, selected } = setup(handler, {
      hostAffinityKey: () => 'host-1',
      selectionBias: 'none',
      service: new MultiProviderService({ randomInt: () => 0, rateLimitCooldownMs: 60_000, errorsBeforeSwitch: 1 }),
    })
    await models.streamSimple(selected, { messages: [] }, { sessionId: 'agent-1' }).result()
    await models.streamSimple(selected, { messages: [] }, { sessionId: 'agent-1' }).result()
    await models.streamSimple(selected, { messages: [] }, { sessionId: 'agent-2' }).result()
    // agent-1 keeps its account, agent-2 gets its own rather than inheriting the
    // host pin, and an undeclared caller falls back to the host session.
    await models.streamSimple(selected, { messages: [] }).result()
    expect(keys).toEqual(['account-a', 'account-a', 'account-b', 'account-a'])
  })

  it('lets a provider-owned affinity key outrank a caller-declared session', async () => {
    // An integration's own routing key is a deliberate decision (per-tenant
    // stickiness, for example); a nested agent declaring its session must not
    // fragment it across accounts.
    const keys: Array<string | undefined> = []
    const handler: Handler = (_requestModel, _context, options) => {
      keys.push(options?.apiKey)
      const stream = createAssistantMessageEventStream()
      finishWithText(stream, 'ok')
      return stream
    }
    const { models, selected } = setup(handler, {
      affinityKey: () => 'tenant-42',
      hostAffinityKey: () => 'host-1',
      selectionBias: 'none',
      service: new MultiProviderService({ randomInt: () => 0, rateLimitCooldownMs: 60_000, errorsBeforeSwitch: 1 }),
    })
    await models.streamSimple(selected, { messages: [] }, { sessionId: 'agent-1' }).result()
    await models.streamSimple(selected, { messages: [] }, { sessionId: 'agent-2' }).result()
    expect(keys).toEqual(['account-a', 'account-a'])
  })

  it('rotates auth before output without changing provider or model identity', async () => {
    const attempts: Array<{
      provider: string
      model: string
      apiKey?: string
      baseUrl: string
      accountHeader?: string | null
      accountEnv?: string
      maxRetries?: number
    }> = []
    const handler: Handler = (requestModel, _context, options) => {
      attempts.push({
        provider: requestModel.provider,
        model: requestModel.id,
        baseUrl: requestModel.baseUrl,
        ...(options?.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        ...(options?.headers?.['x-account'] === undefined
          ? {}
          : { accountHeader: options.headers['x-account'] }),
        ...(options?.env?.TEST_ACCOUNT === undefined
          ? {}
          : { accountEnv: options.env.TEST_ACCOUNT }),
        ...(options?.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
      })
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        if (options?.apiKey === 'account-a') {
          const response: ProviderResponse = { status: 429, headers: { 'retry-after': '60' } }
          await options.onResponse?.(response, requestModel)
          finishWithError(stream, 'request failed')
          return
        }
        finishWithText(stream, 'rotated')
      })()
      return stream
    }

    const { models, selected, service } = setup(handler)
    const stream = models.streamSimple(selected, { messages: [] })
    const eventTypes: string[] = []
    for await (const event of stream) eventTypes.push(event.type)
    const result = await stream.result()

    expect(eventTypes).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done'])
    expect(selected).toMatchObject({ provider: model.provider, id: model.id })
    expect(attempts).toEqual([
      {
        provider: model.provider,
        model: model.id,
        apiKey: 'account-a',
        baseUrl: 'https://a.invalid',
        accountHeader: 'a',
        accountEnv: 'a',
        maxRetries: 0,
      },
      {
        provider: model.provider,
        model: model.id,
        apiKey: 'account-b',
        baseUrl: 'https://b.invalid',
        accountHeader: 'b',
        accountEnv: 'b',
        maxRetries: 0,
      },
    ])
    expect(result).toMatchObject({
      provider: model.provider,
      model: model.id,
      stopReason: 'stop',
      content: [{ type: 'text', text: 'rotated' }],
    })
    const snapshot = await service.snapshot()
    expect(snapshot.providers[0]?.accounts.find(account => account.id === 'a')).toMatchObject({
      status: 'cooldown', consecutiveFailures: 1, inFlight: 0,
    })
    expect(snapshot.providers[0]?.accounts.find(account => account.id === 'b')).toMatchObject({
      status: 'ready', consecutiveFailures: 0, inFlight: 0,
    })
  })

  it('absorbs up to three errors on one account before switching', async () => {
    const attempts: string[] = []
    const handler: Handler = (_requestModel, _context, options) => {
      attempts.push(options?.apiKey ?? '')
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        if (options?.apiKey === 'account-a') {
          finishWithError(stream, 'HTTP 503 upstream')
          return
        }
        finishWithText(stream, 'rotated')
      })()
      return stream
    }

    const service = new MultiProviderService({ rateLimitCooldownMs: 60_000 })
    const { models, selected } = setup(handler, { service })
    const stream = models.streamSimple(selected, { messages: [] })
    const eventTypes: string[] = []
    for await (const event of stream) eventTypes.push(event.type)
    const result = await stream.result()

    expect(eventTypes).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done'])
    expect(attempts).toEqual(['account-a', 'account-a', 'account-a', 'account-b'])
    const snapshot = await service.snapshot()
    expect(snapshot.providers[0]?.accounts.find(account => account.id === 'a')).toMatchObject({
      status: 'cooldown', consecutiveFailures: 1, inFlight: 0,
    })
    expect(snapshot.providers[0]?.accounts.find(account => account.id === 'b')).toMatchObject({
      status: 'ready', consecutiveFailures: 0, inFlight: 0,
    })
  })

  it('surfaces the buffered error when onFailover claims the transition', async () => {
    const attempts: string[] = []
    const hookCalls: FailoverInfo[] = []
    const handler: Handler = (_requestModel, _context, options) => {
      attempts.push(options?.apiKey ?? '')
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        finishWithError(stream, 'HTTP 500 upstream')
      })()
      return stream
    }

    const { models, selected } = setup(handler, {
      service: new MultiProviderService({ rateLimitCooldownMs: 60_000 }),
      onFailover: info => {
        hookCalls.push(info)
        return true
      },
    })
    const stream = models.streamSimple(selected, { messages: [] })
    const eventTypes: string[] = []
    for await (const event of stream) eventTypes.push(event.type)
    const result = await stream.result()

    // The stream ends with the failing account's error instead of rotating
    // inline; the retry request re-enters the pool on the next account.
    expect(attempts).toEqual(['account-a', 'account-a', 'account-a'])
    expect(eventTypes.at(-1)).toBe('error')
    expect(result.stopReason).toBe('error')
    expect(hookCalls).toEqual([expect.objectContaining({
      providerId: model.provider,
      fromAccountId: 'a',
      failure: expect.objectContaining({ message: 'HTTP 500 upstream', outputStarted: false }),
      errorsOnAccount: 3,
    })])
  })

  it('hands session affinity to the next account when a failover is surfaced', async () => {
    let now = 1_000
    const attempts: string[] = []
    const handler: Handler = (_requestModel, _context, options) => {
      attempts.push(options?.apiKey ?? '')
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        if (options?.apiKey === 'account-a') {
          finishWithError(stream, 'HTTP 503 upstream')
          return
        }
        finishWithText(stream, 'rotated')
      })()
      return stream
    }

    const service = new MultiProviderService({ now: () => now })
    const { models, selected } = setup(handler, {
      service,
      affinityKey: 'session-1',
      onFailover: () => true,
    })
    const first = await models.completeSimple(selected, { messages: [] })
    expect(first.stopReason).toBe('error')
    expect(service.getAffinity(model.provider, 'session-1')).toEqual({ accountId: 'b', explicit: false })

    // The host retries after its own backoff, by which time account a's 1s
    // transient cooldown has expired; the retry still lands on account b.
    now += 60_000
    const retry = await models.completeSimple(selected, { messages: [] })
    expect(retry.stopReason).toBe('stop')
    expect(attempts).toEqual(['account-a', 'account-a', 'account-a', 'account-b'])
  })

  it('keeps an explicit session pin when a failover is surfaced', async () => {
    const handler: Handler = () => {
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        finishWithError(stream, 'HTTP 503 upstream')
      })()
      return stream
    }
    const service = new MultiProviderService({ errorsBeforeSwitch: 1 })
    const { models, selected } = setup(handler, {
      service,
      affinityKey: 'session-1',
      onFailover: () => true,
    })
    await service.pinAccount(model.provider, 'session-1', 'a')
    await models.completeSimple(selected, { messages: [] })
    expect(service.getAffinity(model.provider, 'session-1')).toEqual({ accountId: 'a', explicit: true })
  })

  it('keeps rotating accounts inline when onFailover declines', async () => {
    const attempts: string[] = []
    let hookCalls = 0
    const handler: Handler = (_requestModel, _context, options) => {
      attempts.push(options?.apiKey ?? '')
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        if (options?.apiKey === 'account-a') {
          finishWithError(stream, 'HTTP 503 upstream')
          return
        }
        finishWithText(stream, 'rotated')
      })()
      return stream
    }

    const { models, selected } = setup(handler, {
      service: new MultiProviderService({ rateLimitCooldownMs: 60_000 }),
      onFailover: () => {
        hookCalls += 1
        return undefined
      },
    })
    const result = await models.completeSimple(selected, { messages: [] })

    expect(hookCalls).toBe(1)
    expect(attempts).toEqual(['account-a', 'account-a', 'account-a', 'account-b'])
    expect(result.stopReason).toBe('stop')
  })

  it('does not replay after any output event has been exposed', async () => {
    const attempted: string[] = []
    const handler: Handler = (_requestModel, _context, options) => {
      attempted.push(options?.apiKey ?? '')
      const stream = createAssistantMessageEventStream()
      queueMicrotask(() => {
        const partial = message('pending', { text: 'visible' })
        stream.push({ type: 'start', partial })
        stream.push({ type: 'text_start', contentIndex: 0, partial })
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'visible', partial })
        finishWithError(stream, '429 rate limit after output')
      })
      return stream
    }

    const { models, selected } = setup(handler)
    const result = await models.completeSimple(selected, { messages: [] })
    expect(attempted).toEqual(['account-a'])
    expect(result.stopReason).toBe('error')
  })

  it('releases an aborted attempt without recording a health failure', async () => {
    let signalStarted!: () => void
    const started = new Promise<void>(resolve => { signalStarted = resolve })
    const handler: Handler = (_requestModel, _context, options) => {
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'start', partial: message('pending') })
      signalStarted()
      options?.signal?.addEventListener('abort', () => {
        const aborted = message('aborted', { errorMessage: 'Request aborted' })
        stream.push({ type: 'error', reason: 'aborted', error: aborted })
        stream.end(aborted)
      }, { once: true })
      return stream
    }

    const { models, selected, service } = setup(handler)
    const controller = new AbortController()
    const resultPromise = models.completeSimple(selected, { messages: [] }, { signal: controller.signal })
    await started
    controller.abort()
    expect((await resultPromise).stopReason).toBe('aborted')
    expect((await service.snapshot()).providers[0]?.accounts.find(account => account.id === 'a')).toMatchObject({
      inFlight: 0, consecutiveFailures: 0, status: 'ready',
    })
  })

  it('holds the account lease until the delegated stream terminates', async () => {
    let signalStarted!: () => void
    const started = new Promise<void>(resolve => { signalStarted = resolve })
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const handler: Handler = () => {
      const stream = createAssistantMessageEventStream()
      void (async () => {
        stream.push({ type: 'start', partial: message('pending') })
        signalStarted()
        await gate
        const done = message('stop')
        stream.push({ type: 'done', reason: 'stop', message: done })
        stream.end(done)
      })()
      return stream
    }

    const { models, selected, service } = setup(handler)
    const resultPromise = models.completeSimple(selected, { messages: [] })
    await started
    expect((await service.snapshot()).providers[0]?.accounts.find(account => account.id === 'a')?.inFlight).toBe(1)
    finish()
    await resultPromise
    expect((await service.snapshot()).providers[0]?.accounts.find(account => account.id === 'a')?.inFlight).toBe(0)
  })
})
