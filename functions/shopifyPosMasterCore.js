// レジの在庫を正にして Shopify と同期するための、Firestore にも Shopify にも触れない純粋関数。
// 2026-12-23 石原さん決定:
// - レジの数が常に正。夜間点検は必ずレジの数に Shopify を合わせる(Shopify の数をレジへ写さない)
// - ネットの発送・発送の取消・返品(在庫に戻す)は「増減」だけレジに足す。Shopify の在庫数は写さない
// - 届かなかった通知は夜間点検で Shopify の注文を読み直して、先に足してから合わせる
// レジ・Shopify の手持ち(on_hand)は発送のときに減る(注文時は減らない)。棚卸しも未発送の物を数えるので、
// 引くタイミングは発送にそろえる。

export const REFUND_WEBHOOK_TOPIC = 'REFUNDS_CREATE';
export const REFUND_TOPIC_HEADER = 'refunds/create';

// 手持ちが減った発送の状態(GraphQL は大文字、REST は小文字)
const APPLIED_FULFILLMENT_STATUSES = new Set(['success', 'open', 'pending']);
const REVERSED_FULFILLMENT_STATUSES = new Set(['cancelled', 'error', 'failure']);

export const numericShopifyId = (value) => String(value ?? '').trim().split('/').pop();

const toMs = (value) => {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
};

export const isTrackedLocation = (locationId, configuredLocations = []) => {
  if (!configuredLocations.length) return true;
  const id = numericShopifyId(locationId);
  // 場所が書かれていない発送・返品は、対象の場所が1つだけのときだけその場所とみなす
  if (!id) return configuredLocations.length === 1;
  return configuredLocations.includes(id);
};

// 同じ variant / 在庫アイテムの行をまとめる。key は variantId か inventoryItemId。
const mergeLines = (lines, key) => {
  const byKey = new Map();
  for (const line of lines) {
    const id = String(line?.[key] || '').trim();
    const quantity = Math.floor(Number(line?.quantity || 0));
    if (!id || !(quantity > 0)) continue;
    byKey.set(id, (byKey.get(id) || 0) + quantity);
  }
  return [...byKey.entries()].map(([id, quantity]) => ({ [key]: id, quantity }));
};

// 発送の通知(REST 形式)を、共通の形にする。
export const fulfillmentFromWebhook = (payload = {}) => ({
  id: numericShopifyId(payload.id),
  status: String(payload.status || '').toLowerCase(),
  createdAtMs: toMs(payload.created_at),
  updatedAtMs: toMs(payload.updated_at),
  locationId: numericShopifyId(payload.location_id),
  lines: mergeLines((Array.isArray(payload.line_items) ? payload.line_items : []).map((item) => ({
    variantId: /^\d+$/.test(String(item?.variant_id || '')) ? `gid://shopify/ProductVariant/${item.variant_id}` : '',
    quantity: item?.quantity
  })), 'variantId')
});

// 返金の通知(REST 形式)。在庫に戻した行(restock_type=return)だけを、場所ごとに取り出す。
// cancel(未発送の取消)は手持ちが動かないので足さない。no_restock は在庫に戻していない。
export const refundFromWebhook = (payload = {}) => ({
  id: numericShopifyId(payload.id),
  createdAtMs: toMs(payload.created_at || payload.processed_at),
  lines: (Array.isArray(payload.refund_line_items) ? payload.refund_line_items : [])
    .filter((row) => String(row?.restock_type || '').toLowerCase() === 'return')
    .map((row) => ({
      variantId: /^\d+$/.test(String(row?.line_item?.variant_id || '')) ? `gid://shopify/ProductVariant/${row.line_item.variant_id}` : '',
      locationId: numericShopifyId(row?.location_id),
      quantity: row?.quantity
    }))
});

// 夜間の読み直し(GraphQL の注文)から、発送と返金を共通の形にする。在庫アイテムまで付いている。
export const eventsFromGraphqlOrder = (order = {}) => {
  const fulfillments = (Array.isArray(order.fulfillments) ? order.fulfillments : []).map((f) => ({
    id: numericShopifyId(f?.id),
    status: String(f?.status || '').toLowerCase(),
    createdAtMs: toMs(f?.createdAt),
    updatedAtMs: toMs(f?.updatedAt),
    locationId: numericShopifyId(f?.location?.id),
    lines: mergeLines((f?.fulfillmentLineItems?.nodes || []).map((row) => ({
      inventoryItemId: row?.lineItem?.variant?.inventoryItem?.id || '',
      quantity: row?.quantity
    })), 'inventoryItemId')
  }));
  const refunds = (Array.isArray(order.refunds) ? order.refunds : []).map((r) => ({
    id: numericShopifyId(r?.id),
    createdAtMs: toMs(r?.createdAt),
    lines: (r?.refundLineItems?.nodes || [])
      .filter((row) => String(row?.restockType || '').toUpperCase() === 'RETURN')
      .map((row) => ({
        inventoryItemId: row?.lineItem?.variant?.inventoryItem?.id || '',
        locationId: numericShopifyId(row?.location?.id),
        quantity: row?.quantity
      }))
  }));
  return { fulfillments, refunds };
};

export const fulfillmentEventKey = (id) => `fulfillment_${id}`;
export const fulfillmentCancelEventKey = (id) => `fulfillment_${id}_cancel`;
export const refundEventKey = (id) => `refund_${id}`;

// 発送1件について、レジに足す増減を決める。
// cutoffMs より前の発送は、前の仕組み(Shopify の手持ちを写す)でレジに入っているので引かない。
// 取消は、引いた発送(記録あり、または cutoffMs より前の発送)だけ戻す。
// applied: 記録(ledger)にある key の Set。
// 戻り値: [{ key, sign: -1|1|0 }]。sign 0 は「何もしないが処理済みの印だけ付ける」。
export const planFulfillmentEvents = ({ fulfillment, cutoffMs, applied = new Set() }) => {
  const id = String(fulfillment?.id || '');
  if (!id) return [];
  const createKey = fulfillmentEventKey(id);
  const cancelKey = fulfillmentCancelEventKey(id);
  const status = String(fulfillment?.status || '').toLowerCase();
  const createdAtMs = Number(fulfillment?.createdAtMs || 0);
  const beforeCutoff = createdAtMs > 0 && createdAtMs < cutoffMs;

  if (APPLIED_FULFILLMENT_STATUSES.has(status)) {
    if (beforeCutoff || applied.has(createKey)) return [];
    return [{ key: createKey, sign: -1 }];
  }
  if (REVERSED_FULFILLMENT_STATUSES.has(status)) {
    if (applied.has(cancelKey)) return [];
    if (applied.has(createKey) || beforeCutoff) {
      // 取消が前の仕組みのうちに起きていれば、それも写し済み
      const updatedAtMs = Number(fulfillment?.updatedAtMs || 0);
      if (beforeCutoff && updatedAtMs > 0 && updatedAtMs < cutoffMs) return [];
      return [{ key: cancelKey, sign: 1 }];
    }
    // 引く前に取り消された発送: 何もしないが、あとで発送として引かないよう両方に印を付ける
    return [{ key: createKey, sign: 0 }, { key: cancelKey, sign: 0 }];
  }
  return [];
};

export const planRefundEvent = ({ refund, cutoffMs, applied = new Set() }) => {
  const id = String(refund?.id || '');
  if (!id) return [];
  const key = refundEventKey(id);
  if (applied.has(key)) return [];
  const createdAtMs = Number(refund?.createdAtMs || 0);
  if (createdAtMs > 0 && createdAtMs < cutoffMs) return [];
  if (!(refund?.lines || []).length) return [];
  return [{ key, sign: 1 }];
};

// 夜間の読み直しで見る期間の始まり。前回の読み直しの少し前から、ただし切り替え時刻より前と3日より前は見ない。
export const catchupSinceMs = ({ nowMs, lastCatchupAtMs = 0, cutoffMs = 0, overlapMs = 2 * 60 * 60 * 1000, maxLookbackMs = 3 * 24 * 60 * 60 * 1000 }) => {
  const floor = Math.max(cutoffMs, nowMs - maxLookbackMs);
  const fromLast = lastCatchupAtMs > 0 ? lastCatchupAtMs - overlapMs : 0;
  return Math.max(floor, fromLast);
};
