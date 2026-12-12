// Pump.fun 6h paper sprint bot.
//
// Three sleeves share at most five positions:
//   A "graduation momentum": coins whose real SOL reserve is already deep
//      (>= 48 SOL, on the way to bonding-curve completion) with broad,
//      buy-dominated flow over the last 200 slots. Sized up to 0.65 SOL and topped
//      up while the signal holds, because the harness caps one batch's buys
//      at 1% of the real reserve. Wide take-profit, trailing stop, and a
//      hard stop: near graduation the median path keeps rising, but the
//      left tail is a rug, so losers are cut and winners are left alone.
//   B "burst follow": mid-reserve coins with an extremely buy-dominated
//      50-slot burst from many distinct buyers and only a modest price
//      move so far. Smaller size, quicker exits. This sleeve trades often
//      enough to diversify across coins on its own.
//   C "probe": tiny 0.025 SOL positions on liquid coins with mildly
//      positive flow, at most two at a time, until 28 distinct coins have
//      completed or are in a round trip. The competition's minimum bar is
//      20 round trips of at least 0.01 SOL; probes keep the bot above it
//      even in a quiet final window, at a cost of a few thousand lamports
//      of fees each.
//
// Exits value a position at what selling it now would pay (curve impact,
// 1.25% curve fees, tx fee), not at spot price. Entries only fire on a
// slot where the coin actually traded. Everything is deterministic: no
// clock, no environment, no randomness; ties break by mint address.

import { runBot } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const TX_FEE = 105_000;
const FEE_KEEP = 0.9875;

interface Sleeve {
  name: string;
  window: number;
  recent: number;
  reserveMin: number;
  reserveMax: number;
  changeLo: number;
  changeHi: number;
  buyShare: number;
  recentShare: number;
  uniqueBuyers: number;
  recentNet: number;
  drawdownMin: number;
  minTrades: number;
  volumeMin: number;
  sizeSol: number;
  takeProfit: number;
  stopLoss: number;
  trailActivate: number;
  trail: number;
  maxHold: number;
  cooldown: number;
  slippageBps: number;
  addOnMaxCost: number;
  addOnEvery: number;
  maxConcurrent: number;
  roundTripTarget: number;
}

const SLEEVES: Sleeve[] = [
  {
    name: 'graduation', window: 200, recent: 120, reserveMin: 48, reserveMax: 128,
    changeLo: 0, changeHi: 20, buyShare: 0.7, recentShare: 0.4, uniqueBuyers: 16,
    recentNet: 0.5, drawdownMin: -0.2, minTrades: 3, volumeMin: 1, sizeSol: 0.65,
    takeProfit: 0.45, stopLoss: 0.14, trailActivate: 0.2, trail: 0.35,
    maxHold: 1200, cooldown: 10000, slippageBps: 500, addOnMaxCost: 2.75,
    addOnEvery: 30, maxConcurrent: 5, roundTripTarget: 0,
  },
  {
    name: 'burst', window: 50, recent: 50, reserveMin: 25, reserveMax: 65,
    changeLo: -0.05, changeHi: 0.35, buyShare: 0.88, recentShare: 0.75,
    uniqueBuyers: 10, recentNet: -1, drawdownMin: -0.4, minTrades: 3,
    volumeMin: 1, sizeSol: 0.2, takeProfit: 0.22, stopLoss: 0.11,
    trailActivate: 0.05, trail: 0.18, maxHold: 1200, cooldown: 40000,
    slippageBps: 500, addOnMaxCost: 0, addOnEvery: 0, maxConcurrent: 5,
    roundTripTarget: 0,
  },
  {
    name: 'probe', window: 200, recent: 100, reserveMin: 15, reserveMax: 90,
    changeLo: -0.1, changeHi: 1.0, buyShare: 0.45, recentShare: 0.35,
    uniqueBuyers: 3, recentNet: 0, drawdownMin: -0.25, minTrades: 4,
    volumeMin: 0.5, sizeSol: 0.025, takeProfit: 0.1, stopLoss: 0.08,
    trailActivate: 0.08, trail: 0.08, maxHold: 150, cooldown: 1000000,
    slippageBps: 500, addOnMaxCost: 0, addOnEvery: 0, maxConcurrent: 2,
    roundTripTarget: 28,
  },
];

interface Trade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Meta {
  sleeve: Sleeve;
  entrySlot: number;
  entryPrice: number;
  peak: number;
  lastAdd: number;
  selling: boolean;
}

const history = new Map<string, Trade[]>();
const meta = new Map<string, Meta>();
const pendingMeta = new Map<string, Sleeve>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
const boughtSol = new Map<string, number>();

function priceOf(state: any, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function signalScore(sleeve: Sleeve, mint: string, slot: number, reserve: number, price: number): number | null {
  if (reserve < sleeve.reserveMin || reserve > sleeve.reserveMax) return null;
  const trades = history.get(mint) ?? [];
  const win = trades.filter((t) => t.slot >= slot - sleeve.window);
  if (win.length < sleeve.minTrades) return null;
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  let peak = 0;
  for (const t of win) {
    if (t.isBuy) {
      buy += t.sol;
      buyers.add(t.user);
    } else {
      sell += t.sol;
    }
    if (t.price > peak) peak = t.price;
  }
  const total = buy + sell;
  if (total < sleeve.volumeMin || total <= 0) return null;
  const share = buy / total;
  if (share < sleeve.buyShare) return null;
  if (buyers.size < sleeve.uniqueBuyers) return null;
  const change = win[0].price > 0 ? price / win[0].price - 1 : 0;
  if (change < sleeve.changeLo || change > sleeve.changeHi) return null;
  if (peak > 0 && price / peak - 1 < sleeve.drawdownMin) return null;
  let recentBuy = 0;
  let recentSell = 0;
  for (const t of win) {
    if (t.slot < slot - sleeve.recent) continue;
    if (t.isBuy) recentBuy += t.sol;
    else recentSell += t.sol;
  }
  const recentTotal = recentBuy + recentSell;
  const recentShare = recentTotal > 0 ? recentBuy / recentTotal : 0;
  if (recentShare < sleeve.recentShare) return null;
  if (recentBuy - recentSell < sleeve.recentNet) return null;
  return share * 2 + Math.min(change, 1) + Math.min(buyers.size, 50) / 50 + recentShare;
}

await runBot({
  onBatch(state: any, batch: any) {
    const slot: number = batch.slot;
    const touched: string[] = [];
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const vq = Number(event.virtual_quote_reserves);
      const vt = Number(event.virtual_token_reserves);
      const trade: Trade = {
        slot: event.slot,
        isBuy: event.is_buy,
        sol: Number(event.sol_amount) / LAMPORTS,
        user: event.user,
        price: vt > 0 ? vq / vt : 0,
      };
      const list = history.get(event.mint) ?? [];
      list.push(trade);
      while (list.length > 0 && list[0].slot < slot - 1200) list.shift();
      history.set(event.mint, list);
      if (!touched.includes(event.mint)) touched.push(event.mint);
    }
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        boughtSol.set(fill.mint, (boughtSol.get(fill.mint) ?? 0) + Number(fill.quote_lamports) / LAMPORTS);
        const sleeve = pendingMeta.get(fill.mint);
        if (sleeve && !meta.has(fill.mint)) {
          const price = priceOf(state, fill.mint);
          meta.set(fill.mint, {
            sleeve, entrySlot: slot, entryPrice: price, peak: price,
            lastAdd: slot, selling: false,
          });
        }
        pendingMeta.delete(fill.mint);
      } else if (fill.side === 'buy') {
        pendingMeta.delete(fill.mint);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        if ((boughtSol.get(fill.mint) ?? 0) >= 0.01) roundTripped.add(fill.mint);
        if (!state.positions.has(fill.mint)) meta.delete(fill.mint);
      } else if (fill.side === 'sell') {
        const held = meta.get(fill.mint);
        if (held) held.selling = false;
      }
    }
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint) && !pendingMeta.has(mint)) meta.delete(mint);
    }

    const orders: any[] = [];
    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    // Exits first: a slot freed this batch is only reusable next batch,
    // because the harness counts the position until the sell fills.
    for (const [mint, holding] of state.positions) {
      const held = meta.get(mint);
      if (!held || held.selling || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(state, mint);
      if (price > held.peak) held.peak = price;
      const tokens = Number(holding.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const gross = vt + tokens > 0 ? (vq * tokens) / (vt + tokens) : 0;
      const value = gross * FEE_KEEP - TX_FEE;
      const ratio = holding.cost_lamports > 0n ? value / Number(holding.cost_lamports) : 0;
      const sleeve = held.sleeve;
      const age = slot - held.entrySlot;
      const trailHit = held.peak > held.entryPrice * (1 + sleeve.trailActivate)
        && price < held.peak * (1 - sleeve.trail);
      if (ratio >= 1 + sleeve.takeProfit || ratio <= 1 - sleeve.stopLoss
        || trailHit || age >= sleeve.maxHold) {
        held.selling = true;
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: sleeve.slippageBps,
        });
        pendingMints.add(mint);
      }
    }

    // Entries, sleeve by sleeve in priority order.
    let committed = state.committedPositionCount();
    for (const sleeve of SLEEVES) {
      const candidates: { score: number; mint: string }[] = [];
      for (const mint of touched) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingMints.has(mint)) continue;
        const held = meta.get(mint);
        const isHeld = state.positions.has(mint);
        if (isHeld) {
          if (!held || held.sleeve !== sleeve || sleeve.addOnMaxCost <= 0) continue;
          const cost = Number(state.positions.get(mint).cost_lamports) / LAMPORTS;
          if (cost >= sleeve.addOnMaxCost) continue;
          if (slot - held.lastAdd < sleeve.addOnEvery) continue;
        } else if ((cooldownUntil.get(mint) ?? 0) > slot) {
          continue;
        }
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = signalScore(sleeve, mint, slot, reserve, priceOf(state, mint));
        if (score !== null) candidates.push({ score, mint });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of candidates) {
        const isHeld = state.positions.has(mint);
        if (!isHeld) {
          if (committed >= 5) continue;
          const sleeveOpen = [...meta.values()].filter((m) => m.sleeve === sleeve).length;
          if (sleeveOpen >= sleeve.maxConcurrent) continue;
          if (sleeve.roundTripTarget > 0
            && roundTripped.size + state.positions.size >= sleeve.roundTripTarget) continue;
        }
        const curve = state.curves.get(mint);
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        const sizeSol = Math.min(sleeve.sizeSol, 0.0095 * reserve);
        const lamports = BigInt(Math.floor(sizeSol * LAMPORTS));
        if (lamports < 20_000_000n) continue;
        if (lamports > state.maxBuyLamports(mint)) continue;
        if (lamports + BigInt(TX_FEE) > state.freeCashLamports()) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: lamports,
          max_slippage_bps: sleeve.slippageBps,
        });
        pendingMints.add(mint);
        if (isHeld) {
          const held = meta.get(mint);
          if (held) held.lastAdd = slot;
        } else {
          committed += 1;
          pendingMeta.set(mint, sleeve);
          cooldownUntil.set(mint, slot + sleeve.cooldown);
        }
        if (orders.length >= 16) break;
      }
      if (orders.length >= 16) break;
    }
    return orders;
  },
});
