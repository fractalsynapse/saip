/**
 * Standalone S3-shaped endpoint for the hardware acceptance run (#197b, goal §B).
 *
 * Acceptance B executes a real training run on the 3080, and the maintainer scoped the *live R2*
 * credential run to acceptance C. So the loop's storage leg runs against the same in-process fake
 * the contract suite uses — but as its **own process**, because the gateways are separate processes
 * too and each must reach one storage truth. That is what makes this a faithful stand-in for R2 and
 * not a test convenience: nothing shares memory with the gateways, every read and write crosses real
 * HTTP, and the signature is verified by an implementation independent of the client.
 *
 * Objects live in memory. That is deliberate: this process is not the durability subject (acceptance
 * C owns kill/resume against real R2), and pretending a memory store proves durability would be the
 * exact kind of overclaim this repo keeps having to correct.
 *
 * Usage: pnpm --filter @saip/training serve-s3 [--bucket saip-local]
 *
 * Prints `<endpoint> <bucket>` on stdout (the port is ephemeral and chosen by the OS — there is no
 * `--port` flag, because honoring one would mean either racing the host for a fixed port or pretending)
 * and stays up until Ctrl+C.
 */
import { startFakeS3 } from '@saip/shared/testing'

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const bucket = arg('bucket', 'saip-local')

const fake = await startFakeS3()

process.stdout.write(`${fake.baseUrl} ${bucket}\n`)
process.stderr.write(
  `[serve-s3] S3 stand-in on ${fake.baseUrl} (bucket "${bucket}"). SigV4 enforced.\n`
  + `[serve-s3] objects are in memory only — this is NOT the durability tier (acceptance C).\n`
  + `[serve-s3] Ctrl+C to stop.\n`,
)

const shutdown = (): void => {
  fake.close().finally(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// Keep the event loop alive; the fake's HTTP server does this, this interval only makes the intent
// explicit and survives a future refactor that closes the server lazily.
setInterval(() => undefined, 60_000)
