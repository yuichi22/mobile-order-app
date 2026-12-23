// 棚卸しの途中で、店頭まで数え終わった商品の在庫をその場でレジ(と Shopify)へ反映するかの判定。
// 2026-12-23 石原さん決定: 「店頭確定済み」になった商品は、倉庫＋店頭の数をすぐ在庫にする。
// - 倉庫しか数えていない商品は送らない(店頭分が無いのか未カウントなのか分からないため。終了時に反映)
// - 数えなかった商品の0化は今までどおり終了時だけ
// - 販売による店頭数の減算(storefrontShelfQuantity だけが減る)や品出し(倉庫→店頭、合計は同じ)は
//   在庫側も同じだけ動いているので反映しない
const num = (v) => Math.max(Number(v || 0), 0);
const tsMs = (ts) => {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts._seconds === 'number') return ts._seconds * 1000 + Math.floor((ts._nanoseconds || 0) / 1e6);
  return 0;
};

export const stocktakeItemTotal = (item) => num(item?.warehouseQuantity) + num(item?.storefrontShelfQuantity);

// 戻り値: 反映する数(null = 反映しない)
export const planStocktakeLiveSync = (before, after) => {
  if (!after || !after.storefrontConfirmedAt) return null;
  const confirmedChanged = tsMs(after.storefrontConfirmedAt) !== tsMs(before?.storefrontConfirmedAt);
  const warehouseChanged = num(after.warehouseQuantity) !== num(before?.warehouseQuantity);
  const transferChanged = num(after.transferToStorefront) !== num(before?.transferToStorefront);
  if (confirmedChanged || (warehouseChanged && !transferChanged)) return stocktakeItemTotal(after);
  return null;
};
