// Write jobs as the nester takes them, one JSON file per job: { id, parts, opts }.
// For running the Rust core natively (nest-core/examples/squeeze.rs).
//
//   npx vite-node bench/dump.ts -- --only esicup --out /some/dir

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { jobAvailable, loadJob, readManifest } from './lib'

const args = process.argv.slice(2)
const flag = (name: string): string | null => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] ?? '') : null
}
const only = (flag('--only') ?? '').split(',').filter(Boolean)
const out = flag('--out')
if (!out) throw new Error('--out <dir> is required')
mkdirSync(out, { recursive: true })
for (const job of readManifest().jobs) {
  if (only.length && !only.some((word) => job.id.includes(word))) continue
  if (!jobAvailable(job)) continue
  const { parts, opts } = loadJob(job)
  writeFileSync(join(out, `${job.id}.json`), JSON.stringify({ id: job.id, parts, opts }))
  console.log(job.id)
}
