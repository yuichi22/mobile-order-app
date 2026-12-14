// レジのカート行（物販・テイクアウト）を「割引した行」と「定価の行」に分けて持つための純粋関数。
//
// 決まり:
// - 割引した行はロックする。同じ商品を読んだり追加したりしても、割引した行には足さず定価の行に入れる。
// - 複数点の行に割引をかけるときは対象の点数を選べる。全数でなければ行を分ける。
// - 同じ商品に同じ割引（種類・値・会計区分が同じ）の行があれば、そこへまとめる。
// - 割引を外した行は、同じ商品の定価の行があればそこへ戻して1行にする。
//
// 行の id は「元の id」（例: product:<docId>）に、2行目以降だけ `#2` `#3`… を付ける。
// 在庫・Shopify は productId ごとに合計し、返品は取引の明細の順番で選ぶので、id の枝番は保存先に影響しない。

export const baseLineId = (id) => String(id || '').split('#')[0];

const hasDiscount = (item) => Boolean(item?.lineDiscount);

const sameDiscount = (a, b) => (
  Boolean(a) && Boolean(b)
  && (a.type === 'amount' ? 'amount' : 'percent') === (b.type === 'amount' ? 'amount' : 'percent')
  && (a.accountingCategory || 'sales_discount') === (b.accountingCategory || 'sales_discount')
  && (a.type === 'amount' || Number(a.value) === Number(b.value))
  && (a.discountId || null) === (b.discountId || null)
);

// 金額割引は「行の合計から ¥○ 引き」なので、まとめるときは額を足す。％はそのまま。
const mergeDiscounts = (target, incoming) => {
  if ((target.type === 'amount' ? 'amount' : 'percent') !== 'amount') return target;
  const value = (Number(target.value) || 0) + (Number(incoming.value) || 0);
  return { ...target, value, name: target.name ? target.name.replace(/¥[\d,]+引き$/, `¥${value.toLocaleString()}引き`) : target.name };
};

export const nextLineId = (cart, baseId) => {
  const used = new Set((cart || []).map((item) => String(item.id)));
  if (!used.has(baseId)) return baseId;
  let n = 2;
  while (used.has(`${baseId}#${n}`)) n += 1;
  return `${baseId}#${n}`;
};

// 同じ商品の定価の行（割引なし）。読み取り・追加はここへ入る。
export const findPlainLine = (cart, baseId) => (
  (cart || []).find((item) => baseLineId(item.id) === baseId && !hasDiscount(item)) || null
);

// 商品を1行ぶん追加する。定価の行があれば数量を足し、無ければ新しい行を作る。
export const addToCartLines = (cart, payload, quantity = 1) => {
  const current = Array.isArray(cart) ? cart : [];
  const baseId = baseLineId(payload?.id);
  if (!baseId) return current;
  const qty = Number(quantity || 0) || 1;
  const plain = findPlainLine(current, baseId);
  if (plain) {
    return current.map((item) => (
      item.id === plain.id ? { ...item, quantity: Number(item.quantity || 0) + qty } : item
    ));
  }
  const { lineDiscount: _ignored, ...rest } = payload;
  return [...current, { ...rest, id: nextLineId(current, baseId), quantity: qty }];
};

// 行に割引をかける。targetQuantity が行の数量より少なければ、その点数だけ別の行に分ける。
export const applyDiscountToCartLines = (cart, itemId, lineDiscount, targetQuantity) => {
  const current = Array.isArray(cart) ? cart : [];
  const index = current.findIndex((item) => item.id === itemId);
  if (index < 0 || !lineDiscount) return current;
  const line = current[index];
  const lineQty = Number(line.quantity || 0);
  const qty = Math.max(1, Math.min(lineQty, Math.floor(Number(targetQuantity ?? lineQty) || lineQty)));
  const baseId = baseLineId(line.id);

  // 同じ商品・同じ割引の行が他にあればそこへまとめる。
  const sibling = current.find((item) => (
    item.id !== line.id && baseLineId(item.id) === baseId && sameDiscount(item.lineDiscount, lineDiscount)
  ));

  if (qty >= lineQty) {
    if (sibling) {
      return current
        .filter((item) => item.id !== line.id)
        .map((item) => (item.id === sibling.id
          ? { ...item, quantity: Number(item.quantity || 0) + lineQty, lineDiscount: mergeDiscounts(item.lineDiscount, lineDiscount) }
          : item));
    }
    return current.map((item) => (item.id === line.id ? { ...item, lineDiscount } : item));
  }

  const remaining = current.map((item) => (
    item.id === line.id ? { ...item, quantity: lineQty - qty } : item
  ));
  if (sibling) {
    return remaining.map((item) => (item.id === sibling.id
      ? { ...item, quantity: Number(item.quantity || 0) + qty, lineDiscount: mergeDiscounts(item.lineDiscount, lineDiscount) }
      : item));
  }
  const newLine = { ...line, id: nextLineId(current, baseId), quantity: qty, lineDiscount };
  return [...remaining.slice(0, index + 1), newLine, ...remaining.slice(index + 1)];
};

// 行の割引を外す。同じ商品の定価の行があれば、そこへ数量を戻して1行にする。
export const clearDiscountInCartLines = (cart, itemId) => {
  const current = Array.isArray(cart) ? cart : [];
  const line = current.find((item) => item.id === itemId);
  if (!line) return current;
  const plain = findPlainLine(current.filter((item) => item.id !== itemId), baseLineId(line.id));
  if (plain) {
    return current
      .filter((item) => item.id !== itemId)
      .map((item) => (item.id === plain.id
        ? { ...item, quantity: Number(item.quantity || 0) + Number(line.quantity || 0) }
        : item));
  }
  return current.map((item) => {
    if (item.id !== itemId) return item;
    const next = { ...item };
    delete next.lineDiscount;
    return next;
  });
};
