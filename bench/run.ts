// The benchmark: nest every job, record the figures, compare with a saved run.
//
//   npx vite-node bench/run.ts                          run, compare with bench/baseline.json
//   npx vite-node bench/run.ts -- --save                run and make this the new baseline
//   npx vite-node bench/run.ts -- --only skylark,case   only jobs whose id contains one of the words
//   npx vite-node bench/run.ts -- --repeat 3            time each job as the best of 3 runs
//   npx vite-node bench/run.ts -- --improve 100         with 100 extra "keep improving" passes per job
//   npx vite-node bench/run.ts -- --out file.json       also write the figures to a file
//   npx vite-node bench/run.ts -- --parallel 8          nest up to 8 jobs at a time, each in its own process
//   npx vite-node bench/run.ts -- --squeeze 100000      then push-apart for 100000 moves (strip jobs and jobs without a sheet; see nest-core/src/squeeze.rs)
//   npx vite-node bench/run.ts -- --squeeze-runs 8      with --squeeze: that many runs with their own seeds, keeping the best (the app makes 8)
//
// Every job is nested with nest(): the same passes the app runs, one after the
// other, on the Rust core as built into nest-core/pkg (run `npm run
// build:wasm` after changing the crate). Results are deterministic; only the
// times vary.
// With --parallel the jobs share the machine, so their times run longer and
// vary more: use it to compare stock, and a plain run to compare times.
//
// The figure compared is "stock consumed" (see measure() in lib.ts): sheets
// minus the leftover worth keeping, or strip length, or (a job without a sheet)
// the area of the nest's bounding box.
// Lower is better. Strip jobs with a published result also show their density
// (percent of the used strip covered) next to the best published one.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BENCH_DIR, jobAvailable, loadJob, measure, nestJob, readManifest } from './lib'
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
const only = (flag('--only') ?? '').split(',').filter(Boolean)
const repeat = Math.max(1, parseInt(flag('--repeat') ?? '1', 10) || 1)
const improve = Math.max(0, parseInt(flag('--improve') ?? '0', 10) || 0)
const parallel = Math.max(1, parseInt(flag('--parallel') ?? '1', 10) || 1)
const squeeze = Math.max(0, parseInt(flag('--squeeze') ?? '0', 10) || 0)
const squeezeRuns = Math.max(1, parseInt(flag('--squeeze-runs') ?? '1', 10) || 1)
// Set by the parent of a --parallel run: nest this one job and print its figures as JSON.
const only1 = flag('--job')
const baselineFile = join(BENCH_DIR, 'baseline.json')
const baseline: Run = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')) as Run) : {}

const group = (job: Job): string => (job.format === 'esicup' ? 'academic' : job.source === 'local' ? 'fixtures' : 'real')
const pad = (text: string, width: number): string => (text.length >= width ? text : text + ' '.repeat(width - text.length))
const lead = (text: string, width: number): string => (text.length >= width ? text : ' '.repeat(width - text.length) + text)
const fig = (value: number): string => (value >= 1000 ? value.toFixed(0) : value >= 100 ? value.toFixed(1) : value.toFixed(2))
const signed = (fraction: number): string => `${fraction > 0 ? '+' : ''}${(fraction * 100).toFixed(1)}%`

const manifest = readManifest()
const run: Run = {}
const summary = new Map<string, { n: number; logRatio: number; better: number; worse: number; logWaste: number; time: number; baseTime: number }>()

interface Outcome {
  row: Row
  m: Measured
}

function runJob(job: Job): Outcome {
  const loaded = loadJob(job)
  if (squeeze > 0) {
    loaded.opts.squeeze = squeeze
    loaded.opts.squeezeRuns = squeezeRuns
  }
  let seconds = Infinity
  // One run first to warm up, unless this is a --parallel run, whose times
  // are rough anyway: there it would only double the wait.
  let result = only1 == null ? nestJob(loaded, improve) : null
  for (let i = 0; i < repeat; i++) {
    const start = performance.now()
    result = nestJob(loaded, improve)
    seconds = Math.min(seconds, (performance.now() - start) / 1000)
  }
  const measured = measure(loaded, result!)
  return { row: { placed: measured.placed, pieces: measured.pieces, sheets: measured.sheets, consumed: measured.consumed, ideal: measured.ideal, seconds }, m: measured }
}

/** The same in a process of its own: this script again, with --job. */
function nestJobApart(job: Job): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const pass = args.filter((a, i) => !['--parallel', '--only', '--out', '--save'].includes(a) && !['--parallel', '--only', '--out'].includes(args[i - 1]))
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], fileURLToPath(import.meta.url), '--', ...pass, '--job', job.id], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()))
    child.on('error', reject)
    child.on('exit', (code) => {
      const line = out.split('\n').find((outputLine) => outputLine.startsWith('{"row"'))
      if (code === 0 && line) resolve(JSON.parse(line) as Outcome)
      else reject(new Error(`job ${job.id} failed (exit ${code})`))
    })
  })
}

function printJob(job: Job, { row, m: measured }: Outcome): void {
  const seconds = row.seconds
  run[job.id] = row

  const base = baseline[job.id]
  // A run that places fewer parts is worse whatever stock it used.
  const comparable = base && base.placed === row.placed
  const ratio = comparable ? row.consumed / base.consumed : null
  const totals = summary.get(group(job)) ?? { n: 0, logRatio: 0, better: 0, worse: 0, logWaste: 0, time: 0, baseTime: 0 }
  totals.n++
  totals.logWaste += Math.log(row.consumed / row.ideal)
  totals.time += seconds
  totals.baseTime += base?.seconds ?? seconds
  if (ratio != null) {
    totals.logRatio += Math.log(ratio)
    if (ratio < 1 - 1e-9) totals.better++
    if (ratio > 1 + 1e-9) totals.worse++
  } else if (base) {
    if (row.placed > base.placed) totals.better++
    else totals.worse++
  }
  summary.set(group(job), totals)

  const vsBase = !base ? '' : !comparable ? `placed ${row.placed - base.placed > 0 ? '+' : ''}${row.placed - base.placed}` : Math.abs(ratio! - 1) < 1e-9 ? '=' : signed(ratio! - 1)
  // Density, as the literature reports it, next to the best published one.
  // (Strip jobs without one, the real jobs on a strip, show their density alone.)
  const vsBest = measured.mode !== 'sheets' ? `${(measured.utilization * 100).toFixed(1)} / ${job.reference ? job.reference.best.toFixed(1) : '–'}` : ''
  console.log(
    `${pad(job.id, 26)}${lead(`${measured.placed}/${measured.pieces}`, 10)}${lead(measured.mode !== 'sheets' ? '-' : String(measured.sheets), 8)}${lead(fig(measured.consumed), 11)}${lead(vsBase, 9)}${lead(fig(measured.ideal), 10)}${lead(vsBest, 15)}${lead(seconds.toFixed(2) + 's', 8)}`
  )
}

if (only1 != null) {
  const job = manifest.jobs.find((j) => j.id === only1)
  if (!job) throw new Error(`no job ${only1}`)
  console.log(JSON.stringify(runJob(job)))
  process.exit(0)
}

console.log(
  `${pad('job', 26)}${lead('placed', 10)}${lead('sheets', 8)}${lead('consumed', 11)}${lead('vs base', 9)}${lead('no waste', 10)}${lead('density/best', 15)}${lead('time', 8)}`
)
const wanted = manifest.jobs.filter((job) => !only.length || only.some((word) => job.id.includes(word)))
// Up to `parallel` jobs run at a time. With several, the longest go first (by
// their time in the baseline), so that the run does not end on one long job
// with the other cores idle; the rows are printed in the manifest's order.
const outcomes = new Map<number, Promise<Outcome>>()
const inFlight = new Set<Promise<unknown>>()
const queue = wanted.map((_, i) => i).filter((i) => jobAvailable(wanted[i]))
if (parallel > 1) queue.sort((a, b) => (baseline[wanted[b].id]?.seconds ?? Infinity) - (baseline[wanted[a].id]?.seconds ?? Infinity) || a - b)
let running = 0
const startMore = (): void => {
  while (running < parallel && queue.length > 0) {
    const job = wanted[queue.shift()!]
    running++
    const done = parallel > 1 ? nestJobApart(job) : Promise.resolve().then(() => runJob(job))
    outcomes.set(wanted.indexOf(job), done)
    const settled: Promise<unknown> = done.then(
      () => {},
      () => {}
    )
    inFlight.add(settled)
    void settled.then(() => {
      inFlight.delete(settled)
      running--
      startMore()
    })
  }
}
for (let i = 0; i < wanted.length; i++) {
  if (!jobAvailable(wanted[i])) {
    console.log(`${pad(wanted[i].id, 26)}  files missing (run: npm run bench:fetch)`)
    continue
  }
  // A job further down the queue starts as soon as one before it finishes.
  startMore()
  while (!outcomes.has(i)) await Promise.race(inFlight)
  printJob(wanted[i], await outcomes.get(i)!)
}

console.log('')
for (const [name, totals] of summary) {
  const change = Object.keys(baseline).length ? `, stock vs baseline ${signed(Math.exp(totals.logRatio / totals.n) - 1)} (${totals.better} better, ${totals.worse} worse)` : ''
  console.log(
    `${pad(name, 10)} ${totals.n} jobs: stock ${signed(Math.exp(totals.logWaste / totals.n) - 1)} above no-waste on average${change}, time ${totals.time.toFixed(1)}s` +
      (Object.keys(baseline).length ? ` (baseline ${totals.baseTime.toFixed(1)}s)` : '')
  )
}
const outFile = flag('--out')
if (outFile) writeFileSync(outFile, JSON.stringify(run, null, 2) + '\n')
if (args.includes('--save')) {
  writeFileSync(baselineFile, JSON.stringify(run, null, 2) + '\n')
  console.log(`\nsaved as the new baseline: ${baselineFile}`)
}
