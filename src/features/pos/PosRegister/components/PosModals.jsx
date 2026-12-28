import React, { useMemo, useState } from 'react';
import { Calculator, Check, ChevronLeft, ChevronRight, HandCoins, Keyboard, LogOut, Minus, Percent, Plus, X } from 'lucide-react';
import { LINE_POINT_ITEM_ID, buildLinePointItem, resolveLinePointSettings } from '../../../../shared/constants/linePoints';
import { findCouponItem } from '../../../../shared/utils/crmCoupon';

const getAccountingCategoryLabel = (category) => {
  if (category === 'promo_expense') return '販促費';
  if (category === 'voucher_payment') return '金券/売掛';
  return '売上値引';
};

export const PosModals = ({
  showSuccessModal,
  setShowSuccessModal,
  lastTransaction,
  setPaymentAmount,
  showSplitModal,
  setShowSplitModal,
  totalAmount,
  rawTotalAmount,
  splitCount,
  setSplitCount,
  showDiscountModal,
  setShowDiscountModal,
  discounts,
  setDiscountType,
  setDiscountValue,
  setSelectedDiscount,
  discountQuantities,
  setDiscountQuantities,
  showAbortModal,
  setShowAbortModal,
  abortReason = 'manual_abort',
  setAbortReason,
  onAbortSession,
  onConfirmAbort,
  tableId,
  tableDisplayName,
  selectedDiscount,
  crmMember,
  crmPointsToUse = 0,
  setCrmPointsToUse,
  crmMaxUsablePoints,
  // 店舗設定(settings/basic)。LINE ポイントの使用可否・名前・会計区分を読む。
  storeSettings = null
}) => {
  // 手入力タイプの割引を選んだ時のテンキー入力対象と入力値。
  const [manualTarget, setManualTarget] = useState(null);
  const [manualValue, setManualValue] = useState('');
  // ポイント利用の入力(pt)。空文字は「上限まで使う」ではなく未入力を表す。
  const [pointInput, setPointInput] = useState('');

  const splitResult = useMemo(() => {
    const count = Number(splitCount) || 1;
    if (count <= 0) return { perPerson: 0, remainder: 0 };
    return { perPerson: Math.floor(totalAmount / count), remainder: totalAmount % count };
  }, [totalAmount, splitCount]);

  const discountBase = Math.max(0, Number(totalAmount) || 0);

  // この場で選択中の登録割引。percent優先→amount合算 で「適用予定額」を算出する。
  const selectedRegisteredPercent = discounts.find((discount) => {
    const type = discount.type || 'amount';
    const key = discount.id || discount.name;
    return type === 'percent' && Number(discountQuantities?.[key] || 0) > 0;
  });
  const registeredAmountSum = discounts.reduce((sum, discount) => {
    if ((discount.type || 'amount') !== 'amount') return sum;
    const key = discount.id || discount.name;
    const quantity = Math.max(0, Number(discountQuantities?.[key] || 0));
    return sum + ((Number(discount.value) || 0) * quantity);
  }, 0);

  const previewDiscountAmount = selectedRegisteredPercent
    ? Math.floor(discountBase * ((Number(selectedRegisteredPercent.value) || 0) / 100))
    : registeredAmountSum;
  const previewPercentLabel = selectedRegisteredPercent
    ? `${Number(selectedRegisteredPercent.value) || 0}%`
    : null;

  const resetDiscountSelection = () => {
    setDiscountType('none');
    setDiscountValue(0);
    setSelectedDiscount?.(null);
    setDiscountQuantities?.({});
    setCrmPointsToUse?.(0);
  };

  // 数量指定された金額クーポンを items 配列に変換する(手入力との併用でも再利用)。
  const buildSelectedAmountDiscounts = () => discounts
    .map((discount) => {
      const type = discount.type || 'amount';
      const key = discount.id || discount.name;
      const quantity = Math.max(0, Number(discountQuantities?.[key] || 0));
      const unitValue = Number(discount.value) || 0;
      if (type !== 'amount' || quantity <= 0) return null;
      return {
        id: discount.id || null,
        name: discount.name || '値引き',
        type,
        value: unitValue,
        accountingCategory: discount.accountingCategory || 'sales_discount',
        // お釣りON金券(額面超過分を現金で返す)の判定を会計側へ引き継ぐ。
        allowsChange: discount.allowsChange === true,
        count: quantity,
        quantity,
        amount: unitValue * quantity
      };
    })
    .filter(Boolean);

  // 複数の金額値引き(クーポン＋手入力)を1つの選択割引(items付き)にまとめる。
  const commitCombinedAmountDiscounts = (items) => {
    const combined = (items || []).filter((item) => item && Number(item.amount || 0) > 0);
    if (combined.length === 0) {
      setDiscountType('none');
      setDiscountValue(0);
      setSelectedDiscount?.(null);
      setDiscountQuantities?.({});
      setShowDiscountModal(false);
      return;
    }
    const total = combined.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    const single = combined.length === 1;
    const totalQuantity = combined.reduce((sum, item) => sum + Number(item.quantity || 1), 0);
    setDiscountType('amount');
    setDiscountValue(total);
    setSelectedDiscount?.({
      id: single ? combined[0].id : 'multiple_coupons',
      name: single ? combined[0].name : `${combined.length}種類の割引/クーポン`,
      type: 'amount',
      accountingCategory: single ? (combined[0].accountingCategory || 'sales_discount') : 'mixed',
      value: single ? combined[0].value : 0,
      count: totalQuantity,
      quantity: totalQuantity,
      amount: total,
      items: combined,
      label: single
        ? `${combined[0].name} × ${combined[0].quantity}枚`
        : `${combined.length}種類 / ${totalQuantity}枚`
    });
    setDiscountQuantities?.({});
    setShowDiscountModal(false);
  };

  // ── ポイント利用 ──
  // 会計区分は割引設定の「LINE ポイント」で選ぶ(売上値引 / 販促費。未設定は売上値引)。
  //   どちらも課税ベースを減らす。金券(voucher_payment)は選べない(課税ベースが減らず消費税を過大に納めるため)。
  //   支払額だけ独自に引くと税額が壊れるので、必ず割引の三つ組(type/value/items)に流す。
  const linePointSettings = resolveLinePointSettings(storeSettings);
  const crmYenPerPoint = Math.max(Number(crmMember?.redeem?.yenPerPoint) || 1, 1);
  const crmPointUnit = Math.max(Math.floor(Number(crmMember?.redeem?.unit) || 1), 1);
  // 併用中の金額クーポンを引いた残額がポイントの上限(会計額を超えて使わせない)。
  const pendingAmountDiscounts = buildSelectedAmountDiscounts();
  const pendingAmountTotal = pendingAmountDiscounts.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const crmPointPayableBase = Math.max(0, (Number(rawTotalAmount) || 0) - pendingAmountTotal);
  const crmPointMax = crmMaxUsablePoints ? Number(crmMaxUsablePoints(crmPointPayableBase) || 0) : 0;
  // %割引は金額明細と併用できない(既存の仕様: percent が amount より優先される)。
  // 黙ってポイントが消えると事故になるので、%選択中はポイント利用を止める。
  const crmPointBlockedByPercent = !!selectedRegisteredPercent;

  // 読み込み済みのクーポン(LINE 配信・バーコードで入る)。割引を選び直しても外さない
  const appliedCouponItem = findCouponItem(selectedDiscount);
  const buildCrmPointItem = (points) => buildLinePointItem(points, crmYenPerPoint, linePointSettings);

  const applyCrmPoints = (points) => {
    // ⚠利用単位(例 500pt)の倍数に切り下げる。単位外の値(700pt等)はCoreが invalid_unit で拒否し、
    //   会計確定の直前で止まってしまう。
    const raw = Math.min(Math.floor(Number(points) || 0), crmPointMax);
    const usePoints = Math.floor(raw / crmPointUnit) * crmPointUnit;
    if (usePoints <= 0) return;
    const item = buildCrmPointItem(usePoints);
    setCrmPointsToUse?.(usePoints);
    setPointInput('');
    // 読み込み済みのクーポン(LINE 配信)は残す
    commitCombinedAmountDiscounts([...pendingAmountDiscounts, item, appliedCouponItem].filter(Boolean));
  };

  const clearCrmPoints = () => {
    setCrmPointsToUse?.(0);
    setPointInput('');
    // 適用済みの他の明細(クーポン等)は残す。ポイントだけを外す。
    const appliedOthers = (Array.isArray(selectedDiscount?.items) ? selectedDiscount.items : [])
      .filter((item) => item?.id !== LINE_POINT_ITEM_ID);
    const keyOf = (item) => `${item?.id || ''}|${item?.name || ''}`;
    const pendingKeys = new Set(pendingAmountDiscounts.map(keyOf));
    commitCombinedAmountDiscounts([
      ...pendingAmountDiscounts,
      ...appliedOthers.filter((item) => !pendingKeys.has(keyOf(item)))
    ]);
  };

  // 全額売掛を適用。amount経路 + voucher_payment区分で、値引き前の支払全額を売掛として計上する。
  // 即会計はしない。適用後は会計画面の「会計を確定」ボタンで確定する(誤タップ防止で確定を1箇所に統一)。
  const fullCreditAmount = Math.max(0, Math.floor(Number(rawTotalAmount) || 0));
  const applyFullCredit = () => {
    if (fullCreditAmount <= 0) return;
    setCrmPointsToUse?.(0); // 全額売掛は単独明細。ポイントは併用しない。
    setDiscountType('amount');
    setDiscountValue(fullCreditAmount);
    setSelectedDiscount?.({
      id: 'full_credit',
      name: '全額売掛',
      type: 'full_credit',
      value: fullCreditAmount,
      accountingCategory: 'voucher_payment',
      count: 1,
      quantity: 1,
      amount: fullCreditAmount
    });
    setDiscountQuantities?.({});
    setShowDiscountModal(false);
  };

  // 全体割引モーダルの「適用」: 登録済み割引(percent優先→amount合算)を適用する。
  const applyDiscountSelection = () => {
    if (selectedRegisteredPercent) {
      const unitValue = Number(selectedRegisteredPercent.value) || 0;
      // %割引は items を持てないのでポイント明細を保持できない。取りこぼしを防ぐため明示的に外す。
      setCrmPointsToUse?.(0);
      setDiscountType('percent');
      setDiscountValue(unitValue);
      setSelectedDiscount?.({
        id: selectedRegisteredPercent.id || null,
        name: selectedRegisteredPercent.name || '値引き',
        type: 'percent',
        value: unitValue,
        accountingCategory: selectedRegisteredPercent.accountingCategory || 'sales_discount',
        count: 1,
        quantity: 1
      });
      setShowDiscountModal(false);
      return;
    }

    // 適用中のポイントは金額クーポンと併用できるので明細に残す。
    const pointItem = buildCrmPointItem(Math.min(Number(crmPointsToUse) || 0, crmPointMax));
    // 読み込み済みのクーポン(LINE 配信)も明細に残す
    commitCombinedAmountDiscounts([...buildSelectedAmountDiscounts(), pointItem, appliedCouponItem].filter(Boolean));
  };

  const isAllItemsCancelledAbort = abortReason === 'all_items_cancelled';
  const abortModalTitle = isAllItemsCancelledAbort
    ? 'すべて取消済みです'
    : '無会計で退店にしますか？';
  const abortModalLead = isAllItemsCancelledAbort
    ? '未会計の商品がすべて取消済みです。'
    : '未会計の注文があります。';
  const abortModalDescription = isAllItemsCancelledAbort
    ? 'このまま席を終了すると、席は待機中に戻ります。'
    : 'この操作を行うと、注文はキャンセル扱いになり、席は待機中に戻ります。';
  const abortConfirmLabel = isAllItemsCancelledAbort
    ? '席を終了する'
    : '退店にする';

  const closeAbortModal = () => {
    setShowAbortModal(false);
    setAbortReason?.('manual_abort');
  };

  const confirmAbortModal = () => {
    onConfirmAbort?.({ reason: abortReason || 'manual_abort' });
  };

  return (
    <>
      {showSuccessModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
          <div className="animate-in zoom-in-95 flex w-full max-w-sm flex-col items-center rounded-2xl bg-white p-8 text-center shadow-2xl">
            <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-gray-100 text-gray-900">
              <Check size={40} strokeWidth={3} />
            </div>

            <h3 className="mb-2 text-2xl font-bold text-gray-800">
              会計が完了しました
            </h3>

            <div className="mb-6 w-full space-y-2 rounded-xl border border-gray-100 bg-gray-50 p-4">
              <div className="flex items-center justify-between text-sm font-bold text-gray-600">
                <span>今回の会計額</span>
                <span className="font-mono text-xl">
                  ¥{Number(lastTransaction?.total || 0).toLocaleString()}
                </span>
              </div>

              {lastTransaction?.method === 'cash' && (
                <div className="flex items-center justify-between border-t border-dashed border-gray-200 pt-2 text-ui">
                  <span>おつり</span>
                  <span className="font-mono text-2xl font-bold">
                    ¥{Number(lastTransaction?.change || 0).toLocaleString()}
                  </span>
                </div>
              )}

              {Number(lastTransaction?.voucherChangeAmount || 0) > 0 && (
                <div className="flex items-center justify-between border-t border-dashed border-gray-200 pt-2 text-ui">
                  <span>おつり（金券）</span>
                  <span className="font-mono text-2xl font-bold">
                    ¥{Number(lastTransaction?.voucherChangeAmount || 0).toLocaleString()}
                  </span>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                setShowSuccessModal(false);
                setPaymentAmount('');
              }}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-gray-900 py-4 text-lg font-bold text-white shadow-lg transition-all hover:bg-gray-800 active:scale-[0.98]"
            >
              戻る
            </button>
          </div>
        </div>
      )}

      {showSplitModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
          <div className="animate-in zoom-in-95 w-full max-w-xs rounded-2xl bg-white p-6 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="flex items-center gap-2 text-lg font-bold text-gray-800">
                <Calculator size={20} className="text-ui" />
                分割会計
              </h3>
              <button onClick={() => setShowSplitModal(false)} className="text-gray-500 hover:text-gray-600">
                <X size={20} />
              </button>
            </div>

            <div className="mb-4 rounded-xl bg-gray-50 p-4 text-center">
              <p className="mb-1 text-xs text-gray-500">対象金額(税込)</p>
              <p className="font-mono text-2xl font-bold text-gray-800">¥{totalAmount.toLocaleString()}</p>
            </div>

            <div className="mb-6 flex items-center justify-between rounded-xl border border-gray-200 bg-white p-2">
              <button
                onClick={() => setSplitCount(Math.max(2, splitCount - 1))}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 text-gray-600"
              >
                <Minus size={18} />
              </button>
              <div className="flex items-baseline gap-1">
                <span className="text-2xl font-bold">{splitCount}</span>
                <span className="text-sm text-gray-500">人</span>
              </div>
              <button
                onClick={() => setSplitCount(splitCount + 1)}
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-ui-50 text-ui"
              >
                <Plus size={18} />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between rounded-lg border border-ui-100 bg-ui-50 p-3">
                <span className="text-sm font-bold text-ui">1人あたり</span>
                <span className="font-mono text-xl font-bold text-ui">¥{splitResult.perPerson.toLocaleString()}</span>
              </div>

              {splitResult.remainder > 0 && (
                <div className="flex items-center justify-between px-3 text-sm text-gray-500">
                  <span className="font-bold">端数</span>
                  <span className="font-mono font-bold">¥{splitResult.remainder.toLocaleString()}</span>
                </div>
              )}
            </div>

            <button
              onClick={() => setShowSplitModal(false)}
              className="mt-6 w-full rounded-xl bg-gray-800 py-3 font-bold text-white shadow-lg hover:bg-gray-700"
            >
              閉じる
            </button>
          </div>
        </div>
      )}

      {showDiscountModal && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          onClick={() => setShowDiscountModal(false)}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-lg flex-col rounded-2xl border border-gray-200 bg-white p-6 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-lg font-bold text-gray-800">
                <Percent size={20} className="text-ui" />
                割引・売掛を適用
              </h3>
              <button
                type="button"
                onClick={() => setShowDiscountModal(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-gray-500 transition-all hover:bg-gray-100 hover:text-gray-600 active:scale-95"
                aria-label="閉じる"
              >
                <X size={20} />
              </button>
            </div>

            <div className="mb-4 space-y-2">
              <div className="rounded-xl border border-ui-100 bg-ui-50/70 p-2">
                <div className="mb-1 flex items-center gap-1 px-1 text-[11px] font-black text-ui">
                  <HandCoins size={13} />
                  全額売掛
                </div>
                <button
                  type="button"
                  onClick={applyFullCredit}
                  disabled={fullCreditAmount <= 0}
                  className="flex h-10 w-full items-center justify-center gap-1 rounded-lg bg-gray-900 px-3 text-sm font-black text-white shadow-sm transition-colors hover:bg-gray-800 active:scale-95 disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-400"
                >
                  {fullCreditAmount > 0
                    ? `全額 ¥${fullCreditAmount.toLocaleString()} を売掛に充当`
                    : '全額を売掛にする'}
                </button>
              </div>

              {/* ポイント利用: 会計区分は割引設定の LINE ポイントで選ぶ(お釣り無し)。
                  ポイントOFFのテナントでは出さない。ただし残高が残るお客様は
                  使い切りまで利用できる(2026-08-25 決定)ので、残高>0なら出す。
                  割引設定で「LINE ポイントを使用する」をオフにした店舗では出さない
                  (適用中のものは取り消せるよう残す)。 */}
              {crmMember
                && (linePointSettings.enabled || Number(crmPointsToUse) > 0)
                && (crmMember.pointsEnabled !== false || Number(crmMember.pointBalance || 0) > 0) && (
                <div className="rounded-xl border border-gray-200 bg-gray-100/70 p-2">
                  <div className="mb-1 flex items-center justify-between gap-2 px-1">
                    <div className="flex items-center gap-1 text-[11px] font-black text-gray-900">
                      <HandCoins size={13} />
                      {linePointSettings.name}
                    </div>
                    <div className="text-[11px] font-black text-gray-900">
                      残高 {Number(crmMember.pointBalance || 0).toLocaleString()}pt
                      {crmPointUnit > 1 && <span className="ml-1 text-gray-900">/ {crmPointUnit}pt単位</span>}
                    </div>
                  </div>

                  {Number(crmPointsToUse) > 0 ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2">
                      <span className="text-sm font-black text-gray-900">
                        {Number(crmPointsToUse).toLocaleString()}pt（¥{(Number(crmPointsToUse) * crmYenPerPoint).toLocaleString()}）を利用中
                      </span>
                      <button
                        type="button"
                        onClick={clearCrmPoints}
                        className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-black text-gray-900 hover:bg-gray-100"
                      >
                        取り消す
                      </button>
                    </div>
                  ) : crmMember.registration && crmMember.registration.complete === false ? (
                    <div className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-bold text-gray-700">
                      友だち追加が終わると使えます。レジ画面のQRをご案内ください。
                    </div>
                  ) : crmPointBlockedByPercent ? (
                    <div className="rounded-lg bg-white px-3 py-2 text-[11px] font-bold text-gray-500">
                      %割引とポイントは併用できません。%割引の選択を外すと使えます。
                    </div>
                  ) : crmPointMax <= 0 ? (
                    <div className="rounded-lg bg-white px-3 py-2 text-[11px] font-bold text-gray-500">
                      {crmPointUnit > 1 && Number(crmMember.pointBalance || 0) < crmPointUnit
                        ? `${crmPointUnit.toLocaleString()}pt から使えます（残高 ${Number(crmMember.pointBalance || 0).toLocaleString()}pt）。`
                        : crmPointUnit > 1 && crmPointPayableBase < crmPointUnit * crmYenPerPoint
                          ? `お会計が ¥${(crmPointUnit * crmYenPerPoint).toLocaleString()} 未満のため、ポイントは使えません。`
                          : 'この会計で使えるポイントがありません。'}
                    </div>
                  ) : crmPointUnit > 1 ? (
                    // 単位あり(例 500pt): 自由入力ではなく単位刻みのステッパー(打ち間違いで会計が止まらない)
                    (() => {
                      const stepVal = Math.min(
                        crmPointMax,
                        Math.max(crmPointUnit, Math.floor((Number(pointInput) || crmPointUnit) / crmPointUnit) * crmPointUnit)
                      );
                      return (
                        <div className="flex items-center gap-2">
                          <div className="flex min-w-0 flex-1 items-center overflow-hidden rounded-lg border border-gray-200 bg-white">
                            <button
                              type="button"
                              onClick={() => setPointInput(String(Math.max(crmPointUnit, stepVal - crmPointUnit)))}
                              disabled={stepVal <= crmPointUnit}
                              className="h-9 w-9 shrink-0 text-lg font-black text-gray-900 disabled:text-gray-300"
                              aria-label={`${crmPointUnit}pt減らす`}
                            >
                              −
                            </button>
                            <div className="min-w-0 flex-1 text-center text-sm font-black text-gray-900">
                              {stepVal.toLocaleString()}pt
                            </div>
                            <button
                              type="button"
                              onClick={() => setPointInput(String(Math.min(crmPointMax, stepVal + crmPointUnit)))}
                              disabled={stepVal + crmPointUnit > crmPointMax}
                              className="h-9 w-9 shrink-0 text-lg font-black text-gray-900 disabled:text-gray-300"
                              aria-label={`${crmPointUnit}pt増やす`}
                            >
                              ＋
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={() => applyCrmPoints(stepVal)}
                            className="shrink-0 rounded-lg bg-gray-900 px-3 py-2 text-xs font-black text-white"
                          >
                            利用
                          </button>
                          <button
                            type="button"
                            onClick={() => applyCrmPoints(crmPointMax)}
                            className="shrink-0 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-black text-gray-900 hover:bg-gray-100"
                          >
                            全部使う
                          </button>
                        </div>
                      );
                    })()
                  ) : (
                    <div className="flex items-center gap-2">
                      <input
                        value={pointInput}
                        onChange={(event) => setPointInput(event.target.value.replace(/\D/g, ''))}
                        inputMode="numeric"
                        placeholder={`最大 ${crmPointMax.toLocaleString()}pt`}
                        className="border-2 border-gray-200 bg-white hover:border-gray-300 min-w-0 flex-1 rounded-lg px-2 py-2 text-sm font-bold outline-none focus:border-ui"
                      />
                      <button
                        type="button"
                        onClick={() => applyCrmPoints(pointInput)}
                        disabled={!pointInput || Number(pointInput) <= 0}
                        className="shrink-0 rounded-lg bg-gray-900 px-3 py-2 text-xs font-black text-white disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-400"
                      >
                        利用
                      </button>
                      <button
                        type="button"
                        onClick={() => applyCrmPoints(crmPointMax)}
                        className="shrink-0 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-black text-gray-900 hover:bg-gray-100"
                      >
                        全部使う
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="mb-3 grid grid-cols-[1fr_120px_100px] gap-2 border-b border-gray-100 px-2 pb-2 text-[11px] font-black text-gray-500">
              <div>項目名</div>
              <div className="text-center">数量</div>
              <div className="text-right">小計</div>
            </div>

            <div className="mb-4 min-h-0 flex-grow overflow-y-auto pr-1">
              {discounts.length === 0 ? (
                <div className="rounded-xl bg-gray-50 p-6 text-center text-sm font-bold text-gray-500">
                  登録済みの割引/金券がありません
                </div>
              ) : (
                <div className="space-y-2">
                  {discounts.map((discount) => {
                    const currentDiscountType = discount.type || 'amount';
                    const unitValue = Number(discount.value) || 0;
                    const isAmountDiscount = currentDiscountType === 'amount';
                    const isManual = currentDiscountType === 'manual' || currentDiscountType === 'manual_percent';
                    const isManualPercent = currentDiscountType === 'manual_percent';
                    const discountKey = discount.id || discount.name;
                    const quantity = Math.max(0, Number(discountQuantities?.[discountKey] || 0));
                    const lineTotal = isAmountDiscount ? unitValue * quantity : 0;
                    const isSelectedPercent = !isAmountDiscount && quantity > 0;

                    const updateQuantity = (nextQuantity) => {
                      const normalizedQuantity = Math.max(0, Number(nextQuantity || 0));

                      setDiscountQuantities((previous) => ({
                        ...(previous || {}),
                        [discountKey]: isAmountDiscount
                          ? normalizedQuantity
                          : normalizedQuantity > 0
                            ? 1
                            : 0
                      }));
                    };

                    const incrementQuantity = () => {
                      updateQuantity(isAmountDiscount ? quantity + 1 : 1);
                    };

                    const openManual = () => {
                      setManualTarget(discount);
                      setManualValue('');
                    };
                    const handleRowActivate = isManual ? openManual : incrementQuantity;

                    return (
                      <div
                        key={discountKey}
                        role="button"
                        tabIndex={0}
                        onClick={handleRowActivate}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            handleRowActivate();
                          }
                        }}
                        className={`grid cursor-pointer grid-cols-[1fr_120px_100px] items-center gap-2 rounded-xl border px-2 py-3 transition-all ${
                          quantity > 0
                            ? 'border-ui-100 bg-ui-50'
                            : 'border-gray-100 bg-white hover:border-ui-100 hover:bg-ui-50/40'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-sm font-black text-gray-800">
                            {discount.name || '値引き'}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] font-bold text-gray-500">
                            <span>
                              {isManual
                                ? (isManualPercent ? '会計時に％入力' : '会計時に金額入力')
                                : isAmountDiscount
                                  ? `1枚 ${unitValue.toLocaleString()}円`
                                  : `${unitValue}%割引`}
                            </span>
                            <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-black text-gray-500">
                              {getAccountingCategoryLabel(discount.accountingCategory || 'sales_discount')}
                            </span>
                            {discount.accountingCategory === 'voucher_payment' && discount.allowsChange === true && isAmountDiscount && (
                              <span className="rounded-full bg-ui-50 px-2 py-0.5 text-[10px] font-black text-ui">
                                お釣り可
                              </span>
                            )}
                          </div>
                        </div>

                        <div
                          className="flex items-center justify-center gap-1"
                          onClick={(event) => event.stopPropagation()}
                        >
                          {isManual ? (
                            <button
                              type="button"
                              onClick={openManual}
                              className="flex h-8 items-center gap-1 rounded-lg bg-ui-50 px-3 text-xs font-black text-ui transition-colors hover:bg-ui-100 active:scale-95"
                            >
                              <Keyboard size={14} />
                              {isManualPercent ? '％入力' : '金額入力'}
                            </button>
                          ) : isAmountDiscount ? (
                            <>
                              <button
                                type="button"
                                onClick={() => updateQuantity(quantity - 1)}
                                className="flex h-8 w-8 items-center justify-center rounded-lg bg-gray-100 text-gray-500 shadow-sm active:scale-95"
                              >
                                <Minus size={15} />
                              </button>

                              <input
                                type="number"
                                inputMode="numeric"
                                min="0"
                                value={quantity}
                                onChange={(event) => updateQuantity(event.target.value)}
                                className="border-2 border-gray-200 bg-white hover:border-gray-300 h-8 w-12 rounded-lg text-center text-sm font-black text-gray-900 outline-none focus:border-ui"
                              />

                              <button
                                type="button"
                                onClick={() => updateQuantity(quantity + 1)}
                                className="flex h-8 w-8 items-center justify-center rounded-lg bg-ui-50 text-ui shadow-sm active:scale-95"
                              >
                                <Plus size={15} />
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => updateQuantity(isSelectedPercent ? 0 : 1)}
                              className={`h-8 rounded-lg px-3 text-xs font-black transition-colors ${
                                isSelectedPercent
                                  ? 'bg-ui text-white'
                                  : 'bg-gray-100 text-gray-500 hover:bg-ui-50 hover:text-ui'
                              }`}
                            >
                              {isSelectedPercent ? '選択中' : '選択'}
                            </button>
                          )}
                        </div>

                        <div className="text-right font-mono text-sm font-black text-ui">
                          {isManual
                            ? '手入力'
                            : isAmountDiscount
                              ? `-${lineTotal.toLocaleString()}円`
                              : isSelectedPercent
                                ? `${unitValue}%`
                                : '-'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="shrink-0 border-t border-gray-100 pt-4">
              <div className="mb-3 flex items-center justify-between rounded-xl bg-ui-50 px-4 py-3 text-sm font-black text-ui">
                <span>適用予定額</span>
                <span className="font-mono">
                  {previewPercentLabel ? `${previewPercentLabel} = ` : ''}-{previewDiscountAmount.toLocaleString()}円
                </span>
              </div>

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => {
                    resetDiscountSelection();
                    setShowDiscountModal(false);
                  }}
                  className="w-1/3 rounded-xl bg-gray-100 py-3 font-bold text-gray-600 transition-colors hover:bg-gray-200"
                >
                  リセット
                </button>
                <button
                  type="button"
                  onClick={applyDiscountSelection}
                  className="flex flex-1 items-center justify-center rounded-xl bg-gray-900 py-3 font-black text-white shadow-sm transition-all hover:bg-gray-800 active:scale-[0.99]"
                >
                  適用
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showDiscountModal && manualTarget && (() => {
        const isPercent = manualTarget.type === 'manual_percent';
        const base = Math.max(0, Math.floor(Number(rawTotalAmount) || 0));
        const raw = Number(manualValue) || 0;
        const pct = isPercent ? Math.max(0, Math.min(100, Math.floor(raw))) : 0;
        const amt = isPercent
          ? Math.floor(base * (pct / 100))
          : Math.max(0, Math.min(base, Math.floor(raw)));
        const remaining = Math.max(0, base - amt);
        const categoryLabel = getAccountingCategoryLabel(manualTarget.accountingCategory || 'sales_discount');
        const closeManual = () => { setManualTarget(null); setManualValue(''); };
        const append = (digit) => setManualValue((prev) => {
          const b = (prev && prev !== '0') ? prev : '';
          if (isPercent) {
            const next = (b + digit).slice(0, 3);
            return String(Math.min(100, Number(next) || 0));
          }
          const next = (b + digit).slice(0, 9);
          return String(Math.min(base, Number(next) || 0));
        });
        const backspace = () => setManualValue((prev) => String(prev || '').slice(0, -1));

        const applyManualAmount = (isFull) => {
          const value = isFull ? base : amt;
          if (value <= 0) return;
          // 即会計はしない。適用後は会計画面の「会計を確定」ボタンで確定する。
          // 数量選択済みの金額クーポンと手入力額を束ねて併用する。
          const manualItem = {
            id: manualTarget.id || 'manual_discount',
            name: isPercent
              ? `${manualTarget.name || '手入力'} ${pct}%引き`
              : (manualTarget.name || '手入力'),
            // 締めで「定型金額(枚数照合)」と区別するため元の種類を残す。
            type: manualTarget.type || 'manual',
            value,
            accountingCategory: manualTarget.accountingCategory || 'sales_discount',
            count: 1,
            quantity: 1,
            amount: value
          };
          closeManual();
          commitCombinedAmountDiscounts([...buildSelectedAmountDiscounts(), manualItem]);
        };

        const keypadKeys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', 'back'];

        return (
          <div
            className="fixed inset-0 z-[110] flex items-center justify-center bg-gray-900/60 p-4 backdrop-blur-sm"
            onClick={closeManual}
          >
            <div
              className="w-full max-w-md overflow-hidden rounded-2xl bg-white shadow-2xl"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b bg-gray-900 px-6 py-4 text-white">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-widest text-white/70">
                    <Keyboard size={14} />
                    手入力 {isPercent ? '％指定' : '金額指定'} / {categoryLabel}
                  </div>
                  <h3 className="mt-1 truncate text-lg font-black">{manualTarget.name || '手入力'}</h3>
                  <p className="text-xs font-bold text-white/80">対象金額 ¥{base.toLocaleString()}</p>
                </div>
                <button
                  type="button"
                  onClick={closeManual}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/90 transition-all hover:bg-white/20 active:scale-95"
                  aria-label="閉じる"
                >
                  <X size={20} />
                </button>
              </div>

              <div className="space-y-4 p-6">
                {!isPercent && (
                  <button
                    type="button"
                    onClick={() => applyManualAmount(true)}
                    disabled={base <= 0}
                    className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-gray-900 font-black text-white shadow-sm transition-all hover:bg-gray-800 active:scale-95 disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-400"
                  >
                    <HandCoins size={16} />
                    全額 ¥{base.toLocaleString()} を充当
                  </button>
                )}

                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-black uppercase tracking-widest text-gray-500">
                      {isPercent ? '入力割引率' : '入力金額'}
                    </span>
                    {amt > 0 && (
                      <span className="text-sm font-black text-ui">
                        {isPercent ? `${pct}% = ` : ''}充当 -¥{amt.toLocaleString()} / 残り ¥{remaining.toLocaleString()}
                      </span>
                    )}
                  </div>
                  <div className="flex h-16 items-center justify-end rounded-xl border-2 border-gray-200 bg-gray-50 px-5">
                    {!isPercent && <span className="mr-1 text-2xl font-black text-gray-300">￥</span>}
                    <span className="font-mono text-4xl font-black text-gray-800">{manualValue || '0'}</span>
                    {isPercent && <span className="ml-1 text-2xl font-black text-gray-300">%</span>}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {keypadKeys.map((key) => {
                    if (key === 'C') {
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setManualValue('')}
                          className="flex h-14 items-center justify-center rounded-xl border-2 border-gray-100 bg-white text-base font-black text-gray-500 transition-all hover:bg-gray-50 active:scale-95"
                        >
                          C
                        </button>
                      );
                    }
                    if (key === 'back') {
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={backspace}
                          className="flex h-14 items-center justify-center rounded-xl border-2 border-gray-100 bg-white text-gray-500 transition-all hover:bg-gray-50 active:scale-95"
                          aria-label="1文字削除"
                        >
                          <ChevronLeft size={22} />
                        </button>
                      );
                    }
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => append(key)}
                        className="flex h-14 items-center justify-center rounded-xl border-2 border-gray-100 bg-white text-2xl font-black text-gray-800 transition-all hover:border-ui-100 hover:bg-ui-50/40 active:scale-95"
                      >
                        {key}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={amt <= 0}
                  onClick={() => applyManualAmount(false)}
                  className="flex h-14 w-full items-center justify-center rounded-xl bg-gray-900 font-black text-white shadow-sm transition-all hover:bg-black active:scale-95 disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-400"
                >
                  {isPercent ? `${pct}% = ` : ''}¥{amt.toLocaleString()} を充当{remaining > 0 ? `（残り ¥${remaining.toLocaleString()} は他の決済）` : ''}
                </button>

                <button
                  type="button"
                  onClick={closeManual}
                  className="w-full py-2 text-sm font-bold text-gray-500 hover:text-gray-600"
                >
                  戻る
                </button>
              </div>
            </div>
          </div>
        );
      })()}
      {showAbortModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 p-6 backdrop-blur-md animate-in fade-in">
          <div className="animate-in zoom-in-95 w-full max-w-sm rounded-[2.5rem] border border-gray-100 bg-white p-10 text-center shadow-2xl">
            <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-red-50">
              <LogOut size={40} className="ml-1 text-red-500" strokeWidth={2.5} />
            </div>

            <h3 className="mb-2 text-2xl font-black tracking-tight text-gray-900">
              {abortModalTitle}
            </h3>

            <p className="mb-10 text-sm font-medium leading-relaxed text-gray-500">
              <span className="mb-1 block text-base font-bold text-gray-800">
                {tableDisplayName || tableId || 'テーブル未設定'}
              </span>
              {abortModalLead}
              <br />
              {abortModalDescription}
            </p>

            <div className="flex gap-3">
              <button
                onClick={closeAbortModal}
                className="flex-1 rounded-2xl bg-gray-50 py-4 font-bold text-gray-500 transition-all hover:bg-gray-100"
              >
                キャンセル
              </button>

              <button
                onClick={confirmAbortModal}
                className="flex flex-1 items-center justify-center gap-2 rounded-2xl bg-red-500 py-4 font-black text-white shadow-lg shadow-red-200 transition-all hover:bg-red-600 active:scale-95"
              >
                <LogOut size={20} strokeWidth={2.5} />
                {abortConfirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
