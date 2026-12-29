import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { SecretStore } from './service'
import { SecretVault } from './vault'
import type { Cipher } from './vault'

const MIN_KEY_LENGTH = 32

/** The text of a vault key file. Too short a key would make the encryption worth little, so it is refused. */
export function readVaultKey(file: string): string {
  let key: string
  try {
    key = readFileSync(file, 'utf8').trim()
  } catch (err) {
    throw new Error(
      `Cannot read the vault key file ${file} (${(err as NodeJS.ErrnoException).code ?? 'I/O error'})`
    )
  }
  if (key.length < MIN_KEY_LENGTH)
    throw new Error(
      `The vault key in ${file} is too short: use at least ${MIN_KEY_LENGTH} random characters, for example from "openssl rand -base64 32"`
    )
  return key
}

/** AES-256-GCM under a key from a file: what a server has instead of the desktop's key store. */
export function fileKeyCipher(vaultKey: string): Cipher {
  const key = Buffer.from(hkdfSync('sha256', vaultKey, '', 'coil stream keys v1', 32))
  return {
    available: () => Promise.resolve(true),
    encrypt: (text) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Promise.resolve(Buffer.concat([iv, cipher.getAuthTag(), body]))
    },
    // Async, so a wrong key is a rejected promise and not a throw.
    // eslint-disable-next-line @typescript-eslint/require-await
    decrypt: async (data) => {
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12), { authTagLength: 16 })
      decipher.setAuthTag(data.subarray(12, 28))
      const text = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
      return { text, stale: false }
    }
  }
}

/**
 * Stream keys for a server: kept across restarts, encrypted under a key file the operator holds.
 *
 * Keys given at start (environment, secrets file) win over stored ones and are never written, so
 * whoever manages them there stays in charge of them.
 */
export class KeyedSecretStore implements SecretStore {
  readonly persistent = true

  private constructor(
    private readonly vault: SecretVault,
    private readonly given: Map<string, string>
  ) {}

  static async open(
    file: string,
    vaultKey: string,
    given: Readonly<Record<string, string>> = {}
  ): Promise<KeyedSecretStore> {
    const vault = await SecretVault.open(file, fileKeyCipher(vaultKey))
    // Carrying on would lose them for good at the next change.
    if (vault.unreadable.length > 0)
      throw new Error(
        `The vault key does not open the stream keys saved in ${file}. Use the key they were saved with, or delete that file and enter them again.`
      )
    return new KeyedSecretStore(vault, new Map(Object.entries(given)))
  }

  ids(): string[] {
    return Object.keys(this.all()).sort()
  }
  all(): Record<string, string> {
    return { ...this.vault.all(), ...Object.fromEntries(this.given) }
  }
  set(id: string, value: string): void {
    this.given.delete(id)
    this.vault.set(id, value)
  }
  delete(id: string): void {
    this.given.delete(id)
    this.vault.delete(id)
  }
  /** Resolves once every change so far is on disk. */
  flush(): Promise<void> {
    return this.vault.flush()
  }
}
