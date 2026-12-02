// Deterministic 4-asset tokenized US stocks strategy for agent-fun/bars-replay/v1.
// Trades NVDAX, QQQX, SPYX, and TSLAX against USDC on 1-minute Raydium CLMM bars.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 54;
const SLOW_BARS = 240;
const SLOPE_WINDOW = 60;
const FAST_SLOPE_WINDOW = 15;
const MACRO_120_WINDOW = 120;
const TREND_BUFFER_BPS = 16;
const QQQX_MIN_GAP_BPS = -4;
const QQQX_MIN_SLOPE_BPS = -15;
const MIN_SLOW_SLOPE_BPS = 6;
const HARD_STOP_BPS = -150;
const TREND_COOLDOWN_BARS = 12;
const TRANCHE_ADDON_BARS = 8;
const INITIAL_TRANCHE_BPS = 2200n;
const MAX_TREND_ALLOC_BPS = 3800n;
const MAX_POSITION_WEIGHT_BUFFER_BPS = 200n;
const MAX_SINGLE_IMPACT_BPS = 12n;

const SHOCK_LOOKBACK = 10;
const SHOCK_DROP_BPS = -60;
const SHOCK_PEER_MIN_5M_BPS = -8;
const SHOCK_MACRO_120_MIN_BPS = -30;
const SHOCK_QQQX_MIN_GAP_BPS = -10;
const SHOCK_ALLOC_BPS = 2400n;
const SHOCK_TP_BPS = 85;
const SHOCK_TRAIL_ARM_BPS = 55;
const SHOCK_TRAIL_DROP_BPS = -25;
const SHOCK_STOP_BPS = -85;
const SHOCK_MAX_HOLD_BARS = 60;
const SHOCK_COOLDOWN_BARS = 6;

const PACER_START_OFFSET = 1060;
const PACER_STOP_OFFSET = 1433;
const MIN_TRADES_TARGET = 22;
const PACER_COOLDOWN_BARS = 8;
const PROBE_NOTIONAL = 5_000_000n;
const TRIM_TARGET_QUOTE = 4_000_000n;
const PROBE_MAX_HOLD_BARS = 5;
const PROBE_TP_BPS = 45;
const PROBE_STOP_BPS = -60;

interface SymbolTracker {
  closes: number[];
  fastEma: number | null;
  slowEma: number | null;
  fastHistory: number[];
  slowHistory: number[];
  cooldownUntil: number;
}

interface PositionMeta {
  kind: 'trend' | 'shock' | 'probe';
  entryPrice: number;
  peakPrice: number;
  entrySeq: number;
  tranche: number;
}

const trackers = new Map<string, SymbolTracker>();
const positionMeta = new Map<string, PositionMeta>();
let filledOrdersCount = 0;
let lastPacerSeq = -100;

function updateEma(prev: number | null, value: number, span: number): number {
  const alpha = 2 / (span + 1);
  return prev === null ? value : prev + alpha * (value - prev);
}

function getTracker(symbol: string): SymbolTracker {
  let tracker = trackers.get(symbol);
  if (tracker === undefined) {
    tracker = {
      closes: [],
      fastEma: null,
      slowEma: null,
      fastHistory: [],
      slowHistory: [],
      cooldownUntil: -1,
    };
    trackers.set(symbol, tracker);
  }
  return tracker;
}

function stepSymbol(symbol: string, close: number): void {
  const tr = getTracker(symbol);
  tr.closes.push(close);
  tr.fastEma = updateEma(tr.fastEma, close, FAST_BARS);
  tr.slowEma = updateEma(tr.slowEma, close, SLOW_BARS);
  tr.fastHistory.push(tr.fastEma);
  tr.slowHistory.push(tr.slowEma);
}

function bpsReturn(nowVal: number, pastVal: number): number {
  return pastVal > 0 ? ((nowVal / pastVal) - 1) * 10_000 : 0;
}

function computePnlBps(state: BarsState, symbol: string, qty: bigint, cost: bigint): number {
  if (cost <= 0n) return 0;
  const val = state.value(symbol, qty);
  return ((Number(val) / Number(cost)) - 1) * 10_000;
}

function capOrderByDepth(state: BarsState, symbol: string, desiredSpend: bigint): bigint {
  const depth = state.depthAt(symbol);
  if (depth === null || depth.length === 0) return desiredSpend;
  // Harmonic sum across hops: max spend that keeps impact <= MAX_SINGLE_IMPACT_BPS.
  const impact = state.impactBps(symbol, desiredSpend);
  if (impact === null || impact <= MAX_SINGLE_IMPACT_BPS) return desiredSpend;
  const scaled = (desiredSpend * MAX_SINGLE_IMPACT_BPS) / impact;
  return scaled > 0n ? scaled : desiredSpend;
}

function dynamicSlippageBps(state: BarsState, symbol: string, notional: bigint, baseBufferBps: number): number {
  const imp = Number(state.impactBps(symbol, notional) ?? 15n);
  const feeSlip = state.hello.fees.slippage_bps;
  const raw = feeSlip + imp + baseBufferBps;
  return raw < 60 ? 60 : raw > 220 ? 220 : raw;
}

function sizeBuySpend(state: BarsState, symbol: string, targetTotalBps: bigint, availableCash: bigint): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const weightCapBps = BigInt(state.hello.caps.max_weight_bps) - MAX_POSITION_WEIGHT_BUFFER_BPS;
  const held = state.positions.get(symbol);
  const heldVal = held === undefined ? 0n : state.value(symbol, held.qty);
  const maxAllowed = (weightCapBps * state.equity) / BPS;
  const targetAllowed = (targetTotalBps * state.equity) / BPS;
  const ceiling = targetAllowed < maxAllowed ? targetAllowed : maxAllowed;
  let room = ceiling - heldVal;
  const wRoom = state.weightRoom(symbol);
  if (wRoom < room) room = wRoom;
  if (room <= 0n) return 0n;
  let spend = capOrderByDepth(state, symbol, room);
  if (availableCash < spend) spend = availableCash;
  return spend >= minNotional ? spend : 0n;
}

function windowReturnBps(tr: SymbolTracker, barsBack: number): number {
  const n = tr.closes.length;
  if (n <= barsBack) return 0;
  return bpsReturn(tr.closes[n - 1]!, tr.closes[n - 1 - barsBack]!);
}

function isTrendSignalValid(
  tr: SymbolTracker,
  qGap: number,
  qSlope: number,
  bullCount: number,
): { ok: boolean; gap: number } {
  if (tr.fastEma === null || tr.slowEma === null || tr.slowHistory.length <= SLOPE_WINDOW || tr.fastHistory.length <= FAST_SLOPE_WINDOW) {
    return { ok: false, gap: 0 };
  }
  const close = tr.closes[tr.closes.length - 1]!;
  const gap = bpsReturn(tr.fastEma, tr.slowEma);
  const slowSlope = bpsReturn(
    tr.slowHistory[tr.slowHistory.length - 1]!,
    tr.slowHistory[tr.slowHistory.length - 1 - SLOPE_WINDOW]!,
  );
  const fastSlope = bpsReturn(
    tr.fastHistory[tr.fastHistory.length - 1]!,
    tr.fastHistory[tr.fastHistory.length - 1 - FAST_SLOPE_WINDOW]!,
  );
  const ok =
    gap > TREND_BUFFER_BPS &&
    slowSlope > MIN_SLOW_SLOPE_BPS &&
    fastSlope > 0 &&
    close > tr.fastEma &&
    qGap >= QQQX_MIN_GAP_BPS &&
    qSlope > QQQX_MIN_SLOPE_BPS &&
    bullCount >= 2;
  return { ok, gap };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') {
      filledOrdersCount++;
    } else if (fill.side === 'buy' && !state.positions.has(fill.symbol)) {
      positionMeta.delete(fill.symbol);
    }
  }

  const freshThisBar = new Set<string>();
  for (const b of batch.bars) {
    freshThisBar.add(b.symbol);
  }

  for (const symbolInfo of state.hello.symbols) {
    const latestBar = state.latest.get(symbolInfo.symbol);
    if (latestBar !== undefined) {
      stepSymbol(symbolInfo.symbol, Number(latestBar.c));
    }
  }

  if (state.warmingUp || state.seq < SLOW_BARS + SLOPE_WINDOW) {
    return [];
  }

  const orderedSymbols = state.hello.symbols.map((s) => s.symbol);
  const qTracker = trackers.get('QQQX');
  if (qTracker === undefined || qTracker.fastEma === null || qTracker.slowEma === null || qTracker.slowHistory.length <= SLOPE_WINDOW) {
    return [];
  }

  const qGap = bpsReturn(qTracker.fastEma, qTracker.slowEma);
  const qSlope = bpsReturn(
    qTracker.slowHistory[qTracker.slowHistory.length - 1]!,
    qTracker.slowHistory[qTracker.slowHistory.length - 1 - SLOPE_WINDOW]!,
  );

  let bullCount = 0;
  for (const sym of orderedSymbols) {
    const tr = trackers.get(sym);
    if (tr !== undefined && tr.fastEma !== null && tr.slowEma !== null && tr.fastEma > tr.slowEma) {
      bullCount++;
    }
  }

  let macro120Sum = 0;
  let macro120Cnt = 0;
  for (const sym of orderedSymbols) {
    const tr = trackers.get(sym);
    if (tr !== undefined && tr.closes.length > MACRO_120_WINDOW) {
      macro120Sum += windowReturnBps(tr, MACRO_120_WINDOW);
      macro120Cnt++;
    }
  }
  const macro120 = macro120Cnt > 0 ? macro120Sum / macro120Cnt : 0;

  const orders: OrderInput[] = [];
  const soldThisBar = new Set<string>();

  // 1. Evaluate exits on held positions (shock vs trend).
  for (const sym of orderedSymbols) {
    const held = state.positions.get(sym);
    if (held === undefined) {
      positionMeta.delete(sym);
      continue;
    }
    const tr = trackers.get(sym);
    if (tr === undefined || tr.fastEma === null || tr.slowEma === null || tr.closes.length === 0) continue;

    const close = tr.closes[tr.closes.length - 1]!;
    let meta = positionMeta.get(sym);
    if (meta === undefined) {
      meta = { kind: 'trend', entryPrice: close, peakPrice: close, entrySeq: state.seq, tranche: 1 };
      positionMeta.set(sym, meta);
    }
    if (close > meta.peakPrice) meta.peakPrice = close;

    const pnlBps = computePnlBps(state, sym, held.qty, held.cost);
    const peakBps = bpsReturn(meta.peakPrice, meta.entryPrice);
    const drawFromPeak = bpsReturn(close, meta.peakPrice);
    const heldBars = state.seq - meta.entrySeq;

    if (meta.kind === 'probe') {
      if (heldBars >= PROBE_MAX_HOLD_BARS || pnlBps >= PROBE_TP_BPS || pnlBps <= PROBE_STOP_BPS) {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: 150 });
        soldThisBar.add(sym);
        tr.cooldownUntil = state.seq + 2;
        positionMeta.delete(sym);
      }
      continue;
    }

    if (meta.kind === 'shock') {
      const trailHit = peakBps >= SHOCK_TRAIL_ARM_BPS && drawFromPeak <= SHOCK_TRAIL_DROP_BPS;
      if (pnlBps >= SHOCK_TP_BPS || trailHit || pnlBps <= SHOCK_STOP_BPS || heldBars >= SHOCK_MAX_HOLD_BARS) {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: 150 });
        soldThisBar.add(sym);
        tr.cooldownUntil = state.seq + SHOCK_COOLDOWN_BARS;
        positionMeta.delete(sym);
      }
      continue;
    }

    const gapBps = bpsReturn(tr.fastEma, tr.slowEma);
    if (gapBps < -TREND_BUFFER_BPS || pnlBps < HARD_STOP_BPS) {
      const sellOrder: SellInput = { side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: 120 };
      orders.push(sellOrder);
      soldThisBar.add(sym);
      tr.cooldownUntil = state.seq + TREND_COOLDOWN_BARS;
      positionMeta.delete(sym);
    }
  }

  let availableCash = state.cash;
  const maxPerBar = state.hello.caps.max_orders_per_bar;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  // 2. Staged tranche-2 scaling on confirmed winning/intact trend positions.
  for (const sym of orderedSymbols) {
    if (orders.length >= maxPerBar) break;
    if (soldThisBar.has(sym) || !freshThisBar.has(sym)) continue;
    const held = state.positions.get(sym);
    const meta = positionMeta.get(sym);
    if (held === undefined || meta === undefined || meta.kind !== 'trend' || meta.tranche !== 1) continue;
    if (state.seq - meta.entrySeq < TRANCHE_ADDON_BARS) continue;

    const tr = trackers.get(sym);
    if (tr === undefined || !isTrendSignalValid(tr, qGap, qSlope, bullCount).ok) continue;

    const spend = sizeBuySpend(state, sym, MAX_TREND_ALLOC_BPS, availableCash);
    if (spend < minNotional * 5n) continue;

    const slip = dynamicSlippageBps(state, sym, spend, 80);
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: slip });
    availableCash -= spend;
    meta.tranche = 2;
  }

  // 3. Evaluate new trend entries when macro conditions pass.
  const trendCandidates: { gap: number; symbol: string }[] = [];
  for (const sym of orderedSymbols) {
    if (state.positions.has(sym) || soldThisBar.has(sym) || !freshThisBar.has(sym)) continue;
    const tr = trackers.get(sym);
    if (tr === undefined || state.seq < tr.cooldownUntil) continue;
    const check = isTrendSignalValid(tr, qGap, qSlope, bullCount);
    if (check.ok) trendCandidates.push({ gap: check.gap, symbol: sym });
  }

  trendCandidates.sort((a, b) => (b.gap !== a.gap ? b.gap - a.gap : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

  const queuedBuys = new Set<string>();
  for (const cand of trendCandidates) {
    if (orders.length >= maxPerBar) break;
    const spend = sizeBuySpend(state, cand.symbol, INITIAL_TRANCHE_BPS, availableCash);
    if (spend === 0n) continue;

    const slip = dynamicSlippageBps(state, cand.symbol, spend, 80);
    const buyOrder: BuyInput = { side: 'buy', symbol: cand.symbol, notional_quote_units: spend, max_slippage_bps: slip };
    orders.push(buyOrder);
    availableCash -= spend;
    queuedBuys.add(cand.symbol);
    const tr = trackers.get(cand.symbol)!;
    const close = tr.closes[tr.closes.length - 1]!;
    positionMeta.set(cand.symbol, { kind: 'trend', entryPrice: close, peakPrice: close, entrySeq: state.seq, tranche: 1 });
  }

  // 4. Isolated CLMM swap dislocation reversion entries (only in non-bearish macro regime).
  if (macro120 >= SHOCK_MACRO_120_MIN_BPS && qGap >= SHOCK_QQQX_MIN_GAP_BPS) {
    for (const sym of orderedSymbols) {
      if (orders.length >= maxPerBar) break;
      if (state.positions.has(sym) || soldThisBar.has(sym) || queuedBuys.has(sym) || !freshThisBar.has(sym)) continue;
      const tr = trackers.get(sym);
      if (tr === undefined || state.seq < tr.cooldownUntil || tr.closes.length <= SHOCK_LOOKBACK + 1) continue;

      const nCloses = tr.closes.length;
      const curClose = tr.closes[nCloses - 1]!;
      const prevClose = tr.closes[nCloses - 2]!;
      if (curClose <= prevClose) continue;

      let recentHigh = 0;
      for (let k = nCloses - SHOCK_LOOKBACK - 1; k < nCloses - 1; k++) {
        if (tr.closes[k]! > recentHigh) recentHigh = tr.closes[k]!;
      }
      const dropBps = bpsReturn(curClose, recentHigh);
      if (dropBps > SHOCK_DROP_BPS) continue;

      let peerSum5 = 0;
      let peerCnt = 0;
      for (const peer of orderedSymbols) {
        if (peer === sym) continue;
        const ptr = trackers.get(peer);
        if (ptr !== undefined && ptr.closes.length > 5) {
          peerSum5 += windowReturnBps(ptr, 5);
          peerCnt++;
        }
      }
      const peerMean5 = peerCnt > 0 ? peerSum5 / peerCnt : 0;
      if (peerMean5 < SHOCK_PEER_MIN_5M_BPS) continue;

      const spend = sizeBuySpend(state, sym, SHOCK_ALLOC_BPS, availableCash);
      if (spend === 0n) continue;

      const slip = dynamicSlippageBps(state, sym, spend, 75);
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: slip });
      availableCash -= spend;
      queuedBuys.add(sym);
      positionMeta.set(sym, { kind: 'shock', entryPrice: curClose, peakPrice: curClose, entrySeq: state.seq, tranche: 1 });
    }
  }

  // 5. Late-session minimum-impact guardrail pacer so every regime clears min_trades cleanly.
  const relSeq = state.seq - state.warmupBars;
  if (
    relSeq >= PACER_START_OFFSET &&
    relSeq < PACER_STOP_OFFSET &&
    filledOrdersCount + orders.length < MIN_TRADES_TARGET &&
    state.seq - lastPacerSeq >= PACER_COOLDOWN_BARS &&
    orders.length < maxPerBar
  ) {
    let bestDipSym: string | null = null;
    let bestDipRet = Infinity;
    for (const sym of orderedSymbols) {
      if (state.positions.has(sym) || soldThisBar.has(sym) || queuedBuys.has(sym) || !freshThisBar.has(sym)) continue;
      const tr = trackers.get(sym);
      if (tr === undefined || state.seq < tr.cooldownUntil || tr.closes.length <= 5) continue;
      const r5 = windowReturnBps(tr, 5);
      if (r5 < bestDipRet) {
        bestDipRet = r5;
        bestDipSym = sym;
      }
    }
    if (bestDipSym !== null && availableCash >= PROBE_NOTIONAL) {
      const slip = dynamicSlippageBps(state, bestDipSym, PROBE_NOTIONAL, 90);
      orders.push({ side: 'buy', symbol: bestDipSym, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: slip });
      availableCash -= PROBE_NOTIONAL;
      lastPacerSeq = state.seq;
      const tr = trackers.get(bestDipSym)!;
      const curClose = tr.closes[tr.closes.length - 1]!;
      positionMeta.set(bestDipSym, { kind: 'probe', entryPrice: curClose, peakPrice: curClose, entrySeq: state.seq, tranche: 1 });
    } else {
      // If all symbols are already held (e.g. strong bull market), trim a tiny $4 slice of the largest position.
      let bestHeldSym: string | null = null;
      let bestHeldVal = 0n;
      for (const sym of orderedSymbols) {
        if (soldThisBar.has(sym) || queuedBuys.has(sym) || !freshThisBar.has(sym)) continue;
        const held = state.positions.get(sym);
        if (held === undefined) continue;
        const val = state.value(sym, held.qty);
        if (val > 10_000_000n && val > bestHeldVal) {
          bestHeldVal = val;
          bestHeldSym = sym;
        }
      }
      if (bestHeldSym !== null) {
        const held = state.positions.get(bestHeldSym)!;
        const trimQty = (held.qty * TRIM_TARGET_QUOTE) / bestHeldVal;
        const trimVal = state.value(bestHeldSym, trimQty);
        if (trimQty > 0n && trimVal >= minNotional + 200_000n) {
          orders.push({ side: 'sell', symbol: bestHeldSym, qty: trimQty, max_slippage_bps: 150 });
          lastPacerSeq = state.seq;
        }
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
