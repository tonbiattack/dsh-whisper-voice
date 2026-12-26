#!/usr/bin/env node
/** Recompute benchmark metrics from the stored raw hypotheses (no models needed). */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarize, toCsv } from './metrics.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, '').split('=')
  return [key, rest.length === 0 ? true : rest.join('=')]
}))
const inputPath = args.get('input') ?? join(here, 'results.json')
const output = JSON.parse(readFileSync(inputPath, 'utf8'))
const summary = summarize(output)
const write = Boolean(args.get('write') || args.get('csv'))
if (write) {
  for (const system of summary) {
    const target = output.systems.find(candidate => candidate.id === system.id)
    if (!target) continue
    target.loadMs = system.loadMs
    target.memoryMb = system.memoryMb
    target.passes = system.passes
    target.aggregate = system.aggregate
  }
  output.normalization = {
    cerAndInsertionRate: 'Unicode NFKC, lowercase ASCII letters, then remove everything except Unicode letters, digits and underscore before character-level Levenshtein; insertions are characters in the hypothesis absent from the reference, divided by normalized reference length.',
    termExactRate: 'Case-sensitive verbatim occurrence of each dataset term (ASCII word-boundary aware for alphanumeric/underscore edges); pooled over all term occurrences.',
    timing: 'loadMs = process spawn until healthy/ready; coldInferenceMs = first pass-1 inference after load; warmInferenceMedianMs = median of pass-2 inferences (same clips, same order).',
    memory: 'WorkingSet64/PrivateMemorySize64 of the engine process sampled after pass 2 every 5 clips; maximum reported as warm RSS.',
  }
  const jsonPath = typeof args.get('write') === 'string' ? args.get('write') : inputPath
  writeFileSync(jsonPath, JSON.stringify(output, null, 2) + '\n')
  const csvPath = typeof args.get('csv') === 'string' ? args.get('csv') : join(here, 'results.csv')
  writeFileSync(csvPath, toCsv(output))
}
const rows = summary.map((system) => {
  const aggregate = system.aggregate
  return {
    system: system.id,
    clips: aggregate.clips,
    cer: Number(aggregate.cer.toFixed(4)),
    insertionRate: Number(aggregate.insertionRate.toFixed(4)),
    termExactRate: Number(aggregate.termExactRate.toFixed(4)),
    termMatches: aggregate.termMatches,
    termTotal: aggregate.termTotal,
    coldInferenceMs: Number(aggregate.coldInferenceMs?.toFixed(1)),
    warmInferenceMedianMs: aggregate.warmInferenceMedianMs === null ? null : Number(aggregate.warmInferenceMedianMs.toFixed(1)),
    loadMs: Number(system.loadMs.toFixed(1)),
    warmWorkingSetMb: system.memoryMb?.warmWorkingSet === null ? null : Number(system.memoryMb.warmWorkingSet?.toFixed(1)),
    warmPrivateMb: system.memoryMb?.warmPrivate === null ? null : Number(system.memoryMb.warmPrivate?.toFixed(1)),
  }
})
console.log(JSON.stringify(rows, null, 2))
