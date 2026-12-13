# makefun-pump-hamsyh-20261213

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shubings/makefun-pump-hamsyh-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shubings/makefun-pump-hamsyh-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (10 SOL paper capital, six-hour forward window, ranked by net PnL, and a paid place needs finishing above holding cash). It never chases a curve that has already run: entries come from accumulation (steady net inflow from many buyers while the price barely moves), deep-drawdown reclaims that are turning back up, creator re-buys after launch, and quiet launches. Tickets start at 0.3 SOL and pyramid into strength up to 1.4 SOL per position under a 150 bps buy-slippage guard; exits combine a 12% stop, a 6% scalp, a trailing stop, flow-fade and stale-tape cuts, a 20-slot time stop, and riding near-completion curves. Paced 0.011 SOL probes keep the 20-coin round-trip guardrail satisfied. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The grader speaks `agent-fun/replay/v2` over stdin/stdout; `strategy.ts` holds the strategy and `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
