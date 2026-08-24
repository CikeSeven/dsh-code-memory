/**
 * Community v0.15 standard Host facet for dsh-code-memory.
 *
 * The facet deliberately exposes only the standard lifecycle surface. Markdown
 * files remain the memory source of truth; the host LocalStorage contract is
 * used for one JSON toggle record.
 * @module dsh-code-memory
 */
import { createMemoryCommandHandler } from './commands.js'
import { MemoryStore } from './store/store.js'
import type { JsonValue } from './types.js'

type MaybePromise<T> = T | PromiseLike<T>

export interface ProtocolReference {
  readonly apiVersion: string
  readonly kind: string
}

export interface ActivationScope {
  readonly signal: AbortSignal
  add(dispose: () => void | Promise<void>): () => void
}

export interface LocalStorage {
  get(input: { readonly key: string }): MaybePromise<{ readonly value: JsonValue | null }>
  set(input: { readonly key: string; readonly value: JsonValue }): MaybePromise<{ readonly stored: true }>
  delete(input: { readonly key: string }): MaybePromise<{ readonly deleted: boolean }>
}

export interface CommandHandler {
  execute(
    input: { readonly rawInput: string },
    context: { readonly signal: AbortSignal },
  ): { readonly kind: 'success' | 'error'; readonly text?: string } | Promise<{ readonly kind: 'success' | 'error'; readonly text?: string }>
}

export interface ActivationContext {
  readonly scope: ActivationScope
  readonly protocols: {
    client<T = unknown>(reference: ProtocolReference): T | undefined
  }
  readonly extensions: {
    publish<T>(reference: ProtocolReference, name: string, handler: T): () => void
  }
}

export interface FacetModule {
  activate(context: ActivationContext): void | Promise<void>
  deactivate?(reason: string): void | Promise<void>
}

const STORAGE_REFERENCE: ProtocolReference = Object.freeze({
  apiVersion: 'storage.dsh/v1alpha1',
  kind: 'LocalStorage',
})

const COMMAND_REFERENCE: ProtocolReference = Object.freeze({
  apiVersion: 'commands.dsh/v1alpha1',
  kind: 'Command',
})

type FacetActivationErrorCode = 'REQUIRED_PROTOCOL_UNAVAILABLE'

class FacetActivationError extends Error {
  readonly code: FacetActivationErrorCode = 'REQUIRED_PROTOCOL_UNAVAILABLE'
  readonly reference: ProtocolReference
  readonly contract: ProtocolReference
  readonly details: Readonly<{
    readonly code: FacetActivationErrorCode
    readonly reference: ProtocolReference
  }>

  constructor(reference: ProtocolReference) {
    super(`Required protocol ${reference.apiVersion}#${reference.kind} is unavailable`)
    this.name = 'FacetActivationError'
    this.reference = reference
    this.contract = reference
    this.details = Object.freeze({ code: this.code, reference })
  }
}

function isLocalStorage(value: unknown): value is LocalStorage {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.get === 'function'
    && typeof candidate.set === 'function'
    && typeof candidate.delete === 'function'
}

/** Activate one standard host facet instance. */
export async function activate(context: ActivationContext): Promise<void> {
  const storage = context.protocols.client<LocalStorage>(STORAGE_REFERENCE)
  if (!isLocalStorage(storage)) throw new FacetActivationError(STORAGE_REFERENCE)

  const store = new MemoryStore()
  store.attachPluginStorage(storage)
  context.scope.add(() => store.detachPluginStorage())

  const handler: CommandHandler = createMemoryCommandHandler(store, process.cwd())
  const publicationDisposer = context.extensions.publish(COMMAND_REFERENCE, 'memory', handler)
  context.scope.add(publicationDisposer)
}

/**
 * Resource cleanup belongs to the activation scope. The lifecycle coordinator
 * calls this hook separately, so it intentionally does not dispose anything a
 * second time.
 */
export async function deactivate(_reason: string): Promise<void> {
  // The scope owns publication and storage cleanup.
}

const facet: FacetModule = { activate, deactivate }

export default facet
