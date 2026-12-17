# Pump.fun 6H Paper Sprint — DipTrail + Rider (Dec 17)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/kertsada-cyber-crime/pump-6h-sprint-dec17-bryanphan/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/kertsada-cyber-crime/pump-6h-sprint-dec17-bryanphan/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 17) on make.fun — harness `pumpfun-replay/v2`, 10 SOL paper capital, max 5 open positions, max 16 orders per batch.

## Strategy: DipTrail + Rider

- **Entry (dip-rebound):** buy when a coin's price is down ≥ 10% over the last 10 slots (price ≈ virtual quote / virtual token reserves) **and** at least 5 distinct buyers with positive net flow returned in the last 5 slots. Coin age ≥ 20 slots, real reserves ≥ 5 SOL, size 0.015 SOL per buy.
- **Exit:** stop-loss at 97% of cost, trailing stop at 96% of peak proceeds, max hold 120 slots.
- **Rider:** when real reserves ≥ 25 SOL and the position is in profit, the trail widens to 75% of peak and max hold extends to 5,000 slots — let winners run toward graduation.
- **Probe guardrail:** if round trips lag after 60,000 slots since the first batch, buy one 0.02 SOL ticket on the largest-real-reserve coin never bought before, then sell it on the next batch, so the 20-distinct-coins bar is met without end-of-run spam.

Fully deterministic: no clock, no randomness, no floats — all money math is `BigInt`, so two grader executions produce byte-identical action logs.

## Run

The entrypoint is `main.ts` at the repo root; the grader runs it with Node 22+ (`node /bot/main.ts`, types stripped, no build, no install). The vendor shim in `vendor/makefun-bot.ts` is a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`. To grade locally, use the kit's CLI:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this-repo --driver process
```

<sub>Entered on [make.fun](https://make.fun/?ref=kertsada-cyber-crime&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
