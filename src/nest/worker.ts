import { beginTighten, createNestContext, endPhase, finalizeNest, initCore, phaseBest, runPassSpec, runPhase } from './core'
import type { NestContext, NestOptions, NestPart, NestResult, PassResult, PassSpec } from './core'
import wasmUrl from '../../nest-core/pkg/nest_core_bg.wasm?url'

/**
 * A sequential phase: work on one finished nest that runs on one worker after
 * the search, in chunks, so that progress shows and Stop works between them.
 * Each kind says how it starts; running, reading the best and ending are the
 * same for all ('phase-run', 'phase-end').
 */
export type PhaseStart = { phase: 'tighten'; from: NestResult; moves: number; seed: number }

export type WorkerRequest =
  | { kind: 'init'; parts: NestPart[]; opts: NestOptions }
  | { kind: 'pass'; seq: number; spec: PassSpec }
  | { kind: 'finalize'; pass: PassResult }
  /** Start a phase on this worker; no reply (an error comes with the next run). */
  | ({ kind: 'phase-begin' } & PhaseStart)
  /** Up to `work` more units of the phase begun; replies 'phase-step'. */
  | { kind: 'phase-run'; work: number }
  /** Drop the phase; no reply. */
  | { kind: 'phase-end' }

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'pass-progress'; seq: number; done: number; total: number }
  | { type: 'pass-done'; seq: number; pass: PassResult }
  | { type: 'final'; result: NestResult }
  /** After a chunk of a phase: work done and the budget, whether it is
   * finished, and its best nest, finished and ready to show, if that changed
   * in this chunk (else null). */
  | { type: 'phase-step'; done: number; total: number; finished: boolean; best: NestResult | null }
  | { type: 'error'; message: string }

const post = (msg: WorkerResponse): void => self.postMessage(msg)

// One worker of the pool. It runs passes, finalizes the chosen one, and runs
// the phases that follow the search (tightening), in the Rust core (nest-core,
// compiled to WASM). The context (with its cache of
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
    if (msg.kind === 'phase-begin') {
      if (msg.phase === 'tighten') beginTighten(ctx, msg.from, msg.moves, msg.seed)
      return
    }
    if (msg.kind === 'phase-run') {
      const step = runPhase(ctx, msg.work)
      post({ type: 'phase-step', done: step.done, total: step.total, finished: step.finished, best: step.better ? phaseBest(ctx) : null })
      return
    }
    if (msg.kind === 'phase-end') {
      endPhase(ctx)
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
