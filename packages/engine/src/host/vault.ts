import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** The part of Electron's `safeStorage` the vault uses: encryption with a key the operating system keeps. */
export interface Cipher {
  available(): Promise<boolean>
  encrypt(text: string): Promise<Buffer>
  /** `stale` means the system has a newer key and the value should be encrypted again. */
  decrypt(data: Buffer): Promise<{ text: string; stale: boolean }>
}

interface VaultFile {
  version: 1
  /** id → base64 ciphertext. */
  secrets: Record<string, string>
}

interface Entry {
  value: string
  /** The value's ciphertext as stored, or undefined while it still has to be encrypted. */
  stored?: string
}

/**
 * Stream keys and passwords, kept across restarts.
 *
 * Each value is encrypted with a key held by the operating system (DPAPI on
 * Windows, the keychain on macOS, the secret service on Linux) and only the
 * ciphertext is written. If the system offers no such key, nothing is written
 * at all: keys are then held in memory for the session, never on disk in the
 * clear.
 */
export class SecretVault {
  private readonly entries = new Map<string, Entry>()
  private writing: Promise<void> = Promise.resolve()
  /** Ids on disk that this cipher could not read. The next change drops them from the file. */
  readonly unreadable: string[] = []

  private constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
    /** True if keys survive a restart. */
    readonly persistent: boolean
  ) {}

  static async open(file: string, cipher: Cipher): Promise<SecretVault> {
    let available = false
    try {
      available = await cipher.available()
    } catch {
      // No usable key store: run without persistence.
    }
    const vault = new SecretVault(file, cipher, available)
    if (!available) return vault

    let stored: VaultFile | undefined
    try {
      stored = JSON.parse(readFileSync(file, 'utf8')) as VaultFile
    } catch {
      // No vault yet, or an unreadable one: start empty.
    }
    let rewrite = false
    for (const [id, data] of Object.entries(stored?.secrets ?? {})) {
      try {
        const { text, stale } = await cipher.decrypt(Buffer.from(data, 'base64'))
        vault.entries.set(id, stale ? { value: text } : { value: text, stored: data })
        rewrite ||= stale
      } catch {
        // Encrypted under another login or on another machine. The user enters that key again.
        vault.unreadable.push(id)
      }
    }
    if (rewrite) vault.save()
    return vault
  }

  all(): Record<string, string> {
    return Object.fromEntries([...this.entries].map(([id, entry]) => [id, entry.value]))
  }

  set(id: string, value: string): void {
    this.entries.set(id, { value })
    this.save()
  }

  delete(id: string): void {
    if (this.entries.delete(id)) this.save()
  }

  /** Resolves once every change so far is on disk. */
  flush(): Promise<void> {
    return this.writing
  }

  /** Writes are queued one behind another, so two quick changes cannot land out of order. */
  private save(): void {
    if (!this.persistent) return
    this.writing = this.writing.then(async () => {
      const content: VaultFile = { version: 1, secrets: {} }
      for (const [id, entry] of [...this.entries]) {
        entry.stored ??= (await this.cipher.encrypt(entry.value)).toString('base64')
        content.secrets[id] = entry.stored
      }
      mkdirSync(dirname(this.file), { recursive: true })
      // Atomic: a crash mid-write must not cost the user every key.
      const tmp = this.file + '.tmp'
      writeFileSync(tmp, JSON.stringify(content), { mode: 0o600 })
      renameSync(tmp, this.file)
    })
    // A failed write leaves the keys in memory for this session; the next change tries again.
    this.writing = this.writing.catch(() => {})
  }
}
