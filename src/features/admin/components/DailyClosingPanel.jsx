import React, { useEffect, useMemo, useRef, useState } from 'react';
import { collection, doc, getDoc, getDocs, serverTimestamp, setDoc } from 'firebase/firestore';
import { appConfirm } from '../../../shared/components/feedback/AppConfirmDialog';
import {
  AlertTriangle,
  BadgeJapaneseYen,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  HandCoins,
  Loader2,
  LockKeyhole,
  Printer,
  ReceiptText,
  TicketPercent,
  Users
} from 'lucide-react';

import { db } from '../../../shared/api/firebase/client';
import { useDailyTransactions } from '../Analytics/hooks/useDailyTransactions';
import {
  buildDailyClosingSummary,
  formatCurrency,
  buildPaymentBreakdown,
  formatDailyClosingDateKey
} from '../Analytics/utils/dailyClosingHelpers';
import DailyClosingCheckModal from './DailyClosingCheckModal';
import DailyCashDrawerLogs from './DailyCashDrawerLogs';
import { useStoreSettings, usePeriodData } from '../../store/hooks';
import { printDailyClosingReceipt } from './printDailyClosingReceipt';
import { LINE_POINT_ITEM_ID } from '../../../shared/constants/linePoints';
import { getAvailableRegisters, getActiveRegisterContext, getDepartmentById, getAvailableDepartments } from '../../pos/utils/registerContext';
import { buildItemDepartmentResolver, splitTransactionsByDepartment } from '../Analytics/utils/departmentAttribution';
import { buildItemSalesAreaResolver, buildSalesAreaSales, sumUnassignedPromoExpense } from '../Analytics/utils/salesAreaSales';
import { DatePanel } from '../../../shared/components/akuto/DateField';
import CustomRangePicker from '../Analytics/components/CustomRangePicker';

const toDateInputValue = (date) => {
  const target = new Date(date || new Date());
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const getJstDateInputValue = (date = new Date()) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  return formatter.format(date);
};

const createDateFromInputValue = (value) => {
  if (!value) return new Date();

  const [year, month, day] = value.split('-').map(Number);
  const nextDate = new Date(year, month - 1, day);
  nextDate.setHours(0, 0, 0, 0);

  return nextDate;
};

const AMOUNT_DISPLAY_STORAGE_KEY = 'dailyClosingAmountDisplayMode';

// 期間集計の既定: 対象日を含む直前7日間。
const buildDefaultRange = (baseDate) => {
  const end = new Date(baseDate || new Date());
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - 6);
  return { start, end };
};

const formatRangeDateLabel = (date) => {
  const target = new Date(date);
  const week = ['日', '月', '火', '水', '木', '金', '土'][target.getDay()];
  return `${toDateInputValue(target)}（${week}）`;
};

const getInitialAmountDisplayMode = () => {
  try {
    const savedMode = window.localStorage.getItem(AMOUNT_DISPLAY_STORAGE_KEY);
    return savedMode === 'tax_excluded' ? 'tax_excluded' : 'tax_included';
  } catch {
    return 'tax_included';
  }
};

// 締めデータに金種/カード/QR/クーポンいずれかの実査差額があるか。
// レジボタンや「このレジの売上」枠の色（差額なし=薄緑 / 差額あり=薄赤）判定に使う。
const closingHasDifference = (data) => {
  const cash = data?.cashCheck ? Number(data.cashCheck.difference || 0) : 0;
  const card = data?.externalPaymentCheck ? Number(data.externalPaymentCheck.cardDifference || 0) : 0;
  const qr = data?.externalPaymentCheck ? Number(data.externalPaymentCheck.qrDifference || 0) : 0;
  const coupon = data?.couponCheck ? Number(data.couponCheck.difference || 0) : 0;
  return cash !== 0 || card !== 0 || qr !== 0 || coupon !== 0;
};

// レジボタンの配色。
// 該当レジ(self): 未締め=黒 / 締め済み差額なし=薄緑 / 締め済み差額あり=薄赤。
// 他レジ:        未締め=薄グレー / 締め済み差額なし=薄緑 / 締め済み差額あり=薄赤。
const registerButtonColorClass = ({ closed, hasDifference, isSelf }) => {
  if (!closed) {
    return isSelf
      ? 'bg-gray-900 text-white hover:bg-black'
      : 'bg-gray-100 text-gray-500 hover:bg-gray-200';
  }
  return hasDifference
    ? 'bg-red-50 text-red-700 hover:bg-red-100'
    : 'bg-gray-100 text-gray-900 hover:bg-gray-100';
};

const DailyClosingPanel = ({ storeId, targetDate, setTargetDate }) => {
  const [isClosing, setIsClosing] = useState(false);
  const [closingStatus, setClosingStatus] = useState(null);
  const [closedDailyData, setClosedDailyData] = useState(null);
  const [changeFundAmount, setChangeFundAmount] = useState(0);
  const [isLoadingClosedDaily, setIsLoadingClosedDaily] = useState(false);
  const [isCheckModalOpen, setIsCheckModalOpen] = useState(false);
  const [amountDisplayMode, setAmountDisplayMode] = useState(getInitialAmountDisplayMode);
  // 日計は部門単位で表示。既定=自レジの部門、'all'=全体。
  const [selectedDepartmentId, setSelectedDepartmentId] = useState('all');
  // 同一部門レジの締め状況 {registerId: true}。
  const [registerClosedMap, setRegisterClosedMap] = useState({});
  // 締め済みレジの差額有無 {registerId: hasDifference}。ボタン配色に使う。
  const [registerDiffMap, setRegisterDiffMap] = useState({});
  // 締めツールバーで表示対象に選んでいるレジ。既定=自レジ(activeRegister)。
  // 他レジを選ぶとそのレジの締め内容(サマリ・金種・状況)を閲覧表示する。
  const [selectedRegisterId, setSelectedRegisterId] = useState(null);
  // 選択中レジの締め保存内容(金種・クーポン・カード/QR実績)。締めモーダルの初期値に使う。
  const [selectedRegisterClosing, setSelectedRegisterClosing] = useState(null);
  const [closingReloadKey, setClosingReloadKey] = useState(0);
  // 部門振り分け・売り場集計用の商品カテゴリーマスター。
  const [productCategories, setProductCategories] = useState([]);
  const [productCategoryGroups, setProductCategoryGroups] = useState([]);
  const [productSalesAreas, setProductSalesAreas] = useState([]);

  const [datePickerOpen, setDatePickerOpen] = useState(false);
  // 'day'=1日の日計（締めあり）/ 'range'=任意の期間の集計（見るだけ・締めはしない）。
  const [viewMode, setViewMode] = useState('day');
  // 選択中の期間（終了日を選ぶ途中は end=null）と、集計に使っている確定済みの期間。
  const [rangeDraft, setRangeDraft] = useState(() => buildDefaultRange(targetDate));
  const [appliedRange, setAppliedRange] = useState(() => buildDefaultRange(targetDate));
  const isRangeMode = viewMode === 'range';
  const { settings } = useStoreSettings(storeId);

  // 釣り銭準備金はレジ単位で読み込む(activeRegister 定義後の effect で実行)。

  // 部門振り分け用に商品カテゴリー/グループを取得（当日中はほぼ不変なので一度だけ）。
  useEffect(() => {
    let cancelled = false;
    const loadCategoryMaster = async () => {
      if (!storeId) return;
      try {
        const [catSnap, groupSnap, areaSnap] = await Promise.all([
          getDocs(collection(db, 'stores', storeId, 'productCategories')),
          getDocs(collection(db, 'stores', storeId, 'productCategoryGroups')),
          getDocs(collection(db, 'stores', storeId, 'productSalesAreas'))
        ]);
        if (cancelled) return;
        setProductCategories(catSnap.docs.map((d) => ({ id: d.id, ...d.data() })));
        setProductCategoryGroups(groupSnap.docs.map((d) => ({ id: d.id, ...d.data() })));
        setProductSalesAreas(areaSnap.docs.map((d) => ({ id: d.id, ...d.data() })));
      } catch (error) {
        console.error('Failed to load category master:', error);
      }
    };
    loadCategoryMaster();
    return () => {
      cancelled = true;
    };
  }, [storeId]);

  const { periods = [] } = usePeriodData(storeId);

  const { transactions, loading } = useDailyTransactions({
    storeId,
    targetDate: isRangeMode ? appliedRange.start : targetDate,
    endDate: isRangeMode ? appliedRange.end : null
  });

  const switchViewMode = (nextMode) => {
    if (nextMode === viewMode) return;
    if (nextMode === 'range') {
      // 期間に切り替えたら、表示中の日を終わりにした7日間から始める。
      const nextRange = buildDefaultRange(targetDate);
      setRangeDraft(nextRange);
      setAppliedRange(nextRange);
    }
    setViewMode(nextMode);
  };

  const handleRangeChange = (start, end) => {
    const nextStart = start ? new Date(start) : null;
    const nextEnd = end ? new Date(end) : null;
    if (nextStart) nextStart.setHours(0, 0, 0, 0);
    if (nextEnd) nextEnd.setHours(0, 0, 0, 0);
    setRangeDraft({ start: nextStart, end: nextEnd });
    // 開始・終了がそろったときだけ読み直す（終了日を選ぶ途中では前の期間のまま）。
    if (nextStart && nextEnd) setAppliedRange({ start: nextStart, end: nextEnd });
  };

  const rangeLabel = `${formatRangeDateLabel(appliedRange.start)}〜${formatRangeDateLabel(appliedRange.end)}`;
  const rangeDayCount = Math.round((appliedRange.end - appliedRange.start) / 86400000) + 1;


  const registerOptions = useMemo(() => {
    return getAvailableRegisters(settings?.registers || [], settings?.departments || []);
  }, [settings?.registers, settings?.departments]);

  // この端末の登録レジ→所属部門。日計は既定でこの部門を表示し、締めはこのレジ単位で行う。
  const activeRegister = useMemo(
    () => getActiveRegisterContext(storeId, settings?.registers, settings?.departments),
    [storeId, settings?.registers, settings?.departments]
  );
  const activeDepartment = useMemo(
    () => getDepartmentById(activeRegister?.departmentId, settings?.departments),
    [activeRegister, settings?.departments]
  );
  const activeMode = activeDepartment?.registerMode || 'order';
  // 同一部門のレジ（締め状況の表示対象）。
  const departmentRegisters = useMemo(
    () => registerOptions.filter((register) => register.departmentId === activeDepartment?.id),
    [registerOptions, activeDepartment]
  );

  // 表示対象レジの正規化: 既定=自レジ。選択が同一部門外/未設定なら自レジへ戻す。
  useEffect(() => {
    const ownId = activeRegister?.id || null;
    setSelectedRegisterId((prev) => {
      if (prev && departmentRegisters.some((register) => register.id === prev)) return prev;
      return ownId;
    });
  }, [activeRegister?.id, departmentRegisters]);

  // 締めサマリ/締めデータ/釣り銭/締めモーダルは「選択中レジ」基準で読み書きする。
  const selectedRegister = useMemo(
    () => departmentRegisters.find((register) => register.id === selectedRegisterId) || activeRegister,
    [departmentRegisters, selectedRegisterId, activeRegister]
  );
  // 選択中レジが自レジ（端末の登録レジ）か。締め実行・修正は自レジの時だけ許可する。
  const isSelectedOwnRegister = (selectedRegister?.id || null) === (activeRegister?.id || null);

  const departmentOptions = useMemo(
    () => getAvailableDepartments(settings?.departments || []),
    [settings?.departments]
  );
  const selectedDepartment = useMemo(
    () => departmentOptions.find((dept) => dept.id === selectedDepartmentId) || null,
    [departmentOptions, selectedDepartmentId]
  );

  // 既定表示を自部門に一度だけ寄せる。
  const didInitDeptFilter = useRef(false);
  useEffect(() => {
    if (didInitDeptFilter.current) return;
    if (!settings?.departments && !settings?.registers) return;
    didInitDeptFilter.current = true;
    setSelectedDepartmentId(activeDepartment?.id || 'all');
  }, [activeDepartment, settings?.departments, settings?.registers]);

  // 釣り銭準備金は「レジ単位」で保持する(settings/dailyClosing の changeFundByRegister)。
  // 旧来は店舗共通の changeFundAmount だったため他レジに引っ張られていた。
  // 自レジの値が未設定なら、移行用に旧共通値を初期値として表示する。
  useEffect(() => {
    let cancelled = false;
    const loadChangeFund = async () => {
      if (!storeId) return;
      try {
        const settingsRef = doc(db, 'stores', storeId, 'settings', 'dailyClosing');
        const settingsSnapshot = await getDoc(settingsRef);
        if (cancelled || !settingsSnapshot.exists()) return;
        const data = settingsSnapshot.data() || {};
        const registerId = String(selectedRegister?.id || '');
        const byRegister = data.changeFundByRegister || {};
        const amount = registerId && byRegister[registerId] !== undefined
          ? Number(byRegister[registerId] || 0)
          : Number(data.changeFundAmount || 0);
        setChangeFundAmount(amount);
      } catch (error) {
        console.error('Failed to load change fund:', error);
      }
    };
    loadChangeFund();
    return () => { cancelled = true; };
  }, [storeId, selectedRegister?.id, closingReloadKey]);

  // 商品カテゴリーの所属部門でアイテム単位に振り分けるリゾルバ。
  const resolveItemDepartment = useMemo(
    () => buildItemDepartmentResolver({
      productCategories,
      productCategoryGroups,
      departments: settings?.departments || []
    }),
    [productCategories, productCategoryGroups, settings?.departments]
  );

  // 取引を部門スライスに展開（混在会計はアイテムごとに部門へ分割）。
  const departmentSlices = useMemo(
    () => splitTransactionsByDepartment(transactions, resolveItemDepartment),
    [transactions, resolveItemDepartment]
  );

  // 売り場別売上(POS物販)用のアイテム→売り場リゾルバ。
  const resolveItemSalesArea = useMemo(
    () => buildItemSalesAreaResolver({
      salesAreas: productSalesAreas,
      productCategories,
      productCategoryGroups
    }),
    [productSalesAreas, productCategories, productCategoryGroups]
  );

  // 表示中の部門で絞り込んだスライス（'all'は全スライス）。
  const filteredTransactions = useMemo(() => {
    if (selectedDepartmentId === 'all') return departmentSlices;
    return departmentSlices.filter((slice) => String(slice?.departmentId || '') === selectedDepartmentId);
  }, [departmentSlices, selectedDepartmentId]);

  // 件数表示用に元取引のユニーク件数を数える（混在会計のスライス重複を除く）。
  const filteredTransactionCount = useMemo(() => {
    const ids = new Set();
    filteredTransactions.forEach((slice, index) => ids.add(slice?.id ?? slice?.transactionId ?? index));
    return ids.size;
  }, [filteredTransactions]);


  const dateKey = useMemo(() => formatDailyClosingDateKey(targetDate), [targetDate]);
  // 分析画面と同じ曜日表示（日〜土）。
  const dateWeekLabel = useMemo(
    () => ['日', '月', '火', '水', '木', '金', '土'][new Date(targetDate || new Date()).getDay()],
    [targetDate]
  );
  const todayDateValue = useMemo(() => getJstDateInputValue(), []);
  const targetDateValue = useMemo(() => toDateInputValue(targetDate), [targetDate]);
  const isTargetDateToday = targetDateValue === todayDateValue;

  const shiftDailyClosingDate = (days) => {
    const baseValue = targetDateValue || todayDateValue;
    const baseDate = new Date(`${baseValue}T00:00:00+09:00`);
    if (Number.isNaN(baseDate.getTime())) return;

    baseDate.setDate(baseDate.getDate() + days);
    const nextValue = getJstDateInputValue(baseDate);
    if (nextValue > todayDateValue) return;

    setTargetDate(new Date(`${nextValue}T00:00:00+09:00`));
    setClosingStatus(null);
  };

  const summary = useMemo(
    () => buildDailyClosingSummary(filteredTransactions, periods),
    [filteredTransactions, periods]
  );

  // 締めは「選択中レジ」単位。締めモーダル/レジ別締めデータは選択中レジの取引のみで集計する。
  const registerTransactions = useMemo(
    () => transactions.filter((transaction) => String(transaction.registerId || '') === String(selectedRegister?.id || '')),
    [transactions, selectedRegister]
  );
  const registerSummary = useMemo(
    () => buildDailyClosingSummary(registerTransactions, periods),
    [registerTransactions, periods]
  );
  // 既存の日付単位の締め(分析互換)は全日集計で保持する。
  const fullDaySummary = useMemo(
    () => buildDailyClosingSummary(transactions, periods),
    [transactions, periods]
  );

  // レジ別締め状況を読み込む（dailyClosings/{date}/registers/{registerId}）。
  useEffect(() => {
    if (!storeId || !dateKey) {
      setRegisterClosedMap({});
      setRegisterDiffMap({});
      setSelectedRegisterClosing(null);
      return undefined;
    }
    let active = true;
    (async () => {
      try {
        const snap = await getDocs(collection(db, 'stores', storeId, 'dailyClosings', dateKey, 'registers'));
        if (!active) return;
        const map = {};
        const diffMap = {};
        const rid = String(selectedRegister?.id || '');
        let selected = null;
        snap.forEach((docSnap) => {
          const data = docSnap.data() || {};
          if (data.status === 'closed') {
            map[docSnap.id] = true;
            diffMap[docSnap.id] = closingHasDifference(data);
          }
          if (rid && docSnap.id === rid) selected = { id: docSnap.id, ...data };
        });
        setRegisterClosedMap(map);
        setRegisterDiffMap(diffMap);
        setSelectedRegisterClosing(selected);
      } catch (error) {
        console.error('Failed to load register closings:', error);
        if (active) { setRegisterClosedMap({}); setRegisterDiffMap({}); setSelectedRegisterClosing(null); }
      }
    })();
    return () => { active = false; };
  }, [storeId, dateKey, selectedRegister?.id, closingReloadKey]);

  useEffect(() => {
    if (!storeId || !dateKey) {
      setClosedDailyData(null);
      setClosingStatus(null);
      return undefined;
    }

    let isMounted = true;

    const loadClosedDaily = async () => {
      setIsLoadingClosedDaily(true);

      try {
        const closingRef = doc(db, 'stores', storeId, 'dailyClosings', dateKey);
        const closingSnapshot = await getDoc(closingRef);

        if (!isMounted) return;

        if (closingSnapshot.exists() && closingSnapshot.data()?.status === 'closed') {
          setClosedDailyData({
            id: closingSnapshot.id,
            ...closingSnapshot.data()
          });
          setClosingStatus('closed');
        } else {
          setClosedDailyData(null);
          setClosingStatus(null);
        }
      } catch (error) {
        console.error('Failed to load daily closing:', error);
        if (isMounted) {
          setClosedDailyData(null);
          setClosingStatus(null);
        }
      } finally {
        if (isMounted) {
          setIsLoadingClosedDaily(false);
        }
      }
    };

    loadClosedDaily();

    return () => {
      isMounted = false;
    };
  }, [storeId, dateKey]);

  const averageSpendPerCustomerTaxIncluded = Number(summary?.customerCount || 0) > 0
    ? Math.round(Number(summary?.totalSales || 0) / Number(summary?.customerCount || 0))
    : 0;

  const averageSpendPerCustomerTaxExcluded = Number(summary?.customerCount || 0) > 0
    ? Math.round(Number(summary?.totalSalesTaxExcluded || 0) / Number(summary?.customerCount || 0))
    : 0;

  const isTaxExcludedMain = amountDisplayMode === 'tax_excluded';
  const amountDisplayLabel = isTaxExcludedMain ? '税抜' : '税込';

  const updateAmountDisplayMode = (nextMode) => {
    const normalizedMode = nextMode === 'tax_excluded' ? 'tax_excluded' : 'tax_included';
    setAmountDisplayMode(normalizedMode);

    try {
      window.localStorage.setItem(AMOUNT_DISPLAY_STORAGE_KEY, normalizedMode);
    } catch {
      // localStorage が使えない環境では、その画面内だけの切り替えにする。
    }
  };

  const resolveMainAmount = (taxIncludedAmount, taxExcludedAmount) => (
    isTaxExcludedMain ? taxExcludedAmount : taxIncludedAmount
  );

  const resolveSubAmount = (taxIncludedAmount, taxExcludedAmount) => (
    isTaxExcludedMain
      ? `税込 ${formatCurrency(taxIncludedAmount)}`
      : `税抜 ${formatCurrency(taxExcludedAmount)}`
  );

  const averageSpendPerCustomer = resolveMainAmount(
    averageSpendPerCustomerTaxIncluded,
    averageSpendPerCustomerTaxExcluded
  );

  const paymentBreakdown = buildPaymentBreakdown(summary);

  const taxBreakdownList = Array.isArray(summary?.taxBreakdownList)
    ? summary.taxBreakdownList
    : [];

  // LINE ポイント(crm_points)は枚数で数えるクーポンではないので、下の内訳(○枚)からは外し、
  // 「LINE ポイント利用」として pt・金額で別に出す。合計(売上値引合計/販促費合計)には含まれたまま。
  const discountList = (Array.isArray(summary?.discountList) ? summary.discountList : [])
    .filter((entry) => entry?.id !== LINE_POINT_ITEM_ID);

  const promoExpenseList = (Array.isArray(summary?.promoExpenseList) ? summary.promoExpenseList : [])
    .filter((entry) => entry?.id !== LINE_POINT_ITEM_ID);

  const linePoints = summary?.linePoints || null;
  const hasLinePoints = Number(linePoints?.count || 0) > 0;
  const linePointCategoryLabel = (() => {
    const byCategory = linePoints?.amountByCategory || {};
    const sales = Number(byCategory.sales_discount || 0);
    const promo = Number(byCategory.promo_expense || 0);
    if (sales > 0 && promo > 0) return '売上値引・販促費に含む';
    return promo > 0 ? '販促費に含む' : '売上値引に含む';
  })();

  const voucherList = Array.isArray(summary?.voucherList)
    ? summary.voucherList
    : [];

  const timeSlotList = Array.isArray(summary?.timeSlotList)
    ? summary.timeSlotList
    : [];
  // イベント入金のカテゴリー別内訳（売上は入金した日に計上）。
  const eventList = Array.isArray(summary?.eventList)
    ? summary.eventList
    : [];
  // POS系部門の表示では時間帯別売上を出さない。
  // POS系部門の表示では時間帯別売上を出さない（全体表示=allでは出す）。
  const showTimeSlot = !(selectedDepartment && selectedDepartment.registerMode === 'pos');
  // 自部門を表示している時だけ締め処理を許可（他部門/全体では非表示）。
  const isOwnDepartmentView = selectedDepartmentId === (activeDepartment?.id || '');

  // 物販(POS系部門)選択時は売上合計カード等のアクセントを青に、それ以外はオレンジに。
  const accentPos = Boolean(selectedDepartment && selectedDepartment.registerMode === 'pos');
  const salesCardBg = accentPos ? 'bg-ui-50' : 'bg-ui-50';
  const salesCardLabel = accentPos ? 'text-ui' : 'text-ui';
  const salesToggleActive = accentPos ? 'bg-ui text-white' : 'bg-gray-900 text-white';
  const salesToggleIdle = accentPos ? 'text-ui' : 'text-ui';
  const salesSubText = accentPos ? 'text-ui/80' : 'text-ui/80';
  const salesDivider = accentPos ? 'text-gray-300' : 'text-gray-300';
  const salesBorder = accentPos ? 'border-ui-100/60' : 'border-ui-100/60';

  const categoryList = Array.isArray(summary?.categoryList)
    ? summary.categoryList
    : [];

  // 売り場別売上(POS物販)。表示中の取引から、売り場→カテゴリーグループ内訳で集計。
  const salesAreaList = useMemo(
    () => buildSalesAreaSales(filteredTransactions, resolveItemSalesArea),
    [filteredTransactions, resolveItemSalesArea]
  );

  // 売り場別の合計。値引き後(net)は売上合計と同じ考え方(売上値引を引き、販促費は含む)。
  const salesAreaTotals = useMemo(() => ({
    total: salesAreaList.reduce((sum, area) => sum + Number(area.total || 0), 0),
    netTotal: Math.round(salesAreaList.reduce((sum, area) => sum + Number(area.netTotal ?? area.total ?? 0), 0)),
    // 販促費(経理は売上訂正で計上)の売り場別合計と、売り場の無い商品(飲食メニュー等)に割り振られた分。
    // 売り場別＋売り場なし＝日計の販促費。
    promoExpense: salesAreaList.reduce((sum, area) => sum + Number(area.promoExpense || 0), 0),
    unassignedPromoExpense: sumUnassignedPromoExpense(filteredTransactions, resolveItemSalesArea)
  }), [salesAreaList, filteredTransactions, resolveItemSalesArea]);

  const departmentList = Array.isArray(summary?.departmentList)
    ? summary.departmentList
    : [];

  const isClosed = closingStatus === 'closed' || closedDailyData?.status === 'closed';
  // 自レジが締め済みか（締め処理ボタンの状態に使用）。
  const isOwnClosed = Boolean(activeRegister?.id && registerClosedMap[activeRegister.id]);
  // 選択中レジが締め済みか（印刷ボタンの表示に使用）。
  const isSelectedClosed = Boolean(selectedRegister?.id && registerClosedMap[selectedRegister.id]);

  // 最上部インジケーター: 選択中レジの売上合計＋支払/区分別内訳と締め差額。
  // 実査差額があるのは現金/カード/QRのみ。値引き/販促費/売掛は金額のみ表示。
  // difference が null = 実査なし（その項目は「—」表示）。0=差額なし、それ以外=差額あり。
  // 期間集計では締めの実査が無いので、差額は出さない。
  const viewRegisterClosing = isRangeMode ? null : selectedRegisterClosing;
  const selectedCashCheck = viewRegisterClosing?.cashCheck || null;
  const selectedExternalCheck = viewRegisterClosing?.externalPaymentCheck || null;
  const selectedCouponCheck = viewRegisterClosing?.couponCheck || null;
  const cashDifference = selectedCashCheck ? Number(selectedCashCheck.difference || 0) : null;
  const cardDifference = selectedExternalCheck ? Number(selectedExternalCheck.cardDifference || 0) : null;
  const qrDifference = selectedExternalCheck ? Number(selectedExternalCheck.qrDifference || 0) : null;
  // クーポン確認の差額は値引き/販促費/売掛(金券)をまとめた値。区分別には割れないため全体バッジにのみ反映する。
  const couponDifference = selectedCouponCheck ? Number(selectedCouponCheck.difference || 0) : null;
  // 現金/カード/QR は締めモーダルで常に確認するため常時表示。
  // 値引き/販促費/売掛 はモーダルと同じく「利用があるとき(金額>0)のみ」表示する。
  const registerIndicatorItems = [
    { key: 'cash', label: '現金', amount: Number(registerSummary?.cashSales || 0), difference: cashDifference, always: true },
    { key: 'card', label: 'カード', amount: Number(registerSummary?.cardSales || 0), difference: cardDifference, always: true },
    { key: 'qr', label: 'QR', amount: Number(registerSummary?.qrSales || 0), difference: qrDifference, always: true },
    { key: 'discount', label: '値引き', amount: Number(registerSummary?.discountTotal || 0), difference: null, always: false },
    // promo_expense カテゴリの合計(スタンプカード値引き＋社割など)。個別内訳は下の販促費リストで確認。
    { key: 'stamp', label: '販促費', amount: Number(registerSummary?.promoExpenseTotal || 0), difference: null, always: false },
    { key: 'voucher', label: '売掛', amount: Number(registerSummary?.voucherTotal || 0), difference: null, always: false }
  ].filter((item) => item.always || item.amount !== 0);
  const registerSalesTotal = Number(registerSummary?.totalSales || 0);
  const hasAnyRegisterDifference = [cashDifference, cardDifference, qrDifference, couponDifference]
    .some((difference) => difference !== null && difference !== 0);
  // 同一部門の他レジ（自レジ以外）。締めツールバーで左側にボタン表示する。
  const otherDepartmentRegisters = departmentRegisters.filter((register) => register.id !== activeRegister?.id);

  const handleDateInputChange = (event) => {
    if (!setTargetDate) return;

    const nextDate = createDateFromInputValue(event.target.value);
    setTargetDate(nextDate);
    setClosingStatus(null);
  };

  const openDatePicker = () => setDatePickerOpen(true);

  // 印刷は「選択中レジ」の締め内容を出力する（サマリ・各内訳・金種/カード/QR/クーポン実績）。
  const handlePrint = () => {
    printDailyClosingReceipt({
      dateKey: isRangeMode ? `${toDateInputValue(appliedRange.start)}〜${toDateInputValue(appliedRange.end)}` : dateKey,
      summary: registerSummary,
      paymentMethodList: Array.isArray(registerSummary?.paymentMethodList) ? registerSummary.paymentMethodList : [],
      taxBreakdownList: Array.isArray(registerSummary?.taxBreakdownList) ? registerSummary.taxBreakdownList : [],
      discountList: Array.isArray(registerSummary?.discountList) ? registerSummary.discountList : [],
      promoExpenseList: Array.isArray(registerSummary?.promoExpenseList) ? registerSummary.promoExpenseList : [],
      voucherList: Array.isArray(registerSummary?.voucherList) ? registerSummary.voucherList : [],
      timeSlotList: Array.isArray(registerSummary?.timeSlotList) ? registerSummary.timeSlotList : [],
      categoryList: Array.isArray(registerSummary?.categoryList) ? registerSummary.categoryList : [],
      departmentList: Array.isArray(registerSummary?.departmentList) ? registerSummary.departmentList : [],
      // 期間集計には締めの実査（金種・差額）が無いので載せない。
      closedDailyData: isRangeMode ? null : selectedRegisterClosing,
      registerName: selectedRegister?.name || '',
      settings
    });
  };


const handleSaveChangeFundAmount = async (nextAmount) => {
  if (!storeId) return;

  const registerId = String(activeRegister?.id || '');
  if (!registerId) {
    window.alert('使用レジが未設定のため釣り銭準備金を保存できません。基本設定でレジを選択してください。');
    return;
  }

  const normalizedAmount = Math.max(Math.round(Number(nextAmount) || 0), 0);
  const settingsRef = doc(db, 'stores', storeId, 'settings', 'dailyClosing');

  // レジ単位で保存。merge により他レジの値(changeFundByRegister の他キー)は保持される。
  await setDoc(settingsRef, {
    changeFundByRegister: { [registerId]: normalizedAmount },
    updatedAt: serverTimestamp()
  }, { merge: true });

  setChangeFundAmount(normalizedAmount);
};

// レジボタンのクリック: 表示対象レジを切り替えて締め内容モーダルを開く。
// 自レジ=締め実行可、他レジ=閲覧のみ（モーダルは readOnly={!isSelectedOwnRegister} で制御）。
const openRegisterDetail = (register) => {
  // 売上0のレジでも締め状況を記録できるよう、件数では無効化しない。
  if (!storeId || isClosing || loading) return;
  if (register?.id) setSelectedRegisterId(register.id);
  // 期間集計ではレジを切り替えるだけ（締めは1日の日計で行う）。
  if (isRangeMode) return;
  setIsCheckModalOpen(true);
};

const buildClosingPayload = (sum, txns, closingCheck = {}) => ({
  dateKey,
  targetDate: new Date(targetDate || new Date()),
  status: 'closed',

  transactionIds: txns.map((transaction) => transaction.id),
  transactionCount: Number(sum?.transactionCount || 0),
  customerCount: Number(sum?.customerCount || 0),
  itemCount: Number(sum?.itemCount || 0),

  totalSales: Number(sum?.totalSales || 0),

  cashSales: Number(sum?.cashSales || 0),
  cardSales: Number(sum?.cardSales || 0),
  qrSales: Number(sum?.qrSales || 0),
  otherSales: Number(sum?.otherSales || 0),

  discountTotal: Number(sum?.discountTotal || 0),
  promoExpenseTotal: Number(sum?.promoExpenseTotal || 0),
  voucherTotal: Number(sum?.voucherTotal || 0),
  discountCount: Number(sum?.discountCount || 0),
  promoExpenseCount: Number(sum?.promoExpenseCount || 0),
  voucherCount: Number(sum?.voucherCount || 0),
  settlementAdjustmentTotal: Number(sum?.settlementAdjustmentTotal || 0),

  paymentMethods: Array.isArray(sum?.paymentMethodList) ? sum.paymentMethodList : [],
  departments: Array.isArray(sum?.departmentList) ? sum.departmentList : [],
  taxBreakdown: Array.isArray(sum?.taxBreakdownList) ? sum.taxBreakdownList : [],
  discounts: Array.isArray(sum?.discountList) ? sum.discountList : [],
  promoExpenses: Array.isArray(sum?.promoExpenseList) ? sum.promoExpenseList : [],
  vouchers: Array.isArray(sum?.voucherList) ? sum.voucherList : [],
  linePoints: sum?.linePoints || null,
  timeSlots: Array.isArray(sum?.timeSlotList) ? sum.timeSlotList : [],
  events: Array.isArray(sum?.eventList) ? sum.eventList : [],
  categories: Array.isArray(sum?.categoryList) ? sum.categoryList : [],

  cashCheck: closingCheck.cashCheck || null,
  couponCheck: closingCheck.couponCheck || null,
  externalPaymentCheck: closingCheck.externalPaymentCheck || null,
  changeFundAmount: Number(changeFundAmount || 0)
});

const handleCloseDay = async (closingCheck = {}) => {
  if (!storeId || isClosing) return;
  // 締め実行・修正は自レジのみ（他レジ閲覧中は実行不可）。
  if (!isSelectedOwnRegister) {
    window.alert('他のレジの締め処理はこの端末からは実行できません。各レジの端末で締めてください。');
    return;
  }
  const registerId = String(activeRegister?.id || '');
  if (!registerId) {
    window.alert('使用レジが未設定です。基本設定でレジを選択してください。');
    return;
  }

  setIsClosing(true);

  try {
    // レジ単位の締め: dailyClosings/{date}/registers/{registerId}
    const registerClosingRef = doc(db, 'stores', storeId, 'dailyClosings', dateKey, 'registers', registerId);
    const registerSnap = await getDoc(registerClosingRef);
    if (registerSnap.exists() && registerSnap.data()?.status === 'closed') {
      const overwrite = await appConfirm(`${activeRegister?.name || 'このレジ'} の締めデータは既にあります。上書きしますか？`, { okLabel: '上書きする', tone: 'danger' });
      if (!overwrite) {
        setIsClosing(false);
        return;
      }
    }

    const registerPayload = {
      ...buildClosingPayload(registerSummary, registerTransactions, closingCheck),
      registerId,
      registerName: activeRegister?.name || registerId,
      departmentId: activeDepartment?.id || '',
      departmentName: activeDepartment?.name || ''
    };
    await setDoc(registerClosingRef, {
      ...registerPayload,
      closedAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });

    // 当日(取引のある)全レジが締め済みかを判定する。
    // 1レジ締めただけで店全体(per-date doc)を closed にすると、未締めレジが残っていても
    // 「締め済みの日」と誤認され分析(useWeeklyTrendBaseDate 等)に影響するため、
    // per-date doc の status='closed' は「全レジ締め完了時のみ」立てる。
    const registersSnap = await getDocs(collection(db, 'stores', storeId, 'dailyClosings', dateKey, 'registers'));
    const closedRegisterIds = new Set();
    registersSnap.forEach((snap) => {
      if (snap.data()?.status === 'closed') closedRegisterIds.add(snap.id);
    });
    closedRegisterIds.add(registerId); // 直前に書いた自レジを確実に含める(読み取り遅延対策)

    // registerId を持つ取引のあるレジが全部締め済みか。registerId 無しの旧取引は対象外。
    const transactingRegisterIds = new Set(
      transactions.map((transaction) => String(transaction.registerId || '')).filter(Boolean)
    );
    const allRegistersClosed = Array.from(transactingRegisterIds).every((rid) => closedRegisterIds.has(rid));
    const legacyStatus = allRegistersClosed ? 'closed' : 'partial';

    // 既存の日付単位(全日集計・分析互換)も更新。status は全レジ締め完了時のみ closed。
    const legacyPayload = {
      ...buildClosingPayload(fullDaySummary, transactions, closingCheck),
      status: legacyStatus
    };
    await setDoc(doc(db, 'stores', storeId, 'dailyClosings', dateKey), {
      ...legacyPayload,
      closedAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });

    setClosedDailyData(legacyStatus === 'closed' ? legacyPayload : null);
    setClosingStatus(legacyStatus === 'closed' ? 'closed' : null);
    setRegisterClosedMap((prev) => ({ ...prev, [registerId]: true }));
    setRegisterDiffMap((prev) => ({ ...prev, [registerId]: closingHasDifference(registerPayload) }));
    setClosingReloadKey((key) => key + 1);
    setIsCheckModalOpen(false);
  } catch (error) {
    console.error('Daily closing failed:', error);
    window.alert(error.message || '締め処理に失敗しました。');
  } finally {
    setIsClosing(false);
  }
};

  return (
    <div className="mt-2 rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">

        {/* 日付（対象日）。レジ集計・締め・部門集計すべてに適用されるため、枠外・上に独立表示。 */}
        <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
          {/* 1日の日計 / 任意の期間の集計 の切り替え（丸ボタン、選択中=スチールブルー） */}
          <div className="mr-auto flex items-center gap-2" role="group" aria-label="集計の単位">
            {[
              { key: 'day', label: '1日' },
              { key: 'range', label: '期間' }
            ].map((option) => (
              <button
                key={option.key}
                type="button"
                onClick={() => switchViewMode(option.key)}
                aria-pressed={viewMode === option.key}
                className={`h-11 rounded-full px-5 text-sm font-black shadow-sm transition-colors ${
                  viewMode === option.key
                    ? 'bg-ui text-white'
                    : 'bg-white text-gray-600 ring-1 ring-gray-100 hover:bg-ui-50 hover:text-ui'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>

          {isRangeMode ? (
            <CustomRangePicker
              startDate={rangeDraft.start}
              endDate={rangeDraft.end}
              onChange={handleRangeChange}
              isWeekMode={false}
            />
          ) : (
          <>
          <button
            type="button"
            onClick={() => shiftDailyClosingDate(-1)}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-gray-600 shadow-sm ring-1 ring-gray-100 transition-colors hover:bg-ui-50 hover:text-ui"
            aria-label="前の日"
          >
            <ChevronLeft size={20} strokeWidth={3} />
          </button>

          {/* カレンダーはこの箱を基準に開く(relative が無いと画面外に出て見えなかった)。右端寄せ。 */}
          <div className="relative [&>.ak-picker]:left-auto [&>.ak-picker]:right-0">
            <button
              type="button"
              onClick={openDatePicker}
              className="min-w-[180px] rounded-full bg-white px-6 py-3 text-center text-sm font-black text-gray-900 shadow-sm ring-1 ring-gray-100 transition-colors hover:bg-ui-50 hover:text-ui"
            >
              {dateKey}（{dateWeekLabel}）
            </button>
            {datePickerOpen && (
              <DatePanel
                value={toDateInputValue(targetDate)}
                max={todayDateValue}
                onPick={(value) => handleDateInputChange({ target: { value } })}
                onClose={() => setDatePickerOpen(false)}
                label="日計対象日"
                closeOnOutside
              />
            )}
          </div>

          <button
            type="button"
            onClick={() => shiftDailyClosingDate(1)}
            disabled={isTargetDateToday}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-gray-600 shadow-sm ring-1 ring-gray-100 transition-colors hover:bg-ui-50 hover:text-ui disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="次の日"
          >
            <ChevronRight size={20} strokeWidth={3} />
          </button>

          {/* 今日ボタン（右端）。当日を表示中は強調。物販(POS部門)選択時は青、それ以外はオレンジ。 */}
          <button
            type="button"
            onClick={() => setTargetDate(new Date(`${todayDateValue}T00:00:00+09:00`))}
            className={`rounded-full px-4 py-3 text-sm font-black shadow-sm ring-1 transition-colors ${
              isTargetDateToday
                ? (selectedDepartment?.registerMode === 'pos'
                    ? 'bg-ui text-white ring-ui-100'
                    : 'bg-gray-900 text-white ring-ui-100')
                : (selectedDepartment?.registerMode === 'pos'
                    ? 'bg-white text-gray-600 ring-gray-100 hover:bg-ui-50 hover:text-ui'
                    : 'bg-white text-gray-600 ring-gray-100 hover:bg-ui-50 hover:text-ui')
            }`}
          >
            今日
          </button>
          </>
          )}
        </div>

        {isRangeMode && (
          <div className="mb-4 rounded-2xl bg-gray-50 px-4 py-3 text-sm font-bold text-gray-500">
            <span className="font-black text-gray-900 tabular-nums">{rangeLabel}</span>
            <span className="ml-2 tabular-nums">{rangeDayCount}日間</span>
            <span className="ml-2">の集計です。締め処理と差額の確認は「1日」で行います。</span>
          </div>
        )}

        {/* レジ単位ブロック: 対象レジ(テキスト) + このレジの売上 + 締めボタン を同じ枠に。
            枠色: 未締め=オレンジ / 締め済み差額なし=薄緑 / 締め済み差額あり=薄赤。 */}
        <div
          className={`flex flex-col gap-3 rounded-2xl border p-4 ${
            isRangeMode
              ? 'border-gray-100 bg-gray-50/60'
              : !isSelectedClosed
              ? 'border-ui-100 bg-ui-50/40'
              : hasAnyRegisterDifference
                ? 'border-red-200 bg-red-50/50'
                : 'border-gray-200 bg-gray-100/50'
          }`}
        >
          {/* 対象レジ（部門名＋レジ名のテキスト表示） */}
          <div className="text-sm font-black text-gray-900">
            {activeDepartment?.name ? (
              <span className="text-gray-500">{activeDepartment.name}　</span>
            ) : null}
            {activeRegister?.name || 'レジ'}
          </div>

          {/* このレジの売上（既存レイアウト）。日付は枠外・上に独立表示。 */}
          {/* 売上合計＋差額有無＋区分別（モーダルにある項目のみ） */}
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="mr-1 flex items-center gap-2">
              <div className="flex flex-col leading-tight">
                <span className="text-[10px] font-black text-gray-500">{isRangeMode ? 'このレジの期間の売上' : 'このレジの売上'}</span>
                <span className="text-lg font-black text-gray-900">
                  {formatCurrency(registerSalesTotal)}
                </span>
              </div>
              {isRangeMode ? null : !isSelectedClosed ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-gray-200 px-2.5 py-1 text-[11px] font-black text-gray-500">
                  <LockKeyhole size={12} />
                  未締め
                </span>
              ) : hasAnyRegisterDifference ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2.5 py-1 text-[11px] font-black text-red-600">
                  <AlertTriangle size={12} />
                  差額あり
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-black text-gray-900">
                  <CheckCircle2 size={12} />
                  差額なし
                </span>
              )}
            </div>

            {registerIndicatorItems.map((item) => {
              const hasCheck = item.difference !== null;
              const isMatched = hasCheck && item.difference === 0;
              const isMismatched = hasCheck && item.difference !== 0;
              return (
                <div
                  key={item.key}
                  className={`flex items-center gap-2 rounded-xl px-3 py-1.5 ring-1 ${
                    isMismatched
                      ? 'bg-red-50 ring-red-200'
                      : isMatched
                        ? 'bg-gray-100 ring-gray-200'
                        : 'bg-white ring-gray-100'
                  }`}
                >
                  <div className="flex flex-col leading-tight">
                    <span className="text-[10px] font-black text-gray-500">{item.label}</span>
                    <span className="text-sm font-black text-gray-900">
                      {formatCurrency(item.amount)}
                    </span>
                  </div>
                  {isMismatched ? (
                    <span className="inline-flex items-center gap-0.5 rounded-md bg-red-100 px-1.5 py-0.5 text-[10px] font-black text-red-600">
                      <AlertTriangle size={11} />
                      {item.difference > 0 ? '+' : ''}{formatCurrency(item.difference)}
                    </span>
                  ) : isMatched ? (
                    <span className="inline-flex items-center rounded-md bg-gray-100 px-1 py-0.5 text-gray-900">
                      <CheckCircle2 size={13} />
                    </span>
                  ) : isRangeMode ? null : (
                    <span className="text-[10px] font-black text-gray-300">—</span>
                  )}
                </div>
              );
            })}

            {/* このレジに効いた取消・返品／支払方法訂正(付替え)。ドロワー突合の内訳。 */}
            {(Number(registerSummary?.cancelReturnTotal || 0) !== 0
              || (Array.isArray(registerSummary?.methodAdjustments) && registerSummary.methodAdjustments.length > 0)) && (
              <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] font-black">
                {Number(registerSummary?.cancelReturnTotal || 0) !== 0 && (
                  <span className="text-red-500">取消・返品 {formatCurrency(registerSummary.cancelReturnTotal)}</span>
                )}
                {(Array.isArray(registerSummary?.methodAdjustments) ? registerSummary.methodAdjustments : []).map((adj, i) => {
                  const ml = (m) => (m === 'cash' ? '現金' : m === 'card' ? 'カード' : m === 'qr' ? 'QR' : m || '—');
                  const md = String(adj.originalBusinessDate || '').split('-');
                  const dateLabel = md.length === 3 ? `${Number(md[1])}/${Number(md[2])}分 ` : '';
                  return (
                    <span key={`radj-${i}`} className="text-ui">
                      付替 {dateLabel}{ml(adj.from)}→{ml(adj.to)} {formatCurrency(adj.amount)}
                    </span>
                  );
                })}
              </div>
            )}
          </div>


          {/* 会計の外でドロワーを開けた記録（手動・現金返金）。店長以上だけ見える。 */}
          {!isRangeMode && (
            <DailyCashDrawerLogs storeId={storeId} dateKey={dateKey} reloadKey={closingReloadKey} />
          )}

          {/* 締めボタン列（枠内下部・区切り線で分離）。並び: 他のレジ → 該当レジ → 印刷。 */}
          {isOwnDepartmentView && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-black/5 pt-3">
              {/* 他のレジ（小・クリックで閲覧表示） */}
              {otherDepartmentRegisters.map((register) => {
                const closed = Boolean(registerClosedMap[register.id]);
                const hasDifference = Boolean(registerDiffMap[register.id]);
                const isSelected = selectedRegister?.id === register.id;
                return (
                  <button
                    key={register.id}
                    type="button"
                    onClick={() => openRegisterDetail(register)}
                    disabled={loading || isClosing}
                    className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-black shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                      isRangeMode
                        ? registerButtonColorClass({ closed: false, hasDifference: false, isSelf: isSelected })
                        : registerButtonColorClass({ closed, hasDifference, isSelf: false })
                    } ${isSelected ? 'ring-2 ring-offset-1 ring-gray-900' : ''}`}
                  >
                    {isRangeMode ? null : closed ? <CheckCircle2 size={14} /> : <LockKeyhole size={14} />}
                    {register.name}{isRangeMode ? '' : closed ? '締め済み' : '未締め'}
                  </button>
                );
              })}

              {/* 該当レジ（大・締め処理／修正） */}
              <button
                type="button"
                onClick={() => openRegisterDetail(activeRegister)}
                disabled={loading || isClosing || isLoadingClosedDaily}
                className={`inline-flex h-11 items-center justify-center gap-2 rounded-xl px-5 text-sm font-black shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                  isRangeMode
                    ? registerButtonColorClass({ closed: false, hasDifference: false, isSelf: isSelectedOwnRegister })
                    : registerButtonColorClass({
                    closed: isOwnClosed,
                    hasDifference: Boolean(activeRegister?.id && registerDiffMap[activeRegister.id]),
                    isSelf: true
                  })
                } ${isSelectedOwnRegister ? 'ring-2 ring-offset-1 ring-gray-900' : ''}`}
              >
                {isRangeMode ? null : isClosing || isLoadingClosedDaily ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : isOwnClosed ? (
                  <CheckCircle2 size={16} />
                ) : (
                  <LockKeyhole size={16} />
                )}
                {activeRegister?.name || 'レジ'}{isRangeMode ? '' : isOwnClosed ? '締め処理済み・修正' : '締め処理'}
              </button>

              {/* 印刷（選択中レジが締め済みのとき） */}
              {(isSelectedClosed || isRangeMode) && (
                <button
                  type="button"
                  onClick={handlePrint}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-full bg-gray-900 px-4 text-sm font-black text-white shadow-sm transition-colors hover:bg-black"
                >
                  <Printer size={17} strokeWidth={2.7} />
                  印刷
                </button>
              )}
            </div>
          )}
        </div>

        {/* 集計(部門)セレクター: 集計(テキスト) + 部門ボタン + 表示中件数。 */}
        <div className="mb-5 mt-4 flex flex-wrap items-center gap-2 rounded-2xl border border-gray-200 bg-white/80 p-3">
          {/* 集計（テキスト表示） */}
          <span className="mr-1 text-sm font-black text-gray-500">集計</span>

          {/* 部門ボタン（配置・名称は固定。自部門は大きく、その他は小さく。選択中は黒） */}
          {departmentOptions.map((dept) => {
            const isSelected = selectedDepartmentId === dept.id;
            const isOwn = dept.id === activeDepartment?.id;
            return (
              <button
                key={dept.id}
                type="button"
                onClick={() => setSelectedDepartmentId(dept.id)}
                className={`rounded-xl font-black transition ${
                  isOwn ? 'px-5 py-2.5 text-sm' : 'px-3 py-2 text-xs'
                } ${
                  isSelected
                    ? (dept.registerMode === 'pos'
                        ? 'bg-ui text-white shadow-sm'
                        : 'bg-gray-900 text-white shadow-sm')
                    : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                }`}
              >
                {dept.name}
              </button>
            );
          })}

          {/* 全体（小さくグレー、選択中は黒） */}
          <button
            type="button"
            onClick={() => setSelectedDepartmentId('all')}
            className={`rounded-xl px-3 py-2 text-xs font-black transition ${
              selectedDepartmentId === 'all'
                ? 'bg-gray-900 text-white shadow-sm'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
            }`}
          >
            全体
          </button>

          <div className="ml-auto rounded-xl bg-gray-50 px-3 py-2 text-xs font-bold text-gray-500">
            表示中: {filteredTransactionCount}件 / 全{transactions.length}件
          </div>

          {/* 自部門に戻る（一番右。自部門表示中は非表示） */}
          {!isOwnDepartmentView && (
            <button
              type="button"
              onClick={() => setSelectedDepartmentId(activeDepartment?.id || 'all')}
              className="rounded-xl bg-ui-50 px-3 py-2 text-xs font-black text-ui transition hover:bg-ui-50"
            >
              自部門に戻る
            </button>
          )}
        </div>


      {loading ? (
        <div className="flex h-40 items-center justify-center text-sm font-bold text-gray-500">
          <Loader2 size={18} className="mr-2 animate-spin" />
          読み込み中
        </div>
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-5">
            <div className={`rounded-2xl p-4 ${salesCardBg}`}>
              <div className="flex items-center justify-between gap-2">
                <div className={`text-xs font-black ${salesCardLabel}`}>
                  売上合計 {amountDisplayLabel}
                </div>
                <div className="flex rounded-full bg-white p-0.5 text-[10px] font-black shadow-sm">
                  <button
                    type="button"
                    onClick={() => updateAmountDisplayMode('tax_excluded')}
                    className={`rounded-full px-2 py-1 transition-colors ${
                      isTaxExcludedMain ? salesToggleActive : salesToggleIdle
                    }`}
                  >
                    税抜
                  </button>
                  <button
                    type="button"
                    onClick={() => updateAmountDisplayMode('tax_included')}
                    className={`rounded-full px-2 py-1 transition-colors ${
                      !isTaxExcludedMain ? salesToggleActive : salesToggleIdle
                    }`}
                  >
                    税込
                  </button>
                </div>
              </div>
              <div className="mt-2 text-2xl font-black text-gray-900">
                {formatCurrency(resolveMainAmount(summary?.totalSales, summary?.totalSalesTaxExcluded))}
              </div>
              <div className={`mt-1 text-[11px] font-bold ${salesSubText}`}>
                {resolveSubAmount(summary?.totalSales, summary?.totalSalesTaxExcluded)}
                <span className={`mx-1 ${salesDivider}`}>/</span>
                内税 {formatCurrency(summary?.totalTaxAmount)}
              </div>
              {Number(summary?.cancelReturnTotal || 0) !== 0 && (
                <div className={`mt-1 border-t pt-1 text-[11px] font-black text-red-500 ${salesBorder}`}>
                  取消・返品 {formatCurrency(summary?.cancelReturnTotal)}
                  <span className={`mx-1 ${salesDivider}`}>/</span>
                  <span className="text-gray-600">純売上 {formatCurrency(Number(summary?.totalSales || 0) + Number(summary?.cancelReturnTotal || 0))}</span>
                </div>
              )}
              {Array.isArray(summary?.methodAdjustments) && summary.methodAdjustments.length > 0 && (
                <div className="mt-1 border-t border-ui-100/60 pt-1 text-[11px] font-black text-ui">
                  <div className="mb-0.5">支払方法訂正（付替え）</div>
                  {summary.methodAdjustments.map((adj, i) => {
                    const ml = (m) => (m === 'cash' ? '現金' : m === 'card' ? 'カード' : m === 'qr' ? 'QR' : m || '—');
                    const md = String(adj.originalBusinessDate || '').split('-');
                    const dateLabel = md.length === 3 ? `${Number(md[1])}/${Number(md[2])}分 ` : '';
                    return (
                      <div key={`madj-${i}`} className="font-bold text-ui">
                        {dateLabel}{ml(adj.from)}→{ml(adj.to)} {formatCurrency(adj.amount)}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-2xl bg-gray-50 p-4">
              <div className="flex items-center gap-1 text-xs font-black text-gray-500">
                <Users size={14} />
                来客数
              </div>
              <div className="mt-2 text-2xl font-black text-gray-900">
                {Number(summary?.customerCount || 0)}
              </div>
            </div>

            <div className="rounded-2xl bg-gray-50 p-4">
              <div className="text-xs font-black text-gray-500">客単価 {amountDisplayLabel}</div>
              <div className="mt-2 text-2xl font-black text-gray-900">
                {formatCurrency(averageSpendPerCustomer)}
              </div>
              <div className="mt-1 text-[11px] font-bold text-gray-500">
                {resolveSubAmount(averageSpendPerCustomerTaxIncluded, averageSpendPerCustomerTaxExcluded)}
              </div>
            </div>

            <div className="rounded-2xl bg-gray-50 p-4">
              <div className="text-xs font-black text-gray-500">会計件数</div>
              <div className="mt-2 text-2xl font-black text-gray-900">
                {Number(summary?.transactionCount || 0)}
              </div>
            </div>

            <div className="rounded-2xl bg-gray-50 p-4">
              <div className="text-xs font-black text-gray-500">販売点数</div>
              <div className="mt-2 text-2xl font-black text-gray-900">
                {Number(summary?.itemCount || 0)}
              </div>
            </div>



          </div>

          <div className="mt-6 rounded-2xl border border-gray-200 bg-gray-100/40 p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-black text-gray-900">
                粗利・原価
              </div>
              <div className="rounded-full bg-white px-3 py-1 text-[11px] font-black text-gray-900 shadow-sm">
                原価登録済み {Number(summary?.costConfiguredItemCount || 0)}点
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-4">
              <div className="rounded-2xl bg-white p-4 shadow-sm">
                <div className="text-xs font-black text-gray-900">原価設定済み売上 税抜</div>
                <div className="mt-2 text-2xl font-black text-gray-900">
                  {formatCurrency(summary?.costConfiguredSalesTaxExcluded)}
                </div>
                <div className="mt-1 text-[11px] font-bold text-gray-500">
                  税込 {formatCurrency(summary?.costConfiguredSalesTaxIncluded)}
                </div>
              </div>

              <div className="rounded-2xl bg-white p-4 shadow-sm">
                <div className="text-xs font-black text-gray-500">原価 税抜</div>
                <div className="mt-2 text-2xl font-black text-gray-900">
                  {formatCurrency(summary?.costTaxExcludedTotal)}
                </div>
                <div className="mt-1 text-[11px] font-bold text-gray-500">
                  税込 {formatCurrency(summary?.costTaxIncludedTotal)}
                </div>
              </div>

              <div className="rounded-2xl bg-white p-4 shadow-sm">
                <div className="text-xs font-black text-gray-900">粗利 税抜</div>
                <div className="mt-2 text-2xl font-black text-gray-900">
                  {formatCurrency(summary?.grossProfitTaxExcluded)}
                </div>
                <div className="mt-1 text-[11px] font-bold text-gray-500">
                  税込 {formatCurrency(summary?.grossProfitTaxIncluded)}
                </div>
              </div>

              <div className="rounded-2xl bg-white p-4 shadow-sm">
                <div className="text-xs font-black text-gray-500">粗利率</div>
                <div className="mt-2 text-2xl font-black text-gray-900">
                  {summary?.grossProfitRate === null || summary?.grossProfitRate === undefined
                    ? '-'
                    : `${Number(summary.grossProfitRate || 0).toFixed(1)}%`}
                </div>
              </div>
            </div>

            {Number(summary?.costMissingItemCount || 0) > 0 && (
              <div className="mt-4 rounded-2xl border-2 border-amber-200 bg-amber-50 p-4">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-black text-amber-800">
                    原価未設定の商品があります
                  </div>
                  <div className="rounded-full bg-white px-3 py-1 text-[11px] font-black text-amber-700 shadow-sm">
                    未設定 {Number(summary?.costMissingItemCount || 0)}点
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-3">
                  <div className="rounded-xl bg-white px-4 py-3">
                    <div className="text-[11px] font-black text-amber-500">原価未設定売上 税抜</div>
                    <div className="mt-1 text-lg font-black text-gray-900">
                      {formatCurrency(summary?.costMissingSalesTaxExcluded)}
                    </div>
                    <div className="mt-1 text-[11px] font-bold text-gray-500">
                      税込 {formatCurrency(summary?.costMissingSalesTaxIncluded)}
                    </div>
                  </div>

                  <div className="rounded-xl bg-white px-4 py-3">
                    <div className="text-[11px] font-black text-amber-500">未設定売上比率</div>
                    <div className="mt-1 text-lg font-black text-gray-900">
                      {Number(summary?.costMissingSalesRate || 0).toFixed(1)}%
                    </div>
                  </div>

                  <div className="rounded-xl bg-white px-4 py-3">
                    <div className="text-[11px] font-black text-amber-500">入力推奨</div>
                    <div className="mt-1 text-sm font-black leading-relaxed text-amber-800">
                      正確な粗利を見るために、商品の原価か掛け率を入れてください。
                    </div>
                  </div>
                </div>

                {Array.isArray(summary?.costMissingAreaList) && summary.costMissingAreaList.length > 0 && (
                  <div className="mt-3 rounded-xl bg-white px-4 py-3">
                    <div className="text-[11px] font-black text-amber-500">原価が無かった売り場</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {summary.costMissingAreaList.map((area) => (
                        <span
                          key={area.name}
                          className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-black text-amber-800"
                        >
                          {area.name}（{Number(area.quantity || 0)}点・{formatCurrency(area.salesTaxExcluded)}）
                        </span>
                      ))}
                    </div>
                    <p className="mt-2 text-[11px] font-bold leading-relaxed text-gray-500">
                      設定 → 商品管理 → 売場 で売場の原価率（掛け率）を入れると、商品・ブランド・仕入先に掛け率が無い商品もこれからの会計で原価が出ます（過去の会計は変わりません）。
                    </p>
                  </div>
                )}
              </div>
            )}

            {Number(summary?.estimatedCostItemCount || 0) > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ui-100 bg-ui-50 px-4 py-2.5">
                <div className="text-xs font-bold text-ui">
                  この粗利には、売り場原価率/掛け率で推計した粗利を含みます
                  <span className="ml-1 font-black text-ui">（{Number(summary?.estimatedCostItemCount || 0)}点 / 売上 {formatCurrency(summary?.estimatedCostSalesTaxExcluded)}）</span>
                </div>
                <div className="text-sm font-black text-ui">
                  推計粗利 {formatCurrency(Number(summary?.estimatedCostSalesTaxExcluded || 0) - Number(summary?.estimatedCostTaxExcluded || 0))}
                </div>
              </div>
            )}
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-gray-100 p-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
                <ReceiptText size={16} />
                支払い方法別
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込（受領額）</span>
              </div>

              <div className="space-y-2">
                {paymentBreakdown.rows.length === 0 ? (
                  <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500">
                    会計データがありません
                  </div>
                ) : (
                  <>
                    {paymentBreakdown.rows.map((entry) => (
                      <div
                        key={entry.key}
                        className="flex items-center justify-between rounded-xl bg-gray-50 px-4 py-3"
                      >
                        <div>
                          <div className="text-sm font-black text-gray-800">
                            {entry.label}
                            {entry.isSettlement && (
                              <span className="ml-2 text-[10px] font-bold text-gray-500">受け取りなし</span>
                            )}
                          </div>
                          <div className="text-[11px] font-bold text-gray-500">
                            {entry.count}件
                          </div>
                        </div>
                        <div className="text-sm font-black text-gray-900">
                          {formatCurrency(entry.total)}
                        </div>
                      </div>
                    ))}
                    <div className="flex items-center justify-between border-t border-gray-200 px-4 pt-3">
                      <div className="text-sm font-black text-gray-800">合計</div>
                      <div className="text-sm font-black text-gray-900">
                        {formatCurrency(paymentBreakdown.total)}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="rounded-2xl border border-gray-100 p-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
                <BadgeJapaneseYen size={16} />
                税率別売上
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込／税抜内訳</span>
              </div>

              <div className="space-y-2">
                {taxBreakdownList.length === 0 ? (
                  <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500">
                    税率別データがありません
                  </div>
                ) : (
                  taxBreakdownList.map((entry) => (
                    <div
                      key={entry.key}
                      className="rounded-xl bg-gray-50 px-4 py-3"
                    >
                      <div className="flex items-center justify-between">
                        <div className="text-sm font-black text-gray-800">
                          {entry.key === 'reduced'
                            ? '軽減税率'
                            : entry.key === 'standard'
                              ? '標準税率'
                              : '税率未設定'}
                          <span className="ml-2 text-xs font-black text-gray-500">
                            {Number(entry.rate || 0)}%
                          </span>
                        </div>
                        <div className="text-sm font-black text-gray-900">
                          {formatCurrency(entry.sales)}
                        </div>
                      </div>

                      <div className="mt-1 flex items-center justify-between text-[11px] font-bold text-gray-500">
                        <span>税抜対象額</span>
                        <span>{formatCurrency(entry.baseAmount)}</span>
                      </div>

                      <div className="mt-1 flex items-center justify-between text-[11px] font-bold text-gray-500">
                        <span>内消費税</span>
                        <span>{formatCurrency(entry.tax)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-gray-100 p-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
                <TicketPercent size={16} />
                割引/金券
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込</span>
              </div>

              <div className="mb-3 rounded-xl bg-ui-50 px-4 py-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-black text-ui">
                    売上値引合計
                  </div>
                  <div className="text-[11px] font-black text-ui">
                    {Number(summary?.discountCount || 0)}件
                  </div>
                </div>
                <div className="mt-1 text-xl font-black text-gray-900">
                  {formatCurrency(summary?.discountTotal)}
                </div>
              </div>

              <div className="space-y-2">
                {discountList.length === 0 ? (
                  Number(linePoints?.amountByCategory?.sales_discount || 0) > 0 ? null : (
                    <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500">
                      売上値引の利用はありません
                    </div>
                  )
                ) : (
                  discountList.map((discount) => (
                    <div
                      key={discount.id || discount.name}
                      className="flex items-center justify-between rounded-xl bg-gray-50 px-4 py-3"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-black text-gray-800">
                          {discount.name || '値引き'}
                        </div>
                          <div className="text-[11px] font-bold text-gray-500">
                            {Number(discount.quantity || discount.count || 0)}枚
                            <span className="mx-1 text-gray-300">/</span>
                            {Number(discount.count || 0)}会計
                          </div>
                      </div>

                      <div className="ml-3 shrink-0 text-sm font-black text-gray-900">
                        {formatCurrency(discount.amount)}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="mt-4 rounded-xl bg-gray-100 px-4 py-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-black text-gray-900">販促費合計</div>
                  <div className="text-[11px] font-black text-gray-900">
                    {Number(summary?.promoExpenseCount || 0)}件
                  </div>
                </div>
                <div className="mt-1 text-xl font-black text-gray-900">
                  {formatCurrency(summary?.promoExpenseTotal)}
                </div>
              </div>

              <div className="mt-3 space-y-2">
                {promoExpenseList.length === 0 ? (
                  Number(linePoints?.amountByCategory?.promo_expense || 0) > 0 ? null : (
                    <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500">
                      販促費の利用はありません
                    </div>
                  )
                ) : (
                  promoExpenseList.map((entry) => (
                    <div key={entry.id || entry.name} className="flex items-center justify-between rounded-xl bg-gray-100 px-4 py-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-black text-gray-900">{entry.name || '販促費'}</div>
                        <div className="text-[11px] font-bold text-gray-900">
                          {Number(entry.quantity || entry.count || 0)}枚
                          <span className="mx-1 text-gray-300">/</span>
                          {Number(entry.count || 0)}会計
                        </div>
                      </div>
                      <div className="ml-3 shrink-0 text-sm font-black text-gray-900">{formatCurrency(entry.amount)}</div>
                    </div>
                  ))
                )}
              </div>

              {hasLinePoints && (
                <div className="mt-4 rounded-xl border border-gray-200 bg-white px-4 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs font-black text-gray-900">
                      <HandCoins size={14} className="shrink-0" />
                      <span className="truncate">{linePoints.name || 'LINE ポイント'}利用</span>
                    </div>
                    <div className="shrink-0 text-[11px] font-black text-gray-900">
                      {Number(linePoints.count || 0)}会計
                    </div>
                  </div>
                  <div className="mt-1 flex items-baseline justify-between gap-2">
                    <div className="text-xl font-black text-gray-900">
                      {formatCurrency(linePoints.amount)}
                    </div>
                    <div className="text-sm font-black text-gray-900">
                      {Number(linePoints.points || 0).toLocaleString()}pt
                    </div>
                  </div>
                  <div className="mt-1 text-[11px] font-bold text-gray-500">{linePointCategoryLabel}</div>
                </div>
              )}

              <div className="mt-4 rounded-xl bg-ui-50 px-4 py-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-black text-ui">金券/売掛合計</div>
                  <div className="text-[11px] font-black text-ui">
                    {Number(summary?.voucherCount || 0)}件
                  </div>
                </div>
                <div className="mt-1 text-xl font-black text-gray-900">
                  {formatCurrency(summary?.voucherTotal)}
                </div>
              </div>

              <div className="mt-3 space-y-2">
                {voucherList.length === 0 ? (
                  <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500">
                    金券/売掛の利用はありません
                  </div>
                ) : (
                  voucherList.map((entry) => (
                    <div key={entry.id || entry.name} className="flex items-center justify-between rounded-xl bg-ui-50 px-4 py-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-black text-ui">{entry.name || '金券/売掛'}</div>
                        <div className="text-[11px] font-bold text-ui">
                          {Number(entry.quantity || entry.count || 0)}枚
                          <span className="mx-1 text-gray-300">/</span>
                          {Number(entry.count || 0)}会計
                        </div>
                      </div>
                      <div className="ml-3 shrink-0 text-sm font-black text-ui">{formatCurrency(entry.amount)}</div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {showTimeSlot && (
            <div className="rounded-2xl border border-gray-100 p-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
                <Clock3 size={16} />
                時間帯別売上
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込</span>
              </div>

              <div className="space-y-2">
                {timeSlotList.length === 0 ? (
                  <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500">
                    時間帯別データがありません
                  </div>
                ) : (
                  timeSlotList.map((slot) => (
                    <div
                      key={slot.id || slot.name}
                      className="flex items-center justify-between rounded-xl bg-gray-50 px-4 py-3"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-black text-gray-800">
                          {slot.name || '時間帯未設定'}
                        </div>
                        <div className="text-[11px] font-bold text-gray-500">
                          {Number(slot.count || 0)}件
                        </div>
                      </div>
                      <div className="ml-3 shrink-0 text-sm font-black text-gray-900">
                        {formatCurrency(slot.total)}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            )}

            {eventList.length > 0 && (
            <div className="rounded-2xl border border-gray-100 p-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
                <CalendarDays size={16} />
                イベント入金
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込</span>
              </div>
              <div className="space-y-2">
                {eventList.map((entry) => (
                  <div
                    key={entry.key}
                    className="flex items-center justify-between rounded-xl bg-gray-50 px-4 py-3"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-black text-gray-800">{entry.categoryName}</div>
                      <div className="text-[11px] font-bold text-gray-500">
                        {Number(entry.count || 0)}件
                        {Number(entry.groupCount || 0) > 0 ? ` ・ ${Number(entry.groupCount)}組` : ''}
                      </div>
                    </div>
                    <div className="ml-3 shrink-0 text-sm font-black text-gray-900">
                      {formatCurrency(entry.total)}
                    </div>
                  </div>
                ))}
              </div>
              <p className="mt-2 text-[11px] font-bold text-gray-500">来客数・客単価には含めていません。</p>
            </div>
            )}
          </div>

          <div className="mt-6 rounded-2xl border border-gray-100 p-4">
            <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
              部門別売上
              <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込</span>
            </div>

            <div className="grid gap-2 md:grid-cols-2">
              {departmentList.length === 0 ? (
                <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500 md:col-span-2">
                  部門別データがありません
                </div>
              ) : (
                departmentList.map((department) => (
                  <div
                    key={department.id || department.departmentId || department.name}
                    className="flex items-center justify-between rounded-xl bg-gray-50 px-4 py-3"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-black text-gray-800">
                        {department.name || department.departmentName || '部門未設定'}
                      </div>
                      <div className="text-[11px] font-bold text-gray-500">
                        {Number(department.count || 0)}件
                      </div>
                    </div>
                    <div className="ml-3 shrink-0 text-sm font-black text-gray-900">
                      {formatCurrency(department.total)}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="mt-6 rounded-2xl border border-gray-100 p-4">
            <div className="mb-3 flex items-center gap-2 text-sm font-black text-gray-800">
              売り場別売上
              <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">税込・値引き後</span>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              {salesAreaList.length === 0 ? (
                <div className="rounded-xl bg-gray-50 p-4 text-center text-xs font-bold text-gray-500 md:col-span-2">
                  売り場別データがありません
                </div>
              ) : (
                salesAreaList.map((area) => (
                  <div
                    key={area.id || area.name}
                    className="rounded-xl bg-gray-50 p-4"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-black text-gray-800">
                          {area.name || '売り場未設定'}
                        </div>
                        <div className="text-[11px] font-bold text-gray-500">
                          {Number(area.quantity || 0)}点
                        </div>
                      </div>
                      <div className="ml-3 shrink-0 text-right">
                        <div className="text-base font-black text-gray-900">
                          {formatCurrency(Math.round(Number(area.netTotal ?? area.total ?? 0)))}
                        </div>
                        {Math.round(Number(area.netTotal ?? area.total ?? 0)) !== Number(area.total || 0) && (
                          <div className="text-[10px] font-bold text-gray-500">
                            値引き前 {formatCurrency(area.total)}
                          </div>
                        )}
                        {Number(area.promoExpense || 0) !== 0 && (
                          <div className="text-[11px] font-black text-gray-700">
                            うち販促費 {formatCurrency(area.promoExpense)}
                          </div>
                        )}
                      </div>
                    </div>

                    {Array.isArray(area.groupList) && area.groupList.length > 0 && (
                      <div className="mt-3 space-y-1.5 border-t border-gray-200 pt-3">
                        {area.groupList.map((group) => (
                          <div
                            key={group.id || group.name}
                            className="flex items-center justify-between gap-3 pl-2"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-gray-300" />
                              <span className="truncate text-xs font-bold text-gray-600">
                                {group.name || 'グループ未設定'}
                              </span>
                              <span className="shrink-0 text-[10px] font-bold text-gray-500">
                                {Number(group.quantity || 0)}点
                              </span>
                            </div>
                            <span className="shrink-0 text-xs font-black text-gray-700">
                              {formatCurrency(Math.round(Number(group.netTotal ?? group.total ?? 0)))}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {salesAreaList.length > 0 && (
              <div className="mt-3 flex items-center justify-between border-t border-gray-200 px-4 pt-3">
                <div className="text-sm font-black text-gray-800">
                  合計
                  <span className="ml-2 text-[10px] font-bold text-gray-500">
                    値引き前 {formatCurrency(salesAreaTotals.total)}・売上値引 {formatCurrency(salesAreaTotals.total - salesAreaTotals.netTotal)}
                  </span>
                </div>
                <div className="text-sm font-black text-gray-900">
                  {formatCurrency(salesAreaTotals.netTotal)}
                </div>
              </div>
            )}

            {salesAreaList.length > 0 && (salesAreaTotals.promoExpense !== 0 || salesAreaTotals.unassignedPromoExpense !== 0) && (
              <div className="mt-2 space-y-1 px-4">
                <div className="flex items-center justify-between text-xs font-bold text-gray-700">
                  <span>
                    うち販促費（売り場別の合計）
                    <span className="ml-2 text-[10px] text-gray-500">会計全体の販促費は商品の金額比で割り振り</span>
                  </span>
                  <span className="font-black">{formatCurrency(salesAreaTotals.promoExpense)}</span>
                </div>
                {salesAreaTotals.unassignedPromoExpense !== 0 && (
                  <div className="flex items-center justify-between text-xs font-bold text-gray-700">
                    <span>
                      販促費・売り場なし
                      <span className="ml-2 text-[10px] text-gray-500">飲食メニューなど売り場の無い商品の分</span>
                    </span>
                    <span className="font-black">{formatCurrency(salesAreaTotals.unassignedPromoExpense)}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
      <DailyClosingCheckModal
        isOpen={isCheckModalOpen}
        dateKey={dateKey}
        registerName={selectedRegister?.name || ''}
        readOnly={!isSelectedOwnRegister}
        summary={registerSummary}
        discountList={Array.isArray(registerSummary?.discountList) ? registerSummary.discountList : []}
        couponUsageList={registerSummary?.couponUsageList || []}
        changeFundAmount={changeFundAmount}
        closedDailyData={selectedRegisterClosing}
        onSaveChangeFundAmount={handleSaveChangeFundAmount}
        isProcessing={isClosing}
        onClose={() => {
          if (!isClosing) setIsCheckModalOpen(false);
        }}
        onConfirm={handleCloseDay}
      />
    </div>
  );
};

export default DailyClosingPanel;