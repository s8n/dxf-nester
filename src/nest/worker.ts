import { createNestContext, finalizeNest, runPassSpec, tsRaster } from './nester'
import type { NestContext, NestOptions, NestPart, NestResult, PassResult, PassSpec, RasterEngine } from './nester'
import { rotationsJson, wasmRaster } from './wasm-raster'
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

// A placement pass has two halves. The grid search (where does a part fit
// among what is stamped so far) is the heavy part and runs in the Rust/WASM
// engine, with the TypeScript engine as the fallback if the wasm module fails
// to load or instantiate. The pass itself (runPassSpec) drives either one and
// is always TypeScript. Both engines give identical results (see
// tests/wasm.test.ts), so the choice is invisible to the caller.
//
// The state (context, wasm session and its rasterized mask cache) lives until
// the next 'init' and is shared across passes. Workers are kept between
// nests: a later 'init' reuses the already compiled wasm module.
let session: NestSession | null = null
let ctx: NestContext | null = null
let raster: RasterEngine | null = null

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
      raster = null
      ctx = createNestContext(msg.parts, msg.opts)
      let engine: 'wasm' | 'ts' = 'ts'
      try {
        await initWasm({ module_or_path: wasmUrl })
        if (!ctx) throw new Error('nothing to nest')
        session = new NestSession(JSON.stringify(msg.parts), JSON.stringify(msg.opts), rotationsJson(ctx))
        raster = wasmRaster(session)
        engine = 'wasm'
      } catch (err) {
        console.warn('nest-core wasm unavailable, falling back to the TS engine:', err)
        session = null
        raster = ctx && tsRaster(ctx)
      }
      post({ type: 'ready', engine })
      return
    }
    if (!ctx || !raster) throw new Error('nest worker has nothing to nest')
    if (msg.kind === 'finalize') {
      post({ type: 'final', result: finalizeNest(ctx, msg.pass, raster) })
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
    post({ type: 'pass-done', seq: msg.seq, pass: runPassSpec(ctx, msg.spec, onProgress, raster) })
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
