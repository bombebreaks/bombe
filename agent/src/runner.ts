// SPDX-License-Identifier: AGPL-3.0-only
//
// The on-box half of Bombe. It runs on the rented GPU host, uses nothing but Node's standard
// library (the box gets this one file, no node_modules), and does two jobs:
//
//   node runner.ts run --root ~/bombe --seed <public seed>
//     supervises `bombe search` on #71: restarts it after a crash with backoff, stops it while an
//     experiment benchmarks, sets HOLD when the engine exits 42 and then never restarts it, and
//     keeps a heartbeat file the controller reads over SSH.
//
//   node runner.ts action <status|read|write|build|selftest|bench|revert|promote|leases> [path] --root ~/bombe
//     the experiment's fixed actions, one JSON line on stdout. The controller reaches them over
//     SSH; nothing else on the box is reachable by the experiment. `leases` is not one of them: it
//     takes the controller's lease queue for the box on stdin.
//
// Box layout under the root:
//   engine/  the source the running search was built from, and its build
//   lab/     a copy of engine/ the experiment edits and builds; it never runs the search
//   bin/     bombe, the binary the search runs
//   state/   ledger.jsonl, heartbeat.json, HOLD, pause, runner.pid, logs
//   secret/  mode 0700, where the engine writes a found key

import { spawn } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const EXIT_FOUND_OPEN = 42;
const FOUND_PREFIX = 'bombe-found-';

// ---------------------------------------------------------------------------------------------
// Secrets: the agent reads keys only from these variables and never lets them reach a log, a
// tool result, a report or a child process.

export const SECRET_ENV = ['ANTHROPIC_API_KEY_BOMBE', 'ANTHROPIC_API_KEY', 'TEXEL_KEY', 'TEXEL_KEY_BOOST', 'BOMBE_AGENT_KEY', 'BOMBE_TELEGRAM_TOKEN'];

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let s = String(text);
  for (const name of SECRET_ENV) {
    const v = env[name];
    if (v && v.length >= 8) s = s.split(v).join('[redacted]');
  }
  // Key shapes, in case a key arrives from somewhere other than the variables above. A 32-byte
  // 0x hex string is what a wallet key looks like; a transaction hash looks the same, and
  // losing one from an error message is the cheaper mistake.
  return s
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/txk_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/0x[0-9a-fA-F]{64}\b/g, '[redacted]');
}

// Children (cargo, nvcc, bombe, ssh) get only what they need to run. A kernel the experiment
// wrote is compiled by nvcc, so nvcc's environment must hold nothing worth reading.
const ENV_KEEP = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSH_AUTH_SOCK',
  'CARGO_HOME', 'RUSTUP_HOME', 'CUDA_HOME', 'CUDA_PATH', 'LD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES',
];

export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ENV_KEEP) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

// ---------------------------------------------------------------------------------------------
// Running a command with a timeout.

export interface ExecResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  /** stdout and stderr interleaved, last 64 KiB: what a person or the model reads. */
  out: string;
  /** stdout alone (up to 8 MiB): what a program parses. */
  stdout: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  timeoutMs?: number;
  /** Characters of stdout kept (8 MiB by default): what a program parses stops there. */
  stdoutCap?: number;
}

export type Exec = (cmd: string, args: string[], o?: ExecOptions) => Promise<ExecResult>;

export const exec: Exec = (cmd, args, o = {}) =>
  new Promise((done) => {
    const TAIL = 64 * 1024, STDOUT_CAP = o.stdoutCap ?? 8 * 1024 * 1024;
    let out = '', stdout = '', timedOut = false, finished = false;
    const p = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const tail = (d: Buffer) => {
      out += d.toString('utf8');
      if (out.length > 2 * TAIL) out = out.slice(-TAIL);
    };
    p.stdout.on('data', (d: Buffer) => {
      tail(d);
      if (stdout.length < STDOUT_CAP) stdout += d.toString('utf8');
    });
    p.stderr.on('data', tail);
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          p.kill('SIGTERM');
          setTimeout(() => p.kill('SIGKILL'), 10_000).unref();
        }, o.timeoutMs)
      : undefined;
    const finish = (code: number | null, signal: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done({ code, signal, timedOut, out: out.slice(-TAIL), stdout });
    };
    p.on('error', (e) => {
      out += `\n${e.message}`;
      finish(null, null);
    });
    p.on('close', (code, signal) => finish(code, signal));
    p.stdin.on('error', () => {}); // a child that exits without reading its input is not an error here
    p.stdin.end(o.input ?? '');
  });

// ---------------------------------------------------------------------------------------------
// The files the experiment may touch, relative to the engine root. Reads: the kernel, the code
// around it, the docs. Writes: the kernel source and a kernel-only params header, nothing that
// runs on the host (build.rs or the Rust host code would be a free shell).

export const KERNEL = 'crates/bombe-cuda/kernels/search.cu';
export const PARAMS = 'crates/bombe-cuda/kernels/params.h';
export const WRITABLE: readonly string[] = [KERNEL, PARAMS];
export const READABLE: readonly string[] = [
  KERNEL,
  PARAMS,
  'crates/bombe-cuda/kernels/host_check.cpp',
  'crates/bombe-cuda/src/lib.rs',
  'crates/bombe-cuda/build.rs',
  'crates/bombe-search/src/cpu.rs',
  'README.md',
];
const MAX_WRITE = 256 * 1024;
// The only includes a kernel needs. Anything else could pull a file from the box (a found key,
// /proc/self/environ) into the compiler's error output and from there into the model's context.
const ALLOWED_INCLUDES = new Set(['#include <stdint.h>', '#include <cstdint>', '#include "params.h"']);

/** Why `content` may not be written to `path`, or null when it may. */
export function writeRefusal(path: string, content: unknown): string | null {
  if (!WRITABLE.includes(path)) return `only ${WRITABLE.join(' and ')} can be written`;
  if (typeof content !== 'string') return 'content must be a string';
  if (Buffer.byteLength(content) > MAX_WRITE) return `content is over ${MAX_WRITE} bytes`;
  // Line splices first: the preprocessor joins `inc\<newline>lude` before it reads directives.
  const text = content.replace(/\\\r?\n/g, '');
  if (/\\[uU]/.test(text)) return 'universal character names (\\u, \\U) are not allowed';
  const rest = text
    .split('\n')
    .filter((l) => !ALLOWED_INCLUDES.has(l.trim().replace(/\s+/g, ' ')))
    .join('\n');
  // A word ban rather than a directive parser: it also catches the word behind a comment, a
  // digraph (%:include) or a macro, at the price of refusing it in a comment too.
  const bad = rest.match(/include|embed|import|__has_/i);
  if (bad) return `"${bad[0]}" is not allowed outside ${[...ALLOWED_INCLUDES].join(', ')}`;
  // host_check.cpp (run by scripts/gpu-check.sh on the GPU host, and by CI on the engine's own kernel) compiles this
  // file as plain host C++ with <cstdio>, <cstdlib> and friends in scope, and runs it. So the
  // kernel must not be able to reach the OS from host code: no libc calls that open, run or read
  // anything, no inline asm or attributes (symbol aliases), no token pasting (which would rebuild
  // a banned name), no pragmas but unroll, and extern only for the kernel entry points (an
  // extern "C" declaration links any libc function by name).
  const host = rest.match(
    /open|system|exec|fork|spawn|clone|unshare|setns|syscall|ptrace|getenv|setenv|putenv|environ|tmpfile|tmpnam|tempnam|mk[a-z]*temp|realpath|remove|rename|dlsym|socket|connect|mmap|mprotect|asm|attribute|declspec|__builtin|_Pragma|##|%:|\?\?|#\s*pragma(?!\s+unroll\b)/i,
  );
  if (host) return `"${host[0]}" is not allowed in kernel code (host_check compiles and runs this file on the host)`;
  // __launch_bounds__ of plain numbers (the engine's own kernel has one) is defined away by
  // host_check.cpp, so it carries nothing to the host.
  const ext = rest.match(/\bextern\b(?!\s*"C"\s+__global__\s+void\s+(?:__launch_bounds__\s*\(\s*\d+\s*(?:,\s*\d+\s*){0,2}\)\s+)?bombe_\w+\s*\()/);
  if (ext) return 'extern is allowed only as extern "C" __global__ void [__launch_bounds__(<numbers>)] bombe_<name>(';
  return null;
}

// ---------------------------------------------------------------------------------------------
// HOLD. A find must change nothing public: once HOLD is set, nothing is searched, built,
// benchmarked or published until a person clears it by hand.

export const statePaths = (root: string) => ({
  state: join(root, 'state'),
  ledger: join(root, 'state', 'ledger.jsonl'),
  heartbeat: join(root, 'state', 'heartbeat.json'),
  hold: join(root, 'state', 'HOLD'),
  pause: join(root, 'state', 'pause'),
  /** The controller's step leases for this box (boost/leases.ts); none means a lone runner. */
  leases: join(root, 'state', 'leases.json'),
  pid: join(root, 'state', 'runner.pid'),
  searchLog: join(root, 'state', 'search.log'),
  secret: join(root, 'secret'),
  foundFile: join(root, 'secret', `${FOUND_PREFIX}71.key`),
  bin: join(root, 'bin', 'bombe'),
  engine: join(root, 'engine'),
  lab: join(root, 'lab'),
  labBin: join(root, 'lab', 'target', 'release', 'bombe'),
});

/** A key file anywhere the engine could have written one (the runner's secret dir, or the
 * default path a bench or gpu-check run uses: its working directory). */
export function foundKeyPresent(root: string): boolean {
  const p = statePaths(root);
  return [p.secret, p.engine, p.lab, root].some((d) => {
    try {
      return readdirSync(d).some((f) => f.startsWith(FOUND_PREFIX));
    } catch {
      return false;
    }
  });
}

/** HOLD is set: the flag file exists in `stateDir`. The controller keeps the same flag file in
 * its own state directory, so this check works on both machines. */
export function isHeld(stateDir: string): boolean {
  return existsSync(join(stateDir, 'HOLD'));
}

/** Sets HOLD. The file is empty on purpose: it says nothing about the find. */
export function setHold(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'HOLD'), '', { flag: 'a' });
}

const heldOnBox = (root: string) => isHeld(statePaths(root).state) || foundKeyPresent(root);

export interface Heartbeat {
  unix: number;
  /** idle: every lease it holds is done and it waits for the controller's next one. */
  state: 'searching' | 'paused' | 'backoff' | 'hold' | 'stopped' | 'idle';
  pid: number | null;
  restarts: number;
  ledger_bytes: number;
}

function writeAtomic(path: string, data: string | Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function readHeartbeat(root: string): Heartbeat | null {
  try {
    return JSON.parse(readFileSync(statePaths(root).heartbeat, 'utf8'));
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Step leases. With a boost box, two runners share the public order: the controller owns one
// counter and hands each box leases of consecutive steps (boost/leases.ts). A box gets its queue
// in state/leases.json and runs the first lease its own ledger has not finished. Once that file
// exists the runner never falls back to resuming after the ledger's highest step: that step
// could sit in the other box's lease.

export interface Lease {
  id: number;
  from: number;
  steps: number;
}
export interface LeaseQueue {
  format: 'bombe/lease-queue/v1';
  puzzle: number;
  seed: string;
  leases: Lease[];
}

/** The queue, checked against this runner's search; throws on anything else. */
export function parseLeaseQueue(text: string, puzzle: number, seed: string): LeaseQueue {
  const q = JSON.parse(text) as LeaseQueue;
  if (q?.format !== 'bombe/lease-queue/v1' || q.puzzle !== puzzle || q.seed !== seed || !Array.isArray(q.leases)) {
    throw new Error(`the lease queue is not for puzzle #${puzzle} with this seed`);
  }
  for (const l of q.leases) {
    const ok = Number.isSafeInteger(l?.id) && Number.isSafeInteger(l.from) && l.from >= 0 && Number.isSafeInteger(l.steps) && l.steps >= 1 && l.steps <= 1_000_000;
    if (!ok) throw new Error(`lease ${JSON.stringify(l)} is malformed`);
  }
  return q;
}

/** Steps of (puzzle, seed) the ledger holds; a torn last line is left for the engine. */
export function ledgerSteps(path: string, puzzle: number, seed: string): Set<number> {
  const done = new Set<number>();
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return done;
  }
  const lines = text.split('\n');
  lines.pop();
  for (const l of lines) {
    try {
      const v = JSON.parse(l);
      if (v.puzzle === puzzle && v.seed === seed) done.add(v.step);
    } catch {}
  }
  return done;
}

/** The first lease with a step the ledger lacks, or null when every lease is done. */
export function nextLease(q: LeaseQueue, done: Set<number>): Lease | null {
  for (const l of q.leases) {
    for (let s = l.from; s < l.from + l.steps; s++) if (!done.has(s)) return l;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The supervisor.

export interface RunnerOptions {
  root: string;
  seed: string;
  puzzle?: number;
  backend?: string;
  /** The search binary; defaults to <root>/bin/bombe. */
  bin?: string;
  pollMs?: number;
  /** First and longest wait before a restart after a crash. */
  backoffMs?: [number, number];
  /** A search that ran this long before crashing resets the backoff. */
  stableMs?: number;
  /** A pause request older than this is ignored, so a dead experiment cannot stop the search. */
  pauseMaxMs?: number;
  /** Lease mode from the start (a boost box): wait for a queue instead of resuming alone. */
  leases?: boolean;
  log?: (line: string) => void;
}

export class Runner {
  private o: Required<RunnerOptions>;
  private p: ReturnType<typeof statePaths>;
  private stopping = false;
  private child: ReturnType<typeof spawn> | null = null;
  private wake: (() => void) | null = null;
  private leaseError = '';
  state: Heartbeat['state'] = 'searching';
  restarts = 0;

  constructor(o: RunnerOptions) {
    this.p = statePaths(o.root);
    this.o = {
      puzzle: 71,
      backend: 'cuda',
      bin: this.p.bin,
      pollMs: 2000,
      backoffMs: [5_000, 600_000],
      stableMs: 600_000,
      pauseMaxMs: 30 * 60_000,
      leases: false,
      log: (l) => console.log(`${new Date().toISOString()} ${l}`),
      ...o,
    };
  }

  private beat(pid: number | null = null) {
    let bytes = 0;
    try {
      bytes = statSync(this.p.ledger).size;
    } catch {}
    const hb: Heartbeat = { unix: Math.floor(Date.now() / 1000), state: this.state, pid, restarts: this.restarts, ledger_bytes: bytes };
    writeAtomic(this.p.heartbeat, JSON.stringify(hb) + '\n');
  }

  private pauseRequested(): boolean {
    try {
      return Date.now() - statSync(this.p.pause).mtimeMs < this.o.pauseMaxMs;
    } catch {
      return false;
    }
  }

  private nap(ms: number) {
    return new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      this.wake = () => {
        clearTimeout(t);
        r();
      };
    });
  }

  stop(): void {
    this.stopping = true;
    this.child?.kill('SIGTERM');
    this.wake?.();
  }

  /** Runs the search until stop(). Under HOLD it keeps only the heartbeat. */
  async run(): Promise<void> {
    mkdirSync(this.p.state, { recursive: true });
    mkdirSync(this.p.secret, { recursive: true, mode: 0o700 });
    const [first, longest] = this.o.backoffMs;
    let backoff = first;
    let holdLogged = false;
    while (!this.stopping) {
      if (heldOnBox(this.o.root)) {
        // Silent: one local line, then only the heartbeat the controller reads.
        if (!holdLogged) this.o.log('HOLD is set; the search stays stopped');
        holdLogged = true;
        this.state = 'hold';
        this.beat();
        await this.nap(this.o.pollMs);
        continue;
      }
      if (this.pauseRequested()) {
        this.state = 'paused';
        this.beat();
        await this.nap(this.o.pollMs);
        continue;
      }
      let lease: Lease | null = null;
      if (this.leaseMode()) {
        try {
          const q = parseLeaseQueue(readFileSync(this.p.leases, 'utf8'), this.o.puzzle, this.o.seed);
          lease = nextLease(q, ledgerSteps(this.p.ledger, this.o.puzzle, this.o.seed));
        } catch (e) {
          const why = `lease queue refused: ${(e as Error).message}`;
          if (existsSync(this.p.leases) && why !== this.leaseError) this.o.log(why);
          this.leaseError = why;
        }
        if (!lease) {
          // Asks for the next lease by going idle: the controller tops the queue up on its pull.
          this.state = 'idle';
          this.beat();
          await this.nap(this.o.pollMs);
          continue;
        }
      }
      this.state = 'searching';
      const started = Date.now();
      const { code, signal, paused } = await this.search(lease);
      if (code === EXIT_FOUND_OPEN || foundKeyPresent(this.o.root)) {
        setHold(this.p.state);
        continue;
      }
      // A finished lease exits 0: straight on to the next one.
      if (paused || this.stopping || (lease && code === 0)) {
        backoff = first;
        continue;
      }
      this.restarts++;
      if (Date.now() - started >= this.o.stableMs) backoff = first;
      this.state = 'backoff';
      this.beat();
      this.o.log(`search exited (code ${code}, signal ${signal}); restarting in ${backoff} ms`);
      await this.nap(backoff);
      backoff = Math.min(backoff * 2, longest);
    }
    this.state = heldOnBox(this.o.root) ? 'hold' : 'stopped';
    this.beat();
  }

  private leaseMode(): boolean {
    return this.o.leases || existsSync(this.p.leases);
  }

  // One run of `bombe search`. It is stopped with SIGTERM for a pause: the CUDA host launches one
  // kernel per block, so freezing the process (SIGSTOP) would leave the GPU busy until the block
  // ends and skew the bench. Nothing is lost but the unfinished block: the ledger only holds
  // finished blocks, the search resumes at the step after the last one, and a key in the
  // interrupted block is found again when that block is searched again.
  private search(lease: Lease | null = null): Promise<{ code: number | null; signal: string | null; paused: boolean }> {
    const p = this.p;
    const args = [
      'search', '--puzzle', String(this.o.puzzle), '--backend', this.o.backend, '--seed', this.o.seed,
      ...(lease ? ['--from-step', String(lease.from), '--steps', String(lease.steps)] : ['--blocks', '1000000000000']),
      '--ledger', p.ledger, '--found-file', p.foundFile,
    ];
    return new Promise((done) => {
      const log = openSync(p.searchLog, 'a');
      const child = spawn(this.o.bin, args, { cwd: this.o.root, env: cleanEnv(), stdio: ['ignore', log, log] });
      closeSync(log);
      this.child = child;
      let paused = false, finished = false;
      const tick = setInterval(() => {
        this.beat(child.pid ?? null);
        // A lone search stops as soon as leases arrive (the first boost): it is restarted on its
        // lease, so it never runs past steps that belong to the other box.
        if (!paused && (this.pauseRequested() || (!lease && this.leaseMode()))) {
          paused = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 30_000).unref();
        }
      }, this.o.pollMs);
      this.beat(child.pid ?? null);
      const finish = (code: number | null, signal: string | null) => {
        if (finished) return;
        finished = true;
        clearInterval(tick);
        this.child = null;
        done({ code, signal, paused });
      };
      child.on('error', (e) => {
        this.o.log(`cannot start ${this.o.bin}: ${e.message}`);
        finish(null, null);
      });
      child.on('exit', (code, signal) => finish(code, signal));
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The lab: the experiment's fixed actions against <root>/lab.

export type Action = 'build' | 'selftest' | 'bench' | 'revert';
export const ACTIONS: readonly Action[] = ['build', 'selftest', 'bench', 'revert'];

export interface RunResult {
  ok: boolean;
  /** Redacted tail of the command output. */
  output: string;
  /** bench only: the running kernel's and the lab kernel's Mkeys/s, measured back to back. */
  before_mkeys?: number;
  after_mkeys?: number;
  /** HOLD is set: the experiment must stop at once. */
  hold?: boolean;
}

export interface Lab {
  status(): Promise<{ hold: boolean; changed: boolean }>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  run(action: Action): Promise<RunResult>;
  /** Not a model action: the experiment calls it only after its own checks pass. Installs the
   * lab build as the search binary and restarts the search on it. */
  promote(): Promise<RunResult>;
}

interface Command {
  cmd: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}

export interface LabOptions {
  /** Tests replace the commands; the model can only ever name an action. */
  commands?: Partial<Record<'build' | 'selftest' | 'benchCurrent' | 'benchCandidate', Command>>;
  /** How long to wait for the runner to confirm the search is stopped. */
  pauseWaitMs?: number;
  exec?: Exec;
}

const BENCH_SECONDS = 30;
const OUTPUT_TAIL = 6000;

export function localLab(root: string, o: LabOptions = {}): Lab {
  const p = statePaths(root);
  const run = o.exec ?? exec;
  const bench = (bin: string): Command => ({
    cmd: bin,
    args: ['bench', '--backend', 'cuda', '--seconds', String(BENCH_SECONDS), '--found-file', p.foundFile],
    cwd: p.lab,
    timeoutMs: (BENCH_SECONDS + 120) * 1000,
  });
  const cmds = {
    build: { cmd: 'cargo', args: ['build', '--release', '--features', 'cuda'], cwd: p.lab, timeoutMs: 20 * 60_000 },
    // About 12 min on an idle 3090, most of it the #40 find, whose time depends on where its key
    // falls in the launch. The lab's runs share the GPU with the 24/7 search, which should roughly
    // double that, hence 30 min.
    selftest: { cmd: p.labBin, args: ['selftest', '--backend', 'cuda'], cwd: p.lab, timeoutMs: 30 * 60_000 },
    benchCurrent: bench(p.bin),
    benchCandidate: bench(p.labBin),
    ...o.commands,
  };
  const fileText = (base: string, f: string) => {
    try {
      return readFileSync(join(base, f), 'utf8');
    } catch {
      return null;
    }
  };
  const tail = (s: string) => redact(s.slice(-OUTPUT_TAIL));
  const held = () => heldOnBox(root);
  const holdResult = (): RunResult => ({ ok: false, hold: true, output: 'HOLD is set' });

  const runCmd = async (c: Command) => {
    const r = await run(c.cmd, c.args, { cwd: c.cwd, timeoutMs: c.timeoutMs });
    if (r.code === EXIT_FOUND_OPEN || foundKeyPresent(root)) {
      setHold(p.state);
      return { r, hold: true };
    }
    return { r, hold: false };
  };

  // Stops the search for the length of `fn` (see Runner.search for why it is a stop, not a
  // freeze). If no runner is alive (no fresh heartbeat) there is nothing to stop.
  const withSearchStopped = async <T>(fn: () => Promise<T>): Promise<T> => {
    mkdirSync(p.state, { recursive: true });
    const asked = Date.now();
    writeFileSync(p.pause, '');
    try {
      const deadline = asked + (o.pauseWaitMs ?? 90_000);
      for (;;) {
        const hb = readHeartbeat(root);
        let beatMs = 0;
        try {
          beatMs = statSync(p.heartbeat).mtimeMs;
        } catch {}
        const alive = hb && Date.now() - beatMs < 60_000;
        // 'paused' counts only from a beat written after this request: one left over from the
        // previous pause window may come from a runner that is starting the search again.
        // In backoff or hold no search runs, and the runner checks the pause before it restarts.
        if (!alive || hb.state === 'hold' || hb.state === 'backoff' || (hb.state === 'paused' && beatMs >= asked)) break;
        if (Date.now() > deadline) throw new Error('the runner did not stop the search in time');
        await sleep(500);
      }
      return await fn();
    } finally {
      rmSync(p.pause, { force: true });
    }
  };

  const mkeys = (out: string) => {
    const m = out.match(/([0-9]+(?:\.[0-9]+)?) Mkeys\/s/);
    return m ? Number(m[1]) : undefined;
  };

  return {
    async status() {
      return { hold: held(), changed: WRITABLE.some((f) => fileText(p.lab, f) !== fileText(p.engine, f)) };
    },
    async read(path) {
      if (!READABLE.includes(path)) throw new Error(`not readable; allowed: ${READABLE.join(', ')}`);
      const t = fileText(p.lab, path);
      if (t === null) throw new Error(`${path} does not exist yet`);
      return t;
    },
    async write(path, content) {
      const why = writeRefusal(path, content);
      if (why) throw new Error(why);
      if (held()) throw new Error('HOLD is set');
      mkdirSync(dirname(join(p.lab, path)), { recursive: true });
      writeAtomic(join(p.lab, path), content);
    },
    async run(action) {
      if (held()) return holdResult();
      if (action === 'revert') {
        for (const f of WRITABLE) {
          if (existsSync(join(p.engine, f))) copyFileSync(join(p.engine, f), join(p.lab, f));
          else rmSync(join(p.lab, f), { force: true });
        }
        return { ok: true, output: 'lab kernel files reset to the running kernel' };
      }
      if (action === 'build' || action === 'selftest') {
        // build.rs reruns nvcc only when search.cu changes; a params.h-only edit would leave the
        // old fatbin in place and the checks would pass on code that is not the source.
        if (action === 'build' && existsSync(join(p.lab, KERNEL))) utimesSync(join(p.lab, KERNEL), new Date(), new Date());
        const { r, hold } = await runCmd(cmds[action]);
        if (hold) return holdResult();
        const ok = r.code === 0 && !r.timedOut;
        return { ok, output: tail((r.timedOut ? `timed out after ${cmds[action].timeoutMs / 1000} s\n` : '') + r.out) };
      }
      if (action === 'bench') {
        return withSearchStopped(async () => {
          // Back to back on an idle GPU. The running kernel goes first, on the cooler card,
          // which if anything favours it: a candidate has to win despite that.
          const a = await runCmd(cmds.benchCurrent);
          if (a.hold) return holdResult();
          const b = await runCmd(cmds.benchCandidate);
          if (b.hold) return holdResult();
          const before = mkeys(a.r.out), after = mkeys(b.r.out);
          const ok = a.r.code === 0 && b.r.code === 0 && before !== undefined && after !== undefined;
          return {
            ok,
            before_mkeys: before,
            after_mkeys: after,
            output: tail(`running kernel:\n${a.r.out.slice(-1500)}\nlab kernel:\n${b.r.out.slice(-1500)}`),
          };
        });
      }
      throw new Error(`unknown action ${action}; allowed: ${ACTIONS.join(', ')}`);
    },
    async promote() {
      if (held()) return holdResult();
      if (!existsSync(p.labBin)) return { ok: false, output: 'no lab build to install' };
      for (const f of WRITABLE) {
        if (existsSync(join(p.lab, f))) copyFileSync(join(p.lab, f), join(p.engine, f));
        else rmSync(join(p.engine, f), { force: true });
      }
      mkdirSync(dirname(p.bin), { recursive: true });
      copyFileSync(p.labBin, `${p.bin}.next`);
      renameSync(`${p.bin}.next`, p.bin); // atomic: a restart never finds half a binary
      await withSearchStopped(async () => {}); // the search comes back on the new binary
      return { ok: true, output: 'installed the lab build; the search restarted on it' };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// CLI

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { root: { type: 'string' }, seed: { type: 'string' }, leases: { type: 'boolean' }, puzzle: { type: 'string' } },
  });
  const root = resolve(values.root ?? join(process.env.HOME ?? '.', 'bombe'));
  const [cmd, action, path] = positionals;

  if (cmd === 'run') {
    if (!values.seed) throw new Error('--seed is required (the public seed: the hash of the first Bitcoin block mined after the launch post)');
    // The puzzle the controller asked for (provision passes BOMBE_PUZZLE's); #71 when none is given.
    const puzzle = values.puzzle === undefined ? undefined : Number(values.puzzle);
    if (puzzle !== undefined && (!Number.isInteger(puzzle) || puzzle < 1 || puzzle > 160)) throw new Error(`--puzzle ${values.puzzle} is not one of #1..#160`);
    const p = statePaths(root);
    mkdirSync(p.state, { recursive: true });
    // One runner per box: two would race on the ledger.
    const old = Number(existsSync(p.pid) ? readFileSync(p.pid, 'utf8') : NaN);
    if (Number.isInteger(old) && old > 0 && old !== process.pid) {
      let alive = true;
      try {
        process.kill(old, 0);
      } catch {
        alive = false;
      }
      if (alive) throw new Error(`a runner is already running (pid ${old})`);
    }
    writeFileSync(p.pid, String(process.pid));
    const r = new Runner({ root, seed: values.seed, leases: values.leases, ...(puzzle === undefined ? {} : { puzzle }) });
    process.on('SIGTERM', () => r.stop());
    process.on('SIGINT', () => r.stop());
    await r.run();
    return;
  }

  if (cmd === 'action') {
    const lab = localLab(root);
    const reply = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
    try {
      if (action === 'status') return reply({ ok: true, ...(await lab.status()), heartbeat: readHeartbeat(root) });
      if (action === 'read') return reply({ ok: true, content: await lab.read(path) });
      if (action === 'write') {
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(c as Buffer);
        await lab.write(path, Buffer.concat(chunks).toString('utf8'));
        return reply({ ok: true });
      }
      if (action === 'promote') return reply(await lab.promote());
      if (action === 'leases') {
        // Not a model action: the controller's lease queue for this box, on stdin. Checked here
        // too, so a bad queue never reaches the supervisor.
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(c as Buffer);
        const text = Buffer.concat(chunks).toString('utf8');
        // The seed is checked by the supervisor, which knows it; the shape and puzzle here.
        const q = parseLeaseQueue(text, Number(values.puzzle ?? 71), String(JSON.parse(text)?.seed));
        const p = statePaths(root);
        mkdirSync(p.state, { recursive: true });
        writeAtomic(p.leases, `${JSON.stringify(q)}\n`);
        return reply({ ok: true, leases: q.leases.length });
      }
      if ((ACTIONS as readonly string[]).includes(action)) return reply(await lab.run(action as Action));
      return reply({ ok: false, output: `unknown action ${action}` });
    } catch (e) {
      return reply({ ok: false, output: redact((e as Error).message) });
    }
  }

  throw new Error('usage: runner.ts run --seed <seed> [--root dir] | runner.ts action <name> [path] [--root dir]');
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(redact(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  });
}
