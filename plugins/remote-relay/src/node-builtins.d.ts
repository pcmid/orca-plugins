// Minimal Node.js built-in declarations so `tsc -p .` typechecks cleanly without node_modules.
declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined
  }
  interface Process {
    readonly platform: string
    readonly env: ProcessEnv
    readonly pid: number
    execPath: string
  }
  interface ErrnoException extends Error {
    code?: string
    errno?: number
    syscall?: string
  }
}

declare const process: NodeJS.Process

interface Buffer extends Uint8Array<ArrayBuffer> {
  toString(encoding?: string, start?: number, end?: number): string
  readUInt16BE(offset?: number): number
  readUInt32BE(offset?: number): number
  readBigUInt64BE(offset?: number): bigint
  writeUInt16BE(value: number, offset?: number): number
  writeBigUInt64BE(value: bigint, offset?: number): number
  subarray(begin?: number, end?: number): Buffer
}

interface BufferConstructor {
  from(value: string, encoding?: string): Buffer
  from(value: ArrayBuffer | Uint8Array | readonly number[]): Buffer
  alloc(size: number, fill?: number): Buffer
  allocUnsafe(size: number): Buffer
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer
  byteLength(value: string | Uint8Array, encoding?: string): number
}

declare const Buffer: BufferConstructor

declare module 'node:http' {
  import type { Duplex } from 'node:stream'
  export interface IncomingMessage {
    method?: string
    url?: string
    headers: Record<string, string | string[] | undefined>
    socket: Duplex & { remoteAddress?: string }
  }
  export interface ServerResponse {
    writeHead(statusCode: number, headers?: Record<string, string | number>): this
    end(data?: string | Uint8Array): this
  }
  export interface AddressInfo {
    address: string
    family: string
    port: number
  }
  export interface Server {
    listen(port?: number, hostname?: string, callback?: () => void): this
    close(callback?: (err?: Error) => void): this
    address(): AddressInfo | string | null
    on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): this
    on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): this
    once(event: 'error', listener: (err: NodeJS.ErrnoException) => void): this
    once(event: 'listening', listener: () => void): this
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    off(event: string, listener: (...args: any[]) => void): this
  }
  export function createServer(
    requestListener?: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
}

declare module 'node:stream' {
  export interface Duplex {
    destroyed: boolean
    writable: boolean
    write(chunk: Uint8Array | string, callback?: (err?: Error | null) => void): boolean
    end(chunk?: Uint8Array | string): this
    destroy(error?: Error): this
    setNoDelay?(noDelay?: boolean): this
    on(event: 'data', listener: (chunk: Buffer) => void): this
    on(event: 'close', listener: (hadError: boolean) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    once(event: string, listener: (...args: unknown[]) => void): this
  }
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): this
    digest(encoding: 'base64' | 'hex'): string
    digest(): Buffer
  }
  export function createHash(algorithm: string): Hash
  export function randomBytes(size: number): Buffer
  export function randomUUID(): string
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
}

declare module 'node:os' {
  export function homedir(): string
  export function hostname(): string
}

declare module 'node:net' {
  export interface NetServer {
    listen(port: number, host: string, cb?: () => void): this
    close(cb?: (err?: Error) => void): this
    address(): { port: number; address: string } | string | null
    once(event: 'error', cb: (err: NodeJS.ErrnoException) => void): this
    once(event: 'listening', cb: () => void): this
  }
  export function createServer(): NetServer
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    timeout?: number
    maxBuffer?: number
    env?: NodeJS.ProcessEnv
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: (Error & { code?: number | string }) | null, stdout: string, stderr: string) => void
  ): void
  export interface ChildProcess {
    readonly stdin: { end(chunk?: string): void } | null
    once(event: 'error', listener: (err: Error) => void): this
    once(event: 'close', listener: (code: number | null) => void): this
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { stdio?: unknown }
  ): ChildProcess
}
