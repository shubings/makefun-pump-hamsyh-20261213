// Entry point for the Pump.fun 6h Paper Sprint.
// How it runs: the grader executes `node main.ts` from this repo
// root; this file only wires buildStrategy() from strategy.ts into
// the vendored kit shim, which speaks agent-fun/replay/v2.
// Paper backtest/replay only — simulated trades with paper money,
// no wallet connection and no real funds at risk.

import { runBot } from './vendor/makefun-bot.ts';
import { buildStrategy } from './strategy.ts';

await runBot(buildStrategy());
