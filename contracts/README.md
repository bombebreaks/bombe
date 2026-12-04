# Bombe contracts

`BombeReceipts` holds one receipt per UTC day on Robinhood Chain: the SHA-256 of that day's
published log, the keys checked and the shares found. The log is a canonical JSON file (sorted
keys, no whitespace, UTF-8), so its own bytes are what is hashed and anyone can check a receipt
with `sha256sum` alone.

- `post(day, logHash, keysChecked, shares)`: only the agent address; `day` is days since
  1970-01-01 UTC; one receipt per day, never rewritten; gaps are allowed. Emits
  `Receipt(day, logHash, keysChecked, shares)`.
- `receipt(day)`: the stored receipt (`logHash` is zero when that day has none) and the time it
  was posted.
- `proposeAgent(next)` by the owner, then `acceptAgent()` from `next`: a two-step handover, so a
  wrong address cannot take over or lock posting. The owner is a separate address and cannot post.
- No funds, no upgrades.

## Deployed

| Contract | Robinhood Chain (4663) | Since |
|---|---|---|
| `BombeReceipts` | [`0xd97f458EE679B6e238Ed1008cd1bCfA341d2Ef50`](https://robinhoodchain.blockscout.com/address/0xd97f458EE679B6e238Ed1008cd1bCfA341d2Ef50) | block 127,534,444, 1 Dec 2026 |
| `BombePicks` | [`0x27904ba285822B35a160f7E149c0AAeCfA886757`](https://robinhoodchain.blockscout.com/address/0x27904ba285822B35a160f7E149c0AAeCfA886757) | block 129,683,234, 4 Dec 2026 |

Owner `0x5bb5430097Ac1E49DB40d6c47B376b8A8731c0f9`, agent
`0x757693B563b3233cDC72B33A43F5AbAA58ECc95F`. The code on chain is this folder's `forge build`.

## Build and test

Foundry 1.8 (solc 0.8.30; no libraries).

```sh
forge build
forge test          # unit and fuzz tests: receipts (only the agent posts, no rewrite, handover)
                    # and picks (no tokens kept, retired ids refused, bad tokens refused, events)
```

The end-to-end test lives in `../agent` and runs against a local `anvil`: it deploys with
`script/Deploy.s.sol`, closes a day from a ledger made by `bombe search`, posts the receipt,
checks it with the verifier, then changes one byte and sees the check fail:

```sh
cd ../agent && npm ci && node --test test/receipts-e2e.test.ts
```

## Deploy

Robinhood Chain: chain id 4663, gas in ETH, RPC `https://rpc.mainnet.chain.robinhood.com`.
Two separate wallets: the owner (cold, only for a handover) and the agent (hot, on the
controller, holds a little ETH for gas). The deployer key goes in a Foundry keystore, never on
the command line or in a file here.

```sh
cast wallet import bombe-deployer --interactive
BOMBE_OWNER=0x<owner> BOMBE_AGENT=0x<agent> forge script script/Deploy.s.sol \
  --rpc-url https://rpc.mainnet.chain.robinhood.com --account bombe-deployer --broadcast
```

Then set `receipts` in `../agent/src/deployed.json` to the deployed address, and build and deploy
the site again. That file is the one place the checker and the site read addresses from (the site
at build time), so the checker then works without `--contract`.

## Run the day

On the controller, hourly; the first run after each UTC midnight closes the day
(`../agent/README.md` has the cron lines):

```sh
cd ../agent
export BOMBE_RECEIPTS=0x<contract> BOMBE_AGENT_KEY=<agent key, from your secret store> \
       BOMBE_SEED=<public seed>
node src/daily.ts                 # closes yesterday; --day YYYY-MM-DD for another day
```

It pulls the ledger over SSH (`~/.ssh/bombe_gpu`, or `BOMBE_SSH_KEY`) from the box that
`state/main-box.json` names into `state/ledger.jsonl`, builds `out/day-<date>.json` and its
`.sha256`, posts the receipt (`out/receipt-<date>.json` keeps the transaction hash and stops a
second post), and writes `out/post-<date>.txt`, the draft of the day's post. If the box or
`state/HOLD` shows a HOLD (a find), it builds and posts nothing until the owner clears the flag
after the sweep. Before anything is written it runs the checker below on the new log, and it
refuses a log that fails it or a ledger with lines of that day from another puzzle or seed: a
receipt can never be redone.

Optional: `BOMBE_RPC_URL`, `BOMBE_CHAIN_ID` (4663), `BOMBE_REMOTE_ROOT` (the runner's root on
the box, `bombe`), `BOMBE_STATE_DIR`, `BOMBE_OUT_DIR`, `BOMBE_SITE_URL`. The day's experiment
report, if any, is read from `state/experiments/<date>.json`.

## Check a receipt

```sh
cd ../agent && npm ci
sha256sum day-YYYY-MM-DD.json            # compare with the receipt's logHash
node src/verify.ts day-YYYY-MM-DD.json   # hash, receipt, and every share, independently
```

The verifier recomputes the hash, reads the day's receipt from the chain (`--rpc`, `--contract`),
and re-checks every share in TypeScript: the key lies in the block the public order gives for
its step, and its hash160 starts with the required zero bits. `--offline` checks the file alone.

## BombePicks: burns that pick the day

`BombePicks` lets holders burn $BOMBE to pick the agent's next target or experiment from a fixed
menu (`../agent/src/picks/menu.json`; its ids are the contract's).

- `pick(option, amount, ref)`: approve the contract first. It moves `amount` with `transferFrom`
  straight from the caller to `0x000000000000000000000000000000000000dEaD` (it never holds a
  token) and emits `Picked(burner, option, amount, ref, day)`, `day` being the UTC day of the
  block. `ref` is zero for a menu pick; options added with `takesRef` (the ladder, not open yet)
  require a non-zero one.
- It refuses a closed or unknown option, a zero amount, and any burn where the token reverts,
  returns false, or delivers to the dead address anything other than exactly `amount` (so no
  burn is credited for more than reached the dead address).
- `addOption(id, takesRef)` and `retireOption(id)`: owner only. An id is never reused, and a
  retired one never reopens. `options(id)` reads one (status 0 none, 1 open, 2 retired).
- The token and owner are fixed at deploy. No funds, no upgrades.

Deploy after the token exists:

```sh
BOMBE_TOKEN=0x<$BOMBE> BOMBE_OWNER=0x<owner> \
BOMBE_PICK_OPTIONS=$(cd ../agent && node -e "import('./src/picks/tally.ts').then(m=>console.log(m.openIds(m.loadMenu())))") \
forge script script/DeployPicks.s.sol --rpc-url https://rpc.mainnet.chain.robinhood.com \
  --account bombe-deployer --broadcast
```

Then fill `token`, `picks` and `picks_from_block` (the deploy block) in
`../agent/src/deployed.json`, and build and deploy the site again. The controller takes the same
address and block as `BOMBE_PICKS` and `BOMBE_PICKS_FROM_BLOCK`; `../agent/README.md` has the
rest. Before deploying, run one `pick` against the real $BOMBE on a fork and check that the full
amount reaches the dead address; if it does not, every pick reverts.

## License

AGPL-3.0-only.
