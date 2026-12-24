import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config, apply, inject, name } from '../index.js'

function makeCtx() {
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
        return () => { registered.splice(registered.indexOf(provider), 1) }
      },
    },
    subprocess: {
      spawn() { throw new Error('spawn should not be called in these tests') },
    },
  }
}

test('exports plugin metadata', () => {
  assert.equal(name, 'dsh-whisper-voice')
  assert.deepEqual(inject, ['speechToText', 'subprocess'])
})

test('Config applies documented defaults', () => {
  const config = Config({ serverPath: 'C:/x/whisper-server.exe', modelPath: 'C:/x/model.bin' })
  assert.equal(config.providerId, 'whisper-turbo-local')
  assert.equal(config.threads, 16)
  assert.equal(config.beamSize, 5)
  assert.equal(config.bestOf, 5)
  assert.equal(config.language, 'ja')
  assert.equal(config.useVad, false)
  assert.equal(config.maxAudioBytes, 4 * 1024 * 1024)
  assert.match(config.prompt, /GitHub/)
  assert.match(config.promptEn, /TypeScript/)
})

test('apply rejects relative paths', () => {
  const ctx = makeCtx()
  const config = Config({ serverPath: 'whisper-server.exe', modelPath: 'C:/x/model.bin' })
  assert.throws(() => apply(ctx, config), /must be absolute/)
})

test('apply registers provider and reports standby when files exist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-whisper-voice-'))
  try {
    const serverPath = join(dir, 'whisper-server.exe')
    const modelPath = join(dir, 'model.bin')
    writeFileSync(serverPath, '')
    writeFileSync(modelPath, '')
    const ctx = makeCtx()
    const config = Config({ serverPath, modelPath })
    apply(ctx, config)
    assert.equal(ctx.registered.length, 1)
    const provider = ctx.registered[0]
    assert.equal(provider.info.id, 'whisper-turbo-local')
    assert.equal(provider.info.location, 'host-local')
    assert.ok(provider.info.languages.includes('ja'))
    assert.equal(provider.preparation.snapshot().phase, 'standby')
    for (const cleanup of ctx.cleanups) await cleanup()
    assert.equal(ctx.registered.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply reports failed preparation when files are missing', async () => {
  const ctx = makeCtx()
  const config = Config({ serverPath: 'C:/missing/whisper-server.exe', modelPath: 'C:/missing/model.bin' })
  apply(ctx, config)
  const provider = ctx.registered[0]
  const snapshot = provider.preparation.snapshot()
  assert.equal(snapshot.phase, 'failed')
  assert.match(snapshot.message, /whisper-server not found/)
  assert.match(snapshot.message, /Whisper model not found/)
  await assert.rejects(
    () => provider.transcribe({ audio: new Uint8Array(100), language: 'ja' }, new AbortController().signal),
    /Prepare the local Whisper provider/,
  )
})
