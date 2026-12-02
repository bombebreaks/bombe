// SPDX-License-Identifier: AGPL-3.0-only
//
// The controller's side of the GPU box, over SSH with a dedicated key (~/.ssh/bombe_gpu by
// default, never created here):
//   up    bring a fresh instance up: upload the engine source and the runner, install Rust and
//         Node if missing, build with --features cuda, run scripts/gpu-check.sh, start the runner
//   pull  copy the ledger and the HOLD flag back; run it every few minutes (cron or launchd),
//         because the box's disk dies with the instance
//   rent  rent one instance through Texel (or adopt the one the wallet already runs) and wait
//         for its SSH endpoint
// plus the experiment's lab reached over SSH (sshLab), state/main-box.json (where the main box
// is: `rent`, `up` and the keeper write it, and every command that reaches the box reads it) and
// state/kept.json (the latest kernel the experiment kept, laid over the engine on every upload).
//
// No secret goes to the box: the experiment's model calls run on the controller, and the box
// only ever runs the engine and runner.ts's fixed actions.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ACTIONS, EXIT_FOUND_OPEN, READABLE, WRITABLE, cleanEnv, exec, redact, setHold, writeRefusal,
  type Action, type Exec, type ExecResult, type Heartbeat, type Lab, type RunResult,
} from './runner.ts';
import { dailyCap, rentOrAdopt, sshEndpoint, texel, waitForSsh } from './texel.ts';
import type { DailyCap, Instance, SshEndpoint, Texel } from './texel.ts';

const here = dirname(fileURLToPath(import.meta.url));
/** The engine source a box is brought up from. */
export const ENGINE_DIR = resolve(here, '..', '..', 'engine');

export interface SshTarget {
  host: string;
  port?: number;
  user?: string;
  /** Private key path; ~ is expanded. */
  key: string;
  /** Instances come and go, so their host keys live apart from the owner's known_hosts. */
  knownHosts?: string;
}

const expand = (p: string) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
const KNOWN_HOSTS = '~/.ssh/bombe_known_hosts';

/** Quotes one word for a POSIX shell. */
export const q = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function sshArgs(t: SshTarget): string[] {
  return [
    '-i', expand(t.key),
    // The owner's ~/.ssh/config is not read: a `Host *` with ForwardAgent or a forward would hand
    // the rented box (Jupyter runs on it) a way back into this machine.
    '-F', '/dev/null',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${expand(t.knownHosts ?? KNOWN_HOSTS)}`,
    '-o', 'ServerAliveInterval=30',
    '-p', String(t.port ?? 22),
    `${t.user ?? 'root'}@${t.host}`,
  ];
}

// Remote commands start in the login's home; the toolchains provision installs live there too.
// /usr/local/cuda/bin: Texel's images put nvcc there, off a non-interactive shell's PATH, and
// without it gpu-check stops at "nvcc not found".
const REMOTE_ENV = 'export PATH="$HOME/bombe/node/bin:$HOME/.cargo/bin:/usr/local/cuda/bin:$PATH";';
const RUNNER = 'node bombe/agent/src/runner.ts';

export function ssh(t: SshTarget, command: string, o: { input?: string; timeoutMs?: number; exec?: Exec; stdoutCap?: number } = {}): Promise<ExecResult> {
  return (o.exec ?? exec)('ssh', [...sshArgs(t), `${REMOTE_ENV} ${command}`], { input: o.input, timeoutMs: o.timeoutMs ?? 120_000, env: cleanEnv(), stdoutCap: o.stdoutCap });
}

/** A fresh rental can get the endpoint of an instance that ended, with a new host key, and
 * accept-new refuses a changed key. The endpoint comes from Texel over HTTPS, so its old entry is
 * dropped before the first SSH call, and accept-new pins the new key. */
export async function forgetHostKey(e: SshEndpoint, run: Exec = exec): Promise<void> {
  // Exit 255 when the file does not exist yet: nothing to forget.
  await run('ssh-keygen', ['-R', e.port === 22 ? e.host : `[${e.host}]:${e.port}`, '-f', expand(KNOWN_HOSTS)], { timeoutMs: 30_000 });
}

// ---------------------------------------------------------------------------------------------
// The lab over SSH: the same Lab as runner.ts's localLab, every check done on both ends.

export function sshLab(t: SshTarget, o: { exec?: Exec } = {}): Lab {
  const call = async (args: string, input?: string): Promise<any> => {
    // The box enforces each action's own timeout; this one only catches a dead connection.
    const r = await ssh(t, `${RUNNER} action ${args} --root bombe`, { input, timeoutMs: 45 * 60_000, exec: o.exec });
    const last = r.stdout.trim().split('\n').pop() ?? '';
    try {
      return JSON.parse(last);
    } catch {
      throw new Error(`lab over ssh failed (exit ${r.code}): ${redact(r.out.slice(-500))}`);
    }
  };
  const must = (r: any) => {
    if (!r.ok) throw new Error(r.hold ? 'HOLD is set' : String(r.output));
    return r;
  };
  return {
    async status() {
      const r = must(await call('status'));
      return { hold: Boolean(r.hold), changed: Boolean(r.changed) };
    },
    async read(path) {
      if (!READABLE.includes(path)) throw new Error(`not readable; allowed: ${READABLE.join(', ')}`);
      return String(must(await call(`read ${q(path)}`)).content);
    },
    async write(path, content) {
      const why = writeRefusal(path, content);
      if (why) throw new Error(why);
      must(await call(`write ${q(path)}`, content));
    },
    async run(action: Action): Promise<RunResult> {
      if (!ACTIONS.includes(action)) throw new Error(`unknown action; allowed: ${ACTIONS.join(', ')}`);
      return call(action);
    },
    async promote() {
      return call('promote');
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Bring-up.

export interface ProvisionConfig {
  target: SshTarget;
  /** The public seed: the hash of the first Bitcoin block mined after the launch post. */
  seed: string;
  /** The puzzle the box searches (BOMBE_PUZZLE, as the controller reads its ledger); #71 when unset. */
  puzzle?: number;
  engineDir?: string;
  agentDir?: string;
  /** The controller's copy of the ledger: a new box resumes from it instead of from step 0. */
  ledger?: string;
  /** Pinned to the controller's own Node, so both ends run the same runtime. */
  nodeVersion?: string;
  /** The box's step leases (boost/leases.ts), on its disk before the runner starts, so it never
   * resumes on its own beside another box. */
  leaseQueue?: string;
  /** state/kept.json: its kernel goes over the uploaded source, so gpu-check builds and checks it. */
  kept?: string;
}

export interface Step {
  name: string;
  /** Run locally with sh -c (an upload: a local tar piped into ssh). */
  local?: string;
  /** Run on the box. */
  remote?: string;
  input?: string;
  timeoutMs: number;
}

export function provisionSteps(c: ProvisionConfig): Step[] {
  const engine = resolve(c.engineDir ?? ENGINE_DIR);
  const agent = resolve(c.agentDir ?? join(here, '..'));
  const node = c.nodeVersion ?? process.version;
  const sshCmd = ['ssh', ...sshArgs(c.target)].map(q).join(' ');
  // Source only: no build output, no key files, no env files.
  const exclude = ['target', '*.key', '*.key.*', '.env', '.env.*', '.git'].map((e) => `--exclude ${q(e)}`).join(' ');
  const ledger = c.ledger && existsSync(c.ledger) ? readFileSync(c.ledger, 'utf8') : undefined;
  const kept = keptOverlay(c.kept, engine);

  const steps: Step[] = [
    {
      name: 'layout',
      remote: 'mkdir -p bombe/engine bombe/bin bombe/state bombe/agent && mkdir -p -m 700 bombe/secret && chmod 700 bombe/secret',
      timeoutMs: 60_000,
    },
    {
      name: 'upload engine source',
      local: `COPYFILE_DISABLE=1 tar -czf - ${exclude} -C ${q(engine)} . | ${sshCmd} ${q('tar -xzf - -C bombe/engine')}`,
      timeoutMs: 10 * 60_000,
    },
    // Over the source, before gpu-check builds, selftests and benches it like any kernel.
    ...Object.entries(kept?.files ?? {}).map(([path, f]): Step => {
      const to = `bombe/engine/${path}`;
      return f === null
        ? { name: `kept kernel ${kept!.date}: remove ${path}`, remote: `rm -f ${q(to)}`, timeoutMs: 60_000 }
        : { name: `kept kernel ${kept!.date}: ${path}`, remote: `cat > ${q(`${to}.tmp`)} && mv ${q(`${to}.tmp`)} ${q(to)}`, input: f.content, timeoutMs: 60_000 };
    }),
    {
      name: 'upload runner',
      local: `COPYFILE_DISABLE=1 tar -czf - -C ${q(agent)} package.json src/runner.ts | ${sshCmd} ${q('tar -xzf - -C bombe/agent')}`,
      timeoutMs: 5 * 60_000,
    },
    {
      name: 'install Rust if missing',
      remote: "command -v cargo >/dev/null || curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal",
      timeoutMs: 15 * 60_000,
    },
    {
      name: `install Node ${node} if missing`,
      // Checked against nodejs.org's published SHA-256 list before it is unpacked.
      remote: [
        `if ! node --version 2>/dev/null | grep -qx ${q(node)}; then`,
        `V=${q(node)}; A=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/'); F="node-$V-linux-$A.tar.xz";`,
        'cd /tmp && curl -fsSLO "https://nodejs.org/dist/$V/$F"',
        '&& curl -fsSL "https://nodejs.org/dist/$V/SHASUMS256.txt" | grep "  $F$" | sha256sum -c -',
        '&& rm -rf "$HOME/bombe/node" && mkdir -p "$HOME/bombe/node"',
        '&& tar -xJf "$F" -C "$HOME/bombe/node" --strip-components=1 && rm -f "$F";',
        'fi',
      ].join(' '),
      timeoutMs: 15 * 60_000,
    },
    {
      // Builds with --features cuda, selftests against the CPU, benches 60 s on #71's real
      // target: a match there exits 42 like a search would.
      name: 'build and gpu-check',
      remote: 'cd bombe/engine && scripts/gpu-check.sh',
      timeoutMs: 60 * 60_000,
    },
    {
      name: 'install binary and lab copy',
      remote: 'cd bombe && cp engine/target/release/bombe bin/bombe.next && mv bin/bombe.next bin/bombe && rm -rf lab && cp -a engine lab',
      timeoutMs: 10 * 60_000,
    },
  ];
  if (ledger !== undefined) {
    steps.push({
      name: 'restore the ledger',
      // Never over a ledger the box already has.
      remote: 'test -s bombe/state/ledger.jsonl || { cat > bombe/state/ledger.jsonl.tmp && mv bombe/state/ledger.jsonl.tmp bombe/state/ledger.jsonl; }',
      input: ledger,
      timeoutMs: 5 * 60_000,
    });
  }
  if (c.leaseQueue !== undefined) {
    steps.push({
      name: 'write the lease queue',
      remote: 'cat > bombe/state/leases.json.tmp && mv bombe/state/leases.json.tmp bombe/state/leases.json',
      input: c.leaseQueue,
      timeoutMs: 60_000,
    });
  }
  steps.push({
    name: 'start the runner',
    remote: [
      'cd bombe && if test -f state/runner.pid && kill -0 "$(cat state/runner.pid)" 2>/dev/null; then echo "runner already running";',
      `else nohup setsid node agent/src/runner.ts run --root "$HOME/bombe" --seed ${q(c.seed)} --puzzle ${puzzleOf(c.puzzle)} >> state/runner.log 2>&1 < /dev/null & fi`,
    ].join(' '),
    timeoutMs: 60_000,
  });
  return steps;
}

/** A puzzle number the box can be told: a whole number of the table, #71 by default. */
export function puzzleOf(n: number | undefined): number {
  const v = n ?? 71;
  if (!Number.isInteger(v) || v < 1 || v > 160) throw new Error(`puzzle ${v} is not one of #1..#160`);
  return v;
}

export async function provision(c: ProvisionConfig, o: { exec?: Exec; log?: (l: string) => void; stateDir?: string } = {}): Promise<void> {
  const run = o.exec ?? exec;
  const log = o.log ?? console.log;
  for (const s of provisionSteps(c)) {
    log(`== ${s.name}`);
    const r = s.local
      ? await run('sh', ['-c', s.local], { timeoutMs: s.timeoutMs, env: { ...cleanEnv(), COPYFILE_DISABLE: '1' } })
      : await ssh(c.target, s.remote!, { input: s.input, timeoutMs: s.timeoutMs, exec: run });
    if (r.code === EXIT_FOUND_OPEN) {
      // Only gpu-check's bench can get here. The key is in a 0600 file on the box; say nothing
      // more, start nothing.
      if (o.stateDir) setHold(o.stateDir);
      throw new Error('HOLD: the engine exited 42 during bring-up. Do not terminate the instance.');
    }
    if (r.code !== 0) throw new Error(`${s.name} failed (exit ${r.code}${r.timedOut ? ', timed out' : ''}):\n${redact(r.out.slice(-3000))}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Pull.

/** Merges the box's ledger into the controller's copy. The ledger is append-only, so the box's
 * copy must extend ours; a torn last line (the box was mid-append) waits for the next pull. */
export function mergeLedger(local: string, remote: string): { text: string; added: number; conflict: boolean } {
  const complete = remote.slice(0, remote.lastIndexOf('\n') + 1);
  if (complete.startsWith(local)) {
    const added = complete.slice(local.length).split('\n').filter((l) => l.trim()).length;
    return { text: complete, added, conflict: false };
  }
  // A shorter box ledger (a new box before its restore) leaves ours alone.
  if (local.startsWith(complete)) return { text: local, added: 0, conflict: false };
  return { text: local, added: 0, conflict: true };
}

export interface PullResult {
  hold: boolean;
  heartbeat: Heartbeat | null;
  added: number;
  conflict: boolean;
}

export async function pull(t: SshTarget, stateDir: string, o: { exec?: Exec } = {}): Promise<PullResult> {
  mkdirSync(stateDir, { recursive: true });
  // Known limit: the whole ledger on every pull, kept up to 256 MiB (about 200,000 blocks; exec's
  // default 8 MiB is three weeks of a 5090, and a copy cut there would add nothing). Past that,
  // fetch only the bytes after the local copy's length.
  const r = await ssh(t, 'cat bombe/state/ledger.jsonl 2>/dev/null; true', { exec: o.exec, timeoutMs: 5 * 60_000, stdoutCap: 256 * 1024 * 1024 });
  if (r.code !== 0) throw new Error(`pull ledger failed (exit ${r.code}): ${redact(r.out.slice(-500))}`);
  const path = join(stateDir, 'ledger.jsonl');
  const local = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const m = mergeLedger(local, r.stdout);
  if (m.conflict) {
    // Kept beside ours for a person to look at; neither copy is overwritten.
    writeFileSync(join(stateDir, `ledger.conflict-${Math.floor(Date.now() / 1000)}.jsonl`), r.stdout);
  } else if (m.added > 0) {
    writeFileSync(`${path}.tmp`, m.text);
    renameSync(`${path}.tmp`, path);
  }
  const s = await ssh(t, `${RUNNER} action status --root bombe`, { exec: o.exec });
  let status: { ok?: boolean; hold?: boolean; heartbeat?: Heartbeat | null };
  try {
    status = JSON.parse(s.stdout.trim().split('\n').pop() ?? '');
  } catch {
    throw new Error(`pull status failed (exit ${s.code}): ${redact(s.out.slice(-500))}`);
  }
  if (status.hold) setHold(stateDir);
  // For the site's "GPU online" (status/status.ts reads only its time).
  if (status.heartbeat) {
    writeFileSync(join(stateDir, 'heartbeat.json.tmp'), JSON.stringify(status.heartbeat));
    renameSync(join(stateDir, 'heartbeat.json.tmp'), join(stateDir, 'heartbeat.json'));
  }
  return { hold: Boolean(status.hold), heartbeat: status.heartbeat ?? null, added: m.added, conflict: m.conflict };
}

export const writeAtomic = (path: string, data: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
};

// ---------------------------------------------------------------------------------------------
// Where the main box is: state/main-box.json. A replacement has a new host and port, so nothing
// that reaches the box pins them: the pull, daily.ts, the experiment and the boost read this file
// whenever no host is given to them.

export interface MainBox {
  /** Null when the box was brought up by hand with `up` alone. */
  instance: string | null;
  gpu: string | null;
  host: string;
  port: number;
  user: string;
  /** Unix seconds: when it became the main box. */
  since: number;
}

export const mainBoxFile = (stateDir: string) => join(stateDir, 'main-box.json');

/** The endpoint file, or null when there is none or it is not a plain user, host and port (these
 * go onto an ssh command line, as texel.ts takes them from Texel). The keeper writes it again
 * from Texel's answer. */
export function readMainBox(stateDir: string): MainBox | null {
  try {
    const b = JSON.parse(readFileSync(mainBoxFile(stateDir), 'utf8'));
    const e = sshEndpoint({ id: 'main-box.json', ssh: b } as unknown as Instance);
    if (!e) return null;
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    return { instance: str(b.instance), gpu: str(b.gpu), ...e, since: Number.isSafeInteger(b.since) ? b.since : 0 };
  } catch {
    return null;
  }
}

/** Points the endpoint file at a box, unless it points there already. An `instance` of null (a
 * box brought up by hand) keeps what the file says about the same endpoint. */
export function setMainBox(stateDir: string, b: Omit<MainBox, 'since'>, now = Math.floor(Date.now() / 1000)): void {
  const old = readMainBox(stateDir);
  const same = old && old.host === b.host && old.port === b.port && old.user === b.user && (b.instance === null || old.instance === b.instance);
  if (!same) writeAtomic(mainBoxFile(stateDir), `${JSON.stringify({ ...b, since: now })}\n`);
}

/** The main box to reach: a host given to the command (env or --host, with its own port and user)
 * wins; then the endpoint file; else null. */
export function mainTarget(stateDir: string, host?: string, port?: string | number, user?: string): SshEndpoint | null {
  if (host) return { host, port: Number(port ?? 22), user: user ?? 'root' };
  const b = readMainBox(stateDir);
  return b && { host: b.host, port: b.port, user: b.user };
}

// ---------------------------------------------------------------------------------------------
// The kept kernel: state/kept.json. A kernel the experiment keeps is promoted on the box only, and
// that disk goes with the instance, so the controller keeps a copy that every upload lays over
// the engine source (the source itself is never changed).

export interface Kept {
  format: 'bombe/kept/v1';
  /** The experiment's day. */
  date: string;
  /** sha256 of the source's writable files when it was saved: a later change to the source by
   * hand wins over this kernel. */
  source: Record<string, string | null>;
  /** null: the file is absent from the kept kernel. */
  files: Record<string, { sha256: string; content: string } | null>;
}

export const keptFile = (stateDir: string) => join(stateDir, 'kept.json');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** sha256 of each writable kernel file of an engine source (null: absent). */
export function sourceHashes(engineDir: string): Record<string, string | null> {
  return Object.fromEntries(WRITABLE.map((f) => {
    const p = join(engineDir, f);
    return [f, existsSync(p) ? sha256(readFileSync(p, 'utf8')) : null];
  }));
}

/** The kept kernel to lay over the source, or null: none was kept, or the source's kernel files
 * changed since it was. Throws on a file that is not a kept kernel, names a file the experiment
 * cannot write, or does not match its own hashes. */
export function keptOverlay(file: string | undefined, engineDir: string): Kept | null {
  if (!file || !existsSync(file)) return null;
  const k = JSON.parse(readFileSync(file, 'utf8')) as Kept;
  if (k?.format !== 'bombe/kept/v1' || typeof k.date !== 'string' || !k.source || !k.files || typeof k.files !== 'object') throw new Error(`${file} is not a kept kernel`);
  for (const [path, f] of Object.entries(k.files)) {
    if (!WRITABLE.includes(path)) throw new Error(`${file}: ${path} is not a kernel file`);
    if (f !== null && (typeof f?.content !== 'string' || sha256(f.content) !== f.sha256)) throw new Error(`${file}: ${path} does not match its sha256`);
  }
  // Known limit: compares the source at save time, so a hand change made while an older box ran
  // and before the save is still laid over; record the box's own source at bring-up if that
  // happens.
  const now = sourceHashes(engineDir);
  if (!WRITABLE.every((p) => (k.source[p] ?? null) === now[p])) return null;
  for (const [path, f] of Object.entries(k.files)) {
    const no = f && keptRefusal(path, f.content, engineDir);
    if (no) throw new Error(`${file}: ${path} is refused: ${no}`);
  }
  return k;
}

/** A kept file came back from the box, where a shell (its Jupyter token opens one) could have
 * changed it, and every later bring-up compiles and runs it as host C++ (host_check): it must
 * pass the experiment's own write rules, unless it is the source's file as it is. */
function keptRefusal(path: string, content: string, engineDir: string): string | null {
  const p = join(engineDir, path);
  if (existsSync(p) && readFileSync(p, 'utf8') === content) return null;
  return writeRefusal(path, content);
}

/** Right after a promote the lab's copy is the kernel the search runs: read back, it goes to
 * state/kept.json in one atomic write. */
export async function saveKept(lab: Lab, stateDir: string, date: string, engineDir = ENGINE_DIR): Promise<Kept> {
  const files: Kept['files'] = {};
  for (const f of WRITABLE) {
    let content: string | null = null;
    try {
      content = await lab.read(f);
    } catch (e) {
      // The runner's word for a file the lab does not have; anything else is a failed read.
      if (!/does not exist yet/.test((e as Error).message)) throw e;
    }
    const no = content !== null && keptRefusal(f, content, engineDir);
    if (no) throw new Error(`the lab's ${f} is refused: ${no}`);
    files[f] = content === null ? null : { sha256: sha256(content), content };
  }
  const k: Kept = { format: 'bombe/kept/v1', date, source: sourceHashes(engineDir), files };
  writeAtomic(keptFile(stateDir), `${JSON.stringify(k, null, 1)}\n`);
  return k;
}

/** Which kernel a box brought up now starts on, in words. */
export function kernelNote(stateDir: string, engineDir = ENGINE_DIR): string {
  const k = keptOverlay(keptFile(stateDir), engineDir);
  if (k) return `the kernel kept ${k.date}`;
  return existsSync(keptFile(stateDir)) ? "the engine source's kernel (it changed since the kept one was saved)" : "the engine source's kernel";
}

// ---------------------------------------------------------------------------------------------
// Rent.

/** The main box on TEXEL_KEY's wallet, once it runs with SSH: rented, or adopted when the wallet
 * already runs one (a second `rent` must not rent twice), and refused when a day of it would not
 * fit in the key's daily spend cap (TEXEL_DAILY_CAP) with an hour to spare. */
export async function rent(t: Texel, o: { gpu: string; cap: DailyCap; publicKey: string }) {
  const r = await rentOrAdopt(t, o);
  const e = await waitForSsh(t, r.instance.id);
  return { instance: r.instance.id, adopted: r.adopted, gpu: r.instance.gpu, ...e };
}

// ---------------------------------------------------------------------------------------------
// CLI

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      user: { type: 'string' },
      // The same key and state dir as daily.ts, the experiment, the boost and the keeper.
      key: { type: 'string', default: process.env.BOMBE_SSH_KEY ?? '~/.ssh/bombe_gpu' },
      seed: { type: 'string' },
      state: { type: 'string', default: process.env.BOMBE_STATE_DIR ?? join(here, '..', 'state') },
      gpu: { type: 'string' },
    },
  });
  const target = (): SshTarget => {
    const t = mainTarget(values.state!, values.host, values.port, values.user);
    if (!t) throw new Error('--host is required (or state/main-box.json, which rent, up and the keeper write)');
    return { ...t, key: values.key! };
  };
  const cmd = positionals[0];
  if (cmd === 'pull') {
    const r = await pull(target(), values.state!);
    console.log(JSON.stringify({ hold: r.hold, added: r.added, conflict: r.conflict, state: r.heartbeat?.state ?? null }));
    return;
  }
  if (cmd === 'up') {
    const seed = values.seed ?? process.env.BOMBE_SEED;
    if (!seed) throw new Error('--seed is required');
    // Once a boost has run, the boxes share the order: a box resuming alone could overlap.
    if (existsSync(join(values.state!, 'boost', 'book.json'))) throw new Error('step leases are on: bring the box up with node src/boost/boost.ts up-main');
    const t = target();
    const kernel = kernelNote(values.state!);
    await provision({ target: t, seed, puzzle: Number(process.env.BOMBE_PUZZLE ?? 71), ledger: join(values.state!, 'ledger.jsonl'), kept: keptFile(values.state!) }, { stateDir: values.state });
    // The box brought up by hand is the main box: what follows the endpoint file goes there.
    setMainBox(values.state!, { instance: null, gpu: null, host: t.host, port: t.port!, user: t.user! });
    console.log(`runner started on ${kernel}`);
    return;
  }
  if (cmd === 'rent') {
    if (!values.gpu) throw new Error('--gpu is required (an id from GET /gpus)');
    const publicKey = readFileSync(`${expand(values.key!)}.pub`, 'utf8');
    const r = await rent(texel(), { gpu: values.gpu, cap: dailyCap(process.env.TEXEL_DAILY_CAP, 'TEXEL_DAILY_CAP'), publicKey });
    if (!r.adopted) await forgetHostKey(r);
    setMainBox(values.state!, { instance: r.instance, gpu: r.gpu, host: r.host, port: r.port, user: r.user });
    console.log(JSON.stringify(r));
    return;
  }
  throw new Error('usage: provision.ts pull|up|rent [--host <h> --port p --user u] [--key ~/.ssh/bombe_gpu] [--seed s] [--state dir] [--gpu id]');
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(redact(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  });
}
