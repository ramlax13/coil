import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SecretVault } from './vault'
import type { Cipher } from './vault'

/** Stands in for the operating system's key: reversible, and recognisably not the plain text. */
const cipher = (key = 'k1', options: { available?: boolean; stale?: boolean } = {}): Cipher => ({
  available: () => Promise.resolve(options.available ?? true),
  encrypt: (text) => Promise.resolve(Buffer.from(`${key}:${[...text].reverse().join('')}`)),
  decrypt: (data) => {
    const [used, body] = data.toString().split(':') as [string, string]
    if (used !== key) return Promise.reject(new Error('wrong key'))
    return Promise.resolve({ text: [...body].reverse().join(''), stale: options.stale ?? false })
  }
})

describe('SecretVault', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'coil-vault-'))
    file = join(dir, 'nested', 'keys.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps keys across restarts, and never writes one in the clear', async () => {
    const first = await SecretVault.open(file, cipher())
    expect(first.persistent).toBe(true)
    first.set('twitch_key', 'live_1234567890')
    first.set('srt_pass', 'correct horse')
    await first.flush()

    const onDisk = readFileSync(file, 'utf8')
    expect(onDisk).toContain('twitch_key')
    expect(onDisk).not.toContain('live_1234567890')
    expect(onDisk).not.toContain('correct horse')

    const second = await SecretVault.open(file, cipher())
    expect(second.all()).toEqual({ twitch_key: 'live_1234567890', srt_pass: 'correct horse' })
  })

  it('forgets a key that is cleared, and takes the latest of two quick changes', async () => {
    const vault = await SecretVault.open(file, cipher())
    vault.set('a', 'first-value')
    vault.set('a', 'second-value')
    vault.set('b', 'other-value')
    vault.delete('b')
    vault.delete('never-there')
    await vault.flush()
    expect((await SecretVault.open(file, cipher())).all()).toEqual({ a: 'second-value' })
  })

  it('writes nothing at all when the system has no key store', async () => {
    const vault = await SecretVault.open(file, cipher('k1', { available: false }))
    expect(vault.persistent).toBe(false)
    vault.set('a', 'held-in-memory')
    await vault.flush()
    // Usable for this session, gone after it, and never on disk.
    expect(vault.all()).toEqual({ a: 'held-in-memory' })
    expect(() => readFileSync(file)).toThrow()
  })

  it('drops keys it can no longer decrypt, and keeps the rest', async () => {
    const old = await SecretVault.open(file, cipher('other-login'))
    old.set('lost', 'encrypted-elsewhere')
    await old.flush()
    const vault = await SecretVault.open(file, cipher('k1'))
    expect(vault.all()).toEqual({})
    vault.set('kept', 'new-value')
    await vault.flush()
    expect((await SecretVault.open(file, cipher('k1'))).all()).toEqual({ kept: 'new-value' })
  })

  it('starts empty from a damaged file instead of failing to launch', async () => {
    const vault = await SecretVault.open(file, cipher())
    vault.set('a', 'value')
    await vault.flush()
    writeFileSync(file, '{ not json')
    expect((await SecretVault.open(file, cipher())).all()).toEqual({})
  })

  it('encrypts again when the system says its key has been replaced', async () => {
    const vault = await SecretVault.open(file, cipher())
    vault.set('a', 'value')
    await vault.flush()
    const before = readFileSync(file, 'utf8')

    let encrypted = 0
    const rotating: Cipher = {
      ...cipher('k1', { stale: true }),
      encrypt: (text) => {
        encrypted++
        return cipher('k1').encrypt(text)
      }
    }
    const reopened = await SecretVault.open(file, rotating)
    await reopened.flush()
    expect(encrypted).toBe(1)
    expect(reopened.all()).toEqual({ a: 'value' })
    expect(readFileSync(file, 'utf8')).toBe(before)
  })
})
