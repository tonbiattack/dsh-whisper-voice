/** Pure text-normalization, accuracy metrics and CSV rendering for the benchmark. */

/**
 * Normalization used for CER and insertion rate: Unicode NFKC, ASCII-letter
 * lowercasing, then removal of whitespace, punctuation and symbols. Digits,
 * Japanese kana/kanji and Latin letters (including underscore) remain.
 */
export function normalizeForCer(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, '')
}

/**
 * Levenshtein alignment between normalized reference (a) and hypothesis (b).
 * Insertions are characters present in the hypothesis but absent from the
 * reference.
 */
export function editOperations(a, b) {
  const rows = a.length + 1
  const cols = b.length + 1
  const distance = Array.from({ length: rows }, () => new Uint32Array(cols))
  const direction = Array.from({ length: rows }, () => new Uint8Array(cols))
  for (let i = 0; i < rows; i++) { distance[i][0] = i; direction[i][0] = 1 } // deletion
  for (let j = 0; j < cols; j++) { distance[0][j] = j; direction[0][j] = 2 } // insertion
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const substitution = distance[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      const deletion = distance[i - 1][j] + 1
      const insertion = distance[i][j - 1] + 1
      if (substitution <= deletion && substitution <= insertion) {
        distance[i][j] = substitution
        direction[i][j] = substitution === distance[i - 1][j - 1] ? 0 : 3
      } else if (deletion <= insertion) {
        distance[i][j] = deletion
        direction[i][j] = 1
      } else {
        distance[i][j] = insertion
        direction[i][j] = 2
      }
    }
  }
  let insertions = 0
  let deletions = 0
  let substitutions = 0
  let matches = 0
  let i = a.length
  let j = b.length
  while (i > 0 || j > 0) {
    const op = direction[i][j]
    if (op === 0 && i > 0 && j > 0) { matches++; i--; j-- }
    else if (op === 3 && i > 0 && j > 0) { substitutions++; i--; j-- }
    else if (op === 1) { deletions++; i-- }
    else if (op === 2) { insertions++; j-- }
    else if (i > 0) { deletions++; i-- }
    else { insertions++; j-- }
  }
  return { distance: distance[a.length][b.length], insertions, deletions, substitutions, matches }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const ASCII_WORD = /[A-Za-z0-9_]/

/**
 * A term matches only when it occurs verbatim (case-sensitive) in the
 * whitespace-collapsed hypothesis. ASCII alphanumeric/underscore edges must
 * not continue into a longer ASCII token, so "PR" does not match "PROMPT".
 */
export function hasExactTerm(hypothesis, term) {
  const collapsed = String(hypothesis).replace(/\s+/g, ' ').trim()
  const prefix = ASCII_WORD.test(term[0] ?? '') ? '(?<![A-Za-z0-9_])' : ''
  const suffix = ASCII_WORD.test(term[term.length - 1] ?? '') ? '(?![A-Za-z0-9_])' : ''
  return new RegExp(prefix + escapeRegExp(term) + suffix).test(collapsed)
}

export function computeMetrics(reference, hypothesis, terms = []) {
  const refNormalized = normalizeForCer(reference)
  const hypNormalized = normalizeForCer(hypothesis)
  const operations = editOperations(refNormalized, hypNormalized)
  const referenceLength = Math.max(1, refNormalized.length)
  const matchedTerms = terms.filter(term => hasExactTerm(hypothesis, term))
  return {
    referenceLength: refNormalized.length,
    distance: operations.distance,
    cer: operations.distance / referenceLength,
    insertionRate: operations.insertions / referenceLength,
    deletions: operations.deletions,
    substitutions: operations.substitutions,
    insertions: operations.insertions,
    termMatches: matchedTerms.length,
    termTotal: terms.length,
    termExactRate: terms.length === 0 ? 1 : matchedTerms.length / terms.length,
    missingTerms: terms.filter(term => !matchedTerms.includes(term)),
  }
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

/** Aggregate one pass's runs (micro-averaged accuracy, timing, term accuracy). */
export function aggregateSystem(runs) {
  let distance = 0
  let insertions = 0
  let referenceLength = 0
  let termMatches = 0
  let termTotal = 0
  for (const run of runs) {
    const metrics = computeMetrics(run.reference, run.hypothesis, run.terms)
    distance += metrics.distance
    insertions += metrics.insertions
    referenceLength += metrics.referenceLength
    termMatches += metrics.termMatches
    termTotal += metrics.termTotal
  }
  const warm = runs.map(run => run.inferenceMs)
  return {
    clips: runs.length,
    referenceChars: referenceLength,
    cer: referenceLength === 0 ? 0 : distance / referenceLength,
    insertionRate: referenceLength === 0 ? 0 : insertions / referenceLength,
    termMatches,
    termTotal,
    termExactRate: termTotal === 0 ? 1 : termMatches / termTotal,
    warmInferenceMedianMs: median(warm),
  }
}

/** Recompute the aggregate of each pass and across passes from stored runs. */
export function summarize(output) {
  return output.systems.map((system) => {
    const passes = [...new Set(system.runs.map(run => run.pass))].sort((a, b) => a - b)
    const passAggregates = passes.map(pass => ({
      pass,
      ...aggregateSystem(system.runs.filter(run => run.pass === pass)),
    }))
    const lastPass = passAggregates[passAggregates.length - 1]
    const firstRun = [...system.runs].sort((a, b) => a.pass - b.pass)[0]
    return {
      id: system.id,
      label: system.label,
      loadMs: system.loadMs,
      memoryMb: system.memoryMb,
      passes: passAggregates,
      aggregate: {
        ...lastPass,
        coldInferenceMs: firstRun?.inferenceMs ?? null,
      },
    }
  })
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function toCsv(output) {
  const header = [
    'system', 'label', 'pass', 'utterance_id', 'base_id', 'language', 'speaker', 'reference', 'hypothesis', 'terms',
    'cer', 'insertion_rate', 'term_matches', 'term_total', 'term_exact_rate', 'missing_terms', 'inference_ms', 'load_ms',
    'warm_working_set_mb', 'warm_private_mb',
  ]
  const lines = [header.join(',')]
  for (const system of output.systems) {
    for (const run of system.runs) {
      const metrics = computeMetrics(run.reference, run.hypothesis, run.terms)
      lines.push([
        system.id, system.label, run.pass, run.utteranceId, run.baseId, run.language, run.speaker, run.reference,
        run.hypothesis, run.terms.join('|'), metrics.cer.toFixed(6), metrics.insertionRate.toFixed(6),
        metrics.termMatches, metrics.termTotal, metrics.termExactRate.toFixed(6), metrics.missingTerms.join('|'),
        run.inferenceMs, system.loadMs, system.memoryMb?.warmWorkingSet, system.memoryMb?.warmPrivate,
      ].map(csvCell).join(','))
    }
  }
  return lines.join('\n') + '\n'
}
