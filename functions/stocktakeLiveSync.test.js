import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planStocktakeLiveSync } from './stocktakeLiveSync.js';

const ts = (s) => ({ toMillis: () => s * 1000 });

test('warehouse only is not synced', () => {
  assert.equal(planStocktakeLiveSync(null, { warehouseQuantity: 3 }), null);
});
test('storefront confirm syncs warehouse + storefront', () => {
  assert.equal(planStocktakeLiveSync({ warehouseQuantity: 3 }, { warehouseQuantity: 3, storefrontShelfQuantity: 2, storefrontConfirmedAt: ts(10) }), 5);
});
test('recount (new confirmedAt) syncs', () => {
  const before = { warehouseQuantity: 1, storefrontShelfQuantity: 2, storefrontConfirmedAt: ts(10) };
  assert.equal(planStocktakeLiveSync(before, { ...before, storefrontShelfQuantity: 4, storefrontConfirmedAt: ts(20) }), 5);
});
test('sale decrement is not synced', () => {
  const before = { warehouseQuantity: 1, storefrontShelfQuantity: 2, storefrontConfirmedAt: ts(10) };
  assert.equal(planStocktakeLiveSync(before, { ...before, storefrontShelfQuantity: 1, soldDuringStocktake: 1 }), null);
});
test('transfer is not synced, warehouse fix after confirm is', () => {
  const before = { warehouseQuantity: 3, storefrontShelfQuantity: 2, storefrontConfirmedAt: ts(10) };
  assert.equal(planStocktakeLiveSync(before, { ...before, warehouseQuantity: 2, storefrontShelfQuantity: 3, transferToStorefront: 1 }), null);
  assert.equal(planStocktakeLiveSync(before, { ...before, warehouseQuantity: 5 }), 7);
});
