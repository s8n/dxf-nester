#!/usr/bin/env node
// Fetch the benchmark files named in manifest.json into bench/data/<source>/.
//
//   node bench/fetch.mjs            fetch every source that is not there yet
//   node bench/fetch.mjs voron0     fetch only the named sources
//   node bench/fetch.mjs --force    fetch again even if present
//
// Third-party drawings are not committed to this repository: several of them
// may be downloaded but not redistributed. Each source is pinned to an exact
// commit, and only the listed paths are downloaded (a blobless, sparse
// checkout), so the big repositories they live in are not pulled in whole.
// Needs git; nothing else.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const dataDir = join(here, 'data')
const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'))

const args = process.argv.slice(2)
const force = args.includes('--force')
const wanted = args.filter((arg) => !arg.startsWith('--'))
for (const name of wanted) {
  if (!manifest.sources[name]) {
    console.error(`unknown source "${name}". Known: ${Object.keys(manifest.sources).join(', ')}`)
    process.exit(1)
  }
}

const git = (cwd, ...gitArgs) =>
  execFileSync('git', gitArgs, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Without this a repository that uses Git LFS aborts the checkout when the
    // LFS objects cannot be fetched; with it such files arrive as pointer stubs.
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT: '0' },
  })
    .toString()
    .trim()

let failed = 0
for (const [name, source] of Object.entries(manifest.sources)) {
  if (!source.repo) continue // files that live in this repository
  if (wanted.length && !wanted.includes(name)) continue
  const dir = join(dataDir, name)
  const present = source.paths.every((p) => existsSync(join(dir, p)))
  if (present && !force) {
    console.log(`${name}: already there`)
    continue
  }
  try {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q')
    git(dir, 'remote', 'add', 'origin', source.repo)
    // The pinned commit only, and no file contents until checkout asks for them.
    git(dir, 'fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', source.commit)
    git(dir, 'checkout', '-q', 'FETCH_HEAD', '--', ...source.paths)
    console.log(`${name}: fetched ${source.paths.length} path(s) at ${source.commit.slice(0, 7)} (${source.license})`)
  } catch (err) {
    failed++
    const detail = (err.stderr?.toString() || err.message).trim().split('\n').pop()
    console.error(`${name}: FAILED - ${detail}`)
  }
}
if (failed) {
  console.error(`\n${failed} source(s) could not be fetched; jobs that need them will be skipped.`)
  process.exit(1)
}
