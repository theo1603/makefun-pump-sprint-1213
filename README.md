# Seasoned-Curve Pullback Buyer

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/theo1603/makefun-pump-sprint-1213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/theo1603/makefun-pump-sprint-1213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A pump.fun paper-trading bot for the `pumpfun-replay/v2` harness. Backtesting on the
published dev window showed momentum chasing and young-coin dip-buying both bleed after
the ~125 bps-per-side curve fees, so this bot does the opposite: it buys sharp pullbacks
(price down 12-60% within seven minutes) only in seasoned curves — 30-120 minutes old,
at least 10 SOL of real reserves, broad participation (40+ trades, 20+ distinct buyers),
and a creator who has never sold. It stakes up to 0.5 SOL, averages in while the pullback
persists up to 1 SOL per coin, and exits mechanically: -15% stop, +20% take profit,
trailing stop armed at +10%, 10-minute time stop, 2-minute staleness exit. From the
halfway mark, tiny qualifying round trips top up the distinct-coin count if it is behind
pace for the 20-coin guardrail.

## Run it

The grader runs it as-is with Node 22 (type stripping, no build, no dependencies):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts`. Deterministic: no clock, no randomness, no network.
