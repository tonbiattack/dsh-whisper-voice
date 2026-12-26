import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Config, WhisperWorker, allocatePort, apply, inject, name } from '../index.js'

function makeCtx(subprocess) {
  const registered = []
  const cleanups = []
  return {
    registered,
    cleanups,
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    speechToText: {
      register(provider) {
        registered.push(provider)
        return () => {
          const index = registered.indexOf(provider)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    subprocess: subprocess ?? {
      spawn() { throw new Error('spawn should not be called in these tests') },
    },
  }
}

function wavBytes(dataBytes = 56) {
  return new Uint8Array(44 + dataBytes)
}

function writeJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

/**
 * Mock subprocess provider: each spawned worker is backed by a real loopback HTTP
 * server on the port passed via --port so the production fetch paths are exercised.
 */
function createMockSubprocess({ request, spawnPlan } = {}) {
  const spawns = []
  const spawn = (spec) => {
    const index = spawns.length
    const port = Number(spec.argv[spec.argv.indexOf('--port') + 1])
    const plan = spawnPlan?.(index, spec) ?? {}
    const exit = Promise.withResolvers()
    const entry = {
      spec,
      port,
      index,
      stderr: '',
      terminated: false,
      terminateCalls: 0,
      server: undefined,
      exited: false,
      crash(code = 1, text = '') {
        if (entry.exited) return
        entry.exited = true
        if (text) entry.stderr += text
        entry.closeServer()
        exit.resolve({ exitCode: code, signal: null })
      },
      closeServer() {
        if (!entry.server) return
        const server = entry.server
        entry.server = undefined
        try { server.closeAllConnections?.() } catch (_error) { /* ignore */ }
        try { server.close() } catch (_error) { /* ignore */ }
      },
    }
    if (plan.exit) {
      setTimeout(() => entry.crash(plan.exitCode ?? 1, plan.stderr ?? ''), plan.exitAfterMs ?? 0)
    } else {
      const server = createServer((req, res) => request(req, res, entry))
      server.on('error', (error) => entry.crash(1, `\n${error.message}`))
      server.listen(port, '127.0.0.1')
      entry.server = server
    }
    const handle = {
      done: exit.promise,
      terminate() {
        entry.terminated = true
        entry.terminateCalls++
        entry.closeServer()
        entry.crash(0)
      },
      async waitForExit() {
        entry.closeServer()
        entry.crash(0)
        return true
      },
      collected: {
        stderr: { readFrom: () => ({ text: entry.stderr, nextOffset: entry.stderr.length }) },
        stdout: { readFrom: () => ({ text: '', nextOffset: 0 }) },
      },
    }
    entry.handle = handle
    spawns.push(entry)
    return handle
  }
  return {
    spawns,
    subprocess: { spawn },
    closeAll() {
      for (const entry of spawns) entry.crash(0)
    },
  }
}

const okHealth = (res) => writeJson(res, 200, { status: 'ok' })

async function boot(t, { request, spawnPlan, config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-whisper-voice-'))
  const serverPath = join(dir, 'whisper-server.exe')
  const modelPath = join(dir, 'model.bin')
  writeFileSync(serverPath, '')
  writeFileSync(modelPath, '')
  const mock = createMockSubprocess({ request, spawnPlan })
  const ctx = makeCtx(mock.subprocess)
  apply(ctx, Config({ serverPath, modelPath, ...config }))
  const provider = ctx.registered[0]
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    for (const fn of ctx.cleanups) await fn()
    mock.closeAll()
    rmSync(dir, { recursive: true, force: true })
  }
  t.after(cleanup)
  return { provider, mock, ctx, cleanup }
}

function waitForState(provider, predicate, timeout = 5000) {
  const snapshot = provider.preparation.snapshot()
  if (predicate(snapshot)) return Promise.resolve(snapshot)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error(`timed out waiting for preparation state (last: ${provider.preparation.snapshot().phase})`))
    }, timeout)
    const unsubscribe = provider.preparation.subscribe(() => {
      const current = provider.preparation.snapshot()
      if (!predicate(current)) return
      clearTimeout(timer)
      unsubscribe()
      resolve(current)
    })
  })
}

async function waitFor(predicate, timeout = 3000) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function transcribe(provider, options = {}) {
  const { audio = wavBytes(), language = 'ja', signal = new AbortController().signal } = options
  return provider.transcribe({ audio, language }, signal)
}

test('exports plugin metadata', () => {
  assert.equal(name, 'dsh-whisper-voice')
  assert.deepEqual(inject, ['speechToText', 'subprocess'])
})

test('Config applies documented defaults', () => {
  const base = join(tmpdir(), 'dsh-whisper-voice-config')
  const config = Config({ serverPath: join(base, 'whisper-server.exe'), modelPath: join(base, 'model.bin') })
  assert.equal(config.providerId, 'whisper-turbo-local')
  assert.equal(config.threads, 16)
  assert.equal(config.beamSize, 5)
  assert.equal(config.bestOf, 5)
  assert.equal(config.language, 'ja')
  assert.equal(config.useVad, false)
  assert.equal(config.useGpu, false)
  assert.equal(config.maxAudioBytes, 4 * 1024 * 1024)
  assert.equal(config.maxResponseBytes, 256 * 1024)
  assert.match(config.prompt, /GitHub/)
  assert.match(config.promptEn, /TypeScript/)
})

test('apply rejects relative paths', () => {
  const ctx = makeCtx()
  const config = Config({ serverPath: 'whisper-server.exe', modelPath: join(tmpdir(), 'model.bin') })
  assert.throws(() => apply(ctx, config), /must be absolute/)
})

test('apply registers provider and reports standby when files exist', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-whisper-voice-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const serverPath = join(dir, 'whisper-server.exe')
  const modelPath = join(dir, 'model.bin')
  writeFileSync(serverPath, '')
  writeFileSync(modelPath, '')
  const ctx = makeCtx()
  apply(ctx, Config({ serverPath, modelPath }))
  const provider = ctx.registered[0]
  assert.equal(provider.info.id, 'whisper-turbo-local')
  assert.equal(provider.info.location, 'host-local')
  assert.ok(provider.info.languages.includes('ja'))
  assert.equal(provider.preparation.snapshot().phase, 'standby')
  for (const cleanup of ctx.cleanups) await cleanup()
  assert.equal(ctx.registered.length, 0)
})

test('apply reports failed preparation when files are missing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-whisper-voice-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ctx = makeCtx()
  const serverPath = join(dir, 'missing', 'whisper-server.exe')
  const modelPath = join(dir, 'missing', 'model.bin')
  apply(ctx, Config({ serverPath, modelPath }))
  const provider = ctx.registered[0]
  const snapshot = provider.preparation.snapshot()
  assert.equal(snapshot.phase, 'failed')
  assert.match(snapshot.message, /whisper-server not found/)
  assert.match(snapshot.message, /Whisper model not found/)
  await assert.rejects(
    () => transcribe(provider),
    /Prepare the local Whisper provider/,
  )
  for (const cleanup of ctx.cleanups) await cleanup()
})

test('allocatePort returns a bindable loopback port', async () => {
  const port = await allocatePort()
  assert.ok(Number.isInteger(port) && port > 0)
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  assert.equal(server.address().port, port)
  await new Promise(resolve => server.close(resolve))
})

test('rejects oversized multibyte responses using real UTF-8 bytes and recovers on retry', async (t) => {
  let oversized = true
  const { provider } = await boot(t, {
    config: { maxResponseBytes: 1024 },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      // 400 Japanese characters: string length is ~409, but encoded size exceeds 1200 bytes.
      writeJson(res, 200, { text: oversized ? 'あ'.repeat(400) : 'あ'.repeat(100) })
    },
  })
  await assert.rejects(() => transcribe(provider), /byte limit/)
  oversized = false
  assert.equal((await transcribe(provider)).text, 'あ'.repeat(100))
})

test('accepts responses within the byte limit and decodes split UTF-8 chunks', async (t) => {
  const payload = Buffer.from(JSON.stringify({ text: '前半と後半' }), 'utf8')
  const { provider, mock } = await boot(t, {
    config: { maxResponseBytes: 1024 },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      // Split inside the 3-byte UTF-8 sequence for 前.
      const index = payload.indexOf(Buffer.from('前')) + 1
      res.write(payload.subarray(0, index))
      res.write(payload.subarray(index))
      res.end()
    },
  })
  const result = await transcribe(provider)
  assert.equal(result.text, '前半と後半')
  assert.equal(result.audioSeconds, 56 / 32000)
  assert.ok(result.inferenceSeconds > 0)
  const entry = mock.spawns[0]
  const { argv, cwd } = entry.spec
  assert.equal(argv[argv.indexOf('--host') + 1], '127.0.0.1')
  assert.equal(cwd, dirname(argv[0]))
})

test('reports non-2xx errors, invalid JSON and unexpected shapes, then recovers', async (t) => {
  let mode = 'http500'
  const { provider, mock } = await boot(t, {
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      if (mode === 'http500') return writeJson(res, 500, { error: 'boom' })
      if (mode === 'badjson') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end('not json')
      }
      if (mode === 'shape') return writeJson(res, 200, { foo: 1 })
      if (mode === 'segments') return writeJson(res, 200, { segments: [{ text: '前半' }, { text: '後半' }] })
      if (mode === 'string') return writeJson(res, 200, 'plain text')
      writeJson(res, 200, { text: '復旧成功' })
    },
  })
  await assert.rejects(() => transcribe(provider), /Whisper server error \(500\)/)
  mode = 'badjson'
  await assert.rejects(() => transcribe(provider), /invalid JSON/)
  mode = 'shape'
  await assert.rejects(() => transcribe(provider), /unexpected response shape/)
  mode = 'segments'
  assert.equal((await transcribe(provider)).text, '前半後半')
  mode = 'string'
  assert.equal((await transcribe(provider)).text, 'plain text')
  mode = 'ok'
  assert.equal((await transcribe(provider)).text, '復旧成功')
  assert.ok(mock.spawns.length >= 2)
})

test('health polling fails on timeout and a later prepare succeeds', async (t) => {
  let healthy = false
  const { provider, mock } = await boot(t, {
    config: { prepareTimeoutMs: 1000 },
    request(req, res) {
      if (req.url === '/health' && healthy) return okHealth(res)
      res.writeHead(503)
      res.end()
    },
  })
  provider.preparation.prepare()
  const failed = await waitForState(provider, state => state.phase === 'failed')
  assert.match(failed.message, /did not become ready in time/)
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
  healthy = true
  provider.preparation.prepare()
  const ready = await waitForState(provider, state => state.phase === 'ready')
  assert.equal(ready.phase, 'ready')
  assert.equal(mock.spawns.length, 2)
})

test('reports process exit before readiness', async (t) => {
  const { provider } = await boot(t, {
    spawnPlan: () => ({ exit: true, exitCode: 1, stderr: 'invalid arguments\n' }),
  })
  provider.preparation.prepare()
  const failed = await waitForState(provider, state => state.phase === 'failed')
  assert.match(failed.message, /exited before readiness: invalid arguments/)
})

test('cancel stops an in-progress preparation and allows retry', async (t) => {
  let healthy = false
  const { provider, mock } = await boot(t, {
    config: { prepareTimeoutMs: 10000 },
    request(req, res) {
      if (req.url === '/health' && healthy) return okHealth(res)
      res.writeHead(503)
      res.end()
    },
  })
  provider.preparation.prepare()
  await waitForState(provider, state => state.phase === 'loading')
  await waitFor(() => mock.spawns.length === 1)
  await provider.preparation.cancel()
  assert.equal(provider.preparation.snapshot().phase, 'standby')
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
  healthy = true
  provider.preparation.prepare()
  await waitForState(provider, state => state.phase === 'ready')
  assert.equal(mock.spawns.length, 2)
})

test('retries a bounded number of times on a port conflict', async (t) => {
  const { provider, mock } = await boot(t, {
    spawnPlan(index, spec) {
      if (index === 0) {
        const port = spec.argv[spec.argv.indexOf('--port') + 1]
        return {
          exit: true,
          exitCode: 1,
          stderr: `couldn't bind to server socket: hostname=127.0.0.1 port=${port}\n`,
        }
      }
      return {}
    },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: '再試行成功' })
    },
  })
  const result = await transcribe(provider)
  assert.equal(result.text, '再試行成功')
  assert.equal(mock.spawns.length, 2)
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
})

test('stops retrying port conflicts after a bounded number of attempts', async (t) => {
  const { provider, mock } = await boot(t, {
    spawnPlan: () => ({
      exit: true,
      exitCode: 1,
      stderr: "couldn't bind to server socket: hostname=127.0.0.1 port=1\n",
    }),
  })
  await assert.rejects(() => transcribe(provider), /could not bind to 127\.0\.0\.1/)
  assert.equal(mock.spawns.length, 3)
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
})

test('runs consecutive requests on one worker and rejects when the queue is full', async (t) => {
  const waiting = []
  const { provider, mock } = await boot(t, {
    config: { maxPending: 1 },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      waiting.push(res)
    },
  })
  const first = transcribe(provider)
  await waitFor(() => waiting.length === 1)
  await assert.rejects(() => transcribe(provider), /queue is full/)
  const firstRes = waiting.shift()
  writeJson(firstRes, 200, { text: '一件目' })
  assert.equal((await first).text, '一件目')
  const second = transcribe(provider)
  await waitFor(() => waiting.length === 1)
  writeJson(waiting.shift(), 200, { text: '二件目' })
  assert.equal((await second).text, '二件目')
  assert.equal(mock.spawns.length, 1)
})

test('restarts the worker after an unexpected exit', async (t) => {
  let healthy = true
  const { provider, mock } = await boot(t, {
    request(req, res) {
      if (req.url === '/health' && healthy) return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: '再起動後' })
    },
  })
  assert.equal((await transcribe(provider)).text, '再起動後')
  mock.spawns[0].crash(1, 'worker crashed\n')
  await waitForState(provider, state => state.phase === 'standby')
  const second = transcribe(provider)
  await waitFor(() => mock.spawns.length === 2)
  assert.equal((await second).text, '再起動後')
  assert.equal(mock.spawns.length, 2)
})

test('cancels an inference, stops the worker and allows the next request', async (t) => {
  const waiting = []
  const { provider, mock } = await boot(t, {
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      waiting.push(res)
    },
  })
  const controller = new AbortController()
  const pending = transcribe(provider, { signal: controller.signal })
  await waitFor(() => waiting.length === 1)
  controller.abort(new Error('user cancelled'))
  await assert.rejects(pending, /user cancelled|aborted/i)
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
  await waitForState(provider, state => state.phase === 'standby')
  const second = transcribe(provider)
  await waitFor(() => mock.spawns.length === 2)
  await waitFor(() => waiting.length === 2)
  writeJson(waiting[waiting.length - 1], 200, { text: '再試行' })
  assert.equal((await second).text, '再試行')
})

test('times out a stalled inference and stops the worker', async (t) => {
  const { provider, mock } = await boot(t, {
    config: { inferenceTimeoutMs: 1000 },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      // Deliberately never respond.
    },
  })
  await assert.rejects(() => transcribe(provider), /timed out/)
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
  await waitForState(provider, state => state.phase === 'standby')
})

test('stops an idle worker after idleTimeoutMs and wakes it for the next request', async (t) => {
  const { provider, mock } = await boot(t, {
    config: { idleTimeoutMs: 50 },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: 'ウォーム' })
    },
  })
  assert.equal((await transcribe(provider)).text, 'ウォーム')
  await waitFor(() => mock.spawns[0].terminateCalls >= 1)
  await waitForState(provider, state => state.phase === 'standby')
  const result = await transcribe(provider)
  assert.equal(result.text, 'ウォーム')
  assert.equal(mock.spawns.length, 2)
})

test('dispose terminates a running worker and unregisters the provider', async (t) => {
  const { provider, mock, ctx, cleanup } = await boot(t, {
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: '稼働中' })
    },
  })
  assert.equal((await transcribe(provider)).text, '稼働中')
  await cleanup()
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
  assert.equal(ctx.registered.length, 0)
})

test('dispose settles an in-progress preparation promptly', async (t) => {
  const { provider, mock, cleanup } = await boot(t, {
    config: { prepareTimeoutMs: 10000 },
    request(req, res) {
      res.writeHead(503)
      res.end()
    },
  })
  provider.preparation.prepare()
  await waitForState(provider, state => state.phase === 'loading')
  await waitFor(() => mock.spawns.length === 1)
  const started = Date.now()
  await cleanup()
  assert.ok(Date.now() - started < 2000)
  assert.equal(mock.spawns[0].terminateCalls >= 1, true)
})

test('disables GPU by default and enables it only when useGpu is true', async (t) => {
  const withDefault = await boot(t, {
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: 'cpu' })
    },
  })
  await transcribe(withDefault.provider)
  assert.ok(withDefault.mock.spawns[0].spec.argv.includes('-ng'))

  const withGpu = await boot(t, {
    config: { useGpu: true },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: 'gpu' })
    },
  })
  await transcribe(withGpu.provider)
  assert.equal(withGpu.mock.spawns[0].spec.argv.includes('-ng'), false)
})

test('falls back to CPU when the GPU backend fails during startup', async (t) => {
  const { provider, mock } = await boot(t, {
    config: { useGpu: true },
    spawnPlan(index, spec) {
      if (index === 0) {
        assert.equal(spec.argv.includes('-ng'), false)
        return {
          exit: true,
          exitCode: 1,
          stderr: 'ggml_vulkan: Error: Failed to create Vulkan instance: ERROR_INCOMPATIBLE_DRIVER\n',
        }
      }
      assert.ok(spec.argv.includes('-ng'))
      return {}
    },
    request(req, res) {
      if (req.url === '/health') return okHealth(res)
      req.resume()
      writeJson(res, 200, { text: 'CPUフォールバック' })
    },
  })
  provider.preparation.prepare()
  const ready = await waitForState(provider, state => state.phase === 'ready')
  assert.match(ready.message, /GPU backend unavailable/)
  assert.match(ready.message, /CPU/)
  assert.equal(mock.spawns.length, 2)
  assert.equal((await transcribe(provider)).text, 'CPUフォールバック')
})
