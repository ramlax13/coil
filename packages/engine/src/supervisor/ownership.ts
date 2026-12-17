import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Another Coil using the same files would mistake live workers for orphans. Claim the directory
 * before reading the pidfile. Windows pipes and Linux abstract sockets disappear on process death,
 * even if no cleanup code runs. No TCP port, data, or commands are involved.
 */
export async function claimStateDir(dir: string): Promise<() => Promise<void>> {
  const path = realpathSync.native(dir)
  const id = createHash('sha256')
    .update(process.platform === 'win32' ? path.toLowerCase() : path)
    .digest('hex')
    .slice(0, 32)
  const name = 'coil-' + id
  const address =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\' + name
      : process.platform === 'linux'
        ? '\0' + name
        : join(tmpdir(), name + '.sock')

  const server = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            'Another Coil engine is using this state directory. Choose a different --state-dir to run both.'
          )
        )
      } else reject(err)
    })
    server.listen({ path: address, exclusive: true }, () => resolve())
  })
  server.unref()
  return () => new Promise<void>((resolve) => server.close(() => resolve()))
}
