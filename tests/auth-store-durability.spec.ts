import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MultiAuthStore } from '../src/index.ts'

const recorder = vi.hoisted(() => ({ events: [] as string[] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const openActual = actual.open as unknown as (...args: unknown[]) => Promise<Record<string, unknown>>
  return {
    ...actual,
    open: async (...args: unknown[]) => {
      const handle = await openActual(...args)
      const target = args[0]
      const flags = args[1]
      const kind = typeof target === 'string' && target.endsWith('.tmp')
        ? 'fsync-file'
        : flags === 'r' ? 'fsync-dir' : undefined
      if (kind === undefined) return handle
      return new Proxy(handle, {
        get(object, property) {
          const value = (object as Record<string | symbol, unknown>)[property]
          if (property === 'sync' && typeof value === 'function') {
            return async () => {
              recorder.events.push(kind)
              return (value as () => Promise<void>).call(object)
            }
          }
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(object) : value
        },
      })
    },
    rename: async (...args: unknown[]) => {
      recorder.events.push('rename')
      return (actual.rename as unknown as (...a: unknown[]) => Promise<void>)(...args)
    },
  }
})

const directories: string[] = []

afterEach(async () => {
  recorder.events.length = 0
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('durable auth store writes', () => {
  it('flushes the temp file before rename and the directory after rename', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-multiprovider-durable-'))
    directories.push(directory)
    const store = new MultiAuthStore(join(directory, 'multiprovider-auth.json'))
    await store.addAccount('example', {
      label: 'Work',
      credential: { type: 'api_key', key: 'durability-secret' },
    })
    const fsyncFile = recorder.events.indexOf('fsync-file')
    const rename = recorder.events.indexOf('rename')
    expect(fsyncFile).toBeGreaterThanOrEqual(0)
    expect(rename).toBeGreaterThan(fsyncFile)
    if (process.platform !== 'win32') {
      const fsyncDirectory = recorder.events.indexOf('fsync-dir')
      expect(fsyncDirectory).toBeGreaterThan(rename)
    }
  })
})
