import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { execa } from 'execa'
import type { ResultPromise } from 'execa'
import treeKill from 'tree-kill'
import { gracefulShutdownTimeoutMs } from './constants'
import { LlamaCppServerClient } from './client'
import type { LlamaCppServerProcessOptions } from './types'
import { GatewayError } from '../../types'

export class LlamaCppServerProcess {
  private child?: ResultPromise
  private baseUrl?: string
  private exited = false
  private disposePromise?: Promise<void>
  private startError?: Error
  private readonly stderrChunks: string[] = []
  private readonly stdoutChunks: string[] = []

  constructor(private readonly options: LlamaCppServerProcessOptions) {}

  async start(): Promise<string> {
    if (this.baseUrl) {
      return this.baseUrl
    }

    const port = this.options.port === 'auto'
      ? await findAvailablePort(this.options.host)
      : this.options.port
    const args = this.createArgs(port)
    let child: ResultPromise
    try {
      child = execa(this.options.binaryPath, args, {
        shell: false,
        cleanup: true,
        forceKillAfterDelay: 5_000,
        reject: false,
        stdout: 'pipe',
        stderr: 'pipe',
        cwd: this.options.cwd,
        env: {
          ...process.env,
          ...this.options.env,
        },
      })
    } catch (error) {
      this.startError = toError(error)
      this.exited = true
      throw new GatewayError(`Failed to start llama-server: ${this.startError.message}${this.formatProcessOutput()}`, {
        status: 503,
        code: 'backend_unavailable',
      })
    }

    this.child = child
    this.baseUrl = `http://${this.options.host}:${port}`

    child.stdout?.on('data', (chunk) => this.pushProcessOutput(this.stdoutChunks, chunk))
    child.stderr?.on('data', (chunk) => this.pushProcessOutput(this.stderrChunks, chunk))
    child.once('exit', () => {
      this.exited = true
    })
    child.once('error', (error) => {
      this.startError = error
      this.exited = true
    })
    void child.catch((error) => {
      this.startError = toError(error)
      this.exited = true
    })

    try {
      await this.waitUntilReady()
    } catch (error) {
      await this.disposeIgnoringErrors()
      throw error
    }

    return this.baseUrl
  }

  async dispose(): Promise<void> {
    this.disposePromise ??= this.disposeInternal()
    return this.disposePromise
  }

  assertRunning(): void {
    if (this.exited) {
      throw new GatewayError(`llama-server process is not running${this.formatProcessOutput()}`, {
        status: 503,
        code: 'backend_unavailable',
      })
    }
  }

  private async disposeInternal(): Promise<void> {
    if (!this.child) {
      return
    }

    const child = this.child
    if (!this.exited) {
      child.kill()
      const gracefullyExited = await this.waitForExit(gracefulShutdownTimeoutMs)
      if (!gracefullyExited && child.pid !== undefined) {
        await killProcessTree(child.pid)
        this.exited = true
      }
    }

    this.exited = true
  }

  private async disposeIgnoringErrors(): Promise<void> {
    try {
      await this.dispose()
    } catch {}
  }

  private createArgs(port: number): string[] {
    const args = [
      '--host',
      this.options.host,
      '--port',
      String(port),
      '-m',
      this.options.modelPath,
    ]

    if (this.options.mmprojPath) {
      args.push('--mmproj', this.options.mmprojPath)
    }

    if (this.options.apiKey) {
      args.push('--api-key', this.options.apiKey)
    }

    args.push(...(this.options.args ?? []))
    return args
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + this.options.startupTimeoutMs
    const client = new LlamaCppServerClient({
      baseUrl: this.baseUrl ?? '',
      apiKey: this.options.apiKey,
    })

    while (Date.now() < deadline) {
      if (this.startError) {
        throw new GatewayError(`Failed to start llama-server: ${this.startError.message}${this.formatProcessOutput()}`, {
          status: 503,
          code: 'backend_unavailable',
        })
      }

      if (this.exited) {
        throw new GatewayError(`llama-server exited before becoming ready${this.formatProcessOutput()}`, {
          status: 503,
          code: 'backend_unavailable',
        })
      }

      if (await client.isReady()) {
        return
      }

      if (this.exited) {
        throw new GatewayError(`llama-server exited before becoming ready${this.formatProcessOutput()}`, {
          status: 503,
          code: 'backend_unavailable',
        })
      }

      await sleep(100)
    }

    throw new GatewayError(`Timed out waiting for llama-server to become ready${this.formatProcessOutput()}`, {
      status: 503,
      code: 'backend_unavailable',
    })
  }

  private pushProcessOutput(target: string[], chunk: unknown): void {
    target.push(String(chunk))
    if (target.length > 20) {
      target.shift()
    }
  }

  private formatProcessOutput(): string {
    const stderr = this.stderrChunks.join('').trim()
    const stdout = this.stdoutChunks.join('').trim()
    const parts = [
      stderr ? ` stderr: ${stderr.slice(-500)}` : '',
      stdout ? ` stdout: ${stdout.slice(-500)}` : '',
    ].filter((part) => part.length > 0)

    return parts.length > 0 ? `;${parts.join(';')}` : ''
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited || !this.child) {
      return true
    }

    const child = this.child
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        child.off('exit', onExit)
        child.off('error', onExit)
        resolve(false)
      }, timeoutMs)
      const onExit = () => {
        clearTimeout(timeout)
        this.exited = true
        resolve(true)
      }
      child.once('exit', onExit)
      child.once('error', onExit)
    })
  }
}

async function findAvailablePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, host, () => {
      const address = server.address() as AddressInfo
      server.close((error) => {
        if (error) {
          reject(error)
          return
        }

        resolve(address.port)
      })
    })
  })
}

async function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    treeKill(pid, 'SIGKILL', (error) => {
      if (!error || isProcessAlreadyExitedError(error)) {
        resolve()
        return
      }

      reject(error)
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function isProcessAlreadyExitedError(error: Error): boolean {
  const message = error.message.toLowerCase()
  return message.includes('no such process')
    || message.includes('not found')
    || message.includes('not running')
    || message.includes('does not exist')
    || message.includes('no instance')
    || message.includes('esrch')
}
