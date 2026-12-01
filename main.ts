// Entry point for the make.fun "Six-Hour Pump.fun Paper Trading Sprint".
// Runs as `node /bot/main.ts` under Node 22 with no build step. The strategy lives in
// strategy.ts; the SDK shim is vendored at vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
