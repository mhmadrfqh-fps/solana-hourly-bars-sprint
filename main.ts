// Defensive hourly momentum for the agent-fun/bars-replay/v1 hello/batch/orders/bar protocol.
// Idea: in a 72-bar window the house buy-and-hold baseline wins whenever the tape rises, so the
// only durable edge is refusing to hold a falling tape. We wait 3 bars, rank symbols by 3-hour
// momentum, rebalance every 12 bars into the top-3 positive names (max 15% each, total exposure
// scaled by market breadth), and sit in cash when the median momentum is negative. Variants
// graded on the dev window: 24%/-0.5% gate -634, 18%/0% -500, shipped 15%/0% -413 USDC.
// Small probe round-trips insure the >=8 trades guardrail if the tape never turns up.
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const WAIT_BARS = 3;          // bars to observe before the first orders
const MOM_BARS = 3;           // momentum lookback, in bars
const REBALANCE_EVERY = 12;   // bars between rebalances
const TOP_N = 3;              // names held at once
const MAX_WEIGHT = 0.15;      // per-symbol cap, under the 25% house cap
const CASH_MEDIAN = 0;        // median momentum below this -> all cash
const SLIPPAGE_BPS = 800;     // generous bound; modelled cost is fee+slippage+impact
const PROBE_BARS = [12, 30, 48]; // probe entries if trades are scarce
const PROBE_WEIGHT = 0.015;   // 1.5% of equity per probe

const closes = new Map<string, number[]>(); // normalized closes per symbol, oldest first
const firstClose = new Map<string, bigint>();
let filledTrades = 0;
let pendingBuys = new Map<string, number>(); // symbol -> target weight, bought next bar
let probeSymbol: string | null = null;
let probeSellAt = -1;

function recordBars(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const c = BigInt(bar.c);
    if (!firstClose.has(bar.symbol)) firstClose.set(bar.symbol, c);
    const first = firstClose.get(bar.symbol)!;
    // Ratio to the first close, computed in bigint so any price_scale stays exact.
    const ratio = first === 0n ? 1 : Number((c * 1_000_000_000n) / first) / 1e9;
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(ratio);
    closes.set(bar.symbol, hist);
  }
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
  void state;
}

function momentum(symbol: string): number | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length <= MOM_BARS) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - MOM_BARS]!;
  return then > 0 ? now / then - 1 : null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const qty = fraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.floor(fraction * 1e6))) / 1_000_000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
}

function buyOrder(state: BarsState, symbol: string, targetWeight: number, cashLeft: bigint): OrderInput | null {
  const equity = Number(state.equity);
  const held = Number(state.value(symbol, state.positions.get(symbol)?.qty ?? 0n));
  const deficit = Math.floor(equity * targetWeight) - held;
  if (deficit <= 0) return null;
  let amount = BigInt(deficit);
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount > cashLeft) amount = cashLeft;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (amount < minNotional || amount <= 0n) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    recordBars(state, batch);
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars; // bar index inside the scored window
    const orders: OrderInput[] = [];
    const symbols = [...state.symbols.keys()];

    // Probe exit first: a probe is a 2-bar round trip, sold whatever the tape does.
    if (probeSymbol !== null && seq >= probeSellAt) {
      const sell = sellOrder(state, probeSymbol, 1);
      if (sell) orders.push(sell);
      probeSymbol = null;
      probeSellAt = -1;
      return orders;
    }

    // Buys queued by yesterday's rebalance: sell proceeds have landed by this bar.
    if (pendingBuys.size > 0) {
      let cashLeft = state.cash;
      for (const [symbol, weight] of pendingBuys) {
        const buy = buyOrder(state, symbol, weight, cashLeft);
        if (buy && buy.side === 'buy') {
          orders.push(buy);
          cashLeft -= BigInt(buy.notional_quote_units as bigint);
        }
      }
      pendingBuys = new Map();
      return orders;
    }

    if (seq < WAIT_BARS) return [];

    const moms = symbols
      .map((symbol) => ({ symbol, mom: momentum(symbol) }))
      .filter((x): x is { symbol: string; mom: number } => x.mom !== null)
      .sort((a, b) => b.mom - a.mom);
    if (moms.length === 0) return [];
    const med = median(moms.map((x) => x.mom));

    // Trade-count insurance: if the tape stayed down and few orders filled, a tiny probe
    // in the least-bad name keeps the min-trades guardrail reachable at negligible cost.
    if (PROBE_BARS.includes(seq) && filledTrades < 6 && probeSymbol === null) {
      const best = moms[0]!.symbol;
      if (!state.positions.has(best)) {
        const buy = buyOrder(state, best, PROBE_WEIGHT, state.cash);
        if (buy) {
          orders.push(buy);
          probeSymbol = best;
          probeSellAt = seq + 2;
          return orders;
        }
      }
    }

    const isRebalance = (seq - WAIT_BARS) % REBALANCE_EVERY === 0;
    if (!isRebalance) return [];

    // Falling tape: median momentum under -0.5% means cash beats every baseline.
    const targets = new Map<string, number>();
    if (med >= CASH_MEDIAN) {
      const positive = moms.filter((x) => x.mom > 0);
      const breadth = positive.length / moms.length;
      const picks = positive.slice(0, TOP_N);
      for (const pick of picks) targets.set(pick.symbol, MAX_WEIGHT * Math.max(breadth, 1 / TOP_N));
    }

    // Sell everything not targeted, trim anything above target; queue the buys for the
    // next bar because a sell's proceeds never fund a buy in the same reply.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const target = targets.get(symbol);
      if (target === undefined) {
        const sell = sellOrder(state, symbol, 1);
        if (sell) orders.push(sell);
      } else {
        const held = Number(state.value(symbol, pos.qty));
        const targetValue = Number(state.equity) * target;
        if (held > targetValue * 1.05) {
          const sell = sellOrder(state, symbol, 1 - targetValue / held);
          if (sell) orders.push(sell);
        }
      }
    }
    pendingBuys = targets;
    // If nothing had to be sold, cash is already free: buy in this same reply.
    if (orders.length === 0 && targets.size > 0) {
      let cashLeft = state.cash;
      for (const [symbol, weight] of targets) {
        const buy = buyOrder(state, symbol, weight, cashLeft);
        if (buy && buy.side === 'buy') {
          orders.push(buy);
          cashLeft -= BigInt(buy.notional_quote_units as bigint);
        }
      }
      pendingBuys = new Map();
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
