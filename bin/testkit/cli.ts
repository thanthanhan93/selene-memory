// In-process CLI test helper: runs bank.ts runCli() with isolated env, cwd and captured stdio.
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import { runCli } from '../bank.ts';
import { realOrSelf } from '../infra/fs.ts';

let running = false;

function assertTempPath(name: string, value: string | undefined): void {
  if (!value) {
    throw new Error(`runBank: ${name} must be set to a path inside tmpdir()`);
  }
  const realTmp = realOrSelf(tmpdir());
  const realTarget = realOrSelf(value);
  if (!realTarget.startsWith(realTmp + sep)) {
    throw new Error(`runBank: ${name}=${value} is outside tmpdir() (${realTmp})`);
  }
}

export interface RunBankOpts {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  input?: string;
  stdinIsTerminal?: boolean;
}

export interface RunBankResult {
  status: number;
  stdout: string;
  stderr: string;
}

export async function runBank(args: string[], opts: RunBankOpts = {}): Promise<RunBankResult> {
  if (running) {
    throw new Error('runBank: re-entrant or concurrent call is not allowed');
  }
  const targetEnv = opts.env ?? process.env;
  assertTempPath('HOME', targetEnv.HOME);
  assertTempPath('MEMORY_BANK', targetEnv.MEMORY_BANK);

  running = true;
  const prevEnv = { ...process.env };
  const prevCwd = process.cwd();
  const prevStdoutWrite = process.stdout.write;
  const prevStderrWrite = process.stderr.write;
  const outChunks: string[] = [];
  const errChunks: string[] = [];

  const isTestRunnerFrame = (chunk: string | Uint8Array): boolean =>
    typeof chunk !== 'string' && chunk.length >= 2 && chunk[0] === 0xff && chunk[1] === 0x0f;

  const makeCapture = (
    buf: string[],
    stream: NodeJS.WriteStream,
    origWrite: typeof process.stdout.write,
  ): typeof process.stdout.write => {
    return ((
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean => {
      if (isTestRunnerFrame(chunk)) {
        return origWrite.call(stream, chunk, encodingOrCb as BufferEncoding, cb);
      }
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      buf.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(encoding ?? 'utf8'));
      if (typeof done === 'function') done(null);
      return true;
    }) as typeof process.stdout.write;
  };

  try {
    if (opts.env) {
      for (const key of Object.keys(process.env)) delete process.env[key];
      for (const [key, val] of Object.entries(opts.env)) {
        if (val !== undefined) process.env[key] = val;
      }
    }
    if (opts.cwd !== undefined) process.chdir(opts.cwd);
    process.stdout.write = makeCapture(outChunks, process.stdout, prevStdoutWrite);
    process.stderr.write = makeCapture(errChunks, process.stderr, prevStderrWrite);

    const status = await runCli(args, {
      rawStdin: opts.input,
      stdinIsTerminal: opts.stdinIsTerminal,
    });
    return { status, stdout: outChunks.join(''), stderr: errChunks.join('') };
  } finally {
    process.stdout.write = prevStdoutWrite;
    process.stderr.write = prevStderrWrite;
    try { process.chdir(prevCwd); } catch {}
    for (const key of Object.keys(process.env)) delete process.env[key];
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val !== undefined) process.env[key] = val;
    }
    running = false;
  }
}
