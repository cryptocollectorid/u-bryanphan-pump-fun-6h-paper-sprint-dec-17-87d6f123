// Second-dip paper trader for the pump.fun replay harness.
//
// Idea, in one paragraph: most brand-new curves either die in the first
// minute or run straight up and then hand back a chunk of the move. The
// interesting moment is the first real pullback on a coin that already
// proved it can attract a crowd -- dozens of distinct buyers, a reserve
// that is no longer dust, and fresh buy flow arriving into the dip rather
// than only sellers leaving. This bot waits for that shape, risks a small
// slice of the curve's own reserve, and then manages the exit mechanically:
// a hard take-profit, a trailing stop once the trade has paid for itself,
// a fixed stop-loss, and a handful of "the story changed" exits (creator
// dumping, flow fading, price going stale, maximum holding time).
//
// Everything here is a pure function of the hello / batch / orders / slot
// stream the harness sends. No clock, no randomness, no network, no files:
// two runs over the same batches must produce byte-identical orders.

import type {
  Batch,
  BotState,
  OrderInput,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry gate (the strict, first-choice shape) ---------------------------
const ENTRY_MAX_AGE_SLOTS = 450; // coin must still be young
const ENTRY_MIN_BUYERS = 40; // distinct wallets that have bought
const ENTRY_MIN_RESERVE_SOL = 8; // real quote reserve, lower bound
const ENTRY_MAX_RESERVE_SOL = 48; // real quote reserve, upper bound
const ENTRY_MAX_OF_PEAK = 0.85; // price at or below 85% of its peak
const ENTRY_MIN_OF_PEAK = 0.32; // ...but not a collapsed corpse either
const FLOW_WINDOW_SLOTS = 120; // look-back for buy flow
const ENTRY_MIN_FLOW_SOL = 2.5; // buy flow inside that window

// ---- sizing -----------------------------------------------------------------
const STAKE_RESERVE_FRACTION = 0.01; // 1% of real reserve (the harness cap)
const STAKE_MAX_SOL = 0.5;
const STAKE_MIN_SOL = 0.02; // comfortably above the 0.01 round-trip floor

// ---- exit rules ---------------------------------------------------------------
const TAKE_PROFIT_RATIO = 1.8; // +80% versus cost
const TRAIL_ARM_RATIO = 1.25; // trailing stop arms at +25%
const TRAIL_KEEP_OF_PEAK = 0.75; // exit if value falls to 75% of its peak
const STOP_LOSS_RATIO = 0.86; // -14% versus cost
const MAX_HOLD_SLOTS = 1200;
const CREATOR_DUMP_SOL = 0.75; // creator selling this much after entry
const FADE_MIN_HOLD_SLOTS = 180;
const FADE_MAX_FLOW_SOL = 0.4; // buy flow dried up ...
const FADE_MAX_RATIO = 1.1; // ...and the trade is not winning anyway
const STALE_NO_TRADE_SLOTS = 240; // nobody has traded it for a while
const STALE_PROGRESS_SLOTS = 600; // held this long ...
const STALE_PROGRESS_RATIO = 1.08; // ...without ever really working

// ---- pacing guardrail ---------------------------------------------------------
// The guardrail wants at least 20 round trips on distinct coins. If the
// strict gate is producing trades too slowly for the clock the replay is
// on, the gate loosens in steps instead of finishing the window in cash.
const PACING_TARGET_TRIPS = 20;
const PACING_WINDOW_SLOTS = 54_000; // roughly six hours of slots

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2500; // exits are urgent; do not haggle

interface FlowTick {
  slot: number;
  sol: number;
}

interface CoinWatch {
  mint: string;
  bornSlot: number | null;
  creator: string | null;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  buyers: Set<string>;
  buyTicks: FlowTick[];
  buyTickHead: number;
  buyFlowSol: number;
  sellTicks: FlowTick[];
  sellTickHead: number;
  sellFlowSol: number;
  creatorSoldSol: number;
  complete: boolean;
}

interface OpenTrade {
  mint: string;
  entrySlot: number;
  peakRatio: number;
  creatorSoldAtEntry: number;
  lastSellAttemptSlot: number;
}

interface Gate {
  maxAgeSlots: number;
  minBuyers: number;
  minReserveSol: number;
  maxReserveSol: number;
  maxOfPeak: number;
  minFlowSol: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

// Estimated SOL back from selling `tokens` into the curve, before fees.
// Constant-product: the curve pays virtualQuote * t / (virtualToken + t).
function sellProceedsSol(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
): number {
  if (tokens <= 0n || virtualQuote <= 0n || virtualToken <= 0n) return 0;
  const quote = Number(virtualQuote);
  const tokenSide = Number(virtualToken);
  const mine = Number(tokens);
  return (quote * mine) / (tokenSide + mine) / LAMPORTS;
}

export function createSecondDipBot() {
  const watch = new Map<string, CoinWatch>();
  const open = new Map<string, OpenTrade>();
  const finished = new Set<string>(); // one round trip per coin, then done
  const buyCooldownUntil = new Map<string, number>();
  let firstSlot: number | null = null;
  let completedTrips = 0;
  let lastPruneSlot = -1;

  function watchFor(mint: string): CoinWatch {
    let coin = watch.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        bornSlot: null,
        creator: null,
        peakPrice: 0,
        lastPrice: 0,
        lastTradeSlot: -1,
        buyers: new Set<string>(),
        buyTicks: [],
        buyTickHead: 0,
        buyFlowSol: 0,
        sellTicks: [],
        sellTickHead: 0,
        sellFlowSol: 0,
        creatorSoldSol: 0,
        complete: false,
      };
      watch.set(mint, coin);
    }
    return coin;
  }

  function trimFlow(coin: CoinWatch, nowSlot: number): void {
    const cutoff = nowSlot - FLOW_WINDOW_SLOTS;
    while (
      coin.buyTickHead < coin.buyTicks.length &&
      coin.buyTicks[coin.buyTickHead].slot <= cutoff
    ) {
      coin.buyFlowSol -= coin.buyTicks[coin.buyTickHead].sol;
      coin.buyTickHead += 1;
    }
    while (
      coin.sellTickHead < coin.sellTicks.length &&
      coin.sellTicks[coin.sellTickHead].slot <= cutoff
    ) {
      coin.sellFlowSol -= coin.sellTicks[coin.sellTickHead].sol;
      coin.sellTickHead += 1;
    }
    // Occasionally drop the consumed prefix so arrays stay short.
    if (coin.buyTickHead > 256) {
      coin.buyTicks = coin.buyTicks.slice(coin.buyTickHead);
      coin.buyTickHead = 0;
    }
    if (coin.sellTickHead > 256) {
      coin.sellTicks = coin.sellTicks.slice(coin.sellTickHead);
      coin.sellTickHead = 0;
    }
    if (coin.buyFlowSol < 0) coin.buyFlowSol = 0;
    if (coin.sellFlowSol < 0) coin.sellFlowSol = 0;
  }

  // How far behind the 20-trip pace are we? 0 = on pace, higher = hungrier.
  function pacingPressure(nowSlot: number): number {
    if (firstSlot === null) return 0;
    const elapsed = Math.max(0, nowSlot - firstSlot);
    const expected =
      (PACING_TARGET_TRIPS * Math.min(elapsed, PACING_WINDOW_SLOTS)) /
      PACING_WINDOW_SLOTS;
    const underway = completedTrips + open.size;
    return expected - underway;
  }

  function currentGate(nowSlot: number): Gate {
    const behind = pacingPressure(nowSlot);
    // Tuning note: loosening early bought quantity at the expense of
    // quality in dev grading, so the gate now only relaxes when the
    // shortfall is large enough to threaten the 20-trip guardrail.
    if (behind > 10) {
      // Badly behind: take younger-but-thinner dips rather than sit out.
      return {
        maxAgeSlots: 1200,
        minBuyers: 18,
        minReserveSol: 4,
        maxReserveSol: 80,
        maxOfPeak: 0.93,
        minFlowSol: 1.0,
      };
    }
    if (behind > 7) {
      return {
        maxAgeSlots: 800,
        minBuyers: 26,
        minReserveSol: 5,
        maxReserveSol: 64,
        maxOfPeak: 0.9,
        minFlowSol: 1.6,
      };
    }
    if (behind > 4) {
      return {
        maxAgeSlots: 600,
        minBuyers: 32,
        minReserveSol: 6,
        maxReserveSol: 56,
        maxOfPeak: 0.88,
        minFlowSol: 2.0,
      };
    }
    return {
      maxAgeSlots: ENTRY_MAX_AGE_SLOTS,
      minBuyers: ENTRY_MIN_BUYERS,
      minReserveSol: ENTRY_MIN_RESERVE_SOL,
      maxReserveSol: ENTRY_MAX_RESERVE_SOL,
      maxOfPeak: ENTRY_MAX_OF_PEAK,
      minFlowSol: ENTRY_MIN_FLOW_SOL,
    };
  }

  function ingest(batch: Batch): Set<string> {
    const boughtThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const coin = watchFor(event.mint);
        coin.bornSlot = event.slot;
        coin.creator = event.creator;
        const px = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (px > 0) {
          coin.lastPrice = px;
          if (px > coin.peakPrice) coin.peakPrice = px;
        }
        coin.lastTradeSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const coin = watchFor(event.mint);
        if (coin.creator === null) coin.creator = event.creator;
        const px = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (px > 0) {
          coin.lastPrice = px;
          if (px > coin.peakPrice) coin.peakPrice = px;
        }
        coin.lastTradeSlot = event.slot;
        const sizeSol = Number(BigInt(event.quote_amount)) / LAMPORTS;
        if (event.is_buy) {
          coin.buyers.add(event.user);
          coin.buyTicks.push({ slot: event.slot, sol: sizeSol });
          coin.buyFlowSol += sizeSol;
          boughtThisBatch.add(event.mint);
        } else {
          coin.sellTicks.push({ slot: event.slot, sol: sizeSol });
          coin.sellFlowSol += sizeSol;
          if (coin.creator !== null && event.user === coin.creator) {
            coin.creatorSoldSol += sizeSol;
          }
        }
      } else {
        const coin = watchFor(event.mint);
        coin.complete = true;
      }
    }
    return boughtThisBatch;
  }

  function noteFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          const coin = watch.get(fill.mint);
          open.set(fill.mint, {
            mint: fill.mint,
            entrySlot: fill.slot,
            peakRatio: 1,
            creatorSoldAtEntry: coin ? coin.creatorSoldSol : 0,
            lastSellAttemptSlot: -100,
          });
        } else {
          // Rejected or failed: the shape may still be there shortly,
          // but do not spam the same coin every slot.
          buyCooldownUntil.set(fill.mint, batch.slot + 40);
        }
      } else if (fill.status === 'filled') {
        if (open.delete(fill.mint)) completedTrips += 1;
        finished.add(fill.mint);
      }
    }
  }

  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const coin = watch.get(mint);
      if (curve === undefined || curve.complete) continue;
      let trade = open.get(mint);
      if (trade === undefined) {
        // A position we somehow did not record (defensive): adopt it now.
        trade = {
          mint,
          entrySlot: batch.slot,
          peakRatio: 1,
          creatorSoldAtEntry: coin ? coin.creatorSoldSol : 0,
          lastSellAttemptSlot: -100,
        };
        open.set(mint, trade);
      }
      if (batch.slot - trade.lastSellAttemptSlot < 4) continue;
      const costSol = solOf(holding.cost_lamports);
      if (costSol <= 0) continue;
      const gross = sellProceedsSol(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.token_amount,
      );
      // Curve fees on the way out are roughly 1.25%; judge on net value.
      const ratio = (gross * 0.9875) / costSol;
      if (ratio > trade.peakRatio) trade.peakRatio = ratio;
      const heldSlots = batch.slot - trade.entrySlot;
      if (coin) trimFlow(coin, batch.slot);

      let reason: string | null = null;
      if (ratio >= TAKE_PROFIT_RATIO) reason = 'take-profit';
      else if (ratio <= STOP_LOSS_RATIO) reason = 'stop-loss';
      else if (
        trade.peakRatio >= TRAIL_ARM_RATIO &&
        ratio <= trade.peakRatio * TRAIL_KEEP_OF_PEAK
      ) {
        reason = 'trailing-stop';
      } else if (
        coin !== undefined &&
        coin.creatorSoldSol - trade.creatorSoldAtEntry >= CREATOR_DUMP_SOL
      ) {
        reason = 'creator-dump';
      } else if (heldSlots >= MAX_HOLD_SLOTS) reason = 'max-hold';
      else if (
        coin !== undefined &&
        batch.slot - coin.lastTradeSlot >= STALE_NO_TRADE_SLOTS &&
        heldSlots >= STALE_NO_TRADE_SLOTS
      ) {
        reason = 'stale-no-trades';
      } else if (
        heldSlots >= STALE_PROGRESS_SLOTS &&
        trade.peakRatio < STALE_PROGRESS_RATIO
      ) {
        reason = 'stale-no-progress';
      } else if (
        coin !== undefined &&
        heldSlots >= FADE_MIN_HOLD_SLOTS &&
        coin.buyFlowSol < FADE_MAX_FLOW_SOL &&
        ratio < FADE_MAX_RATIO
      ) {
        reason = 'flow-fade';
      }

      if (reason !== null) {
        trade.lastSellAttemptSlot = batch.slot;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
    return orders;
  }

  function entryOrders(
    state: BotState,
    batch: Batch,
    boughtThisBatch: Set<string>,
    alreadyOrdering: number,
  ): OrderInput[] {
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const orderRoom = state.hello.caps.max_orders_per_batch - alreadyOrdering;
    const slotsFree = Math.min(room, orderRoom);
    if (slotsFree <= 0) return [];
    const gate = currentGate(batch.slot);
    const freeCashSol = solOf(state.freeCashLamports());

    interface Candidate {
      mint: string;
      score: number;
      stakeSol: number;
    }
    const candidates: Candidate[] = [];

    for (const mint of boughtThisBatch) {
      if (finished.has(mint) || open.has(mint) || state.positions.has(mint)) continue;
      const cooldown = buyCooldownUntil.get(mint);
      if (cooldown !== undefined && batch.slot < cooldown) continue;
      const coin = watch.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;
      if (coin.bornSlot === null) continue;
      const age = batch.slot - coin.bornSlot;
      if (age < 0 || age > gate.maxAgeSlots) continue;
      if (coin.buyers.size < gate.minBuyers) continue;
      const reserveSol = solOf(curve.real_quote_reserves);
      if (reserveSol < gate.minReserveSol || reserveSol > gate.maxReserveSol) continue;
      if (coin.peakPrice <= 0 || coin.lastPrice <= 0) continue;
      const ofPeak = coin.lastPrice / coin.peakPrice;
      if (ofPeak > gate.maxOfPeak || ofPeak < ENTRY_MIN_OF_PEAK) continue;
      trimFlow(coin, batch.slot);
      if (coin.buyFlowSol < gate.minFlowSol) continue;
      // Heavy selling into the dip is normal -- that is what makes it a
      // dip -- and dev grading punished filtering it out. Only refuse
      // outright capitulation, where sellers dwarf the returning buyers.
      if (coin.sellFlowSol > coin.buyFlowSol * 1.5) continue;
      // Note: creator selling before entry does not poison the setup.
      // Dev grading showed those coins are often exactly the ones with a
      // real crowd; only a fresh dump after we are in ends the trade.

      const stakeSol = Math.min(
        STAKE_MAX_SOL,
        reserveSol * STAKE_RESERVE_FRACTION,
        freeCashSol * 0.25,
      );
      if (stakeSol < STAKE_MIN_SOL) continue;
      // Rank: strong fresh flow per unit of reserve first, then crowd
      // size, then a deeper (but not broken) pullback.
      const score =
        coin.buyFlowSol / Math.max(reserveSol, 1) +
        coin.buyers.size / 400 +
        (1 - ofPeak) * 0.35;
      candidates.push({ mint, score, stakeSol });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    const orders: OrderInput[] = [];
    for (const candidate of candidates.slice(0, slotsFree)) {
      // Stay a hair under the 1%-of-reserve cap: reserves move between
      // the decision slot and the fill slot two slots later.
      const lamports = BigInt(Math.floor(candidate.stakeSol * LAMPORTS * 0.98));
      if (lamports <= 0n) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: lamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  function pruneWatch(nowSlot: number): void {
    if (nowSlot - lastPruneSlot < 500) return;
    lastPruneSlot = nowSlot;
    for (const [mint, coin] of watch) {
      if (open.has(mint)) continue;
      const reference = coin.bornSlot ?? coin.lastTradeSlot;
      // Young-coin strategy: anything far past entry age is dead weight,
      // unless pacing has loosened the gate a long way.
      if (nowSlot - reference > 4000) watch.delete(mint);
    }
  }

  return {
    onHello(_state: BotState): void {
      // Nothing to warm up: the first batch starts the clock that the
      // pacing guardrail measures against.
    },
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      noteFills(batch);
      const boughtThisBatch = ingest(batch);
      const exits = exitOrders(state, batch);
      const entries = entryOrders(state, batch, boughtThisBatch, exits.length);
      pruneWatch(batch.slot);
      return [...exits, ...entries];
    },
  };
}
