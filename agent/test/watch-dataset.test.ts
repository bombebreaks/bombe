// SPDX-License-Identifier: AGPL-3.0-only
// The Patoshi set in the repo: its recorded hash, and what it says against the site's copy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR, heightsFromUpstream, loadDataset, parseHeights } from '../src/watch/dataset.ts';

test('the dataset matches its provenance and the site: ~22,000 blocks, 2009-2010, ~1.1M BTC', () => {
  const { source, heights, stats } = loadDataset();
  assert.equal(source.upstream.commit, '45b9eb0f0d71dc7dd66c51fd3058943c1f6df0cb');
  assert.equal(heights.length, 21953);
  assert.deepEqual(stats, { count: 21953, first: 3, last: 49973, in2009: 19581, in2010: 2372, btc: 1_097_650 });
  // Block 9 is in the set: its coinbase is the one that paid Hal Finney in block 170.
  assert.ok(heights.includes(9));
});

test('a changed heights file is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-patoshi-'));
  cpSync(DATA_DIR, dir, { recursive: true });
  writeFileSync(join(dir, 'heights.txt'), '3\n4\n');
  assert.throws(() => loadDataset(dir), /SHA-256/);
});

test('parsers are strict', () => {
  assert.deepEqual(heightsFromUpstream('<?php\n$patoshiBlocks = array(3,4, 9);\n'), [3, 4, 9]);
  assert.throws(() => heightsFromUpstream('$other = array(1);'), /no \$patoshiBlocks/);
  assert.deepEqual(parseHeights('3\n9\n'), [3, 9]);
  assert.throws(() => parseHeights('3\n3\n'), /ascending/);
  assert.throws(() => parseHeights('3\nx\n'), /one number/);
  assert.throws(() => parseHeights('3'), /one number/);
});
