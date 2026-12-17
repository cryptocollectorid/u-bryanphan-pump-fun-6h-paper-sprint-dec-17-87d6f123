// Entrypoint for the Pump.fun 6H Paper Sprint (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`: the hello handshake, batch loop and
// orders reply live in the vendored SDK shim (vendor/makefun-bot.ts, copied
// byte for byte from the competition kit), and the trading decisions for
// each slot batch live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
