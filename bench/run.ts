// The benchmark: nest every job, record the figures, compare with a saved run.
//
//   npx vite-node bench/run.ts                          run, compare with bench/baseline.json
//   npx vite-node bench/run.ts -- --save                run and make this the new baseline
//   npx vite-node bench/run.ts -- --exp pairing         run with experiment switches on (comma-separated)
//   npx vite-node bench/run.ts -- --only skylark,case   only jobs whose id contains one of the words
//   npx vite-node bench/run.ts -- --repeat 3            time each job as the best of 3 runs
//   npx vite-node bench/run.ts -- --improve 100         with 100 extra "keep improving" passes per job
//   npx vite-node bench/run.ts -- --improve-seconds 5   keep improving for 5 s per job, as the app does by default
//   npx vite-node bench/run.ts -- --out file.json       also write the figures to a file
//   npx vite-node bench/run.ts -- --parallel 8          nest up to 8 jobs at a time, each in its own process
//   npx vite-node bench/run.ts -- --engine ts           on the TypeScript engine (default: wasm, the Rust one)
//
// Every job is nested with nest(): the same passes the app runs, one after the
// other, on the Rust engine as in the app (nest-core/pkg: run `npm run
// build:wasm` after changing the crate) or on the TypeScript one, which gives
// the same nests more slowly. Results are deterministic; only the times vary.
// With --parallel the jobs share the machine, so their times run longer and
// vary more: use it to compare stock, and a plain run to compare times.
//
// The figure compared is "stock consumed" (see measure() in lib.ts): sheets
// minus the leftover worth keeping, or strip length.
// Lower is better. Strip jobs with a published result also show their density
// (percent of the used strip covered) next to the best published one.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nest } from '../src/nest/nester'
import type { Experiments } from '../src/nest/nester'
import { BENCH_DIR, engineFor, jobAvailable, loadJob, measure, readManifest } from './lib'
import type { Job, Measured } from './lib'

interface Row {
  placed: number
  pieces: number
  sheets: number
  consumed: number
  ideal: number
  seconds: number
}
type Run = Record<string, Row>

const args = process.argv.slice(2)
const flag = (name: string): string | null => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] ?? '') : null
}
const experiments: Experiments = {}
for (const name of (flag('--exp') ?? '').split(',').filter(Boolean)) {
  ;(experiments as Record<string, boolean>)[name] = true
}
const only = (flag('--only') ?? '').split(',').filter(Boolean)
const repeat = Math.max(1, parseInt(flag('--repeat') ?? '1', 10) || 1)
const improveSeconds = parseFloat(flag('--improve-seconds') ?? '0') || 0
const improve = improveSeconds > 0 ? { ms: improveSeconds * 1000 } : Math.max(0, parseInt(flag('--improve') ?? '0', 10) || 0)
const engineKind = flag('--engine') === 'ts' ? 'ts' : 'wasm'
const parallel = Math.max(1, parseInt(flag('--parallel') ?? '1', 10) || 1)
// Set by the parent of a --parallel run: nest this one job and print its figures as JSON.
const only1 = flag('--job')
const baselineFile = join(BENCH_DIR, 'baseline.json')
const baseline: Run = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')) as Run) : {}

const group = (job: Job): string => (job.format === 'esicup' ? 'academic' : job.source === 'local' ? 'fixtures' : 'real')
const pad = (s: string, n: number): string => (s.length >= n ? s : s + ' '.repeat(n - s.length))
const lead = (s: string, n: number): string => (s.length >= n ? s : ' '.repeat(n - s.length) + s)
const fig = (v: number): string => (v >= 1000 ? v.toFixed(0) : v >= 100 ? v.toFixed(1) : v.toFixed(2))
const signed = (v: number): string => `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`

const manifest = readManifest()
const run: Run = {}
const summary = new Map<string, { n: number; logRatio: number; better: number; worse: number; logWaste: number; time: number; baseTime: number }>()

interface Outcome {
  row: Row
  m: Measured
}

function nestJob(job: Job): Outcome {
  const loaded = loadJob(job)
  const engine = engineFor(engineKind, loaded)
  let seconds = Infinity
  let res = nest(loaded.parts, loaded.opts, undefined, experiments, improve, engine)
  for (let i = 0; i < repeat; i++) {
    const t0 = performance.now()
    res = nest(loaded.parts, loaded.opts, undefined, experiments, improve, engine)
    seconds = Math.min(seconds, (performance.now() - t0) / 1000)
  }
  const m = measure(loaded, res)
  return { row: { placed: m.placed, pieces: m.pieces, sheets: m.sheets, consumed: m.consumed, ideal: m.ideal, seconds }, m }
}

/** The same in a process of its own: this script again, with --job. */
function nestJobApart(job: Job): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const pass = args.filter((a, i) => !['--parallel', '--only', '--out', '--save'].includes(a) && !['--parallel', '--only', '--out'].includes(args[i - 1]))
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], fileURLToPath(import.meta.url), '--', ...pass, '--job', job.id], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.on('error', reject)
    child.on('exit', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('{"row"'))
      if (code === 0 && line) resolve(JSON.parse(line) as Outcome)
      else reject(new Error(`job ${job.id} failed (exit ${code})`))
    })
  })
}

function printJob(job: Job, { row, m }: Outcome): void {
  const seconds = row.seconds
  run[job.id] = row

  const base = baseline[job.id]
  // A run that places fewer parts is worse whatever stock it used.
  const comparable = base && base.placed === row.placed
  const ratio = comparable ? row.consumed / base.consumed : null
  const s = summary.get(group(job)) ?? { n: 0, logRatio: 0, better: 0, worse: 0, logWaste: 0, time: 0, baseTime: 0 }
  s.n++
  s.logWaste += Math.log(row.consumed / row.ideal)
  s.time += seconds
  s.baseTime += base?.seconds ?? seconds
  if (ratio != null) {
    s.logRatio += Math.log(ratio)
    if (ratio < 1 - 1e-9) s.better++
    if (ratio > 1 + 1e-9) s.worse++
  } else if (base) {
    if (row.placed > base.placed) s.better++
    else s.worse++
  }
  summary.set(group(job), s)

  const vsBase = !base ? '' : !comparable ? `placed ${row.placed - base.placed > 0 ? '+' : ''}${row.placed - base.placed}` : Math.abs(ratio! - 1) < 1e-9 ? '=' : signed(ratio! - 1)
  // Density, as the literature reports it, next to the best published one.
  const vsBest = job.reference && m.length != null ? `${(m.utilization * 100).toFixed(1)} / ${job.reference.best.toFixed(1)}` : ''
  console.log(
    `${pad(job.id, 26)}${lead(`${m.placed}/${m.pieces}`, 10)}${lead(m.length != null ? '-' : String(m.sheets), 8)}${lead(fig(m.consumed), 11)}${lead(vsBase, 9)}${lead(fig(m.ideal), 10)}${lead(vsBest, 15)}${lead(seconds.toFixed(2) + 's', 8)}`
  )
}

if (only1 != null) {
  const job = manifest.jobs.find((j) => j.id === only1)
  if (!job) throw new Error(`no job ${only1}`)
  console.log(JSON.stringify(nestJob(job)))
  process.exit(0)
}

console.log(
  `${pad('job', 26)}${lead('placed', 10)}${lead('sheets', 8)}${lead('consumed', 11)}${lead('vs base', 9)}${lead('no waste', 10)}${lead('density/best', 15)}${lead('time', 8)}`
)
const wanted = manifest.jobs.filter((job) => !only.length || only.some((w) => job.id.includes(w)))
// Jobs are started in order, up to `parallel` at a time, and printed in order.
const started: (Promise<Outcome> | null)[] = []
let running = 0
let next = 0
const startMore = (): void => {
  while (running < parallel && next < wanted.length) {
    const job = wanted[next++]
    if (!jobAvailable(job)) {
      started.push(null)
      continue
    }
    running++
    const p = parallel > 1 ? nestJobApart(job) : Promise.resolve().then(() => nestJob(job))
    started.push(p)
    void p.then(
      () => {
        running--
        startMore()
      },
      () => {}
    )
  }
}
for (let i = 0; i < wanted.length; i++) {
  startMore()
  const p = started[i]
  if (!p) console.log(`${pad(wanted[i].id, 26)}  files missing (run: npm run bench:fetch)`)
  else printJob(wanted[i], await p)
}

console.log('')
for (const [name, s] of summary) {
  const change = Object.keys(baseline).length ? `, stock vs baseline ${signed(Math.exp(s.logRatio / s.n) - 1)} (${s.better} better, ${s.worse} worse)` : ''
  console.log(
    `${pad(name, 10)} ${s.n} jobs: stock ${signed(Math.exp(s.logWaste / s.n) - 1)} above no-waste on average${change}, time ${s.time.toFixed(1)}s` +
      (Object.keys(baseline).length ? ` (baseline ${s.baseTime.toFixed(1)}s)` : '')
  )
}
const outFile = flag('--out')
if (outFile) writeFileSync(outFile, JSON.stringify(run, null, 2) + '\n')
if (args.includes('--save')) {
  writeFileSync(baselineFile, JSON.stringify(run, null, 2) + '\n')
  console.log(`\nsaved as the new baseline: ${baselineFile}`)
}
