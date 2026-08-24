#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const manifestPath = resolve(root, 'dsh-plugin.json')
const packagePath = resolve(root, 'package.json')
const schemaUrl = 'https://dsh.community/schemas/dsh-plugin-0.15.json'
const commandId = 'com.dsh-tui-ecosystem.dsh-code-memory.memory'
const componentId = 'com.dsh-tui-ecosystem.dsh-code-memory'

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

function record(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be non-empty`)
  return value
}

function packageIncludes(files, entry) {
  return files.some((pattern) => {
    if (pattern === entry) return true
    const normalized = pattern.replaceAll('\\', '/').replace(/\/$/u, '')
    return normalized !== '' && (entry.startsWith(`${normalized}/`) || entry === `${normalized}/**`)
  })
}

function checkLocalStructure(manifest, packageJson) {
  const manifestObject = record(manifest, 'dsh-plugin.json')
  const packageObject = record(packageJson, 'package.json')
  if (manifestObject.$schema !== schemaUrl) throw new Error(`manifest.$schema must be ${schemaUrl}`)
  if (manifestObject.manifestVersion !== '0.15') throw new Error('manifest.manifestVersion must be 0.15')

  const id = nonEmpty(manifestObject.id, 'manifest.id')
  if (!/^[a-z][a-z0-9]*(?:[.-][a-z0-9][a-z0-9-]*)+$/u.test(id)) {
    throw new Error('manifest.id must be namespaced')
  }
  if (manifestObject.name !== packageObject.name) throw new Error('manifest.name must match package.name')
  if (manifestObject.version !== packageObject.version) throw new Error('manifest.version must match package.version')

  const facets = record(manifestObject.facets, 'manifest.facets')
  const host = record(facets.host, 'manifest.facets.host')
  const entry = nonEmpty(host.entry, 'manifest.facets.host.entry')
  nonEmpty(host.apiVersion, 'manifest.facets.host.apiVersion')
  const files = packageObject.files
  if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) {
    throw new Error('package.files must be an array of strings')
  }
  if (!packageIncludes(files, entry)) throw new Error(`host entry ${entry} is not included by package.files`)

  const requires = record(manifestObject.requires, 'manifest.requires')
  if (!Array.isArray(requires.contracts)) throw new Error('manifest.requires.contracts must be an array')
  const expectedContracts = new Set([
    'commands.dsh/v1alpha1\0Command',
    'storage.dsh/v1alpha1\0LocalStorage',
  ])
  if (requires.contracts.length !== expectedContracts.size) {
    throw new Error('manifest.requires.contracts must contain exactly Command and LocalStorage')
  }
  const contractKeys = new Set()
  for (const [index, contractValue] of requires.contracts.entries()) {
    const contract = record(contractValue, `manifest.requires.contracts[${index}]`)
    const apiVersion = nonEmpty(contract.apiVersion, `manifest.requires.contracts[${index}].apiVersion`)
    const kind = nonEmpty(contract.kind, `manifest.requires.contracts[${index}].kind`)
    const key = `${apiVersion}\0${kind}`
    if (contractKeys.has(key)) throw new Error(`duplicate required contract ${apiVersion} ${kind}`)
    if (!expectedContracts.has(key)) throw new Error(`unexpected required contract ${apiVersion} ${kind}`)
    if (contract.optional === true || contract.fallback !== undefined) {
      throw new Error(`required contract ${apiVersion} ${kind} must not declare optional/fallback`)
    }
    contractKeys.add(key)
  }
  if (contractKeys.size !== expectedContracts.size) throw new Error('manifest.requires.contracts is incomplete')

  const contributes = record(manifestObject.contributes, 'manifest.contributes')
  if (!Array.isArray(contributes.commands)) throw new Error('manifest.contributes.commands must be an array')
  const commandIds = new Set()
  for (const [index, commandValue] of contributes.commands.entries()) {
    const command = record(commandValue, `manifest.contributes.commands[${index}]`)
    const idValue = nonEmpty(command.id, `manifest.contributes.commands[${index}].id`)
    nonEmpty(command.title, `manifest.contributes.commands[${index}].title`)
    if (commandIds.has(idValue)) throw new Error(`duplicate command contribution id ${idValue}`)
    commandIds.add(idValue)
  }
  if (!commandIds.has(commandId)) throw new Error(`manifest.contributes.commands must include ${commandId}`)

  if (!Array.isArray(manifestObject.permissions)) throw new Error('manifest.permissions must be an array')
  const expectedPermissions = new Map([
    ['commands.invoke\0' + commandId, 'invoke the declared /memory command'],
    ['storage.local.read\0' + componentId, 'read the component toggle record'],
    ['storage.local.write\0' + componentId, 'write the component toggle record'],
  ])
  const permissionKeys = new Set()
  for (const [index, permissionValue] of manifestObject.permissions.entries()) {
    const permission = record(permissionValue, `manifest.permissions[${index}]`)
    const name = nonEmpty(permission.name, `manifest.permissions[${index}].name`)
    const scope = nonEmpty(permission.scope, `manifest.permissions[${index}].scope`)
    const reason = nonEmpty(permission.reason, `manifest.permissions[${index}].reason`)
    const key = `${name}\0${scope}`
    if (permissionKeys.has(key)) throw new Error(`duplicate permission ${name} for ${scope}`)
    if (!expectedPermissions.has(key)) throw new Error(`unexpected permission ${name} for ${scope}`)
    if (expectedPermissions.get(key) !== reason) throw new Error(`unexpected reason for ${name} ${scope}`)
    permissionKeys.add(key)
  }
  if (permissionKeys.size !== expectedPermissions.size) throw new Error('manifest.permissions is incomplete')

  if (manifestObject.subscriptions !== undefined) {
    if (!Array.isArray(manifestObject.subscriptions) || manifestObject.subscriptions.length > 0) {
      throw new Error('manifest.subscriptions must be absent or empty for this facet')
    }
  }
}

async function loadManifestParser() {
  try {
    const module = await import('@dsh-std/manifest')
    if (typeof module.parseManifest !== 'function' || typeof module.projectManifest !== 'function') return undefined
    return module
  } catch {
    return undefined
  }
}

async function main() {
  const manifestSource = readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(manifestSource)
  const packageJson = readJson(packagePath)
  checkLocalStructure(manifest, packageJson)

  const parser = await loadManifestParser()
  if (parser !== undefined) {
    const parsed = parser.parseManifest(manifestSource, { source: 'dsh-plugin.json' })
    parser.projectManifest(parsed)
    console.log('validate:manifest: ok (parsed and projected with @dsh-std/manifest)')
  } else {
    console.log('validate:manifest: ok (local structure checks; full conformance not checked because @dsh-std/manifest is unavailable)')
  }
}

main().catch((error) => {
  console.error(`validate:manifest: failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
