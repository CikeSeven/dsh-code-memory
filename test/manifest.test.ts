import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

type Contract = {
  apiVersion: string
  kind: string
  optional?: boolean
  fallback?: string
}

type Permission = {
  name: string
  scope: string
  reason: string
}

type Manifest = {
  $schema: string
  manifestVersion: string
  id: string
  name: string
  version: string
  facets: { host: { entry: string; apiVersion: string } }
  requires: { contracts: Contract[] }
  permissions: Permission[]
  contributes: { commands: { id: string; title: string; description: string }[] }
  subscriptions?: string[]
  license: string
  source: { repository: string }
}

const manifest = JSON.parse(readFileSync(new URL('../dsh-plugin.json', import.meta.url), 'utf8')) as Manifest
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  name: string
  version: string
  files: string[]
}

function isPackaged(files: string[], entry: string): boolean {
  return files.some((pattern) => entry === pattern || entry.startsWith(`${pattern.replace(/\/$/u, '')}/`))
}

describe('dsh-plugin.json', () => {
  it('declares the Community v0.15 static host manifest', () => {
    expect(manifest.$schema).toBe('https://dsh.community/schemas/dsh-plugin-0.15.json')
    expect(manifest.manifestVersion).toBe('0.15')
    expect(manifest.id).toBe('com.dsh-tui-ecosystem.dsh-code-memory')
    expect(manifest.facets.host).toEqual({ entry: 'lib/index.js', apiVersion: 'v1alpha1' })
    expect(manifest.license).toBe('BSD-3-Clause')
    expect(manifest.source.repository).toContain('github.com/dsh-tui-ecosystem/dsh-code-memory')
  })

  it('keeps manifest identity and version synchronized with package.json', () => {
    expect(manifest.name).toBe(packageJson.name)
    expect(manifest.version).toBe(packageJson.version)
  })

  it('keeps the static host entry inside the published files', () => {
    expect(isPackaged(packageJson.files, manifest.facets.host.entry)).toBe(true)
    expect(packageJson.files).toContain('dsh-plugin.json')
  })

  it('declares only required Command and LocalStorage contracts', () => {
    expect(manifest.requires.contracts).toEqual([
      { apiVersion: 'commands.dsh/v1alpha1', kind: 'Command' },
      { apiVersion: 'storage.dsh/v1alpha1', kind: 'LocalStorage' },
    ])
    expect(manifest.requires.contracts.every((contract) => contract.optional !== true && contract.fallback === undefined)).toBe(true)
  })

  it('declares standard permissions for the contribution and component scopes', () => {
    expect(manifest.contributes.commands).toEqual([
      expect.objectContaining({
        id: 'com.dsh-tui-ecosystem.dsh-code-memory.memory',
        title: '/memory',
      }),
    ])
    expect(manifest.permissions).toEqual([
      {
        name: 'commands.invoke',
        scope: 'com.dsh-tui-ecosystem.dsh-code-memory.memory',
        reason: 'invoke the declared /memory command',
      },
      {
        name: 'storage.local.read',
        scope: 'com.dsh-tui-ecosystem.dsh-code-memory',
        reason: 'read the component toggle record',
      },
      {
        name: 'storage.local.write',
        scope: 'com.dsh-tui-ecosystem.dsh-code-memory',
        reason: 'write the component toggle record',
      },
    ])
    expect(manifest.subscriptions ?? []).toEqual([])
  })
})
