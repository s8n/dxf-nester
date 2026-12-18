import { createNestContext, finalizeNest, runPassSpec } from './nester'
import type { NestContext, NestOptions, NestPart, NestResult, PassResult, PassSpec } from './nester'
import { rotationsJson } from './wasm-raster'
import initWasm, { NestSession } from '../../nest-core/pkg/nest_core'
import wasmUrl from '../../nest-core/pkg/nest_core_bg.wasm?url'

export type WorkerRequest =
  | { kind: 'init'; parts: NestPart[]; opts: NestOptions }
  | { kind: 'pass'; seq: number; spec: PassSpec }
  | { kind: 'finalize'; pass: PassResult }

export type WorkerResponse =
  | { type: 'ready'; engine: 'wasm' | 'ts' }
  | { type: 'pass-progress'; seq: number; done: number; total: number }
  | { type: 'pass-done'; seq: number; pass: PassResult }
  | { type: 'final'; result: NestResult }
  | { type: 'error'; message: string }

const post = (msg: WorkerResponse): void => self.postMessage(msg)

// Passes and the finished nest come from the Rust core (nest-core, compiled to
// WASM): the grid search, the exact positioning of parts, the scoring, the
// tidying and the final compaction all run there. The TypeScript engine in
// this folder does the same work and takes over if the wasm module fails to
// load or instantiate. Both give identical results (see tests/wasm.test.ts),
// so the choice is invisible to the caller.
//
// The state (context, wasm session and its rasterized mask cache) lives until
// the next 'init' and is shared across passes. Workers are kept between
// nests: a later 'init' reuses the already compiled wasm module.
let session: NestSession | null = null
let ctx: NestContext | null = null

// Message handling is chained so a 'pass' never starts while the async wasm
// init from a preceding 'init' message is still in flight.
let queue: Promise<void> = Promise.resolve()
self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  queue = queue.then(() => handle(ev.data))
}

async function handle(msg: WorkerRequest): Promise<void> {
  try {
    if (msg.kind === 'init') {
      session?.free()
      session = null
      ctx = createNestContext(msg.parts, msg.opts)
      let engine: 'wasm' | 'ts' = 'ts'
      try {
        await initWasm({ module_or_path: wasmUrl })
        if (!ctx) throw new Error('nothing to nest')
        session = new NestSession(JSON.stringify(msg.parts), JSON.stringify(msg.opts), rotationsJson(ctx))
        engine = 'wasm'
      } catch (err) {
        console.warn('nest-core wasm unavailable, falling back to the TS engine:', err)
        session = null
      }
      post({ type: 'ready', engine })
      return
    }
    if (!ctx) throw new Error('nest worker has nothing to nest')
    if (msg.kind === 'finalize') {
      const result = session ? (JSON.parse(session.finalize(JSON.stringify(msg.pass))) as NestResult) : finalizeNest(ctx, msg.pass)
      post({ type: 'final', result })
      return
    }
    let lastPost = 0
    const onProgress = (done: number, total: number): void => {
      const now = Date.now()
      if (now - lastPost > 60 || done === total) {
        lastPost = now
        post({ type: 'pass-progress', seq: msg.seq, done, total })
      }
    }
    const pass = session ? (JSON.parse(session.runPass(JSON.stringify(msg.spec), onProgress)) as PassResult) : runPassSpec(ctx, msg.spec, onProgress)
    post({ type: 'pass-done', seq: msg.seq, pass })
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
