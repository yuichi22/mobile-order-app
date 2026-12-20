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

// 取引配列を「売り場別売上(＋カテゴリーグループ内訳)」に集計する。
// 売り場が解決できないアイテムは対象外なので、POSの物販売上のみが残る。
export const buildSalesAreaSales = (transactions = [], resolveItemSalesArea) => {
  if (typeof resolveItemSalesArea !== 'function') return [];

  const areas = new Map();

  (transactions || []).forEach((transaction) => {
    if (transaction?.isPaid === false) return;
    const items = Array.isArray(transaction?.items) ? transaction.items : [];

    // 値引き後(net): 会計全体の売上値引(LINE ポイント・クーポン等)を明細の値段の比率で按分する。
    // 売上合計と同じく販促費(settlementAdjustmentTotal)は売上に含めたまま。
    const itemSum = items.reduce((sum, item) => sum + getItemLineTotal(item), 0);
    const netSales = num(transaction?.totalAmount) + num(transaction?.settlementAdjustmentTotal);
    const netRatio = itemSum !== 0 ? netSales / itemSum : 1;

    items.forEach((item) => {
      const { areaId, areaName, groupId, groupName } = resolveItemSalesArea(item);
      if (!areaId && !areaName) return; // 売り場未解決(メニュー品など)は除外

      const areaKey = areaId || areaName;
      if (!areas.has(areaKey)) {
        areas.set(areaKey, {
          id: areaId || areaName,
          name: areaName || '売り場未設定',
          quantity: 0,
          total: 0,
          netTotal: 0,
          groups: new Map()
        });
      }

      const area = areas.get(areaKey);
      const quantity = Math.max(num(item.quantity), 0);
      const amount = getItemLineTotal(item);
      const netAmount = amount * netRatio;
      area.quantity += quantity;
      area.total += amount;
      area.netTotal += netAmount;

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
      group.netTotal += netAmount;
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
        groups: new Map()
      });
    }
    const merged = byName.get(nameKey);
    merged.quantity += area.quantity;
    merged.total += area.total;
    merged.netTotal += area.netTotal;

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
      groupList: Array.from(area.groups.values()).sort((left, right) => right.total - left.total)
    }))
    .sort((left, right) => right.total - left.total);
};
