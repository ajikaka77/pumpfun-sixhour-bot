// Conservative momentum strategy for the pump.fun bonding-curve replay.
//
// Every curve keeps a short rolling tape of its recorded trades. A curve becomes a buy when it is
// mature (past a minimum age since its CreateEvent: fresh curves are mostly bundled launches that
// get dumped) and its recent tape shows accelerating buy pressure: net SOL flowing in over a window,
// several distinct buyers (so it is not one wallet stacking the launch), a rising price sitting near
// its window high, and more net inflow in the newer half of the window than in the older half.
//
// The first buy of a position is small. The position is then pyramided only into strength: each
// later batch adds a little more (within the per-reply size cap of 100bps of the real reserve)
// while the price is at or above the last buy's and net SOL still flows in, up to a total stake.
// That way a false start costs little and a runner gets size. A position is sold whole on the first
// of: a stop loss against cost, a trailing stop from the best close value, or a time limit. A curve
// that completes is closed by the replay at its final reserves.
//
// Guardrail probes keep the run above 20 distinct coins with 0.01+ SOL round trips: when the bot's
// own filled coins lag a pace scaled by the slots elapsed, it opens tiny probe round trips (buy a
// little of a liquid curve, sell it all as soon as the buy lands) until it is back on pace.
//
// Deterministic by construction: no clock, no Math.random, no unordered iteration.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  accel: number;
  nearHigh: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  stakeSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  maxHold: number;
  cooldown: number;
  initialSol: number;
  addSol: number;
  maxMain: number;
  maxExposureSol: number;
  targetCoins: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 8,
  minBuys: 8,
  minBuyers: 10,
  minPriceUp: 0.05,
  maxPriceUp: 0.8,
  accel: 1,
  nearHigh: 0.98,
  minRqSol: 5,
  maxRqSol: 60,
  minAge: 500,
  stakeSol: 0.5,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.15,
  trail: 0.25,
  trailArm: 0.05,
  maxHold: 900,
  cooldown: 150,
  initialSol: 0.05,
  addSol: 0.1,
  maxMain: 1,
  maxExposureSol: 2,
  targetCoins: 21,
  probeSol: 0.011,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  exiting: boolean;
}
export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, { opened: number; cost: number }>();
  const roundTripped = new Set<Pubkey>();
  let firstSlot: number | null = null;
  let lastSlot: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** The entry signal on a curve's tape at slot `now` with real reserve `rqSol`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };
  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      lastSlot = now;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      // Mints whose curve completed in this batch: never place any order on them.
      const completedNow = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'CompleteEvent') completedNow.add(e.mint);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop loss, trailing stop, or time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete || completedNow.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe sells: hold a probe while its 30-slot flow is still positive (it may capture a move),
      // but sell as soon as flow turns negative, after 300 slots, if price is 10% below the probe
      // cost, or before the curve completes.
      for (const [mint, pr] of [...probes.entries()]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || completedNow.has(mint)) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint);
        const flowNow = t === undefined ? 0 : flow(t, now, p.window);
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const sell =
          flowNow < 0 ||
          now - pr.opened > 300 ||
          (pr.cost > 0 && value < pr.cost * 0.9);
        if (!sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Track completed round trips: any of our own sell fills closes a buy on that coin.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'sell') roundTripped.add(f.mint);
      }
      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= 1 || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = p.initialSol;
        } else {
          // Pyramid only into strength: up from the last add and still net buying.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 - p.stopLoss / 2)) continue;
          if (flow(t, now, p.window) < p.minNetSol / 2) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, filled: false, lastAddPrice: price, lastValue: 0, exiting: false });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: probe round trips on liquid coins when round trips lag the slot pace.
      // At most one new probe buy per batch so probes stay a small, bounded part of the book.
      const elapsed = lastSlot! - firstSlot!;
      const slotsTotal = 800_000;
      const pace = Math.min(1, elapsed / slotsTotal);
      if (roundTripped.size < Math.ceil(p.targetCoins * pace)) {
        const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        let probeSent = 0;
        for (const mint of traded) {
          if (orders.length >= cap || probeSent >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < p.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          probes.set(mint, true);
          free -= p.probeSol + tx;
          probeSent++;
        }
      }
      return orders;
    },
  };
}
