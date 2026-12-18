import { createNestContext, finalizeNest, initCore, runPassSpec } from './core'
import type { NestContext, NestOptions, NestPart, NestResult, PassResult, PassSpec } from './core'
import wasmUrl from '../../nest-core/pkg/nest_core_bg.wasm?url'

export type WorkerRequest =
  | { kind: 'init'; parts: NestPart[]; opts: NestOptions }
  | { kind: 'pass'; seq: number; spec: PassSpec }
  | { kind: 'finalize'; pass: PassResult }

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'pass-progress'; seq: number; done: number; total: number }
  | { type: 'pass-done'; seq: number; pass: PassResult }
  | { type: 'final'; result: NestResult }
  | { type: 'error'; message: string }

const post = (msg: WorkerResponse): void => self.postMessage(msg)

// One worker of the pool. It runs passes, and finalizes the chosen one, in the
// Rust core (nest-core, compiled to WASM). The context (with its cache of
// rasterized masks) lives until the next 'init' and is shared across passes.
// Workers are kept between nests: a later 'init' reuses the compiled module.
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
      ctx?.free()
      ctx = null
      await initCore({ module_or_path: wasmUrl })
      ctx = createNestContext(msg.parts, msg.opts)
      post({ type: 'ready' })
      return
    }
    if (!ctx) throw new Error('nest worker has nothing to nest')
    if (msg.kind === 'finalize') {
      post({ type: 'final', result: finalizeNest(ctx, msg.pass) })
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
    post({ type: 'pass-done', seq: msg.seq, pass: runPassSpec(ctx, msg.spec, onProgress) })
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
