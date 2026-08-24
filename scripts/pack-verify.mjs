#!/usr/bin/env node

import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const requiredFiles = ['dsh-plugin.json', 'lib/index.js']
const forbiddenPackagePath = /(?:^|\/)(?:test|tests|src|docs|\.github)(?:\/|$)/u

function ensureHostEntry() {
  if (existsSync(resolve(root, 'lib/index.js'))) return
  const result = spawnSync(pnpm, ['build'], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'inherit',
  })
  if (result.error) throw new Error(`could not build host entry: ${result.error.message}`, { cause: result.error })
  if (result.status !== 0) throw new Error('pnpm build failed while preparing the pack verification')
}

function parsePackJson(output) {
  const text = output.trim()
  try {
    return JSON.parse(text)
  } catch {
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== '{' && text[index] !== '[') continue
      try {
        return JSON.parse(text.slice(index))
      } catch {
        // Continue until the JSON payload begins.
      }
    }
  }
  throw new Error('pnpm pack --dry-run --json did not return valid JSON')
}

function filesFromPackResult(value) {
  const result = Array.isArray(value) ? value[0] : value
  if (typeof result !== 'object' || result === null || !Array.isArray(result.files)) {
    throw new Error('pnpm pack --dry-run --json returned no file list')
  }
  const files = result.files.map((file) => {
    if (typeof file !== 'object' || file === null || typeof file.path !== 'string') {
      throw new Error('pnpm pack --dry-run --json returned an invalid file entry')
    }
    return file.path.replaceAll('\\', '/')
  })
  return files
}

function main() {
  ensureHostEntry()
  const result = spawnSync(pnpm, ['pack', '--dry-run', '--json'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.error) throw new Error(`could not run pnpm pack: ${result.error.message}`, { cause: result.error })
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`pnpm pack --dry-run failed${detail === '' ? '' : `: ${detail}`}`)
  }

  const files = filesFromPackResult(parsePackJson(result.stdout ?? ''))
  const missing = requiredFiles.filter((file) => !files.includes(file))
  if (missing.length > 0) throw new Error(`tarball is missing: ${missing.join(', ')}`)
  const leaked = files.filter((file) => forbiddenPackagePath.test(file))
  if (leaked.length > 0) throw new Error(`tarball contains forbidden paths: ${leaked.join(', ')}`)

  console.log(`pack:verify: ok (${files.length} files; required files present; no source/test/docs/.github leaks)`)
}

try {
  main()
} catch (error) {
  console.error(`pack:verify: failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
