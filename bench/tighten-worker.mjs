// One tightening run for bench/show.ts, on a thread of its own: the app gives
// each of its runs a worker, and so does the page builder, so that the times
// on the benchmark page are those of the runs side by side, as in the app.
//
// workerData: { parts, opts, from, moves, seed } (NestPart[], NestOptions, the
// NestResult to tighten, the budget in moves, the run's seed). Posts
// { best, done }: the run's best NestResult and the moves it made.

import { readFileSync } from 'node:fs'
import { workerData, parentPort } from 'node:worker_threads'
import { initSync, NestSession } from '../nest-core/pkg/nest_core.js'

initSync({ module: readFileSync(new URL('../nest-core/pkg/nest_core_bg.wasm', import.meta.url)) })
const { parts, opts, from, moves, seed } = workerData
const session = new NestSession(JSON.stringify(parts), JSON.stringify(opts), '')
session.beginTighten(JSON.stringify(from), moves, seed)
const { done } = JSON.parse(session.runPhase(moves))
const best = JSON.parse(session.phaseBest())
session.endPhase()
session.free()
parentPort.postMessage({ best, done })
