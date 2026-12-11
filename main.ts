// Pump.fun Paper Sprint entry: proven-demand momentum with pyramiding and
// decisive exits. Paper money on a chain replay; no real funds, no network.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
