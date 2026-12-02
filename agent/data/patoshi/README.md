<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# The Patoshi set

`heights.txt` lists the 21,953 Bitcoin blocks that Satoshi Watch watches: the blocks whose
coinbases carry the "Patoshi" pattern. Sergio Demian Lerner found the pattern in 2013
(<https://bitslog.com/2013/04/17/the-well-deserved-fortune-of-satoshi-nakamoto/>). The heights
here are Jameson Lopp's published list, copied one per line from the `$patoshiBlocks` array in
`findPatoshiMiningStreaks.php` at commit `45b9eb0f0d71dc7dd66c51fd3058943c1f6df0cb` of
<https://github.com/jlopp/bitcoin-utils>. It was retrieved on 29 Nov 2026 and is identical to
the copy on the repository's master branch. `source.json` records the URL, the commit, the upstream
file's SHA-256 and the SHA-256 of `heights.txt`.

The list is an attribution by pattern, not a proof of who mined these blocks.

`heights.txt` is Jameson Lopp's published list, reproduced with credit; it is not covered by this
repository's AGPL licence.

## Check it yourself

```sh
sha256sum heights.txt          # 33a74d805c95c368636c4a7334e3cff80d8624fd4b0182bde84eca9e4749465f
curl -sL -o /tmp/findPatoshiMiningStreaks.php https://raw.githubusercontent.com/jlopp/bitcoin-utils/45b9eb0f0d71dc7dd66c51fd3058943c1f6df0cb/findPatoshiMiningStreaks.php
sha256sum /tmp/findPatoshiMiningStreaks.php   # 0063a387a4e9b29769d56bf20b5990e3a0e02f6dc37aad15a997dd4bd556ec84
node ../../src/watch/dataset.ts --upstream /tmp/findPatoshiMiningStreaks.php
```

## What it says

| | |
|---|---|
| Blocks | 21,953 (heights 3 to 49,973) |
| Mined in 2009 | 19,581 (89.2%), heights below 32,490 |
| Mined in 2010 | 2,372 (10.8%), heights 32,490 to 49,973 |
| Coinbase value | 1,097,650 BTC at 50 BTC per block |

In every block the spot check below read, the coinbase pays one pay-to-pubkey output; the full snapshot
checks them all. These outputs are the watched coins.

## Not all of them are unspent

A spot check on 29 Nov 2026 (Esplora outspends, 18 blocks) found 11 coinbases already spent.
Block 9's coin went to Hal Finney in block 170 in January 2009, and the latest spend found was at
height 498,031 in December 2017. All 11 had been reported spent by a public audit, which counts
31 such blocks (1,550 BTC). The 7 blocks sampled at random were all unspent.

The exact figure comes from the full snapshot (`src/watch/snapshot.ts`). It records every coinbase
output and whether it has been spent. The watcher watches only the outputs the snapshot found
unspent.
