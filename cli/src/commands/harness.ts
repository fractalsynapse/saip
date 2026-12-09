/**
 * saip harness — manage the SAIP DeepSeek Harness Web GUI.
 *
 * Start and stop the isolated DSH instance that connects to the SAIP inference
 * gateway. The harness runs in its own container with its own session storage,
 * completely separate from the operator's personal ~/.dsh.
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { CommandSpec } from '../lib/command-registry.js'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const harnessDir = join(repoRoot, 'harness')
const composeFiles = [
  '-f', join(harnessDir, 'docker-compose.yml'),
  '-f', join(harnessDir, 'docker-compose.web.yml'),
]

function docker(args: string[]): string {
  try {
    return execFileSync('docker', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 120_000,
    })
  } catch (e: any) {
    const stderr = e.stderr?.toString() ?? ''
    const stdout = e.stdout?.toString() ?? ''
    throw new Error(stderr || stdout || e.message)
  }
}

function openBrowser(url: string): void {
  const platform = process.platform
  try {
    if (platform === 'darwin') execFileSync('open', [url], { stdio: 'ignore' })
    else if (platform === 'win32') execFileSync('cmd', ['/c', 'start', url], { stdio: 'ignore' })
    else execFileSync('xdg-open', [url], { stdio: 'ignore' })
  } catch {
    process.stdout.write(`Open in your browser: ${url}\n`)
  }
}

const harnessSpec: CommandSpec = {
  name: 'harness',
  description: 'Manage the SAIP DeepSeek Harness Web GUI',
  positional: '<action>',
  positionalDescription: 'start, stop, status, or url',
  options: [
    { flag: '--browser', description: 'Open the Web GUI in your default browser (with start)' },
    { flag: '--port <port>', description: 'Port for the Web GUI (default: 3090)' },
  ],
  action: async (_ctx: Context, options: Record<string, unknown>, positional?: string[]) => {
    const action = positional?.[0]
    const port = String(options.port ?? process.env.SAIP_DSH_WEB_PORT ?? '3090')
    const url = `http://127.0.0.1:${port}`

    if (!action || !['start', 'stop', 'status', 'url'].includes(action)) {
      process.stdout.write('Usage: saip harness <start|stop|status|url> [--browser] [--port <port>]\n\n')
      process.stdout.write('Actions:\n')
      process.stdout.write('  start   Build and start the Harness web UI container\n')
      process.stdout.write('  stop    Stop the Harness web UI container\n')
      process.stdout.write('  status  Show whether the Harness web UI is running\n')
      process.stdout.write('  url     Print the Web GUI URL\n')
      return
    }

    if (!existsSync(join(harnessDir, 'docker-compose.yml'))) {
      process.stderr.write(`[saip] harness/docker-compose.yml not found at ${harnessDir}\n`)
      process.exitCode = 1
      return
    }

    switch (action) {
      case 'start': {
        process.stdout.write('[saip] Building SAIP DeepSeek Harness...\n')
        try {
          docker(['compose', ...composeFiles, 'build'])
        } catch (e: any) {
          if (!e.message.includes('already')) {
            process.stderr.write(`[saip] Build warning: ${e.message.split('\n')[0]}\n`)
          }
        }

        process.stdout.write('[saip] Starting Harness web UI...\n')
        try {
          docker(['compose', ...composeFiles, 'up', '-d'])
        } catch (e: any) {
          process.stderr.write(`[saip] Failed to start: ${e.message.split('\n')[0]}\n`)
          process.exitCode = 1
          return
        }

        process.stdout.write(`[saip] SAIP DeepSeek Harness running at ${url}\n`)
        if (options.browser) {
          openBrowser(url)
        } else {
          process.stdout.write(`[saip] Tip: run 'saip harness start --browser' to auto-open\n`)
        }
        break
      }

      case 'stop': {
        process.stdout.write('[saip] Stopping Harness web UI...\n')
        try {
          docker(['compose', ...composeFiles, 'down'])
          process.stdout.write('[saip] Stopped.\n')
        } catch (e: any) {
          process.stderr.write(`[saip] Failed to stop: ${e.message.split('\n')[0]}\n`)
          process.exitCode = 1
        }
        break
      }

      case 'status': {
        try {
          const out = docker(['compose', ...composeFiles, 'ps', '--format', '{{.Name}} {{.State}} {{.Status}}'])
          if (out.trim()) {
            process.stdout.write(out)
          } else {
            process.stdout.write('[saip] Harness web UI is not running.\n')
          }
        } catch {
          process.stdout.write('[saip] Harness web UI is not running.\n')
        }
        break
      }

      case 'url': {
        process.stdout.write(`${url}\n`)
        break
      }
    }
  },
}

/** A Cordis plugin in the CLI's own shape: registers the harness command. */
function createHarnessPlugin() {
  return {
    name: 'harnessCommand',
    inject: ['commandRegistry'] as const,
    apply(ctx: Context) {
      ctx.commandRegistry!.register(harnessSpec)
    },
  }
}

export default createHarnessPlugin()
