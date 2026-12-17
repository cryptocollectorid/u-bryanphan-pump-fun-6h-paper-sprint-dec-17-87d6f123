// Entrypoint for the second-dip paper trader.
//
// The harness speaks first with a hello line, then sends one batch per
// slot and expects exactly one reply of orders back for that slot. All of
// the wire handling lives in the vendored shim; all of the judgement lives
// in strategy.ts. This file only joins the two together, which keeps the
// strategy easy to reason about (and to grade) on its own.
//
// Determinism note: nothing here reads a clock, the environment, the
// network or a random source. The same hello and the same batches in the
// same slot order always produce the same orders, which the replay grader
// requires -- it executes every entry twice and compares the action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createSecondDipBot } from './strategy.ts';

const bot = createSecondDipBot();

await runBot({
  onHello(state) {
    bot.onHello(state);
  },
  onBatch(state, batch) {
    // One batch in, one list of orders out. Exits are decided before
    // entries inside the strategy, so a slot that closes a trade can also
    // open the next one without breaching the open-position cap.
    return bot.onBatch(state, batch);
  },
  onDone() {
    // The harness flattens whatever is still open at the end of the
    // window; there is no reply to send and nothing to clean up.
  },
});
