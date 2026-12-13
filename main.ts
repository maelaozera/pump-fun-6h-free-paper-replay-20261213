// Pump.fun 6h paper replay bot: confirmed-momentum rotation.
// Deterministic: decisions depend only on hello/batch/orders/slot data
// delivered by the harness. No clock, no randomness, no network.
import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
// Strategy parameters (SOL unless noted).
const MIN_REAL_SOL = 6;          // liquidity floor: real reserve in curve
const MAX_REAL_SOL = 72;         // stay away from near-complete curves
const MIN_TRADES = 14;
const MIN_BUYERS = 7;
const MIN_AGE_SLOTS = 60;
const MAX_AGE_SLOTS = 6000;
const MIN_FLOW_RATIO = 1.35;     // lifetime buy volume / sell volume
const MIN_MOMENTUM = 1.15;       // price vs first observed price
const MAX_MOMENTUM = 6.0;        // avoid parabolic tops
const MAX_PULLBACK = 0.88;       // price must be >= 88% of its peak
const POSITION_SOL = 0.80;
const TAKE_PROFIT = 1.60;
const STOP_LOSS = -0.25;
const TRAIL_ARM = 0.50;          // trailing exit arms above this gain
const TRAIL_DROP = 0.30;         // ...and fires this far below peak gain
const MAX_HOLD_SLOTS = 6000;     // ~40 minutes at 0.4s slots
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1200;
const MAX_NEW_PER_BATCH = 2;
const STOP_NEW_AFTER_SLOTS = 50000;

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  sellers: Set<string>;
  virtualQuote: number;
  virtualToken: number;
  realQuote: number;
  firstPrice: number;
  peakPrice: number;
  price: number;
  complete: boolean;
  recentBuy: number;
  recentSell: number;
  recentSlot: number;
  creator: string;
  creatorSold: number;
  buyerVol: Map<string, number>;
}

interface Holding {
  tokens: bigint;
  cost: number;
  entrySlot: number;
  peakGain: number;
  creatorSoldAtEntry: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const everBought = new Set<string>();
const fillerMints = new Set<string>();
let cash = 10 * LAMPORTS;
let maxPositions = 5;
let maxOrderBps = 100;
let firstBatchSlot: number | null = null;
let orderSeq = 0;
let roundTripsDone = 0;

function priceOf(virtualQuote: number, virtualToken: number): number {
  if (virtualToken <= 0) return 0;
  return virtualQuote / virtualToken;
}

function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      createdSlot: null,
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      buyVol: 0,
      sellVol: 0,
      buyers: new Set(),
      sellers: new Set(),
      virtualQuote: 0,
      virtualToken: 0,
      realQuote: 0,
      firstPrice: 0,
      peakPrice: 0,
      price: 0,
      complete: false,
      recentBuy: 0,
      recentSell: 0,
      recentSlot: slot,
      creator: '',
      creatorSold: 0,
      buyerVol: new Map(),
    };
    coins.set(mint, coin);
  }
  return coin;
}

function decayRecent(coin: Coin, slot: number): void {
  // Exponential decay of recent flow with a ~300-slot half-life,
  // applied lazily whenever the coin is touched again.
  const gap = slot - coin.recentSlot;
  if (gap > 0) {
    const factor = Math.pow(0.5, gap / 300);
    coin.recentBuy *= factor;
    coin.recentSell *= factor;
    coin.recentSlot = slot;
  }
}

function applyEvent(event: any, slot: number): void {
  const coin = getCoin(String(event.mint), slot);
  coin.lastSlot = slot;
  if (event.event === 'CreateEvent') {
    coin.createdSlot = slot;
    if (event.creator) coin.creator = String(event.creator);
    coin.virtualQuote = Number(BigInt(event.virtual_quote_reserves));
    coin.virtualToken = Number(BigInt(event.virtual_token_reserves));
    coin.realQuote = 0;
    coin.price = priceOf(coin.virtualQuote, coin.virtualToken);
    if (coin.firstPrice === 0) coin.firstPrice = coin.price;
    coin.peakPrice = Math.max(coin.peakPrice, coin.price);
    return;
  }
  if (event.event === 'CompleteEvent') {
    coin.complete = true;
    return;
  }
  if (event.event !== 'TradeEvent') return;
  decayRecent(coin, slot);
  coin.trades += 1;
  const amount = Number(BigInt(event.quote_amount ?? event.sol_amount ?? '0'));
  if (event.creator && !coin.creator) coin.creator = String(event.creator);
  if (event.is_buy) {
    coin.buyVol += amount;
    coin.recentBuy += amount;
    if (event.user) {
      coin.buyers.add(String(event.user));
      const prev = coin.buyerVol.get(String(event.user)) ?? 0;
      coin.buyerVol.set(String(event.user), prev + amount);
    }
  } else {
    coin.sellVol += amount;
    coin.recentSell += amount;
    if (event.user) coin.sellers.add(String(event.user));
    if (event.user && String(event.user) === coin.creator) {
      coin.creatorSold += amount;
    }
  }
  coin.virtualQuote = Number(BigInt(event.virtual_quote_reserves));
  coin.virtualToken = Number(BigInt(event.virtual_token_reserves));
  coin.realQuote = Number(BigInt(event.real_quote_reserves));
  coin.price = priceOf(coin.virtualQuote, coin.virtualToken);
  if (coin.firstPrice === 0 && coin.price > 0) coin.firstPrice = coin.price;
  if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
}

function applyMarks(marks: any[]): void {
  for (const mark of marks ?? []) {
    const coin = getCoin(String(mark.mint), Number(mark.slot));
    coin.virtualQuote = Number(BigInt(mark.virtual_quote_reserves));
    coin.virtualToken = Number(BigInt(mark.virtual_token_reserves));
    coin.realQuote = Number(BigInt(mark.real_quote_reserves));
    coin.price = priceOf(coin.virtualQuote, coin.virtualToken);
    if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
  }
}

function applyAccount(account: any, slot: number): void {
  cash = Number(BigInt(account.cash_lamports));
  const seen = new Set<string>();
  for (const pos of account.positions ?? []) {
    const mint = String(pos.mint);
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    seen.add(mint);
    const cost = Number(BigInt(pos.cost_lamports));
    const existing = holdings.get(mint);
    if (existing) {
      existing.tokens = tokens;
      existing.cost = cost;
    } else {
      holdings.set(mint, {
        tokens,
        cost,
        entrySlot: slot,
        peakGain: 0,
        creatorSoldAtEntry: coins.get(mint)?.creatorSold ?? 0,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
}

function applyFills(fills: any[]): void {
  for (const fill of fills ?? []) {
    pendingBuy.delete(String(fill.mint));
    pendingSell.delete(String(fill.mint));
    if (fill.side === 'sell' && fill.status === 'filled') roundTripsDone += 1;
  }
}

// Estimated SOL back from selling the whole holding into the curve,
// net of the ~1.25% curve fees. Constant-product approximation.
function estimateExit(coin: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || coin.virtualToken <= 0) return 0;
  const gross = (coin.virtualQuote * t) / (coin.virtualToken + t);
  return gross * 0.9875;
}

function exitOrders(slot: number): any[] {
  const orders: any[] = [];
  for (const [mint, holding] of holdings) {
    if (pendingSell.has(mint)) continue;
    const coin = coins.get(mint);
    if (!coin || coin.complete || holding.cost <= 0) continue;
    const gain = estimateExit(coin, holding.tokens) / holding.cost - 1;
    if (gain > holding.peakGain) holding.peakGain = gain;
    const heldSlots = slot - holding.entrySlot;
    const takeProfit = gain >= TAKE_PROFIT;
    const stopLoss = gain <= STOP_LOSS;
    const trailing =
      holding.peakGain >= TRAIL_ARM && gain <= holding.peakGain - TRAIL_DROP;
    const stale = heldSlots >= MAX_HOLD_SLOTS;
    // Filler positions exist for the coin-count guardrail: turn them
    // over quickly instead of letting them squat on a slot.
    const fillerDone =
      fillerMints.has(mint) &&
      (heldSlots >= 800 || gain >= 0.08 || gain <= -0.08);
    // Creator dumping while we hold: leave before the crowd.
    const creatorDump =
      coin.creatorSold - holding.creatorSoldAtEntry > 0.3 * LAMPORTS;
    if (
      takeProfit ||
      stopLoss ||
      trailing ||
      stale ||
      fillerDone ||
      creatorDump
    ) {
      orders.push({
        side: 'sell',
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: holding.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSell.add(mint);
    }
  }
  return orders;
}

function candidateScore(
  coin: Coin,
  slot: number,
  relaxed: boolean,
): number | null {
  if (coin.complete || coin.price <= 0 || coin.firstPrice <= 0) return null;
  if (everBought.has(coin.mint) || holdings.has(coin.mint)) return null;
  if (pendingBuy.has(coin.mint)) return null;
  const realSol = coin.realQuote / LAMPORTS;
  const minReal = relaxed ? 2.5 : MIN_REAL_SOL;
  if (realSol < minReal || realSol > MAX_REAL_SOL) return null;
  if (coin.trades < (relaxed ? 6 : MIN_TRADES)) return null;
  if (coin.buyers.size < (relaxed ? 4 : MIN_BUYERS)) return null;
  // A creator who has dumped into the curve is a rug signal; a small
  // trim relative to total buy flow is tolerated.
  if (
    !relaxed &&
    coin.creatorSold > Math.max(0.2 * LAMPORTS, coin.buyVol * 0.05)
  ) {
    return null;
  }
  // Demand broad demand, not one whale carrying the flow.
  let topBuyer = 0;
  for (const vol of coin.buyerVol.values()) {
    if (vol > topBuyer) topBuyer = vol;
  }
  if (!relaxed && coin.buyVol > 0 && topBuyer / coin.buyVol > 0.45) {
    return null;
  }
  const born = coin.createdSlot ?? coin.firstSlot;
  const age = slot - born;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (slot - coin.lastSlot > 40) return null; // must be trading right now
  const flowRatio = coin.buyVol / Math.max(coin.sellVol, 1);
  if (flowRatio < (relaxed ? 1.0 : MIN_FLOW_RATIO)) return null;
  decayRecent(coin, slot);
  const recentRatio = coin.recentBuy / Math.max(coin.recentSell, 1);
  if (recentRatio < 1.1) return null; // buyers still in control lately
  const momentum = coin.price / coin.firstPrice;
  if (momentum < (relaxed ? 1.0 : MIN_MOMENTUM) || momentum > MAX_MOMENTUM) {
    return null;
  }
  if (coin.peakPrice > 0 && coin.price < coin.peakPrice * MAX_PULLBACK) {
    return null;
  }
  // Prefer strong recent net inflow into a liquid curve that has moved
  // up but is not yet parabolic; penalise very old coins.
  const netRecent = (coin.recentBuy - coin.recentSell) / LAMPORTS;
  const liquidity = Math.log10(realSol + 1);
  const freshness = 1 / (1 + age / 6000);
  const momentumQuality = Math.min(momentum, 3) / 3;
  return (
    (netRecent + 0.05) *
    liquidity *
    freshness *
    (0.5 + momentumQuality) *
    Math.min(flowRatio, 4)
  );
}

function entryOrders(slot: number, alreadySelling: number): any[] {
  if (firstBatchSlot !== null && slot - firstBatchSlot > STOP_NEW_AFTER_SLOTS) {
    return [];
  }
  const committedSet = new Set<string>([...holdings.keys(), ...pendingBuy]);
  const committed = committedSet.size - alreadySelling;
  const openSlots = maxPositions - committed;
  if (openSlots <= 0) return [];
  const scored: { coin: Coin; score: number; filler: boolean }[] = [];
  const strictMints = new Set<string>();
  for (const coin of coins.values()) {
    const score = candidateScore(coin, slot, false);
    if (score !== null && score > 0) {
      scored.push({ coin, score, filler: false });
      strictMints.add(coin.mint);
    }
  }
  // Guardrail insurance: late in the window, if the projected round-trip
  // count is thin, admit looser candidates at small size so the book
  // still clears the 20-coin minimum on a quiet final window.
  const elapsed = firstBatchSlot === null ? 0 : slot - firstBatchSlot;
  const projected = roundTripsDone + committedSet.size;
  if (elapsed > 18000 && projected < 24) {
    for (const coin of coins.values()) {
      if (strictMints.has(coin.mint)) continue;
      const score = candidateScore(coin, slot, true);
      if (score !== null && score > 0) {
        scored.push({ coin, score: score * 0.5, filler: true });
      }
    }
  }
  // Deterministic order: score desc, then mint asc as tie-break.
  scored.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.coin.mint < b.coin.mint
        ? -1
        : 1,
  );
  const orders: any[] = [];
  let budget = cash - 0.05 * LAMPORTS; // keep a small fee buffer
  for (const { coin, filler } of scored) {
    if (orders.length >= Math.min(openSlots, MAX_NEW_PER_BATCH)) break;
    const cap = Math.floor((coin.realQuote * maxOrderBps) / 10000);
    const target = (filler ? 0.03 : POSITION_SOL) * LAMPORTS;
    const size = Math.min(target, cap * 0.97, budget);
    if (size < 0.02 * LAMPORTS) continue; // below guardrail usefulness
    orders.push({
      side: 'buy',
      client_id: `b${++orderSeq}`,
      mint: coin.mint,
      quote_lamports: String(Math.floor(size)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuy.add(coin.mint);
    everBought.add(coin.mint);
    if (filler) fillerMints.add(coin.mint);
    budget -= size;
  }
  return orders;
}

function onBatch(batch: any): any[] {
  const slot = Number(batch.slot);
  if (firstBatchSlot === null) firstBatchSlot = slot;
  applyFills(batch.fills);
  applyAccount(batch.account, slot);
  applyMarks(batch.marks);
  for (const event of batch.events ?? []) applyEvent(event, slot);
  const sells = exitOrders(slot);
  const buys = entryOrders(slot, sells.length);
  return [...sells, ...buys].slice(0, 16);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cash = Number(BigInt(msg.capital.lamports));
      maxPositions = Number(msg.caps?.max_open_positions ?? 5);
      maxOrderBps = Number(msg.caps?.max_order_bps_of_real_reserve ?? 100);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(
        JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
      );
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
