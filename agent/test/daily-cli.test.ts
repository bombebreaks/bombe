// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('daily.ts CLI: a held run prints and exits 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-cli-'));
  try {
    writeFileSync(join(dir, 'HOLD'), '');
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, BOMBE_STATE_DIR: dir, BOMBE_OUT_DIR: join(dir, 'out'), BOMBE_PUBLIC_DIR: join(dir, 'public') };
    // A past day: without --day, a run between 00:00 and 00:10 UTC is refused as "has not ended yet".
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'daily.ts'), '--no-pull', '--day', '2026-01-01'], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /HOLD is set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
