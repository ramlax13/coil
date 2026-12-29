import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fileKeyCipher, KeyedSecretStore, readVaultKey } from './keyed-secrets'

const KEY = 'k'.repeat(40)

describe('stream keys on a server', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'coil-keyed-'))
    file = join(dir, 'app', 'keys.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('come back after a restart, and are never on disk in the clear', async () => {
    const first = await KeyedSecretStore.open(file, KEY)
    first.set('twitch_key', 'live_1234567890')
    first.set('gone', 'to-be-deleted')
    first.delete('gone')
    await first.flush()
    expect(readFileSync(file, 'utf8')).not.toContain('live_1234567890')
    expect((await KeyedSecretStore.open(file, KEY)).all()).toEqual({ twitch_key: 'live_1234567890' })
  })

  it('refuses the wrong key and leaves the saved ones alone', async () => {
    const store = await KeyedSecretStore.open(file, KEY)
    store.set('a', 'value-of-a')
    await store.flush()
    const before = readFileSync(file, 'utf8')
    await expect(KeyedSecretStore.open(file, 'x'.repeat(40))).rejects.toThrow('does not open')
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('refuses a value that was tampered with', async () => {
    const cipher = fileKeyCipher(KEY)
    const data = await cipher.encrypt('live_1234567890')
    data[data.length - 1]! ^= 1
    await expect(cipher.decrypt(data)).rejects.toThrow()
    await expect(cipher.decrypt(Buffer.alloc(3))).rejects.toThrow()
  })

  it('lets a key given at start win, without writing it', async () => {
    const store = await KeyedSecretStore.open(file, KEY)
    store.set('a', 'stored')
    await store.flush()
    const next = await KeyedSecretStore.open(file, KEY, { a: 'given', b: 'also-given' })
    expect(next.all()).toEqual({ a: 'given', b: 'also-given' })
    next.set('c', 'typed')
    await next.flush()
    expect((await KeyedSecretStore.open(file, KEY)).all()).toEqual({ a: 'stored', c: 'typed' })
  })

  it('asks for a key worth having', () => {
    const keyFile = join(dir, 'coil.key')
    expect(() => readVaultKey(keyFile)).toThrow('ENOENT')
    writeFileSync(keyFile, 'short\n')
    expect(() => readVaultKey(keyFile)).toThrow('too short')
    writeFileSync(keyFile, KEY + '\n')
    expect(readVaultKey(keyFile)).toBe(KEY)
  })
})
