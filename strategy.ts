// Second-dip runner strategy for the Pump.fun 6H Paper Sprint.
//
// The hello/batch/orders/slot protocol is handled by the vendored SDK; this
// file only decides which orders to return for each batch.
//
// Design: most pump.fun launches die, and chasing the first vertical candle
// pays the worst price on the curve. So this bot waits for proof first and a
// discount second. A coin must show broad demand (at least 40 distinct
// buyers and 8-48 SOL of real quote reserve) while still young (under ~450
// slots old), then pull back to at most 85% of its peak price, while the
// last ~120 slots still show heavy net buying (at least 2.5 SOL bought,
// sells no more than 70% of buys, price not already vertical again). One
// clip per coin, sized at the harness cap (1% of real reserve) clipped to
// 0.5 SOL, at most 5 open positions. Exits are mechanical: +80%
// take-profit, a trailing stop armed at +25% that exits on a fall to 75%
// of the peak mark, a tight -14% hard stop, creator dump, flow fade after
// a run, staleness, and a 1,200-slot max hold. The tighter stop and shorter
// hold versus a first draft were kept after local dev grading: on this
// tape, positions that have not worked quickly rarely recover.
//
// Guardrail: the minimum bar is a >=0.01 SOL round trip on >=20 coins with
// max drawdown <= 50%. Entry stakes are kept at >=0.015 SOL normally, and
// if completed-plus-open round trips fall behind the pace a 6h window
// (~54k slots) needs, the entry gates loosen in three steps so the bar is
// never forfeited for lack of trades.
//
// Determinism: no clock, no randomness, no network. Order amounts are
// integer lamports (bigint); ratios are IEEE numbers derived only from
// event data, and candidate ties break by mint string order, so the two
// grading executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- entry tunables -------------------------------------------------------
const STAKE_CEILING = 500_000_000n; // 0.5 SOL per clip at most
const MIN_STAKE = 15_000_000n; // 0.015 SOL; clears the 0.01 SOL round-trip bar
const MIN_RESERVE_SOL = 8;
const MAX_RESERVE_SOL = 48;
const MIN_BUYERS = 40;
const MIN_BUYS = 40;
const MAX_AGE_SLOTS = 450; // still young: roughly the first three minutes
const FLOW_SLOTS = 120; // recent-flow window, roughly 48 seconds
const MIN_FLOW_BUY_SOL = 2.5;
const MAX_FLOW_SELL_SHARE = 0.7;
const MIN_FLOW_RISE = -0.1; // not in freefall right now
const MAX_FLOW_RISE = 0.5; // not already vertical again
const MIN_FROM_PEAK = 0; // no floor: the flow gates police collapses
const MAX_FROM_PEAK = 0.85; // require at least a 15% pullback from the peak
const BUY_SLIPPAGE_BPS = 1_500;
const RETRY_COOLDOWN_SLOTS = 250;

// ---- exit tunables --------------------------------------------------------
const SELL_SLIPPAGE_BPS = 4_000; // exits must land even into a dump
const TAKE_PROFIT_RATIO = 1.8;
const TRAIL_ARM_RATIO = 1.25;
const TRAIL_KEEP = 0.75; // exit when the mark falls to 75% of its peak ratio
const STOP_RATIO = 0.86;
const MAX_HOLD_SLOTS = 1_200;
const STALE_SLOTS = 600;

// ---- guardrail pacing -----------------------------------------------------
const WINDOW_SLOTS = 54_000; // 6h at roughly 2.5 slots per second
const ROUND_TRIP_TARGET = 20;

interface MintStats {
  creator: string;
  createdSlot: number;
  launchPrice: number;
  peakPrice: number;
  buyers: Set<string>;
  buyCount: number;
  buyVol: number; // lamports as a number; far inside safe-integer range
  sellVol: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  // Exact recent-flow queue, pruned to FLOW_SLOTS, with running sums so a
  // rarely-traded coin cannot pass off lifetime volume as fresh inflow.
  flow: { slot: number; amount: number; isBuy: boolean }[];
  flowHead: number;
  flowBuy: number;
  flowSell: number;
  // Sparse price anchors for the flow-window rise calculation.
  anchors: { slot: number; price: number }[];
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  creatorDumped: boolean;
}

function scaledPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return (Number(virtualQuote) / Number(virtualToken)) * 1e12;
}

export function createBot() {
  const stats = new Map<string, MintStats>();
  const meta = new Map<string, PositionMeta>();
  const closed = new Set<string>(); // exited once: never re-enter the coin
  const pendingSell = new Set<string>();
  const lastAttempt = new Map<string, number>();
  const roundTripped = new Set<string>();
  let firstSlot = -1;

  function statsFor(mint: string, slot: number): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        creator: '',
        createdSlot: slot,
        launchPrice: 0,
        peakPrice: 0,
        buyers: new Set<string>(),
        buyCount: 0,
        buyVol: 0,
        sellVol: 0,
        creatorSold: false,
        lastTradeSlot: slot,
        flow: [],
        flowHead: 0,
        flowBuy: 0,
        flowSell: 0,
        anchors: [],
      };
      stats.set(mint, s);
    }
    return s;
  }

  // Recent flow ending at this slot, plus price change across the window.
  function recentFlow(s: MintStats, slot: number, price: number) {
    while (s.flowHead < s.flow.length && s.flow[s.flowHead].slot < slot - FLOW_SLOTS) {
      const old = s.flow[s.flowHead];
      if (old.isBuy) s.flowBuy -= old.amount;
      else s.flowSell -= old.amount;
      s.flowHead += 1;
    }
    if (s.flowHead > 512) {
      s.flow.splice(0, s.flowHead);
      s.flowHead = 0;
    }
    let basePrice = 0;
    for (let i = s.anchors.length - 1; i >= 0; i--) {
      if (s.anchors[i].slot <= slot - FLOW_SLOTS) {
        if (s.anchors[i].slot >= slot - FLOW_SLOTS * 5) basePrice = s.anchors[i].price;
        break;
      }
    }
    if (basePrice === 0 && s.anchors.length > 0) basePrice = s.anchors[0].price;
    return {
      buySol: s.flowBuy / 1e9,
      sellSol: s.flowSell / 1e9,
      rise: basePrice > 0 ? price / basePrice - 1 : 0,
    };
  }

  // Estimated net proceeds of selling the whole holding into the curve now,
  // as a ratio to cost: constant-product proceeds less the ~1.25%
  // protocol-plus-creator fee stack.
  function markRatio(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return 1;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0) return 1;
    const gross = (vq * tokens) / (vt + tokens);
    return (gross * 0.9875) / Number(pos.cost_lamports);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];
      const tradedNow = new Set<string>();

      // --- ingest this batch's events into per-mint statistics ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint, e.slot);
          s.creator = e.creator;
          s.createdSlot = e.slot;
          s.launchPrice = scaledPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          s.peakPrice = s.launchPrice;
          s.anchors.push({ slot: e.slot, price: s.launchPrice });
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint, e.slot);
          if (s.creator === '') s.creator = e.creator;
          const amount = Number(BigInt(e.quote_amount));
          if (e.is_buy) {
            s.buyCount += 1;
            s.buyVol += amount;
            if (s.buyers.size < 400) s.buyers.add(e.user);
          } else {
            s.sellVol += amount;
            if (e.user === s.creator || e.user === e.creator) {
              s.creatorSold = true;
              const m = meta.get(e.mint);
              if (m !== undefined) m.creatorDumped = true;
            }
          }
          s.lastTradeSlot = e.slot;
          s.flow.push({ slot: e.slot, amount, isBuy: e.is_buy });
          if (e.is_buy) s.flowBuy += amount;
          else s.flowSell += amount;
          tradedNow.add(e.mint);
          const price = scaledPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (s.launchPrice === 0) s.launchPrice = price;
          if (price > s.peakPrice) s.peakPrice = price;
          s.anchors.push({ slot: e.slot, price });
          // Bound the anchor list: keep one anchor at or before the window
          // edge and drop everything older.
          while (s.anchors.length > 2 && s.anchors[1].slot < slot - FLOW_SLOTS * 4) {
            s.anchors.shift();
          }
        }
      }

      // --- fold fills into bookkeeping ---
      for (const f of batch.fills) {
        if (f.side === 'sell') {
          pendingSell.delete(f.mint);
          if (f.status === 'filled') {
            roundTripped.add(f.mint);
            if (!state.positions.has(f.mint)) {
              meta.delete(f.mint);
              closed.add(f.mint);
            }
          }
        } else if (f.status === 'filled' && !meta.has(f.mint)) {
          meta.set(f.mint, { entrySlot: slot, peakRatio: 1, creatorDumped: false });
        }
      }
      for (const mint of state.positions.keys()) {
        if (!meta.has(mint)) {
          meta.set(mint, { entrySlot: slot, peakRatio: 1, creatorDumped: false });
        }
      }

      // --- exits first: freeing a position slot beats a new entry ---
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const m = meta.get(mint)!;
        const ratio = markRatio(state, mint);
        if (ratio > m.peakRatio) m.peakRatio = ratio;
        const s = stats.get(mint);
        const price = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const flow = s === undefined ? { buySol: 0, sellSol: 0, rise: 0 } : recentFlow(s, slot, price);
        const fade = m.peakRatio >= 1.15 && ratio <= 1.03 && flow.sellSol > flow.buySol;
        const stale = s !== undefined && slot - s.lastTradeSlot >= STALE_SLOTS;
        const exit =
          m.creatorDumped ||
          ratio >= TAKE_PROFIT_RATIO ||
          (m.peakRatio >= TRAIL_ARM_RATIO && ratio <= m.peakRatio * TRAIL_KEEP) ||
          ratio <= STOP_RATIO ||
          slot - m.entrySlot >= MAX_HOLD_SLOTS ||
          stale ||
          fade;
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: state.positions.get(mint)!.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pendingSell.add(mint);
        }
      }

      // --- guardrail pacing: loosen gates if round trips lag the window ---
      const elapsed = slot - firstSlot;
      const paceNeeded = Math.min(
        ROUND_TRIP_TARGET,
        Math.floor((ROUND_TRIP_TARGET * elapsed) / WINDOW_SLOTS),
      );
      const have = roundTripped.size + state.positions.size;
      const behind = have < paceNeeded;
      const desperate = elapsed > WINDOW_SLOTS * 0.75 && have < ROUND_TRIP_TARGET;
      const minBuyers = desperate ? 5 : behind ? 10 : MIN_BUYERS;
      const minBuys = desperate ? 7 : behind ? 13 : MIN_BUYS;
      const minReserve = desperate ? 1.0 : behind ? 1.6 : MIN_RESERVE_SOL;
      const minFlowBuy = desperate ? 0.15 : behind ? 0.4 : MIN_FLOW_BUY_SOL;
      const maxFromPeak = desperate ? 1.0 : behind ? 0.95 : MAX_FROM_PEAK;
      const minStake = desperate ? 10_000_000n : behind ? 14_000_000n : MIN_STAKE;

      // --- fresh entries, best score first, mint order breaking ties ---
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();

      interface Candidate {
        mint: string;
        score: number;
        stake: bigint;
      }
      const candidates: Candidate[] = [];

      for (const mint of [...tradedNow].sort()) {
        if (closed.has(mint) || pendingSell.has(mint) || state.positions.has(mint)) continue;
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (s === undefined || curve === undefined || curve.complete) continue;
        const age = slot - s.createdSlot;
        if (age < 0 || age > MAX_AGE_SLOTS) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < minReserve || reserveSol > MAX_RESERVE_SOL) continue;
        if (s.buyers.size < minBuyers || s.buyCount < minBuys) continue;
        if (s.buyVol <= 0) continue;
        const price = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const fromPeak = s.peakPrice > 0 ? price / s.peakPrice : 1;
        if (fromPeak < MIN_FROM_PEAK || fromPeak > maxFromPeak) continue;
        const flow = recentFlow(s, slot, price);
        if (flow.buySol < minFlowBuy) continue;
        if (flow.sellSol > MAX_FLOW_SELL_SHARE * flow.buySol) continue;
        if (flow.rise < MIN_FLOW_RISE || flow.rise > MAX_FLOW_RISE) continue;
        const attempted = lastAttempt.get(mint);
        if (attempted !== undefined && slot - attempted < RETRY_COOLDOWN_SLOTS) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = cap < STAKE_CEILING ? cap : STAKE_CEILING;
        if (stake < minStake) continue;
        // Breadth of demand first, then live inflow, then dip depth; heavy
        // lifetime churn counts against the coin.
        const score =
          s.buyers.size * 1.2 +
          flow.buySol * 5 +
          (1 - fromPeak) * 40 +
          reserveSol * 0.3 -
          (s.sellVol / s.buyVol) * 12;
        candidates.push({ mint, score, stake });
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slotsFree <= 0) break;
        if (freeCash < c.stake + txFee) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: c.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= c.stake + txFee;
        slotsFree -= 1;
        lastAttempt.set(c.mint, slot);
      }

      return orders;
    },
  };
}
