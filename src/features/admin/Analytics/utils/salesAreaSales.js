// 日計の「売り場別売上」集計ユーティリティ(POS物販向け)。
//
// 売上の所属:
//  - 会計時にアイテムへ保存した salesAreaId/salesAreaName・categoryGroupId/categoryGroupName を最優先で使う(正)。
//  - 旧データ等でそれが無い場合のフォールバックとして、categoryId → カテゴリー → 所属グループ →
//    (グループ名が allowedCategoryGroupNames に含まれる)売り場 の順に解決する。
//    ※グループ名が複数売り場に属する場合は sortOrder の小さい売り場を優先(曖昧なので参考値)。
//  - 売り場が解決できないアイテム(メニュー品など)は集計対象外＝POSの物販のみが残る。

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const getItemLineTotal = (item = {}) => {
  const direct = item.totalPrice ?? item.salesTaxIncludedAmount ?? item.taxIncludedAmount;
  if (direct !== undefined && direct !== null && Number.isFinite(Number(direct))) {
    return Number(direct);
  }
  return num(item.unitPrice) * Math.max(num(item.quantity), 0);
};

// 単品割引の前の明細額(税込)。totalPrice は単品割引後なので、売り場別の「値引き前」と
// 値引き後の割り振りにはこちらを使う(単品の販促費を足し戻した額＝売上合計と同じ考え方になる)。
const getItemGrossLineTotal = (item = {}) => {
  const original = item.originalLineTotal;
  if (original !== undefined && original !== null && Number.isFinite(Number(original))) {
    return Number(original);
  }
  return getItemLineTotal(item);
};

// アイテム→{ areaId, areaName, groupId, groupName } を返す解決関数を生成する。
export const buildItemSalesAreaResolver = ({
  salesAreas = [],
  productCategories = [],
  productCategoryGroups = []
} = {}) => {
  const categoryMap = new Map();
  (productCategories || []).forEach((category) => {
    if (category?.id) categoryMap.set(String(category.id), category);
  });

  const groupMap = new Map();
  (productCategoryGroups || []).forEach((group) => {
    if (group?.id) groupMap.set(String(group.id), group);
  });

  // グループ名 → 売り場(最小 sortOrder 優先)。allowedCategoryGroupNames はグループ名の配列。
  const areaByGroupName = new Map();
  const sortedAreas = [...(salesAreas || [])].sort(
    (left, right) => num(left?.sortOrder) - num(right?.sortOrder)
  );
  sortedAreas.forEach((area) => {
    const names = Array.isArray(area?.allowedCategoryGroupNames) ? area.allowedCategoryGroupNames : [];
    names.forEach((rawName) => {
      const name = String(rawName || '').trim();
      if (name && !areaByGroupName.has(name)) {
        areaByGroupName.set(name, area);
      }
    });
  });

  return (item = {}) => {
    // --- カテゴリーグループの解決 ---
    let groupId = String(item.categoryGroupId || '').trim();
    let groupName = String(item.categoryGroupName || '').trim();

    if ((!groupId || !groupName) && item.categoryId) {
      const category = categoryMap.get(String(item.categoryId));
      if (category) {
        groupId = groupId || String(category.groupId || category.categoryGroupId || '').trim();
        groupName = groupName || String(category.groupName || category.categoryGroupName || '').trim();
      }
    }
    if (groupId && !groupName) {
      groupName = String(groupMap.get(groupId)?.name || '').trim();
    }

    // --- 売り場の解決 ---
    let areaId = String(item.salesAreaId || '').trim();
    let areaName = String(item.salesAreaName || '').trim();

    if (!areaId && !areaName && groupName) {
      const area = areaByGroupName.get(groupName);
      if (area) {
        areaId = String(area.id || '').trim();
        areaName = String(area.name || area.displayName || '').trim();
      }
    }

    return { areaId, areaName, groupId, groupName };
  };
};

// 反対仕訳(取消/返品のマイナス伝票)or 支払方法の付替え伝票。dailyClosingHelpers の isReversalTxn と同義。
const isReversalTransaction = (transaction) => (
  transaction?.isReversal === true || Boolean(transaction?.reversalOf) || transaction?.isMethodAdjustment === true
);

// 会計1件の販促費を売り場へ割り振る(円単位の整数)。
//  - 商品に付けた販促費(単品割引 lineDiscount.accountingCategory=promo_expense)はその商品の売り場へそのまま。
//  - 残り(スタンプカード値引きなど会計全体の販促費)は、その会計の商品の金額比で売り場へ割る。
//    端数は会計ごとに一番金額の大きい売り場へ寄せ、売り場の合計＝その会計の販促費にする。
//  - 売り場の無い商品(飲食メニューなど)の分はキー ''(売り場なし)に入る。
// 反対仕訳(取消・返品)は販促費も明細も負なので、負のまま割り振る(日計の販促費合計と同じ扱い)。
// 戻り値: Map(売り場キー(areaId||areaName、売り場なしは '') → 金額)
export const allocateTransactionPromoExpense = (transaction = {}, resolveItemSalesArea) => {
  const result = new Map();
  const add = (key, amount) => {
    if (!amount) return;
    result.set(key, (result.get(key) || 0) + amount);
  };

  const promoItems = Array.isArray(transaction?.promoExpenseItems) ? transaction.promoExpenseItems : [];
  const promoTotal = Math.round(
    num(transaction?.promoExpenseAmount)
      || promoItems.reduce((sum, item) => sum + num(item?.amount), 0)
  );
  if (!promoTotal) return result;

  const sign = promoTotal < 0 ? -1 : 1;
  const absTotal = Math.abs(promoTotal);
  const items = Array.isArray(transaction?.items) ? transaction.items : [];
  const keyOf = (item) => {
    if (typeof resolveItemSalesArea !== 'function') return '';
    const { areaId, areaName } = resolveItemSalesArea(item) || {};
    return areaId || areaName || '';
  };

  // 1) 単品の販促費はその商品の売り場へ。
  let lineAbs = 0;
  items.forEach((item) => {
    const line = item?.lineDiscount;
    if (!line || line.accountingCategory !== 'promo_expense') return;
    const amount = Math.min(Math.abs(Math.round(num(line.amount))), absTotal - lineAbs);
    if (amount <= 0) return;
    lineAbs += amount;
    add(keyOf(item), sign * amount);
  });

  // 2) 残りは売り場ごとの商品金額の比で割る(端数は金額の大きい売り場へ)。
  const rest = absTotal - lineAbs;
  if (rest <= 0) return result;

  const weights = new Map();
  items.forEach((item) => {
    const weight = Math.abs(getItemLineTotal(item));
    if (weight <= 0) return;
    const key = keyOf(item);
    weights.set(key, (weights.get(key) || 0) + weight);
  });
  const weightTotal = Array.from(weights.values()).reduce((sum, w) => sum + w, 0);
  if (weightTotal <= 0) {
    add('', sign * rest);
    return result;
  }

  let allocated = 0;
  let largestKey = null;
  let largestWeight = -1;
  weights.forEach((weight, key) => {
    // 先に乗算してから除算する(比率を先に出すと浮動小数点の誤差が乗る)。
    const portion = Math.floor((rest * weight) / weightTotal);
    allocated += portion;
    add(key, sign * portion);
    if (weight > largestWeight) {
      largestWeight = weight;
      largestKey = key;
    }
  });
  add(largestKey, sign * (rest - allocated));
  return result;
};

// 売り場の無い商品(飲食メニューなど)に割り振られた販促費の合計。
// 売り場別の販促費＋これ＝日計の販促費（取消・返品で戻した分を除く）になる。
export const sumUnassignedPromoExpense = (transactions = [], resolveItemSalesArea) => (
  (transactions || []).reduce((sum, transaction) => {
    if (transaction?.isPaid === false || isReversalTransaction(transaction)) return sum;
    return sum + (allocateTransactionPromoExpense(transaction, resolveItemSalesArea).get('') || 0);
  }, 0)
);

// 端数のある金額の並びを円に丸める(最大剰余)。1行ずつ四捨五入すると足して合計とずれるので、
// 切り捨ててから足りない分を端数の大きい行から1円ずつ足す。行の和は必ず target になる。
// レジが税率別に値引きを割り振るとき(PosRegister の allocateAmountByWeight)と同じ考え方。
export const roundToTotal = (values = [], target) => {
  const goal = Number.isFinite(Number(target))
    ? Math.round(Number(target))
    : Math.round(values.reduce((sum, value) => sum + num(value), 0));
  const result = values.map((value) => Math.floor(num(value)));
  const order = values
    .map((value, index) => ({ index, frac: num(value) - result[index], size: Math.abs(num(value)) }))
    .sort((left, right) => right.frac - left.frac || right.size - left.size || left.index - right.index);
  let remaining = goal - result.reduce((sum, value) => sum + value, 0);
  for (let i = 0; remaining > 0 && order.length > 0; i += 1, remaining -= 1) {
    result[order[i % order.length].index] += 1;
  }
  for (let i = 0; remaining < 0 && order.length > 0; i += 1, remaining += 1) {
    result[order[order.length - 1 - (i % order.length)].index] -= 1;
  }
  return result;
};

// 取引配列を「売り場別売上(＋カテゴリーグループ内訳)」に集計する。
// 売り場が解決できないアイテムは対象外なので、POSの物販売上のみが残る。
export const buildSalesAreaSales = (transactions = [], resolveItemSalesArea) => {
  if (typeof resolveItemSalesArea !== 'function') return [];

  const areas = new Map();

  (transactions || []).forEach((transaction) => {
    if (transaction?.isPaid === false) return;
    // 反対仕訳(締め後の取消・返品)と支払方法の付替えは、部門別・税率別と同じく売り場別にも入れない
    // (日計の「取消・返品」欄に別掲)。入れると売り場の付いた商品の取消だけ売り場別が減り、部門別とずれる。
    if (isReversalTransaction(transaction)) return;
    const items = Array.isArray(transaction?.items) ? transaction.items : [];

    // 値引き後(net): 会計全体の売上値引(LINE ポイント・クーポン等)を明細の値段の比率で按分する。
    // 売上合計と同じく販促費(settlementAdjustmentTotal)は売上に含めたまま。
    const itemSum = items.reduce((sum, item) => sum + getItemGrossLineTotal(item), 0);
    const netSales = num(transaction?.totalAmount) + num(transaction?.settlementAdjustmentTotal);
    const netRatio = itemSum !== 0 ? netSales / itemSum : 1;

    // 値引き後は会計ごとに円へ丸める(売り場の和＝会計の売上、グループの和＝売り場)。日計全体で
    // 売り場ごとに丸めると、按分の端数(例: 4,235.75 と 49.25)が両方切り上がって合計より1円多く見える。
    // 売り場なし('')の明細も丸めの対象に入れ、会計の売上と端数の配り方をそろえる。
    const buckets = new Map();
    items.forEach((item) => {
      const resolved = resolveItemSalesArea(item);
      const areaKey = resolved.areaId || resolved.areaName || '';
      if (!buckets.has(areaKey)) buckets.set(areaKey, { resolved, net: 0, entries: [] });
      const bucket = buckets.get(areaKey);
      const amount = getItemGrossLineTotal(item);
      bucket.net += amount * netRatio;
      bucket.entries.push({ item, resolved, amount, net: amount * netRatio });
    });
    const bucketList = Array.from(buckets.entries());
    const bucketNet = roundToTotal(bucketList.map(([, bucket]) => bucket.net), netSales);

    bucketList.forEach(([areaKey, bucket], bucketIndex) => {
      if (!areaKey) return; // 売り場未解決(メニュー品など)は除外
      const { areaId, areaName } = bucket.resolved;

      if (!areas.has(areaKey)) {
        areas.set(areaKey, {
          id: areaId || areaName,
          name: areaName || '売り場未設定',
          quantity: 0,
          total: 0,
          netTotal: 0,
          promoExpense: 0,
          groups: new Map()
        });
      }
      const area = areas.get(areaKey);
      area.netTotal += bucketNet[bucketIndex];

      // グループ内訳も、この売り場の丸めた額に合うように丸める。
      const groupNets = new Map();
      bucket.entries.forEach(({ item, resolved, amount, net }) => {
        const { groupId, groupName } = resolved;
        const quantity = Math.max(num(item.quantity), 0);
        area.quantity += quantity;
        area.total += amount;

        const groupKey = groupId || groupName || 'group_unassigned';
        if (!area.groups.has(groupKey)) {
          area.groups.set(groupKey, {
            id: groupId || groupName || 'group_unassigned',
            name: groupName || 'グループ未設定',
            quantity: 0,
            total: 0,
            netTotal: 0
          });
        }
        const group = area.groups.get(groupKey);
        group.quantity += quantity;
        group.total += amount;
        groupNets.set(groupKey, (groupNets.get(groupKey) || 0) + net);
      });
      const groupKeys = Array.from(groupNets.keys());
      const groupRounded = roundToTotal(groupKeys.map((key) => groupNets.get(key)), bucketNet[bucketIndex]);
      groupKeys.forEach((key, index) => {
        area.groups.get(key).netTotal += groupRounded[index];
      });
    });

    // 販促費(売上訂正で計上する分)を売り場へ割り振る。売り場なし('')は合計側で別に出す。
    allocateTransactionPromoExpense(transaction, resolveItemSalesArea).forEach((amount, key) => {
      if (key && areas.has(key)) areas.get(key).promoExpense += amount;
    });
  });

  // 同名の売り場を1行へ統合する。
  // 会計時に salesAreaId まで保存された取引と名前だけの取引が混在したり、売り場を作り直して
  // id が変わると、集計キー(areaId||areaName)が割れて「同名なのに複数行」になる。表示は名前
  // なので、正規化した名前で束ね直して1つにまとめる(内訳グループも同名で合算)。
  const byName = new Map();
  areas.forEach((area) => {
    const nameKey = String(area.name || '').trim() || area.id;
    if (!byName.has(nameKey)) {
      byName.set(nameKey, {
        id: area.id,
        name: area.name,
        quantity: 0,
        total: 0,
        netTotal: 0,
        promoExpense: 0,
        groups: new Map()
      });
    }
    const merged = byName.get(nameKey);
    merged.quantity += area.quantity;
    merged.total += area.total;
    merged.netTotal += area.netTotal;
    merged.promoExpense += area.promoExpense;

    area.groups.forEach((group, groupKey) => {
      const groupNameKey = String(group.name || '').trim() || groupKey;
      if (!merged.groups.has(groupNameKey)) {
        merged.groups.set(groupNameKey, {
          id: group.id,
          name: group.name,
          quantity: 0,
          total: 0,
          netTotal: 0
        });
      }
      const mergedGroup = merged.groups.get(groupNameKey);
      mergedGroup.quantity += group.quantity;
      mergedGroup.total += group.total;
      mergedGroup.netTotal += group.netTotal;
    });
  });

  return Array.from(byName.values())
    .map((area) => ({
      id: area.id,
      name: area.name,
      quantity: area.quantity,
      total: area.total,
      netTotal: area.netTotal,
      promoExpense: area.promoExpense,
      groupList: Array.from(area.groups.values()).sort((left, right) => right.total - left.total)
    }))
    .sort((left, right) => right.total - left.total);
};
