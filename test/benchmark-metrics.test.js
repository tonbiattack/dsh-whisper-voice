import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateSystem, computeMetrics, editOperations, hasExactTerm, median, normalizeForCer } from '../benchmark/metrics.mjs'

test('normalization keeps letters, digits and underscore only', () => {
  assert.equal(normalizeForCer('GitHubのリポジトリに Issue を立てて、API の SQL クエリを修正してください。'), 'githubのリポジトリにissueを立ててapiのsqlクエリを修正してください')
  assert.equal(normalizeForCer('node_modulesを更新'), 'node_modulesを更新')
  assert.equal(normalizeForCer('ＧｉｔＨｕｂ　Ｉｓｓｕｅ'), 'githubissue')
})

test('Levenshtein operations classify insertion, deletion and substitution', () => {
  assert.deepEqual(editOperations('kitten', 'sitting'), { distance: 3, insertions: 1, deletions: 0, substitutions: 2, matches: 4 })
  assert.deepEqual(editOperations('abc', 'abdc'), { distance: 1, insertions: 1, deletions: 0, substitutions: 0, matches: 3 })
  assert.deepEqual(editOperations('abc', 'ac'), { distance: 1, insertions: 0, deletions: 1, substitutions: 0, matches: 2 })
})

test('metrics report CER, insertion rate and exact technical terms', () => {
  const metrics = computeMetrics('GitHubのIssueを修正', 'GitHubのイシューを修正', ['GitHub', 'Issue'])
  assert.equal(metrics.referenceLength, 15)
  assert.ok(metrics.cer > 0 && metrics.cer < 1)
  assert.equal(metrics.insertionRate, 0)
  assert.equal(metrics.termMatches, 1)
  assert.deepEqual(metrics.missingTerms, ['Issue'])

  const inserted = computeMetrics('APIを修正', 'APIを修正して確認', ['API'])
  assert.ok(inserted.insertions > 0)
  assert.ok(inserted.insertionRate > 0)
})

test('term matching is case-sensitive and boundary-aware for ASCII tokens', () => {
  assert.equal(hasExactTerm('GitHubのIssue', 'GitHub'), true)
  assert.equal(hasExactTerm('GitHubのIssue', 'github'), false)
  assert.equal(hasExactTerm('PROMPT settings', 'PR'), false)
  assert.equal(hasExactTerm('PR を作成', 'PR'), true)
  assert.equal(hasExactTerm('node modulesを更新', 'node_modules'), false)
  assert.equal(hasExactTerm('node_modulesを更新', 'node_modules'), true)
  assert.equal(hasExactTerm('Issue番号1234を確認', '1234'), true)
  assert.equal(hasExactTerm('DeepSeek Harnessの設定', 'DeepSeek Harness'), true)
})

test('aggregateSystem pools characters and terms and reports warm median', () => {
  const runs = [
    { reference: 'APIを修正', hypothesis: 'APIを修正', terms: ['API'], inferenceMs: 500 },
    { reference: 'APIを修正', hypothesis: 'APIを修正', terms: ['API'], inferenceMs: 100 },
    { reference: 'APIを修正', hypothesis: 'APIを修正', terms: ['API'], inferenceMs: 300 },
  ]
  const aggregate = aggregateSystem(runs)
  assert.equal(aggregate.cer, 0)
  assert.equal(aggregate.insertionRate, 0)
  assert.equal(aggregate.termExactRate, 1)
  assert.equal(aggregate.warmInferenceMedianMs, 300)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([]), null)
})
