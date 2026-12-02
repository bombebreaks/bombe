# Security policy

## Report privately

Do not open a public issue, pull request or discussion for a vulnerability.

- GitHub private vulnerability reporting (preferred):
  <https://github.com/bombebreaks/bombe/security/advisories/new>. Only you and the maintainers see
  the report.
- Email: <hello@bombebreaks.com>.

Name the part, the commit you tested, the steps to reproduce and what an attacker gains. A failing
test or a short script is the clearest proof. Test against the latest commit of the default
branch; older commits get no separate fixes.

## Never send a key

Bombe does not accept puzzle keys from anyone, through any channel, and never publishes one. Do not
put a puzzle key, a wallet key, a seed phrase or an API key in an issue, a pull request, a
discussion, an email or a report: anyone who sees a funded key can take its coins, and bots watch
for them. An issue or comment that contains a key is deleted. Shares from a ledger or a day log
are not puzzle keys and are safe to include.

## In scope

- The engine's GPU and CPU kernels, the block order and the share proof: for example, shares that
  `bombe verify-shares` or the checker accepts without the work behind them.
- Key handling. A found key is only ever written to one new file with mode 0600 and swept
  privately; it is never published. Any path that carries the key, or which block held it,
  anywhere else (the terminal, a log, the ledger, a day log, a post, the network) is in scope, and
  so is any way for the daily kernel experiment to read, write or run more than its fixed tools
  allow.
- The agent's day log, its receipt on Robinhood Chain, and the burn tally that sets each day's pick.
- The contracts, `BombeReceipts` and `BombePicks`.
- The checker, `agent/src/verify.ts`, and the site's in-browser checker, which runs the same checks
  from `agent/src/check.ts`: a log it passes that it should fail.
- Satoshi Watch: an alarm without a real spend, or a real spend it misses.

## Out of scope

- Finding a puzzle key, or a claim to have found one.
- What this repository does not contain: the $BOMBE token contract, Robinhood Chain, GPU hosts,
  block explorers, market data sources, GitHub and the site's hosting. Report those to their
  owners.
- Limits the READMEs already state, such as that shares cannot prove every key of a block was
  tried. A working attack that goes past a stated limit is in scope.
- Denial of service, spam, social engineering, physical attacks, and scanner output without a
  working attack.
- Speed. A faster kernel is a contribution: see [CONTRIBUTING.md](CONTRIBUTING.md).

## What happens next

- We aim to acknowledge a report within a few days and to tell you whether we can reproduce it.
- We fix it in private, then publish the fix and an advisory that credits you, unless you ask us
  not to.
