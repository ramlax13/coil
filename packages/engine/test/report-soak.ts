/** Print a bounded summary. Never print input paths, arbitrary errors or raw report fields. */
import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { summarizeSoak } from './soak-report'

try {
  const { values } = parseArgs({
    options: {
      report: { type: 'string' },
      'min-seconds': { type: 'string', default: '43200' }
    }
  })
  const file = values.report
  const minimum = Number(values['min-seconds'])
  if (!file || !Number.isSafeInteger(minimum) || minimum <= 0) throw Error()
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw Error()
  const summary = summarizeSoak(readFileSync(file, 'utf8'), minimum)
  console.log(JSON.stringify(summary, null, 2))
  if (summary.status !== 'passed') process.exitCode = 1
} catch {
  console.error(
    'Use npm run report:soak -- --report <file.ndjson> [--min-seconds 43200] with a readable file up to 64 MiB.'
  )
  process.exitCode = 2
}
