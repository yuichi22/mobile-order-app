// 夜間の在庫点検で、Shopify とまだひも付いていないレジ商品をバーコードで自動ひも付けする純粋関数。
// POS で「新商品」として登録し、Shopify 側に手で variant を足したものは、ひも付け(shopifyInventoryItemId)が
// 無いため在庫が同期されなかった(2026-11-24 報告)。どちらの数が正しいか分からないので、ひも付けた商品は
// 数が一致するまで自動補正・在庫の送受信をせず、差分一覧で人が決める(2026-11-24 石原さん決定)。

const text = (value) => String(value ?? '').trim();

// Shopify の variant 一覧から「バーコード → variant」を作る。非公開(ARCHIVED)の商品は候補にしない。
// 同じバーコードが2つ以上あるものはどれか決められないので ambiguous に入れて使わない。
export const indexShopifyVariantsByBarcode = (variants = []) => {
  const byBarcode = new Map();
  const ambiguous = new Set();
  for (const variant of variants) {
    const barcode = text(variant?.barcode);
    const inventoryItemId = text(variant?.inventoryItemId);
    if (!barcode || !inventoryItemId) continue;
    if (text(variant?.productStatus).toUpperCase() === 'ARCHIVED') continue;
    if (byBarcode.has(barcode)) {
      ambiguous.add(barcode);
      continue;
    }
    byBarcode.set(barcode, {
      shopifyProductId: text(variant?.productId),
      variantId: text(variant?.variantId),
      inventoryItemId,
      status: text(variant?.productStatus).toUpperCase()
    });
  }
  for (const barcode of ambiguous) byBarcode.delete(barcode);
  return { byBarcode, ambiguous };
};

// レジ商品のうち、自動でひも付けてよいものを決める。
// products: { id, barcode, shopifyInventoryItemId, shopifyInventorySyncDisabled }
// - すでにひも付いている商品・在庫同期 OFF の商品・バーコードの無い商品は対象外
// - レジ側に同じバーコードの未ひも付け商品が2つ以上あるときは対象外
// - その在庫アイテムに、この店舗の別の商品がもうひも付いているときは対象外(通知が片方にしか届かないため)
// existingItemIds(Shopify に今ある在庫アイテムの集合)を渡すと、ひも付け先が Shopify から消えた商品
// (削除・作り直し・バリエーションの入れ替え)も未ひも付けとして扱い、同じバーコードの商品へ付け直す。
// 送信が「在庫アイテムが見つからない」で断られ続けていた(2026-12-01 HAUS JAN 2000000008172)。
// 走査が途中で切れたときに誤って外さないよう、全件そろったときだけ渡すこと。
export const planBarcodeAutoLinks = ({ products = [], byBarcode = new Map(), existingItemIds = null }) => {
  const isStale = (product) => {
    const itemId = text(product?.shopifyInventoryItemId);
    return Boolean(itemId) && existingItemIds instanceof Set && !existingItemIds.has(itemId);
  };
  const linkedItemIds = new Set(
    products.filter((p) => !isStale(p)).map((p) => text(p?.shopifyInventoryItemId)).filter(Boolean)
  );
  const unlinkedByBarcode = new Map();
  for (const product of products) {
    if (text(product?.shopifyInventoryItemId) && !isStale(product)) continue;
    if (product?.shopifyInventorySyncDisabled === true) continue;
    const barcode = text(product?.barcode);
    if (!barcode || !byBarcode.has(barcode)) continue;
    const list = unlinkedByBarcode.get(barcode) || [];
    list.push(product);
    unlinkedByBarcode.set(barcode, list);
  }

  const links = [];
  const skipped = { duplicateInPos: 0, itemAlreadyLinked: 0 };
  for (const [barcode, list] of unlinkedByBarcode) {
    if (list.length > 1) { skipped.duplicateInPos += list.length; continue; }
    const target = byBarcode.get(barcode);
    if (linkedItemIds.has(target.inventoryItemId)) { skipped.itemAlreadyLinked += 1; continue; }
    linkedItemIds.add(target.inventoryItemId);
    const previous = text(list[0].shopifyInventoryItemId);
    links.push({ ...target, productId: text(list[0].id), barcode, ...(previous ? { previousInventoryItemId: previous } : {}) });
  }
  return { links, skipped };
};

// Shopify をバーコードで検索した結果から、ひも付けてよい variant を1つ選ぶ(2026-12-01 石原さん・ボス要望:
// ボタンなしで、レジの在庫が変わったら同じバーコードの Shopify 商品と連動させる)。
// 検索は部分一致もありうるのでバーコードの完全一致だけを見る。非公開(ARCHIVED)は使わない。
// 公開中・下書きなど使える候補が2つ以上あるときは、どれか決められないので null。
export const pickShopifyVariantForBarcode = (variants = [], barcode = '') => {
  const target = text(barcode);
  if (!target) return null;
  const candidates = variants.filter((variant) => text(variant?.barcode) === target
    && text(variant?.inventoryItemId)
    && text(variant?.productStatus).toUpperCase() !== 'ARCHIVED');
  if (candidates.length !== 1) return null;
  const [variant] = candidates;
  return {
    shopifyProductId: text(variant.productId),
    variantId: text(variant.variantId),
    inventoryItemId: text(variant.inventoryItemId),
    status: text(variant.productStatus).toUpperCase()
  };
};

// Shopify の検索クエリ(productVariants の query)。バーコードは数字以外も来るので引用符で囲む。
export const buildBarcodeSearchQuery = (barcodes = []) => barcodes
  .map((barcode) => text(barcode).replace(/["\\]/g, ''))
  .filter(Boolean)
  .map((barcode) => `barcode:"${barcode}"`)
  .join(' OR ');

// 送信で Shopify に「在庫アイテムが見つからない」と断られたか(ひも付け先が消えた)。
export const isInventoryItemNotFoundError = (error) => /could not be found|does not exist|not found/i
  .test(text(error?.message));

// inventorySetOnHandQuantities の userErrors から、断られた setQuantities の位置(0始まり)を拾う。
// field は ["input","setQuantities","3","inventoryItemId"] の形。位置が分からないエラーは含めない。
export const rejectedSetQuantityIndexes = (errors, length) => {
  const out = new Set();
  (Array.isArray(errors) ? errors : []).forEach((err) => {
    const field = Array.isArray(err?.field) ? err.field : [];
    const index = Number(field[2]);
    if (field[1] === 'setQuantities' && Number.isInteger(index) && index >= 0 && index < length) out.add(index);
  });
  return out;
};

// 夜間点検でレジと Shopify の数がずれていたとき、どちらに合わせるか(2026-12-01 石原さん決定:
// 「最後に在庫が動いた側が正」)。通知の取りこぼしがどちら向きでも、後から起きた変化を残す。
// - newlyLinked: いまバーコードでひも付けた商品は、レジの数を正にする(Shopify で在庫0のまま作った商品で
//   レジの在庫を消さないため)
// - posAtMs: レジで最後に在庫が動いた時刻(販売・入庫・調整など)。shopifyAtMs: Shopify の在庫が最後に動いた時刻
// - 時刻が分からないときは、分かる側を正とし、どちらも分からなければ従来どおり Shopify に合わせる
// 戻り値: 'match'(ずれなし) / 'pos'(レジの数を Shopify へ送る) / 'shopify'(レジを Shopify の数にする)
export const decideReconcileSide = ({ pos, shopify, posAtMs = 0, shopifyAtMs = 0, newlyLinked = false }) => {
  if (Number(pos) === Number(shopify)) return 'match';
  if (newlyLinked) return 'pos';
  const posAt = Number(posAtMs) || 0;
  const shopifyAt = Number(shopifyAtMs) || 0;
  if (!posAt && !shopifyAt) return 'shopify';
  return shopifyAt > posAt ? 'shopify' : 'pos';
};
