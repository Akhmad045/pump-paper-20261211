# Velocity-Gated Momentum Rider — Pump.fun Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Akhmad045/pump-paper-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Akhmad045/pump-paper-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the make.fun bounty [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) (referral code: `4g7knchf`). Paper money only: the bot trades a replay of pump.fun bonding-curve chain data; no real funds move.

## Strategy

Most pump.fun coins peak within minutes and bleed toward zero; a minority keep climbing toward graduation. The per-batch buy cap (1% of real reserves) means meaningful size can only be built by adding repeatedly into a coin that keeps proving demand. This bot is built around that shape:

- **Velocity entry** — reserves crossing a high band within minutes of creation, with almost no selling, no creator loading, and no single buyer dominating volume, is the strongest continuation signal in the dev window. A slower proven-demand path (net buy flow, buyer breadth, clean sell ratio, price near peak) covers later entries.
- **Pyramiding** — cap-sized adds every few slots while price and reserves sit near their highs and the position is in profit, under a per-coin budget scaled to reserves and a portfolio exposure cap.
- **Decisive exits** — a shock-sell exit (a large sell in one batch while held), creator-sell exit, hard stop, trailing stop, partial take-profits at multiples, and flow-decay / inactivity / stale exits that recycle slots into fresher demand.
- **Guardrails** — a pace governor places small probe trades if distinct-coin count falls behind the 20-coin minimum-bar schedule; equity-based de-risking shrinks budgets after losses so the book cannot blow up.

Fully deterministic: no clock, no environment, no randomness — the two grading executions produce identical action logs.

## Layout

- `main.ts` — entrypoint (Node 22+, erasable TypeScript, zero dependencies)
- `strategy.ts` — the strategy (parameterised factory)
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, copied per kit instructions
- `test/strategy.test.ts` — unit tests (`node --test test/strategy.test.ts`)

## Verification

Unit tests pass; the bot was graded locally on the kit's dev window with `grade-local` (process driver) including rebuilt stress copies, and tuned against an in-process replay simulator whose dev result tracked the official grader. Dev scores are provisional — the final is an unseen six-hour replay.

## License

MIT — see [LICENSE](LICENSE).
