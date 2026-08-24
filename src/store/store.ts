/**
 * MemoryStore — the file-first facade used by the standard command.
 * Markdown files are authoritative; MEMORY.md is rebuilt as a derived index.
 * LocalStorage is used only for the small runtime toggle record.
 * @module dsh-code-memory/store/store
 */
import { ulid } from 'ulid'
import { MEMORY_BODY_MAX_CHARS, MEMORY_GLOBAL_INITIAL, memoryFrontmatterSchema } from '../types.js'
import type { JsonValue, Memory, MemoryFrontmatter, MemoryGlobal, MemoryScope, MemorySource, MemoryType } from '../types.js'
import { keywordRelevance, tokenize } from '../recall/keyword.js'
import { rankMemories } from '../recall/scorer.js'
import type { ScoredMemory } from '../recall/scorer.js'
import { pathsStale } from '../recall/staleness.js'
import { deleteMemoryFile, memoryFilePath, scanMemories, writeMemoryFile } from './files.js'
import { writeIndex } from './index-file.js'
import { scopeDir } from './paths.js'

/** Minimal standard LocalStorage contract used for runtime toggles only. */
export interface PluginStorage {
  get(input: { readonly key: string }): MaybePromise<{ readonly value: JsonValue | null }>
  set(input: { readonly key: string; readonly value: JsonValue }): MaybePromise<{ readonly stored: true }>
  delete(input: { readonly key: string }): MaybePromise<{ readonly deleted: boolean }>
}

type MaybePromise<T> = T | PromiseLike<T>

/** The small subset of options needed by the file-backed store. */
export interface MemoryStoreOptions {
  readonly scopes?: { readonly global?: boolean; readonly project?: boolean }
  readonly recall?: { readonly maxTokens?: number }
  readonly projectDir?: string
}

interface ResolvedMemoryStoreOptions {
  readonly scopes: { readonly global: boolean; readonly project: boolean }
  readonly recall: { readonly maxTokens: number }
  readonly projectDir: string
}

/** Repo-relative path lookalikes in prose: contain `/`, end in an extension, no URL scheme. */
const CONTENT_PATH_RE = /[\w.-]+(?:\/[\w.-]+)+\.[a-zA-Z0-9]{1,5}/gu

/** Version-string segment: v20.11.0, 3.11, 1.0.0-rc.1. */
const VERSION_SEGMENT_RE = /^v?\d+(?:\.\d+)+(?:-[\w.]+)?$/u

/** Domain-like leading segment: github.com, gitlab.io, … (URL without scheme). */
const DOMAIN_SEGMENT_RE = /^[\w-]+\.(?:com|org|net|io|dev|app|cn|edu|gov|ai|sh)$/u

/**
 * Extract file-path anchors from memory content (explicit `paths` input wins).
 * False positives rejected by context and shape: URLs (scheme before the
 * match, or a domain-like leading segment) and version strings
 * (node/v20.11.0) — both would anchor to paths that never exist and wrongly
 * mark the memory stale.
 */
export function extractContentPaths(content: string): string[] {
  const paths: string[] = []
  for (const match of content.matchAll(CONTENT_PATH_RE)) {
    const candidate = match[0]
    const before = content.slice(Math.max(0, (match.index ?? 0) - 3), match.index)
    if (before.endsWith('://') || before.endsWith('//')) continue
    if (candidate.includes('..')) continue
    const segments = candidate.split('/')
    if (DOMAIN_SEGMENT_RE.test(segments[0] ?? '')) continue
    if (segments.some((segment) => VERSION_SEGMENT_RE.test(segment))) continue
    paths.push(candidate.replace(/^\/+|\/+$/gu, ''))
  }
  return [...new Set(paths)].slice(0, 10)
}

export interface AddInput {
  readonly content: string
  readonly type: MemoryType
  readonly scope: MemoryScope
  readonly source: MemorySource
  readonly tags?: readonly string[]
  readonly importance?: number
  /** Code anchors; when omitted, repo-relative paths are extracted from content. */
  readonly paths?: readonly string[]
  readonly symbols?: readonly string[]
}

export interface AddResult {
  readonly memory: Memory
  /** Active same-scope memories that look related; the caller decides whether to supersede. */
  readonly conflicts: Memory[]
  /** True when the body had to be cut to MEMORY_BODY_MAX_CHARS. */
  readonly truncated: boolean
}

export interface ListFilter {
  readonly scope?: MemoryScope
  readonly type?: MemoryType
  /** Keep only memories carrying at least one of these tags. */
  readonly tags?: readonly string[]
  /** Include superseded memories (default: active only). */
  readonly all?: boolean
}

export interface ListResult {
  readonly memories: Memory[]
  readonly warnings: string[]
}

export class MemoryStore {
  private pluginStorage: PluginStorage | undefined
  private readonly config: ResolvedMemoryStoreOptions

  constructor(options: MemoryStoreOptions = {}) {
    this.config = {
      scopes: {
        global: options.scopes?.global ?? true,
        project: options.scopes?.project ?? true,
      },
      recall: {
        maxTokens: options.recall?.maxTokens ?? 1200,
      },
      projectDir: options.projectDir ?? '.dsh/memory',
    }
  }

  /** Attach the standard host storage used for toggles, never Markdown bodies. */
  attachPluginStorage(storage: PluginStorage): void {
    this.pluginStorage = storage
  }

  /** Remove the standard toggle backend when the activation scope closes. */
  detachPluginStorage(): void {
    this.pluginStorage = undefined
  }

  private dirFor(scope: MemoryScope, cwd: string): string {
    return scopeDir(scope, cwd, this.config.projectDir)
  }

  /** Absolute global-scope memory dir. */
  globalDir(): string {
    return this.dirFor('global', process.cwd())
  }

  /** Absolute project-scope memory dir for a workspace cwd. */
  projectDir(cwd: string): string {
    return this.dirFor('project', cwd)
  }

  private enabledScopes(): MemoryScope[] {
    const scopes: MemoryScope[] = []
    if (this.config.scopes.global) scopes.push('global')
    if (this.config.scopes.project) scopes.push('project')
    return scopes
  }

  /** Write a new Markdown memory, refresh the derived index, and report conflicts. */
  add(input: AddInput, cwd: string): AddResult {
    const dir = this.dirFor(input.scope, cwd)
    const truncated = input.content.trim().length > MEMORY_BODY_MAX_CHARS
    const body = input.content.trim().slice(0, MEMORY_BODY_MAX_CHARS)
    const now = new Date().toISOString()
    const id = `mem_${ulid()}`
    const frontmatter: MemoryFrontmatter = memoryFrontmatterSchema.parse({
      id,
      type: input.type,
      scope: input.scope,
      source: input.source,
      importance: input.importance ?? 3,
      created: now,
      lastConfirmed: now,
      status: 'active',
      tags: input.tags ?? [],
      paths: input.paths ?? extractContentPaths(body),
      symbols: input.symbols ?? [],
    })
    const file = writeMemoryFile(dir, frontmatter, body, memoryFilePath(input.type, id))
    const memory: Memory = { ...frontmatter, body, file }

    const { memories } = scanMemories(dir)
    const bodyTokens = tokenize(body)
    const inputTags = new Set((input.tags ?? []).map((tag) => tag.toLowerCase()))
    // Strong topical overlap is enough; a shared curated tag needs at least
    // weak topical overlap because tags alone are often too coarse.
    const conflicts = memories.filter((candidate) => {
      if (candidate.id === id || candidate.status !== 'active') return false
      const relevance = keywordRelevance(bodyTokens, candidate)
      if (relevance >= 0.5) return true
      const tagOverlap = candidate.tags.some((tag) => inputTags.has(tag.toLowerCase()))
      return tagOverlap && relevance >= 0.25
    })

    this.refreshIndex(input.scope, cwd, memories)
    return { memory, conflicts, truncated }
  }

  /** List memories across enabled scopes (or one), active first. */
  list(cwd: string, filter: ListFilter = {}): ListResult {
    const scopes = filter.scope === undefined ? this.enabledScopes() : [filter.scope]
    const memories: Memory[] = []
    const warnings: string[] = []
    for (const scope of scopes) {
      const scanned = scanMemories(this.dirFor(scope, cwd))
      warnings.push(...scanned.warnings.map((warning) => `[${scope}] ${warning}`))
      memories.push(...scanned.memories)
    }
    const wantedTags = filter.tags?.map((tag) => tag.toLowerCase())
    const filtered = memories.filter((memory) =>
      (filter.all === true || memory.status === 'active')
      && (filter.type === undefined || memory.type === filter.type)
      && (wantedTags === undefined || wantedTags.length === 0
        || memory.tags.some((tag) => wantedTags.includes(tag.toLowerCase()))))
    filtered.sort((a, b) =>
      (Number(a.status === 'superseded') - Number(b.status === 'superseded'))
      || (b.importance - a.importance)
      || b.lastConfirmed.localeCompare(a.lastConfirmed))
    return { memories: filtered, warnings }
  }

  /** Find one memory by id across enabled scopes. */
  get(id: string, cwd: string): Memory | undefined {
    for (const scope of this.enabledScopes()) {
      const found = scanMemories(this.dirFor(scope, cwd)).memories.find((memory) => memory.id === id)
      if (found !== undefined) return found
    }
    return undefined
  }

  /** Delete a memory file outright (distinct from supersede: no history kept). */
  remove(id: string, cwd: string): Memory | undefined {
    const memory = this.get(id, cwd)
    if (memory === undefined) return undefined
    deleteMemoryFile(this.dirFor(memory.scope, cwd), memory.file)
    this.refreshIndex(memory.scope, cwd)
    return memory
  }

  /**
   * Mark an existing memory superseded by a newer one — never delete: the
   * old file stays on disk with status/supersededBy updated, keeping the
   * timeline auditable.
   */
  supersede(oldId: string, replacement: Memory, cwd: string): Memory | undefined {
    const old = this.get(oldId, cwd)
    if (old === undefined) return undefined
    const updated: Memory = { ...old, status: 'superseded', supersededBy: replacement.id }
    const { body, file, ...rest } = updated
    const frontmatter: MemoryFrontmatter = { ...rest }
    writeMemoryFile(this.dirFor(old.scope, cwd), frontmatter, body, file)
    this.refreshIndex(old.scope, cwd)
    return updated
  }

  /**
   * Confirm a memory as still true: bump `lastConfirmed` to now, refreshing
   * its recency score. Same-day touches are no-ops to avoid index churn.
   */
  touch(id: string, cwd: string): Memory | undefined {
    const memory = this.get(id, cwd)
    if (memory === undefined || memory.status !== 'active') return undefined
    const now = new Date().toISOString()
    if (memory.lastConfirmed.slice(0, 10) === now.slice(0, 10)) return memory
    const updated: Memory = { ...memory, lastConfirmed: now }
    const { body, file, ...rest } = updated
    writeMemoryFile(this.dirFor(memory.scope, cwd), { ...rest }, body, file)
    this.refreshIndex(memory.scope, cwd)
    return updated
  }

  /** Keyword search across enabled scopes; relevance-ranked, active only. */
  search(queryText: string, cwd: string, filter: ListFilter = {}, nowMs = Date.now()): ScoredMemory[] {
    const { memories } = this.list(cwd, { ...filter, all: false })
    const ranked = rankMemories(memories, tokenize(queryText), nowMs)
    // Stale anchored memories remain visible but receive a half-score so a
    // vanished path cannot outrank a current match.
    let anyStale = false
    const adjusted = ranked.map((scored) => {
      if (!pathsStale(scored.memory, cwd)) return scored
      anyStale = true
      return { ...scored, score: scored.score * 0.5, stale: true as const }
    })
    return anyStale ? adjusted.sort((a, b) => b.score - a.score) : adjusted
  }

  /** Rewrite MEMORY.md for every enabled scope from the Markdown files. */
  rebuild(cwd: string): { indexes: string[]; warnings: string[] } {
    const indexes: string[] = []
    const warnings: string[] = []
    for (const scope of this.enabledScopes()) {
      const dir = this.dirFor(scope, cwd)
      const scanned = scanMemories(dir)
      warnings.push(...scanned.warnings.map((warning) => `[${scope}] ${warning}`))
      writeIndex(dir, scanned.memories, this.config.recall.maxTokens, scope)
      indexes.push(dir)
    }
    return { indexes, warnings }
  }

  private static parsePluginToggles(value: unknown): MemoryGlobal {
    let candidate = value
    if (typeof candidate === 'string') {
      try {
        candidate = JSON.parse(candidate) as unknown
      } catch {
        return MEMORY_GLOBAL_INITIAL
      }
    }
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return MEMORY_GLOBAL_INITIAL
    const record = candidate as Record<string, unknown>
    if (typeof record.enabled !== 'boolean') return MEMORY_GLOBAL_INITIAL
    return { enabled: record.enabled }
  }

  private async readPluginToggles(storage: PluginStorage): Promise<MemoryGlobal> {
    const result = await storage.get({ key: 'toggles' })
    return MemoryStore.parsePluginToggles(result?.value)
  }

  private async writePluginToggles(storage: PluginStorage, patch: Partial<MemoryGlobal>): Promise<boolean> {
    try {
      const current = await this.readPluginToggles(storage)
      const result = await storage.set({
        key: 'toggles',
        value: { ...current, ...patch },
      })
      return result?.stored === true
    } catch {
      return false
    }
  }

  /** Read the one JSON toggle record, or defaults when no host storage is attached. */
  async toggles(): Promise<MemoryGlobal> {
    const attached = this.pluginStorage
    return attached === undefined ? MEMORY_GLOBAL_INITIAL : this.readPluginToggles(attached)
  }

  /** Persist a toggle patch only through the attached standard LocalStorage. */
  async setToggles(patch: Partial<MemoryGlobal>): Promise<boolean> {
    const attached = this.pluginStorage
    return attached === undefined ? false : this.writePluginToggles(attached, patch)
  }

  private refreshIndex(scope: MemoryScope, cwd: string, alreadyScanned?: Memory[]): void {
    const dir = this.dirFor(scope, cwd)
    const memories = alreadyScanned ?? scanMemories(dir).memories
    writeIndex(dir, memories, this.config.recall.maxTokens, scope)
  }
}
