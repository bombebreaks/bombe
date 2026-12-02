# Contributing

Fixes, tests, clearer docs and faster GPU kernels are welcome. For anything bigger than a small
fix, open a draft pull request early so the approach can be agreed before you finish it.

Security problems go through [SECURITY.md](SECURITY.md), never a public issue. Never put a puzzle
key, a wallet key, a seed phrase or an API key in an issue or a pull request.

## Build and test

The README's [Build and test](README.md#build-and-test) section lists the prerequisites and the
commands for every part. Each part's README goes further: [`engine`](engine/README.md) for the
`bombe` command and the search, [`agent`](agent/README.md) for the daily loop and its tests (they
need no GPU or key; the two end-to-end tests use Foundry, which downloads solc 0.8.30 on first use,
and are skipped without it), and [`contracts`](contracts/README.md) for the contracts and the
end-to-end test.

## Checks

A pull request must pass the checks CI runs, for every part it touches:

- `engine/`: `cargo fmt --all --check`, `cargo clippy --all-targets --locked -- -D warnings`,
  `cargo build --release --locked`, `cargo test --locked`, `./target/release/bombe selftest
  --backend cpu`, and the kernel's code on the CPU:
  `c++ -std=c++17 -O2 -o /tmp/bombe-host-check crates/bombe-cuda/kernels/host_check.cpp && /tmp/bombe-host-check`.
- `agent/`: `npm ci`, then `node --test` and
  `node src/verify.ts --offline ../site/public/logs/test-rtx5090-2026-11-30.json`. With the engine
  built, `node --test` also checks the agent's block order against it. The TypeScript runs as it
  is, with no build step.
- `contracts/`: `forge fmt --check`, `forge build`, `forge test`.
- `site/`: `npm ci`, then `npm run build`, which type-checks and then builds.

A change in behaviour comes with a test that fails without it. If a change makes a command, a
number or a claim in a README wrong, fix the README in the same pull request; a new number comes
with the measurement behind it.

## Faster GPU kernels

The kernel is `engine/crates/bombe-cuda/kernels/search.cu`. CI does not run the GPU path, so a
kernel change is checked on a GPU host, from `engine/`:

1. `scripts/gpu-check.sh` passes. It checks the toolchain, runs the kernel's code on the host CPU,
   builds with `--features cuda`, runs the GPU selftest (planted keys, #30..#40, and the same keys
   and shares as the CPU reference) and a 60-second benchmark.
2. The share proof holds on the README's test block, block 1 of solved puzzle #42:

   ```sh
   rm -f /tmp/bombe-42.jsonl
   ./target/release/bombe search --puzzle 42 --backend cuda --seed bombe-v1 \
     --from-step 1 --steps 1 --ledger /tmp/bombe-42.jsonl
   ./target/release/bombe verify-shares /tmp/bombe-42.jsonl
   ```

   The search must report one step to run (a ledger left over from an earlier run would make it skip the
   step), and `verify-shares` must pass with the same 10 shares as
   `site/public/logs/test-rtx5090-2026-11-30.json`.
3. The pull request gives the card, the driver and CUDA versions, and
   `./target/release/bombe bench --backend cuda --seconds 60` for the current kernel and for yours,
   on that card.

We then bench both kernels back to back on the same card. A change is kept only if it passes every
check and runs at least 2% faster, the bar the daily experiment uses. Kept changes are credited to
their author.

## Language and license

Write issues, pull requests, code comments and docs in English. Bombe is licensed under
AGPL-3.0-only ([LICENSE](LICENSE)), and by opening a pull request you agree that your contribution
is licensed under it too.
