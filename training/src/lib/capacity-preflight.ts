/**
 * Capacity preflight (#409) — refuse to queue a training job into a filesystem that cannot hold it.
 *
 * The 2026-12-20 incident: ENOSPC during an image pull killed the write mid-flight and left the
 * docker daemon's name index holding a ghost container that blocked engine recreation until a
 * daemon restart. A training job writes gigabytes (merged model + checkpoints + dataset); letting
 * it start into a nearly-full filesystem is how that outage recurs.
 *
 * Fail-closed by design: a probe that cannot read the filesystem is NOT evidence of capacity.
 * The refusal is actionable — it names the filesystem, the free-vs-required numbers, and a remedy —
 * because "503 something full" is the silence this whole platform is against.
 *
 * The probe is injected so tests never depend on the developer's actual disk (hermetic-suite rule);
 * production uses statfsSync. Note what each mount measures: the adapter-output volume lives on the
 * host's docker filesystem, so statfs through the mount reports the HOST's free bytes — exactly the
 * filesystem the incident exhausted. /tmp inside the gateway container is NOT the host's /tmp where
 * the daemon lives; the dev compose mounts the host /tmp and points SAIP_CAPACITY_TMP_DIR at it.
 */
import { statfsSync } from 'node:fs'
import { dirname } from 'node:path'

/** 20 GiB: a knowledge job writes ~3.2 GiB merged + checkpoints + dataset; headroom for several. */
export const DEFAULT_MIN_FREE_BYTES = 20 * 1024 ** 3
/** 100k free inodes: containerd/daemon metadata churn dies on inode exhaustion before byte exhaustion. */
export const DEFAULT_MIN_FREE_INODES = 100_000

export interface StatfsResult {
  bavail: number
  bsize: number
  ffree: number
  files: number
}

export type StatfsProbe = (path: string) => StatfsResult

export interface CapacityOptions {
  /** The adapter-output directory as this process sees it (volume mount or host dir). */
  outputDir: string
  /** The tmp directory whose inodes matter — the HOST's /tmp in containerized deployments. */
  tmpDir?: string
  minFreeBytes?: number
  minFreeInodes?: number
  probe?: StatfsProbe
}

export type CapacityVerdict =
  | { ok: true }
  | { ok: false; code: 'capacity_preflight_failed'; message: string }

const GiB = 1024 ** 3
const gib = (bytes: number) => (bytes / GiB).toFixed(1)

/**
 * statfs the nearest EXISTING ancestor: a fresh deployment's output dir does not exist until the
 * first job runs, and ENOENT there is not evidence of a full filesystem — the ancestor lives on the
 * same filesystem, which is what the guard actually measures.
 */
function defaultProbe(path: string): StatfsResult {
  let p = path
  for (;;) {
    try {
      const s = statfsSync(p)
      return { bavail: s.bavail, bsize: s.bsize, ffree: s.ffree, files: s.files }
    } catch (e) {
      const parent = dirname(p)
      if (parent === p) throw e
      p = parent
    }
  }
}

export function checkCapacity(opts: CapacityOptions): CapacityVerdict {
  const probe = opts.probe ?? defaultProbe
  const minBytes = opts.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES
  const minInodes = opts.minFreeInodes ?? DEFAULT_MIN_FREE_INODES
  const tmpDir = opts.tmpDir ?? '/tmp'

  let out: StatfsResult
  let tmp: StatfsResult
  try {
    out = probe(opts.outputDir)
    tmp = probe(tmpDir)
  } catch (e) {
    return {
      ok: false,
      code: 'capacity_preflight_failed',
      message: `capacity probe cannot read the filesystem (${(e as Error).message}): an unmeasurable capacity is not a capacity.`
        + ` Verify the adapter-output mount (${opts.outputDir}) and tmp dir (${tmpDir}) exist and are readable.`,
    }
  }

  const freeBytes = out.bavail * out.bsize
  if (freeBytes < minBytes) {
    return {
      ok: false,
      code: 'capacity_preflight_failed',
      message: `insufficient free space on the adapter-output filesystem (${opts.outputDir}):`
        + ` ${gib(freeBytes)} GiB free, ${gib(minBytes)} GiB required.`
        + ' Free space before training — run the retention sweep in dry-run to see the reclaimable plan'
        + ' (SAIP_RETENTION_DRY_RUN=1), remove dead artifacts, or adjust SAIP_TRAINING_MIN_FREE_BYTES if this deployment’s jobs are smaller.',
    }
  }
  if (tmp.ffree < minInodes) {
    return {
      ok: false,
      code: 'capacity_preflight_failed',
      message: `insufficient free inodes on ${tmpDir}: ${tmp.ffree} free, ${minInodes} required.`
        + ' The docker daemon writes metadata there; inode exhaustion corrupts state mid-write.'
        + ' Remove small-file clutter from that filesystem or adjust SAIP_TRAINING_MIN_FREE_INODES.',
    }
  }
  return { ok: true }
}
