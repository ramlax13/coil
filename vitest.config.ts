import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: [
            'packages/*/src/**/*.test.ts',
            'packages/*/test/**/*.test.ts',
            'apps/*/src/**/*.test.ts',
            'apps/*/electron/**/*.test.ts'
          ],
          environment: 'node'
        }
      },
      {
        // Real MediaMTX + real ffmpeg. Needs `npm run fetch-binaries` and ffmpeg on PATH.
        test: {
          name: 'integration',
          include: ['packages/*/test/**/*.itest.ts'],
          environment: 'node',
          testTimeout: 120_000,
          hookTimeout: 60_000,
          // One file at a time: each test runs real encoders, and timing assertions need the CPU.
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } }
        }
      }
    ]
  }
})
