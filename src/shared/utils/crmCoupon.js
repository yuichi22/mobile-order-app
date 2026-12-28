// LINE 配信のクーポン(AKUTO Core・2026-12-29)をレジで使うときの決まり。
// バーコードは "CP" + 12桁(会員カード "MB"+12桁 と同じ長さ)。読むと Core に照会し、
// 対象の明細の金額から割引額を決めて、会計の割引明細(販促費)に1行足す。
// 会計確定で Core に使用済みを送る(ポイント利用と同じスロット)。会計を全部取り消したら戻す。
//
// ⚠対象の照合は名前(ブランド名・売り場名)で行う。Core のクーポンは会社全体のもので、
//   ブランド・売り場の ID は店舗ごとに違うため。商品・メニューは店舗ごとの ID で選んでいる。
// ⚠割引の三つ組(type/value/items)に流す。支払額だけ引くと税額が壊れる(PosModals のポイントと同じ)。

export const COUPON_ITEM_ID = 'crm_coupon';
export const COUPON_SCAN_PATTERN = /^CP\d{12}$/i;

export const isCouponScanCode = (value) => COUPON_SCAN_PATTERN.test(String(value || '').trim());

const norm = (v) => String(v ?? '').normalize('NFKC').trim().toLowerCase();

/** 明細がクーポンの対象か。対象の指定が無ければすべての商品。 */
export const couponLineMatches = (coupon, line) => {
  const t = coupon?.targets || {};
  const areas = (t.salesAreas || []).map(norm).filter(Boolean);
  const brands = (t.brands || []).map(norm).filter(Boolean);
  const items = Array.isArray(t.items) ? t.items : [];
  if (!areas.length && !brands.length && !items.length) return true;
  if (!line) return false;
  const productId = String(line.productId || '');
  const menuId = String(line.menuItemId || line.id || '');
  const isRetail = line.sourceType === 'retail' || Boolean(productId);
  for (const it of items) {
    if (!it?.id) continue;
    if (it.kind === 'product' && productId && String(it.id) === productId) return true;
    if (it.kind === 'menu' && !isRetail && String(it.id) === menuId) return true;
  }
  if (brands.length && line.brandName && brands.includes(norm(line.brandName))) return true;
  if (areas.length && line.salesAreaName && areas.includes(norm(line.salesAreaName))) return true;
  return false;
};

/**
 * 割引額を決める。
 * @param {object} coupon Core の couponView
 * @param {{line:object, amount:number}[]} lines 明細と、その明細の税込金額(単品割引の後)
 * @returns {{eligibleYen:number, discountYen:number, reason:null|'no_target'|'min'}}
 */
export const computeCouponDiscount = (coupon, lines) => {
  const eligibleYen = (Array.isArray(lines) ? lines : [])
    .filter(({ line }) => couponLineMatches(coupon, line))
    .reduce((sum, { amount }) => sum + Math.max(0, Math.floor(Number(amount) || 0)), 0);
  if (eligibleYen <= 0) return { eligibleYen: 0, discountYen: 0, reason: 'no_target' };
  const minAmount = Math.max(0, Number(coupon?.minAmount) || 0);
  if (minAmount > 0 && eligibleYen < minAmount) return { eligibleYen, discountYen: 0, reason: 'min' };
  const value = Math.max(0, Number(coupon?.discount?.value) || 0);
  const discountYen = coupon?.discount?.type === 'percent'
    ? Math.floor((eligibleYen * Math.min(100, value)) / 100)
    : Math.min(eligibleYen, Math.floor(value));
  return { eligibleYen, discountYen, reason: null };
};

export const couponReasonMessage = (reason, coupon) => {
  if (reason === 'no_target') return `「${coupon?.name || 'クーポン'}」の対象（${coupon?.targetLabel || '指定の商品'}）がカートにありません。`;
  if (reason === 'min') return `「${coupon?.name || 'クーポン'}」は対象商品 ¥${Number(coupon?.minAmount || 0).toLocaleString()} 以上で使えます。`;
  if (reason === 'percent') return '％割引と同時にはクーポンを使えません。割引を外してから読み込んでください。';
  if (reason === 'full_credit') return '全額売掛と同時にはクーポンを使えません。';
  if (reason === 'duplicate') return 'このクーポンはもう入っています。';
  if (reason === 'another') return 'クーポンは1会計に1枚です。入っているクーポンを外してから読み込んでください。';
  return 'クーポンを使えません。';
};

/** 割引明細の1行(販促費)。照合し直せるようにクーポンの中身を持たせる。 */
export const buildCouponDiscountItem = ({ code, coupon, personId = null }, discountYen) => {
  const amount = Math.max(0, Math.floor(Number(discountYen) || 0));
  return {
    id: COUPON_ITEM_ID,
    name: `クーポン ${coupon?.name || ''}`.trim(),
    type: 'amount',
    value: amount,
    accountingCategory: 'promo_expense',
    allowsChange: false,
    count: 1,
    quantity: 1,
    amount,
    couponCode: String(code || '').toUpperCase(),
    couponId: coupon?.couponId || null,
    couponPersonId: personId || null,
    coupon: coupon || null
  };
};

/** 選択中の割引から明細の配列を取り出す(単独明細の古い形も配列にする)。 */
const itemsOf = (discountType, discountValue, selected) => {
  if (discountType !== 'amount' || !selected) return [];
  if (Array.isArray(selected.items) && selected.items.length > 0) return selected.items.filter(Boolean);
  const amount = Number(selected.amount ?? discountValue) || 0;
  return amount > 0 ? [{ ...selected, amount }] : [];
};

export const findCouponItem = (selected) => (
  Array.isArray(selected?.items) ? selected.items.find((item) => item?.id === COUPON_ITEM_ID) || null : null
);

/** 明細の配列を割引の三つ組にまとめる(PosModals.commitCombinedAmountDiscounts と同じ形)。 */
export const combineDiscountItems = (items) => {
  const combined = (items || []).filter((item) => item && Number(item.amount || 0) > 0);
  if (combined.length === 0) return { type: 'none', value: 0, selected: null };
  const total = combined.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const single = combined.length === 1;
  const totalQuantity = combined.reduce((sum, item) => sum + Number(item.quantity || 1), 0);
  return {
    type: 'amount',
    value: total,
    selected: {
      id: single ? combined[0].id : 'multiple_coupons',
      name: single ? combined[0].name : `${combined.length}種類の割引/クーポン`,
      type: 'amount',
      accountingCategory: single ? (combined[0].accountingCategory || 'sales_discount') : 'mixed',
      value: single ? combined[0].value : 0,
      count: totalQuantity,
      quantity: totalQuantity,
      amount: total,
      items: combined,
      label: single ? `${combined[0].name} × ${combined[0].quantity}枚` : `${combined.length}種類 / ${totalQuantity}枚`
    }
  };
};

/**
 * 今の割引にクーポンの行を足す(同じクーポンなら金額を差し替える)。
 * @returns {{ok:true, next:{type,value,selected}} | {ok:false, reason:string}}
 */
export const mergeCouponIntoDiscount = ({ discountType, discountValue, selected }, couponItem, { replace = false } = {}) => {
  if (discountType === 'percent') return { ok: false, reason: 'percent' };
  if (selected?.type === 'full_credit') return { ok: false, reason: 'full_credit' };
  const current = itemsOf(discountType, discountValue, selected);
  const existing = current.find((item) => item?.id === COUPON_ITEM_ID);
  if (existing && !replace) {
    return { ok: false, reason: existing.couponCode === couponItem.couponCode ? 'duplicate' : 'another' };
  }
  const others = current.filter((item) => item?.id !== COUPON_ITEM_ID);
  return { ok: true, next: combineDiscountItems([...others, couponItem]) };
};

export const removeCouponFromDiscount = ({ discountType, discountValue, selected }) => (
  combineDiscountItems(itemsOf(discountType, discountValue, selected).filter((item) => item?.id !== COUPON_ITEM_ID))
);

/** 伝票に残すクーポンの記録(取消で戻すときに使う)。 */
export const couponTransactionField = (couponItem) => (couponItem?.couponCode ? {
  crmCoupon: {
    code: couponItem.couponCode,
    couponId: couponItem.couponId || null,
    name: couponItem.coupon?.name || couponItem.name || '',
    discountYen: Number(couponItem.amount) || 0,
    personId: couponItem.couponPersonId || null
  }
} : {});
