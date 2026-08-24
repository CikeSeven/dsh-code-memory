import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate, deactivate } from '../src/index.js'

const commandReference = { apiVersion: 'commands.dsh/v1alpha1', kind: 'Command' }
const storageReference = { apiVersion: 'storage.dsh/v1alpha1', kind: 'LocalStorage' }

type Published = {
  reference: { apiVersion: string; kind: string }
  name: string
  handler: {
    execute(input: { rawInput: string }, context: { signal: AbortSignal }): Promise<{ kind: string; text?: string }>
  }
}

let root: string
let cwd: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-standard-facet-'))
  cwd = join(root, 'repo')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  process.env.DSH_HOME = join(root, 'dsh-home')
  vi.spyOn(process, 'cwd').mockReturnValue(cwd)
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.DSH_HOME
  rmSync(root, { recursive: true, force: true })
})

function contextFor(storage: unknown): {
  context: {
    scope: {
      signal: AbortSignal
      add(dispose: () => void | Promise<void>): () => void
    }
    protocols: { client<T>(reference: { apiVersion: string; kind: string }): T | undefined }
    extensions: { publish<T>(reference: { apiVersion: string; kind: string }, name: string, handler: T): () => void }
  }
  cleanups: Array<() => void | Promise<void>>
  published: Published[]
  publicationDisposals: number
} {
  const cleanups: Array<() => void | Promise<void>> = []
  const published: Published[] = []
  let publicationDisposals = 0
  const context = {
    scope: {
      signal: new AbortController().signal,
      add(dispose: () => void | Promise<void>): () => void {
        let active = true
        const cleanup = () => {
          if (!active) return
          active = false
          return dispose()
        }
        cleanups.push(cleanup)
        return cleanup
      },
    },
    protocols: {
      client<T>(reference: { apiVersion: string; kind: string }): T | undefined {
        return reference.apiVersion === storageReference.apiVersion && reference.kind === storageReference.kind
          ? storage as T
          : undefined
      },
    },
    extensions: {
      publish<T>(reference: { apiVersion: string; kind: string }, name: string, handler: T): () => void {
        published.push({ reference, name, handler: handler as Published['handler'] })
        let active = true
        return () => {
          if (!active) return
          active = false
          publicationDisposals += 1
          published.length = 0
        }
      },
    },
  }
  return {
    context,
    cleanups,
    published,
    get publicationDisposals() { return publicationDisposals },
  }
}

function storageForTest(): {
  storage: {
    get(input: { key: string }): Promise<{ value: unknown | null }>
    set(input: { key: string; value: unknown }): Promise<{ stored: true }>
    delete(input: { key: string }): Promise<{ deleted: boolean }>
  }
  values: Map<string, unknown>
} {
  const values = new Map<string, unknown>()
  return {
    values,
    storage: {
      async get({ key }) { return { value: values.get(key) ?? null } },
      async set({ key, value }) { values.set(key, value); return { stored: true as const } },
      async delete({ key }) { return { deleted: values.delete(key) } },
    },
  }
}

describe('standard host facet', () => {
  it('rejects activation when required LocalStorage is missing', async () => {
    const fake = contextFor(undefined)
    await expect(activate(fake.context as never)).rejects.toMatchObject({
      code: 'REQUIRED_PROTOCOL_UNAVAILABLE',
      reference: storageReference,
    })
    expect(fake.cleanups).toHaveLength(0)
    expect(fake.published).toHaveLength(0)
  })

  it('publishes the memory command and executes add/search in process.cwd()', async () => {
    const { storage } = storageForTest()
    const fake = contextFor(storage)
    await activate(fake.context as never)

    expect(fake.published).toHaveLength(1)
    expect(fake.published[0]?.reference).toEqual(commandReference)
    expect(fake.published[0]?.name).toBe('memory')
    expect(fake.published[0]?.handler.execute).toEqual(expect.any(Function))

    const signal = new AbortController().signal
    const add = await fake.published[0]!.handler.execute({ rawInput: 'add pnpm build is required' }, { signal })
    expect(add.kind).toBe('success')
    const search = await fake.published[0]!.handler.execute({ rawInput: 'search pnpm' }, { signal })
    expect(search.kind).toBe('success')
    expect(search.text).toContain('pnpm build is required')
  })

  it('registers cleanup in the scope and deactivate does not dispose twice', async () => {
    const { storage } = storageForTest()
    const fake = contextFor(storage)
    await activate(fake.context as never)
    expect(fake.cleanups).toHaveLength(2)

    for (const cleanup of fake.cleanups) await cleanup()
    for (const cleanup of fake.cleanups) await cleanup()
    await deactivate('test')
    expect(fake.publicationDisposals).toBe(1)
  })
})
