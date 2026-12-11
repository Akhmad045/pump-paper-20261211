// Unit tests for the strategy's decision rules, driving BotState the way the
// harness does. Run: node --test test/strategy.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BotState } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from '../strategy.ts';

const MINT = 'FdfDYUcHRar4ezebmC7dbYvFLjoFK7ceUy5WzHzvpump';
const CREATOR = 'E1CrPhVtP9A7XWyAZQacdG5LxZSENRDm2FVrmV3Ndz1Y';
const BUYERS = [
  'J72g3ptE4QZXEMBYcdRjp39LGYjRXwJvGyUYKeHH3Ew7',
  '8JqQ8zXw6wDCWrgye9ZmUiBFgc7FRTPRuq7k6phyMAvK1dmsB4UgYjMAZhGxxGdYSe2ipTi5hkhGB7f1YZqN5VS'.slice(0, 44),
  '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf',
  '7VtfL8fvgNfhz17qKRMjzQEXgbdpnHHHQRh54R9jP2RJ',
];

function hello() {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '1',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  } as never;
}

// A curve state: virtual quote = 30 + real (SOL), token reserves from constant product.
function reserves(realSol: number) {
  const vq = (30 + realSol) * 1e9;
  const vt = (30e9 * 1.073e15) / vq;
  return {
    virtual_quote_reserves: String(Math.floor(vq)),
    virtual_token_reserves: String(Math.floor(vt)),
    real_quote_reserves: String(Math.floor(realSol * 1e9)),
    real_token_reserves: String(Math.floor(vt * 0.74)),
  };
}

function trade(slot: number, user: string, sol: number, isBuy: boolean, realAfter: number) {
  return {
    event: 'TradeEvent',
    mint: MINT,
    sol_amount: String(Math.floor(sol * 1e9)),
    token_amount: '1000000000',
    is_buy: isBuy,
    user,
    timestamp: '0',
    virtual_sol_reserves: reserves(realAfter).virtual_quote_reserves,
    real_sol_reserves: reserves(realAfter).real_quote_reserves,
    fee_recipient: CREATOR,
    fee_basis_points: '95',
    fee: '0',
    creator: CREATOR,
    creator_fee_basis_points: '30',
    creator_fee: '0',
    track_volume: false,
    total_unclaimed_tokens: '0',
    total_claimed_tokens: '0',
    current_sol_volume: '0',
    last_update_timestamp: '0',
    ix_name: isBuy ? 'buy' : 'sell',
    mayhem_mode: false,
    cashback_fee_basis_points: '0',
    cashback: '0',
    buyback_fee_basis_points: '0',
    buyback_fee: '0',
    shareholders: [],
    quote_mint: '11111111111111111111111111111111',
    quote_amount: String(Math.floor(sol * 1e9)),
    holder_rewards_bps: '0',
    holder_rewards: '0',
    creator_fee_unclaimed: '0',
    ...reserves(realAfter),
    slot,
    signature: 'sig',
    block_time: 0,
    chain_seq: slot,
  } as never;
}

function batch(seq: number, slot: number, events: never[], account?: unknown, fills: never[] = []) {
  return {
    type: 'batch',
    seq,
    slot,
    events,
    marks: [],
    fills,
    account: account ?? { cash_lamports: '10000000000', positions: [] },
  } as never;
}

test('enters a coin with proven clean demand, sized by the 1% cap', () => {
  const state = new BotState(hello());
  const strat = createStrategy();
  const events = [
    trade(100, CREATOR, 1, true, 1),
    trade(150, BUYERS[0], 9, true, 10),
    trade(190, BUYERS[1], 9, true, 19),
    trade(230, BUYERS[2], 9, true, 28),
  ];
  const b = batch(0, 230, events);
  state.applyBatch(b);
  const orders = strat.onBatch(state, b);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  // cap = 1% of 28 SOL real = 0.28 SOL
  assert.equal(orders[0].side === 'buy' ? orders[0].quote_lamports : 0n, 280_000_000n);
});

test('does not enter when sell flow dominates recent flow', () => {
  const state = new BotState(hello());
  const strat = createStrategy();
  const events = [
    trade(100, CREATOR, 4, true, 4),
    trade(101, BUYERS[0], 4, true, 8),
    trade(102, BUYERS[1], 4, true, 12),
    trade(103, BUYERS[0], 3.5, false, 8.5),
    trade(104, BUYERS[1], 3, false, 5.5),
  ];
  const b = batch(0, 104, events);
  state.applyBatch(b);
  const orders = strat.onBatch(state, b);
  assert.equal(orders.filter((o) => o.side === 'buy').length, 0);
});

test('hard stop exits a held position that fell past the stop', () => {
  const state = new BotState(hello());
  const strat = createStrategy();
  const entryEvents = [
    trade(100, CREATOR, 2, true, 2),
    trade(101, BUYERS[0], 3, true, 5),
    trade(102, BUYERS[1], 3, true, 8),
    trade(103, BUYERS[2], 2, true, 10),
  ];
  const b0 = batch(0, 103, entryEvents);
  state.applyBatch(b0);
  strat.onBatch(state, b0);
  // Position: 0.1 SOL cost. Tokens bought at real=10 price; then price collapses to real=4.
  const priceAt10 = 40e9 / ((30e9 * 1.073e15) / 40e9);
  const tokens = BigInt(Math.floor(0.1e9 / priceAt10));
  const account = {
    cash_lamports: '9900000000',
    positions: [{ mint: MINT, token_amount: String(tokens), cost_lamports: '100000000' }],
  };
  const b1 = batch(1, 200, [trade(200, BUYERS[3], 1, false, 4)], account);
  state.applyBatch(b1);
  const orders = strat.onBatch(state, b1);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'sell');
  assert.equal(orders[0].side === 'sell' ? orders[0].token_amount : 0n, tokens);
});

test('defaults keep guardrail pacing and de-risking constants sane', () => {
  assert.ok(DEFAULT_PARAMS.budgetCapSol <= 3);
  assert.ok(DEFAULT_PARAMS.maxExposureSol < 10);
  const strat = createStrategy();
  assert.equal(strat.desiredDistinct(0), 4);
  assert.equal(strat.desiredDistinct(60000), 24);
});
