#!/usr/bin/env node
/**
 * Reproducible SenseVoice vs Whisper benchmark for dsh-whisper-voice.
 *
 * Engines:
 *   - sensevoice: the DSH standard SenseVoice worker (sherpa-onnx, CPU, 2 threads)
 *   - whisper-prompt: whisper-server q5_0 with the plugin's default prompt
 *   - whisper-no-prompt: the same whisper-server without any initial prompt
 *
 * The generated files are benchmark/results.json (raw hypotheses + metadata)
 * and benchmark/results.csv (per-run metrics). Recompute with recompute.mjs.
 *
 * Model/binary paths can be overridden with:
 *   WHISPER_SERVER, WHISPER_MODEL, SENSEVOICE_WORKER, SENSEVOICE_MODEL,
 *   SENSEVOICE_TOKENS, SENSEVOICE_VAD
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { homedir, cpus, totalmem, platform, arch, release, version as osVersion } from 'node:os'
import { randomBytes } from 'node:crypto'
import { aggregateSystem, summarize, toCsv } from './metrics.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, '').split('=')
  return [key, rest.length === 0 ? true : rest.join('=')]
}))
const datasetPath = args.get('dataset') ?? join(here, 'dataset.json')
const outJson = args.get('out') ?? join(here, 'results.json')
const outCsv = args.get('csv') ?? join(here, 'results.csv')
const repeatPasses = args.get('passes') ? Number(args.get('passes')) : 2
const selected = args.get('systems') ? String(args.get('systems')).split(',') : ['sensevoice', 'whisper-prompt', 'whisper-no-prompt']
const dataset = JSON.parse(readFileSync(datasetPath, 'utf8'))
const utterances = dataset.utterances
const dshHome = join(homedir(), '.dsh')
const exe = platform() === 'win32' ? '.exe' : ''

const DEFAULT_PROMPT = 'GitHubのリポジトリに Issue を立てて、API の SQL クエリを修正する。README に再現手順を追記する。プルリクエストをレビューして、TypeScript の型エラーとテストの失敗を直す。コミットをプッシュして PR を作成する。PNPM インストールを実行して、node_modules を更新する。'
const DEFAULT_PROMPT_EN = 'GitHub, API, SQL, repository, issue, pull request, commit, push, branch, merge, conflict, debug, error, test, build, log, server, client, file, folder, directory, install, request, response, database, query, token, authentication, permission, TypeScript, JavaScript, Node.js, Python, CLI'

const whisperServer = process.env.WHISPER_SERVER ?? join(dshHome, 'speech-to-text', 'whisper', 'bin', `whisper-server${exe}`)
const whisperModel = process.env.WHISPER_MODEL ?? join(dshHome, 'speech-to-text', 'whisper', 'models', 'ggml-large-v3-turbo-q5_0.bin')
const sensevoiceDataRoot = process.env.SENSEVOICE_DATA_ROOT ?? join(dshHome, 'speech-to-text', 'sensevoice')
const sensevoiceWorker = process.env.SENSEVOICE_WORKER ?? findSenseVoiceWorker()
const sensevoiceModel = process.env.SENSEVOICE_MODEL ?? join(sensevoiceDataRoot, 'models', 'sensevoice-onnx', 'model.int8.onnx')
const sensevoiceTokens = process.env.SENSEVOICE_TOKENS ?? join(sensevoiceDataRoot, 'models', 'sensevoice-onnx', 'tokens.txt')
const sensevoiceVad = process.env.SENSEVOICE_VAD ?? join(sensevoiceDataRoot, 'models', 'silero', 'silero_vad.onnx')

function findSenseVoiceWorker() {
  const candidates = [
    join(dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text-sensevoice', 'lib', 'worker.js'),
    join(dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh-experimental-speech-to-text-sensevoice', 'lib', 'worker.js'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

async function allocatePort() {
  const server = createServer()
  await new Promise((resolvePort, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolvePort() })
  })
  const port = server.address().port
  await new Promise(resolveClose => server.close(resolveClose))
  return port
}

function processMemory(pid) {
  if (!pid) return null
  try {
    if (platform() === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; "{0} {1}" -f $p.WorkingSet64, $p.PrivateMemorySize64`],
      { encoding: 'utf8', windowsHide: true }).trim()
      const [workingSet, privateBytes] = out.split(/\s+/).map(Number)
      return { pid, workingSetMb: workingSet / (1024 * 1024), privateMb: privateBytes / (1024 * 1024) }
    }
    const out = execFileSync('ps', ['-o', 'rss=,vsz=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    const [rssKb, vszKb] = out.split(/\s+/).map(Number)
    return { pid, workingSetMb: rssKb / 1024, privateMb: vszKb / 1024 }
  } catch (_error) {
    return null
  }
}

function readJsonIfExists(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (_error) { return null }
}

function dshVersion() {
  for (const candidate of [
    join(dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(dirname(sensevoiceWorker), '..', 'package.json'),
  ]) {
    const pkg = readJsonIfExists(candidate)
    if (pkg?.version) return pkg.version
  }
  return null
}

function environmentInfo() {
  const info = {
    os: `${platform()} ${release()}`,
    osVersion: osVersion(),
    arch: arch(),
    cpu: { model: cpus()[0]?.model ?? null, logicalProcessors: cpus().length },
    totalMemoryBytes: totalmem(),
    gpu: [],
    node: process.version,
    dsh: dshVersion(),
    whisperCpp: process.env.WHISPER_CPP_VERSION ?? 'v1.9.2 (installed by pinned setup script)',
    executionDevice: 'CPU',
    gpuAccelerationUsed: false,
  }
  if (platform() === 'win32') {
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress'],
      { encoding: 'utf8', windowsHide: true }).trim()
      const parsed = JSON.parse(out)
      info.gpu = Array.isArray(parsed) ? parsed : [parsed]
      const caption = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        '(Get-CimInstance Win32_OperatingSystem).Caption'], { encoding: 'utf8', windowsHide: true }).trim()
      if (caption) info.osVersion = caption
    } catch (_error) { /* GPU info is best-effort metadata */ }
  }
  return info
}

async function startSenseVoice() {
  for (const path of [sensevoiceWorker, sensevoiceModel, sensevoiceTokens, sensevoiceVad]) {
    if (!existsSync(path)) throw new Error(`SenseVoice asset not found: ${path} (set SENSEVOICE_WORKER/MODEL/TOKENS/VAD)`)
  }
  const token = randomBytes(32).toString('hex')
  const config = {
    providerId: 'sensevoice-local',
    dataRoot: sensevoiceDataRoot,
    model: sensevoiceModel,
    tokens: sensevoiceTokens,
    vad: sensevoiceVad,
    threads: 2,
    idleTimeoutMs: 0,
  }
  const started = performance.now()
  const child = spawn(process.execPath, [sensevoiceWorker, JSON.stringify(config)], {
    cwd: sensevoiceDataRoot,
    env: { ...process.env, DSH_SPEECH_TOKEN: token, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  let stdout = ''
  const port = await new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error(`SenseVoice worker start timeout: ${stderr}`)), 120000)
    child.stdout.on('data', chunk => {
      stdout += chunk
      const newline = stdout.indexOf('\n')
      if (newline < 0) return
      clearTimeout(timer)
      try { resolvePort(JSON.parse(stdout.slice(0, newline)).port) }
      catch (error) { reject(new Error(`Invalid SenseVoice readiness line: ${stdout}`, { cause: error })) }
    })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`SenseVoice worker exited before readiness (${code}): ${stderr}`)) })
  })
  const loadMs = performance.now() - started
  return {
    pid: child.pid,
    loadMs,
    async transcribe(utterance, audio) {
      const url = `http://127.0.0.1:${port}/transcribe?language=${encodeURIComponent(utterance.language)}`
      const startedInference = performance.now()
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'audio/wav' },
        body: audio,
      })
      const text = await response.text()
      const inferenceMs = performance.now() - startedInference
      if (!response.ok) throw new Error(`SenseVoice worker error (${response.status}): ${text}`)
      return { hypothesis: JSON.parse(text).text.trim(), inferenceMs }
    },
    stop() { try { child.kill() } catch (_error) { /* already exited */ } },
  }
}

async function startWhisper(promptOn) {
  for (const path of [whisperServer, whisperModel]) {
    if (!existsSync(path)) throw new Error(`Whisper asset not found: ${path} (set WHISPER_SERVER/WHISPER_MODEL)`)
  }
  const port = await allocatePort()
  const argv = [
    whisperServer,
    '-m', whisperModel,
    '-l', 'ja',
    '-t', String(cpus().length),
    '--host', '127.0.0.1',
    '--port', String(port),
    '-nt', '-bs', '1', '-bo', '1', '-sns',
  ]
  if (promptOn) argv.push('--prompt', DEFAULT_PROMPT)
  const started = performance.now()
  const child = spawn(whisperServer, argv.slice(1), {
    cwd: dirname(whisperServer),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.on('data', () => {})
  let ready = false
  while (!ready) {
    if (child.exitCode !== null) throw new Error(`whisper-server exited before readiness (${child.exitCode}): ${stderr.trim()}`)
    if (performance.now() - started > 120000) throw new Error(`whisper-server readiness timeout: ${stderr.trim()}`)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
      if (response.ok) { await response.body?.cancel(); ready = true; break }
      await response.body?.cancel()
    } catch (_error) { /* not ready yet */ }
    await sleep(100)
  }
  const loadMs = performance.now() - started
  return {
    pid: child.pid,
    loadMs,
    async transcribe(utterance, audio) {
      const form = new FormData()
      form.append('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav')
      form.append('response_format', 'json')
      form.append('language', utterance.language)
      if (promptOn) form.append('prompt', utterance.language === 'en' ? DEFAULT_PROMPT_EN : DEFAULT_PROMPT)
      const startedInference = performance.now()
      const response = await fetch(`http://127.0.0.1:${port}/inference`, { method: 'POST', body: form })
      const text = await response.text()
      const inferenceMs = performance.now() - startedInference
      if (!response.ok) throw new Error(`whisper-server error (${response.status}): ${text}`)
      return { hypothesis: JSON.parse(text).text.trim(), inferenceMs }
    },
    stop() { try { child.kill() } catch (_error) { /* already exited */ } },
  }
}

const SYSTEMS = {
  sensevoice: {
    label: 'DSH SenseVoice (small, int8, CPU, 2 threads, Silero VAD)',
    engine: 'sensevoice',
    start: () => startSenseVoice(),
    settings: {
      worker: 'DSH built-in sensevoice-local worker (dsh-experimental-speech-to-text-sensevoice)',
      model: sensevoiceModel,
      modelSha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
      tokens: sensevoiceTokens,
      vad: sensevoiceVad,
      threads: 2,
      executionProvider: 'cpu',
      language: 'per clip (ja/en)',
      useInverseTextNormalization: 1,
      library: 'sherpa-onnx-node 1.13.8',
    },
  },
  'whisper-prompt': {
    label: 'Whisper large-v3-turbo q5_0 + technical prompt (whisper.cpp server, CPU)',
    engine: 'whisper',
    start: () => startWhisper(true),
    settings: {
      server: whisperServer,
      model: whisperModel,
      modelSha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
      threads: cpus().length,
      beamSize: 1,
      bestOf: 1,
      language: 'per clip (ja/en)',
      prompt: 'Japanese sentence (ja clips) / English term list (en clips), same as plugin defaults',
      args: ['-nt', '-bs', '1', '-bo', '1', '-sns'],
    },
  },
  'whisper-no-prompt': {
    label: 'Whisper large-v3-turbo q5_0 without prompt (whisper.cpp server, CPU)',
    engine: 'whisper',
    start: () => startWhisper(false),
    settings: {
      server: whisperServer,
      model: whisperModel,
      modelSha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
      threads: cpus().length,
      beamSize: 1,
      bestOf: 1,
      language: 'per clip (ja/en)',
      prompt: 'none',
      args: ['-nt', '-bs', '1', '-bo', '1', '-sns'],
    },
  },
}

for (const id of selected) {
  if (!SYSTEMS[id]) throw new Error(`Unknown system: ${id}. Choose from ${Object.keys(SYSTEMS).join(', ')}`)
}

const results = []
for (const id of selected) {
  const definition = SYSTEMS[id]
  console.error(`[${id}] starting...`)
  const engine = await definition.start()
  const memorySamples = []
  const runs = []
  try {
    for (let pass = 1; pass <= repeatPasses; pass++) {
      for (const utterance of utterances) {
        const audio = readFileSync(join(here, utterance.audio))
        const timing = await engine.transcribe(utterance, audio)
        runs.push({ pass, utteranceId: utterance.id, baseId: utterance.baseId, language: utterance.language,
          speaker: utterance.speaker, synthesis: utterance.synthesis, reference: utterance.text, terms: utterance.terms,
          hypothesis: timing.hypothesis, inferenceMs: Number(timing.inferenceMs.toFixed(2)) })
        if (pass === repeatPasses && (utterances.indexOf(utterance) % 5 === 0 || utterance === utterances[utterances.length - 1])) {
          const sample = processMemory(engine.pid)
          if (sample) memorySamples.push(sample)
        }
      }
      console.error(`[${id}] pass ${pass}/${repeatPasses} complete`)
    }
  } finally {
    engine.stop()
  }
  const maxWorkingSetMb = memorySamples.length ? Math.max(...memorySamples.map(sample => sample.workingSetMb)) : null
  const maxPrivateMb = memorySamples.length ? Math.max(...memorySamples.map(sample => sample.privateMb)) : null
  results.push({
    id,
    label: definition.label,
    engine: definition.engine,
    settings: definition.settings,
    loadMs: Number(engine.loadMs.toFixed(2)),
    memoryMb: { warmWorkingSet: maxWorkingSetMb, warmPrivate: maxPrivateMb },
    runs,
  })
  console.error(`[${id}] load ${engine.loadMs.toFixed(0)} ms, warm inference median ${aggregateSystem(runs.filter(run => run.pass === 2)).warmInferenceMedianMs?.toFixed(0)} ms, warm RSS ~${maxWorkingSetMb?.toFixed(0)} MB`)
}

const output = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  dataset: { path: 'benchmark/dataset.json', utterances: utterances.length, synthesisOnly: dataset.realSpeechIncluded === false },
  normalization: {
    cerAndInsertionRate: 'Unicode NFKC, lowercase ASCII letters, then remove everything except Unicode letters, digits and underscore before character-level Levenshtein; insertions are characters in the hypothesis absent from the reference, divided by normalized reference length.',
    termExactRate: 'Case-sensitive verbatim occurrence of each dataset term (ASCII word-boundary aware for alphanumeric/underscore edges); pooled over all term occurrences.',
    timing: 'loadMs = process spawn until healthy/ready; coldInferenceMs = first pass-1 inference after load; warmInferenceMedianMs = median of pass-2 inferences (same clips, same order).',
    memory: 'WorkingSet64/PrivateMemorySize64 of the engine process sampled after pass 2 every 5 clips; maximum reported as warm RSS.',
  },
  environment: environmentInfo(),
  systems: results,
}
const measurement = summarize({ systems: results })
for (let index = 0; index < results.length; index++) {
  output.systems[index].passes = measurement[index].passes
  output.systems[index].aggregate = measurement[index].aggregate
}
writeFileSync(outJson, JSON.stringify(output, null, 2) + '\n')
writeFileSync(outCsv, toCsv(output))
console.log(`Wrote ${outJson} and ${outCsv}`)
