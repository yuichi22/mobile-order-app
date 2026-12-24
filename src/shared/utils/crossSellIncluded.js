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
