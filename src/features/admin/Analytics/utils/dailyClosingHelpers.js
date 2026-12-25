import { isEventDepositRecord, summarizeEventDeposits } from '../../../pos/utils/eventDeposit';
import { LINE_POINT_DEFAULT_NAME, LINE_POINT_ITEM_ID } from '../../../../shared/constants/linePoints';
export const formatDailyClosingDateKey = (date) => {
  const target = new Date(date || new Date());
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const formatCurrency = (value) => `¥${Number(value || 0).toLocaleString()}`;

export const getPaymentMethodGroup = (method) => {
  const normalized = String(method || '').toLowerCase();

  if (normalized === 'cash') return 'cash';

  if (
    normalized === 'card' ||
    normalized === 'credit' ||
    normalized === 'credit_card' ||
    normalized === 'stripe'
  ) {
    return 'card';
  }

  if (
    normalized === 'qr' ||
    normalized === 'qrpay' ||
    normalized === 'qr_payment' ||
    normalized === 'paypay' ||
    normalized === 'linepay' ||
    normalized === 'rakutenpay' ||
    normalized === 'd払い' ||
    normalized === 'dbarai'
  ) {
    return 'qr';
  }

  return 'other';
};

export const getPaymentMethodLabel = (method) => {
  const group = getPaymentMethodGroup(method);

  if (group === 'cash') return '現金';
  if (group === 'card') return 'カード';
  if (group === 'qr') return 'QR決済';
  return 'その他';
};

const toDate = (value) => {
  if (!value) return null;

  if (value?.toDate && typeof value.toDate === 'function') {
    const converted = value.toDate();
    return Number.isNaN(converted.getTime()) ? null : converted;
  }

  const converted = new Date(value);
  return Number.isNaN(converted.getTime()) ? null : converted;
};

const toMinutesFromTimeText = (timeText) => {
  const [hourText, minuteText = '0'] = String(timeText || '00:00').split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText);

  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;

  return Math.min(Math.max(hour, 0), 23) * 60 + Math.min(Math.max(minute, 0), 59);
};

const normalizeDailyClosingPeriods = (periods = []) => (
  Array.isArray(periods)
    ? periods
      .map((period, index) => {
        const id = String(period?.id || '').trim();
        const name = String(period?.name || period?.label || id || '').trim();
        const start = period?.start;
        const end = period?.end;

        if (!id || !name || !start || !end) return null;

        return {
          id,
          name,
          start,
          end,
          startMinutes: toMinutesFromTimeText(start),
          endMinutes: toMinutesFromTimeText(end),
          index
        };
      })
      .filter(Boolean)
    : []
);

const isMinutesWithinPeriod = (targetMinutes, period) => {
  if (!period) return false;

  if (period.startMinutes <= period.endMinutes) {
    return targetMinutes >= period.startMinutes && targetMinutes <= period.endMinutes;
  }

  return targetMinutes >= period.startMinutes || targetMinutes <= period.endMinutes;
};

const resolvePeriodByDate = (dateValue, periods = []) => {
  const targetDate = toDate(dateValue) || new Date();
  const targetMinutes = targetDate.getHours() * 60 + targetDate.getMinutes();

  return periods.find((period) => isMinutesWithinPeriod(targetMinutes, period)) || null;
};

const addTimeSlotAmount = (summary, periodId, periodName, amount) => {
  const normalizedPeriodId = String(periodId || 'unknown');
  const normalizedPeriodName = String(periodName || normalizedPeriodId || '時間帯未設定');

  if (!summary.periods[normalizedPeriodId]) {
    summary.periods[normalizedPeriodId] = {
      id: normalizedPeriodId,
      name: normalizedPeriodName,
      count: 0,
      total: 0
    };
  }

  summary.periods[normalizedPeriodId].count += 1;
  summary.periods[normalizedPeriodId].total += Number(amount || 0);
};


const addCustomers = (summary, transaction) => {
  if (Array.isArray(transaction.customerIds)) {
    transaction.customerIds.forEach((customerId) => {
      const normalizedCustomerId = String(customerId || '').trim();
      if (normalizedCustomerId) {
        summary.customerIdSet.add(normalizedCustomerId);
      }
    });
    return;
  }

  if (Array.isArray(transaction.customerSummaries)) {
    transaction.customerSummaries.forEach((entry) => {
      const normalizedCustomerId = String(entry?.customerId || '').trim();
      if (normalizedCustomerId) {
        summary.customerIdSet.add(normalizedCustomerId);
      }
    });
  }
};

const addDepartmentAmount = (summary, transaction = {}) => {
  const departmentId = String(transaction.departmentId || 'unassigned').trim() || 'unassigned';
  const departmentName = String(
    transaction.departmentName ||
    (departmentId === 'unassigned' ? '部門未設定' : departmentId)
  ).trim() || '部門未設定';

  if (!summary.departments[departmentId]) {
    summary.departments[departmentId] = {
      id: departmentId,
      departmentId,
      name: departmentName,
      departmentName,
      count: 0,
      total: 0
    };
  }

  const amount = Number(transaction.totalAmount || 0);
  summary.departments[departmentId].count += 1;
  summary.departments[departmentId].total += amount;
};

const addPaymentMethod = (summary, rawMethod, amount) => {
  const method = getPaymentMethodGroup(rawMethod);

  if (!summary.paymentMethods[method]) {
    summary.paymentMethods[method] = {
      method,
      label: getPaymentMethodLabel(method),
      count: 0,
      total: 0
    };
  }

  summary.paymentMethods[method].count += 1;
  summary.paymentMethods[method].total += amount;

  if (method === 'cash') summary.cashSales += amount;
  else if (method === 'card') summary.cardSales += amount;
  else if (method === 'qr') summary.qrSales += amount;
  else summary.otherSales += amount;
};

const addTaxBreakdown = (summary, taxKey, rate, sales, tax, baseAmount = 0) => {
  const normalizedKey = taxKey || 'unknown';
  const normalizedRate = Number(rate || 0);
  const normalizedSales = Number(sales || 0);
  const normalizedTax = Number(tax || 0);
  const normalizedBaseAmount = Number(baseAmount || 0);

  if (!summary.taxBreakdown[normalizedKey]) {
    summary.taxBreakdown[normalizedKey] = {
      key: normalizedKey,
      rate: normalizedRate,
      sales: 0,
      baseAmount: 0,
      tax: 0
    };
  }

  summary.taxBreakdown[normalizedKey].rate = normalizedRate;
  summary.taxBreakdown[normalizedKey].sales += normalizedSales;
  summary.taxBreakdown[normalizedKey].baseAmount += normalizedBaseAmount;
  summary.taxBreakdown[normalizedKey].tax += normalizedTax;
};

const addTaxSummary = (summary, transaction) => {
  const taxSummary = transaction.taxSummary || null;

  if (taxSummary) {
    const reducedTaxIncluded = Number(taxSummary.reducedTaxIncluded || 0);
    const reducedTaxExcluded = Number(taxSummary.reducedTaxExcluded || 0);
    const reducedTaxAmount = Number(taxSummary.reducedTaxAmount || 0);
    const reducedTaxRate = Number(taxSummary.reducedTaxRate || 8);

    const standardTaxIncluded = Number(taxSummary.standardTaxIncluded || 0);
    const standardTaxExcluded = Number(taxSummary.standardTaxExcluded || 0);
    const standardTaxAmount = Number(taxSummary.standardTaxAmount || 0);
    const standardTaxRate = Number(taxSummary.standardTaxRate || 10);

    if (reducedTaxIncluded > 0 || reducedTaxAmount > 0) {
      addTaxBreakdown(
        summary,
        'reduced',
        reducedTaxRate,
        reducedTaxIncluded,
        reducedTaxAmount,
        reducedTaxExcluded
      );
    }

    if (standardTaxIncluded > 0 || standardTaxAmount > 0) {
      addTaxBreakdown(
        summary,
        'standard',
        standardTaxRate,
        standardTaxIncluded,
        standardTaxAmount,
        standardTaxExcluded
      );
    }

    return;
  }

  const taxBreakdown = transaction.taxBreakdown || {};

  if (taxBreakdown.reduced || taxBreakdown.standard) {
    if (taxBreakdown.reduced) {
      addTaxBreakdown(
        summary,
        'reduced',
        taxBreakdown.reduced.rate,
        taxBreakdown.reduced.sales,
        taxBreakdown.reduced.tax,
        taxBreakdown.reduced.baseAmount
      );
    }

    if (taxBreakdown.standard) {
      addTaxBreakdown(
        summary,
        'standard',
        taxBreakdown.standard.rate,
        taxBreakdown.standard.sales,
        taxBreakdown.standard.tax,
        taxBreakdown.standard.baseAmount
      );
    }

    return;
  }

  const reducedTax = Number(transaction.taxAmountReduced || 0);
  const standardTax = Number(transaction.taxAmountStandard || 0);

  if (reducedTax > 0) {
    addTaxBreakdown(
      summary,
      'reduced',
      transaction.taxRateReduced || 8,
      Number(transaction.totalReducedIncl || 0),
      reducedTax
    );
  }

  if (standardTax > 0) {
    addTaxBreakdown(
      summary,
      'standard',
      transaction.taxRateStandard || 10,
      Number(transaction.totalStandardIncl || 0),
      standardTax
    );
  }

  if (reducedTax <= 0 && standardTax <= 0) {
    const unknownTotal = Number(transaction.totalAmount || 0);
    const unknownTax = Number(transaction.taxAmount || 0);
    addTaxBreakdown(
      summary,
      'unknown',
      0,
      unknownTotal,
      unknownTax,
      // baseAmount(税抜)。EC等 taxSummary を持たない取引で税抜が0になり税込へフォールバックするのを防ぐ。
      Math.max(unknownTotal - unknownTax, 0)
    );
  }
};

const addDiscountEntry = (summary, discount, fallbackIndex = 0) => {
  const amount = Number(discount?.amount || 0);
  if (amount <= 0) return;

  // 売上値引の内訳には売上値引きのみを載せる。販促費/金券は
  // addSettlementAdjustments(promoExpenses/vouchers)側で別集計するため除外する。
  // (区分未設定の旧データ・手入力等は売上値引きとして扱う)
  const category = discount?.accountingCategory;
  if (category === 'promo_expense' || category === 'voucher_payment') return;

  const quantity = Math.max(
    1,
    Number(discount?.quantity ?? discount?.count ?? 1) || 1
  );

  const id =
    discount.id ||
    discount.discountId ||
    discount.name ||
    discount.label ||
    `discount_${fallbackIndex}`;

  const name =
    discount.name ||
    discount.label ||
    discount.discountName ||
    '値引き';

  if (!summary.discounts[id]) {
    summary.discounts[id] = {
      id,
      name,
      count: 0,
      quantity: 0,
      amount: 0,
      expectedAmount: 0,
      value: Number(discount.value || 0),
      type: discount.type || ''
    };
  }

  summary.discounts[id].count += 1;
  summary.discounts[id].quantity += quantity;
  summary.discounts[id].amount += amount;

  if (summary.discounts[id].value > 0 && summary.discounts[id].type === 'amount') {
    summary.discounts[id].expectedAmount =
      summary.discounts[id].quantity * summary.discounts[id].value;
  }
};

const bumpDiscountCount = (summary, category) => {
  if (category === 'promo_expense') summary.promoExpenseCount += 1;
  else if (category === 'voucher_payment') summary.voucherCount += 1;
  else summary.discountCount += 1;
};

// 区分ごとの割引「適用延べ件数」を数える(金額には触れない)。
// 商品個別割引(lineDiscountItems)と会計全体割引(appliedDiscount(s))の両方を、
// それぞれの会計区分で集計する。源泉が分かれているので二重計上にはならない。
const addDiscountCounts = (summary, transaction) => {
  if (Array.isArray(transaction.lineDiscountItems)) {
    transaction.lineDiscountItems.forEach((item) => {
      if (Number(item?.amount || 0) > 0) bumpDiscountCount(summary, item.accountingCategory);
    });
  }

  const applied = Array.isArray(transaction.appliedDiscounts) && transaction.appliedDiscounts.length > 0
    ? transaction.appliedDiscounts
    : (transaction.appliedDiscount ? [transaction.appliedDiscount] : []);

  applied.forEach((discount) => {
    if (Array.isArray(discount?.items) && discount.items.length > 0) {
      discount.items.forEach((item) => {
        if (Number(item?.amount || 0) > 0) {
          bumpDiscountCount(summary, item.accountingCategory || discount.accountingCategory);
        }
      });
    } else if (Number(discount?.amount || 0) > 0) {
      bumpDiscountCount(summary, discount.accountingCategory);
    }
  });
};

// 締めモーダルのクーポン確認用に、使われた全割引(全体＋単品/全区分)を集約する。
// 金額クーポン(type=amount かつ券面あり)は枚数照合可、% / 手入力 / 単品割引は金額のみ表示。
const addCouponUsageEntry = (summary, entry) => {
  // お釣りON金券は額面(faceAmount)で照合する(定型金額×枚数=額面と一致させるため)。
  const amount = Number(entry?.faceAmount ?? entry?.amount ?? 0) || 0;
  if (amount <= 0) return;
  const category = entry.accountingCategory === 'promo_expense' || entry.accountingCategory === 'voucher_payment'
    ? entry.accountingCategory
    : 'sales_discount';
  // LINE ポイントは使った分だけの金額で、券面(枚数)が無い。type=amount のまま入れると
  // 1会計目の金額を「券面」とみなして締めで枚数照合を求めてしまうので、照合なし(points)にする。
  const type = entry.id === LINE_POINT_ITEM_ID ? 'points' : (entry.type || '');
  const unitValue = type === 'amount' ? Number(entry.value || 0) : 0;
  const id = `${entry.id || entry.discountId || entry.name || 'discount'}__${category}__${type || 'x'}`;
  if (!summary.couponUsage[id]) {
    summary.couponUsage[id] = {
      id,
      name: entry.name || entry.label || '値引き',
      category,
      type,
      unitValue,
      count: 0,
      amount: 0
    };
  }
  summary.couponUsage[id].count += Math.max(1, Number(entry.quantity ?? entry.count ?? 1) || 1);
  summary.couponUsage[id].amount += amount;
};

const resolveCouponCategory = (entry) => (
  entry?.accountingCategory === 'promo_expense' || entry?.accountingCategory === 'voucher_payment'
    ? entry.accountingCategory
    : 'sales_discount'
);

const addCouponUsage = (summary, transaction) => {
  const applied = Array.isArray(transaction.appliedDiscounts) && transaction.appliedDiscounts.length > 0
    ? transaction.appliedDiscounts
    : (transaction.appliedDiscount ? [transaction.appliedDiscount] : []);

  // appliedDiscounts 側で計上済みの会計区分。金券/販促費を二重計上しないための判定に使う。
  const seenCategories = new Set();
  const ingest = (entry) => {
    seenCategories.add(resolveCouponCategory(entry));
    addCouponUsageEntry(summary, entry);
  };

  applied.forEach((discount) => {
    if (Array.isArray(discount?.items) && discount.items.length > 0) {
      discount.items.forEach((item) => ingest({ ...item, type: item.type || discount.type }));
    } else {
      ingest(discount);
    }
  });

  // 商品個別割引(単品)。lineDiscount は % なので type=percent 扱い。
  if (Array.isArray(transaction.lineDiscountItems)) {
    transaction.lineDiscountItems.forEach((item) => ingest({ ...item, type: item.type || 'percent' }));
  }

  // 金券/売掛・販促費は経路により appliedDiscount.items に含まれない(ダインインは別配列 vouchers/
  // promoExpenseItems に保存)。その区分が上で未計上のときだけ取引配列から取り込み、券面付きの
  // 定型金額チケットを締めモーダルで枚数照合できるようにする。テイクアウト等で既に含む場合は
  // 区分単位でスキップし二重計上を防ぐ。
  if (!seenCategories.has('voucher_payment') && Array.isArray(transaction.vouchers)) {
    transaction.vouchers.forEach((item) => addCouponUsageEntry(summary, {
      ...item,
      accountingCategory: 'voucher_payment',
      type: item.type || 'amount'
    }));
  }
  if (!seenCategories.has('promo_expense') && Array.isArray(transaction.promoExpenseItems)) {
    transaction.promoExpenseItems.forEach((item) => addCouponUsageEntry(summary, {
      ...item,
      accountingCategory: 'promo_expense',
      type: item.type || 'amount'
    }));
  }
};

const addDiscounts = (summary, transaction) => {
  const transactionDiscountTotal = Number(transaction.discountAmount || 0);

  if (transactionDiscountTotal > 0) {
    summary.discountTotal += transactionDiscountTotal;
  }

  const addDiscountItems = (discountItems = []) => {
    discountItems.forEach((discount, index) => {
      addDiscountEntry(summary, discount, index);
    });
  };

  if (Array.isArray(transaction.appliedDiscounts) && transaction.appliedDiscounts.length > 0) {
    const expandedDiscounts = [];

    transaction.appliedDiscounts.forEach((discount, index) => {
      if (Array.isArray(discount?.items) && discount.items.length > 0) {
        discount.items.forEach((item, itemIndex) => {
          expandedDiscounts.push({
            ...item,
            id: item.id || item.discountId || `${discount.id || 'discount'}_${itemIndex}`,
            name: item.name || item.label || discount.name || '値引き',
            type: item.type || discount.type || '',
            value: Number(item.value ?? discount.value ?? 0),
            count: Number(item.count ?? item.quantity ?? 1),
            quantity: Number(item.quantity ?? item.count ?? 1),
            amount: Number(item.amount || 0)
          });
        });
      } else {
        expandedDiscounts.push({
          ...discount,
          id: discount.id || discount.discountId || discount.name || `discount_${index}`,
          name: discount.name || discount.label || '値引き',
          count: Number(discount.count ?? discount.quantity ?? 1),
          quantity: Number(discount.quantity ?? discount.count ?? 1),
          amount: Number(discount.amount || 0)
        });
      }
    });

    addDiscountItems(expandedDiscounts);
    return;
  }

  if (transaction.appliedDiscount) {
    if (Array.isArray(transaction.appliedDiscount.items) && transaction.appliedDiscount.items.length > 0) {
      addDiscountItems(transaction.appliedDiscount.items.map((item, index) => ({
        ...item,
        id: item.id || item.discountId || `discount_item_${index}`,
        name: item.name || item.label || '値引き',
        type: item.type || transaction.appliedDiscount.type || '',
        value: Number(item.value ?? transaction.appliedDiscount.value ?? 0),
        count: Number(item.count ?? item.quantity ?? 1),
        quantity: Number(item.quantity ?? item.count ?? 1),
        amount: Number(item.amount || 0)
      })));
      return;
    }

    addDiscountEntry(summary, transaction.appliedDiscount, 0);
    return;
  }

  if (transaction.discountDetail) {
    addDiscountEntry(summary, {
      ...transaction.discountDetail,
      amount: transactionDiscountTotal
    }, 0);
    return;
  }

  if (transactionDiscountTotal > 0) {
    addDiscountEntry(summary, {
      id: transaction.discountId || transaction.discountName || 'discount',
      name: transaction.discountName || '値引き',
      type: transaction.discountType || '',
      value: transaction.discountValue || 0,
      count: 1,
      quantity: 1,
      amount: transactionDiscountTotal
    }, 0);
  }
};

const addAdjustmentEntry = (summary, key, entry, fallbackIndex = 0) => {
  // お釣りON金券は faceAmount(額面=充当+お釣り) を回収額として表示する(タイル合計と揃える)。
  const amount = Number(entry?.faceAmount ?? entry?.amount ?? 0) || 0;
  if (amount <= 0) return;

  const quantity = Math.max(1, Number(entry?.quantity ?? entry?.count ?? 1) || 1);
  // 単品割引の販促費・金券は id が区分名そのもの('promo_expense' 等)で保存されている。id で束ねると
  // その日最初の明細の名前(例: 「589-6279203 / 販促費 50%引き」)に他の商品の分まで合算され、
  // 食品の販促費が見えなくなる(2026-12 HAUS)。区分名の id は名前で分ける。
  const rawId = entry.id || '';
  const isCategoryId = rawId === 'promo_expense' || rawId === 'voucher_payment' || rawId === 'sales_discount';
  const id = (isCategoryId ? (entry.name || entry.label || rawId) : rawId)
    || entry.name || entry.label || `${key}_${fallbackIndex}`;
  const name = entry.name || entry.label || (key === 'promoExpenses' ? '販促費' : '金券/売掛');

  if (!summary[key][id]) {
    summary[key][id] = {
      id,
      name,
      count: 0,
      quantity: 0,
      amount: 0,
      value: Number(entry.value || 0),
      type: entry.type || 'amount',
      accountingCategory: key === 'promoExpenses' ? 'promo_expense' : 'voucher_payment'
    };
  }

  summary[key][id].count += 1;
  summary[key][id].quantity += quantity;
  summary[key][id].amount += amount;
};

const addSettlementAdjustments = (summary, transaction) => {
  const promoExpenseAmount = Number(transaction.promoExpenseAmount || 0);
  const voucherAmount = Number(transaction.voucherAmount || 0);
  // お釣りON金券は「回収=額面(充当+お釣り)」で計上する。お釣り分の現金マイナスは
  // payments[] の isVoucherChange エントリが addPaymentMethod 経由で現金内訳に効く。
  const voucherChangeAmount = Number(transaction.voucherChangeAmount || 0);

  if (promoExpenseAmount > 0) summary.promoExpenseTotal += promoExpenseAmount;
  if (voucherAmount > 0) summary.voucherTotal += voucherAmount;
  if (voucherChangeAmount > 0) summary.voucherTotal += voucherChangeAmount;

  if (Array.isArray(transaction.promoExpenseItems) && transaction.promoExpenseItems.length > 0) {
    transaction.promoExpenseItems.forEach((item, index) => addAdjustmentEntry(summary, 'promoExpenses', item, index));
  } else if (promoExpenseAmount > 0) {
    addAdjustmentEntry(summary, 'promoExpenses', {
      id: 'promo_expense',
      name: '販促費',
      amount: promoExpenseAmount,
      value: promoExpenseAmount,
      count: 1,
      quantity: 1
    }, 0);
  }

  if (Array.isArray(transaction.vouchers) && transaction.vouchers.length > 0) {
    transaction.vouchers.forEach((item, index) => addAdjustmentEntry(summary, 'vouchers', item, index));
  } else if (voucherAmount > 0 || voucherChangeAmount > 0) {
    addAdjustmentEntry(summary, 'vouchers', {
      id: 'voucher_payment',
      name: '金券/売掛',
      amount: voucherAmount + voucherChangeAmount,
      value: voucherAmount + voucherChangeAmount,
      count: 1,
      quantity: 1
    }, 0);
  }
};

// 反対仕訳(締め後の取消/返品)が戻した販促費・金券を、内訳に「券名（返品）」のマイナス行で載せる。
// 販促費の合計もここで戻す(金券の合計は呼び出し側で従来どおり戻している)。
// 2026-11: 返品しても販促費(メガネイベント商品券)が戻らず、日計に残っていた。
const addReversalAdjustments = (summary, transaction) => {
  const label = transaction.correctionType === 'return' ? '返品' : '取消';
  const addRows = (key, items, fallbackAmount, fallbackName) => {
    const rows = Array.isArray(items) && items.length > 0
      ? items
      : (fallbackAmount < 0 ? [{ id: key, name: fallbackName, amount: fallbackAmount, count: 1, quantity: -1 }] : []);
    rows.forEach((row) => {
      const amount = -Math.abs(Number(row?.amount || 0));
      if (amount >= 0) return;
      const baseName = row.name || fallbackName;
      const isCategoryId = row.id === 'promo_expense' || row.id === 'voucher_payment' || row.id === 'sales_discount';
      const id = `${(isCategoryId ? baseName : row.id) || baseName}__reversal`;
      if (!summary[key][id]) {
        summary[key][id] = {
          id,
          name: `${baseName}（${label}）`,
          count: 0,
          quantity: 0,
          amount: 0,
          value: Number(row.value || 0),
          type: row.type || 'amount',
          accountingCategory: key === 'promoExpenses' ? 'promo_expense' : 'voucher_payment',
          isReversal: true
        };
      }
      summary[key][id].count += 1;
      summary[key][id].quantity -= Math.abs(Number(row.quantity ?? 1) || 1);
      summary[key][id].amount += amount;
    });
  };
  const promoAmount = -Math.abs(Number(transaction.promoExpenseAmount || 0));
  if (promoAmount < 0) summary.promoExpenseTotal += promoAmount;
  addRows('promoExpenses', transaction.promoExpenseItems, promoAmount, '販促費');
  const voucherAmount = -Math.abs(Number(transaction.voucherAmount || 0) + Number(transaction.voucherChangeAmount || 0));
  addRows('vouchers', transaction.vouchers, voucherAmount, '金券/売掛');
};

// LINE ポイント利用(Core の会員ポイント)。紙のポイントカード(枚数で回収を数える)とは別に、
// 使われた pt と金額だけを集計する。金額は売上値引 or 販促費(割引設定の会計区分)の合計にも含まれている。
const findLinePointEntry = (transaction) => {
  const applied = Array.isArray(transaction.appliedDiscounts) && transaction.appliedDiscounts.length > 0
    ? transaction.appliedDiscounts
    : (transaction.appliedDiscount ? [transaction.appliedDiscount] : []);
  const pools = [
    ...applied.flatMap((discount) => (Array.isArray(discount?.items) && discount.items.length > 0 ? discount.items : [discount])),
    ...(Array.isArray(transaction.promoExpenseItems) ? transaction.promoExpenseItems : [])
  ];
  return pools.find((item) => item?.id === LINE_POINT_ITEM_ID) || null;
};

const addLinePoints = (summary, transaction) => {
  const points = Math.floor(Number(transaction.crmPointsRedeemed) || 0);
  const entry = findLinePointEntry(transaction);
  if (points <= 0 && !entry) return;
  const amount = Number(transaction.crmPointsRedeemedYen ?? entry?.amount ?? points) || 0;
  if (amount <= 0 && points <= 0) return;
  const category = entry?.accountingCategory === 'promo_expense' ? 'promo_expense' : 'sales_discount';
  const linePoints = summary.linePoints;
  linePoints.points += points > 0 ? points : Math.floor(Number(entry?.points) || 0);
  linePoints.amount += amount;
  linePoints.count += 1;
  linePoints.amountByCategory[category] += amount;
  // 旧伝票の明細名「ポイント利用」は既定名(LINE ポイント)で出す。
  if (entry?.name && entry.name !== 'ポイント利用' && !linePoints.name) linePoints.name = entry.name;
};

const addItems = (summary, transaction) => {
  if (!Array.isArray(transaction.items)) return;

  transaction.items.forEach((item) => {
    const name = item.name || '商品名未設定';
    const quantity = Number(item.quantity || 0);
    const unitPrice = Number(item.unitPrice || 0);
    const itemTotal = Number(item.totalPrice ?? unitPrice * quantity);

    summary.itemCount += quantity;

    if (!summary.items[name]) {
      summary.items[name] = {
        name,
        quantity: 0,
        total: 0
      };
    }

    summary.items[name].quantity += quantity;
    summary.items[name].total += itemTotal;
  });
};

const addCategorySales = (summary, transaction) => {
  if (!Array.isArray(transaction.items)) return;

  transaction.items.forEach((item) => {
    const categoryId =
      item.categoryId ||
      item.category ||
      'uncategorized';

    const categoryName =
      item.categoryName ||
      'カテゴリー未設定';

    const quantity = Number(item.quantity || 0);
    const unitPrice = Number(item.unitPrice || 0);
    const amount = Number(item.totalPrice ?? unitPrice * quantity);

    if (!summary.categories[categoryId]) {
      summary.categories[categoryId] = {
        id: categoryId,
        name: categoryName,
        quantity: 0,
        total: 0
      };
    }

    summary.categories[categoryId].quantity += quantity;
    summary.categories[categoryId].total += amount;
  });
};

const toSafeDailyNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const hasCostSnapshot = (item) => (
  item?.costTaxIncludedAmount !== null &&
  item?.costTaxIncludedAmount !== undefined &&
  item?.costTaxExcludedAmount !== null &&
  item?.costTaxExcludedAmount !== undefined
);

const addGrossProfitSummary = (summary, transaction) => {
  if (!Array.isArray(transaction.items)) return;

  transaction.items.forEach((item) => {
    if (!item) return;

    const quantity = Math.max(Number(item.quantity || 0), 0);
    const unitPrice = Number(item.unitPrice || item.price || 0);
    const fallbackSalesIncluded = unitPrice * quantity;

    const salesTaxIncludedAmount = Number(
      item.totalPrice ??
      item.salesTaxIncludedAmount ??
      item.taxIncludedAmount ??
      fallbackSalesIncluded
    ) || 0;

    const salesTaxExcludedAmount = Number(
      item.salesTaxExcludedAmount ??
      salesTaxIncludedAmount
    ) || 0;

    const hasCost =
      item.costPrice !== null &&
      item.costPrice !== undefined &&
      item.costPrice !== '' &&
      Number.isFinite(Number(item.costPrice));

    if (!hasCost) {
      summary.costMissingItemCount += quantity;
      summary.costMissingSalesTaxIncluded += salesTaxIncludedAmount;
      summary.costMissingSalesTaxExcluded += salesTaxExcludedAmount;
      // 原価が無い明細を売り場ごとに数える(売り場の原価率が入っていないところを日計で知らせるため)。
      const areaName = String(item.salesAreaName || '').trim() || '売り場なし';
      if (!summary.costMissingByArea) summary.costMissingByArea = {};
      if (!summary.costMissingByArea[areaName]) {
        summary.costMissingByArea[areaName] = { name: areaName, quantity: 0, salesTaxExcluded: 0 };
      }
      summary.costMissingByArea[areaName].quantity += quantity;
      summary.costMissingByArea[areaName].salesTaxExcluded += salesTaxExcludedAmount;
      return;
    }

    const costTaxIncludedAmount = Number(item.costTaxIncludedAmount || 0);
    const costTaxExcludedAmount = Number(item.costTaxExcludedAmount ?? costTaxIncludedAmount) || 0;

    const grossProfitTaxIncluded = Number(
      item.grossProfitTaxIncluded ??
      (salesTaxIncludedAmount - costTaxIncludedAmount)
    ) || 0;

    const grossProfitTaxExcluded = Number(
      item.grossProfitTaxExcluded ??
      (salesTaxExcludedAmount - costTaxExcludedAmount)
    ) || 0;

    summary.costConfiguredItemCount += quantity;

    summary.costConfiguredSalesTaxIncluded += salesTaxIncludedAmount;
    summary.costConfiguredSalesTaxExcluded += salesTaxExcludedAmount;

    summary.grossProfitTrackedSalesTaxIncluded += salesTaxIncludedAmount;
    summary.grossProfitTrackedSalesTaxExcluded += salesTaxExcludedAmount;

    summary.costTaxIncludedTotal += costTaxIncludedAmount;
    summary.costTaxExcludedTotal += costTaxExcludedAmount;

    summary.grossProfitTaxIncluded += grossProfitTaxIncluded;
    summary.grossProfitTaxExcluded += grossProfitTaxExcluded;

    // 正確な個別原価ではなく「原価率(掛け率)で推計」した分を別途集計(粗利には含まれている)。
    if (item.costSource && !['product_cost', 'stock_layer'].includes(item.costSource)) {
      summary.estimatedCostItemCount += quantity;
      summary.estimatedCostSalesTaxIncluded += salesTaxIncludedAmount;
      summary.estimatedCostSalesTaxExcluded += salesTaxExcludedAmount;
      summary.estimatedCostTaxIncluded += costTaxIncludedAmount;
      summary.estimatedCostTaxExcluded += costTaxExcludedAmount;
    }
  });
};


const addPeriodSales = (summary, transaction, periods = []) => {
  const orderAnalyticsRecords = Array.isArray(transaction.orderAnalyticsRecords)
    ? transaction.orderAnalyticsRecords
    : [];

  // 注文データが取引に紐づいている場合は、注文ごとの「注文時刻(提供時刻)」で時間帯別売上を集計する。
  // 会計(paidAt)時刻ではなく注文時刻で見ることで、遅い時間にまとめて会計した過去の注文が
  // 支払時間帯に混ざる(誤計上される)のを防ぐ。orderedAt が無い旧レコードは timestamp→会計へフォールバック。
  if (orderAnalyticsRecords.length > 0 && periods.length > 0) {
    orderAnalyticsRecords.forEach((orderRecord) => {
      const matchedPeriod = resolvePeriodByDate(
        orderRecord.orderedAt || orderRecord.timestamp || transaction.timestamp || transaction.paidAt,
        periods
      );

      addTimeSlotAmount(
        summary,
        matchedPeriod?.id || 'unknown',
        matchedPeriod?.name || '時間帯未設定',
        Number(orderRecord.totalAmount || 0)
      );
    });

    return;
  }

  // 旧データ・注文紐付けがないデータは、従来通り取引に保存された periodId で集計する。
  const periodId =
    transaction.periodId ||
    transaction.businessPeriodId ||
    'unknown';

  const periodName =
    transaction.periodName ||
    transaction.businessPeriodName ||
    '時間帯未設定';

  addTimeSlotAmount(summary, periodId, periodName, Number(transaction.totalAmount || 0));
};

const getTransactionGuestCount = (transaction) => {
  const value = Number(
    transaction.guestCount ??
    transaction.numberOfGuests ??
    transaction.partySize ??
    transaction.customerCount ??
    0
  );

  return Number.isFinite(value) && value > 0 ? value : 0;
};

const getTransactionSessionKey = (transaction) => (
  String(
    transaction?.sessionId ||
    transaction?.tableSessionId ||
    transaction?.tableKey ||
    transaction?.id ||
    ''
  )
);

const upsertSessionGuestCount = (map, sessionKey, guestCount) => {
  if (!sessionKey) return;
  const current = Number(map.get(sessionKey) || 0);
  map.set(sessionKey, Math.max(current, Number(guestCount || 0)));
};

const sumSessionGuestCounts = (map) => (
  Array.from(map.values()).reduce((sum, value) => sum + Number(value || 0), 0)
);

export const buildDailyClosingSummary = (transactions = [], periods = []) => {
  const normalizedPeriods = normalizeDailyClosingPeriods(periods);

  const summary = {
    transactionCount: 0,
    customerCount: 0,
    posCustomerCount: 0,
    totalSales: 0,
    // 反対仕訳(締め後の取消/返品を当日にマイナス計上した伝票)の合計。
    // 総売上・件数・客数には含めず「取消・返品」として別掲する(設計 D5)。
    cancelReturnTotal: 0,
    // 支払方法の付替え(締め後訂正)。監査用に from→to と金額・元営業日を別掲する。
    methodAdjustments: [],

    sessionGuestCounts: new Map(),
    customerIdSet: new Set(),

    cashSales: 0,
    cardSales: 0,
    qrSales: 0,
    otherSales: 0,

    discountTotal: 0,
    promoExpenseTotal: 0,
    voucherTotal: 0,
    // 区分ごとの割引「適用延べ件数」(個別割引は1行=1件、全体割引も1適用=1件)。
    discountCount: 0,
    promoExpenseCount: 0,
    voucherCount: 0,
    settlementAdjustmentTotal: 0,
    itemCount: 0,

    costConfiguredItemCount: 0,
    costConfiguredItemTypes: 0,
    costMissingItemCount: 0,
    costMissingItemTypes: 0,
    costTaxIncludedTotal: 0,
    costTaxExcludedTotal: 0,
    costTaxTotal: 0,
    grossProfitTaxIncluded: 0,
    grossProfitTaxExcluded: 0,
    grossProfitTrackedSalesTaxIncluded: 0,
    grossProfitTrackedSalesTaxExcluded: 0,
    grossProfitUntrackedSalesTaxIncluded: 0,
    grossProfitUntrackedSalesTaxExcluded: 0,

    costConfiguredSalesTaxIncluded: 0,
    costConfiguredSalesTaxExcluded: 0,
    costMissingSalesTaxIncluded: 0,
    costMissingSalesTaxExcluded: 0,
    costMissingByArea: {},

    // 原価率で「推計」した(正確な個別原価が無い)売上。粗利には含めるが但し書きで明示する。
    estimatedCostItemCount: 0,
    estimatedCostSalesTaxIncluded: 0,
    estimatedCostSalesTaxExcluded: 0,
    estimatedCostTaxIncluded: 0,
    estimatedCostTaxExcluded: 0,

    paymentMethods: {},
    departments: {},
    taxBreakdown: {},
    discounts: {},
    promoExpenses: {},
    vouchers: {},
    // 締めモーダルのクーポン確認用: 使われた全割引(全体＋単品/全区分)を集約。
    couponUsage: {},
    // LINE ポイント利用(pt・金額・会計数)。紙のポイントカードの枚数とは別枠。
    linePoints: {
      name: '',
      points: 0,
      amount: 0,
      count: 0,
      amountByCategory: { sales_discount: 0, promo_expense: 0 }
    },
    items: {},
    categories: {},
    periods: {}
  };

  // 反対仕訳(取消/返品のマイナス伝票)or 支払方法の付替え伝票。いずれも売上/件数/客数には
  // 含めず、入金内訳(ドロワー)だけに効かせる。正準定義は correctionModel.js と同義。
  const isReversalTxn = (t) => t?.isReversal === true || Boolean(t?.reversalOf) || t?.isMethodAdjustment === true;

  transactions.forEach((transaction) => {
    if (transaction.isPaid === false) return;

    const totalAmount = Number(transaction.totalAmount || 0);
    const settlementAdjustmentTotal = Number(transaction.settlementAdjustmentTotal || 0);
    const reversal = isReversalTxn(transaction);

    // 入金内訳(現金/カード/QR=レジ実査)は反対仕訳の払戻マイナスも反映する。
    // 現金返金は現金ドロワーを減らすため、ドロワー突合には負も含める必要がある。
    if (Array.isArray(transaction.payments) && transaction.payments.length > 0) {
      transaction.payments.forEach((payment) => {
        addPaymentMethod(summary, payment.method, Number(payment.amount || 0));
      });
    } else {
      addPaymentMethod(summary, transaction.paymentMethodGroup || transaction.paymentMethod, totalAmount);
    }

    if (reversal) {
      if (transaction.isMethodAdjustment) {
        // 支払方法の付替え(売上ゼロ・入金内訳の振替のみ)。監査用に記録。
        const moved = Math.abs(Number((Array.isArray(transaction.payments) ? transaction.payments : [])
          .find((p) => Number(p.amount) > 0)?.amount || 0));
        summary.methodAdjustments.push({
          from: transaction.methodFrom || '',
          to: transaction.methodTo || '',
          amount: moved,
          originalBusinessDate: transaction.originalBusinessDate || ''
        });
      } else {
        // 反対仕訳(締め後の取消/返品の当日計上)は「取消・返品」欄に別掲し、
        // 総売上・件数・客数・商品/部門/税/割引などの売上系集計には含めない(D5)。
        summary.cancelReturnTotal += totalAmount + settlementAdjustmentTotal;
        // 金券・売掛の払戻分は「売掛」タイルにも反映する(現金/カードの払戻と並べて
        // ドロワー内訳を出すため。現金タイルは addPaymentMethod で既に負を含む)。
        // お釣りON金券は回収=額面(充当+お釣り)なので、払戻も両フィールドを合算する。
        summary.voucherTotal += Number(transaction.voucherAmount || 0) + Number(transaction.voucherChangeAmount || 0);
        addReversalAdjustments(summary, transaction);
      }
      return;
    }

    summary.transactionCount += 1;
    summary.totalSales += totalAmount + settlementAdjustmentTotal;
    summary.settlementAdjustmentTotal += settlementAdjustmentTotal;

    // イベント入金は店外の売上なので、来客数・客単価には含めない(売上・入金内訳には含める)。
    const isEvent = isEventDepositRecord(transaction);

    // POSレジは「一会計＝一客」で来客数に加算（人数・顧客IDを持たないため）。
    if (!isEvent && (transaction.registerMode === 'pos' || transaction.salesChannel === 'pos_register')) {
      summary.posCustomerCount += 1;
    }

    if (!isEvent) {
      const guestCount = getTransactionGuestCount(transaction);
      const sessionKey = getTransactionSessionKey(transaction);

      upsertSessionGuestCount(summary.sessionGuestCounts, sessionKey, guestCount);

      addCustomers(summary, transaction);
    }

    addDepartmentAmount(summary, transaction);
    addDiscounts(summary, transaction);
    addDiscountCounts(summary, transaction);
    addCouponUsage(summary, transaction);
    addLinePoints(summary, transaction);
    addSettlementAdjustments(summary, transaction);
    addTaxSummary(summary, transaction);
    addItems(summary, transaction);
    addCategorySales(summary, transaction);
    addGrossProfitSummary(summary, transaction);
    addPeriodSales(summary, transaction, normalizedPeriods);
  });

    const paymentOrder = ['cash', 'card', 'qr', 'other'];

    const guestCustomerCount = sumSessionGuestCounts(summary.sessionGuestCounts);
    const fallbackCustomerCount = summary.customerIdSet?.size || 0;
    // ORDER(テーブル人数) ＋ POS(一会計一客)。どちらも0なら顧客ID数で代替。
    const combinedCustomerCount = guestCustomerCount + (summary.posCustomerCount || 0);
    const customerCount = combinedCustomerCount > 0 ? combinedCustomerCount : fallbackCustomerCount;

    const { sessionGuestCounts, posCustomerCount, ...publicSummary } = summary;

    // 粗利率は会計・経営管理で見やすいように税抜同士で算出する。
    const grossProfitRate = summary.grossProfitTrackedSalesTaxExcluded > 0
      ? Math.round((summary.grossProfitTaxExcluded / summary.grossProfitTrackedSalesTaxExcluded) * 1000) / 10
      : null;

    const totalSalesTaxExcluded = Object.values(summary.taxBreakdown || {})
      .reduce((sum, entry) => sum + Number(entry.baseAmount || 0), 0);

    const totalTaxAmount = Object.values(summary.taxBreakdown || {})
      .reduce((sum, entry) => sum + Number(entry.tax || 0), 0);

    const costMissingSalesRate = summary.totalSales > 0
      ? Math.round((summary.costMissingSalesTaxIncluded / summary.totalSales) * 1000) / 10
      : 0;

    return {
    ...publicSummary,
    customerCount,
    totalSalesTaxExcluded: totalSalesTaxExcluded > 0 ? totalSalesTaxExcluded : summary.totalSales,
    totalTaxAmount,
    grossProfitRate,
    costMissingSalesRate,
    // 原価未設定の売上が多い売り場順(日計の注意書きに出す)。
    costMissingAreaList: Object.values(summary.costMissingByArea || {})
      .sort((a, b) => b.salesTaxExcluded - a.salesTaxExcluded),

    paymentMethodList: paymentOrder.map((method) => (
      summary.paymentMethods[method] || {
        method,
        label: getPaymentMethodLabel(method),
        count: 0,
        total: 0
      }
    )),

    taxBreakdownList: Object.values(summary.taxBreakdown)
      .sort((left, right) => {
        if (left.key === 'reduced') return -1;
        if (right.key === 'reduced') return 1;
        if (left.key === 'standard') return -1;
        if (right.key === 'standard') return 1;
        return Number(left.rate || 0) - Number(right.rate || 0);
      }),

    discountList: Object.values(summary.discounts)
      .sort((left, right) => right.amount - left.amount),

    promoExpenseList: Object.values(summary.promoExpenses)
      .sort((left, right) => right.amount - left.amount),

    voucherList: Object.values(summary.vouchers)
      .sort((left, right) => right.amount - left.amount),

    linePoints: {
      ...summary.linePoints,
      name: summary.linePoints.name || LINE_POINT_DEFAULT_NAME
    },

    couponUsageList: Object.values(summary.couponUsage)
      .sort((left, right) => right.amount - left.amount),

    itemList: Object.values(summary.items)
      .sort((left, right) => right.total - left.total),

    // イベント入金のカテゴリー別内訳(件数・組数・金額)。
    eventList: summarizeEventDeposits(transactions),

    departmentList: Object.values(summary.departments)
      .sort((left, right) => right.total - left.total),

    categoryList: Object.values(summary.categories)
      .sort((left, right) => right.total - left.total),

    timeSlotList: Object.values(summary.periods)
      .sort((left, right) => {
        const leftPeriod = normalizedPeriods.find((period) => String(period.id) === String(left.id));
        const rightPeriod = normalizedPeriods.find((period) => String(period.id) === String(right.id));

        if (leftPeriod && rightPeriod) return leftPeriod.index - rightPeriod.index;
        if (leftPeriod) return -1;
        if (rightPeriod) return 1;

        return right.total - left.total;
      })
  };
};
// 「支払い方法別」の表示行。受領額(現金/カード/QR/その他)に、お金を受け取らない
// 充当分(販促費・金券/売掛)を足して、合計が売上合計(取消・返品があれば純売上)と並ぶようにする。
// 販促費・金券/売掛は金額があるときだけ行を出す。
export const buildPaymentBreakdown = (summary = {}) => {
  const paymentRows = (Array.isArray(summary?.paymentMethodList) ? summary.paymentMethodList : [])
    .map((entry) => ({
      key: entry.method,
      label: entry.label || getPaymentMethodLabel(entry.method),
      count: Number(entry.count || 0),
      total: Number(entry.total || 0),
      isSettlement: false
    }));

  const settlementRows = [
    { key: 'promo_expense', label: '販促費', count: Number(summary?.promoExpenseCount || 0), total: Number(summary?.promoExpenseTotal || 0) },
    { key: 'voucher', label: '金券/売掛', count: Number(summary?.voucherCount || 0), total: Number(summary?.voucherTotal || 0) }
  ]
    .filter((entry) => entry.total !== 0)
    .map((entry) => ({ ...entry, isSettlement: true }));

  const rows = [...paymentRows, ...settlementRows];
  return {
    rows,
    hasSettlement: settlementRows.length > 0,
    total: rows.reduce((sum, entry) => sum + entry.total, 0)
  };
};
