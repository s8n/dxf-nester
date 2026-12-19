#!/usr/bin/env node
// Turn bench/out/nests.json (written by show.ts) into a page of drawings.
//
//   node bench/report.mjs              writes bench/out/nests.html (open it in a browser)
//   node bench/report.mjs --fragment   the same without the <html> shell

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const reports = JSON.parse(readFileSync(join(here, 'out', 'nests.json'), 'utf8'))
const fragment = process.argv.includes('--fragment')

const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const pct = (fraction) => `${(fraction * 100).toFixed(1)} %`
const num = (value) => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2))
const secs = (seconds) => (seconds < 10 ? `${seconds.toFixed(1)} s` : `${seconds.toFixed(0)} s`)

// Reports written before jobs without a sheet existed have no mode.
const modeOf = (report) => report.mode ?? (report.length != null ? 'strip' : 'sheets')
// (A job's spacing-0 twin, "<id>-gap0", belongs with the job.)
const variant = (report) => {
  const id = report.id.replace(/-gap0$/, '')
  return id.endsWith('-strip') ? 'strip' : id.endsWith('-auto') ? 'auto' : ''
}
const groups = [
  ['Real projects', 'Drawings from public open-hardware repositories, on stock sizes I picked for them.', (report) => !report.id.startsWith('esicup-') && report.source !== 'this repository' && !variant(report)],
  ['Your fixtures', 'The two files already in the repository.', (report) => report.source === 'this repository' && !variant(report)],
  ['Real projects on a strip', 'The same drawings on a strip as wide as the short side of their sheet, as short as possible. Drawn with the strip running left to right.', (report) => variant(report) === 'strip'],
  ['Real projects with no sheet', 'The same drawings with no sheet given (the app\'s Auto setting): the nest is judged by the area of its bounding box, the dashed outline. Drawn with its length running left to right.', (report) => variant(report) === 'auto'],
  ['Academic instances', 'ESICUP strip-packing benchmarks: a strip of fixed width, as short as possible. Drawn with the strip running left to right. <b>Best published</b> is the highest density reported for the instance, to compare with Material used: from Gardeyn, Vanden Berghe &amp; Wauters (2025, arXiv:2509.13329), whose solver sparrow ran 20 minutes per instance, and for one instance from the record solutions in sparrow\'s repository. Each job also gives the best figure from before sparrow and that of PackingSolver (Fontan 2023) under the same 20 minutes, as that paper reports them. They are long searches: a ceiling to measure against, where the nests here took seconds.', (report) => report.id.startsWith('esicup-')],
]

const result = (report) => (report.box ? `${num(report.box[0])} × ${num(report.box[1])}` : report.length != null ? `length ${num(report.length)}` : `${report.sheets} sheet${report.sheets === 1 ? '' : 's'}`)
// Stock consumed and the no-waste figure: in sheets, in strip length, or (no sheet) as an area.
const amount = (report, value) => (modeOf(report) === 'auto' ? Math.round(value).toLocaleString('en-US') : modeOf(report) === 'strip' ? num(value) : `${value.toFixed(2)} sheets`)
// The densities published for an academic instance, next to the nest's own
// "material used" (the same measure: piece area over strip width times length).
const published = (report) => {
  const reference = report.reference
  if (!reference) return ''
  if (reference.from === 'exact') return '100 % (a perfect fit exists: the pieces are a cut-up rectangle)'
  const entries = [`${reference.best.toFixed(1)} % best published${reference.from === 'sparrow-records' ? ' (sparrow record solution)' : ' (sparrow, 20-minute runs)'}`]
  if (reference.previousBest != null && reference.previousBest < reference.best) entries.push(`${reference.previousBest.toFixed(1)} % before sparrow`)
  if (reference.packingsolver != null) entries.push(`${reference.packingsolver.toFixed(1)} % PackingSolver, 20 minutes`)
  return entries.join(' · ')
}
// What tightening did to a job, where it ran.
const tightening = (report) => {
  if (!report.tightened) return ''
  const gain = report.tightened.before > 0 ? 1 - report.consumed / report.tightened.before : 0
  const work = `${report.tightened.moves.toLocaleString('en-US')} moves, ${secs(report.tightened.seconds)}`
  return gain > 1e-9 ? `${(gain * 100).toFixed(1)} % less, from ${amount(report, report.tightened.before)} (${work})` : `no gain (${work})`
}
const rotation = (report) => (report.rotationStep ? `${report.rotationStep}° steps` : 'no rotation')

const row = (report) => `<tr${report.placed < report.pieces ? ' class="short"' : ''}>
<th scope="row"><a href="#${report.id}">${esc(report.title)}</a></th>
<td>${esc(report.stock)}</td><td>${report.gap}</td><td>${report.placed} / ${report.pieces}</td>
<td>${result(report)}</td><td>${amount(report, report.consumed)}</td><td>${amount(report, report.ideal)}</td><td>${pct(report.utilization)}</td>${report.id.startsWith('esicup-') ? `<td>${report.reference ? `${report.reference.best.toFixed(1)} %` : '–'}</td>` : ''}<td>${secs(report.seconds)}</td></tr>`

const figure = (report) => `<figure id="${report.id}">
<figcaption>
<h3>${esc(report.title)}</h3>
<p class="kind">${esc(report.kind)}</p>
<dl>
<div><dt>Stock</dt><dd>${esc(report.stock)}</dd></div>
<div><dt>Spacing</dt><dd>${report.gap}</dd></div>
<div><dt>Rotation</dt><dd>${rotation(report)}</dd></div>
<div><dt>Placed</dt><dd${report.placed < report.pieces ? ' class="bad"' : ''}>${report.placed} / ${report.pieces}</dd></div>
<div><dt>Result</dt><dd>${result(report)}</dd></div>
<div><dt>Stock consumed</dt><dd>${amount(report, report.consumed)}</dd></div>
<div><dt>Parts alone</dt><dd>${amount(report, report.ideal)}</dd></div>
<div><dt>Material used</dt><dd>${pct(report.utilization)}</dd></div>
<div><dt>Time</dt><dd>${secs(report.seconds)}</dd></div>
${report.tightened ? `<div><dt>Tightening</dt><dd>${tightening(report)}</dd></div>` : ''}
${report.reference ? `<div><dt>Published for this instance</dt><dd>${published(report)}</dd></div>` : ''}
</dl>
${report.warnings.length ? `<p class="warn">${report.warnings.slice(0, 3).map(esc).join('<br>')}</p>` : ''}
</figcaption>
<div class="nest${modeOf(report) !== 'sheets' ? ' strip' : ''}">${report.svg}</div>
<p class="src">${esc(report.source.replace('https://github.com/', ''))} · ${esc(report.license)}</p>
</figure>`

// With tightening: what it did, per kind of job it applies to.
const tightenedLede = (() => {
  const ran = reports.filter((report) => report.tightened)
  if (!ran.length) return ''
  const part = (label, matching) => {
    if (!matching.length) return ''
    const mean = matching.reduce((sum, report) => sum + (1 - report.consumed / report.tightened.before), 0) / matching.length
    const gained = matching.filter((report) => report.consumed < report.tightened.before - 1e-9).length
    return `${label}: ${(mean * 100).toFixed(1)} % less on average, ${gained} of ${matching.length} jobs smaller`
  }
  const parts = [
    part('academic strips', ran.filter((report) => report.id.startsWith('esicup-'))),
    part('real projects on a strip', ran.filter((report) => variant(report) === 'strip')),
    part('real projects with no sheet', ran.filter((report) => variant(report) === 'auto')),
  ].filter(Boolean)
  return `<p class="lede"><b>Tightening.</b> Strips and nests without a sheet are shown after “Tighten the nest”, a setting the app leaves on Automatic (it then runs only where its rule expects a gain; here it is applied to every such job), at its default amount of work: parts are allowed to overlap in a shorter strip and are then pushed apart. Each such job says what it gained. In stock consumed, ${parts.join('; ')}. Fixed-size sheets are not affected.</p>`
})()

const sections = groups
  .map(([title, blurb, pick]) => {
    const matching = reports.filter(pick)
    if (!matching.length) return ''
    return `<section>
<h2>${title}</h2>
<p class="blurb">${blurb}</p>
<div class="scroll"><table>
<thead><tr><th scope="col">Job</th><th scope="col">Stock</th><th scope="col">Spacing</th><th scope="col">Placed</th><th scope="col">Result</th><th scope="col">Stock consumed</th><th scope="col">Parts alone</th><th scope="col">Material used</th>${matching.some((report) => report.id.startsWith('esicup-')) ? '<th scope="col">Best published</th>' : ''}<th scope="col">Time</th></tr></thead>
<tbody>${matching.map(row).join('')}</tbody>
</table></div>
${matching.map(figure).join('\n')}
</section>`
  })
  .join('\n')

const page = `<title>Benchmark nests</title>
<meta name="claude:viewport-fit-sides" content="cover">
<meta name="claude:search" content="How the DXF nester currently lays out a set of benchmark jobs: real open-hardware drawings, repository fixtures and academic ESICUP strip-packing instances. Each job shows a drawing of the nest with sheets or strip length, material used and run time. A baseline to compare later changes against.">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Space+Grotesk:wght@500;600&family=JetBrains+Mono:wght@400;500&display=swap">
<style>
/* Layout: a workshop cut-list. One column; each job is a drawing on a sheet-coloured ground with its figures beside it. */
:root {
  --bg: #f3f5f7; --panel: #ffffff; --ink: #16202b; --muted: #5a6877; --rule: #d5dbe2;
  --sheet: #e9edf1; --sheet-edge: #8795a4; --part-l: 46%; --part-a: 0.62; --edge-l: 28%;
  --accent: #0b6e69; --bad: #b3261e;
  --display: 'Space Grotesk', 'Inter', system-ui, sans-serif;
  --body: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif;
  --mono: 'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0f151b; --panel: #161e27; --ink: #e4eaf0; --muted: #93a1b0; --rule: #2a3542;
    --sheet: #0c1117; --sheet-edge: #55636f; --part-l: 58%; --part-a: 0.5; --edge-l: 74%;
    --accent: #4fc4bb; --bad: #ff8a80; color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #0f151b; --panel: #161e27; --ink: #e4eaf0; --muted: #93a1b0; --rule: #2a3542;
  --sheet: #0c1117; --sheet-edge: #55636f; --part-l: 58%; --part-a: 0.5; --edge-l: 74%;
  --accent: #4fc4bb; --bad: #ff8a80; color-scheme: dark;
}
body { background: var(--bg); color: var(--ink); font: 15px/1.55 var(--body); }
.wrap { max-width: 1180px; margin: 0 auto; padding-block: 2.5rem 4rem;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px));
  display: flex; flex-direction: column; gap: 3rem; }
header { display: flex; flex-direction: column; gap: 0.6rem; }
h1 { font: 600 2rem/1.15 var(--display); margin: 0; text-wrap: balance; }
h2 { font: 600 1.35rem/1.2 var(--display); margin: 0; }
h3 { font: 600 1.05rem/1.25 var(--display); margin: 0; text-wrap: balance; }
p { margin: 0; }
.lede, .blurb { color: var(--muted); max-width: 65ch; }
section { display: flex; flex-direction: column; gap: 1.25rem; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 0.45rem 0.9rem 0.45rem 0; border-bottom: 1px solid var(--rule); white-space: nowrap; }
thead th { font: 500 0.72rem/1.4 var(--body); letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
tbody th { font-weight: 500; }
td { font-family: var(--mono); font-size: 0.82rem; }
a { color: var(--accent); text-decoration: none; }
a:hover, a:focus-visible { text-decoration: underline; }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
tr.short td:nth-child(4), .bad { color: var(--bad); font-weight: 500; }
figure { margin: 0; background: var(--panel); border: 1px solid var(--rule); border-radius: 6px; padding: 1.1rem;
  display: flex; flex-direction: column; gap: 0.9rem; min-width: 0; scroll-margin-top: 1rem; }
figcaption { display: flex; flex-direction: column; gap: 0.35rem; }
.kind { color: var(--muted); font-size: 0.9rem; }
dl { display: flex; flex-wrap: wrap; gap: 0.4rem 1.6rem; margin: 0.35rem 0 0; }
dl div { display: flex; flex-direction: column; }
dt { font-size: 0.68rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
dd { margin: 0; font: 500 0.88rem/1.4 var(--mono); font-variant-numeric: tabular-nums; }
.warn { color: var(--bad); font-size: 0.8rem; }
.nest { background: var(--sheet); border-radius: 4px; padding: 10px; }
.nest svg { display: block; width: 100%; height: auto; max-height: 78vh; }
.nest.strip svg { max-height: 46vh; }
.sheet { fill: none; stroke: var(--sheet-edge); stroke-width: 1.2; stroke-dasharray: 6 4; vector-effect: non-scaling-stroke; }
.part { fill: hsl(var(--h) 58% var(--part-l) / var(--part-a)); fill-rule: evenodd; stroke: hsl(var(--h) 50% var(--edge-l)); stroke-width: 1; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
.open { fill: none; stroke: hsl(var(--h) 50% var(--edge-l)); stroke-width: 1; vector-effect: non-scaling-stroke; }
.src { font: 0.72rem/1.4 var(--mono); color: var(--muted); overflow-wrap: anywhere; }
</style>
<div class="wrap">
<header>
<h1>Benchmark nests</h1>
<p class="lede">How the nester lays out each benchmark job today: ${reports[0]?.improve ? `the first nest plus ${reports[0].improve} extra layouts, the app's default` : 'the first nest, with no extra layouts tried'}. ${reports.length} jobs, ${reports.reduce((sum, report) => sum + report.pieces, 0)} pieces in total. Dashed outlines are sheets; every part type has its own colour.</p>
${tightenedLede}
<p class="lede"><b>Stock consumed</b> is the absolute measure: for sheets, the sheets used minus the leftover worth keeping (free rectangles of at least 3 % of a sheet, narrow ones counted in part or not at all, the drop from a frame's window included), so one small part on a ninth sheet costs a fraction, not a whole sheet. For a strip it is the used length, and with no sheet the area of the nest's bounding box. <b>Parts alone</b> is the same unit with no waste at all, the floor no nest can beat.</p>
</header>
${sections}
</div>`

const outFile = join(here, 'out', fragment ? 'nests.fragment.html' : 'nests.html')
writeFileSync(outFile, fragment ? page : `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${page.replace('<div class="wrap">', '</head><body><div class="wrap">')}</body></html>`)
console.log(`wrote ${outFile}`)
