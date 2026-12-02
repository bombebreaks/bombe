# Bombe engine

The search engine behind Bombe: a brute-force search for the private keys of the Bitcoin puzzle
transaction, built to run on one GPU around the clock and to leave a record of its work that
anyone can check.

Puzzle *n* hides a private key in the range [2^(n-1), 2^n). Its address carries no public key on
chain, so the only way in is to try keys: for each key *k*, compute the compressed public key
*k*·G, hash it (RIPEMD-160 of SHA-256) and compare the result with the hash inside the address.
The lowest open puzzle, #71, has 2^70 keys to try.

## What is in here

| Crate | What it does |
|---|---|
| `bombe-core` | Our own secp256k1 field and point arithmetic, hash160, P2PKH address decoding, the puzzle table. It is the bit-exact reference the GPU kernel is checked against, and it is itself checked against the `k256` crate. |
| `bombe-search` | Blocks, the block order, the group algorithm (CPU backend), shares, the ledger, the selftest and the CPU-vs-backend cross-check. |
| `bombe-cuda` | The CUDA backend (feature `cuda`, needs nvcc). Without the feature it builds empty and reports "not available". |
| `bombe-cli` | The `bombe` command. |

## Build and test

Rust 1.88 or newer.

```sh
cargo build --release
cargo test
./target/release/bombe selftest --backend cpu   # finds the keys of solved puzzles #1..#24
```

On a GPU host: `cargo build --release --features cuda`. It needs CUDA 11.8+, nvcc and a C++
compiler; `scripts/gpu-check.sh` runs every check.

## Commands

```text
bombe puzzle <n>                         address, hash160, range, status, balance
bombe search --puzzle <n> [--backend cpu|cuda] [--seed <s>] [--blocks <count>] [--ledger <file>]
             [--from-step <S> --steps <N>] [--found-file <path>]
bombe verify-shares <ledger>             re-check every block and share in a ledger
bombe selftest [--backend cpu|cuda]      CPU: #1..#24; CUDA: planted keys, #30..#40, CPU cross-checks
bombe bench [--backend cuda] [--seconds 60] [--found-file <path>]
```

`--table <file>` loads a newer snapshot of the puzzle table; the binary carries one
(`data/puzzles.json`). `--threads <n>` sets the number of CPU threads (default: all cores).

## How the search is organised

**Blocks.** A puzzle's range is cut into blocks of 2^B keys, B = min(40, n - 1). #71 has 2^30
blocks of 2^40 keys. Block *b* starts at key 2^(n-1) + *b*·2^B.

**Order.** Blocks are visited in a pseudo-random order fixed by a public seed, so once the seed is
published the order cannot be cherry-picked: a keyed permutation
of the block indices (an 8-round balanced Feistel network, round keys from SHA-256 of a public seed
and the round number, cycle walking for odd widths). Step *i* of a search covers block
order(seed, *i*). The exact construction is in `crates/bombe-search/src/order.rs`; anyone can
recompute it.

**Group algorithm.** A block is split into lanes of consecutive keys. A lane is walked in groups of
2m + 1 keys around a centre point C: C + j·G and C - j·G for j = 1..m come from a precomputed
table of j·G and share one batch inversion per group, then C moves forward by (2m + 1)·G. The exact
key index arithmetic is written down in `crates/bombe-search/src/cpu.rs`, and the tests check, on
small ranges, that every key is visited exactly once across lanes, groups and blocks.

**Shares (proof of search).** Every key whose hash160 starts with S zero bits, S = B - 4, is
recorded: about 16 per finished block. A share is not the puzzle key and is safe to publish. A
verifier checks that each share lies inside its block and really hashes to S zero bits, and
estimates the work behind a ledger as shares × 2^S. Shares cannot prove that every key of a block
was tried; they make claiming work that was not done expensive, because finding a share costs
2^S hashes on average.

**Ledger.** One JSON line per finished block, appended and synced:

```json
{"puzzle":71,"seed":"bombe-v1","step":0,"block":646528987,"block_bits":40,"keys":1099511627776,
 "share_bits":36,"shares":["…64 hex digits…"],"started_unix":0,"seconds":0.0,"backend":"cuda","engine":"0.1.0"}
```

A search resumes at the step after the last one in its ledger. `bombe verify-shares` re-checks
the order, the parameters and every share, and flags duplicates.

**Leases.** With two GPUs on one order, each runs a lease handed out by the controller:
`--from-step S --steps N` searches steps S to S + N - 1 and skips the ones its ledger already
holds, so a restarted lease resumes where it stopped. Such a ledger has gaps (the other GPU's
steps), and two ledgers put together are still one valid ledger: lines need not be contiguous
or in order, and a step that appears twice is the same block twice, which `verify-shares`
refuses. A lease outside the order, or of zero steps, is refused before anything runs.

## A found key

If a search finds the key of an **open** puzzle, the key is written to one new file with mode
0600 (`bombe-found-<n>.key`, never overwritten) and nowhere else: not to the terminal, not to the
log, not to the ledger, not even which block held it. The process exits with code 42. Puzzles #66
and #69 were swept by bots watching the mempool after their keys went public, so a find must be
spent privately before it is announced.

Keys of solved, empty puzzles are public and are printed.

## Numbers

Measured on three rented GPUs with CUDA 12.8 on 29 and 30 Nov 2026: one RTX 3090 (82 SMs, 350 W
power limit), one RTX 4090 (128 SMs, 450 W) and one RTX 5090 (170 SMs, 575 W). These are test
runs, not a ledger: speeds from the live search will be published with the ledger that backs them.

| | RTX 3090 | RTX 4090 | RTX 5090 |
|---|---|---|---|
| Full 2^40-key block of solved #42 | 874.4 s, **1,257 Mkeys/s** | 385.3 s, **2,853 Mkeys/s** | 270.6 s, **4,063 Mkeys/s** |
| `bombe bench --seconds 60` | 1,223 Mkeys/s (2^32-key jobs) | 2,866 Mkeys/s (2^33-key jobs) | 4,038 Mkeys/s (2^33-key jobs) |
| `bombe selftest --backend cuda` | 704 s | 294 s | 198 s |
| All of #71's 2^70 keys | about 30,000 years | about 13,000 years | about 9,200 years |
| On average, half that | about 15,000 years | about 6,600 years | about 4,600 years |

- The block is block 1 of #42, which does not hold its key, run with `bombe search` exactly as the
  search runs #71's blocks. On every card the kernel counted all 2^40 keys and found the same 10
  shares at 36 bits, which pass `bombe verify-shares`. Every card ran at its power limit until the
  block's last seconds, when the lanes finish.
- The bench runs on #71's real target and re-checks every share on the CPU.
- Sizing the launch to whole waves of the thread blocks the GPU holds at once (492 blocks of 256
  threads on the 3090, where a fixed 512 left a last wave of 20) took the same #42 block from
  951.6 s to 874.4 s (+8.8%), with the same 10 shares. The 4090 holds 256 blocks at once, so its
  512 are two whole waves.
- The fatbin has no Blackwell code, so on the 5090 the driver compiles the kernel's PTX when it
  loads; that ran faster than a native `sm_120` build from CUDA 12.8 (bench 3,038 against 2,965).
  Its compiler used 132 registers a thread, so the 5090 held one 256-thread block per SM (3,061
  Mkeys/s on the block). `__launch_bounds__(256, 2)` on the kernel keeps two (4,063 Mkeys/s). The
  3090 and 4090 columns were measured before `__launch_bounds__` was added, which changed their
  code slightly; the current kernel has not been measured on those cards.

## License

AGPL-3.0-only.
