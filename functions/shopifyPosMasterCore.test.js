import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  catchupSinceMs,
  eventsFromGraphqlOrder,
  fulfillmentFromWebhook,
  isTrackedLocation,
  planFulfillmentEvents,
  planRefundEvent,
  refundFromWebhook
} from './shopifyPosMasterCore.js';

const CUTOFF = Date.parse('2026-12-23T09:00:00Z');
const after = '2026-12-23T10:00:00Z';
const before = '2026-12-23T08:00:00Z';

test('発送の通知: 同じ variant の行をまとめ、数のない行は外す', () => {
  const f = fulfillmentFromWebhook({
    id: 555, status: 'success', created_at: after, location_id: 1185,
    line_items: [{ variant_id: 11, quantity: 1 }, { variant_id: 11, quantity: 2 }, { variant_id: 12, quantity: 0 }, { variant_id: null, quantity: 1 }]
  });
  assert.equal(f.id, '555');
  assert.equal(f.locationId, '1185');
  assert.deepEqual(f.lines, [{ variantId: 'gid://shopify/ProductVariant/11', quantity: 3 }]);
});

test('切り替え後の発送は1回だけ引く', () => {
  const fulfillment = { id: '1', status: 'success', createdAtMs: Date.parse(after) };
  assert.deepEqual(planFulfillmentEvents({ fulfillment, cutoffMs: CUTOFF }), [{ key: 'fulfillment_1', sign: -1 }]);
  assert.deepEqual(planFulfillmentEvents({ fulfillment, cutoffMs: CUTOFF, applied: new Set(['fulfillment_1']) }), []);
});

test('切り替え前の発送は引かない(前の仕組みで写し済み)', () => {
  const fulfillment = { id: '1', status: 'success', createdAtMs: Date.parse(before) };
  assert.deepEqual(planFulfillmentEvents({ fulfillment, cutoffMs: CUTOFF }), []);
});

test('取消: 引いた発送だけ戻す・切り替え前の発送の取消は切り替え後なら戻す', () => {
  const cancelled = { id: '1', status: 'cancelled', createdAtMs: Date.parse(after), updatedAtMs: Date.parse(after) };
  assert.deepEqual(planFulfillmentEvents({ fulfillment: cancelled, cutoffMs: CUTOFF, applied: new Set(['fulfillment_1']) }), [{ key: 'fulfillment_1_cancel', sign: 1 }]);
  assert.deepEqual(planFulfillmentEvents({ fulfillment: cancelled, cutoffMs: CUTOFF, applied: new Set(['fulfillment_1', 'fulfillment_1_cancel']) }), []);
  const old = { id: '2', status: 'cancelled', createdAtMs: Date.parse(before), updatedAtMs: Date.parse(after) };
  assert.deepEqual(planFulfillmentEvents({ fulfillment: old, cutoffMs: CUTOFF }), [{ key: 'fulfillment_2_cancel', sign: 1 }]);
  const oldBoth = { id: '3', status: 'cancelled', createdAtMs: Date.parse(before), updatedAtMs: Date.parse(before) };
  assert.deepEqual(planFulfillmentEvents({ fulfillment: oldBoth, cutoffMs: CUTOFF }), []);
});

test('引く前に取り消された発送は、印だけ付けて在庫は動かさない', () => {
  const cancelled = { id: '9', status: 'cancelled', createdAtMs: Date.parse(after) };
  assert.deepEqual(planFulfillmentEvents({ fulfillment: cancelled, cutoffMs: CUTOFF }), [
    { key: 'fulfillment_9', sign: 0 }, { key: 'fulfillment_9_cancel', sign: 0 }
  ]);
});

test('返金: 在庫に戻した行(return)だけ足す。未発送の取消(cancel)と戻さない返金は足さない', () => {
  const refund = refundFromWebhook({
    id: 77, created_at: after,
    refund_line_items: [
      { quantity: 1, restock_type: 'return', location_id: 1185, line_item: { variant_id: 11 } },
      { quantity: 1, restock_type: 'cancel', location_id: 1185, line_item: { variant_id: 12 } },
      { quantity: 1, restock_type: 'no_restock', line_item: { variant_id: 13 } }
    ]
  });
  assert.equal(refund.lines.length, 1);
  assert.equal(refund.lines[0].variantId, 'gid://shopify/ProductVariant/11');
  assert.deepEqual(planRefundEvent({ refund, cutoffMs: CUTOFF }), [{ key: 'refund_77', sign: 1 }]);
  assert.deepEqual(planRefundEvent({ refund, cutoffMs: CUTOFF, applied: new Set(['refund_77']) }), []);
  assert.deepEqual(planRefundEvent({ refund: { ...refund, createdAtMs: Date.parse(before) }, cutoffMs: CUTOFF }), []);
  assert.deepEqual(planRefundEvent({ refund: { ...refund, lines: [] }, cutoffMs: CUTOFF }), []);
});

test('夜間の読み直し(GraphQL)を同じ形にする', () => {
  const { fulfillments, refunds } = eventsFromGraphqlOrder({
    fulfillments: [{
      id: 'gid://shopify/Fulfillment/5', status: 'SUCCESS', createdAt: after, updatedAt: after, location: { id: 'gid://shopify/Location/1185' },
      fulfillmentLineItems: { nodes: [{ quantity: 2, lineItem: { variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/9' } } } }] }
    }],
    refunds: [{
      id: 'gid://shopify/Refund/6', createdAt: after,
      refundLineItems: { nodes: [
        { quantity: 1, restockType: 'RETURN', location: { id: 'gid://shopify/Location/1185' }, lineItem: { variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/9' } } } },
        { quantity: 1, restockType: 'NO_RESTOCK', location: null, lineItem: { variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/8' } } } }
      ] }
    }]
  });
  assert.equal(fulfillments[0].id, '5');
  assert.equal(fulfillments[0].status, 'success');
  assert.equal(fulfillments[0].locationId, '1185');
  assert.deepEqual(fulfillments[0].lines, [{ inventoryItemId: 'gid://shopify/InventoryItem/9', quantity: 2 }]);
  assert.equal(refunds[0].lines.length, 1);
  assert.equal(refunds[0].lines[0].locationId, '1185');
});

test('対象ロケーションの判定', () => {
  assert.equal(isTrackedLocation('1185', ['1185']), true);
  assert.equal(isTrackedLocation('gid://shopify/Location/2', ['1185']), false);
  assert.equal(isTrackedLocation('', ['1185']), true);
  assert.equal(isTrackedLocation('', ['1185', '2']), false);
  assert.equal(isTrackedLocation('2', []), true);
});

test('読み直す期間: 前回の2時間前から、切り替え時刻と3日前より前は見ない', () => {
  const now = Date.parse('2026-12-25T18:00:00Z');
  assert.equal(catchupSinceMs({ nowMs: now, cutoffMs: CUTOFF }), CUTOFF);
  const last = Date.parse('2026-12-24T18:00:00Z');
  assert.equal(catchupSinceMs({ nowMs: now, lastCatchupAtMs: last, cutoffMs: CUTOFF }), last - 2 * 3600 * 1000);
  const later = Date.parse('2027-01-10T18:00:00Z');
  assert.equal(catchupSinceMs({ nowMs: later, cutoffMs: CUTOFF }), later - 3 * 24 * 3600 * 1000);
});
