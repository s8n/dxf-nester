#!/usr/bin/env node
// Turn bench/out/nests.json (written by show.ts) into two pages of drawings:
//
//   bench/out/nests/          every job, to look at privately
//   bench/out/nests-public/   only drawings published under a licence, to share
//
// Each folder holds:
//   index.html      the page, opened in a browser as it is
//   fragment.html   the same without the <html> shell, to publish as an artifact
//   runs/<version>.html   this run's content alone, which the page's run picker loads
//   runs/index.json       the runs the picker lists, newest first
//
// runs/index.json is added to, not replaced: put the published page's copy there
// before running this, and older runs stay in the picker. Their runs/<version>.html
// files stay with the published page.

import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const reports = JSON.parse(readFileSync(join(here, 'out', 'nests.json'), 'utf8'))

const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const pct = (fraction) => `${(fraction * 100).toFixed(1)} %`
const num = (value) => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2))
const secs = (seconds) => (seconds < 10 ? `${seconds.toFixed(1)} s` : `${seconds.toFixed(0)} s`)

// The run: the code the jobs nested in it came from, and when. Jobs carried over
// from an earlier run (show.ts --reuse) keep their own. Results written before
// show.ts recorded a version get the checkout's version now, the same way.
const fresh = reports.filter((report) => !report.carried)
const latest = [...(fresh.length ? fresh : reports)].sort((a, b) => (b.ranAt ?? '').localeCompare(a.ranAt ?? ''))[0]
const version = latest?.version ?? (() => {
  const git = (args) => execSync(`git ${args}`, { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).trim()
  try {
    return `v${git('log -1 --date=format-local:%Y%m%d%H%M --format=%cd')}-${git('rev-parse --short=7 HEAD')}`
  } catch {
    return 'dev'
  }
})()
const ranAt = latest?.ranAt ?? new Date().toISOString()
// The app as Cloudflare Pages deployed it. Each deploy has an address of its own,
// named by Cloudflare's deployment id (not the commit), which its check on the
// commit in GitHub reports; found with gh. None for uncommitted code ("+"), a
// commit Cloudflare did not deploy, or where gh cannot reach GitHub.
const LATEST_APP = 'https://dxfnester.pages.dev'
const deployAddress = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.pages\.dev\/?$/
const appAt = (() => {
  const hash = version.match(/-([0-9a-f]{7,40})$/)?.[1]
  if (!hash) return null
  try {
    const repo = execSync('git remote get-url origin', { encoding: 'utf8' }).trim().match(/([^/:]+\/[^/]+?)(\.git)?$/)[1]
    const summaries = JSON.parse(execSync(`gh api repos/${repo}/commits/${hash}/check-runs --jq "[.check_runs[] | select(.app.slug == \\"cloudflare-workers-and-pages\\") | .output.summary]"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
    const found = summaries.join(' ').match(/Preview URL:.*?href='([^']+)'/s)?.[1]
    return found && deployAddress.test(found) ? found : null
  } catch {
    return null
  }
})()
const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

// A drawing may be shown publicly when its project states a licence.
const licensed = (report) => !report.license.startsWith('not stated')

// Reports written before jobs without a sheet existed have no mode.
const modeOf = (report) => report.mode ?? (report.length != null ? 'strip' : 'sheets')
// (A job's spacing-0 twin, "<id>-gap0", belongs with the job.)
const variant = (report) => {
  const id = report.id.replace(/-gap0$/, '')
  return id.endsWith('-strip') ? 'strip' : id.endsWith('-auto') ? 'auto' : ''
}
const academic = (report) => report.id.startsWith('esicup-')

const groups = [
  {
    id: 'sheets',
    title: 'Real projects on sheets',
    blurb: ['Drawings from open-hardware projects, each on a sheet size that suits it.'],
    pick: (report) => !academic(report) && report.source !== 'this repository' && !variant(report),
  },
  {
    id: 'fixtures',
    title: 'Repository fixtures',
    blurb: ['The two drawings in the repository’s own tests.'],
    pick: (report) => report.source === 'this repository' && !variant(report),
  },
  {
    id: 'strips',
    title: 'Real projects on a strip',
    blurb: ['The same drawings on a strip as wide as the short side of their sheet, made as short as possible. Strips run left to right.'],
    pick: (report) => variant(report) === 'strip',
  },
  {
    id: 'auto',
    title: 'Real projects with no sheet',
    blurb: ['The same drawings with no sheet at all, the app’s Auto setting. What counts is the area of the nest’s bounding box, the dashed outline.'],
    pick: (report) => variant(report) === 'auto',
  },
  {
    id: 'academic',
    title: 'Academic instances',
    blurb: [
      'ESICUP strip-packing benchmarks: a strip of fixed width, made as short as possible.',
      '<b>Best published</b> is the highest density reported for the instance, measured the same way as material used. It comes from Gardeyn, Vanden Berghe &amp; Wauters (2025, arXiv:2509.13329), whose solver sparrow ran 20 minutes per instance; each job also lists the best figure from before sparrow and PackingSolver’s (Fontan 2023) in the same 20 minutes. These are long searches, a ceiling to measure against: the nests here take seconds.',
      'Runs from before 24 December 2026 laid 11 of the 16 instances the wrong way round in the strip (all but Fu, Jakobs, Mao and Marques), so their figures for those do not compare with the published ones or with later runs.',
    ],
    pick: academic,
  },
]

const result = (report) => (report.box ? `${num(report.box[0])} × ${num(report.box[1])}` : report.length != null ? `length ${num(report.length)}` : `${report.sheets} sheet${report.sheets === 1 ? '' : 's'}`)
// Stock consumed and the no-waste figure: in sheets, in strip length, or (no sheet) as an area.
const amount = (report, value) => (modeOf(report) === 'auto' ? Math.round(value).toLocaleString('en-US') : modeOf(report) === 'strip' ? num(value) : `${value.toFixed(2)} sheets`)
// The densities published for an academic instance, next to the nest's own material used.
const published = (report) => {
  const reference = report.reference
  if (!reference) return ''
  if (reference.from === 'exact') return '100 % (a perfect fit exists: the pieces are a cut-up rectangle)'
  const entries = [`${reference.best.toFixed(1)} % best${reference.from === 'sparrow-records' ? ' (sparrow record solution)' : ' (sparrow, 20 minutes)'}`]
  if (reference.previousBest != null && reference.previousBest < reference.best) entries.push(`${reference.previousBest.toFixed(1)} % before sparrow`)
  if (reference.packingsolver != null) entries.push(`${reference.packingsolver.toFixed(1)} % PackingSolver`)
  return entries.join(' · ')
}
const gainOf = (report) => (report.tightened.before > 0 ? 1 - report.consumed / report.tightened.before : 0)
// What tightening did to a job, where it ran.
const tightening = (report) => {
  if (!report.tightened) return ''
  const gain = gainOf(report)
  const work = `${report.tightened.moves.toLocaleString('en-US')} moves, ${secs(report.tightened.seconds)}`
  return gain > 1e-9 ? `${(gain * 100).toFixed(1)} % less, from ${amount(report, report.tightened.before)} (${work})` : `no gain (${work})`
}
const rotation = (report) => (report.rotationStep ? `${report.rotationStep}° steps` : 'none')
// The manifest's licence text, labelled so that it reads on its own.
const licenseText = (report) => (licensed(report) ? `License: ${esc(report.license)}` : 'License not stated')
const sourceLine = (report) => {
  if (report.source === 'this repository') return 'This repository · License: MIT'
  const name = esc(report.source.replace('https://github.com/', ''))
  return `<a href="${esc(report.source)}">${name}</a> · ${licenseText(report)}`
}

const columns = (withBest) => ['Job', 'Stock', 'Spacing', 'Placed', 'Result', 'Stock consumed', 'Parts alone', 'Material used', ...(withBest ? ['Best published'] : []), 'Time']
const row = (report, withBest) => {
  const cells = [
    esc(report.stock),
    report.gap,
    `${report.placed} / ${report.pieces}`,
    result(report),
    amount(report, report.consumed),
    amount(report, report.ideal),
    pct(report.utilization),
    ...(withBest ? [report.reference ? `${report.reference.best.toFixed(1)} %` : '–'] : []),
    secs(report.seconds),
  ]
  const labels = columns(withBest).slice(1)
  return `<tr${report.placed < report.pieces ? ' class="short"' : ''}><th scope="row"><a href="#${report.id}">${esc(report.title)}</a>${report.carried ? ' <span class="carried">earlier run</span>' : ''}</th>${cells.map((cell, i) => `<td data-l="${labels[i]}">${cell}</td>`).join('')}</tr>`
}

const figure = (report) => {
  const facts = [
    ['Stock', esc(report.stock)],
    ['Spacing', report.gap],
    ['Rotation', rotation(report)],
    ['Placed', `${report.placed} / ${report.pieces}`, report.placed < report.pieces],
    ['Result', result(report)],
    ['Stock consumed', amount(report, report.consumed)],
    ['Parts alone', amount(report, report.ideal)],
    ['Material used', pct(report.utilization)],
    ['Time', secs(report.seconds)],
  ]
  const notes = [
    report.tightened ? ['Tightening', tightening(report)] : null,
    report.reference ? ['Published for this instance', published(report)] : null,
    report.carried ? ['Earlier run', `Taken from the run of ${day(report.ranAt)} (code ${esc(report.version)}): this job was not nested again.`] : null,
  ].filter(Boolean)
  return `<figure id="${report.id}">
<figcaption>
<h3>${esc(report.title)}${report.carried ? ' <span class="carried">earlier run</span>' : ''}</h3>
<p class="kind">${esc(report.kind)}</p>
</figcaption>
<div class="nest${modeOf(report) !== 'sheets' ? ' strip' : ''}">${report.svg}</div>
<dl class="facts">${facts.map(([term, value, bad]) => `<div><dt>${term}</dt><dd${bad ? ' class="bad"' : ''}>${value}</dd></div>`).join('')}</dl>
${notes.length ? `<dl class="notes">${notes.map(([term, value]) => `<div><dt>${term}</dt><dd>${value}</dd></div>`).join('')}</dl>` : ''}
${report.warnings.length ? `<p class="warn">${report.warnings.slice(0, 3).map(esc).join('<br>')}</p>` : ''}
<p class="src">${sourceLine(report)}</p>
</figure>`
}

// The run's headline figures: per kind of tightened job, and the academic jobs
// against the best published.
const headline = (chosen) => {
  const items = []
  const tightened = (label, matching) => {
    if (!matching.length) return
    const mean = matching.reduce((sum, report) => sum + gainOf(report), 0) / matching.length
    const gained = matching.filter((report) => gainOf(report) > 1e-9).length
    items.push([`${(mean * 100).toFixed(1)} %`, `less stock after tightening, ${label} (${gained} of ${matching.length} jobs)`])
  }
  const ran = chosen.filter((report) => report.tightened)
  tightened('academic strips', ran.filter(academic))
  tightened('real strips', ran.filter((report) => variant(report) === 'strip'))
  tightened('no sheet', ran.filter((report) => variant(report) === 'auto'))
  const scored = chosen.filter((report) => academic(report) && report.reference?.best)
  if (scored.length) {
    const ours = scored.reduce((sum, report) => sum + report.utilization * 100, 0) / scored.length
    const best = scored.reduce((sum, report) => sum + report.reference.best, 0) / scored.length
    items.push([`${ours.toFixed(1)} %`, `material used on the academic instances, against ${best.toFixed(1)} % best published`])
  }
  return items
}

// The machines the times were taken on: one line per run the jobs come from.
const machineText = (machine) => machine ? `${machine.cpu}, ${machine.cores} cores, ${machine.memoryGB} GB, ${machine.os}, Node ${machine.node.replace(/^v/, '')}${machine.note ? ` (${machine.note})` : ''}` : 'not recorded'
const machines = (chosen) => {
  // Jobs by the machine they ran on; runs on the same machine share a line.
  const byMachine = new Map()
  for (const report of chosen) {
    const text = machineText(report.machine)
    if (!byMachine.has(text)) byMachine.set(text, { count: 0, days: new Set() })
    byMachine.get(text).count++
    byMachine.get(text).days.add(day(report.ranAt))
  }
  const caveat = 'They depend on the machine: a faster one takes less time, and tightening runs its 8 runs side by side on as many cores as it has.'
  if (byMachine.size === 1) return `<p class="machine">Times were taken on ${esc([...byMachine.keys()][0])}. ${caveat}</p>`
  return `<p class="machine">Times were taken on more than one machine. ${caveat}</p><ul class="machine">${[...byMachine].map(([text, { count, days }]) => `<li>${count} jobs (${[...days].join(', ')}): ${esc(text)}</li>`).join('')}</ul>`
}

// One run's content: what the run picker swaps.
const content = (chosen, isPublic) => {
  const improve = chosen[0]?.improve
  const sections = groups.map((group) => ({ ...group, matching: chosen.filter(group.pick) })).filter((group) => group.matching.length)
  const withheld = reports.filter((report) => !licensed(report)).length
  return `<header class="lead">
<p class="run">Run of ${day(ranAt)} · code ${esc(version)}</p>
${machines(chosen)}
<p>How the nester lays out each benchmark job: ${improve ? `the first nest plus ${improve} extra layouts, the app’s default` : 'the first nest alone'}. ${chosen.length} jobs, ${chosen.reduce((sum, report) => sum + report.pieces, 0)} pieces. Dashed outlines are sheets, and each part type has its own colour.</p>
${chosen.some((report) => report.tightened) ? '<p>Strips and nests with no sheet are shown after tightening, at its default amount of work. The app runs it only where it expects a gain; here every such job gets it.</p>' : ''}
${(() => {
  const carried = chosen.filter((report) => report.carried)
  if (!carried.length) return ''
  const runs = [...new Set(carried.map((report) => `${day(report.ranAt)} (${report.version})`))]
  return `<p>Only some jobs were nested in this run. ${carried.length} of ${chosen.length} are taken from ${runs.length === 1 ? `the run of ${esc(runs[0])}` : `earlier runs (${esc(runs.join(', '))})`}. Their drawings and settings have not changed since; whether a change to the nester would affect them was judged by whoever chose the jobs to run again. Each is marked <span class="carried">earlier run</span>.</p>`
})()}
${isPublic ? '<p>Every drawing belongs to the project named under it and is shown under that project’s license.</p>' : withheld > 0 ? `<p>This page includes ${withheld} jobs whose projects state no license; the page meant for sharing leaves them out.</p>` : ''}
</header>
<ul class="figures">${headline(chosen).map(([value, label]) => `<li><b>${value}</b><span>${label}</span></li>`).join('')}</ul>
<dl class="terms">
<div><dt>Stock consumed</dt><dd>On sheets: the sheets used, minus leftover worth keeping (free rectangles of at least 3 % of a sheet; narrow ones count in part or not at all). On a strip: the length used. With no sheet: the area of the bounding box.</dd></div>
<div><dt>Parts alone</dt><dd>The same measure with no waste at all, the floor no nest can beat.</dd></div>
<div><dt>Material used</dt><dd>Part area over the stock the nest takes up.</dd></div>
</dl>
<nav class="scroll">${sections.map((group) => `<a href="#${group.id}">${group.title}</a>`).join('')}</nav>
${sections.map((group) => {
  const withBest = group.matching.some(academic)
  return `<section id="${group.id}">
<h2>${group.title}</h2>
${group.blurb.map((text) => `<p class="blurb">${text}</p>`).join('\n')}
<div class="scroll"><table class="stack">
<thead><tr>${columns(withBest).map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead>
<tbody>${group.matching.map((report) => row(report, withBest)).join('')}</tbody>
</table></div>
${group.matching.map(figure).join('\n')}
</section>`
}).join('\n')}`
}

const style = `<style>
/* The app's own look: a charcoal workbench with one orange accent, system type. */
:root { color-scheme: dark;
  --bg: #141517; --panel: #1c1d20; --panel-2: #25272b; --border: #3a3d42; --border-strong: #6e737b;
  --ink: #ecedee; --muted: #9a9ea5; --accent: #ff7a1a; --accent-text: #ff9a4d; --danger: #f87171;
  --sans: 'Segoe UI', system-ui, -apple-system, sans-serif;
  --mono: ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace; }
* { box-sizing: border-box; min-width: 0; }
body { background: var(--bg); color: var(--ink); font: 16px/1.6 var(--sans); overflow-x: clip; margin: 0; }
.band { padding-left: max(5vw, 16px, env(safe-area-inset-left, 0px)); padding-right: max(5vw, 16px, env(safe-area-inset-right, 0px)); }
.top { background: var(--panel); border-bottom: 1px solid var(--border); padding-block: 1.5rem; }
.top .inner { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: 1rem 2rem; }
.wrap { max-width: 1240px; margin: 0 auto; }
main.wrap { padding-block: 2rem 4rem; display: flex; flex-direction: column; gap: 2.5rem; }
h1 { font-size: clamp(1.9rem, 4vw, 2.6rem); line-height: 1.05; font-weight: 600; margin: 0; }
h2 { font-size: 1.45rem; line-height: 1.2; font-weight: 600; margin: 0; }
h3 { font-size: 1.05rem; line-height: 1.3; font-weight: 600; margin: 0; }
p { margin: 0; }
a { color: var(--accent-text); text-decoration: none; }
a:hover, a:focus-visible { text-decoration: underline; }
a:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.controls { display: flex; flex-wrap: wrap; align-items: end; gap: 0.8rem 1rem; }
.apps { display: flex; flex-wrap: wrap; gap: 0.6rem; }
.button { display: inline-flex; align-items: center; min-height: 44px; padding: 0.55rem 1rem; border-radius: 6px; font-weight: 600; font-size: 0.95rem; border: 1px solid var(--border); color: var(--ink); background: var(--panel-2); }
.button:first-child { background: var(--accent); border-color: var(--accent); color: #1a1206; }
.button:hover { text-decoration: none; border-color: var(--accent); }
.picker { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; color: var(--muted); }
select { font: 16px var(--sans); color: var(--ink); background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px; padding: 0.55rem 0.7rem; min-height: 44px; max-width: 100%; }
.lead { display: flex; flex-direction: column; gap: 0.8rem; max-width: 68ch; color: var(--muted); }
.lead .run { color: var(--accent-text); font-size: 0.9rem; }
.lead .machine { font-size: 0.9rem; }
ul.machine { margin: -0.4rem 0 0; padding-left: 1.2rem; }
.figures { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 1px; background: var(--border); border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.figures li { background: var(--panel); padding: 1rem 1.1rem; display: flex; flex-direction: column; gap: 0.25rem; }
.figures b { font-size: 2rem; line-height: 1.1; font-weight: 600; color: var(--accent); font-variant-numeric: tabular-nums; }
.figures span { color: var(--muted); font-size: 0.9rem; }
.terms { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: 1rem 2rem; margin: 0; }
.terms dt { font-weight: 600; }
.terms dd { margin: 0.2rem 0 0; color: var(--muted); font-size: 0.95rem; }
nav.scroll { display: flex; gap: 0.5rem; overflow-x: auto; padding-bottom: 0.25rem; }
nav.scroll a { flex: none; border: 1px solid var(--border); border-radius: 999px; padding: 0.45rem 0.9rem; color: var(--ink); font-size: 0.9rem; }
nav.scroll a:hover { border-color: var(--accent); text-decoration: none; }
section { display: flex; flex-direction: column; gap: 1.1rem; scroll-margin-top: 1rem; }
.blurb { color: var(--muted); max-width: 68ch; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; font-size: 0.9rem; }
th, td { text-align: left; padding: 0.5rem 1rem 0.5rem 0; border-bottom: 1px solid var(--border); white-space: nowrap; }
thead th { font-size: 0.8rem; font-weight: 500; color: var(--muted); }
tbody th { font-weight: 500; white-space: normal; min-width: 12rem; }
td { font-family: var(--mono); font-size: 0.82rem; }
tr.short td:nth-child(4), .bad { color: var(--danger); font-weight: 600; }
figure { margin: 0; background: var(--panel); border: 1px solid var(--border); border-radius: 6px; padding: 1.1rem; display: flex; flex-direction: column; gap: 0.9rem; scroll-margin-top: 1rem; }
figcaption { display: flex; flex-direction: column; gap: 0.2rem; }
.kind { color: var(--muted); font-size: 0.92rem; }
.nest { background: var(--bg); border: 1px solid var(--border); border-radius: 4px; padding: 10px; }
.nest svg { display: block; width: 100%; height: auto; max-height: 78vh; }
.nest.strip svg { max-height: 46vh; }
.sheet { fill: rgb(255 255 255 / 0.03); stroke: var(--border-strong); stroke-width: 1; stroke-dasharray: 6 4; vector-effect: non-scaling-stroke; }
.part { fill: hsl(var(--h) 65% 58% / 0.45); fill-rule: evenodd; stroke: hsl(var(--h) 65% 58%); stroke-width: 1.2; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
.open { fill: none; stroke: hsl(var(--h) 65% 58%); stroke-width: 1; vector-effect: non-scaling-stroke; }
dl.facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr)); gap: 0.6rem 1.2rem; margin: 0; }
dl.facts div, dl.notes div { display: flex; flex-direction: column; }
dt { font-size: 0.8rem; color: var(--muted); }
dd { margin: 0; }
dl.facts dd { font: 500 0.9rem/1.4 var(--mono); font-variant-numeric: tabular-nums; }
dl.notes { display: flex; flex-direction: column; gap: 0.6rem; margin: 0; border-top: 1px solid var(--border); padding-top: 0.8rem; }
dl.notes dd { font-size: 0.92rem; }
.warn { color: var(--danger); font-size: 0.85rem; }
.carried { display: inline-block; font-size: 0.75rem; font-weight: 500; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 0.5rem; white-space: nowrap; vertical-align: 0.1em; }
.src { font-size: 0.82rem; color: var(--muted); overflow-wrap: anywhere; }
#loading { color: var(--muted); }
@media (max-width: 600px) {
  table { font-size: 13px; }
  .stack thead { display: none; }
  .stack tr { display: grid; padding-block: 10px; border-bottom: 1px solid var(--border); }
  .stack th, .stack td { border: 0; white-space: normal; padding: 3px 0; }
  .stack td { display: flow-root; padding-inline-start: 8.5em; }
  .stack td::before { content: attr(data-l); float: inline-start; width: 8em; margin-inline-start: -8.5em; color: var(--muted); font-family: var(--sans); }
}
</style>`

// The run picker: lists runs/index.json and swaps in a run's content. It falls
// back to this run alone where the file cannot be fetched (a page opened from disk).
const script = `<script>
{
  const select = document.getElementById('run')
  const main = document.getElementById('content')
  const appAt = document.getElementById('app-at')
  const current = select.value
  // Each run's own deploy of the app, where it has one (only Cloudflare Pages addresses).
  const apps = new Map()
  const showApp = (version) => {
    const address = apps.get(version)
    if (address) appAt.href = address
    appAt.hidden = !address && !(version === current && appAt.getAttribute('href'))
  }
  const cache = new Map([[current, main.innerHTML]])
  fetch('runs/index.json').then((response) => (response.ok ? response.json() : [])).then((runs) => {
    if (!Array.isArray(runs) || !runs.length) return
    select.textContent = ''
    for (const run of runs) {
      const option = document.createElement('option')
      option.value = run.version
      option.textContent = run.label
      select.append(option)
      if (typeof run.app === 'string' && ${deployAddress}.test(run.app)) apps.set(run.version, run.app)
    }
    select.value = current
    select.disabled = runs.length < 2
  }).catch(() => {})
  select.addEventListener('change', async () => {
    const wanted = select.value
    showApp(wanted)
    if (!cache.has(wanted)) {
      main.innerHTML = '<p id="loading">Loading that run…</p>'
      try {
        const response = await fetch('runs/' + encodeURIComponent(wanted) + '.html')
        if (!response.ok) throw new Error(response.status)
        cache.set(wanted, await response.text())
      } catch {
        main.innerHTML = '<p id="loading">That run could not be loaded.</p>'
        return
      }
    }
    if (select.value === wanted) main.innerHTML = cache.get(wanted)
  })
}
</script>`

const variants = [
  {
    folder: 'nests',
    title: 'All benchmark nests',
    search: 'Every benchmark job of the DXF nester, including drawings whose projects state no license: real open-hardware parts on sheets, strips and with no sheet, repository fixtures and academic ESICUP strip-packing instances. Each job shows a drawing of the nest with stock consumed, material used and run time, and a picker switches between earlier runs. A private benchmark report.',
    pick: () => true,
    isPublic: false,
  },
  {
    folder: 'nests-public',
    title: 'Benchmark nests',
    search: 'How the DXF nester lays out a set of benchmark jobs: openly licensed hardware drawings on sheets, strips and with no sheet, repository fixtures and academic ESICUP strip-packing instances. Each job shows a drawing of the nest with stock consumed, material used and run time, and a picker switches between earlier runs. A benchmark report on a dark workbench background.',
    pick: licensed,
    isPublic: true,
  },
]

for (const page of variants) {
  const chosen = reports.filter(page.pick)
  const folder = join(here, 'out', page.folder)
  mkdirSync(join(folder, 'runs'), { recursive: true })
  const body = content(chosen, page.isPublic)
  writeFileSync(join(folder, 'runs', `${version}.html`), body)

  // The picker's list: this run joins what is already there.
  const indexFile = join(folder, 'runs', 'index.json')
  const known = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : []
  const label = `${day(ranAt)} · ${version}`
  const runs = [{ version, label, ranAt, ...(appAt ? { app: appAt } : {}) }, ...known.filter((run) => run.version !== version)].sort((a, b) => b.ranAt.localeCompare(a.ranAt))
  writeFileSync(indexFile, JSON.stringify(runs, null, 1))

  const html = `<title>${page.title}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<meta name="claude:search" content="${esc(page.search)}">
${style}
<div class="top band"><div class="wrap inner">
<h1>${page.title}</h1>
<div class="controls">
<nav class="apps"><a class="button" href="${LATEST_APP}">Open the latest DXF Nester</a><a class="button" id="app-at" href="${esc(appAt ?? '')}"${appAt ? '' : ' hidden'}>Open DXF Nester at this version</a></nav>
<label class="picker" for="run">Run<select id="run" disabled>${runs.map((run) => `<option value="${esc(run.version)}"${run.version === version ? ' selected' : ''}>${esc(run.label)}</option>`).join('')}</select></label>
</div>
</div></div>
<main id="content" class="wrap band">
${body}
</main>
${script}`
  writeFileSync(join(folder, 'fragment.html'), html)
  writeFileSync(join(folder, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${html.replace(`<div class="top band">`, '</head><body><div class="top band">')}</body></html>`)
  console.log(`wrote ${folder}: ${chosen.length} jobs, run ${version}, ${runs.length} run${runs.length === 1 ? '' : 's'} listed`)
}
