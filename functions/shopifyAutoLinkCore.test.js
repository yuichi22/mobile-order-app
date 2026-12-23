import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as autoLinkCore from './shopifyAutoLinkCore.js';
import { indexShopifyVariantsByBarcode, planBarcodeAutoLinks } from './shopifyAutoLinkCore.js';

const v = (barcode, n, status = 'ACTIVE') => ({
  barcode,
  productId: `gid://shopify/Product/${n}`,
  variantId: `gid://shopify/ProductVariant/${n}`,
  inventoryItemId: `gid://shopify/InventoryItem/${n}`,
  productStatus: status
});

test('バーコードで引ける・非公開とバーコード重複は使わない', () => {
  const { byBarcode, ambiguous } = indexShopifyVariantsByBarcode([
    v('111', 1), v('222', 2), v('222', 3), v('333', 4, 'ARCHIVED'), v('', 5), v('444', 6, 'DRAFT')
  ]);
  assert.equal(byBarcode.get('111').inventoryItemId, 'gid://shopify/InventoryItem/1');
  assert.equal(byBarcode.has('222'), false);
  assert.ok(ambiguous.has('222'));
  assert.equal(byBarcode.has('333'), false);
  assert.equal(byBarcode.get('444').status, 'DRAFT');
});

test('非公開の古い商品と同じバーコードでも、公開中が1つならそれにひも付く', () => {
  const { byBarcode } = indexShopifyVariantsByBarcode([v('111', 1, 'ARCHIVED'), v('111', 2)]);
  assert.equal(byBarcode.get('111').variantId, 'gid://shopify/ProductVariant/2');
});

test('未ひも付けの商品だけをひも付ける', () => {
  const { byBarcode } = indexShopifyVariantsByBarcode([v('111', 1), v('222', 2), v('555', 5)]);
  const { links, skipped } = planBarcodeAutoLinks({
    byBarcode,
    products: [
      { id: 'a', barcode: '111' },
      { id: 'b', barcode: '222', shopifyInventoryItemId: 'gid://shopify/InventoryItem/2' },
      { id: 'c', barcode: '999' },
      { id: 'd', barcode: '' },
      { id: 'e', barcode: '555', shopifyInventorySyncDisabled: true }
    ]
  });
  assert.deepEqual(links.map((l) => l.productId), ['a']);
  assert.equal(links[0].inventoryItemId, 'gid://shopify/InventoryItem/1');
  assert.deepEqual(skipped, { duplicateInPos: 0, itemAlreadyLinked: 0 });
});

test('レジ側のバーコード重複・ほかの商品にひも付き済みの在庫アイテムは使わない', () => {
  const { byBarcode } = indexShopifyVariantsByBarcode([v('111', 1), v('222', 2)]);
  const { links, skipped } = planBarcodeAutoLinks({
    byBarcode,
    products: [
      { id: 'a', barcode: '111' },
      { id: 'b', barcode: '111' },
      { id: 'c', barcode: '222' },
      { id: 'd', barcode: 'old', shopifyInventoryItemId: 'gid://shopify/InventoryItem/2' }
    ]
  });
  assert.equal(links.length, 0);
  assert.deepEqual(skipped, { duplicateInPos: 2, itemAlreadyLinked: 1 });
});

test('ひも付け先が Shopify から消えた商品は、同じバーコードの商品へ付け直す', () => {
  const { byBarcode } = indexShopifyVariantsByBarcode([v('111', 1), v('222', 2)]);
  const existingItemIds = new Set(['gid://shopify/InventoryItem/1', 'gid://shopify/InventoryItem/2']);
  const { links } = planBarcodeAutoLinks({
    byBarcode,
    existingItemIds,
    products: [
      { id: 'a', barcode: '111', shopifyInventoryItemId: 'gid://shopify/InventoryItem/900' },
      { id: 'b', barcode: '222', shopifyInventoryItemId: 'gid://shopify/InventoryItem/2' },
      { id: 'c', barcode: '333', shopifyInventoryItemId: 'gid://shopify/InventoryItem/901' }
    ]
  });
  assert.deepEqual(links.map((l) => l.productId), ['a']);
  assert.equal(links[0].inventoryItemId, 'gid://shopify/InventoryItem/1');
  assert.equal(links[0].previousInventoryItemId, 'gid://shopify/InventoryItem/900');
});

test('Shopify の一覧を渡さないときは、ひも付き済みの商品に触らない', () => {
  const { byBarcode } = indexShopifyVariantsByBarcode([v('111', 1)]);
  const { links } = planBarcodeAutoLinks({
    byBarcode,
    products: [{ id: 'a', barcode: '111', shopifyInventoryItemId: 'gid://shopify/InventoryItem/900' }]
  });
  assert.equal(links.length, 0);
});

test('消えたひも付け先は、ほかの商品の付け直しを邪魔しない', () => {
  const { byBarcode } = indexShopifyVariantsByBarcode([v('111', 1)]);
  const { links } = planBarcodeAutoLinks({
    byBarcode,
    existingItemIds: new Set(['gid://shopify/InventoryItem/1']),
    products: [
      { id: 'a', barcode: '111', shopifyInventoryItemId: 'gid://shopify/InventoryItem/900' },
      { id: 'z', barcode: 'x', shopifyInventoryItemId: 'gid://shopify/InventoryItem/900' }
    ]
  });
  assert.deepEqual(links.map((l) => l.productId), ['a']);
});

test('バーコード検索の結果から、完全一致・使える候補が1つのときだけ選ぶ', () => {
  const { pickShopifyVariantForBarcode } = autoLinkCore;
  assert.equal(pickShopifyVariantForBarcode([v('111', 1)], '111').inventoryItemId, 'gid://shopify/InventoryItem/1');
  assert.equal(pickShopifyVariantForBarcode([v('1111', 1)], '111'), null);
  assert.equal(pickShopifyVariantForBarcode([v('111', 1), v('111', 2)], '111'), null);
  assert.equal(pickShopifyVariantForBarcode([v('111', 1, 'ARCHIVED'), v('111', 2, 'DRAFT')], '111').variantId, 'gid://shopify/ProductVariant/2');
  assert.equal(pickShopifyVariantForBarcode([v('111', 1)], ''), null);
});

test('検索クエリと「見つからない」の判定', () => {
  const { buildBarcodeSearchQuery, isInventoryItemNotFoundError } = autoLinkCore;
  assert.equal(buildBarcodeSearchQuery(['111', ' 22"2 ', '']), 'barcode:"111" OR barcode:"222"');
  assert.equal(isInventoryItemNotFoundError({ message: 'The specified inventory item could not be found.' }), true);
  assert.equal(isInventoryItemNotFoundError({ message: 'Quantity must be positive' }), false);
});

test('ずれたときは最後に動いた側に合わせる', () => {
  const { decideReconcileSide } = autoLinkCore;
  assert.equal(decideReconcileSide({ pos: 3, shopify: 3, posAtMs: 1, shopifyAtMs: 2 }), 'match');
  assert.equal(decideReconcileSide({ pos: 3, shopify: 2, posAtMs: 100, shopifyAtMs: 200 }), 'shopify');
  assert.equal(decideReconcileSide({ pos: 3, shopify: 2, posAtMs: 300, shopifyAtMs: 200 }), 'pos');
  // いまひも付けた商品はレジが正(Shopify で在庫0のまま作った商品)
  assert.equal(decideReconcileSide({ pos: 4, shopify: 0, posAtMs: 100, shopifyAtMs: 200, newlyLinked: true }), 'pos');
  // 時刻が片方しか分からないときは分かる側、両方分からなければ Shopify
  assert.equal(decideReconcileSide({ pos: 4, shopify: 0, posAtMs: 0, shopifyAtMs: 200 }), 'shopify');
  assert.equal(decideReconcileSide({ pos: 4, shopify: 0, posAtMs: 100, shopifyAtMs: 0 }), 'pos');
  assert.equal(decideReconcileSide({ pos: 4, shopify: 0 }), 'shopify');
});

test('rejectedSetQuantityIndexes picks setQuantities positions only', async () => {
  const { rejectedSetQuantityIndexes } = await import('./shopifyAutoLinkCore.js');
  const errs = [
    { field: ['input', 'setQuantities', '2', 'inventoryItemId'], message: 'The specified inventory item could not be found.' },
    { field: ['input', 'setQuantities', '9', 'inventoryItemId'], message: 'out of range' },
    { field: ['input', 'reason'], message: 'bad reason' },
    { field: null, message: 'no field' }
  ];
  assert.deepEqual([...rejectedSetQuantityIndexes(errs, 5)], [2]);
  assert.equal(rejectedSetQuantityIndexes([], 5).size, 0);
});
