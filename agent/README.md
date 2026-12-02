# Bombe agent

The part of Bombe that keeps the search running, tries one change to its own kernel each day,
and leaves a day log with an on-chain receipt anyone can check.

Two machines take part:

- **The GPU box** (rented from Texel, one RTX 5090; the card is config). It runs `bombe search` on #71
  around the clock under `src/runner.ts`. It holds no API key and no wallet key.
- **The controller** (any small always-on machine). It holds the keys, reaches the box over SSH
  with a dedicated key, pulls the ledger every few minutes, runs the day's experiment and closes
  each UTC day into a day log and a receipt.

Node 25 runs the TypeScript files directly (`node src/file.ts`, no build step). Run `npm ci` once.
The box gets only `src/runner.ts` and `package.json`, so it needs no `node_modules`.

## Files

| File | Runs on | What it does |
|---|---|---|
| `src/runner.ts` | box | Supervises the search: restart with backoff, stop for the bench, HOLD on exit 42, heartbeat. Also the experiment's fixed lab actions. |
| `src/experiment.ts` | controller | The day's experiment: a model with three fixed tools and a budget; the harness decides keep or revert. |
| `src/provision.ts` | controller | Brings a fresh instance up over SSH, pulls the ledger and HOLD back, reaches the lab over SSH. Keeps `state/main-box.json` (where the main box is) and `state/kept.json` (the kept kernel). |
| `src/keeper.ts` | controller | The keeper: when the main box is gone, rents a replacement and brings it up (see "The keeper: when the box dies"). |
| `src/alerts.ts` | controller | The owner's alerts: `state/alerts.log`, and Telegram when it is configured. |
| `src/texel.ts` | controller | Client for Texel's API (credits, GPUs, instances, SSH keys), and the rent that adopts a running instance and keeps under the key's daily spend cap. |
| `src/daylog.ts`, `src/receipt.ts`, `src/verify.ts`, `src/daily.ts` | controller | The day log, its receipt on Robinhood Chain, the public checker and the controller's day. |
| `src/check.ts` | anyone | The checks behind `verify.ts`, with no Node APIs: the site runs this same file in a browser (with `daylog.ts` and `picks/tally.ts`, kept free of Node too). |
| `src/deployed.json` | anyone | The public contracts' addresses on Robinhood Chain ($BOMBE, BombePicks and the block it was deployed in, BombeReceipts), null until each is deployed. `verify.ts` and the site read them here and nowhere else. |
| `src/picks/indexer.ts`, `src/picks/tally.ts`, `src/picks/menu.json` | controller | Burns that pick the day: reads `Picked` events, tallies them, and turns the winner into the next day's plan. |
| `src/status/status.ts` | controller | The site's `status.json` and the published day files, from public data only. |
| `src/watch/*.ts`, `data/patoshi/` | controller | Satoshi Watch: the Patoshi set and its provenance, the unspent snapshot, the raw block parser and the watcher. |
| `src/boost/boost.ts`, `leases.ts`, `volume.ts` | controller | The boost: $BOMBE's 24-hour volume, the hourly start and end of a second GPU, and the step leases that let two GPUs share the order. |

## Keys

Read only from the environment, never written, printed or logged; errors are redacted.

| Variable | Used by |
|---|---|
| `ANTHROPIC_API_KEY_BOMBE` | the experiment (controller only) |
| `TEXEL_KEY` | `src/texel.ts`, `provision.ts rent`, the keeper, and `daily.ts` (to tell a box that is gone from one that does not answer) |
| `TEXEL_KEY_BOOST` | `src/boost/boost.ts`: the boost wallet's own key (Texel runs one instance per wallet) |
| `BOMBE_AGENT_KEY` | the receipt (controller only) |
| `BOMBE_TELEGRAM_TOKEN` | `src/alerts.ts`: the bot that sends the owner's alerts (optional, with `BOMBE_TELEGRAM_CHAT`) |

Each key's daily spend cap is config, not a secret: `TEXEL_DAILY_CAP` for `TEXEL_KEY` and
`TEXEL_DAILY_CAP_BOOST` for `TEXEL_KEY_BOOST`, in credits (see "Texel: the cap and adoption").
`.env.example` lists every variable the agent reads, names only.

The SSH key is `~/.ssh/bombe_gpu` by default (`--key` to change it). Nothing here creates it.
Instance host keys go to `~/.ssh/bombe_known_hosts`, apart from the owner's own. Every SSH call
runs with `-F /dev/null` and no agent or port forwarding, so the owner's `~/.ssh/config` never
applies to a rented box.

## The box

Layout under `~/bombe`:

```text
engine/   the source the running search was built from, and its build
lab/      a copy of engine/ the experiment edits and builds; it never runs the search
bin/bombe the binary the search runs
state/    ledger.jsonl, heartbeat.json, HOLD, pause, runner.pid, runner.log, search.log
secret/   mode 0700: where the engine writes a found key
```

The runner starts `bombe search --puzzle 71 --backend cuda --seed <seed> --blocks 1000000000000
--ledger state/ledger.jsonl --found-file secret/bombe-found-71.key` (on step leases,
`--from-step <S> --steps <N>` in place of `--blocks`) and then:

- **Crash:** restarts it after 5 s, doubling up to 10 minutes; a run that lasted 10 minutes resets
  the wait. The search resumes at the step after the last finished block in the ledger.
- **Bench:** while `state/pause` exists (written by the lab's bench, ignored once it is 30
  minutes old) the search is stopped with SIGTERM and started again afterwards. It is a stop, not a
  freeze: the CUDA host runs one kernel launch per block, so a frozen process would leave the GPU
  busy. Only the unfinished block is lost, and it is searched again from its start.
- **Exit 42, or any `bombe-found-*` file on the box:** sets `state/HOLD` (an empty file) and never
  starts the search again. From then on it writes nothing but the heartbeat, which only the
  controller reads. Every lab action refuses to run.

## The experiment

Once a day the controller runs:

```sh
ANTHROPIC_API_KEY_BOMBE=... node src/experiment.ts [--host <box> --port <p> --user <u>] \
  [--plan plan.json] [--backlog state/backlog.md] [--state state] [--once]
```

Without `--host` it reaches the box `state/main-box.json` names. The backlog lives in `state/`, so
a code update never replaces it; the experiment ticks its items off there. With `--once` (the
hourly cron line) a UTC day's experiment starts at most once: the first run makes
`state/experiments/<date>.started`, and later runs that day do nothing. It also starts nothing
after 19:00 UTC, so the day's report is in before the day closes. Run by hand without it.

- **The idea** is the plan's (`{"idea": "<the menu task>", "pick": "<id>"}` when a burn pick
  wrote it; a plan written by hand may add `"model": "claude-opus-5-5"`) or else the first open
  item of `backlog.md` (`- [ ] idea`), which is ticked off afterwards.
- **The model** is `claude-sonnet-5-5` unless the plan asks for `claude-opus-5-5`. Adaptive
  thinking is on. Each turn is streamed (`messages.stream(...).finalMessage()`): the SDK refuses
  a non-streaming call with a 32k `max_tokens`. The rules and the kernel source go into a cached
  system prompt with a 1-hour TTL, because a build can take longer than the 5-minute TTL between two
  turns.
- **The tools** are fixed:
  - `read_file` reads an allowlist: the kernel, its params header, the CUDA host code, `build.rs`,
    the CPU reference, the README.
  - `write_file` writes only `kernels/search.cu` and `kernels/params.h`. A write is refused if it
    uses an include other than `<stdint.h>`, `<cstdint>` or `"params.h"`. Without that rule, a
    compiler error could carry a file from the box (such as a found key) into the model's context.
    `host_check.cpp` also compiles the kernel as plain host C++ and runs it (in
    `scripts/gpu-check.sh`), so a write is also refused if it names a libc call that opens, runs
    or reads anything (`popen`, `system`, `getenv` and the like), uses inline asm, attributes,
    token pasting or a pragma other than `unroll`, or uses `extern` other than
    `extern "C" __global__ void bombe_<name>(` (with a `__launch_bounds__(<numbers>)` before the
    name allowed, as the engine's own kernel has: host_check defines it away). This is a word ban,
    not a sandbox: never run `host_check` or `gpu-check.sh` on a machine with keys against a kernel
    the experiment wrote.
  - `run` takes one of `build`, `selftest`, `bench` or `revert`. Each maps to a fixed command on
    the box, with a timeout and a scrubbed environment.

  There is no shell, no network tool and no access to the environment.
- **Budget:** 40 turns, 4M tokens, 3 hours, $1.50 at the model's price, whichever comes first.
  Hitting any limit ends the loop cleanly.
- **The verdict is the harness's, not the model's.** After the loop ends, for any reason, the
  harness builds the lab, selftests it (the GPU must find keys planted where a 2^40 block's lanes
  end, find #30..#40, and match the CPU key for key and share for share), then benches the running
  kernel and the lab kernel back to back, 30 s each. It keeps the change only if all three pass and
  the lab kernel is at least 2% faster. In that case it installs the lab binary and restarts the
  search on it. Otherwise it reverts.
- **The report** goes to `state/experiments/<UTC date>.json`, where `daily.ts` picks it up for
  that day's log. It holds: the idea, the model's two-sentence summary (redacted, links removed,
  500 characters at most), the files changed, Mkeys/s before and after, the checks, kept or not,
  turns, tokens and cost. Under HOLD the report file is not written.
- **A kept kernel** lives on the box's disk, which goes with the instance, so the experiment
  copies it to `state/kept.json` right away (see "Kept kernels").

## Texel: the cap and adoption

Shapes and rules as Texel answered them on 29 Nov 2026; `test/fixtures/texel/` holds sanitized
copies, and the tests run against them.

- **The cap ends the rental.** Texel ends an instance when it is terminated, when the wallet's
  credits run out, and when the key that rented it has spent its daily spend cap (it resets at
  00:00 UTC). A box meant to run around the clock therefore needs a cap above a day of its GPU,
  and the controller asks for an hour to spare on top: at least 25 times the GPU's rate, 12.5
  credits a day for a 3090 at 0.5 an hour, 22.25 for a 4090. The spare hour covers what a cap of
  exactly 24 hours would not: Texel prepays by the minute, so a chunk crosses 00:00 UTC, and a
  fresh box pays its first minute on the day the box before it ended. The controller carries
  each key's cap in credits, set to the same figure as on texel.run: `TEXEL_DAILY_CAP` (main key)
  and `TEXEL_DAILY_CAP_BOOST` (boost key). Before it rents, it reads the GPU's `rateCreditsPerHour`
  from `GET /gpus` and refuses when the cap is short, with a message that names both figures.
  Without a cap configured it refuses and says which variable to set. The boost reads its cap
  only when a window would start, so a typo there stops no sync, release or window end, and it
  checks the cap before the main box moves onto leases.
- **Adoption.** A wallet runs one instance at a time. Before a rent the client lists the wallet's
  instances, and one that is `starting` or `running` is adopted instead of renting a second. So is
  the instance behind a 409 on `POST /instances` (another rent landed in between), and the one a
  rent made when its answer never came (no answer, or a 5xx a proxy may send after Texel rented):
  the client lists the wallet again rather than posting twice. Whatever comes back is held to the
  cap at its own `rateMicrosPerHour`; a fresh one that fails it is ended at once. So
  `provision.ts rent` run twice prints the same box with `"adopted": true`.
- **The boost adopts only what its own rent made.** It writes the time to `state/boost/rent.json`
  before its `POST /instances` and adopts only an instance created at or after it (less a minute,
  for the two clocks). Nothing else on its wallet is ever provisioned or ended, so a
  `TEXEL_KEY_BOOST` that is by mistake a second key of the main box's wallet leaves the main box
  alone: the rent meets Texel's 409 and no boost starts. A boost instance that no window holds
  (its tick died between the rent and the window) is ended by the next tick, whatever the
  volume: it never got a queue, so it holds no key.
- **The SSH key.** An instance takes every SSH key its wallet holds when it is rented, so before a
  rent the client adds the public half of `~/.ssh/bombe_gpu.pub` to the wallet as `bombe-gpu`,
  without its comment (ssh-keygen puts this machine's user and host name there), unless a key with
  the same fingerprint is there already.
- **Waiting.** `starting` keeps the wait polling; `running` with `ssh` ends it; `ended` fails it at
  once with Texel's `endReason`.
- **Refusals** are `{"error": {"message"}}`, and the error carries that message only. 402: too few
  credits (a rental needs credits for at least 10 minutes). 429: the key's cap is spent until
  00:00 UTC, so it is never retried. A GET is retried on 502, 503 and 504 and when no answer
  comes; a write never is, since a second `POST /instances` could rent twice.
- **The Jupyter token** of an instance opens a shell on the box. Nothing here uses Jupyter, and the
  client keeps the token out of every log, error and file.

## Bring-up on Texel, for real

1. Fund the Bombe wallet. Buy credits on texel.run, make an API key `bombe` with a daily spend cap
   of at least 25 times the GPU's rate, and keep the key in a secret store, never in a file in this
   repository.
2. Generate the SSH key yourself: `ssh-keygen -t ed25519 -f ~/.ssh/bombe_gpu`.
3. Rent and wait for SSH:
   `TEXEL_KEY=... TEXEL_DAILY_CAP=<the key's cap> node src/provision.ts rent --gpu <id from GET /gpus>`.
   It adds the SSH key to the wallet if needed, rents or adopts, waits until the instance runs,
   prints `{"instance", "adopted", "gpu", "host", "port", "user"}` and points `state/main-box.json`
   at it. For a fresh rental it first drops the endpoint's old entry from `~/.ssh/bombe_known_hosts`:
   Texel can hand a new instance an endpoint an ended one had, with a new host key that
   `accept-new` would refuse (the keeper and the boost do the same).
4. Bring the box up: set `BOMBE_SEED` in the controller's environment (the keeper and the day
   close read it too), then `node src/provision.ts up` (the box `state/main-box.json` names;
   `--host <h> --port <p> --user <u>` for another, which then becomes the main box).
   This uploads the engine source (no `target/`, no key or env files) with the kept kernel laid over
   it, and the runner, installs Rust and Node (the controller's version, checked against
   nodejs.org's SHA-256 list) if they are missing, runs `engine/scripts/gpu-check.sh` (the kernel's
   code on the host CPU, build with `--features cuda`, selftest, a 60 s bench), copies the ledger
   from the controller so the search resumes, and starts the runner.
5. Pull every 5 minutes, from cron or launchd, with the keeper right after it (see "The keeper"):
   `node src/provision.ts pull` (or `--host <h> --port <p> --user <u>`).
   This appends the box's new ledger lines to `state/ledger.jsonl`, but only if the box's ledger
   extends ours (a torn last line waits for the next pull). If the two ledgers have diverged, the
   box's copy is saved beside ours as `ledger.conflict-*.jsonl`. The pull also copies HOLD back to
   `state/HOLD`. It reads the box's whole ledger, up to 256 MiB (about 200,000 blocks). `provision.ts`
   uses `BOMBE_STATE_DIR` and `BOMBE_SSH_KEY` when `--state` and `--key` are not given, like every
   other command.
6. Run the experiment once a day, as shown above.

## A find

If the engine exits 42, nothing public changes until the coins have been moved:

- On the box, HOLD stops the search, the lab and promotion.
- On the controller, HOLD stops the experiment, the day log, the receipt and the post draft.
- Nothing announces a pause. The block that holds the key is the next one in the public order:
  2^40 keys, minutes for one GPU.
- Do not terminate the instance: the key file is on its disk.
- Only the owner clears HOLD, by hand, after the sweep.

## The keeper: when the box dies

Texel ends a rental when it is terminated, when the wallet's credits run out and when its key's
daily spend cap is spent, and the box's 50 GB disk goes with it. `src/keeper.ts` brings the main
box back by itself. Its `tick` runs every 5 minutes, right after the pull, which copies a HOLD on
the box back here first:

- **HOLD set:** it rents, ends and brings up nothing. It only reads: when the main wallet's
  credits fall under two days of the live box, it says so, since Texel ends that box, and the find
  on its disk, when they run out.
- **Texel shows a main instance starting or running:** it is never ended, replaced or brought up
  again, answering or not: it may hold a find. The keeper points `state/main-box.json` at it (a
  box rented or brought up by hand is followed too) and tells the owner when no heartbeat has
  come from it for 30 minutes, or when the credits fall under two days of it (balance below 48
  hours of its rate).
- **None live:** first Texel must show the instance `state/main-box.json` names as ended (or no
  longer know it), so a list that missed the box never rents a second one. Then it rents the first
  GPU of `BOMBE_GPUS` that the key's daily cap and the wallet's credits each cover for 25 hours
  (at the rate the instance then bills, too) and that has a card free (Texel's 503 "No RTX 5090 is
  free right now" moves on to the next GPU; any other refusal ends the tick, and a 429, the key's
  cap spent, stops renting until 00:00 UTC). While no GPU asked has a card free, it asks again after
  5 minutes, then 10, then every 20: each ask leaves an ended record on the wallet. It adopts only
  an instance created since a minute before its rent, by Texel's clock: one a lost answer made,
  never one that was there before. A rent whose answer and the list after it were both lost is
  brought up by the next tick. The box comes up like `provision.ts up`: gpu-check before any search,
  the latest kept kernel, and the controller's ledger, so the search goes on one step past the
  highest step in it (blocks the old box finished after the last pull are searched again, and none
  is skipped). Once leases are on it gets the main box's own leases, the dead box's unfinished ones
  first, like `boost.ts up-main`. Then `state/main-box.json` points at it, and the pull, `daily.ts`,
  the experiment and the boost follow it. About a quarter of an hour offline.
- **Bring-up failed:** a HOLD that came up (a find in gpu-check's bench, or a HOLD that the boost
  or the owner set meanwhile, which stops the bring-up before its next step) keeps the box. If the
  HOLD came while the new box was still starting, `state/main-box.json` still names the old one:
  the new box holds nothing yet but bills, so end it by hand. Otherwise, once the engine has run on
  it, one more read must show no HOLD: a box that cannot be read is left up and the owner is told.
  One it adopted (a rent whose answer was lost, or one by hand racing it) is left up too, and the
  owner told: it may have run the engine before. Only a box this tick rented and read clean is
  ended, and the next rent then waits 5 minutes, doubling with each failure in a row up to 2 hours,
  so a bring-up that keeps failing cannot spend the day's cap.
- **A box brought up by hand off the wallet:** `provision.ts up --host` and `boost.ts up-main`
  write `state/main-box.json` with no instance. While no live instance of the main wallet is at
  that endpoint, the box is the owner's: the keeper rents nothing beside it and leaves the file on
  it (`pinned`). Once Texel shows an instance there, the keeper writes it in and watches it.

It never:

- ends, replaces or provisions a main instance Texel shows live, or rents, ends or brings up
  anything under HOLD;
- ends any instance but the one it rented in the same tick, and that one only as above;
- rents while a main instance is live, while the instance `state/main-box.json` names is not
  ended, beside a box brought up by hand, or a GPU whose 25 hours the cap or the credits do not
  cover (so its spend stays under the key's daily cap whatever happens);
- starts the search from step 0 or in another order: with no line of puzzle `BOMBE_PUZZLE` and
  seed `BOMBE_SEED` in `state/ledger.jsonl` it rents nothing (the first box is brought up by hand);
- runs with `BOMBE_GPU_HOST` set: a pinned host would keep the other commands on the dead box.

`state/keeper.json` carries what one tick leaves the next: a rent whose outcome Texel could not
tell, and the wait before the next rent with its reason. Remove it to rent at once.

To stop the GPU on purpose, take the keeper out of cron first, or it rents a new box within 5
minutes. To move to another card, put it first in `BOMBE_GPUS` and end the box (and change the
site's rate: the site quotes the first card of the list). If Texel itself is down, the keeper can
do nothing. Satoshi Watch and the site go on, but `daily.ts` closes no day while it can neither
pull the box nor ask Texel whether the box is gone (a log closed early could miss blocks): the logs
and receipts wait for Texel, or the owner closes a day by hand with `node src/daily.ts --no-pull`.
Moving to another host is by hand (take the keeper out of cron for that, too).

On the controller, from `agent/`, with the keys and config in the environment (a wrapper that
loads them, never a file in this repository):

```sh
# every 5 minutes: the pull first, then the keeper, then the site's status
*/5 * * * *  node src/provision.ts pull; node src/keeper.ts tick; node src/status/status.ts
# every hour, clear of the line above: close yesterday (a close that failed, a box that did not
# answer, is tried again; a closed day stays as it is), then the day's experiment, which --once
# starts once a day
17 * * * *   node src/daily.ts && node src/experiment.ts --once --plan state/plans/$(date -u +\%F).json
```

| Variable | Default | What it is |
|---|---|---|
| `TEXEL_KEY`, `TEXEL_DAILY_CAP` | | the main wallet's key and its daily cap, as for `rent` |
| `BOMBE_GPUS` | `rtx-5090` | the GPUs a replacement may be, in order (ids of `GET /gpus`), such as `rtx-5090,rtx-4090,rtx-3090` |
| `BOMBE_SEED`, `BOMBE_PUZZLE` | `bombe-v1`, `71` | the search; the box is brought up with this puzzle and seed. `bombe-v1` is a development seed: set the public one at launch, the hash of the first Bitcoin block mined after the launch post (see the root README's "The seed"). `provision.ts up` reads both, `BOMBE_SEED` when no `--seed` is given, and refuses with neither |
| `BOMBE_STATE_DIR`, `BOMBE_SSH_KEY` | `state/`, `~/.ssh/bombe_gpu` | as for the other commands |
| `BOMBE_TELEGRAM_TOKEN`, `BOMBE_TELEGRAM_CHAT` | unset | the owner's alerts on Telegram |

`node src/keeper.ts tick` prints what it found: `live`, `replaced`, `failed`, `hold`, `pinned` (a
box brought up by hand is the main box), `busy` (a bring-up is still running: the ticks meanwhile
leave it alone; a lock whose process is gone, after a restart mid-tick, is taken over at once) or
`error` (Texel did not answer, or there is no key to ask with).

### The endpoint file

`state/main-box.json` is `{"instance", "gpu", "host", "port", "user", "since"}`. `provision.ts
rent` and `up`, `boost.ts up-main` and the keeper write it. `provision.ts pull` and `up`,
`daily.ts`, the experiment and the boost read it whenever no host is given to them; a host given
(`--host`, or `BOMBE_GPU_HOST` for `daily.ts` and the boost) wins. A file that is not a plain user,
host and port is ignored. `daily.ts` reaches a box from the file the way `provision.ts` reaches
every rented box (`-F /dev/null`, `~/.ssh/bombe_known_hosts`, where its host key already is).

### The day close without the box

If `daily.ts` cannot pull the box, it asks Texel (with `TEXEL_KEY` in its environment) about the
instance `state/main-box.json` names. Ended: the box's disk is gone and nothing more can come from
it, so the day closes from `state/ledger.jsonl`, what the pulls kept, and once it is closed an
alert says so (`day <date>`; not when the day was closed already, with its box). The day log is
the file the box would have given with nothing new: no field is added, so `verify.ts` and the
receipt are unchanged. Not ended, Texel not answering, no key, or a box that is no instance Texel
can vouch for (pinned by `BOMBE_GPU_HOST`, or brought up by hand: no instance in the file): it
throws (a box that answers later may still hold lines of the day), and the next run tries again.

### Kept kernels

When the experiment keeps a change, the kernel exists only on the box until the controller has it.
Right after the promote, `experiment.ts` reads the kernel files back from the lab (the same files as
the engine's after a promote) and writes `state/kept.json` in one atomic write:
`{"format": "bombe/kept/v1", "date", "source", "files": {<path>: {"sha256", "content"} | null}}`,
where `source` holds the sha256 of the engine source's kernel files at that moment. Every upload
(`provision.ts up`, `boost.ts up-main`, the boost box, the keeper) lays it over the engine source,
which is never changed, before gpu-check builds, selftests and benches it. A `kept.json` whose
files do not match their sha256 or that names any other file is refused. If the source's kernel
files have changed since the save (a fix by hand), the source wins and the kept kernel is not laid
over; `up` and the keeper's alert say which kernel a box starts on. What comes back from the box
is held to the experiment's own write rules (`writeRefusal`), both when it is saved and when it is
laid over, unless a file is the source's as it is: a shell on one box (its Jupyter token opens one)
must not reach every later box, which compiles the kernel as host C++ in gpu-check. A fix by hand
made while an older box still runs, followed by a kept change before the next bring-up, would still
be laid over: remove `state/kept.json` after such a fix. If the read-back fails, the experiment says
so on stderr and in an alert (`kept <date>`); the report is unchanged, since it is the day log's
public entry.

### Alerts

`src/alerts.ts` appends every alert to `state/alerts.log`. With `BOMBE_TELEGRAM_TOKEN` (a bot made
with @BotFather) and `BOMBE_TELEGRAM_CHAT` (the chat with that bot, after one message to it) it
also posts it to the bot's `sendMessage`, with a 10 s timeout. A kind is sent at most once every 6
hours (`state/alerts.json`), the log gets every line, and a send that fails is a log line, never an
error. Every text is redacted (the keys and the bot token are in `SECRET_ENV`).

| Kind | When |
|---|---|
| `replaced <instance>` | the main box is back: its GPU (`a fallback` when it is not the first of `BOMBE_GPUS`), where, on which kernel, from which step |
| `rent <old instance>` | no main box is live and none could be rented: no card free, the cap, the credits, no ledger, the old instance not ended, the wait after failed bring-ups or a spent cap, Texel's refusal |
| `bring-up <old instance>` | a rented box did not come up: ended, or left up when it may hold a find or was adopted |
| `unreachable <instance>` | Texel shows the box live, but no heartbeat has come for 30 minutes |
| `credits` | under two days of the running GPU left on the main wallet (under HOLD too) |
| `hold` | HOLD is set: the keeper rents, ends and brings up nothing |
| `pinned` | `state/main-box.json` names a box brought up by hand that no live instance of the wallet backs |
| `texel` | Texel's list of instances could not be read, or there is no key |
| `day <date>` | a day was closed without its box |
| `kept <date>` | a kept kernel could not be copied to the controller |
| `plan <date>` | the day's picked plan was not run: the experiment's hourly line came after 19:00 UTC |

## Picks: burns that pick the day

Once burns open, holders burn $BOMBE through `BombePicks` (`../contracts`) to pick what the agent works
on next. A burn never buys GPU time; it moves the tokens straight to the dead address.

- **The menu** is `src/picks/menu.json`, versioned; its ids are the contract's. Each entry has a
  public `title` and a fixed `task`, the wording the experiment model gets. Burners choose an id
  and nothing else, so no text a burner writes ever reaches the model. To change the menu: add an
  entry with a new id (and `addOption` on chain), or set `status` to `retired` (and
  `retireOption`); never renumber or delete one, and bump `version` on any wording change.
- **The tally:** the option with the most $BOMBE burned during UTC day D sets day D+1; a tie goes
  to the option whose first burn came earlier. Burns with a `ref` (keys for the practice ladder,
  not open yet) do not vote.
- **The day log** of D carries every `Picked` event of D in `burns` (amounts as decimal strings
  of base units) and, in `picks`, the pick for D+1 with every burner of the winning option and
  their amounts. `verify.ts` redoes the tally from the file and fails a log whose credit does not
  follow from its burns. With BombePicks (`--picks <address> --from-block <n>`, or `deployed.json`)
  it also reads the day's `Picked` events from chain and fails a log that leaves one out, adds one
  or changes one. The site's "Check a day's log" runs the same checks in the reader's browser, and
  the post draft links to it (`<site>/?log=<date>#verify`). The draft names the first burner and
  the count of the others.
- **The plan:** closing D writes `state/plans/<D+1>.json` (`{"idea": <the menu task>, "pick":
  "<id>"}`), so the experiment of D+1 runs with `--plan state/plans/$(date -u +%F).json`
  (a missing file falls back to the backlog). Run it after `daily.ts`.
- **Fail closed:** a failed RPC read or a burn for an id the menu lacks stops the day before
  anything is written, since a day log is never rewritten and a dropped burn could never be
  credited. Fix the cause (or add the missing menu entry) and run the day again.

What a target pick does: it sets the day's experiment topic; the GPU keeps searching #71, and a
pick never moves the search off it.

Running it for real, after launch, on the controller (with the receipt variables above):

```sh
export BOMBE_PICKS=0x<BombePicks> BOMBE_PICKS_FROM_BLOCK=<its deploy block>
node src/daily.ts
node src/experiment.ts --plan state/plans/$(date -u +%F).json
```

`BOMBE_PICK_MENU` points at another menu file (tests). The indexer asks Robinhood Chain's RPC
(`BOMBE_RPC_URL`) for one day's events by topic, in windows of at most 10,000,000 blocks from the
deploy block, and waits out 429s (1 s, 2 s, 4 s... up to seven tries). It refuses an RPC whose
latest block is not yet past the end of the day, so a lagging node cannot close a day short of its
last burns. Without `BOMBE_PICKS`, `burns` and `picks` stay empty and the day closes without them.

## Satoshi Watch

The watch reads every new Bitcoin block and raises an alarm if a coinbase output of a Patoshi
block is spent. It only reads public data: an alarm is a file on the controller plus a post draft,
and nothing is sent.

- **The set** is `data/patoshi/heights.txt`: Jameson Lopp's published list of 21,953 Patoshi
  blocks, pinned to a commit, with its source and SHA-256 values in `source.json`. See
  `data/patoshi/README.md`. `node src/watch/dataset.ts` checks the file against its recorded hash
  and against the site's figures. Some of these coinbases were spent long ago, starting with block
  9's coin, which paid Hal Finney in block 170, so the coins watched are the outputs the snapshot
  finds unspent.
- **The snapshot** (`src/watch/snapshot.ts`) visits each block once. It reads the block's hash for
  its height, the raw block (checked against that hash, its proof of work and its merkle root) and
  the outspends of its coinbase. That is three calls a block, about 66,000 in all. It runs on the
  controller, with a pause between blocks (`--delay-ms`, 3000 by default, about 18 hours in all). It
  appends one line per block, so a rerun resumes where the last run stopped. `<out>.meta.json` keeps
  the tip height from the first start, and the watcher begins at the next block. A coin the job saw
  spent in a block above that tip, or only in the mempool, stays in the watched set, so a coin spent
  while the job runs raises its alarm when the watcher reaches that block.

  ```sh
  node src/watch/snapshot.ts --out state/watch/snapshot.jsonl --only 9,286 --delay-ms 1500   # a small try first
  node src/watch/snapshot.ts --out state/watch/snapshot.jsonl                                 # the full job, resumable
  node src/watch/snapshot.ts --summary state/watch/snapshot.jsonl
  ```

  Publish the snapshot and its summary beside the dataset: the exact unspent count and BTC total
  come from it.
- **The watcher** (`src/watch/watcher.ts`) runs as one long-lived service on the controller (for
  example under systemd with `Restart=always`). Never run two at once: they would write the same
  state.

  ```sh
  node src/watch/watcher.ts --snapshot state/watch/snapshot.jsonl [--interval-s 60] [--once]
  ```

  It refuses a snapshot that is missing any block of the set. On each turn it reads the tip, then
  each new block raw (`/block/:hash/raw`), from blockstream.info or, if that fails,
  mempool.space. Both are untrusted. Every block must hash to the hash given for its height, meet
  its own target, keep the same bits as the block before it (or change them by at most 4x at a
  retarget), extend the last block checked, and match its merkle root. Its target must also be
  below a fixed mainnet floor (2^72 hashes a block), which covers the first block, whose
  predecessor's bits are not known. Forging an alarm therefore takes a block's worth of real work.
  Replies are counted as they stream and cut off at 8 MB. Then every input of every transaction,
  legacy and segwit, is looked up in the watched outpoint set.
- **Reorgs and catch-up:** state lives in `state/watch/state.json` and holds the last 144 blocks
  with their heights, hashes and bits. A restart carries on from the last block checked. If a new
  block does not extend ours, the watcher walks back to the newest block it shares with the
  explorer and checks the replaced heights again on the new branch. A reorg deeper than 144 blocks
  stops it so the owner can look.
- **An alarm** is appended to `state/watch/alarms.jsonl` (block, txid, outpoints, BTC). It sets
  `state/watch/status.json` to `ALARM`; the site's live data reads that file, and only the
  owner clears it, by hand. It also writes a plain-text draft to
  `state/watch/alarm-<height>-<txid>.txt`. The owner posts it by hand. If a reorg puts the same
  spend in another block, that is the same movement, not a second alarm.
- **The day log** gets a `watch` entry from `daily.ts`: blocks checked that UTC day, the last
  height, and either no movement or the day's alarms. A controller that has never run the watcher
  writes no such key, so day logs written before the watcher ran keep their bytes.

It needs only outbound HTTPS to the two explorers: no key, no wallet. A raw block is up to
about 4 MB, so it reads roughly 300-600 MB a day.

## The boost: a second GPU on high-volume days

The rule, as the site says it: when $BOMBE's 24-hour volume passes $10,000, a second GPU joins
for the next 24 hours. Burns never buy GPU time; only trading volume adds the boost.

- **Volume** (`src/boost/volume.ts`): every hour, both DexScreener (`/latest/dex/tokens/<token>`,
  the sum of `volume.h24` over the token's pairs with `chainId` `robinhood`, on either side) and
  GeckoTerminal (`/networks/robinhood/tokens/<token>`, `volume_usd.h24`). Both are untrusted: the
  token address, the shape and the range of every number are checked. If both answer and differ
  by more than 20%, no boost starts; if one fails, the other is the fallback; if both fail, no
  boost. The lower of two agreeing readings is the one compared with the line, and it must be
  strictly above $10,000. Every reading, failed or not, is kept for the day log.
- **The window** (`src/boost/boost.ts tick`, hourly from cron): above the line and no window up,
  it checks that the boost wallet's credits and `TEXEL_DAILY_CAP_BOOST` each cover a day of the GPU
  and an hour to spare (the credits also at least `BOMBE_BOOST_MIN_CREDITS`, 13 by default: a 3090's
  day plus the bring-up), moves the main box onto leases, rents one instance on `TEXEL_KEY_BOOST`
  (adopting only an instance its own rent made, see "Texel: the cap and adoption"), writes the
  box's first lease queue to its disk and brings it up like the main box. At the end of the 24
  hours it pulls the box one last time, terminates it, and gives back the steps it had not
  finished; if the volume is still above the line, a new 24-hour window
  starts on a fresh box. An instance that ends early (out of credits) ends its window the same
  way. Too few credits, unreadable credits, no cap, a cap that is not a number or one too short
  for a day of the GPU, sources that disagree, a main box that cannot take leases, or a rent that
  fails: no boost, and the day log says which (each reason at most 200 characters, cut at a
  word). A box that cannot be pulled at the end of its window is not terminated (it may hold
  a key): the next tick tries again, and a failed bring-up gives its steps back only once its
  terminate went through.
- **Step leases** (`src/boost/leases.ts`): until the first boost the main box runs alone and
  resumes after its ledger's highest step. From then on the controller owns one counter, the
  book in `state/boost/book.json`, and every step is leased once: each box holds a queue of three
  leases of 12 steps (`state/leases.json` on the box, sent through `runner.ts action leases`),
  runs the first one its ledger has not finished (`bombe search --from-step S --steps N`), and
  waits idle when they are all done. The steps of a dead box's leases that no ledger holds go
  back out before new ones. A runner without lease support answers "unknown action", and then no
  boost starts. The book, the queues and how far a box has got never leave the controller.
- **The day log** of D gets a `boost` entry: the threshold, every reading of D (source, USD or
  the error, time) and every start, end and refusal of D. A controller that has never run the
  boost writes no such key. `daily.ts` also pulls the boost box at the close and builds the day
  from both ledgers: blocks are keyed by step, so a step that both boxes ran counts once.
- **The site** gets `state/boost/public.json`: running or not, the window, the last reading. The
  boost box's heartbeat is copied to `state/boost/heartbeat.json` on each pull.
- **A find on the boost box** takes the same HOLD path: the pull copies its HOLD to the
  controller, the day stops, and the tick ends nothing (it still reads the volume and refreshes
  the public file, which then reads like any window that ran its 24 hours). The key is on that
  box's disk, and the disk goes when the instance ends: keep the boost wallet funded until the
  sweep is done.

Running it for real, on the controller, after launch:

```sh
export BOMBE_TOKEN=0x<$BOMBE> BOMBE_BOOST_GPU=<id from GET /gpus> TEXEL_KEY_BOOST=... TEXEL_DAILY_CAP_BOOST=<its cap>
node src/boost/boost.ts tick    # hourly
node src/boost/boost.ts sync    # every 5 minutes, after provision.ts pull
```

The boost reaches the main box `state/main-box.json` names; `BOMBE_GPU_HOST`, `BOMBE_GPU_PORT`
and `BOMBE_GPU_USER` pin another (not with the keeper, which refuses to run beside a pinned host).
The boost box is brought up with the kept kernel too.

Once leases are on, bring a replacement main box up with
`node src/boost/boost.ts up-main --host <h> --port <p> --user <u>` (`provision.ts up` refuses: a
box resuming alone could overlap the other's lease); the keeper does the same by itself. If a box
is gone for good, `node src/boost/boost.ts release --holder main|boost` puts its unfinished steps
back out.

## Status for the site

`src/status/status.ts` writes `out/public/status.json` (format `bombe/status/v1`) and copies each
anchored day log there as `days/day-<date>.json` with its `.sha256`. The site reads the file from
`VITE_STATUS_URL`, set when the site is built; without it the site shows its pre-launch text.

- **What goes in:** day logs whose receipt is posted and whose hash matches it (a `--no-receipt`
  day stays private), totals since launch, the newest experiment's idea and numbers, Satoshi
  Watch (status, last height, blocks checked, alarms), the boost (`state/boost/public.json`,
  written by the boost controller as `{running, window: {start_unix, end_unix} | null, volume:
  {usd, source, unix} | null}`), today's live burn tally (BombePicks, day still open), and the
  number of GPUs whose heartbeat is under 15 minutes old. `ladder` is null until the practice ladder
  opens.
- **What never goes in:** HOLD, leases, the heartbeat's state or ledger size, or anything else
  about the current day's search. A HOLD changes nothing in it: a day goes out once its receipt
  is on chain, and a receipt is only posted while no HOLD is set, so holding that file back would
  be the one visible sign. A second GPU counts only while a boost window is running.
- **When:** `daily.ts` refreshes it after closing a day, held or not. Run it from cron as well,
  every 5 minutes, after the ledger pull (`provision.ts pull` keeps the box's heartbeat in
  `state/heartbeat.json`):

  ```sh
  node src/status/status.ts
  ```

  `BOMBE_PUBLIC_DIR` moves the output (default `out/public`), `BOMBE_LAUNCH_DATE` (YYYY-MM-DD)
  sets day 1 (default: the first published day), `BOMBE_HEARTBEATS` lists heartbeat files
  (comma separated; default `state/heartbeat.json,state/boost/heartbeat.json`),
  `BOMBE_BOOST_STATUS` the boost file, `BOMBE_TOKEN_DECIMALS` the token's decimals (18).
- **Hosting:** serve `out/public/` over HTTPS with `Access-Control-Allow-Origin` for the site
  and a short cache (a minute or two).
- The site's fixtures in `../site/scripts/fixtures/` are this builder's output
  (`BOMBE_WRITE_FIXTURE=1 node --test test/status.test.ts` rewrites them), and the test runs the
  site's own reader over them.

## Tests

```sh
npm ci && node --test
```

They finish in seconds on a laptop. `test/picks-e2e.test.ts` runs on a local `anvil`: a mock
token and `BombePicks` (deployed with its forge script), burns from two wallets across three
days, then a day closed and checked. The model is a scripted mock, the GPU commands are shell
stand-ins, Texel is a local mock wallet (`test/texel-mock.ts`) that answers with the sanitized
real answers in `test/fixtures/texel/`, and SSH is a recorder. No real call is made.
`test/recovery.test.ts` runs the keeper against that wallet and a scripted box (a dead box
replaced, cards that are not free, a cap or credits that do not cover a GPU, lost rent answers,
a box it did not rent, one brought up by hand, HOLD before and during a tick and a bring-up,
failed bring-ups and their backoff, a spent cap, a killed tick's lock), and the endpoint file, the
CLI's pull and `--once`, kept kernels, the day closed without its box and the alerts; Telegram is
an injected fetch.
The watch tests parse three real mainnet blocks in `test/fixtures/watch/`: 9, 170 (which spends
block 9's coinbase) and 522,999 (34 transactions, 12 of them with segwit spends). Their txids are
checked against the explorer's. Reorgs and lying explorers run on blocks mined in the test at
regtest difficulty, behind a scripted explorer.
