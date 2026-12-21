import './style.css'
import { parseDxf } from './dxf/parse'
import type { Entity } from './dxf/types'
import { writeDxf } from './dxf/write'
import type { PlacedGroup } from './dxf/write'
import { buildParts, resetPartIds } from './parts'
import type { GroupingMode, Part } from './parts'
import {
  betterPass,
  createNestContext,
  finalizeNest,
  improveBatch,
  improveFrom,
  initCore,
  maxBalanceRounds,
  planBalanced,
  planImprove,
  planStage1,
  tightenMoves,
  tightenRecommended,
  tightenRuns,
} from './nest/core'
import type { NestContext, NestOptions, NestPart, NestResult, PassResult, PassSpec } from './nest/core'
import wasmUrl from '../nest-core/pkg/nest_core_bg.wasm?url'
import { CanvasView, drawPartShape, layoutSheets, partColor } from './render'
import { demoEntities } from './demo'
import { commonUnit, drawingSize, fitTolerances, TINY_DRAWING, unitConflict } from './units'
import NestWorker from './nest/worker?worker'
import type { WorkerRequest, WorkerResponse } from './nest/worker'

interface LoadedFile {
  name: string
  entities: Entity[]
  /** $INSUNITS, 0 if the file names no unit. */
  units: number
  /** The larger side of the drawing. */
  size: number
}

const state = {
  files: [] as LoadedFile[],
  parts: [] as Part[],
  result: null as NestResult | null,
  tab: 'parts' as 'parts' | 'nested',
  pool: null as Worker[] | null,
  /** A worker beside the pool that finalizes improvements for display while the pool searches on. */
  spare: null as Worker | null,
  /** Set while the keep-improving search or tightening runs: call it to stop and keep the best result so far. */
  stopImproving: null as (() => void) | null,
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const els = {
  drop: $('drop'),
  fileInput: $<HTMLInputElement>('file-input'),
  demoLink: $('demo-link'),
  partsSection: $('parts-section'),
  partsList: $('parts-list'),
  partCount: $('part-count'),
  clearParts: $('clear-parts'),
  gap: $<HTMLInputElement>('opt-gap'),
  merge: $<HTMLInputElement>('opt-merge'),
  blocks: $<HTMLInputElement>('opt-blocks'),
  grouping: $<HTMLSelectElement>('opt-grouping'),
  rotation: $<HTMLSelectElement>('opt-rotation'),
  mirror: $<HTMLInputElement>('opt-mirror'),
  sheetMode: $<HTMLSelectElement>('opt-sheet-mode'),
  sheetDims: $('sheet-dims'),
  marginRow: $('margin-row'),
  sheetW: $<HTMLInputElement>('opt-sheet-w'),
  sheetH: $<HTMLInputElement>('opt-sheet-h'),
  margin: $<HTMLInputElement>('opt-margin'),
  resolution: $<HTMLInputElement>('opt-resolution'),
  attempts: $<HTMLInputElement>('opt-attempts'),
  tighten: $<HTMLSelectElement>('opt-tighten'),
  tightenMoves: $<HTMLInputElement>('opt-tighten-moves'),
  tightenNote: $('tighten-note'),
  minOffcut: $<HTMLInputElement>('opt-min-offcut'),
  minOffcutWidth: $<HTMLInputElement>('opt-min-offcut-width'),
  offcuts: $<HTMLSelectElement>('opt-offcuts'),
  prefer: $<HTMLSelectElement>('opt-prefer'),
  joinTol: $<HTMLInputElement>('opt-join-tol'),
  curveTol: $<HTMLInputElement>('opt-curve-tol'),
  mergeTol: $<HTMLInputElement>('opt-merge-tol'),
  app: $('app'),
  moreBtn: $<HTMLButtonElement>('more-btn'),
  moreSettings: $('more-settings'),
  moreClose: $<HTMLButtonElement>('more-close'),
  resetSettings: $<HTMLButtonElement>('reset-settings'),
  nestBtn: $<HTMLButtonElement>('nest-btn'),
  toSettingsBtn: $<HTMLButtonElement>('to-settings-btn'),
  cancelBtn: $<HTMLButtonElement>('cancel-btn'),
  busy: $('nest-busy'),
  busyText: $('nest-busy-text'),
  progress: $<HTMLProgressElement>('nest-progress'),
  resultSection: $('result-section'),
  stats: $('stats'),
  downloadBtn: $<HTMLButtonElement>('download-btn'),
  downloadMenu: $('download-menu'),
  downloadOne: $<HTMLButtonElement>('download-one'),
  downloadEach: $<HTMLButtonElement>('download-each'),
  messages: $('messages'),
  tabParts: $<HTMLButtonElement>('tab-parts'),
  tabNested: $<HTMLButtonElement>('tab-nested'),
  canvas: $<HTMLCanvasElement>('view'),
}

// ---------- numeric input helpers ----------

const num = (el: HTMLInputElement, fallback: number): number => {
  const value = parseFloat(el.value)
  return Number.isFinite(value) ? value : fallback
}

const buildOpts = () => ({
  mode: els.grouping.value as GroupingMode,
  joinTol: Math.max(num(els.joinTol, 0.01), 1e-9),
  curveTol: Math.max(num(els.curveTol, 0.05), 1e-4),
})

// ---------- settings persistence ----------

// Chromium's duplicate-tab / session restore refills form controls without
// firing events, skips hidden ones, and ignores <details> state, which used to
// leave the settings half-restored and out of sync with the visible rows. The
// controls opt out of browser restore via autocomplete="off"; instead every
// setting is saved to localStorage and restored deterministically on startup
// (after which the sheet-mode visibility sync below runs).
const SETTINGS_KEY = 'dxf-nester:settings'

const settingControls: Record<string, HTMLInputElement | HTMLSelectElement> = {
  gap: els.gap,
  merge: els.merge,
  blocks: els.blocks,
  grouping: els.grouping,
  rotation: els.rotation,
  mirror: els.mirror,
  sheetMode: els.sheetMode,
  sheetW: els.sheetW,
  sheetH: els.sheetH,
  margin: els.margin,
  resolution: els.resolution,
  attempts: els.attempts,
  // Renamed when its default went from Off to Automatic, so a saved Off does not stick.
  tightenMode: els.tighten,
  tightenMoves: els.tightenMoves,
  // Renamed when its default went from 2 to 3, so a saved 2 does not stick.
  minOffcutPct: els.minOffcut,
  minOffcutWidth: els.minOffcutWidth,
  offcuts: els.offcuts,
  prefer: els.prefer,
  joinTol: els.joinTol,
  curveTol: els.curveTol,
  mergeTol: els.mergeTol,
}

function saveSettings(): void {
  const data: Record<string, string | boolean> = {}
  for (const [key, el] of Object.entries(settingControls)) {
    data[key] = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value
  }
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(data))
  } catch {
    // Storage unavailable (private mode, quota): settings just don't persist.
  }
}

function resetSettings(): void {
  for (const el of Object.values(settingControls)) {
    if (el instanceof HTMLSelectElement) {
      for (const option of el.options) option.selected = option.defaultSelected
    } else if (el.type === 'checkbox') {
      el.checked = el.defaultChecked
    } else {
      el.value = el.defaultValue
    }
  }
  els.sheetMode.dispatchEvent(new Event('change')) // resync dependent row visibility
  try {
    localStorage.removeItem(SETTINGS_KEY)
  } catch {
    // ignore
  }
  if (state.files.length) rebuildParts() // grouping/tolerances may have changed
}

function loadSettings(): void {
  let data: unknown
  try {
    data = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null')
  } catch {
    return
  }
  if (!data || typeof data !== 'object') return
  const values = data as Record<string, unknown>
  for (const [key, el] of Object.entries(settingControls)) {
    const value = values[key]
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      if (typeof value === 'boolean') el.checked = value
    } else if (typeof value === 'string') {
      // Ignore select values that no longer exist so they keep their default.
      if (el instanceof HTMLSelectElement && ![...el.options].some((option) => option.value === value)) continue
      el.value = value
    }
  }
}

// ---------- messages ----------

function clearMessages(): void {
  els.messages.innerHTML = ''
}

function message(text: string, kind: 'info' | 'warn' | 'error' = 'info'): void {
  if ([...els.messages.children].some((shown) => shown.textContent === text)) return
  const div = document.createElement('div')
  div.className = `msg ${kind === 'info' ? '' : kind}`.trim()
  div.textContent = text
  els.messages.appendChild(div)
  while (els.messages.children.length > 6) els.messages.removeChild(els.messages.firstChild!)
}

// ---------- file loading & part building ----------

async function addFiles(files: FileList | File[]): Promise<void> {
  clearMessages()
  let added = 0
  for (const file of files) {
    try {
      const text = await file.text()
      const { entities, warnings, units } = parseDxf(text)
      for (const warning of warnings.slice(0, 3)) message(`${file.name}: ${warning}`, 'warn')
      if (entities.length === 0) {
        message(`${file.name}: no supported entities found`, 'error')
        continue
      }
      const size = drawingSize(entities)
      state.files.push({ name: uniqueFileName(file.name.replace(/\.dxf$/i, '')), entities, units, size })
      added++
      if (size > 0 && size < TINY_DRAWING) {
        message(`${file.name}: the whole drawing is only ${size.toPrecision(2)} u across, so it may be in metres. Spacing and sheet sizes are in the same units.`, 'warn')
      }
    } catch (err) {
      message(`${file.name}: ${err instanceof Error ? err.message : String(err)}`, 'error')
    }
  }
  // A file that could not be read changes nothing: keep the nest on screen.
  if (added === 0) return
  const conflict = unitConflict(state.files)
  if (conflict) message(conflict, 'warn')
  rebuildParts()
}

/** Two files with the same name would give their parts identical names. */
function uniqueFileName(name: string): string {
  const taken = new Set(state.files.map((f) => f.name))
  let out = name
  for (let n = 2; taken.has(out); n++) out = `${name} (${n})`
  return out
}

// A part is "the same part" after a rebuild if it is made of the same source
// entities; its quantity then carries over. Entity objects live as long as
// their file is loaded, so they can be numbered once and used as a key.
const entityIds = new WeakMap<Entity, number>()
let nextEntityId = 1
function partKey(part: Part): string {
  const ids = part.entities.map((entity) => {
    let id = entityIds.get(entity)
    if (id === undefined) entityIds.set(entity, (id = nextEntityId++))
    return id
  })
  return ids.sort((a, b) => a - b).join(',')
}

function loadDemo(): void {
  clearMessages()
  state.files = state.files.filter((f) => f.name !== 'demo')
  const entities = demoEntities()
  state.files.push({ name: 'demo', entities, units: 0, size: drawingSize(entities) })
  rebuildParts()
}

function rebuildParts(): void {
  abandonNest()
  // Keep the quantity of every part that survives the rebuild unchanged (same
  // entities, e.g. after a tolerance tweak or adding another file). Parts that
  // a new grouping splits or merges differently start again at 1.
  const oldCounts = new Map(state.parts.map((p) => [partKey(p), p.count]))
  resetPartIds()
  const opts = buildOpts()
  let repeats = 0
  state.parts = state.files.flatMap((file) => buildParts(file.name, file.entities, { ...opts, ...fitTolerances(file.size, opts), onRepeats: (count) => (repeats += count) }))
  if (repeats > 0) message(`${repeats} line${repeats === 1 ? ' or outline was' : 's or outlines were'} drawn twice, one over the other; each is used once.`)
  for (const p of state.parts) p.count = oldCounts.get(partKey(p)) ?? p.count
  state.result = null
  setTab('parts')
  syncUi()
  fitPartsView()
}

// ---------- parts list UI ----------

function syncUi(): void {
  const has = state.parts.length > 0
  els.partsSection.hidden = !has
  els.nestBtn.disabled = !has || state.pool != null
  els.toSettingsBtn.disabled = !has
  els.partCount.textContent = String(state.parts.length)
  els.resultSection.hidden = state.result == null
  els.tabNested.disabled = state.result == null

  els.partsList.innerHTML = ''
  for (const part of state.parts) {
    const li = document.createElement('li')
    const swatch = document.createElement('span')
    swatch.className = 'swatch'
    swatch.style.background = partColor(part.id, 0.9)
    const meta = document.createElement('div')
    meta.className = 'meta'
    const name = document.createElement('div')
    name.className = 'name'
    name.textContent = part.name
    name.title = part.name
    const dims = document.createElement('div')
    dims.className = 'dims'
    dims.textContent = `${fmt(part.width)} × ${fmt(part.height)} u`
    meta.append(name, dims)
    const count = document.createElement('input')
    count.type = 'number'
    count.min = '0'
    count.step = '1'
    count.value = String(part.count)
    count.title = 'Quantity to nest'
    count.addEventListener('change', () => {
      part.count = Math.max(0, Math.round(parseFloat(count.value) || 0))
      count.value = String(part.count)
    })
    li.append(swatch, meta, count)
    els.partsList.appendChild(li)
  }
}

function fmt(value: number): string {
  return value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
}

// ---------- canvas ----------

const canvasView = new CanvasView(els.canvas, (ctx, view) => {
  if (state.tab === 'nested' && state.result) drawNested(ctx, view)
  else drawParts(ctx, view)
})

interface PartSlot {
  part: Part
  x: number
  y: number
}

function partSlots(): { slots: PartSlot[]; w: number; h: number } {
  const slots: PartSlot[] = []
  const pad = state.parts.reduce((largest, p) => Math.max(largest, p.width, p.height), 10) * 0.12
  const targetW = Math.sqrt(state.parts.reduce((sum, p) => sum + (p.width + pad) * (p.height + pad), 0)) * 1.4
  let x = 0
  let y = 0
  let rowH = 0
  let maxW = 0
  for (const part of state.parts) {
    if (x > 0 && x + part.width > targetW) {
      x = 0
      y += rowH + pad
      rowH = 0
    }
    slots.push({ part, x, y })
    x += part.width + pad
    rowH = Math.max(rowH, part.height)
    maxW = Math.max(maxW, x)
  }
  return { slots, w: maxW, h: y + rowH }
}

function drawParts(ctx: CanvasRenderingContext2D, view: { k: number; x: number; y: number }): void {
  const { slots } = partSlots()
  for (const slot of slots) {
    const pose = { theta: 0, mirror: false, tx: slot.x, ty: slot.y }
    drawPartShape(ctx, view, slot.part, pose, partColor(slot.part.id, 0.45), partColor(slot.part.id, 1))
    if (slot.part.count !== 1) {
      const center = canvasView.toScreen({ x: slot.x + slot.part.width / 2, y: slot.y + slot.part.height / 2 })
      ctx.fillStyle = '#ecedee'
      ctx.font = '600 13px system-ui'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(`×${slot.part.count}`, center.x, center.y)
    }
  }
}

function fitPartsView(): void {
  const { w, h } = partSlots()
  if (state.parts.length) canvasView.fit(0, 0, Math.max(w, 1), Math.max(h, 1))
  canvasView.request()
}

function drawNested(ctx: CanvasRenderingContext2D, view: { k: number; x: number; y: number }): void {
  const result = state.result!
  const layout = layoutSheets(result)
  const partById = new Map(state.parts.map((p) => [p.id, p]))

  // Sheet outlines.
  for (let i = 0; i < result.sheets.length; i++) {
    const offsetX = layout.offsets[i]
    const w = result.sheetH != null ? result.sheetW : Math.max(result.sheets[i].usedW, 1e-6)
    const h = result.sheetH ?? result.sheets[i].usedH
    const a = canvasView.toScreen({ x: offsetX, y: 0 })
    const b = canvasView.toScreen({ x: offsetX + w, y: h })
    ctx.fillStyle = 'rgba(255,255,255,0.03)'
    ctx.strokeStyle = '#6e737b'
    ctx.lineWidth = 1
    ctx.setLineDash([6, 4])
    ctx.beginPath()
    ctx.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y))
    ctx.fill()
    ctx.stroke()
    ctx.setLineDash([])
    // Dimension label.
    ctx.fillStyle = '#9a9ea5'
    ctx.font = '11px system-ui'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'bottom'
    ctx.fillText(`sheet ${i + 1}: ${fmt(w)} × ${fmt(h)} u`, Math.min(a.x, b.x), Math.min(a.y, b.y) - 4)
  }

  for (const placement of result.placements) {
    const part = partById.get(placement.partId)
    if (!part) continue
    const pose = { theta: placement.theta, mirror: placement.mirror, tx: placement.tx + (layout.offsets[placement.sheet] ?? 0), ty: placement.ty }
    drawPartShape(ctx, view, part, pose, partColor(part.id, 0.45), partColor(part.id, 1))
  }
}

function fitNestedView(): void {
  if (!state.result) return
  const layout = layoutSheets(state.result)
  canvasView.fit(0, 0, layout.totalW, Math.max(layout.totalH, 1e-6))
}

function setTab(tab: 'parts' | 'nested'): void {
  state.tab = tab
  els.tabParts.classList.toggle('active', tab === 'parts')
  els.tabNested.classList.toggle('active', tab === 'nested')
  canvasView.request()
}

// ---------- nesting ----------

/**
 * The parts are about to change: stop the nest in progress, if any. It is of
 * parts that no longer exist, whose ids the new ones take over.
 */
function abandonNest(): void {
  if (!state.pool) return
  state.stopImproving?.()
  stopPool(false)
  message('The parts changed, so the nest in progress was stopped.', 'warn')
}

function nestOptions(): NestOptions {
  const mode = els.sheetMode.value
  return {
    gap: Math.max(0, num(els.gap, 0)),
    // Auto mode sizes the sheet around the parts, so an edge margin is meaningless.
    margin: mode === 'auto' ? 0 : Math.max(0, num(els.margin, 0)),
    resolution: els.resolution.value.trim() === '' ? null : Math.max(num(els.resolution, 0.5), 0.001),
    sheetWidth: mode === 'auto' ? null : Math.max(num(els.sheetW, 1000), 1),
    sheetHeight: mode === 'wh' ? Math.max(num(els.sheetH, 500), 1) : null,
    rotationStep: parseInt(els.rotation.value, 10) || 0,
    mirror: els.mirror.checked,
    minOffcut: Math.min(1, Math.max(0, num(els.minOffcut, 3) / 100)),
    minOffcutWidth: Math.min(1, Math.max(0, num(els.minOffcutWidth, 10) / 100)),
    offcuts: els.offcuts.value === 'total' ? 'total' : els.offcuts.value === 'balanced' ? 'balanced' : 'larger',
    prefer: els.prefer.value === 'leftover' ? 'leftover' : 'shared',
  }
}

// The Rust core (nest-core, compiled to WASM) plans the passes here on the
// main thread; the workers load their own copy to run them.
const coreReady = initCore({ module_or_path: wasmUrl })
/** The planning context of the nest in progress or last finished. */
let planning: NestContext | null = null

async function startNest(): Promise<void> {
  if (state.pool || state.parts.length === 0) return
  clearMessages()
  try {
    await coreReady
  } catch (err) {
    message(`The nesting engine could not be loaded: ${err instanceof Error ? err.message : String(err)}`, 'error')
    return
  }
  if (state.pool) return
  const nestParts: NestPart[] = state.parts
    .filter((p) => p.count > 0)
    .map((p) => ({
      id: p.id,
      rings: p.rings,
      opens: p.opens,
      width: p.width,
      height: p.height,
      area: p.area,
      count: p.count,
    }))
  if (nestParts.length === 0) {
    message('All part quantities are 0, nothing to nest.', 'warn')
    return
  }
  const opts = nestOptions()
  // Planning is cheap (masks rasterize lazily inside workers); the main-thread
  // context only sizes the sheet, orders the instances and plans the passes.
  planning?.free()
  const ctx = (planning = createNestContext(nestParts, opts))
  if (!ctx) {
    message('Nothing to nest: no usable geometry in the selected parts.', 'warn')
    return
  }
  const stage1 = planStage1(ctx)
  const pool: Worker[] = []
  // Workers join per stage as needed: stage 2 can plan more passes than stage
  // 1, and each worker holds its own mask cache, so don't start idle ones.
  // Workers left over from the previous nest are reused before new ones start.
  const startWorker = (): Worker => {
    const worker = idleWorkers.pop() ?? new NestWorker()
    worker.onerror = null
    worker.postMessage({ kind: 'init', parts: nestParts, opts } satisfies WorkerRequest)
    return worker
  }
  const growPool = (specs: number): void => {
    const want = Math.max(1, Math.min(maxWorkers(), specs))
    while (pool.length < want) pool.push(startWorker())
  }
  // The spare worker, started the first time it is asked for.
  const spare = (): Worker => (state.spare ??= startWorker())
  growPool(stage1.length)
  state.pool = pool
  els.nestBtn.disabled = true
  els.cancelBtn.hidden = false
  els.cancelBtn.textContent = 'Cancel'
  els.busyText.textContent = 'this might take a bit'
  els.busy.hidden = false
  els.progress.hidden = false
  els.progress.value = 0
  void orchestrateNest(ctx, stage1, pool, growPool, spare, performance.now())
}

/** Workers that finished a nest cleanly, kept (with their compiled wasm) for the next one. */
const idleWorkers: Worker[] = []

/**
 * How many workers a nest uses: one thread fewer than the browser reports
 * (navigator.hardwareConcurrency; some browsers report fewer than there are,
 * to make fingerprinting harder), and no more than the most that has work:
 * the improvement search plans improveBatch() layouts at a time and
 * tightening makes tightenRuns() runs. The count changes only how fast a nest
 * comes, never which nest.
 */
function maxWorkers(): number {
  const useful = Math.max(improveBatch(), tightenRuns())
  return Math.max(1, Math.min((navigator.hardwareConcurrency || 4) - 1, useful))
}

/**
 * Fan the passes out over the worker pool: run stage 1, fold the winner in
 * spec order (deterministic — identical to the sequential nest() driver), plan
 * the balanced stage-2 passes from it, run those, finalize.
 */
async function orchestrateNest(
  ctx: NestContext,
  stage1: PassSpec[],
  pool: Worker[],
  growPool: (specs: number) => void,
  spare: () => Worker,
  t0: number
): Promise<void> {
  const fractions: number[] = []
  let totalPasses = stage1.length
  const showProgress = () => {
    els.progress.value = fractions.reduce((sum, fraction) => sum + (fraction || 0), 0) / totalPasses
  }
  try {
    const stage1Results = await runSpecsOnPool(pool, stage1, 0, fractions, showProgress)
    if (state.pool !== pool) return // cancelled
    let best = stage1Results[0]
    // The spec that gave the best pass: the improvement search climbs from it.
    let bestSpec = stage1[0]
    stage1Results.forEach((pass, i) => {
      if (i > 0 && betterPass(pass, best)) {
        best = pass
        bestSpec = stage1[i]
      }
    })
    // Balanced stage, repeated from each result that saved a sheet (see maxBalanceRounds).
    let seq = stage1.length
    for (let round = 0, rounds = maxBalanceRounds(); round < rounds; round++) {
      const sheets = best.sheets.length
      const stage2 = planBalanced(ctx, best)
      if (stage2.length === 0) break
      totalPasses += stage2.length
      growPool(stage2.length)
      const stage2Results = await runSpecsOnPool(pool, stage2, seq, fractions, showProgress)
      if (state.pool !== pool) return
      seq += stage2.length
      stage2Results.forEach((pass, i) => {
        if (betterPass(pass, best)) {
          best = pass
          bestSpec = stage2[i]
        }
      })
      if (best.sheets.length >= sheets) break
    }
    // Compacting a big nest takes a moment: do it off the main thread.
    const result = await finalizeOnWorker(pool[0], ctx, best)
    if (state.pool !== pool) return
    const attempts = Math.round(Math.max(0, num(els.attempts, 200)))
    const improve = attempts > 0 && ctx.instanceCount >= 2
    const tighten = els.tighten.value === 'auto' || els.tighten.value === 'always' ? els.tighten.value : 'off'
    if (!improve && tighten === 'off') {
      finishNest(result, performance.now() - t0, ctx.opts.resolution)
      return
    }
    showResult(result, performance.now() - t0, true)
    reportProblems(result, ctx.opts.resolution)
    const parts = state.parts
    let search: SearchStats | undefined
    // Workers left mid-pass by Stop cannot be reused.
    let busy = false
    let stopped = false
    if (improve) {
      const ended = await keepImproving(ctx, best, bestSpec, pool, growPool, spare, t0, attempts, seq)
      if (!ended) return // cancelled outright
      search = ended.stats
      busy = ended.busy
      stopped = ended.stopped
    }
    // Then tightening, on as many workers as it makes runs; Stop during the search ends the whole nest.
    let tightened: TightenStats | undefined
    if (tighten !== 'off' && !stopped && state.result && state.parts === parts) {
      const out = await tightenNest(ctx, state.result, pool, growPool, t0, tighten)
      if (out === null) return
      tightened = out
    }
    stopPool(!busy)
    if (state.result && state.parts === parts) showStats(state.result, performance.now() - t0, search, tightened)
  } catch (err) {
    if (state.pool !== pool) return
    message(`Nesting failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    stopPool(false)
  }
}

/**
 * The result is on screen; keep looking for a better one for a set number of
 * layouts, or until the user stops it. Batches of loosened orders
 * (planImprove) go to the pool; every improvement is finalized and shown
 * straight away. Nothing found here can make the result worse. A count, not a
 * time: the same job then gives the same result on any machine.
 */
/** What the keep-improving search did: layouts tried, how many times one beat
 * the best so far, and what that added up to against the first result. */
interface SearchStats {
  tried: number
  improved: number
  seconds: number
  sheetsSaved: number
  morePlaced: number
  smaller: number
}

/**
 * Runs the search; returns what it did, whether the user stopped it, and
 * whether that left workers mid-pass; null if the nest was cancelled
 * meanwhile. The caller ends the nest.
 */
async function keepImproving(
  ctx: NestContext,
  best: PassResult,
  bestSpec: PassSpec,
  pool: Worker[],
  growPool: (specs: number) => void,
  spare: () => Worker,
  t0: number,
  attempts: number,
  seq: number
): Promise<{ stats: SearchStats; stopped: boolean; busy: boolean } | null> {
  const parts = state.parts
  const started = performance.now()
  growPool(maxWorkers())
  // Two ways to end: every layout has been tried, or the user clicks Stop,
  // which abandons the batch in flight.
  let stopped = false
  const stop = new Promise<'stop'>((resolve) => {
    state.stopImproving = () => {
      stopped = true
      resolve('stop')
    }
  })
  els.cancelBtn.textContent = 'Stop'
  let tried = 0
  const showProgress = (): void => {
    els.progress.value = tried / attempts
    els.busyText.textContent = `improving · ${tried} / ${attempts} layouts`
  }
  showProgress()
  let improved = 0
  // What the search started from, to say afterwards what it gained.
  const before = { sheets: best.sheets.length, placed: best.placements.length, area: best.usedArea }
  let next = 0
  // Workers left mid-pass by Stop cannot be reused.
  let busy = false
  // Improvements are finalized for display on the spare worker while the
  // pool goes on searching. One at a time; if more come meanwhile, only the
  // latest is shown next.
  let displaying: Promise<void> | null = null
  let waiting: PassResult | null = null
  const display = (pass: PassResult): void => {
    if (displaying) {
      waiting = pass
      return
    }
    const sheets = state.result?.sheets.length
    displaying = finalizeOnWorker(spare(), ctx, pass).then((result) => {
      displaying = null
      if (state.pool !== pool || state.parts !== parts) return
      // Keep the user's view unless the sheets themselves changed.
      showResult(result, performance.now() - t0, result.sheets.length !== sheets, false)
      const latest = waiting
      waiting = null
      if (latest) display(latest)
    }).catch((err) => {
      displaying = null
      waiting = null
      if (state.pool === pool) message(`An improved nest could not be shown: ${err instanceof Error ? err.message : String(err)}`, 'warn')
    })
  }
  try {
    while (!stopped && next < attempts && state.pool === pool && state.parts === parts) {
      const specs = planImprove(ctx, best, next, Math.min(improveBatch(), attempts - next), improveFrom(next, attempts) ? bestSpec : null)
      next += specs.length
      const batch = runSpecsOnPool(pool, specs, seq, [], () => {})
      seq += specs.length
      const done = await Promise.race([batch, stop])
      if (done === 'stop') {
        busy = true
        break
      }
      tried += done.length
      showProgress()
      let better = false
      done.forEach((pass, i) => {
        if (betterPass(pass, best)) {
          best = pass
          bestSpec = specs[i]
          better = true
        }
      })
      if (better && state.pool === pool && state.parts === parts) {
        improved++
        display(best)
      }
    }
    // The last improvement on screen before the search reports.
    while (displaying && state.pool === pool) await displaying
  } finally {
    state.stopImproving = null
  }
  if (state.pool !== pool) return null // cancelled outright
  return {
    stats: {
      tried,
      improved,
      seconds: (performance.now() - started) / 1000,
      sheetsSaved: before.sheets - best.sheets.length,
      morePlaced: best.placements.length - before.placed,
      smaller: before.area > 0 ? 1 - best.usedArea / before.area : 0,
    },
    stopped,
    busy,
  }
}

/** What tightening did, or why it did not run. */
type TightenStats =
  | { skipped: 'fixed sheets' | 'automatic' }
  | {
      /** Moves made over all runs, and each run's budget. */
      moves: number
      budget: number
      runs: number
      seconds: number
      /** A strip (its length is what shrinks) or no sheet (the bounding box's area is). */
      strip: boolean
      /** The nest's width and length before and after. */
      before: [number, number]
      after: [number, number]
      found: number
      stopped: boolean
    }

/** How long a chunk of tightening should take, so that Stop answers promptly. */
const PHASE_CHUNK_MS = 150

/**
 * Tighten the nest on screen (push-apart: a strip gets shorter, a nest
 * without a sheet a smaller bounding box). tightenRuns() runs, each with its
 * own seed and the full budget, spread over the workers and kept apart, each
 * in chunks of moves sized to the machine's speed (neither changes the nest).
 * The best of them wins: the smallest strip or box, of equals the lowest
 * seed. A smaller nest than the one on screen is shown as soon as any run
 * finds it. Stop ends every run after its chunk in flight, keeping the best so
 * far. Returns what it did; null if the nest was cancelled meanwhile.
 */
async function tightenNest(
  ctx: NestContext,
  from: NestResult,
  pool: Worker[],
  growPool: (specs: number) => void,
  t0: number,
  mode: 'auto' | 'always'
): Promise<TightenStats | null> {
  if (ctx.opts.sheetHeight != null) return { skipped: 'fixed sheets' }
  if (mode === 'auto' && !tightenRecommended(ctx, from)) return { skipped: 'automatic' }
  const parts = state.parts
  const budget = Math.max(1, Math.round(num(els.tightenMoves, tightenMoves(ctx, from))))
  const runs = tightenRuns()
  const started = performance.now()
  const strip = ctx.opts.sheetWidth != null
  const dims = (result: NestResult): [number, number] => [result.sheets[0]?.usedW ?? 0, result.sheets[0]?.usedH ?? 0]
  // What tightening makes smaller, as the crate measures it (squeeze_measure).
  const measure = (result: NestResult): number => {
    const [w, h] = dims(result)
    return strip ? h : w * h
  }
  const before = dims(from)
  // The best nest of any run, and its run; the nest handed in until one is smaller.
  let best = from
  let bestSeed = -1
  let found = 0
  let stopped = false
  let failed = false
  state.stopImproving = () => {
    stopped = true
  }
  els.cancelBtn.textContent = 'Stop'
  const doneByRun = new Array<number>(runs).fill(0)
  const showProgress = (): void => {
    const done = doneByRun.reduce((sum, moves) => sum + moves, 0)
    els.progress.value = done / (budget * runs)
    const gain = tightenGain(strip, before, dims(best))
    const gainText = gain > 0 ? `, ${strip ? 'strip' : 'nest'} ${(gain * 100).toFixed(1)} % ${strip ? 'shorter' : 'smaller'}` : ''
    els.busyText.textContent = `tightening · ${runs} runs · ${Math.round((100 * done) / (budget * runs))} %${gainText}`
  }
  showProgress()
  // A smaller nest from run `seed`, or an equal one from a lower seed, takes over.
  const offer = (candidate: NestResult, seed: number): void => {
    const size = measure(candidate)
    const bestSize = measure(best)
    if (size < bestSize || (bestSeed >= 0 && size === bestSize && seed < bestSeed)) {
      if (size < bestSize) found++
      best = candidate
      bestSeed = seed
      showResult(candidate, performance.now() - t0, false, false)
    }
  }
  growPool(runs)
  const workers = pool.slice(0, Math.min(runs, pool.length))
  let nextSeed = 0
  // One worker: runs seeds from the shared queue until none is left or it is stopped.
  const drive = async (worker: Worker): Promise<void> => {
    while (!stopped && !failed && nextSeed < runs) {
      const seed = nextSeed++
      worker.postMessage({ kind: 'phase-begin', phase: 'tighten', from, moves: budget, seed } satisfies WorkerRequest)
      let chunk = 200
      for (;;) {
        const chunkStart = performance.now()
        const step = await runPhaseOnWorker(worker, chunk)
        if (state.pool !== pool || state.parts !== parts) return
        doneByRun[seed] = step.done
        if (step.best) offer(step.best, seed)
        showProgress()
        if (step.finished || stopped) break
        // Aim the next chunk at PHASE_CHUNK_MS.
        const elapsedMs = Math.max(1, performance.now() - chunkStart)
        chunk = Math.round(Math.min(100_000, Math.max(50, (chunk * PHASE_CHUNK_MS) / elapsedMs)))
      }
      worker.postMessage({ kind: 'phase-end' } satisfies WorkerRequest)
    }
  }
  try {
    await Promise.all(
      workers.map((worker) =>
        drive(worker).catch((err) => {
          if (state.pool !== pool) return
          failed = true
          // The worker may be dead or mid-chunk: not one to keep.
          pool.splice(pool.indexOf(worker), 1)
          worker.terminate()
          message(`Tightening failed: ${err instanceof Error ? err.message : String(err)}. The nest shown is the best before it.`, 'warn')
        })
      )
    )
  } finally {
    state.stopImproving = null
  }
  if (state.pool !== pool) return null
  const done = doneByRun.reduce((sum, moves) => sum + moves, 0)
  return { moves: done, budget, runs, seconds: (performance.now() - started) / 1000, strip, before, after: dims(best), found, stopped }
}

/** How much smaller tightening made a nest: a strip by length, a nest without a sheet by bounding area. */
function tightenGain(strip: boolean, before: [number, number], after: [number, number]): number {
  const size = (dims: [number, number]): number => (strip ? dims[1] : dims[0] * dims[1])
  return size(before) > 0 ? 1 - size(after) / size(before) : 0
}

/** One chunk of the phase begun on worker `worker`. */
function runPhaseOnWorker(worker: Worker, work: number): Promise<Extract<WorkerResponse, { type: 'phase-step' }>> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      if (ev.data.type === 'phase-step') resolve(ev.data)
      else if (ev.data.type === 'error') reject(new Error(ev.data.message))
    }
    worker.onerror = (e) => reject(new Error(e.message || 'worker crashed'))
    worker.postMessage({ kind: 'phase-run', work } satisfies WorkerRequest)
  })
}

function finalizeOnWorker(worker: Worker, ctx: NestContext, best: PassResult): Promise<NestResult> {
  return new Promise((resolve, reject) => {
    // Any trouble in the worker: fall back to doing it here.
    const local = (): void => {
      try {
        resolve(finalizeNest(ctx, best))
      } catch (err) {
        reject(err)
      }
    }
    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      if (ev.data.type === 'final') resolve(ev.data.result)
      else if (ev.data.type === 'error') local()
    }
    worker.onerror = local
    worker.postMessage({ kind: 'finalize', pass: best } satisfies WorkerRequest)
  })
}

/** Dispatch specs across the pool, feeding each worker a new spec as it finishes. */
function runSpecsOnPool(
  pool: Worker[],
  specs: PassSpec[],
  seqBase: number,
  fractions: number[],
  onProgress: () => void
): Promise<PassResult[]> {
  return new Promise((resolve, reject) => {
    const results = new Array<PassResult>(specs.length)
    let nextIndex = 0
    let doneCount = 0
    const feed = (worker: Worker): void => {
      if (nextIndex >= specs.length) return
      const index = nextIndex++
      worker.postMessage({ kind: 'pass', seq: seqBase + index, spec: specs[index] } satisfies WorkerRequest)
    }
    for (const worker of pool) {
      worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const msg = ev.data
        if (msg.type === 'pass-progress') {
          fractions[msg.seq] = msg.total ? msg.done / msg.total : 0
          onProgress()
        } else if (msg.type === 'pass-done') {
          fractions[msg.seq] = 1
          onProgress()
          results[msg.seq - seqBase] = msg.pass
          doneCount++
          if (doneCount === specs.length) resolve(results)
          else feed(worker)
        } else if (msg.type === 'error') {
          reject(new Error(msg.message))
        }
      }
      worker.onerror = (e) => reject(new Error(e.message || 'worker crashed'))
      feed(worker)
    }
  })
}

/** End the running nest. Workers that finished their work are kept for the
 * next one; after a cancel or failure they may be mid-pass and are discarded. */
function stopPool(keepWorkers: boolean): void {
  for (const worker of state.pool ?? []) {
    if (keepWorkers && idleWorkers.length < maxWorkers()) {
      worker.onmessage = null
      worker.onerror = null
      idleWorkers.push(worker)
    } else {
      worker.terminate()
    }
  }
  state.pool = null
  // A phase cut off with its workers cannot clear this itself.
  state.stopImproving = null
  // The spare worker is idle by now unless the nest was cancelled mid-redraw.
  if (state.spare) {
    if (keepWorkers && idleWorkers.length < maxWorkers()) {
      state.spare.onmessage = null
      state.spare.onerror = null
      idleWorkers.push(state.spare)
    } else {
      state.spare.terminate()
    }
    state.spare = null
  }
  els.cancelBtn.hidden = true
  els.busy.hidden = true
  els.progress.hidden = true
  els.nestBtn.disabled = state.parts.length === 0
}

function finishNest(result: NestResult, elapsedMs: number, askedResolution: number | null): void {
  stopPool(true)
  showResult(result, elapsedMs, true)
  reportProblems(result, askedResolution)
}

/**
 * Put a result on screen. `fit`: also zoom the preview to it. `first`: this is
 * a new nest, not an improved version of the one showing — an update leaves
 * the parts list alone, so a quantity being typed is not disturbed.
 */
/** How long the first nest of the run on screen took, before any extra search or tightening. */
let initialNestMs = 0

function showResult(result: NestResult, elapsedMs: number, fit: boolean, first = true): void {
  state.result = result
  if (first) {
    initialNestMs = elapsedMs
    syncUi()
    showPanel('result')
  }
  // With several sheets the download button opens a choice of one file or one per sheet.
  const severalSheets = result.sheets.length > 1
  els.downloadBtn.textContent = severalSheets ? 'Download nested DXF ▾' : 'Download nested DXF'
  els.downloadBtn.setAttribute('aria-haspopup', severalSheets ? 'menu' : 'false')
  if (first || !severalSheets) closeDownloadMenu()
  showStats(result, elapsedMs)
  // An improvement of the nest showing leaves someone looking at the parts there.
  if (first) setTab('nested')
  if (state.tab !== 'nested') return
  if (fit) fitNestedView()
  else canvasView.request()
}

function reportProblems(result: NestResult, askedResolution: number | null): void {
  if (askedResolution != null && result.resolution > askedResolution * 1.000001) {
    message(`Resolution ${askedResolution} is too fine for this sheet; used ${result.resolution.toFixed(3)} u/px instead.`, 'warn')
  }
  if (result.failures.length) {
    const names = result.failures
      .map((id) => state.parts.find((p) => p.id === id)?.name ?? `#${id}`)
      .slice(0, 4)
    message(`Could not fit: ${names.join(', ')}${result.failures.length > 4 ? '…' : ''}. Increase the sheet size or allow rotation.`, 'error')
  }
}

function showStats(result: NestResult, elapsedMs: number, search?: SearchStats, tightened?: TightenStats): void {
  const rows: [string, string][] = []
  const placed = result.placements.length
  const total = state.parts.reduce((sum, p) => sum + p.count, 0)
  rows.push(['Placed', `${placed} / ${total} parts`])
  if (result.sheetH != null) {
    rows.push(['Sheets used', `${result.sheets.length} × ${fmt(result.sheetW)} × ${fmt(result.sheetH)} u`])
  } else if (result.sheets.length === 1) {
    rows.push(['Nest size', `${fmt(result.sheets[0].usedW)} × ${fmt(result.sheets[0].usedH)} u`])
  }
  rows.push(['Material used', `${(result.utilization * 100).toFixed(1)} %`])
  // What is left that is worth keeping: free rectangles above the minimum
  // size, the drop from a frame's window included.
  const pieces = result.leftover.pieces
  if (pieces.length === 0) {
    rows.push(['Offcuts', 'none worth keeping'])
  } else {
    const big = pieces.reduce((largest, piece) => (piece.w * piece.h > largest.w * largest.h ? piece : largest))
    const where = result.sheets.length > 1 ? ` (sheet ${big.sheet + 1})` : ''
    const stock = result.sheetH != null ? result.sheetW * result.sheetH : 0
    const leftoverTotal = stock > 0 ? `${(result.leftover.area / stock).toFixed(2)} sheets` : `${fmt(result.leftover.area)} u²`
    rows.push(['Offcuts', `${pieces.length} worth keeping, ${leftoverTotal} in all`])
    rows.push(['Largest offcut', `${fmt(big.w)} × ${fmt(big.h)} u${where}`])
  }
  if (result.sharedCut != null) rows.push(['Shared cut line', `${fmt(result.sharedCut)} u`])
  rows.push(['Resolution', `${result.resolution.toFixed(3)} u/px`])
  // The whole run, and how much of it the first nest took when more came after it.
  const seconds = (ms: number): string => (ms < 9500 ? `${(ms / 1000).toFixed(2)} s` : `${(ms / 1000).toFixed(1)} s`)
  const later = elapsedMs - initialNestMs > 50
  rows.push(['Nest time', later ? `${seconds(elapsedMs)} (initial: ${seconds(initialNestMs)})` : seconds(elapsedMs)])
  if (search) {
    rows.push(['Extra search', `${search.tried} layouts in ${search.seconds.toFixed(1)} s`])
    // "Material used" counts whole sheets, so it only moves when a sheet is
    // saved. Most gains are a tighter nest on the same sheets: say that here.
    const gains: string[] = []
    if (search.morePlaced > 0) gains.push(`${search.morePlaced} more part${search.morePlaced === 1 ? '' : 's'} placed`)
    if (search.sheetsSaved > 0) gains.push(`${search.sheetsSaved} sheet${search.sheetsSaved === 1 ? '' : 's'} saved`)
    else if (search.smaller > 0.0005) gains.push(`nest ${(search.smaller * 100).toFixed(1)} % smaller`)
    const times = `${search.improved} better layout${search.improved === 1 ? '' : 's'} found`
    rows.push(['Gain', search.improved === 0 ? 'none: the first nest was the best found' : `${gains.join(', ') || 'larger offcuts'} (${times})`])
  }
  // Tightening that did not run (fixed sheets, or Automatic judging it not worth it) gets no row.
  if (tightened && !('skipped' in tightened)) {
    const work = `${tightened.runs} runs, ${tightened.moves.toLocaleString('en-US')} moves in ${tightened.seconds.toFixed(1)} s${tightened.stopped ? ', stopped' : ''}`
    const { strip, before, after } = tightened
    const gain = tightenGain(strip, before, after)
    const change = strip ? `${fmt(before[1])} → ${fmt(after[1])} u` : `${fmt(before[0])} × ${fmt(before[1])} → ${fmt(after[0])} × ${fmt(after[1])} u`
    const text =
      tightened.found > 0 && gain > 0
        ? `${strip ? 'strip' : 'nest'} ${(gain * 100).toFixed(1)} % ${strip ? 'shorter' : 'smaller'}, ${change} (${work})`
        : `no ${strip ? 'shorter strip' : 'smaller nest'} found (${work})`
    rows.push(['Tightening', text])
  }
  els.stats.innerHTML = ''
  for (const [label, value] of rows) {
    const key = document.createElement('span')
    key.textContent = label
    const val = document.createElement('b')
    val.textContent = value
    els.stats.append(key, val)
  }
}

// ---------- export ----------

/** DXF-safe (R12) layer name: letters, digits, $, -, _; unique within `used`. */
function layerName(name: string, used: Set<string>): string {
  const base = name.replace(/[^A-Za-z0-9$_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'part'
  let out = base
  for (let n = 2; used.has(out); n++) out = `${base.slice(0, 28 - String(n).length)}_${n}`
  used.add(out)
  return out
}

function closeDownloadMenu(): void {
  els.downloadMenu.hidden = true
  els.downloadBtn.setAttribute('aria-expanded', 'false')
}

/** `perSheet`: a file for every sheet, each at the origin, instead of one file
 * with the sheets side by side. */
function download(perSheet: boolean): void {
  const result = state.result
  if (!result) return
  const layout = layoutSheets(result)
  const partById = new Map(state.parts.map((p) => [p.id, p]))
  // Remake layers so every detected part gets exactly one layer of its own,
  // letting importers (e.g. LightBurn) select and configure per part. The one
  // exception is "by layer" grouping, where parts already are the original
  // layers, so those are kept untouched.
  const remakeLayers = els.grouping.value !== 'layer'
  const usedLayerNames = new Set<string>()
  const usedBlockNames = new Set<string>()
  const layerMaps = new Map<number, Record<string, string>>()
  // One file per sheet, each sheet at the origin; or every sheet in one file,
  // side by side as on screen.
  const files: PlacedGroup[][] = Array.from({ length: perSheet ? result.sheets.length : 1 }, () => [])
  for (const placement of result.placements) {
    const part = partById.get(placement.partId)
    if (!part) continue
    let layerMap = layerMaps.get(part.id)
    if (!layerMap && remakeLayers) {
      const partLayer = layerName(part.name, usedLayerNames)
      layerMap = {}
      for (const entity of part.entities) layerMap[entity.layer] = partLayer
      layerMaps.set(part.id, layerMap)
    }
    files[perSheet ? placement.sheet : 0]?.push({
      entities: part.entities,
      origin: part.origin,
      theta: placement.theta,
      mirror: placement.mirror,
      t: { x: placement.tx + (perSheet ? 0 : (layout.offsets[placement.sheet] ?? 0)), y: placement.ty },
      layerMap,
      blockName: layerName(part.name, usedBlockNames),
    })
  }
  // As fine as the finest drawing was read (see fitTolerances).
  const read = buildOpts()
  const exportCurveTol = state.files.reduce((finest, file) => Math.min(finest, fitTolerances(file.size, read).curveTol), read.curveTol)
  files.forEach((groups, fileIndex) => {
    const dxf = writeDxf(groups, {
      mergeLines: els.merge.checked,
      mergeTol: Math.max(num(els.mergeTol, 0.05), 1e-6),
      curveTol: exportCurveTol,
      units: commonUnit(state.files.map((file) => file.units)) ?? undefined,
      blocks: els.blocks.checked,
    })
    const name = perSheet ? `nested-sheet-${fileIndex + 1}.dxf` : 'nested.dxf'
    // A browser may drop downloads started in the same instant: space them out.
    setTimeout(() => saveFile(name, dxf), fileIndex * 400)
  })
}

function saveFile(name: string, text: string): void {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/dxf' }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}

// ---------- events ----------

els.drop.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).id !== 'demo-link') els.fileInput.click()
})
els.drop.addEventListener('keydown', (e) => {
  if (e.target !== els.drop || (e.key !== 'Enter' && e.key !== ' ')) return
  e.preventDefault() // Space would scroll
  els.fileInput.click()
})
// Files can be dropped anywhere on the page: left to itself, the browser would
// open a file that missed the zone in place of the app.
const carriesFiles = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') ?? false
window.addEventListener('dragover', (e) => {
  if (!carriesFiles(e)) return
  e.preventDefault()
  els.drop.classList.add('dragover')
})
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) els.drop.classList.remove('dragover') // left the window
})
window.addEventListener('drop', (e) => {
  if (!carriesFiles(e)) return
  e.preventDefault()
  els.drop.classList.remove('dragover')
  if (e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files)
})
els.fileInput.addEventListener('change', () => {
  if (els.fileInput.files?.length) void addFiles(els.fileInput.files)
  els.fileInput.value = ''
})
els.demoLink.addEventListener('click', (e) => {
  e.preventDefault()
  loadDemo()
})
els.clearParts.addEventListener('click', () => {
  clearMessages()
  abandonNest()
  state.files = []
  state.parts = []
  state.result = null
  setTab('parts')
  syncUi()
  canvasView.request()
})

for (const el of [els.grouping, els.joinTol, els.curveTol]) {
  el.addEventListener('change', () => {
    if (state.files.length) rebuildParts()
  })
}

els.sheetMode.addEventListener('change', () => {
  const mode = els.sheetMode.value
  els.sheetDims.style.display = mode === 'auto' ? 'none' : ''
  els.marginRow.style.display = mode === 'auto' ? 'none' : ''
  ;(els.sheetH.parentElement!.parentElement as HTMLElement).style.visibility = mode === 'wh' ? 'visible' : 'hidden'
  // Tightening does nothing on fixed-size sheets: say so rather than ignore the setting.
  els.tightenNote.hidden = mode !== 'wh'
})

for (const el of Object.values(settingControls)) {
  el.addEventListener('change', saveSettings)
  el.addEventListener('input', saveSettings)
}

// "Advanced settings": a drawer over the right side of the window. Opening it
// adds a history entry (#advanced-settings), so that the browser's or the
// phone's Back button closes the drawer instead of leaving the page; closing
// it any other way takes that entry off again.
const DRAWER_HASH = '#advanced-settings'
function showDrawer(open: boolean): void {
  els.moreSettings.hidden = !open
  els.moreBtn.setAttribute('aria-expanded', String(open))
  if (open) els.moreClose.focus()
  else els.moreBtn.focus()
}
function setMoreSettingsOpen(open: boolean): void {
  if (open === !els.moreSettings.hidden) return
  if (open) {
    history.pushState({ drawer: true }, '', DRAWER_HASH)
    showDrawer(true)
  } else if (history.state?.drawer) {
    history.back() // closes it, in the popstate handler below
  } else {
    showDrawer(false)
  }
}
window.addEventListener('popstate', () => {
  const open = history.state?.drawer === true
  if (open !== !els.moreSettings.hidden) showDrawer(open)
})
// A reload or a shared link with the drawer's hash opens on the plain page.
if (location.hash === DRAWER_HASH) history.replaceState(null, '', location.pathname + location.search)
els.moreBtn.addEventListener('click', () => setMoreSettingsOpen(els.moreSettings.hidden))
els.moreClose.addEventListener('click', () => setMoreSettingsOpen(false))
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.moreSettings.hidden) setMoreSettingsOpen(false)
})
document.addEventListener('pointerdown', (e) => {
  const target = e.target as HTMLElement
  if (!els.moreSettings.hidden && !target.closest('#more-settings') && !target.closest('#more-btn')) setMoreSettingsOpen(false)
})

// On a phone the page shows one section at a time under the preview (see style.css).
type Panel = 'parts' | 'settings' | 'result'
function showPanel(panel: Panel): void {
  els.app.dataset.panel = panel
}
els.toSettingsBtn.addEventListener('click', () => showPanel('settings'))
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-panel-tab]')) {
  button.addEventListener('click', () => showPanel(button.dataset.panelTab as Panel))
}
els.resetSettings.addEventListener('click', resetSettings)

for (const el of document.querySelectorAll('.app-version')) el.textContent = __APP_VERSION__
loadSettings()
els.sheetMode.dispatchEvent(new Event('change'))

els.nestBtn.addEventListener('click', () => void startNest())
els.cancelBtn.addEventListener('click', () => {
  // While improving there is already a result: stopping keeps it.
  if (state.stopImproving) {
    state.stopImproving()
    return
  }
  stopPool(false)
  message('Nesting cancelled.', 'warn')
})
els.downloadBtn.addEventListener('click', () => {
  if ((state.result?.sheets.length ?? 0) < 2) return download(false)
  const open = els.downloadMenu.hidden
  els.downloadMenu.hidden = !open
  els.downloadBtn.setAttribute('aria-expanded', String(open))
  if (open) els.downloadOne.focus()
})
els.downloadOne.addEventListener('click', () => {
  closeDownloadMenu()
  download(false)
})
els.downloadEach.addEventListener('click', () => {
  closeDownloadMenu()
  download(true)
})
// Clicking elsewhere, or Escape, closes the menu.
document.addEventListener('click', (e) => {
  if (!els.downloadMenu.hidden && !(e.target as HTMLElement).closest('.download')) closeDownloadMenu()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.downloadMenu.hidden) {
    closeDownloadMenu()
    els.downloadBtn.focus()
  }
})
els.tabParts.addEventListener('click', () => {
  setTab('parts')
  fitPartsView()
})
els.tabNested.addEventListener('click', () => {
  if (state.result) {
    setTab('nested')
    fitNestedView()
  }
})

syncUi()
