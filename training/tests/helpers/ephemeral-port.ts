/**
 * Ephemeral port allocation for program tests (#413).
 *
 * The loop suites used to derive "private" ports from process.pid in overlapping ranges
 * (22000+pid%700 vs 22000+pid%500, etc.). Parallel vitest workers collided, and the script under
 * test exited at preflight port_conflict instead of the stage the assertion pinned — a harness
 * collision reporting itself as a product defect. Asking the kernel for a free port (listen :0)
 * removes the collision by construction. The bind-then-close window is the same one loop-e2e uses;
 * the script binds immediately after, and preflight names EADDRINUSE explicitly if it ever loses
 * the race rather than silently misreporting.
 */
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'

export async function takeEphemeralPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as AddressInfo).port
  await new Promise<void>((r) => srv.close(() => r()))
  if (!port) throw new Error('could not allocate an ephemeral port')
  return port
}
