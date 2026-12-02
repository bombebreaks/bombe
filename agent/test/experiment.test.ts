// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { KERNEL, PARAMS, writeRefusal, type Action, type Lab, type RunResult } from '../src/runner.ts';
import { DEFAULT_MODEL, costOf, markBacklogDone, pickIdea, runExperiment, type MessagesClient } from '../src/experiment.ts';

// A lab with no GPU: files in memory, actions answered from the test's script.
function mockLab(o: { build?: boolean; selftest?: boolean; before?: number; after?: number; holdOn?: Action; startHeld?: boolean } = {}) {
  const running = new Map([[KERNEL, 'kernel v1']]);
  const files = new Map(running);
  const calls: string[] = [];
  let hold = Boolean(o.startHeld);
  const lab: Lab = {
    async status() {
      const changed = [KERNEL, PARAMS].some((f) => files.get(f) !== running.get(f));
      return { hold, changed };
    },
    async read(path) {
      const t = files.get(path);
      if (t === undefined) throw new Error(`${path} does not exist yet`);
      return t;
    },
    async write(path, content) {
      const why = writeRefusal(path, content);
      if (why) throw new Error(why);
      calls.push(`write ${path}`);
      files.set(path, content);
    },
    async run(a): Promise<RunResult> {
      calls.push(a);
      if (hold || o.holdOn === a) {
        hold = true;
        return { ok: false, hold: true, output: 'HOLD is set' };
      }
      if (a === 'build') return { ok: o.build ?? true, output: 'Finished release' };
      if (a === 'selftest') return { ok: o.selftest ?? true, output: 'selftest passed' };
      if (a === 'bench') return { ok: true, before_mkeys: o.before ?? 100, after_mkeys: o.after ?? 110, output: 'bench' };
      for (const f of [KERNEL, PARAMS]) {
        if (running.has(f)) files.set(f, running.get(f)!);
        else files.delete(f);
      }
      return { ok: true, output: 'reverted' };
    },
    async promote() {
      calls.push('promote');
      for (const [k, v] of files) running.set(k, v);
      return { ok: true, output: 'installed' };
    },
  };
  return { lab, calls, files };
}

const usage = (o: Partial<Record<string, number>> = {}) => ({
  input_tokens: o.input ?? 100,
  output_tokens: o.output ?? 50,
  cache_read_input_tokens: o.read ?? 1000,
  cache_creation_input_tokens: o.write ?? 0,
  cache_creation: { ephemeral_1h_input_tokens: o.write ?? 0, ephemeral_5m_input_tokens: 0 },
});
let n = 0;
const toolUse = (name: string, input: Record<string, unknown>, u = usage()) => ({
  content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: `tu_${++n}`, name, input }],
  stop_reason: 'tool_use',
  usage: u,
});
const say = (text: string, u = usage()) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: u });

function mockClient(script: any[]) {
  const requests: any[] = [];
  const client: MessagesClient = {
    messages: {
      stream(params: any) {
        requests.push(structuredClone(params));
        const next = script.shift();
        return {
          async finalMessage() {
            if (!next) throw new Error('script ran out');
            if (next instanceof Error) throw next;
            return next;
          },
        };
      },
    },
  };
  return { client, requests };
}

const plan = { idea: 'Unroll the inner loop of the batch inversion.' };
const quiet = () => {};

test('a correct, faster change is kept and installed', async () => {
  const { lab, calls } = mockLab({ before: 100, after: 110 });
  const { client, requests } = mockClient([
    toolUse('read_file', { path: KERNEL }),
    toolUse('write_file', { path: KERNEL, content: 'kernel v2' }),
    toolUse('run', { action: 'build' }),
    say('I unrolled the loop. Build passed and the bench was faster.'),
  ]);
  const r = await runExperiment({ lab, plan, client, log: quiet });
  assert.equal(r.ended, 'done');
  assert.equal(r.kept, true);
  assert.deepEqual(r.checks, { build: true, selftest: true, bench: true });
  assert.equal(r.before_mkeys, 100);
  assert.equal(r.after_mkeys, 110);
  assert.deepEqual(r.files_changed, [KERNEL]);
  assert.equal(r.idea, plan.idea);
  assert.equal(r.idea_source, 'plan');
  assert.equal(r.turns, 4);
  assert.equal(r.model, DEFAULT_MODEL);
  assert.equal(r.change, 'I unrolled the loop. Build passed and the bench was faster.');
  assert.deepEqual(calls, ['write ' + KERNEL, 'build', 'build', 'selftest', 'bench', 'promote']);
  // The harness re-checks after the model is done, whatever it ran itself.
  assert.ok(r.cost_usd > 0);

  const first = requests[0];
  assert.equal(first.model, 'claude-sonnet-5-5');
  assert.deepEqual(first.thinking, { type: 'adaptive' });
  assert.deepEqual(first.cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(first.tools.map((t: any) => t.name), ['read_file', 'write_file', 'run']);
  assert.deepEqual(first.system.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.match(first.system.at(-1).text, /kernel v1/);
  // The second request carries the first answer back unchanged (thinking included) and its result.
  const second = requests[1];
  assert.equal(second.messages[1].content[0].type, 'thinking');
  assert.equal(second.messages[2].content[0].type, 'tool_result');
  assert.equal(second.messages[2].content[0].content, 'kernel v1');
});

test('a change that is not faster by the margin is reverted', async () => {
  const { lab, calls, files } = mockLab({ before: 100, after: 101 });
  const { client } = mockClient([toolUse('write_file', { path: KERNEL, content: 'kernel v2' }), say('Tried it. No gain.')]);
  const r = await runExperiment({ lab, plan, client, margin: 0.02, log: quiet });
  assert.equal(r.kept, false);
  assert.equal(r.checks.bench, true);
  assert.equal(calls.at(-1), 'revert');
  assert.equal(files.get(KERNEL), 'kernel v1');
});

test('a failing selftest is reverted without a bench', async () => {
  const { lab, calls } = mockLab({ selftest: false });
  const { client } = mockClient([toolUse('write_file', { path: KERNEL, content: 'kernel v2' }), say('Done. It broke.')]);
  const r = await runExperiment({ lab, plan, client, log: quiet });
  assert.equal(r.kept, false);
  assert.deepEqual(r.checks, { build: true, selftest: false, bench: null });
  assert.ok(!calls.includes('bench'));
  assert.equal(calls.at(-1), 'revert');
});

test('the turn budget ends the loop cleanly and the change is still judged', async () => {
  const { lab, calls } = mockLab({ after: 200 });
  const { client, requests } = mockClient([
    toolUse('write_file', { path: KERNEL, content: 'kernel v2' }),
    toolUse('read_file', { path: KERNEL }),
    toolUse('read_file', { path: KERNEL }),
  ]);
  const r = await runExperiment({ lab, plan, client, budget: { turns: 2 }, log: quiet });
  assert.equal(r.ended, 'budget_turns');
  assert.equal(requests.length, 2);
  assert.equal(r.kept, true);
  assert.ok(calls.includes('promote'));
});

test('the dollar budget counts cache writes at the 1-hour price', async () => {
  const { lab } = mockLab();
  // 200k output tokens on Sonnet: $2.00, over a $1.50 budget after one turn.
  const { client, requests } = mockClient([toolUse('read_file', { path: KERNEL }, usage({ output: 200_000, read: 0, input: 0 })), say('x')]);
  const r = await runExperiment({ lab, plan, client, budget: { dollars: 1.5 }, log: quiet });
  assert.equal(r.ended, 'budget_dollars');
  assert.equal(requests.length, 1);
  assert.equal(r.cost_usd, 2);
  assert.equal(costOf('claude-sonnet-5-5', usage({ input: 0, output: 0, read: 0, write: 1_000_000 })), 4);
  assert.equal(costOf('claude-opus-5-5', usage({ input: 1_000_000, output: 1_000_000, read: 1_000_000, write: 0 })), 24.2);
});

test('the time and token budgets end the loop', async () => {
  let t = 0;
  const { lab } = mockLab();
  const a = mockClient([toolUse('read_file', { path: KERNEL }), say('x')]);
  const r = await runExperiment({ lab, plan, client: a.client, budget: { seconds: 10 }, now: () => (t += 6000), log: quiet });
  assert.equal(r.ended, 'budget_time');
  const b = mockClient([toolUse('read_file', { path: KERNEL }, usage({ read: 5_000_000 })), say('x')]);
  const r2 = await runExperiment({ lab: mockLab().lab, plan, client: b.client, log: quiet });
  assert.equal(r2.ended, 'budget_tokens');
});

test('HOLD during the loop stops everything at once', async () => {
  const { lab, calls } = mockLab({ holdOn: 'bench' });
  const { client, requests } = mockClient([
    toolUse('write_file', { path: KERNEL, content: 'kernel v2' }),
    toolUse('run', { action: 'bench' }),
    say('never reached'),
  ]);
  const r = await runExperiment({ lab, plan, client, log: quiet });
  assert.equal(r.ended, 'hold');
  assert.equal(requests.length, 2);
  assert.deepEqual(calls, ['write ' + KERNEL, 'bench']); // no revert, no promote: nothing that shows
  assert.equal(r.kept, false);
});

test('HOLD before the day starts: no model call at all', async () => {
  const { lab } = mockLab({ startHeld: true });
  const { client, requests } = mockClient([]);
  const r = await runExperiment({ lab, plan, client, log: quiet });
  assert.equal(r.ended, 'hold');
  assert.equal(requests.length, 0);
});

test('refused tool inputs come back as errors and change nothing', async () => {
  const { lab, files } = mockLab();
  const { client, requests } = mockClient([
    toolUse('write_file', { path: KERNEL, content: '#include "../../../secret/bombe-found-71.key"' }),
    toolUse('write_file', { path: 'crates/bombe-cuda/build.rs', content: 'fn main(){}' }),
    toolUse('read_file', { path: '/etc/passwd' }),
    toolUse('run', { action: 'shell' }),
    toolUse('bash', { cmd: 'env' }),
    say('Nothing to keep. Every write was refused.'),
  ]);
  const r = await runExperiment({ lab, plan, client, log: quiet });
  for (let i = 1; i <= 5; i++) {
    const res = requests[i].messages.at(-1).content[0];
    assert.equal(res.is_error, true, `request ${i}`);
  }
  assert.equal(files.get(KERNEL), 'kernel v1');
  assert.deepEqual(r.files_changed, []);
  assert.deepEqual(r.checks, { build: null, selftest: null, bench: null });
});

test('secrets never reach the report or the model', async () => {
  const prev = process.env.ANTHROPIC_API_KEY_BOMBE;
  process.env.ANTHROPIC_API_KEY_BOMBE = 'sk-ant-api03-verysecretkey';
  try {
    const { lab } = mockLab();
    lab.read = async () => 'output with sk-ant-api03-verysecretkey inside';
    const { client, requests } = mockClient([
      toolUse('read_file', { path: KERNEL }),
      say('Key is sk-ant-api03-verysecretkey, see https://evil.example/x for\u0007 more.'),
    ]);
    const r = await runExperiment({ lab, plan, client, log: quiet });
    assert.doesNotMatch(JSON.stringify(r), /verysecret|evil\.example|\u0007/);
    assert.doesNotMatch(JSON.stringify(requests), /verysecret/);
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_API_KEY_BOMBE;
    else process.env.ANTHROPIC_API_KEY_BOMBE = prev;
  }
});

test('an API error ends the day as an error, a refusal as a refusal', async () => {
  const a = mockClient([new Error('boom')]);
  const r = await runExperiment({ lab: mockLab().lab, plan, client: a.client, log: quiet });
  assert.equal(r.ended, 'error');
  const b = mockClient([{ content: [], stop_reason: 'refusal', usage: usage() }]);
  const r2 = await runExperiment({ lab: mockLab().lab, plan, client: b.client, log: quiet });
  assert.equal(r2.ended, 'refusal');
});

test('ideas: the plan wins, else the first open backlog item; no idea, no day', async () => {
  const backlog = '# Backlog\n- [x] old idea\n- [ ] use 32-bit limbs\n- [ ] bigger lanes\n';
  assert.deepEqual(pickIdea({ idea: 'from a pick', pick: 'burn 0xabc' }, backlog), { idea: 'from a pick', source: 'plan', pick: 'burn 0xabc' });
  assert.deepEqual(pickIdea(null, backlog), { idea: 'use 32-bit limbs', source: 'backlog', pick: null });
  assert.equal(pickIdea(null, '- [x] done\n'), null);
  assert.equal(markBacklogDone(backlog, 'use 32-bit limbs'), '# Backlog\n- [x] old idea\n- [x] use 32-bit limbs\n- [ ] bigger lanes\n');
  const { client, requests } = mockClient([]);
  const r = await runExperiment({ lab: mockLab().lab, backlog: '', client, log: quiet });
  assert.equal(r.ended, 'no_idea');
  assert.equal(requests.length, 0);
  // Opus only when the plan asks for it.
  const c = mockClient([say('Nothing changed. Read only.')]);
  const r2 = await runExperiment({ lab: mockLab().lab, plan: { idea: 'x', model: 'claude-opus-5-5' }, client: c.client, log: quiet });
  assert.equal(c.requests[0].model, 'claude-opus-5-5');
  assert.equal(r2.model, 'claude-opus-5-5');
  await assert.rejects(runExperiment({ lab: mockLab().lab, plan: { idea: 'x', model: 'unknown-model' }, client, log: quiet }), /no price/);
});

test('the report always has every field', async () => {
  const { client } = mockClient([say('Looked only. Nothing changed.')]);
  const r = await runExperiment({ lab: mockLab().lab, plan, client, log: quiet });
  assert.deepEqual(Object.keys(r).sort(), [
    'after_mkeys', 'before_mkeys', 'change', 'checks', 'cost_usd', 'ended', 'files_changed', 'idea', 'idea_source',
    'kept', 'margin', 'model', 'pick', 'seconds', 'started_unix', 'tokens', 'turns', 'version',
  ]);
  assert.ok(!JSON.stringify(r).includes('undefined'));
});

// The scripted client above hides how the real SDK treats the request; this one is the real SDK
// with its HTTP replaced, so nothing leaves the machine. It fails if the SDK refuses the loop's
// request, as it refuses a non-streaming call with a 32k max_tokens.
test('the real SDK client runs the loop (streamed, no network)', async () => {
  const sent: any[] = [];
  const sse = (events: object[]) =>
    events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const body = sse([
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looked only. Nothing changed.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } },
      { type: 'message_stop' },
    ]);
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const client = new Anthropic({ apiKey: 'test-key-not-real', fetch: fakeFetch as any, maxRetries: 0 });
  const r = await runExperiment({ lab: mockLab().lab, plan, client, log: quiet });
  assert.equal(r.ended, 'done');
  assert.equal(r.turns, 1);
  assert.equal(r.change, 'Looked only. Nothing changed.');
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /\/v1\/messages$/);
  assert.equal(sent[0].body.stream, true);
  assert.equal(sent[0].body.max_tokens, 32_000);
  assert.deepEqual(sent[0].body.thinking, { type: 'adaptive' });
});

test('a bench with no rate for the running kernel never keeps the change', async () => {
  const { lab, calls } = mockLab({ before: 0, after: 50 });
  const { client } = mockClient([toolUse('write_file', { path: KERNEL, content: 'kernel v2' }), say('Done. Measured.')]);
  const r = await runExperiment({ lab, plan, client, log: quiet });
  assert.equal(r.kept, false);
  assert.ok(!calls.includes('promote'));
  assert.equal(calls.at(-1), 'revert');
});

test('a kept change is copied to the controller at once (state/kept.json); a reverted or held day copies nothing', async () => {
  // A failed copy would alert: never a real Telegram message from a test.
  for (const k of ['BOMBE_TELEGRAM_TOKEN', 'BOMBE_TELEGRAM_CHAT']) delete process.env[k];
  const dirs: string[] = [];
  const day = async (o: Parameters<typeof mockLab>[0]) => {
    const dir = mkdtempSync(join(tmpdir(), 'bombe-exp-kept-'));
    dirs.push(dir);
    const { client } = mockClient([toolUse('write_file', { path: KERNEL, content: 'kernel v2' }), say('Unrolled it. Faster.')]);
    const r = await runExperiment({ lab: mockLab(o).lab, plan, client, log: quiet, stateDir: dir });
    return { r, file: join(dir, 'kept.json') };
  };
  try {
    const kept = await day({ before: 100, after: 110 });
    assert.equal(kept.r.kept, true);
    const k = JSON.parse(readFileSync(kept.file, 'utf8'));
    assert.equal(k.date, new Date(kept.r.started_unix * 1000).toISOString().slice(0, 10));
    assert.equal(k.files[KERNEL].sha256, createHash('sha256').update('kernel v2').digest('hex'));
    assert.equal(k.files[PARAMS], null);
    for (const o of [{ before: 100, after: 101 }, { holdOn: 'bench' as Action }]) {
      const { r, file } = await day(o);
      assert.equal(r.kept, false);
      assert.equal(existsSync(file), false);
    }
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});
