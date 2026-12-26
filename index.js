/** Local Whisper (whisper.cpp server) speech-to-text provider for DeepSeek Harness. */
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-whisper-voice'
export const inject = ['speechToText', 'subprocess']

const DEFAULT_PROMPT = 'GitHubのリポジトリに Issue を立てて、API の SQL クエリを修正する。README に再現手順を追記する。プルリクエストをレビューして、TypeScript の型エラーとテストの失敗を直す。コミットをプッシュして PR を作成する。PNPM インストールを実行して、node_modules を更新する。'
const DEFAULT_PROMPT_EN = 'GitHub, API, SQL, repository, issue, pull request, commit, push, branch, merge, conflict, debug, error, test, build, log, server, client, file, folder, directory, install, request, response, database, query, token, authentication, permission, TypeScript, JavaScript, Node.js, Python, CLI'

export const Config = z.object({
  providerId: z.string().min(1).default('whisper-turbo-local'),
  serverPath: z.string().min(1).required(),
  modelPath: z.string().min(1).required(),
  threads: z.natural().min(1).default(16),
  beamSize: z.natural().min(1).max(8).default(5),
  bestOf: z.natural().min(1).max(8).default(5),
  language: z.string().min(1).default('ja'),
  prompt: z.string().default(DEFAULT_PROMPT),
  promptEn: z.string().default(DEFAULT_PROMPT_EN),
  useVad: z.boolean().default(false),
  vadModelPath: z.string().default(''),
  useGpu: z.boolean().default(false),
  maxAudioBytes: z.natural().min(46).default(4 * 1024 * 1024),
  prepareTimeoutMs: z.natural().min(1000).default(120000),
  inferenceTimeoutMs: z.natural().min(1000).default(120000),
  idleTimeoutMs: z.natural().default(0),
  maxPending: z.natural().min(1).default(4),
  graceMs: z.natural().min(1).default(1500),
  maxLogBytes: z.natural().min(1024).default(64 * 1024),
  maxResponseBytes: z.natural().min(1024).default(256 * 1024),
})

/** Read the canonical 16 kHz mono PCM16 WAV duration without decoding. */
function wavSeconds(audio) {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (data.length < 44) return 0
  const bytes = data.length - 44
  return Math.max(0, bytes / 32000)
}

function textFromResponse(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (Array.isArray(value.segments)) return value.segments.map(s => (s && typeof s.text === 'string') ? s.text : '').join('')
  }
  throw new Error('Whisper server returned an unexpected response shape')
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const MAX_PORT_ATTEMPTS = 3
const PORT_CONFLICT_PATTERN = /couldn't bind to server socket|address already in use|EADDRINUSE/i
const GPU_FAILURE_PATTERN = /ggml_vulkan:.*(?:error|fail)|no devices found|ggml_cuda|cublas|cuda error|no GPU found|GPU backend/i

function firstLine(text) {
  return String(text ?? '').trim().split(/\r?\n/).find(line => line.trim())?.trim() ?? 'unknown error'
}

function gpuFailureLine(text) {
  return (String(text ?? '').split(/\r?\n/).find(line => GPU_FAILURE_PATTERN.test(line)) ?? firstLine(text)).trim().slice(0, 300)
}

class PortUnavailableError extends Error {
  constructor(port, detail) {
    super(`Whisper server could not bind to 127.0.0.1:${port}${detail ? `: ${detail}` : ''}`)
    this.port = port
  }
}

/** Read response bytes with a real byte cap, cancelling the stream as soon as it is exceeded. */
async function readResponseText(response, limit, signal) {
  if (!response.body) throw new Error('Whisper server returned an empty response')
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) { truncated = true; break }
      chunks.push(value)
    }
  } finally {
    try { await reader.cancel() } catch (_error) { /* already closed or aborted */ }
    try { reader.releaseLock() } catch (_error) { /* already released */ }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

async function allocatePort() {
  const server = createServer()
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    return server.address().port
  } catch (error) {
    throw new Error(`Failed to allocate a local Whisper port: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
  }
}

export { allocatePort }

export class WhisperWorker {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.worker = undefined
    this.tail = Promise.resolve()
    this.pending = 0
    this.disposed = false
    this.lifetime = new AbortController()
    this.idleTimer = undefined
    this.preparing = undefined
    this.listeners = new Set()
    this.runtimeOk = false
    this.state = {
      phase: 'unprepared',
      steps: [{ kind: 'check', status: 'pending' }, { kind: 'load', status: 'pending' }],
    }
  }

  snapshot() { return this.state }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(state) {
    if (this.disposed) return
    this.state = state
    for (const listener of this.listeners) {
      try { listener() } catch (_error) { /* listener failures are not preparation failures */ }
    }
  }

  publishSteps(phase, checkStatus, loadStatus, extra = {}) {
    this.publish({
      phase,
      ...extra,
      steps: [
        { kind: 'check', status: checkStatus },
        { kind: 'load', status: loadStatus, ...(loadStatus === 'running' ? { startedAt: Date.now() } : {}) },
      ],
    })
  }

  inspect() {
    const missing = []
    if (!existsSync(this.config.serverPath)) missing.push(`whisper-server not found: ${this.config.serverPath}`)
    if (!existsSync(this.config.modelPath)) missing.push(`Whisper model not found: ${this.config.modelPath}`)
    if (missing.length > 0) {
      this.runtimeOk = false
      this.publishSteps('failed', 'failed', 'pending', { message: missing.join('; ') })
      return
    }
    this.runtimeOk = true
    if (this.state.phase === 'ready' || this.worker) return
    this.publishSteps('standby', 'complete', 'pending')
  }

  prepare() {
    if (this.preparing || this.worker) return
    if (!this.runtimeOk) this.inspect()
    if (!this.runtimeOk) return
    const abort = new AbortController()
    const task = { abort, settled: Promise.resolve() }
    this.preparing = task
    this.publishSteps('loading', 'complete', 'running', { startedAt: Date.now() })
    task.settled = this.enqueue(async signal => {
      const worker = await this.startWorker(signal)
      if (signal.aborted) throw signal.reason
      return worker
    }, abort.signal).then(() => {
      if (this.preparing === task) this.preparing = undefined
      if (this.disposed) return
      this.publishSteps('ready', 'complete', 'complete', this.gpuFallback ? { message: this.gpuFallback } : {})
    }, error => {
      if (this.preparing === task) this.preparing = undefined
      if (this.disposed) return
      if (abort.signal.aborted) {
        this.publishSteps('standby', 'complete', 'pending')
        return
      }
      this.publishSteps('failed', 'complete', 'failed', { message: error instanceof Error ? error.message : String(error) })
    })
  }

  async cancel() {
    const task = this.preparing
    if (!task) return
    task.abort.abort(new Error('Whisper preparation cancelled'))
    await task.settled
  }

  async transcribe(input, signal) {
    if (input.audio.byteLength > this.config.maxAudioBytes) throw new Error('Speech audio exceeds the provider byte limit')
    if (this.state.phase !== 'ready' && this.state.phase !== 'standby') {
      throw new Error('Prepare the local Whisper provider before recording')
    }
    return await this.enqueue(async combined => await this.execute(input, combined), signal, false)
  }

  async enqueue(run, signal, isPrepare) {
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    combined.throwIfAborted()
    if (this.pending >= this.config.maxPending) throw new Error('Speech transcription queue is full')
    clearTimeout(this.idleTimer)
    this.pending++
    const job = this.tail.then(async () => {
      combined.throwIfAborted()
      return await run(combined)
    })
    this.tail = job.then(() => undefined, () => undefined).finally(() => {
      this.pending--
      if (!isPrepare && this.pending === 0 && !this.disposed && this.config.idleTimeoutMs > 0) {
        this.idleTimer = setTimeout(() => {
          this.tail = this.tail.then(async () => { await this.stop() })
          void this.tail.catch(() => {})
        }, this.config.idleTimeoutMs)
      }
    })
    return await job
  }

  async startWorker(signal) {
    if (this.worker && !this.worker.closed) return this.worker
    if (this.worker?.closed) await this.stop()
    let useGpu = this.config.useGpu
    let portAttempt = 1
    for (;;) {
      signal.throwIfAborted()
      try {
        return await this.startWorkerOnPort(signal, useGpu)
      } catch (error) {
        if (useGpu && !signal.aborted && !(error instanceof PortUnavailableError) && GPU_FAILURE_PATTERN.test(error.stderr ?? '')) {
          useGpu = false
          this.gpuFallback = `GPU backend unavailable (${gpuFailureLine(error.stderr)}); retried on CPU (-ng)`
          portAttempt = 1
          continue
        }
        if (!(error instanceof PortUnavailableError) || portAttempt >= MAX_PORT_ATTEMPTS) throw error
        portAttempt++
      }
    }
  }

  async startWorkerOnPort(signal, useGpu) {
    const port = await allocatePort()
    const args = [
      this.config.serverPath,
      '-m', this.config.modelPath,
      '-l', this.config.language,
      '-t', String(this.config.threads),
      '--host', '127.0.0.1',
      '--port', String(port),
      '-nt', '-bs', String(this.config.beamSize), '-bo', String(this.config.bestOf), '-sns',
    ]
    if (!useGpu) args.push('-ng')
    if (this.config.useVad && this.config.vadModelPath && existsSync(this.config.vadModelPath)) {
      args.push('--vad', '-vm', this.config.vadModelPath)
    }
    args.push('--prompt', this.config.prompt)
    const handle = this.ctx.subprocess.spawn({
      argv: args,
      cwd: dirname(this.config.serverPath),
      graceMs: this.config.graceMs,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: this.config.maxLogBytes },
        stderr: { maxBytes: this.config.maxLogBytes },
      },
    })
    const worker = { handle, port, url: `http://127.0.0.1:${port}`, closed: false, ready: false }
    this.worker = worker
    const onExit = (outcome) => {
      if (this.worker !== worker) return
      worker.closed = true
      this.worker = undefined
      if (!this.disposed) this.publishSteps('standby', 'complete', 'pending')
    }
    void handle.done.then(onExit, onExit)
    try {
      const startedAt = Date.now()
      while (!worker.closed) {
        signal.throwIfAborted()
        if (Date.now() - startedAt > this.config.prepareTimeoutMs) throw new Error('Whisper server did not become ready in time')
        try {
          const healthSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)])
          const response = await fetch(`${worker.url}/health`, { signal: healthSignal })
          if (response.ok) { worker.ready = true; return worker }
          await response.body?.cancel()
        } catch (error) {
          if (signal.aborted) throw error
        }
        await abortableDelay(250, signal)
      }
      const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
      if (PORT_CONFLICT_PATTERN.test(stderr)) throw new PortUnavailableError(port, stderr.trim())
      const error = new Error(`whisper-server exited before readiness${stderr ? `: ${stderr.trim()}` : ''}`)
      error.stderr = stderr
      throw error
    } catch (error) {
      worker.closed = true
      if (this.worker === worker) this.worker = undefined
      try { handle.terminate() } catch (_error) { /* handled below */ }
      await handle.waitForExit().catch(() => {})
      const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
      if (error instanceof Error && error.stderr === undefined) error.stderr = stderr
      if (!(error instanceof PortUnavailableError) && !signal.aborted && PORT_CONFLICT_PATTERN.test(stderr)) {
        throw new PortUnavailableError(port, stderr.trim())
      }
      throw error
    }
  }

  async execute(input, signal) {
    try {
      const worker = await this.startWorker(signal)
      if (!worker.ready) throw new Error('Whisper worker is not ready')
      if (signal.aborted) throw signal.reason
      if (this.state.phase !== 'ready') this.publishSteps('ready', 'complete', 'complete')
      const started = performance.now()
      const form = new FormData()
      form.append('file', new Blob([input.audio], { type: 'audio/wav' }), 'audio.wav')
      form.append('response_format', 'json')
      form.append('language', input.language)
      form.append('prompt', input.language === 'en' ? this.config.promptEn : this.config.prompt)
      const controller = new AbortController()
      const combined = AbortSignal.any([signal, controller.signal])
      const timeout = setTimeout(() => controller.abort(new Error('Whisper transcription timed out')), this.config.inferenceTimeoutMs)
      try {
        const response = await fetch(`${worker.url}/inference`, { method: 'POST', body: form, signal: combined })
        const { text: raw, truncated } = await readResponseText(response, this.config.maxResponseBytes, combined)
        if (!response.ok) throw new Error(`Whisper server error (${response.status}): ${raw.slice(0, 500)}`)
        if (truncated) throw new Error('Whisper response exceeded the byte limit')
        let parsed
        try { parsed = JSON.parse(raw) } catch (error) { throw new Error('Whisper server returned invalid JSON', { cause: error }) }
        const text = textFromResponse(parsed).trim()
        const inferenceSeconds = (performance.now() - started) / 1000
        return { text, audioSeconds: wavSeconds(input.audio), inferenceSeconds }
      } finally {
        clearTimeout(timeout)
      }
    } catch (error) {
      if (this.worker) await this.stop().catch(() => {})
      throw error
    }
  }

  async stop() {
    const worker = this.worker
    if (!worker) return
    worker.closed = true
    this.worker = undefined
    try { worker.handle.terminate() } catch (_error) { /* already gone */ }
    await worker.handle.waitForExit().catch(() => {})
    if (!this.disposed && this.runtimeOk) this.publishSteps('standby', 'complete', 'pending')
  }

  async dispose() {
    this.disposed = true
    this.listeners.clear()
    this.lifetime.abort(new Error('Whisper provider disposed'))
    clearTimeout(this.idleTimer)
    const task = this.preparing
    if (task) task.abort.abort(new Error('Whisper provider disposed'))
    await this.tail.catch(() => {})
    await this.stop()
    await task?.settled
  }
}

export function apply(ctx, config) {
  for (const path of [config.serverPath, config.modelPath, config.vadModelPath]) {
    if (path && !isAbsolute(path)) throw new Error(`Whisper paths must be absolute: ${path}`)
  }
  const worker = new WhisperWorker(ctx, config)
  ctx.effect(() => {
    const unregister = ctx.speechToText.register({
      info: {
        id: config.providerId,
        name: 'Whisper large-v3-turbo (q5_0)',
        location: 'host-local',
        languages: ['auto', 'ja', 'en', 'zh', 'ko'],
        downloadSources: [],
        setupEstimate: {
          recommendedDiskBytes: 600_000_000,
          expectedMemoryBytes: 4_000_000_000,
          minimumMinutes: 1,
          maximumMinutes: 3,
        },
      },
      preparation: {
        snapshot: () => worker.snapshot(),
        subscribe: listener => worker.subscribe(listener),
        prepare: () => worker.prepare(),
        cancel: () => worker.cancel(),
      },
      transcribe: async (input, signal) => await worker.transcribe(input, signal),
    })
    worker.inspect()
    return async () => {
      const removing = unregister()
      await worker.dispose()
      await removing
    }
  })
}
