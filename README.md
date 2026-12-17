# Second-Dip Paper Trader

[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/cryptocollectorid/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/cryptocollectorid/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the
[Pump.fun 6H Paper Sprint on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123).
Paper money only; it trades against the house replay harness, never with
real funds.

## The idea

Brand-new pump.fun curves mostly die immediately or run straight up and
then give back a chunk of the move. This bot waits for the first real
pullback on a coin that has already proved it can attract a crowd, and
only buys when fresh buy flow is arriving into that dip:

- coin age at most 450 slots;
- at least 40 distinct buyers so far;
- real SOL reserve between 8 and 48 SOL;
- price pulled back to at most 85% of its peak (but not collapsed);
- at least 2.5 SOL of buy flow in the last 120 slots, without sellers
  overwhelming that flow, and the creator not already dumping.

Stake is capped at 1% of the curve's real reserve and at 0.5 SOL, one
round trip per coin, at most five positions open at once.

## Exits

Every position is managed mechanically, judged on estimated net proceeds
versus cost:

- take profit at +80%;
- trailing stop armed at +25%, exiting if value falls to 75% of its peak;
- stop loss at -14%;
- creator dumping 0.75 SOL or more after entry;
- buy flow fading while the trade is not winning;
- stale price (no trades, or no progress after 600 slots);
- hard maximum hold of 1200 slots.

## Pacing

The guardrail asks for at least 20 round trips on distinct coins. If the
strict entry gate is producing trades too slowly relative to elapsed
slots, the gate loosens in steps (younger-but-thinner dips, lower flow
bar) instead of finishing the window sitting in cash.

## Layout

- `main.ts` — entrypoint; joins the vendored shim to the strategy.
- `strategy.ts` — the whole strategy: watchlist, entry gate, exits, pacing.
- `vendor/makefun-bot.ts` — the kit's bot shim (hello / batch / orders
  wire protocol), vendored unchanged.

The bot is fully deterministic: no clock, no randomness, no network, no
environment reads. The same batches in the same slot order always produce
the same orders.

## License

MIT. See `LICENSE`.
