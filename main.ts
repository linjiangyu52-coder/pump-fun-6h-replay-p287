// Whale-Door Ladder — a deterministic pump.fun paper-replay bot.
//
// Idea (deliberately not dip-buying and not breadth momentum): the coins that
// complete their bonding curve are usually pushed there by a few large buyers,
// not by a crowd. So the main sleeve only buys coins whose real reserve has
// already climbed high while the unique-buyer count stayed low and at least
// one very large buy printed — a whale holding the door open. Winners are
// laddered into gate by gate as the reserve (and therefore the per-batch size
// cap) grows; losers are cut fast on price, reserve, flow or time stops. A
// small probe sleeve only wakes up if the 20-coin guardrail is at risk.
//
// Everything is a pure function of the batches seen: no clock, no randomness,
// no environment. Iteration is always over insertion-ordered Maps.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const sol = (x: number) => BigInt(Math.round(x * SOL));

// ---- tunables -------------------------------------------------------------
const P = {
  // whale-door entry: high reserve, few buyers, one big print, fast
  minReserve: 36,
  maxReserve: 68,
  minAgeSlots: 0,
  maxAgeSlots: 400,
  maxBuyersPerReserve: 0.6, // unique buyers per SOL of reserve
  minMaxBuySol: 10, // largest single buy seen, SOL
  recentWindow: 750,
  minRecentBuySol: 2.0,
  minRecentRatio: 1.25,
  // sizing: the per-batch cap (1% of reserve) is the binding constraint
  firstTicket: 1.2,
  addTicket: 1.5,
  maxCostPerCoin: 5.0,
  maxAdds: 30,
  addCooldownSlots: 0,
  addReserveGrowth: 1.0,
  maxMainPositions: 4,
  cashReserve: 0.3,
  // exits: fast, these coins move in minutes or not at all
  hardStop: 0.85,
  trailArm: 1.3,
  trailFrac: 0.85,
  reserveCollapse: 0.88,
  tp1: 4.0,
  tp2: 4.0,
  timeStopSlots: 2500,
  completionHarvestReserve: 84,
  // probe sleeve (guardrail insurance)
  probeAfterSlots: 9000,
  probeUrgentAfterSlots: 30000,
  probeTicket: 0.025,
  probeMinReserve: 6,
  guardrailCoins: 22,
};

interface TradeMark {
  slot: number;
  buy: boolean;
  solAmt: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  peakReserve: number;
  pulledBack: boolean;
  trades: TradeMark[];
  tradeHead: number;
  creatorSoldSol: number;
  maxBuySol: number;
  lastExitReserve: number;
  // position bookkeeping
  entered: boolean;
  probe: boolean;
  entrySlot: number;
  peakPriceRatio: number;
  peakReserveSinceEntry: number;
  adds: number;
  lastAddSlot: number;
  lastAddReserve: number;
  tp1Done: boolean;
  tp2Done: boolean;
  harvestDone: boolean;
  exited: boolean;
}

const coins = new Map<string, Coin>();
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL (guardrail)
let startSlot = -1;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: slot,
      creator: '',
      buyers: new Set(),
      peakReserve: 0,
      pulledBack: false,
      trades: [],
      tradeHead: 0,
      creatorSoldSol: 0,
      maxBuySol: 0,
      lastExitReserve: 0,
      entered: false,
      probe: false,
      entrySlot: -1,
      peakPriceRatio: 1,
      peakReserveSinceEntry: 0,
      adds: 0,
      lastAddSlot: -1,
      lastAddReserve: 0,
      tp1Done: false,
      tp2Done: false,
      harvestDone: false,
      exited: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

function recentFlow(c: Coin, now: number) {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  while (c.tradeHead < c.trades.length && now - c.trades[c.tradeHead].slot > P.recentWindow) {
    c.tradeHead += 1;
  }
  if (c.tradeHead > 256) {
    c.trades.splice(0, c.tradeHead);
    c.tradeHead = 0;
  }
  for (let i = c.tradeHead; i < c.trades.length; i++) {
    const t = c.trades[i];
    if (t.buy) {
      buySol += t.solAmt;
      buyers.add(t.user);
    } else {
      sellSol += t.solAmt;
    }
  }
  return { buySol, sellSol, buyers: buyers.size };
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      touched.add(e.mint);
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      c.trades.push({ slot: e.slot, buy: e.is_buy, solAmt: amt, user: e.user });
      if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
      if (e.is_buy) { c.buyers.add(e.user); if (amt > c.maxBuySol) c.maxBuySol = amt; }
      if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSoldSol += amt;
      const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (reserve > c.peakReserve) c.peakReserve = reserve;
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= sol(0.01)) {
      boughtMints.add(f.mint);
    }
  }
  // keep peak tracking fresh for held coins too (marks update curves)
  for (const mint of state.positions.keys()) {
    const c = coins.get(mint);
    if (!c) continue;
    const r = reserveOf(state, mint);
    if (r > c.peakReserveSinceEntry) c.peakReserveSinceEntry = r;
  }
  return touched;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function exitOrders(state: BotState, batch: Batch, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pending.has(mint) || holding.token_amount === 0n) continue;
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve || curve.complete) continue;
    const price = priceOf(state, mint);
    const avgEntry = Number(holding.cost_lamports) / Number(holding.token_amount);
    if (price <= 0 || avgEntry <= 0) continue;
    const ratio = price / avgEntry;
    if (ratio > c.peakPriceRatio) c.peakPriceRatio = ratio;
    const reserve = reserveOf(state, mint);
    const flow = recentFlow(c, batch.slot);
    const heldSlots = c.entrySlot >= 0 ? batch.slot - c.entrySlot : 0;

    const sellAll = (why: string) => {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2500,
        client_id: `x-${why}-${batch.seq}`,
      });
      c.exited = true;
      c.lastExitReserve = reserve;
      if (!c.probe) c.entered = false; // a main coin may re-qualify far higher
    };
    const sellPart = (frac: number, why: string) => {
      const amt = (holding.token_amount * BigInt(Math.round(frac * 100))) / 100n;
      if (amt > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: amt,
          max_slippage_bps: 2500,
          client_id: `x-${why}-${batch.seq}`,
        });
      }
    };

    if (c.probe) {
      if (ratio >= 1.15 || ratio <= 0.92 || heldSlots > 700) sellAll('probe');
      continue;
    }
    if (ratio <= P.hardStop) { sellAll('stop'); continue; }
    if (c.peakReserveSinceEntry > 0 && reserve <= c.peakReserveSinceEntry * P.reserveCollapse) {
      sellAll('collapse'); continue;
    }
    if (flow.sellSol > 2.2 && flow.sellSol > flow.buySol * 2.6 && ratio < c.peakPriceRatio * 0.86) {
      sellAll('flow'); continue;
    }
    if (c.peakPriceRatio >= P.trailArm && ratio <= c.peakPriceRatio * P.trailFrac) {
      sellAll('trail'); continue;
    }
    if (heldSlots > P.timeStopSlots && ratio < 1.15) { sellAll('time'); continue; }
    if (!c.harvestDone && reserve >= P.completionHarvestReserve) {
      c.harvestDone = true;
      sellPart(0.5, 'harvest');
      continue;
    }
    if (!c.tp2Done && ratio >= P.tp2) { c.tp2Done = true; c.tp1Done = true; sellPart(0.5, 'tp2'); continue; }
    if (!c.tp1Done && ratio >= P.tp1) { c.tp1Done = true; sellPart(0.45, 'tp1'); continue; }
  }
  return orders;
}

function entryOrders(
  state: BotState,
  batch: Batch,
  pending: Set<string>,
  budget: number,
  touched: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  if (budget <= 0) return orders;
  const committed = state.committedPositionCount();
  const mainHeld = [...state.positions.keys()].filter((m) => !coins.get(m)?.probe).length;
  const elapsed = startSlot >= 0 ? batch.slot - startSlot : 0;
  const needProbes =
    (elapsed > P.probeAfterSlots && boughtMints.size < 10) ||
    (elapsed > 18000 && boughtMints.size < 16) ||
    (elapsed > P.probeUrgentAfterSlots && boughtMints.size < P.guardrailCoins);

  // Only coins that traded in this batch can newly qualify; rank those by
  // reserve (proven money first) with a deterministic tie-break.
  const scored: { c: Coin; reserve: number }[] = [];
  for (const mint of touched) {
    const c = coins.get(mint);
    if (!c || pending.has(mint) || state.positions.has(mint)) continue;
    if (c.entered && !c.exited) continue; // holding/pending handled above; exited may re-qualify
    scored.push({ c, reserve: reserveOf(state, mint) });
  }
  scored.sort((a, b) => b.reserve - a.reserve || (a.c.mint < b.c.mint ? -1 : 1));
  const candidates = scored.map((x) => x.c);

  let slotsUsed = committed;
  let cashLeft = budget;
  for (const c of candidates) {
    if (orders.length >= 4 || slotsUsed >= 5 || cashLeft < 0.03) break;
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) continue;
    const reserve = reserveOf(state, c.mint);
    const age = batch.slot - c.createdSlot;
    const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
    if (cap < 0.02) continue;
    const flow = recentFlow(c, batch.slot);

    const isMain =
      mainHeld + orders.filter((o) => o.side === 'buy').length < P.maxMainPositions &&
      reserve >= P.minReserve &&
      reserve <= P.maxReserve &&
      reserve > c.lastExitReserve * 1.3 &&
      age >= P.minAgeSlots &&
      age <= P.maxAgeSlots &&
      c.buyers.size <= reserve * P.maxBuyersPerReserve &&
      c.maxBuySol >= P.minMaxBuySol &&
      flow.buySol >= P.minRecentBuySol &&
      flow.buySol >= flow.sellSol * P.minRecentRatio &&
      c.creatorSoldSol < 1.0;

    const isProbe =
      !isMain &&
      !c.entered &&
      needProbes &&
      slotsUsed < 5 &&
      reserve >= P.probeMinReserve &&
      reserve <= 30 &&
      age >= 40 &&
      age <= 2500 &&
      c.buyers.size >= 6 &&
      flow.buySol >= flow.sellSol;

    if (!isMain && !isProbe) continue;
    const ticket = Math.min(cap, isMain ? P.firstTicket : P.probeTicket, cashLeft);
    if (ticket < 0.02) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: sol(ticket),
      max_slippage_bps: 900,
      client_id: `b-${isMain ? 'main' : 'probe'}-${batch.seq}-${orders.length}`,
    });
    c.entered = true;
    c.exited = false;
    c.probe = !isMain;
    c.entrySlot = batch.slot;
    c.lastAddSlot = batch.slot;
    c.lastAddReserve = reserve;
    c.peakReserveSinceEntry = reserve;
    c.peakPriceRatio = 1;
    slotsUsed += 1;
    cashLeft -= ticket + 0.001;
  }
  return orders;
}

function addOrders(
  state: BotState,
  batch: Batch,
  pending: Set<string>,
  budget: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = budget;
  for (const [mint, holding] of state.positions) {
    if (orders.length >= 3 || cashLeft < 0.05) break;
    const c = coins.get(mint);
    if (!c || c.probe || c.exited || pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = reserveOf(state, mint);
    const cost = Number(holding.cost_lamports) / SOL;
    if (cost >= P.maxCostPerCoin || c.adds >= P.maxAdds) continue;
    if (batch.slot - c.lastAddSlot < P.addCooldownSlots) continue;
    if (reserve < c.lastAddReserve * P.addReserveGrowth) continue;
    if (reserve > 80) continue;
    const flow = recentFlow(c, batch.slot);
    if (flow.sellSol > flow.buySol * 1.4 && flow.sellSol > 1) continue;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const ticket = Math.min(cap, P.addTicket, P.maxCostPerCoin - cost, cashLeft);
    if (ticket < 0.03) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: sol(ticket),
      max_slippage_bps: 900,
      client_id: `a-${batch.seq}-${orders.length}`,
    });
    c.adds += 1;
    c.lastAddSlot = batch.slot;
    c.lastAddReserve = reserve;
    cashLeft -= ticket + 0.001;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const touched = ingest(state, batch);
    const pending = pendingMints(state);
    const orders: OrderInput[] = [];
    orders.push(...exitOrders(state, batch, pending));
    const selling = new Set(orders.map((o) => o.mint));
    const freeCash = Number(state.freeCashLamports()) / SOL - P.cashReserve;
    if (freeCash > 0.03) {
      const adds = addOrders(state, batch, new Set([...pending, ...selling]), freeCash);
      orders.push(...adds);
      const spent = adds.reduce(
        (s, o) => s + (o.side === 'buy' ? Number(o.quote_lamports) / SOL : 0),
        0,
      );
      orders.push(
        ...entryOrders(state, batch, new Set([...pending, ...selling]), freeCash - spent, touched),
      );
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
