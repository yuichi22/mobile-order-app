// クロスセルのステップ「代金をいただかない（セット・コースに含む）」の共通定義。
// ステップに includedInPrice: true を付けると、そのステップで選ばれた商品は
// 商品マスタの通常価格・セット価格にかかわらず 0円（オプションの追加料金だけ）で注文に入る。
// お客様の画面には ¥0 ではなく includedLabel（例: セットに含まれます）を出す。
export const DEFAULT_INCLUDED_LABEL = 'セットに含まれます';

export const INCLUDED_LABEL_PRESETS = [
  'セットに含まれます',
  'コース料金に含まれます',
  'サービス'
];

export const isIncludedStep = (step) => step?.includedInPrice === true;

export const getIncludedLabel = (step) => (
  String(step?.includedLabel || '').trim() || DEFAULT_INCLUDED_LABEL
);

// カート・注文明細が「代金をいただかない」扱いか
export const isIncludedPriceItem = (item) => item?.includedInPrice === true;

// 明細の金額欄に出す文言。0円の「代金をいただかない」明細は ¥0 の代わりに文言を返す。
// 文言を出さない明細は null。
export const getIncludedPriceText = (item, amount) => {
  if (!isIncludedPriceItem(item)) return null;
  if (Number(amount || 0) !== 0) return null;
  return String(item?.priceLabelText || '').trim() || DEFAULT_INCLUDED_LABEL;
};

// ── 種類「商品を指定」のステップ ─────────────────────────────
// step.type === 'items' のとき、step.items = [{ id, name, included, price }]。
// included: true は代金をいただかない（0円・表示は includedLabel）。
// false は price（セット価格）で入る。商品のカテゴリーは問わない（1品ずつ選ぶため、
// 0円の複製商品を専用カテゴリーに作らなくてよい）。
export const isItemsStep = (step) => step?.type === 'items';

export const getStepItemEntries = (step) => (
  isItemsStep(step) && Array.isArray(step?.items)
    ? step.items
        .map((entry) => ({
          id: String(entry?.id || '').trim(),
          name: String(entry?.name || ''),
          included: entry?.included === true,
          price: Number.isFinite(Number(entry?.price)) ? Math.max(Number(entry.price), 0) : 0
        }))
        .filter((entry) => entry.id)
    : []
);

export const getStepItemIds = (step) => getStepItemEntries(step).map((entry) => entry.id);

export const findStepItemEntry = (step, itemId) => (
  getStepItemEntries(step).find((entry) => entry.id === String(itemId || '').trim()) || null
);

// 商品を指定したステップの商品が属するカテゴリー（タブの絞り込みに使う）。
// menuItemsById が無い・商品が見つからないときは保存時の categoryId を使う。
export const getStepItemCategoryIds = (step, menuItemsById = {}) => {
  const ids = new Set();
  const savedEntries = isItemsStep(step) && Array.isArray(step?.items) ? step.items : [];

  savedEntries.forEach((entry) => {
    const id = String(entry?.id || '').trim();
    if (!id) return;
    const menuItem = menuItemsById?.[id];
    const categoryId = String(menuItem?.category || menuItem?.categoryId || entry?.categoryId || '').trim();
    if (categoryId) ids.add(categoryId);
  });

  return Array.from(ids);
};

// 商品を指定したステップでの単価と表示名。対象外の商品は null。
export const resolveItemsStepPrice = (step, itemId) => {
  const entry = findStepItemEntry(step, itemId);
  if (!entry) return null;

  return entry.included
    ? { price: 0, label: getIncludedLabel(step), included: true }
    : { price: entry.price, label: 'セット価格', included: false };
};
