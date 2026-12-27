import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const closes: Map<string, bigint[]> = new Map();
const peakCloses: Map<string, bigint> = new Map();
const cooldowns: Map<string, number> = new Map();
let tradableBarsCount = 0;
let pendingBuys: string[] = [];

runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) {
      let list = closes.get(b.symbol);
      if (!list) {
        list = [];
        closes.set(b.symbol, list);
      }
      const symObj = state.symbols.get(b.symbol);
      if (symObj) {
        const scale = BigInt(symObj.price_scale);
        const numericVal = parseScaled(b.c, scale);
        list.push(numericVal);
      }
    }

    if (state.warmingUp) {
      return [];
    }

    tradableBarsCount++;

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') {
        peakCloses.delete(fill.symbol);
      }
    }

    const orders: OrderInput[] = [];
    const currentSeq = state.seq;

    for (const [symbol, pos] of state.positions) {
      const c = state.close(symbol);
      if (c === null) continue;
      let peak = peakCloses.get(symbol);
      if (peak === undefined || c > peak) {
        peak = c;
        peakCloses.set(symbol, peak);
      }
      const val = state.value(symbol, pos.qty);
      const cost = pos.cost;
      const hitStopLoss = val <= (cost * 955n) / 1000n;
      const hitPeakLoss = c <= (peak * 97n) / 100n;

      if (hitStopLoss || hitPeakLoss) {
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: 450,
        });
        cooldowns.set(symbol, currentSeq + 10);
        peakCloses.delete(symbol);
      }
    }

    if (pendingBuys.length > 0) {
      const toBuy = [...pendingBuys];
      pendingBuys = [];
      for (const symbol of toBuy) {
        if (state.positions.has(symbol)) continue;
        const cd = cooldowns.get(symbol) || 0;
        if (currentSeq <= cd) continue;
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        const targetNotional = (state.equity * 3n) / 15n;
        const room = state.weightRoom(symbol);
        const capNotional = room < state.cash ? room : state.cash;
        const finalNotional = targetNotional < capNotional ? targetNotional : capNotional;
        if (finalNotional >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: finalNotional,
            max_slippage_bps: 350,
          });
        }
      }
    }

    const shouldRebalance = tradableBarsCount >= 6 && tradableBarsCount % 6 === 0;
    if (shouldRebalance) {
      const scores: Array<{ symbol: string; score: number }> = [];
      for (const [symbol, list] of closes.entries()) {
        if (list.length < 6) continue;
        const len = list.length;
        const cNow = list[len - 1];
        const c6 = (len - 1 - 6 >= 0) ? list[len - 1 - 6] : list[0];
        const idx18 = len - 1 - 18;
        const c18 = idx18 >= 0 ? list[idx18] : list[0];
        const r18 = Number(cNow - c18) / Number(c18);
        const r6 = Number(cNow - c6) / Number(c6);
        const score = 0.7 * r18 - 0.7 * r6;
        scores.push({ symbol, score });
      }

      scores.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.symbol.localeCompare(b.symbol);
      });

      const want: string[] = [];
      for (const item of scores) {
        if (want.length >= 3) break;
        if (item.score > 0) {
          const cd = cooldowns.get(item.symbol) || 0;
          if (currentSeq > cd) {
            want.push(item.symbol);
          }
        }
      }

      const notHeldSells: string[] = [];
      for (const [symbol] of state.positions) {
        if (!want.includes(symbol)) {
          const pos = state.positions.get(symbol);
          if (pos) {
            orders.push({
              side: 'sell',
              symbol,
              qty: pos.qty,
              max_slippage_bps: 450,
            });
            notHeldSells.push(symbol);
          }
        }
      }

      const wantNotHeld = want.filter(s => !state.positions.has(s));

      if (notHeldSells.length > 0) {
        pendingBuys = wantNotHeld;
      } else {
        for (const symbol of wantNotHeld) {
          const cd = cooldowns.get(symbol) || 0;
          if (currentSeq <= cd) continue;
          if (orders.length >= state.hello.caps.max_orders_per_bar) break;
          const targetNotional = (state.equity * 60n) / 100n / 3n;
          const room = state.weightRoom(symbol);
          const capNotional = room < state.cash ? room : state.cash;
          const finalNotional = targetNotional < capNotional ? targetNotional : capNotional;
          if (finalNotional >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: finalNotional,
              max_slippage_bps: 350,
            });
          }
        }
      }
    }

    let filledTradesCount = 0;
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        filledTradesCount++;
      }
    }

    if (
      tradableBarsCount > 36 &&
      filledTradesCount < 8 &&
      state.positions.size === 0 &&
      pendingBuys.length === 0
    ) {
      const scores: Array<{ symbol: string; score: number }> = [];
      for (const [symbol, list] of closes.entries()) {
        if (list.length < 6) continue;
        const len = list.length;
        const cNow = list[len - 1];
        const c6 = (len - 1 - 6 >= 0) ? list[len - 1 - 6] : list[0];
        const idx18 = len - 1 - 18;
        const c18 = idx18 >= 0 ? list[idx18] : list[0];
        const r18 = Number(cNow - c18) / Number(c18);
        const r6 = Number(cNow - c6) / Number(c6);
        const score = 0.7 * r18 - 0.7 * r6;
        scores.push({ symbol, score });
      }
      scores.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.symbol.localeCompare(b.symbol);
      });

      const top2 = scores.slice(0, 2);
      for (const item of top2) {
        const cd = cooldowns.get(item.symbol) || 0;
        if (currentSeq <= cd) continue;
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        const targetNotional = (state.equity * 6n) / 100n;
        const room = state.weightRoom(item.symbol);
        const capNotional = room < state.cash ? room : state.cash;
        const finalNotional = targetNotional < capNotional ? targetNotional : capNotional;
        if (finalNotional >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({
            side: 'buy',
            symbol: item.symbol,
            notional_quote_units: finalNotional,
            max_slippage_bps: 350,
          });
        }
      }
    }

    if (orders.length > state.hello.caps.max_orders_per_bar) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    return orders;
  },
});

function parseScaled(str: string, scale: bigint): bigint {
  const parts = str.split('.');
  if (parts.length === 1) {
    return BigInt(parts[0]) * (10n ** scale);
  }
  const intPart = parts[0];
  let fracPart = parts[1];
  if (BigInt(scale) > BigInt(fracPart.length)) {
    fracPart = fracPart.padEnd(Number(scale), '0');
  } else {
    fracPart = fracPart.slice(0, Number(scale));
  }
  return BigInt(intPart + fracPart);
}
