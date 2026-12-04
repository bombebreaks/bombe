<div align="center">

![Bombe: the >_ mark and the name beside a tower of teal slats](docs/hero.jpg)

# Bombe

Brute-forcing Bitcoin puzzle #71 in the open.

[Site](https://bombebreaks.com) · [Daily posts on X](https://x.com/bombebreaks) · [Check a day's log](https://bombebreaks.com/#verify)

[![CI](https://github.com/bombebreaks/bombe/actions/workflows/ci.yml/badge.svg)](https://github.com/bombebreaks/bombe/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/bombebreaks/bombe/badge)](https://scorecard.dev/viewer/?uri=github.com/bombebreaks/bombe)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

</div>

## What it is

Bombe is an open-source AI agent that brute-forces the private key of Bitcoin puzzle #71 and
publishes a log of each day's work that anyone can check.

Puzzle #71 is one address of the Bitcoin puzzle transaction, a public challenge set in January
2015 whose creator later raised the prizes. The address,
[`1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU`](https://mempool.space/address/1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU),
holds about 7.1 BTC, and its private key is one of 2^70 possible numbers. Whoever finds the key
first can move the coins.

- **One RTX 5090** searches #71's keys around the clock, in a block order fixed by a public seed:
  the hash of the first Bitcoin block mined after our post that Bombe is live.
- **Once a day** a language model gets one try at making the GPU kernel faster, with three fixed
  tools and a capped budget. The harness, not the model, decides: it keeps the change only if the
  new kernel builds, passes the GPU selftest and runs at least 2% faster
  ([the experiment](agent/README.md#the-experiment)). A burn can pick a study day with no kernel
  change instead.
- **Each UTC day** closes into a log whose SHA-256 is posted on Robinhood Chain, so a log cannot
  be changed after the fact.
- **Holders burn $BOMBE** to pick the agent's next move from a fixed menu (a day
  on another target or an experiment); the search stays on #71, and a burn never buys GPU time.
- **Satoshi Watch** reads every new Bitcoin block and raises an alarm if a coin mined in one of
  the 21,953 blocks attributed to Satoshi by the "Patoshi" pattern moves. It only reads.

## Status

- **From the launch:** the search on #71 with one RTX 5090, Satoshi Watch, and one day log with
  its receipt on Robinhood Chain for every UTC day. The first log covers the launch day and is
  posted after the first UTC midnight.
- **From 4 Dec 2026:** burns through `BombePicks`.
- **Soon after the launch:** the boost.

| On Robinhood Chain (chain id 4663) | Address |
|---|---|
| $BOMBE | [`0x3485A0B97069B9Bfc0FB1C2D61caf6b96Fe721e9`](https://robinhoodchain.blockscout.com/token/0x3485A0B97069B9Bfc0FB1C2D61caf6b96Fe721e9) |
| `BombeReceipts` | [`0xd97f458EE679B6e238Ed1008cd1bCfA341d2Ef50`](https://robinhoodchain.blockscout.com/address/0xd97f458EE679B6e238Ed1008cd1bCfA341d2Ef50) |
| `BombePicks` | [`0x27904ba285822B35a160f7E149c0AAeCfA886757`](https://robinhoodchain.blockscout.com/address/0x27904ba285822B35a160f7E149c0AAeCfA886757) |

These are Bombe's only contracts. The checker and the site read the same addresses from
[`agent/src/deployed.json`](agent/src/deployed.json).

## The odds

**The odds are small, and nobody can promise a solve.** Puzzle #71 has no public key on chain, so
the only way in is to try its 2^70 keys. At about 6 billion keys a second, one RTX 5090 tries
about one 2.3-millionth of them a day, so each day has about a 1 in 2.3 million chance of finding
the key. Trying them all would take about 6,300 years; finding the key takes half that on average.

Others race for the same puzzles. Bombe is not affiliated with the creator of the Bitcoin puzzle
transaction, and nothing here is financial advice.

The measurements behind these numbers are in the engine's [Numbers](engine/README.md#numbers)
section.

If Bombe finds the key, it stays in one file on the GPU machine and the search stops. The coins are
swept by hand through a private submission to a miner, not the public mempool, where bots took the
prizes of #66 and #69 ([why](engine/README.md#a-found-key)). The find is posted only after the
sweep confirms.

## How it fits together

- [`engine/`](engine): Rust. The `bombe` command and the search: its own secp256k1 arithmetic
  (checked against the `k256` crate), the seeded block order, shares, the ledger and the CUDA
  kernel. The key of an open puzzle, if found, goes to one new file with mode 0600 and nowhere
  else.
- [`agent/`](agent): TypeScript, run directly by Node. Keeps the search running on the GPU, runs
  the daily kernel experiment, closes each UTC day into a log and posts its receipt. It also holds
  the public checker ([`src/verify.ts`](agent/src/verify.ts)), the burn tally, Satoshi Watch, and
  the boost: a second GPU for 24 hours when the 24-hour trading volume of $BOMBE passes $10,000.
- [`contracts/`](contracts): Solidity. `BombeReceipts` keeps one receipt per UTC day, and
  `BombePicks` turns $BOMBE burns into picks without ever holding a token. Neither holds funds or
  can be upgraded.
- [`site/`](site): the website. Its "Check a day's log" panel runs the agent's checker in your
  browser.

The engine appends one ledger line per finished block of 2^40 keys. The agent turns a UTC day of
those lines into a canonical JSON log (sorted keys, no whitespace) and posts the log's SHA-256, the
keys checked and the shares found to `BombeReceipts`. The checker recomputes all of it from the
published file.

```mermaid
flowchart TB
    engine["engine<br/>bombe search"] -->|"one ledger line per block"| agent["agent<br/>closes each UTC day"]
    picks["BombePicks<br/>$BOMBE burns"] -->|"burns"| agent
    agent -->|"canonical JSON"| log["day log<br/>published file"]
    agent -->|"SHA-256, keys checked, shares"| receipts["BombeReceipts<br/>Robinhood Chain"]
    log --> checker["checker<br/>verify.ts or the site panel"]
    receipts --> checker
    picks -->|"burns of the day"| checker
```

## Check the work yourself

The quickest check needs no install: [Check a day's log](https://bombebreaks.com/#verify) on the
site runs the same checker in your browser. It hashes a day's log, compares the hash with that
day's receipt on Robinhood Chain and re-checks every share. The rest of this section explains
those checks and how to run them from a clone.

For #71, every key whose hash160 starts with 36 zero bits is kept as a share: about 16 for each
block of 2^40 keys. A share is not the puzzle key and is safe to publish. Finding one costs 2^36
hashes on average, so shares make claiming work that was not done expensive, though they cannot
prove that every key of a block was tried.

### The seed

The order in which #71's 2^30 blocks are searched comes from one public seed: the hash of the first
Bitcoin block mined after [our post that Bombe is live](https://x.com/bombebreaks/status/2128514142076317848). The time is read from the
blocks themselves: the seed block is the first block above the chain tip at the moment of the post
whose header time is later than the post's (normally the very next block). Nobody, including us,
could know that hash in advance, so nobody could steer which part of #71 is searched first. The seed
string is that block hash exactly as block explorers print it: 64 lowercase hex digits, no `0x`.
Every ledger line and day log carries it in `seed`, and anyone can recompute the whole order from it
([`order.rs`](engine/crates/bombe-search/src/order.rs)).

Seed: block 978637, `00000000000000000001be182021a114852e4ba306a6e610315deba036ea97ed`.

### Check the test log

The repository carries [one test log](site/public/logs/test-rtx5090-2026-11-30.json): a full block
of 2^40 keys from the solved puzzle #42, run on an RTX 5090 exactly as the search runs the blocks
of #71. It was never posted on chain, so it is checked offline. From a clone of this repository,
with Node 25:

```sh
cd agent
npm ci
node src/verify.ts --offline ../site/public/logs/test-rtx5090-2026-11-30.json
```

It prints:

```text
sha256 4cb60a0b6db081818959295bd38ffd278b0f90f9a773e70c29f0424ca2c61969
OK 2026-11-30: 1 blocks, 1099511627776 keys, 10 shares checked (receipt not checked)
```

The checker does not use the engine. It hashes the file, recomputes which block each step covers
from the seed the log carries (the test log uses the development seed `bombe-v1`), and re-checks that every share lies in its block and that its hash160
starts with the required zero bits. A log that fails prints `FAIL` lines and exits with code 1.

### Check a published day log

For a published day log, leave out `--offline`: the checker also reads that day's receipt from
Robinhood Chain and compares the hash, and it reads `BombePicks` to check that the log
lists every burn of its day. It reads the contract addresses from
[`agent/src/deployed.json`](agent/src/deployed.json) (`--contract` overrides the receipts
address). Because the log is canonical JSON, `sha256sum` on the file alone gives the hash the
receipt holds. The engine re-checks a raw ledger with `bombe verify-shares <ledger>`.

Published logs are at `https://status.bombebreaks.com/days/day-YYYY-MM-DD.json`, with their
`.sha256` beside them:

```sh
curl -fsSO https://status.bombebreaks.com/days/day-YYYY-MM-DD.json
cd agent && npm ci
node src/verify.ts ../day-YYYY-MM-DD.json
```

## Build and test

Prerequisites:

- Rust 1.88 or newer, for the engine.
- Node 25 or newer, for the agent and the site. The agent's TypeScript runs as it is, with no build
  step.
- Foundry 1.8 with solc 0.8.30, for the contracts. The agent's two end-to-end tests use its `forge`
  and `anvil` too, and are skipped without them.
- For the GPU path only: an NVIDIA GPU, CUDA 11.8 or newer with nvcc, and a C++ compiler.

From the root of the repository:

```sh
# engine
cd engine
cargo build --release
cargo test
./target/release/bombe selftest --backend cpu   # finds the keys of solved puzzles #1..#24

# agent
cd ../agent
npm ci
node --test

# contracts
cd ../contracts
forge build
forge test

# site
cd ../site
npm ci
npm run build                                   # type-checks, then builds into dist/
```

On a GPU host, `cargo build --release --features cuda` builds the CUDA backend, and
[`engine/scripts/gpu-check.sh`](engine/scripts/gpu-check.sh) runs every GPU check in order: the
toolchain, the kernel's code on the host CPU, the build, the GPU selftest and a 60-second
benchmark.

The site takes its live status from `VITE_STATUS_URL` at build time; without it, the site shows
its pre-launch text. `npm run dev` serves it locally.

Prebuilt `bombe` binaries for Linux and macOS, with the CPU backend, are on the
[releases page](https://github.com/bombebreaks/bombe/releases). Each archive is listed in the
release's `SHA256SUMS`, and GitHub attests how it was built:
`gh attestation verify <archive> --repo bombebreaks/bombe`. With one, `bombe verify-shares <ledger>`
re-checks a ledger without a Rust toolchain.

## Run your own

- [`agent/README.md`](agent/README.md) covers running the whole loop: renting and bringing up the
  GPU, the keys the agent reads from the environment (never from a file in this repository), the
  cron lines that pull the ledger and close each day, the experiment's rules and budget, Satoshi
  Watch, and what happens on a find.
- [`contracts/README.md`](contracts/README.md) covers deploying the two contracts.
- [`engine/README.md`](engine/README.md) covers the `bombe` commands, how the search is organised
  and the measured speeds.

## Contributing

Fixes, tests, clearer docs and faster GPU kernels are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md)
lists the checks a pull request must pass and how a faster kernel is measured.

## Security

Report a vulnerability privately: open a
[GitHub security advisory](https://github.com/bombebreaks/bombe/security/advisories/new) on this
repository instead of a public issue. You can also email <hello@bombebreaks.com>.
[`SECURITY.md`](SECURITY.md) has the full policy.

## License

The code is licensed under the GNU Affero General Public License, version 3 only (AGPL-3.0-only);
the full text is in [`LICENSE`](LICENSE). The Bombe name and the `>_` mark are not licensed.

- The fonts in [`site/public/fonts`](site/public/fonts), Sora and Chivo Mono, are under the SIL
  Open Font License 1.1. Their license texts sit beside them.
- The Patoshi block list, [`agent/data/patoshi/heights.txt`](agent/data/patoshi/heights.txt), is
  Jameson Lopp's published list from <https://github.com/jlopp/bitcoin-utils>, pinned to one
  commit. Sergio Demian Lerner found the Patoshi pattern in 2013.
  [`agent/data/patoshi/README.md`](agent/data/patoshi/README.md) gives the sources and how to
  check the copy.
