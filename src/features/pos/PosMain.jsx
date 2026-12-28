import React, { useState, useRef, useEffect, useMemo } from 'react';
import { getTableDisplayName, getTableDisplayLabel } from '../../shared/utils/tableDisplay';
import { addDoc, arrayUnion, collection, doc, getDoc, getDocs, increment, limit, onSnapshot, query, runTransaction, serverTimestamp, updateDoc, where, writeBatch } from 'firebase/firestore';
import { Barcode, ChevronLeft, MoveRight, X, Clock, ShoppingBag, Plus, Minus, Trash2, DollarSign, CreditCard, ScanQrCode, Check, ClipboardList, PauseCircle, RotateCcw, Percent, Star, Search, HandCoins, User } from 'lucide-react';

import { getActiveRegisterContext, getAvailableRegisters, getAvailableDepartments } from './utils/registerContext';
import { db, functionsApi } from '../../shared/api/firebase/client';
import { queryDocsWithRestFallback } from '../../shared/api/firebase/scanQuery';
import { httpsCallable } from 'firebase/functions';
import { normalizeScannedCode } from '../../shared/utils/halfWidth';
import { parseCheckoutBarcodeValue, sessionMatchesCheckoutScan } from '../../shared/utils/checkoutBarcode';
import { useCrmMember } from './hooks/useCrmMember';
import PosMemberSearchModal from './components/PosMemberSearchModal';
import { memberBarStyle, rankTheme } from './utils/rankTheme';
import { useGlobalBarcodeScanner } from '../../shared/hooks/useGlobalBarcodeScanner';
import { attachScanIndex } from '../../shared/api/firebase/scanIndex';
import { useScannerBufferedInput } from '../../shared/hooks/useScannerBufferedInput';

import LoadingSpinner from '../../shared/components/feedback/LoadingSpinner';
import { appConfirm } from '../../shared/components/feedback/AppConfirmDialog';
import FloorMapCanvas from '../../shared/components/floor-map/FloorMapCanvas';
import TableMenuOverrideModal from './components/TableMenuOverrideModal';
import { saveTableMenuOverride } from './services/tableMenuOverrideService';
import {
  useCategoryData,
  useFloorLayout,
  useMenuData,
  usePeriodData,
  useProductMasterData,
  useStoreSettings,
  useDiscountData
} from '../store/hooks';
import {
  normalizeTaxRounding,
  splitTaxIncludedAmount,
  resolveModeTaxSettings,
  computeLineTaxBreakdown
} from '../../shared/utils/tax';
import { useKitchenBoard } from '../kitchen/hooks/useKitchenBoard';
import { useTableMenuOverrides } from './hooks/useTableMenuOverrides';
import PosTransactionHistoryPage from './pages/PosTransactionHistoryPage';
import UncodedSaleModal from './components/UncodedSaleModal';
import PosFavoritesModal from './components/PosFavoritesModal';
import CashDrawerButton from './components/CashDrawerButton';
import EventDepositButton from './components/EventDepositButton';
import {
  isCouponScanCode, computeCouponDiscount, couponReasonMessage, buildCouponDiscountItem,
  mergeCouponIntoDiscount, removeCouponFromDiscount, findCouponItem, couponTransactionField
} from '../../shared/utils/crmCoupon';
import { PosModals } from './PosRegister/components/PosModals';
import { computePaymentSplit, getSplitActionLabel, getSplitMethodLabel } from './utils/paymentSplit';
import { buildRegisterTakeoutKitchenOrder } from './utils/registerTakeoutKitchenOrder';
import { useTerminalCardPayment } from './terminal/useTerminalCardPayment';
import TerminalPaymentModal from './terminal/TerminalPaymentModal';
import { pushInventoryToShopify } from '../store/services/storeDataService';
import { getActiveStocktake, applyStocktakeSaleAdjustment } from '../inventory/services/stocktakeDataService';
import { getAuth } from 'firebase/auth';
import { buildRecheckoutCartItems, buildRecheckoutDiscount, buildRecheckoutPointsItem } from './corrections/recheckoutModel';
import { findGlassesSalesArea } from './utils/glassesSalesArea';
import { publishCustomerDisplayCart } from '../customerDisplay/customerDisplayService';
import { addToCartLines, applyDiscountToCartLines, baseLineId, clearDiscountInCartLines, findPlainLine } from './utils/cartLineSplit';

const TAKEOUT_PAYMENT_METHOD_OPTIONS = [
  {
    // 支払い方法の色【AKUTOブランド基準・例外 10-09】: 押し間違い防止のため 現金=黒/カード=ブルー/QR=パープル(7色のテーマ色)
    id: 'cash',
    label: '現金',
    buttonLabel: '現金で会計する',
    icon: DollarSign,
    activeClassName: 'border-gray-950 bg-gray-950 text-white shadow-md ring-2 ring-gray-200',
    inactiveClassName: 'border-gray-300 bg-white text-gray-950 shadow-sm hover:border-gray-600 hover:bg-gray-50',
    panelClassName: 'border-gray-300 bg-gray-50 text-gray-900',
    panelIconClassName: 'bg-white text-gray-950 shadow-lg shadow-gray-200',
    panelTitleClassName: 'text-gray-950',
    panelTextClassName: 'text-gray-500',
    actionClassName: 'bg-gray-950 text-white hover:bg-black hover:shadow-xl'
  },
  {
    id: 'card',
    label: 'カード',
    buttonLabel: 'カードで会計する',
    icon: CreditCard,
    activeClassName: 'border-[#2563EB] bg-[#2563EB] text-white shadow-md ring-2 ring-[#2563EB]/20',
    inactiveClassName: 'border-[#2563EB]/30 bg-[#2563EB]/5 text-[#1D4ED8] shadow-sm hover:border-[#2563EB] hover:bg-[#2563EB]/10',
    panelClassName: 'border-[#2563EB]/30 bg-[#2563EB]/5 text-[#1D4ED8]',
    panelIconClassName: 'bg-white text-[#2563EB] shadow-lg shadow-gray-200',
    panelTitleClassName: 'text-[#1D4ED8]',
    panelTextClassName: 'text-[#2563EB]',
    actionClassName: 'bg-[#2563EB] text-white hover:bg-[#1D4ED8] hover:shadow-xl'
  },
  {
    id: 'qr',
    label: 'QR決済',
    buttonLabel: 'QR決済で会計する',
    icon: ScanQrCode,
    activeClassName: 'border-[#9333EA] bg-[#9333EA] text-white shadow-md ring-2 ring-[#9333EA]/20',
    inactiveClassName: 'border-[#9333EA]/30 bg-[#9333EA]/5 text-[#7E22CE] shadow-sm hover:border-[#9333EA] hover:bg-[#9333EA]/10',
    panelClassName: 'border-[#9333EA]/30 bg-[#9333EA]/5 text-[#7E22CE]',
    panelIconClassName: 'bg-white text-[#9333EA] shadow-lg shadow-gray-200',
    panelTitleClassName: 'text-[#7E22CE]',
    panelTextClassName: 'text-[#9333EA]',
    actionClassName: 'bg-[#9333EA] text-white hover:bg-[#7E22CE] hover:shadow-xl'
  }
];

const POS_HOLD_STORAGE_VERSION = 1;

// 保留はレジ単位で保持する。storeIdのみだと同一端末/同一店舗の別レジ(例: ORDERレジのPOSモードと
// 物販レジ)が同じキーを共有し、保留が他レジに混ざってしまうため registerId をキーに含める。
const getPosHoldStorageKey = (storeId, registerId) => (
  `akuto-pos-holds:${storeId || 'unknown'}:${registerId || 'default'}`
);

const readPosHoldsFromStorage = (storeId, registerId) => {
  if (typeof window === 'undefined' || !storeId) return [];

  try {
    const raw = window.localStorage.getItem(getPosHoldStorageKey(storeId, registerId));
    if (!raw) return [];

    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn('[PosMain] failed to read POS holds', error);
    return [];
  }
};

const writePosHoldsToStorage = (storeId, registerId, holds) => {
  if (typeof window === 'undefined' || !storeId) return;

  try {
    window.localStorage.setItem(
      getPosHoldStorageKey(storeId, registerId),
      JSON.stringify(Array.isArray(holds) ? holds : [])
    );
  } catch (error) {
    console.warn('[PosMain] failed to write POS holds', error);
  }
};

// POSレジで在庫数による販売制限を行うか。
// 在庫が未確立(CSV取込直後で全0など)の段階では false=制限なしにしないと一切打てないため、
// 既定は false。棚卸しで在庫を確定し、在庫数を信頼できるようになったら true に戻すと品切れ商品の販売を防げる。
const POS_ENFORCE_STOCK_LIMIT = false;

// 1カート行の金額figure。商品個別割引(lineDiscount, percent / amount)を適用した
// 税込/税抜/税(割引後)と、割引前税込(includedRaw)・割引額(discountMoney=税込)を返す。
// 割引は入力ライン額(価格×数量)に対して適用するため、無割引時は従来計算と完全に一致する。
const computeCartLineFigures = (item, modeTax, registerMode) => {
  const price = Number(item.takeoutPrice ?? item.unitPrice ?? item.priceTaxIncluded ?? 0);
  const quantity = Number(item.quantity || 0);
  const lineAmount = price * quantity;
  const itemRate = Number.isFinite(Number(item.taxRate)) && Number(item.taxRate) > 0
    ? Number(item.taxRate)
    : (registerMode === 'order' ? modeTax.reducedRate : modeTax.standardRate);

  const ld = item.lineDiscount;
  const pct = ld && ld.type === 'percent'
    ? Math.max(0, Math.min(100, Number(ld.value) || 0))
    : 0;
  const discountInput = ld && ld.type === 'amount'
    ? Math.max(0, Math.min(lineAmount, Math.floor(Number(ld.value) || 0)))
    : (pct > 0 ? Math.floor(lineAmount * (pct / 100)) : 0);
  const netInput = Math.max(0, lineAmount - discountInput);

  const rawBreakdown = computeLineTaxBreakdown(lineAmount, itemRate, modeTax.priceBase, modeTax.rounding);
  const netBreakdown = computeLineTaxBreakdown(netInput, itemRate, modeTax.priceBase, modeTax.rounding);
  const discountMoney = Math.max(0, rawBreakdown.includedAmount - netBreakdown.includedAmount);

  return {
    itemRate,
    isReducedItem: itemRate <= modeTax.reducedRate,
    includedRaw: rawBreakdown.includedAmount,
    baseRaw: rawBreakdown.baseAmount, // 割引前税抜(=定価×数量)。原価は定価ベースで固定する。
    includedNet: netBreakdown.includedAmount,
    baseNet: netBreakdown.baseAmount,
    taxNet: netBreakdown.taxAmount,
    discountPercent: pct,
    discountMoney
  };
};

export const PosMain = ({ activeSessions, onScanSession, onSelectSession, storeId, onBack, onPaymentResult, onCheckoutAmountEntered, registerMode = 'order', isActive = true, crm }) => {
  const { settings: storeSettings } = useStoreSettings(storeId);

  // この端末の登録レジ(基本設定)＝自レジ。履歴は既定でこのレジ。全レジ一覧は「その他のレジ」選択用。
  const activeRegister = useMemo(
    () => getActiveRegisterContext(storeId, storeSettings?.registers, storeSettings?.departments),
    [storeId, storeSettings]
  );
  // カード会計をこの端末に割り当てた Stripe リーダーへ送る待機フロー。
  const term = useTerminalCardPayment(storeId);
  const allRegisters = useMemo(
    () => getAvailableRegisters(storeSettings?.registers, storeSettings?.departments),
    [storeSettings]
  );

  const [scanInput, setScanInput] = useState('');
  const [viewMode, setViewMode] = useState('map');
  const inputRef = useRef(null);
  const [movingSession, setMovingSession] = useState(null);
  const [moveError, setMoveError] = useState('');
  const [isMovingTable, setIsMovingTable] = useState(false);

  const [splitRatio, setSplitRatio] = useState(60);
  const [isDragging, setIsDragging] = useState(false);
  const containerRef = useRef(null);

  const mapWrapperRef = useRef(null);
  const [mapDimensions, setMapDimensions] = useState({ width: 0, height: 0 });

  const { layoutItems, loading: mapLoading } = useFloorLayout(storeId);
  const { periods = [] } = usePeriodData(storeId);
  const { menuItems = [] } = useMenuData(storeId);
  const { categories = [] } = useCategoryData(storeId);
  const { settings } = useStoreSettings(storeId);
  const {
    products: productMasterProducts = [],
    productCategories: productMasterCategories = [],
    productCategoryGroups: productMasterCategoryGroups = [],
    productSalesAreas: productMasterSalesAreas = [],
    brands: productMasterBrands = [],
    suppliers: productMasterSuppliers = [],
    loading: productMasterLoading
    // POSレジは商品リストを表示しないため、重い products 購読をスキップする。
    // バーコード検索は Firestore 直接検索(searchKeywords)で動作する。
  } = useProductMasterData(storeId, { includeProducts: registerMode !== 'pos' });
  const { discounts } = useDiscountData(storeId) || { discounts: [] };
  // 既定は右ペイン=履歴。POSでも待機中は履歴を表示し、商品がカートに入ったら会計画面へ切替える。
  const [isTakeoutMode, setIsTakeoutMode] = useState(false);
  const [posProductMessage, setPosProductMessage] = useState(null);
  // バーコード未登録商品の会計モーダル(売り場起点・POSレジ用)。null=閉
  const [uncodedSalesArea, setUncodedSalesArea] = useState(null);
  // 売場ボタンはマスター設定の並び順（sortOrder）どおりに並べる【12-11】
  const sortedSalesAreas = useMemo(() => [...(productMasterSalesAreas || [])].sort((a, b) => {
    const aSort = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : 999999;
    const bSort = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 999999;
    if (aSort !== bSort) return aSort - bSort;
    return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
  }), [productMasterSalesAreas]);
  // お気に入り(よく売る商品)モーダルの開閉。
  const [favoritesModalOpen, setFavoritesModalOpen] = useState(false);
  // ORDERテイクアウトの商品リスト絞り込みカテゴリー。''=すべて
  const [takeoutCategoryFilter, setTakeoutCategoryFilter] = useState('');
  const [posHolds, setPosHolds] = useState([]);
  const [activePosHoldId, setActivePosHoldId] = useState('');
  const [takeoutCart, setTakeoutCart] = useState([]);
  // 「取消してカートに戻す」で読み込んだ元の会計。{ transactionIds, label, skippedNames }。
  // 会計し直したら新しい伝票に recheckoutOf として残し、元伝票にも新しい伝票IDを書く。
  const [recheckoutSource, setRecheckoutSource] = useState(null);
  const [takeoutPaymentMethod, setTakeoutPaymentMethod] = useState('');
  const [takeoutPaymentAmount, setTakeoutPaymentAmount] = useState('');
  const [takeoutDiscountType, setTakeoutDiscountType] = useState('none');
  // 次の会計を右ペインで開始したら、前回の会計完了トーストを親に閉じてもらう。
  // 現金以外(カード/QR/掛け)でも確実に発火するよう、カート・支払方法・お支払額の
  // いずれかが立った時点をトリガーにする。会計完了時はこれら全てが同一バッチで
  // 空/'' にリセットされる(setTakeoutCart([])/setTakeoutPaymentMethod('')/
  // setTakeoutPaymentAmount('') → onPaymentResult)ため、同一取引で誤爆しない（POSモードのみ）。
  useEffect(() => {
    if (registerMode !== 'pos') return;
    if (takeoutCart.length > 0 || takeoutPaymentMethod !== '' || takeoutPaymentAmount !== '') {
      onCheckoutAmountEntered?.();
    }
  }, [takeoutCart.length, takeoutPaymentMethod, takeoutPaymentAmount, registerMode]);
  const [takeoutDiscountValue, setTakeoutDiscountValue] = useState(0);
  const [takeoutSelectedDiscount, setTakeoutSelectedDiscount] = useState(null);
  const [takeoutDiscountQuantities, setTakeoutDiscountQuantities] = useState({});
  const [showTakeoutDiscountModal, setShowTakeoutDiscountModal] = useState(false);
  // 商品個別割引(percent)モーダルの対象カート行ID。null=閉。
  const [lineDiscountTargetId, setLineDiscountTargetId] = useState(null);
  const [lineDiscountManualValue, setLineDiscountManualValue] = useState('');
  // 単品割引の入力方法(percent=%割引 / amount=金額割引)。既定は%。
  const [lineDiscountMode, setLineDiscountMode] = useState('percent');
  // 複数点の行に割引するときの対象点数。行の数量より少なければ行を分ける。
  const [lineDiscountTargetQty, setLineDiscountTargetQty] = useState(0);
  // 単品割引の会計区分(売上値引き/販促費)。
  const [lineDiscountCategory, setLineDiscountCategory] = useState('sales_discount');
  const [isTakeoutSubmitting, setIsTakeoutSubmitting] = useState(false);
  // 全額売掛のワンタップ会計: stateを全額売掛に切り替えた後、派生値(memo)が更新されてから会計確定を発火する。
  const [menuOverrideOpen, setMenuOverrideOpen] = useState(false);
  const [menuOverrideProcessing, setMenuOverrideProcessing] = useState(false);
  const { orders, calls, checks } = useKitchenBoard(storeId);
  const tableMenuOverrides = useTableMenuOverrides(storeId);

  const displaySessions = activeSessions.filter((session) => session.status === 'active');

  // 会計画面(PosRegister)はテーブルを押すたびに再マウントし orders を購読しなおすため、
  // 初回描画までローディングになり「ちらつき」の一因になる。表示中セッションの orders を
  // 先読みしてメモリキャッシュを温めておくと、開いた瞬間にキャッシュから即描画できる。
  // セッションID集合が変わった時だけ一度実行する(常時購読はしない=perf配慮)。
  const prefetchedSessionKeyRef = useRef('');
  useEffect(() => {
    if (!storeId) return undefined;
    const ids = displaySessions.map((session) => session.id).filter(Boolean).sort();
    const key = ids.join('|');
    if (!key || key === prefetchedSessionKeyRef.current) return undefined;
    prefetchedSessionKeyRef.current = key;

    let cancelled = false;
    (async () => {
      await Promise.all(ids.map(async (id) => {
        if (cancelled) return;
        try {
          await getDocs(query(collection(db, 'stores', storeId, 'orders'), where('sessionId', '==', id)));
        } catch {
          // 先読み失敗は無視(実際の購読で取得される)。
        }
      }));
    })();
    return () => { cancelled = true; };
  }, [displaySessions, storeId]);

  useEffect(() => {
    if (registerMode !== 'pos' || !storeId) return;
    setPosHolds(readPosHoldsFromStorage(storeId, activeRegister?.id));
  }, [registerMode, storeId, activeRegister?.id]);

  // groom(予約アプリ)からの会計依頼伝票。activeな状態(pending/claimed)だけを購読する
  // (⚠sessions全件購読で重くなった前例があるため、終端状態のpaid/cancelledは対象外)。
  const [checkoutRequests, setCheckoutRequests] = useState([]);
  // 呼出中(カートに展開済み)の会計依頼。会計確定時に paid 化と取引docへの紐付けに使う。
  const [activeCheckoutRequest, setActiveCheckoutRequest] = useState(null);
  // 購読コールバックから「いま呼出中の伝票」と自レジ・レジ名を参照するための ref。
  const takeoverWatchRef = useRef({ requestId: null, ownRegisterId: 'pos', registers: [] });
  useEffect(() => {
    takeoverWatchRef.current = {
      requestId: activeCheckoutRequest?.id || null,
      ownRegisterId: activeRegister?.id || 'pos',
      registers: storeSettings?.registers || []
    };
  }, [activeCheckoutRequest?.id, activeRegister?.id, storeSettings?.registers]);

  useEffect(() => {
    if (registerMode !== 'pos' || !storeId) return undefined;
    const requestsQuery = query(
      collection(db, 'stores', storeId, 'checkoutRequests'),
      where('status', 'in', ['pending', 'claimed'])
    );
    const unsubscribe = onSnapshot(requestsQuery, (snapshot) => {
      // 期限切れ(expiresAt超過)はここで判定して isExpired として渡す(遅延判定・groomからの再送で復活)。
      // render中のDate.now()はlint(react-hooks/purity)で禁止のため、購読コールバック側で判定する。
      const nowMs = Date.now();
      const todayKey = new Date(nowMs).toLocaleDateString('sv-SE');
      const rows = snapshot.docs.map((docSnap) => {
        const data = docSnap.data();
        const handover = /^\d{4}-\d{2}-\d{2}$/.test(String(data.handoverDate || '')) ? String(data.handoverDate) : '';
        return {
          id: docSnap.id,
          ...data,
          isExpired: Boolean(data.expiresAt?.toMillis && data.expiresAt.toMillis() < nowMs),
          handoverDate: handover || null,
          // お渡し予定日が今日以前=いま渡すべき分(カードで強調表示)。当日だけ「本日」表記
          isHandoverDue: Boolean(handover) && handover <= todayKey,
          isHandoverToday: Boolean(handover) && handover === todayKey
        };
      });
      // お渡し予定日(handoverDate)があるものはその日順に並べ、無いもの(groom当日会計)は
      // 「今日渡す分」と同列に扱う。今日以前(=いま渡すべき分)が上に来る。
      const dateKey = (row) => (row.handoverDate ? String(row.handoverDate) : todayKey);
      rows.sort((a, b) => {
        const dateA = dateKey(a);
        const dateB = dateKey(b);
        // 過ぎた予定日は「今日」に繰り上げて比較(未渡し分が下に沈まないように)
        const keyA = dateA < todayKey ? todayKey : dateA;
        const keyB = dateB < todayKey ? todayKey : dateB;
        if (keyA !== keyB) return keyA < keyB ? -1 : 1;
        return (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0);
      });
      setCheckoutRequests(rows);

      // 呼出中の予約会計が他レジに引き継がれたら、このレジのカートから外す
      // (そのまま会計すると二重売上になるため。会計直前にも再確認している)。
      const watch = takeoverWatchRef.current;
      const live = watch.requestId ? rows.find((row) => row.id === watch.requestId) : null;
      if (live && live.status === 'claimed' && live.claimedBy && live.claimedBy !== watch.ownRegisterId) {
        const toName = watch.registers.find((register) => register.id === live.claimedBy)?.name || '他のレジ';
        watch.requestId = null;
        setActiveCheckoutRequest(null);
        setTakeoutCart((current) => current.filter((item) => !String(item.id || '').startsWith(`groomreq:${live.id}:`)));
        setPosProductMessage({
          message: `${live.customerName ? `${live.customerName} 様` : '予約会計'} は ${toName} に引き継がれました。`,
          type: 'error',
          key: nowMs
        });
      }
    }, (error) => {
      console.error('[PosMain] checkoutRequests subscribe failed', error);
    });
    return unsubscribe;
  }, [registerMode, storeId]);

  // ── Webからのテイクアウト予約注文（準備できたもの）─────────────
  // ⚠ キッチンで「準備できた」にした分だけをレジに出す。pending を出すと、
  //   まだ作っていない注文を会計してしまう。
  const [readyTakeoutOrders, setReadyTakeoutOrders] = useState([]);
  const [isTakeoutOrderPickerOpen, setIsTakeoutOrderPickerOpen] = useState(false);
  // 会計中の予約注文。⚠ 会計が成立したら handed にするためここで覚えておく。
  const [activeTakeoutOrder, setActiveTakeoutOrder] = useState(null);

  useEffect(() => {
    if (!storeId) return undefined;
    const takeoutQuery = query(
      collection(db, 'stores', storeId, 'takeoutOrders'),
      where('status', '==', 'ready')
    );
    const unsubscribe = onSnapshot(takeoutQuery, (snapshot) => {
      const rows = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      // 受け取りが早い順。⚠ 日付をまたぐので必ず並べ替える
      rows.sort((a, b) => (a.pickupAt?.toMillis?.() || 0) - (b.pickupAt?.toMillis?.() || 0));
      setReadyTakeoutOrders(rows);
    }, (error) => {
      console.error('[PosMain] takeoutOrders subscribe failed', error);
    });
    return unsubscribe;
  }, [storeId]);

  const savePosHolds = (nextHolds) => {
    setPosHolds(nextHolds);
    writePosHoldsToStorage(storeId, activeRegister?.id, nextHolds);
  };

  const posCategoryNameMap = useMemo(() => {
    const map = {};

    if (Array.isArray(productMasterCategories)) {
      productMasterCategories.forEach((category) => {
        if (!category?.id) return;
        map[category.id] = category.name || 'カテゴリー';
      });
    }

    return map;
  }, [productMasterCategories]);

  const getProductStockQuantity = (product) => {
    const stockValue = product?.inventoryQuantity ?? product?.quantity ?? 0;
    const stockNumber = Number(stockValue);
    return Number.isFinite(stockNumber) ? Math.max(Math.floor(stockNumber), 0) : 0;
  };

  const activePosProducts = useMemo(() => (
    Array.isArray(productMasterProducts)
      ? productMasterProducts
        .filter((product) => product && product.isArchived !== true && product.isActive !== false)
        .map((product) => ({
          ...product,
          resolvedPrice: Number(product.priceTaxIncluded ?? product.price ?? 0) || 0,
          resolvedStock: getProductStockQuantity(product),
          resolvedCategoryName: posCategoryNameMap[product.categoryId] || product.categoryName || 'カテゴリー'
        }))
        .filter((product) => Number(product.resolvedPrice || 0) >= 0)
        .sort((left, right) => (
          String(left.resolvedCategoryName || '').localeCompare(String(right.resolvedCategoryName || ''), 'ja')
          || String(left.brandName || '').localeCompare(String(right.brandName || ''), 'ja')
          || String(left.name || '').localeCompare(String(right.name || ''), 'ja')
        ))
      : []
  ), [posCategoryNameMap, productMasterProducts]);

  const getRetailCartQuantity = (productId) => (
    takeoutCart
      .filter((item) => item.sourceType === 'retail' && item.productId === productId)
      .reduce((sum, item) => sum + Number(item.quantity || 0), 0)
  );

  const setPosMessage = (message, type = 'info') => {
    setPosProductMessage({ message, type, key: Date.now() });
  };

  // CRM会員(ポイント)。⚠AdminApp が1つだけ持ち、会計画面(PosRegister)と共有する。
  // ここで作ると卓を開いた時にアンマウントされて会員が消えるため。
  const fallbackCrm = useCrmMember(storeId); // AdminApp 以外から使われた時の保険
  const {
    member: crmMember,
    busy: crmMemberBusy,
    message: crmMemberMsg,
    codeInput: crmCodeInput,
    setCodeInput: setCrmCodeInput,
    lookupByCode: lookupCrmMember,
    lookupByPersonId: lookupCrmMemberByPersonId,
    clearMember: clearCrmMemberState,
    pointsToUse: crmPointsToUse,
    setPointsToUse: setCrmPointsToUse,
    maxUsablePoints: crmMaxUsablePoints,
    redeemPoints: crmRedeemPoints,
    lookupCoupon: crmLookupCoupon,
    redeemCoupon: crmRedeemCoupon
  } = crm || fallbackCrm;

  // 照会・解除はレジのトーストで知らせる(バーは常時表示、トーストは操作の確認用)。
  const lookupCrmMemberByCode = async (rawCode, options) => {
    // 会員番号欄にクーポンの番号(CP+12桁)を入れた・読んだときはクーポンとして扱う
    if (isCouponScanCode(rawCode)) {
      await applyTakeoutCoupon(rawCode);
      return null;
    }
    const found = await lookupCrmMember(rawCode, options);
    if (found) {
      setPosMessage(`会員を読み込みました（利用可能 ${Number(found.pointBalance || 0).toLocaleString()}pt）`, 'success');
    }
    return found;
  };
  const clearCrmMember = ({ notify = false } = {}) => {
    clearCrmMemberState();
    if (notify) setPosMessage('会員を解除しました。', 'info');
  };

  // 会員検索（ポイントカードのご案内で、固定電話のお客様に携帯番号をお伺いする画面）。
  // ⚠開いている時だけマウントする(前のお客様の検索結果を持ち越さない)。
  const [memberSearchOpen, setMemberSearchOpen] = useState(false);
  // 会員バーから開いたときの対象（null なら普通の会員検索）。
  const [memberSearchFocus, setMemberSearchFocus] = useState(null);
  // 会員バー（帯・「詳細」）から、会員検索の詳細をその人で開く。
  const openCrmMemberDetail = () => {
    if (!crmMember?.personId) return;
    setMemberSearchFocus({ personId: crmMember.personId, memberCode: crmMember.memberCode || null, displayName: crmMember.displayName || null });
    setMemberSearchOpen(true);
  };

  const loadSearchedMember = async (row) => {
    const found = await lookupCrmMemberByPersonId(row?.personId, { fallbackName: row?.displayName });
    if (found) {
      setPosMessage(`会員を読み込みました（利用可能 ${Number(found.pointBalance || 0).toLocaleString()}pt）`, 'success');
    } else {
      setPosMessage('会員を読み込めませんでした。', 'error');
    }
  };

  const clearTakeoutDiscount = () => {
    setTakeoutDiscountType('none');
    setTakeoutDiscountValue(0);
    setTakeoutSelectedDiscount(null);
    setTakeoutDiscountQuantities({});
  };

  // 仮伝票の商品が全部なくなったら(×で取消・数量0・クリア・保留など経路を問わず)割引設定も外す。
  // 残すと次に入れた商品へ前の割引が黙って掛かってしまう。
  // (effect ではなく描画中に「空になった瞬間」を検出して直す: React 推奨の前回値比較パターン)
  const isTakeoutCartEmpty = takeoutCart.length === 0;
  const [wasTakeoutCartEmpty, setWasTakeoutCartEmpty] = useState(isTakeoutCartEmpty);
  if (wasTakeoutCartEmpty !== isTakeoutCartEmpty) {
    setWasTakeoutCartEmpty(isTakeoutCartEmpty);
    if (isTakeoutCartEmpty) {
      clearTakeoutDiscount();
      setRecheckoutSource(null);
    }
  }

  // 連続スキャン時に「どの行に入ったか」を見せる: 追加行をハイライトし、画面外なら自動スクロール。
  // 同じ商品を連続で読んでも毎回発火するよう、idを毎回新しいオブジェクトに包んで持つ。
  const [lastAddedCartItem, setLastAddedCartItem] = useState(null);
  const cartRowRefs = useRef(new Map());
  useEffect(() => {
    if (!lastAddedCartItem) return undefined;
    const plainLine = findPlainLine(takeoutCart, lastAddedCartItem.baseId);
    const row = plainLine ? cartRowRefs.current.get(plainLine.id) : null;
    if (row) row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const timer = window.setTimeout(() => setLastAddedCartItem(null), 1600);
    return () => window.clearTimeout(timer);
    // 追加した直後に1回だけスクロールする。カートが変わるたびには動かさない。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastAddedCartItem]);

  const addPosCartItem = (payload) => {
    if (!payload?.id) return;

    // POSでは商品がカートに入ったら右ペインを会計画面に切替える（待機=履歴 → 会計）。
    if (registerMode === 'pos') setIsTakeoutMode(true);
    // 割引した行はロック済み。同じ商品は定価の行に入るので、光らせる行も定価の行で探す。
    setLastAddedCartItem({ baseId: baseLineId(payload.id) });

    setTakeoutCart((current) => addToCartLines(current, payload, Number(payload.quantity || 1)));
  };

  const addPosProductToCart = (product) => {
    if (!product?.id) return false;

    const stockQuantity = Number(product.resolvedStock ?? getProductStockQuantity(product));
    const currentQuantity = getRetailCartQuantity(product.id);

    if (POS_ENFORCE_STOCK_LIMIT && stockQuantity <= 0) {
      setPosMessage(`${product.name || '商品'} は在庫がありません。`, 'error');
      return false;
    }

    if (POS_ENFORCE_STOCK_LIMIT && currentQuantity >= stockQuantity) {
      setPosMessage(`${product.name || '商品'} は在庫数 ${stockQuantity} 点を超えて追加できません。`, 'error');
      return false;
    }

    addPosCartItem({
      id: `product:${product.id}`,
      productId: product.id,
      sourceType: 'retail',
      name: product.name || '商品',
      categoryId: product.categoryId || '',
      categoryName: product.resolvedCategoryName || 'カテゴリー',
      // 日計「売り場別売上」用に売り場・カテゴリーグループを明細へ保存する。
      salesAreaId: product.salesAreaId || '',
      salesAreaName: product.salesAreaName || '',
      categoryGroupId: product.categoryGroupId || '',
      categoryGroupName: product.categoryGroupName || '',
      // 原価計算(掛け率連鎖)用: ブランド・商品固有掛け率・商品個別原価(単価)を明細へ持たせる。
      brandId: product.brandId || '',
      brandName: product.brandName || '',
      productSupplierCostRate: Number.isFinite(Number(product.supplierCostRate)) ? Number(product.supplierCostRate) : null,
      productCostTaxIncludedUnit: Number.isFinite(Number(product.costTaxIncluded)) ? Number(product.costTaxIncluded) : null,
      productCostTaxExcludedUnit: Number.isFinite(Number(product.costTaxExcluded)) ? Number(product.costTaxExcluded) : null,
      takeoutPrice: Number(product.resolvedPrice || 0),
      unitPrice: Number(product.resolvedPrice || 0),
      priceTaxIncluded: Number(product.resolvedPrice || 0),
      taxRate: Number.isFinite(Number(product.taxRate)) ? Number(product.taxRate) : null,
      barcode: product.barcode || '',
      sku: product.sku || product.productCode || '',
      stockQuantity,
      inventoryUnmanaged: Boolean(product.inventoryUnmanaged),
      quantity: 1
    });

    setPosMessage(`${product.name || '商品'} を追加しました。`, 'success');
    return true;
  };

  // バーコード未登録商品(売り場→分類選択＋金額・数量手入力)を会計リストへ追加する。
  const addUncodedItemToCart = ({ salesAreaId, salesAreaName, categoryGroupId, categoryGroupName, categoryId, categoryName, price, quantity }) => {
    const normalizedPrice = Math.max(Number(price || 0) || 0, 0);
    const normalizedQuantity = Math.max(Number(quantity || 1) || 1, 1);
    if (normalizedPrice <= 0) return;

    const label = String(categoryName || categoryGroupName || salesAreaName || '商品').trim();
    const detailLabel = [salesAreaName, categoryGroupName].filter(Boolean).join(' / ') || 'バーコード未登録';

    addPosCartItem({
      id: `uncoded:${Date.now()}`,
      sourceType: 'manual',
      name: label,
      categoryId: categoryId || '',
      categoryName: detailLabel,
      takeoutPrice: normalizedPrice,
      unitPrice: normalizedPrice,
      priceTaxIncluded: normalizedPrice,
      taxRate: resolveCategoryTaxRate(categoryId),
      // 日計「売り場別売上」用に売り場・カテゴリーグループを明細へ保存する。
      salesAreaId: salesAreaId || '',
      salesAreaName: salesAreaName || '',
      categoryGroupId: categoryGroupId || '',
      categoryGroupName: categoryGroupName || '',
      quantity: normalizedQuantity
    });

    setUncodedSalesArea(null);
    setPosMessage(`${label} を会計リストに追加しました。`, 'success');
  };

  // カテゴリー(→所属グループ)の税率設定から税率を解決する。FOOD等の軽減=8%、既定=標準10%。
  const resolveCategoryTaxRate = (categoryId) => {
    const reducedTax = Number(storeSettings?.taxRateReduced ?? 8);
    const standardTax = Number(storeSettings?.taxRate ?? 10);
    const category = (productMasterCategories || []).find((c) => c.id === categoryId);
    const groupId = category?.groupId || category?.categoryGroupId;
    const group = (productMasterCategoryGroups || []).find((g) => g.id === groupId);
    const ownType = category?.taxRateType && category.taxRateType !== 'inherit' ? category.taxRateType : '';
    const type = ownType || group?.taxRateType || '';
    if (type === 'reduced') return reducedTax;
    if (type === 'taxFree') return 0;
    return standardTax;
  };

  // メモリ(直近200件)に無い商品を Firestore から直接引くための整形。
  const buildResolvedPosProduct = (raw) => ({
    ...raw,
    resolvedPrice: Number(raw.priceTaxIncluded ?? raw.price ?? 0) || 0,
    resolvedStock: getProductStockQuantity(raw),
    resolvedCategoryName: posCategoryNameMap[raw.categoryId] || raw.categoryName || 'カテゴリー'
  });

  // コードが複数SKUに該当したとき、検索リストに出す候補SKU群(空=非表示)。
  const [scanCandidates, setScanCandidates] = useState([]);
  // 卓・会員のどちらにも当たらなかったスキャン/入力。モーダルで知らせて画面は遷移させない。
  const [scanNotFound, setScanNotFound] = useState('');
  // ⚠スキャン結果のメモリキャッシュは意図的に持たない。
  //   POSは商品を購読しないため毎回 Firestore を引くが、これは「常に最新の価格で売る」
  //   ことの裏返しでもある。キャッシュすると価格改定が最大TTL分だけ売価に反映されない。
  //   速度改善は接続のウォームアップ(下の useEffect)と、将来の軽量バーコード索引で行う。

  // 候補を見やすい順(サイズ→価格→名前)に整列する。
  const sortVariantCandidates = (candidates) => [...candidates].sort((a, b) => (
    String(a.size || '').localeCompare(String(b.size || ''), 'ja')
    || Number(a.resolvedPrice || 0) - Number(b.resolvedPrice || 0)
    || String(a.colorName || '').localeCompare(String(b.colorName || ''), 'ja')
    || String(a.name || '').localeCompare(String(b.name || ''), 'ja')
  ));

  const addPosProductByCode = async (codeText) => {
    const rawCode = String(codeText || '').trim();
    const normalizedCode = rawCode.toLowerCase();
    if (!normalizedCode) return 'invalid';

    const eq = (product, field) => (
      String(product?.[field] || '').trim().toLowerCase() === normalizedCode
    );
    // barcode / sku / productCode のいずれかが完全一致するか。
    const isExactCodeMatch = (product) => eq(product, 'barcode') || eq(product, 'sku') || eq(product, 'productCode');

    const productsRef = storeId ? collection(db, 'stores', storeId, 'products') : null;

    // 新しいスキャン/入力のたびに前回の候補リストを消す。
    setScanCandidates([]);

    // 0) 軽量索引によるメモリ照合(最速・チャネル非依存)。
    //    既存の優先順位を踏襲: barcode完全一致は一意として即確定、それ以外は
    //    1件なら確定・複数なら候補モーダル。未ヒットは従来経路へ(新商品の救済)。
    const scanIndex = scanIndexRef.current;
    if (scanIndex) {
      const indexHits = scanIndex.get(normalizedCode) || [];
      if (indexHits.length > 0) {
        // 同じ商品が重なって入っていても1件として数える(候補は商品ごとに1つ)。
        const seenIds = new Set();
        const resolvedHits = indexHits
          .filter((hit) => (seenIds.has(hit.id) ? false : (seenIds.add(hit.id), true)))
          .map((hit) => buildResolvedPosProduct(hit));
        const barcodeHits = resolvedHits.filter((product) => eq(product, 'barcode'));
        // barcodeはユニーク制約があるので一致1件なら即確定。sku/品番のみの一致は
        // 1件なら確定、複数なら候補モーダル(既存のFirestore経路と同じ判定)。
        if (barcodeHits.length === 1) {
          return addPosProductToCart(barcodeHits[0]) ? 'added' : 'blocked';
        }
        if (resolvedHits.length === 1) {
          return addPosProductToCart(resolvedHits[0]) ? 'added' : 'blocked';
        }
        setScanCandidates(sortVariantCandidates(resolvedHits));
        return 'candidates';
      }
    }

    // 1) バーコード(JAN)完全一致は「一意」なので最優先で確定する。メモリ→Firestore。
    //    barcode 直接クエリは trigger 非依存で確実(保存時の重複チェックと同じ単一フィールドクエリ)。
    let barcodeMatch = activePosProducts.find((product) => eq(product, 'barcode'));
    if (!barcodeMatch && productsRef) {
      try {
        // ⚠getDocs は常時接続チャネルが黙り込むと「次の通信まで返らない」ことがある
        //   (現場症状: 2品目以降が出ず、次のスキャンで前の品と一緒に出る)。
        //   タイムアウト時は REST(単発HTTPS)で引き直す。
        const docs = await queryDocsWithRestFallback({
          sdkPromise: getDocs(query(productsRef, where('barcode', '==', rawCode), limit(5))),
          rest: {
            parentPath: `stores/${storeId}`,
            collectionId: 'products',
            where: { fieldPath: 'barcode', op: 'EQUAL', value: rawCode },
            limit: 5
          },
          label: 'pos barcode lookup'
        });
        if (docs.length > 0) {
          const resolved = docs.find((product) => String(product?.barcode || '').trim() === rawCode) || docs[0];
          barcodeMatch = buildResolvedPosProduct(resolved);
        }
      } catch (error) {
        console.error('[pos barcode lookup]', error);
      }
    }
    if (barcodeMatch) return addPosProductToCart(barcodeMatch) ? 'added' : 'blocked';

    // 2) barcode で引けない場合(品番/ブランドの Code128 等)は sku/productCode 一致の候補を集める。
    //    メモリは直近200件しか無いため、Firestore(searchKeywords)からも引いて「全バリアント」を集め、
    //    先頭を無言採用せず、複数該当なら選択モーダルで正しいSKU(=正しい価格)を選ばせる。
    const candidatesById = new Map();
    const searchHits = [];
    activePosProducts.forEach((product) => {
      if (isExactCodeMatch(product)) candidatesById.set(product.id, product);
    });
    if (productsRef) {
      try {
        const docs = await queryDocsWithRestFallback({
          sdkPromise: getDocs(query(productsRef, where('searchKeywords', 'array-contains', normalizedCode), limit(50))),
          rest: {
            parentPath: `stores/${storeId}`,
            collectionId: 'products',
            where: { fieldPath: 'searchKeywords', op: 'ARRAY_CONTAINS', value: normalizedCode },
            limit: 50
          },
          label: 'pos code lookup'
        });
        docs.forEach((raw) => {
          const product = buildResolvedPosProduct(raw);
          searchHits.push(product);
          if (isExactCodeMatch(product) && !candidatesById.has(product.id)) {
            candidatesById.set(product.id, product);
          }
        });
      } catch (error) {
        console.error('[pos code lookup]', error);
      }
    }

    // コード完全一致を最優先。無ければ searchKeywords ヒット(品名断片)を候補にする(こちらも先頭採用はしない)。
    let candidates = [...candidatesById.values()];
    if (candidates.length === 0) {
      const seen = new Set();
      candidates = searchHits.filter((product) => (seen.has(product.id) ? false : (seen.add(product.id), true)));
    }

    if (candidates.length === 0) {
      setPosMessage('商品マスターに一致するバーコード / 品番 / SKU がありません。', 'error');
      return 'notfound';
    }
    if (candidates.length === 1) {
      return addPosProductToCart(candidates[0]) ? 'added' : 'blocked';
    }

    // 複数該当 → 先頭を無言採用せず、検索リストに候補SKU(サイズ/カラー/価格)を出して選ばせる。
    setScanCandidates(sortVariantCandidates(candidates));
    return 'candidates';
  };

  useEffect(() => {
    // モード切替時は待機状態（履歴表示）へ戻す。
    setIsTakeoutMode(false);
  }, [registerMode]);

  // 軽量バーコード索引: レジ表示中は scanIndex(48バケット)を購読し、
  // スキャンをメモリ照合(0ms・WebChannel非依存)にする。未ロード/未ヒットは従来経路へ。
  const scanIndexRef = useRef(null);
  useEffect(() => {
    if (!storeId || !(registerMode === 'pos' || isTakeoutMode)) {
      scanIndexRef.current = null;
      return undefined;
    }
    // 共有索引に相乗りする(購読はアプリ寿命で維持され、会計画面と行き来しても
    // 捨てられない。索引取得済みなら即時に渡されるため再マウント直後から一瞬)。
    const detach = attachScanIndex(storeId, (byCode) => {
      scanIndexRef.current = byCode;
    });
    return () => { detach(); scanIndexRef.current = null; };
  }, [storeId, registerMode, isTakeoutMode]);

  // POSレジは商品を購読しないため products への接続がコールドで、
  // 「その日の最初のスキャン」だけ数秒待たされていた(現場は お気に入りを一度入れて
  // 接続を温める回避策を編み出していた)。開いた時点で軽いクエリを1回投げて温めておく。
  useEffect(() => {
    if (!storeId || !(registerMode === 'pos' || isTakeoutMode)) return;
    let cancelled = false;
    (async () => {
      try {
        await getDocs(query(collection(db, 'stores', storeId, 'products'), limit(1)));
      } catch (error) {
        if (!cancelled) console.warn('[pos warmup]', error);
      }
    })();
    return () => { cancelled = true; };
  }, [storeId, registerMode, isTakeoutMode]);

  const openStaffOrderTerminal = () => {
    if (!storeId || typeof window === 'undefined') return;

    const params = new URLSearchParams();
    params.set('store_id', storeId);

    const nextUrl = `${window.location.origin}/staff-order?${params.toString()}`;
    window.open(nextUrl, '_blank', 'noopener,noreferrer');
  };

  const categoryNameMap = useMemo(() => {
    const map = {};
    if (Array.isArray(categories)) {
      categories.forEach((category) => {
        if (!category?.id) return;
        map[category.id] = category.name || 'カテゴリー未設定';
      });
    }
    return map;
  }, [categories]);

  const takeoutMenuItems = useMemo(() => (
    Array.isArray(menuItems)
      ? menuItems
        .filter((item) => (
          item &&
          item.isSoldOut !== true &&
          item.allowsTakeout !== false &&
          Number(item.takeoutPrice || 0) > 0
        ))
        .map((item) => ({
          ...item,
          takeoutPrice: Math.max(Number(item.takeoutPrice || 0), 0),
          resolvedCategoryId: String(item.category || item.categoryId || ''),
          categoryName: categoryNameMap[item.category || item.categoryId] || item.categoryName || 'カテゴリー未設定'
        }))
        .sort((left, right) => (
          String(left.categoryName || '').localeCompare(String(right.categoryName || ''), 'ja')
          || Number(left.sortOrder || 0) - Number(right.sortOrder || 0)
          || String(left.name || '').localeCompare(String(right.name || ''), 'ja')
        ))
      : []
  ), [categoryNameMap, menuItems]);

  // ORDERテイクアウト: 商品リストに存在するカテゴリーだけをボタン化(メニューカテゴリー)。
  const takeoutCategories = useMemo(() => {
    const seen = new Map();
    takeoutMenuItems.forEach((item) => {
      const id = item.resolvedCategoryId || '';
      if (!seen.has(id)) {
        seen.set(id, { id, name: item.categoryName || 'カテゴリー未設定' });
      }
    });
    return Array.from(seen.values());
  }, [takeoutMenuItems]);

  const filteredTakeoutMenuItems = useMemo(() => (
    takeoutCategoryFilter
      ? takeoutMenuItems.filter((item) => (item.resolvedCategoryId || '') === takeoutCategoryFilter)
      : takeoutMenuItems
  ), [takeoutCategoryFilter, takeoutMenuItems]);

  // 各カート行のfigure(個別割引・税込/税抜/税)。価格が税抜入力(priceBase=taxExcluded)でも税込で算出する。
  const takeoutCartLineFigures = useMemo(() => {
    const modeTax = resolveModeTaxSettings(storeSettings, registerMode === 'pos' ? 'pos' : 'order');
    return takeoutCart.map((item) => ({
      item,
      figures: computeCartLineFigures(item, modeTax, registerMode)
    }));
  }, [takeoutCart, storeSettings, registerMode]);

  // カート合計(全割引前・税込)。
  const takeoutCartRawTotal = useMemo(() => (
    takeoutCartLineFigures.reduce((sum, { figures }) => sum + Number(figures.includedRaw || 0), 0)
  ), [takeoutCartLineFigures]);

  // 商品個別割引の合計(税込)。
  const takeoutLineDiscountTotal = useMemo(() => (
    takeoutCartLineFigures.reduce((sum, { figures }) => sum + Number(figures.discountMoney || 0), 0)
  ), [takeoutCartLineFigures]);

  // 個別割引適用後の小計(税込)。全体割引はこの残額に対して掛ける。
  const takeoutSubtotalAfterLine = useMemo(() => (
    Math.max(Number(takeoutCartRawTotal || 0) - Number(takeoutLineDiscountTotal || 0), 0)
  ), [takeoutCartRawTotal, takeoutLineDiscountTotal]);

  // 個別割引の値引き額を会計区分ごとに保持(日計の区分別集計用)。
  const takeoutLineDiscountItems = useMemo(() => (
    takeoutCartLineFigures
      .filter(({ figures }) => Number(figures.discountMoney || 0) > 0)
      .map(({ item, figures }) => ({
        id: item.lineDiscount?.discountId || null,
        name: item.lineDiscount?.name
          ? `${item.name} / ${item.lineDiscount.name}`
          : (item.lineDiscount?.type === 'amount'
              ? `${item.name} ¥${Number(figures.discountMoney || 0).toLocaleString()}引き`
              : `${item.name} ${figures.discountPercent}%OFF`),
        accountingCategory: item.lineDiscount?.accountingCategory || 'sales_discount',
        amount: Number(figures.discountMoney || 0)
      }))
  ), [takeoutCartLineFigures]);

  // 全体割引は「個別割引適用後の小計(残額)」に対して計算する(個別→残額に全体でスタック)。
  const takeoutDiscountAmount = useMemo(() => {
    const base = Number(takeoutSubtotalAfterLine || 0);
    if (base <= 0) return 0;

    if (takeoutDiscountType === 'percent') {
      return Math.min(
        base,
        Math.floor(base * ((Number(takeoutDiscountValue) || 0) / 100))
      );
    }

    if (takeoutDiscountType === 'amount') {
      return Math.min(base, Number(takeoutDiscountValue || 0));
    }

    return 0;
  }, [takeoutSubtotalAfterLine, takeoutDiscountType, takeoutDiscountValue]);

  // ポイント利用の確定数。⚠会員を読み込んだ後にカートを減らすと「使う予定のpt」が
  //   実際に充当できる額を上回りうる。会計計算は超過分を切り捨てる(支払額は0止まり)ので、
  //   そのままだと充当されていない分まで顧客のポイントを引いてしまう。
  //   実際に値引きとして載った額まで丸めてから Core に送る。
  const crmPointsRedeemable = useMemo(() => {
    if (!crmMember?.personId || Number(crmPointsToUse) <= 0) return 0;
    const items = Array.isArray(takeoutSelectedDiscount?.items) ? takeoutSelectedDiscount.items : [];
    const pointYen = Number(items.find((item) => item?.id === 'crm_points')?.amount || 0);
    const otherYen = items
      .filter((item) => item?.id !== 'crm_points')
      .reduce((sum, item) => sum + Number(item.amount || 0), 0);
    const creditedYen = Math.max(0, Math.min(pointYen, Math.max(0, Number(takeoutSubtotalAfterLine) || 0) - otherYen));
    const yenPerPoint = Math.max(Number(crmMember.redeem?.yenPerPoint) || 1, 1);
    return Math.max(0, Math.min(Math.floor(creditedYen / yenPerPoint), Math.floor(Number(crmPointsToUse) || 0)));
  }, [crmMember, crmPointsToUse, takeoutSelectedDiscount, takeoutSubtotalAfterLine]);

  // ── クーポン(LINE 配信・2026-12-29) ──
  // 読むと Core に照会し、対象の明細(単品割引の後の税込額)から割引額を決めて販促費の明細を1行足す。
  // カートが変わったら割引額を決め直す(対象が無くなったら外す)。使用済みは会計確定の直前に送る。
  const takeoutCouponLines = useMemo(() => (
    takeoutCartLineFigures.map(({ item, figures }) => ({ line: item, amount: Number(figures.includedNet || 0) }))
  ), [takeoutCartLineFigures]);
  const takeoutCouponItem = findCouponItem(takeoutSelectedDiscount);
  const applyTakeoutCoupon = async (rawCode) => {
    if (takeoutCart.length === 0) {
      setPosMessage('先に商品を入れてから、クーポンを読み込んでください。', 'error');
      return false;
    }
    const res = await crmLookupCoupon(rawCode);
    if (!res?.ok) {
      setPosMessage(res?.message || 'このクーポンは使えません。', 'error');
      return false;
    }
    const { discountYen, reason } = computeCouponDiscount(res.coupon, takeoutCouponLines);
    if (discountYen <= 0) {
      setPosMessage(couponReasonMessage(reason, res.coupon), 'error');
      return false;
    }
    const merged = mergeCouponIntoDiscount(
      { discountType: takeoutDiscountType, discountValue: takeoutDiscountValue, selected: takeoutSelectedDiscount },
      buildCouponDiscountItem({ code: res.code, coupon: res.coupon, personId: res.personId }, discountYen)
    );
    if (!merged.ok) {
      setPosMessage(couponReasonMessage(merged.reason, res.coupon), 'error');
      return false;
    }
    setTakeoutDiscountType(merged.next.type);
    setTakeoutDiscountValue(merged.next.value);
    setTakeoutSelectedDiscount(merged.next.selected);
    setPosMessage(`クーポン「${res.coupon?.name || ''}」で ¥${discountYen.toLocaleString()} 引きました。`, 'success');
    // ポイントも付くように、クーポンの持ち主を会員として読み込む(まだ誰も読み込んでいないときだけ)
    if (!crmMember?.personId && res.personId) lookupCrmMemberByPersonId(res.personId).catch(() => {});
    return true;
  };
  useEffect(() => {
    if (!takeoutCouponItem?.coupon) return;
    const { discountYen, reason } = computeCouponDiscount(takeoutCouponItem.coupon, takeoutCouponLines);
    if (discountYen === Number(takeoutCouponItem.amount || 0)) return;
    const state = { discountType: takeoutDiscountType, discountValue: takeoutDiscountValue, selected: takeoutSelectedDiscount };
    const next = discountYen > 0
      ? mergeCouponIntoDiscount(state, buildCouponDiscountItem({ code: takeoutCouponItem.couponCode, coupon: takeoutCouponItem.coupon, personId: takeoutCouponItem.couponPersonId }, discountYen), { replace: true }).next
      : removeCouponFromDiscount(state);
    if (!next) return;
    setTakeoutDiscountType(next.type);
    setTakeoutDiscountValue(next.value);
    setTakeoutSelectedDiscount(next.selected);
    if (discountYen <= 0 && takeoutCart.length > 0) setPosMessage(`${couponReasonMessage(reason, takeoutCouponItem.coupon)} クーポンを外しました。`, 'error');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takeoutCouponLines]);

  // お釣りON金券(voucher_payment×定型金額×allowsChange)の額面が支払残額を超えた分を現金お釣りで返す。
  // お釣りはON金券の額面合計が上限(OFF金券・クーポン由来の超過は従来どおり切り捨て)。
  const takeoutVoucherChangeAmount = useMemo(() => {
    if (takeoutDiscountType !== 'amount') return 0;
    const base = Number(takeoutSubtotalAfterLine || 0);
    const overflow = Math.max(0, (Number(takeoutDiscountValue) || 0) - base);
    if (overflow <= 0) return 0;
    const items = Array.isArray(takeoutSelectedDiscount?.items) && takeoutSelectedDiscount.items.length > 0
      ? takeoutSelectedDiscount.items
      : takeoutSelectedDiscount ? [takeoutSelectedDiscount] : [];
    const changeEligibleFace = items
      .filter((item) => (
        item?.accountingCategory === 'voucher_payment' &&
        item?.allowsChange === true &&
        (item?.type || 'amount') === 'amount'
      ))
      .reduce((sum, item) => sum + Math.max(0, Number(item.amount ?? item.value) || 0), 0);
    return Math.min(overflow, changeEligibleFace);
  }, [takeoutDiscountType, takeoutDiscountValue, takeoutSubtotalAfterLine, takeoutSelectedDiscount]);

  const takeoutCartTotal = useMemo(() => (
    Math.max(Number(takeoutSubtotalAfterLine || 0) - Number(takeoutDiscountAmount || 0), 0)
  ), [takeoutSubtotalAfterLine, takeoutDiscountAmount]);

  // 割引・金券・売掛で支払額が0になった会計。支払い方法の選択は不要になり、
  // 「会計を確定」ボタン1つで確定する(内部的には売掛系(credit)として記録=従来の全額売掛と同じ)。
  const takeoutZeroPayable = takeoutCart.length > 0
    && Number(takeoutCartRawTotal) > 0
    && Number(takeoutCartTotal) === 0;

  const takeoutDiscountLabel = useMemo(() => {
    if (takeoutDiscountType === 'none' || takeoutDiscountAmount <= 0) return '未設定';

    if (takeoutSelectedDiscount?.label) return takeoutSelectedDiscount.label;

    if (takeoutSelectedDiscount?.name) {
      if (takeoutSelectedDiscount.type === 'amount') {
        return `${takeoutSelectedDiscount.name} × ${Number(takeoutSelectedDiscount.quantity || takeoutSelectedDiscount.count || 1)}枚`;
      }

      return takeoutSelectedDiscount.name;
    }

    if (takeoutDiscountType === 'percent') {
      return `${Number(takeoutDiscountValue) || 0}%割引`;
    }

    return `¥${Number(takeoutDiscountValue || 0).toLocaleString()} 値引き`;
  }, [takeoutDiscountAmount, takeoutDiscountType, takeoutDiscountValue, takeoutSelectedDiscount]);

  // 右ペイン最上段のサマリ用。割引の中身を「区分/券名」で解像度高く出す。
  // 例: 売掛・金券/おまっち、販促費/○○、10%割引。名称の「×N枚」は金額が別途出るため除去。
  const takeoutDiscountSummaryLabel = useMemo(() => {
    const category = takeoutSelectedDiscount?.accountingCategory || 'sales_discount';
    const name = String(takeoutSelectedDiscount?.name || '')
      .replace(/\s*[×✕xX]\s*\d+\s*枚\s*$/, '')
      .trim();
    if (category === 'voucher_payment') return name ? `売掛・金券/${name}` : '売掛・金券';
    if (category === 'promo_expense') return name ? `販促費/${name}` : '販促費';
    if (name) return name;
    if (takeoutDiscountType === 'percent') return `${Number(takeoutDiscountValue) || 0}%割引`;
    return '割引';
  }, [takeoutSelectedDiscount, takeoutDiscountType, takeoutDiscountValue]);

  const takeoutChangeAmount = useMemo(() => (
    Math.max((Number(takeoutPaymentAmount) || 0) - Number(takeoutCartTotal || 0), 0)
  ), [takeoutCartTotal, takeoutPaymentAmount]);

  const selectedTakeoutPaymentMethodOption = useMemo(
    () => TAKEOUT_PAYMENT_METHOD_OPTIONS.find((option) => option.id === takeoutPaymentMethod) || null,
    [takeoutPaymentMethod]
  );

  const TakeoutPaymentIcon = selectedTakeoutPaymentMethodOption?.icon || null;
  // 現金預かりを入れたままカード/QRタブへ移ったら「現金＋カード/QR」の分割会計にする。
  const takeoutPaymentSplit = useMemo(
    () => computePaymentSplit(takeoutPaymentMethod, takeoutPaymentAmount, takeoutCartTotal),
    [takeoutPaymentMethod, takeoutPaymentAmount, takeoutCartTotal]
  );
  const takeoutPaymentActionLabel = takeoutPaymentSplit.isSplit
    ? getSplitActionLabel(takeoutPaymentSplit.otherMethod)
    : (selectedTakeoutPaymentMethodOption?.buttonLabel || '支払い方法を選択してください');
  const takeoutPaymentActionClassName = selectedTakeoutPaymentMethodOption?.actionClassName || 'bg-gray-300 text-gray-500';

  // お客様モニターへ今のカートを送る(モニターが無い店では何も書かない)。
  useEffect(() => {
    if (!storeId) return;
    publishCustomerDisplayCart(storeId, {
      lines: takeoutCartLineFigures.map(({ item, figures }) => ({
        name: item.name,
        quantity: item.quantity,
        amount: Number(figures.includedNet ?? figures.includedRaw ?? 0),
        discount: Number(figures.discountMoney || 0)
      })),
      subtotal: takeoutCartRawTotal,
      discount: Math.max(0, Number(takeoutCartRawTotal || 0) - Number(takeoutCartTotal || 0)),
      total: takeoutCartTotal,
      received: takeoutPaymentAmount
    });
  }, [storeId, takeoutCartLineFigures, takeoutCartRawTotal, takeoutCartTotal, takeoutPaymentAmount]);

  const addTakeoutCartItem = (menuItem) => {
    if (!menuItem?.id) return;

    setTakeoutCart((current) => addToCartLines(current, {
      id: menuItem.id,
      name: menuItem.name || '未設定商品',
      categoryId: menuItem.category || menuItem.categoryId || '',
      categoryName: menuItem.categoryName || 'カテゴリー未設定',
      takeoutPrice: Number(menuItem.takeoutPrice || 0)
    }, 1));
  };

  const updateTakeoutCartQuantity = (itemId, delta) => {
    setTakeoutCart((current) => (
      current
        .map((item) => {
          if (item.id !== itemId) return item;

          const currentQuantity = Number(item.quantity || 0);
          // 割引した行はロック。数量を増やさない（減らす・削除はできる）。
          if (delta > 0 && item.lineDiscount) return item;
          const nextQuantity = Math.max(currentQuantity + delta, 0);

          // 在庫制限は POS_ENFORCE_STOCK_LIMIT で一括ON/OFF。棚卸し中など在庫が
          // 未確立(0/不正確)の段階では false にして数量を増やせるようにする。
          // 追加パス・+ボタンの disabled と条件を揃える。
          if (
            POS_ENFORCE_STOCK_LIMIT &&
            registerMode === 'pos' &&
            item.sourceType === 'retail' &&
            delta > 0 &&
            nextQuantity > Number(item.stockQuantity || 0)
          ) {
            setPosMessage(`${item.name || '商品'} は在庫数 ${Number(item.stockQuantity || 0)} 点を超えて追加できません。`, 'error');
            return item;
          }

          return { ...item, quantity: nextQuantity };
        })
        .filter((item) => Number(item.quantity || 0) > 0)
    ));
  };

  const removeTakeoutCartItem = (itemId) => {
    const next = takeoutCart.filter((item) => item.id !== itemId);
    setTakeoutCart(next);
    // POSで最後の1品を消したら「クリア」と同じ挙動でレジ初期画面(履歴)へ戻す。
    if (next.length === 0 && registerMode === 'pos') {
      setTakeoutPaymentAmount('');
      setTakeoutPaymentMethod('');
      setActivePosHoldId('');
      setIsTakeoutMode(false);
      setPosMessage('仮伝票をクリアしました。', 'success');
    }
  };

  // 商品個別割引(percent)を対象カート行に適用/解除する。
  // targetQuantity が行の数量より少なければ、その点数だけ別の行に分けて割引する。
  const applyLineDiscount = (itemId, lineDiscount, targetQuantity) => {
    setTakeoutCart((current) => applyDiscountToCartLines(current, itemId, lineDiscount, targetQuantity));
  };

  // 割引を外す。同じ商品の定価の行があればそこへ戻して1行にする。
  const clearLineDiscount = (itemId) => {
    setTakeoutCart((current) => clearDiscountInCartLines(current, itemId));
  };

  const lineDiscountTarget = useMemo(
    () => takeoutCart.find((item) => item.id === lineDiscountTargetId) || null,
    [takeoutCart, lineDiscountTargetId]
  );

  const holdCurrentPosCart = () => {
    if (registerMode !== 'pos' || takeoutCart.length === 0) {
      setPosMessage('保留する商品がありません。', 'error');
      return;
    }

    const now = new Date();
    const holdId = activePosHoldId || `hold-${now.getTime()}`;
    const holdTotal = takeoutCart.reduce((sum, item) => (
      sum + Number(item.takeoutPrice || 0) * Number(item.quantity || 0)
    ), 0);

    const hold = {
      id: holdId,
      version: POS_HOLD_STORAGE_VERSION,
      title: `保留 ${now.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}`,
      cart: takeoutCart,
      // 再会計の途中で保留しても、呼び戻した会計に元伝票との紐付けが残るようにする。
      ...(recheckoutSource ? { recheckoutSource } : {}),
      totalAmount: Number(holdTotal),
      itemCount: takeoutCart.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
      createdAt: activePosHoldId
        ? (posHolds.find((item) => item.id === activePosHoldId)?.createdAt || now.toISOString())
        : now.toISOString(),
      updatedAt: now.toISOString()
    };

    const nextHolds = [
      hold,
      ...posHolds.filter((item) => item.id !== holdId)
    ].slice(0, 20);

    savePosHolds(nextHolds);
    clearCrmMember(); // 保留にしたら会員も解除(呼び戻し時に読み直す)
    setTakeoutCart([]);
    setTakeoutPaymentAmount('');
    setTakeoutPaymentMethod('');
    setActivePosHoldId('');
    // 会計画面から履歴(保留タブ)へ切り替え、保留できたことを確認できるようにする。
    setIsTakeoutMode(false);
    setPosMessage('仮伝票を保留しました。', 'success');
  };

  const restorePosHold = async (holdId) => {
    const hold = posHolds.find((item) => item.id === holdId);
    if (!hold) return;

    if (takeoutCart.length > 0 && !(await appConfirm('現在の仮伝票を置き換えて、保留を復帰しますか？', { okLabel: '復帰する' }))) {
      return;
    }

    // 復帰した保留はカートへ移すので保留リストからは削除する(二重表示を防ぐ)。
    // 復帰後のカートは通常の作業カート扱い(再度保留すれば新規保留として登録)。
    savePosHolds(posHolds.filter((item) => item.id !== holdId));

    setTakeoutCart(Array.isArray(hold.cart) ? hold.cart : []);
    setRecheckoutSource(hold.recheckoutSource || null);
    // 保留カートにgroom会計依頼の明細が含まれていたら紐付けを復元する
    // (復元できないと会計してもcheckoutRequestがpaidにならず一覧に残り続けるため)。
    const heldGroomRequestId = (Array.isArray(hold.cart) ? hold.cart : [])
      .map((item) => String(item.id || '').match(/^groomreq:(.+):\d+$/)?.[1])
      .find(Boolean) || null;
    setActiveCheckoutRequest(
      heldGroomRequestId
        ? (checkoutRequests.find((request) => request.id === heldGroomRequestId) || null)
        : null
    );
    if (registerMode === 'pos') setIsTakeoutMode(true);
    setTakeoutPaymentAmount('');
    setTakeoutPaymentMethod('');
    setActivePosHoldId('');
    setPosMessage(`${hold.title || '保留'} を復帰しました。`, 'success');
  };

  // 「取消してカートに戻す」: 履歴で全額取消が確定した会計の明細・割引・会員をカートへ読み込む。
  // 単価は会計時の値のまま。原価・在庫管理の有無は会計明細に無いので商品docから補う。
  // 金券・売掛・全額売掛は戻さない(券を受け取り直してから入れ直す)。
  const loadRecheckoutIntoCart = async ({ transactions = [], entries = [] } = {}) => {
    const productIds = [...new Set(entries
      .filter((entry) => entry?.item?.sourceType === 'retail')
      .map((entry) => String(entry.item.productId || '').replace(/^product:/, ''))
      .filter(Boolean))];
    const productsById = new Map();
    await Promise.all(productIds.map(async (productId) => {
      try {
        const snap = await getDoc(doc(db, 'stores', storeId, 'products', productId));
        if (snap.exists()) productsById.set(productId, snap.data());
      } catch (error) {
        console.warn('[recheckout] 商品の取得に失敗', productId, error);
      }
    }));
    const cart = buildRecheckoutCartItems(entries, productsById);
    if (cart.length === 0) throw new Error('戻せる商品がありません。');

    // 会員: 取消でポイントは残高へ戻っているので、読み直してから同じ数を使う。
    const original = transactions.length === 1 ? transactions[0] : null;
    const personId = transactions.map((tx) => tx?.personId).find(Boolean) || null;
    let member = null;
    clearCrmMember();
    if (personId) {
      member = await lookupCrmMemberByPersonId(personId).catch(() => null);
    }
    const redeemedPoints = Math.floor(Number(original?.crmPointsRedeemed) || 0);
    const pointsItem = member && redeemedPoints > 0
      ? buildRecheckoutPointsItem(redeemedPoints, (Number(original.crmPointsRedeemedYen) || redeemedPoints) / redeemedPoints, { original, storeSettings: settings })
      : null;
    // 伝票割引は1会計のときだけ戻す(束ねた複数会計は割引が会計ごとに違うため)。
    const { discount, skippedNames } = original
      ? buildRecheckoutDiscount(original.appliedDiscount, { pointsItem })
      : { discount: null, skippedNames: [] };
    if (!original && transactions.some((tx) => Number(tx?.discountAmount || 0) + Number(tx?.promoExpenseAmount || 0) + Number(tx?.voucherAmount || 0) > 0)) {
      skippedNames.push('伝票の割引');
    }
    if (personId && !member) skippedNames.push('会員');
    else if (redeemedPoints > 0 && !pointsItem) skippedNames.push('ポイント利用');

    clearTakeoutDiscount();
    setTakeoutCart(cart);
    if (discount) {
      setTakeoutDiscountType(discount.type);
      setTakeoutDiscountValue(discount.value);
      setTakeoutSelectedDiscount(discount.selected);
      if (pointsItem && discount.type === 'amount') setCrmPointsToUse(pointsItem.points);
    }
    const paidAt = original?.paidAt instanceof Date ? original.paidAt : null;
    const label = [
      paidAt ? paidAt.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '',
      `¥${transactions.reduce((sum, tx) => sum + Number(tx?.totalAmount || 0), 0).toLocaleString()}`
    ].filter(Boolean).join(' ');
    setRecheckoutSource({
      transactionIds: transactions.map((tx) => tx.id).filter(Boolean),
      label,
      skippedNames
    });
    setTakeoutPaymentAmount('');
    setTakeoutPaymentMethod('');
    setActivePosHoldId('');
    setIsTakeoutMode(true);
    setPosMessage(
      skippedNames.length > 0
        ? `カートに戻しました。${skippedNames.join('・')}は入れ直してください。`
        : 'カートに戻しました。直してから会計してください。',
      skippedNames.length > 0 ? 'error' : 'success'
    );
  };

  const deletePosHold = async (holdId) => {
    const hold = posHolds.find((item) => item.id === holdId);
    if (!hold) return;
    if (!(await appConfirm(`${hold.title || '保留'} を削除しますか？`, { okLabel: '削除する', tone: 'danger' }))) return;

    const nextHolds = posHolds.filter((item) => item.id !== holdId);
    savePosHolds(nextHolds);

    if (activePosHoldId === holdId) {
      setActivePosHoldId('');
    }

    setPosMessage('保留を削除しました。', 'success');
  };

  const clearActivePosHoldAfterPayment = () => {
    if (!activePosHoldId) return;

    const nextHolds = posHolds.filter((item) => item.id !== activePosHoldId);
    savePosHolds(nextHolds);
    setActivePosHoldId('');
  };

  // groom会計依頼を呼び出してカートに展開する(pending→claimed)。
  // 他レジとの競合はトランザクションの status/claimedBy 検査で防ぐ。
  // takeover: 他レジが呼出中のまま離れた伝票を、このレジへ引き継ぐ(元のレジのカートからは外れる)。
  const claimCheckoutRequest = async (request, { takeover = false } = {}) => {
    if (!storeId || !request?.id) return;
    const registerId = activeRegister?.id || 'pos';

    if (takeover) {
      const fromName = (storeSettings?.registers || []).find((register) => register.id === request.claimedBy)?.name || '他のレジ';
      if (!(await appConfirm(`${fromName} で呼出中の予約会計を、このレジに引き継ぎますか？\n${fromName} のカートからは外れます。`, { okLabel: '引き継ぐ' }))) {
        return;
      }
    }

    if (takeoutCart.length > 0 && !(await appConfirm('現在の仮伝票を置き換えて、予約会計を呼び出しますか？', { okLabel: '呼び出す' }))) {
      return;
    }

    try {
      await runTransaction(db, async (tx) => {
        const requestRef = doc(db, 'stores', storeId, 'checkoutRequests', request.id);
        const snap = await tx.get(requestRef);
        const data = snap.exists() ? snap.data() : null;
        if (!data || data.status === 'paid' || data.status === 'cancelled') {
          throw new Error('この伝票はすでに処理済みです。');
        }
        const claimedByOther = data.status === 'claimed' && data.claimedBy && data.claimedBy !== registerId;
        // 引き継ぎは「確認時点と同じレジが呼出中」の場合だけ(その間に別レジが取った分は奪わない)。
        if (claimedByOther && !(takeover && data.claimedBy === request.claimedBy)) {
          throw new Error('他のレジで処理中です。');
        }
        tx.update(requestRef, {
          status: 'claimed',
          claimedBy: registerId,
          claimedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          ...(claimedByOther ? { takenOverFrom: data.claimedBy, takenOverAt: serverTimestamp() } : {})
        });
      });
    } catch (error) {
      setPosMessage(error?.message || '呼出に失敗しました。', 'error');
      return;
    }

    // ポータルのメガネ会計は売り場を持たずに届く。売り場が無いと原価(売り場の原価率)が付かず
    // 日計の粗利から外れるので、この店の「メガネ」売り場に寄せる(送信側が指定していればそれを優先)。
    const karteSalesArea = request.source === 'core-karte'
      ? findGlassesSalesArea(productMasterSalesAreas, request)
      : null;
    setTakeoutCart((Array.isArray(request.lines) ? request.lines : []).map((line, index) => ({
      id: `groomreq:${request.id}:${index}`,
      sourceType: 'groom',
      name: line.name || (request.source === 'core-karte' ? 'メガネ' : 'トリミング'),
      categoryId: '',
      categoryName: request.source === 'core-karte' ? '予約会計(メガネ)' : '予約会計(Groom)',
      ...(karteSalesArea
        ? { salesAreaId: karteSalesArea.id || '', salesAreaName: karteSalesArea.name || '' }
        : {}),
      takeoutPrice: Number(line.unitPrice || 0),
      unitPrice: Number(line.unitPrice || 0),
      priceTaxIncluded: Number(line.unitPrice || 0),
      // 店内役務=標準税率。伝票側の taxRate(既定10)をそのまま採用する。
      taxRate: Number.isFinite(Number(line.taxRate)) && Number(line.taxRate) > 0 ? Number(line.taxRate) : 10,
      quantity: Number(line.qty || 1)
    })));
    setActiveCheckoutRequest(request);
    setActivePosHoldId('');
    setTakeoutPaymentAmount('');
    setTakeoutPaymentMethod('');
    clearTakeoutDiscount();
    setIsTakeoutMode(true);
    setPosMessage(`${request.customerName ? `${request.customerName} 様` : '予約会計'} を呼び出しました。`, 'success');
    // 予約会計が会員(personId)を運んでいたら会員バーに載せる。
    // ⚠これが無いとレジに会員が出ず、ポイント利用もできない（付与だけ裏で走る）。
    if (request.personId) {
      // ⚠中央CRM側に名前が無い顧客は displayName が空で「会員さま」になる。
      //   会計依頼は顧客名を持っているので、無い場合はそちらを表示に使う。
      lookupCrmMemberByPersonId(request.personId, { fallbackName: request.customerName || null })
        .then((found) => {
          if (found) {
            setPosMessage(`会員を読み込みました（利用可能 ${Number(found.pointBalance || 0).toLocaleString()}pt）`, 'success');
          }
        });
    }
  };

  // 呼出を解除して一覧(pending)へ戻す。カートに展開済みならカートも空にする。
  const releaseCheckoutRequest = async (request) => {
    if (!storeId || !request?.id) return;
    if (!(await appConfirm(`${request.customerName ? `${request.customerName} 様` : '予約会計'} の呼出を解除して一覧に戻しますか？`, { okLabel: '戻す' }))) return;

    try {
      await runTransaction(db, async (tx) => {
        const requestRef = doc(db, 'stores', storeId, 'checkoutRequests', request.id);
        const snap = await tx.get(requestRef);
        const data = snap.exists() ? snap.data() : null;
        if (!data || data.status !== 'claimed') return; // 既にpaid/cancelled/pendingなら何もしない
        tx.update(requestRef, {
          status: 'pending',
          claimedBy: null,
          claimedAt: null,
          updatedAt: serverTimestamp()
        });
      });
    } catch (error) {
      setPosMessage(error?.message || '呼出解除に失敗しました。', 'error');
      return;
    }

    if (activeCheckoutRequest?.id === request.id) {
      setActiveCheckoutRequest(null);
      setTakeoutCart((current) => current.filter((item) => !String(item.id || '').startsWith(`groomreq:${request.id}:`)));
    }
    setPosMessage('予約会計を一覧に戻しました。', 'success');
  };

  /**
   * 予約注文をレジのカートへ展開する。
   * ⚠ 単価は**注文時に保存した unitPrice** を使う。いまのメニュー価格ではない。
   *   注文後に値段を変えても、お客様に提示した額で会計するため。
   */
  const loadTakeoutOrderIntoCart = (order) => {
    const lines = Array.isArray(order.items) ? order.items : [];
    setTakeoutCart(lines.map((i) => ({
      id: String(i.menuItemId || ''),
      name: String(i.name || '商品'),
      categoryId: String(i.categoryId || ''),
      categoryName: categoryNameMap[i.categoryId] || 'カテゴリー未設定',
      takeoutPrice: Math.max(Number(i.unitPrice || 0), 0),
      quantity: Math.max(Number(i.quantity || 0), 0)
    })).filter((i) => i.id && i.quantity > 0));
    setActiveTakeoutOrder(order);
    setIsTakeoutOrderPickerOpen(false);
  };

  const closeTakeoutMode = () => {
    // ⚠ 予約注文の紐付けも外す。残すと、次の会計で無関係な注文が handed になる。
    setActiveTakeoutOrder(null);
    setIsTakeoutMode(false);
  };

  const handleSubmitTakeoutTransaction = async () => {
    if (!storeId || isTakeoutSubmitting || takeoutCart.length === 0) return;

    // ⚠ポイントの利用単位(例 500pt)に合わない充当になっていたら、決済や書き込みより前に止める。
    //   ポイント適用後にカートを減らすと、充当額が単位の倍数でなくなり(例 1,000pt→¥700充当)、
    //   Core が invalid_unit で拒否して会計確定の直前で止まる。適用し直してもらう。
    {
      const unit = Math.max(Math.floor(Number(crmMember?.redeem?.unit) || 1), 1);
      if (unit > 1 && crmPointsRedeemable > 0 && crmPointsRedeemable % unit !== 0) {
        alert(`ポイント（${unit}pt単位）の利用額がお会計に合わなくなりました。\n割引・ポイントの画面でポイント利用を一度「取り消す」→選び直してください。`);
        return;
      }
    }

    if (!takeoutPaymentMethod && !takeoutZeroPayable) {
      alert('支払い方法を選択してください');
      return;
    }

    if (!takeoutZeroPayable && takeoutPaymentMethod === 'cash' && (Number(takeoutPaymentAmount) || 0) < takeoutCartTotal) {
      alert('お預かり金額が不足しています');
      return;
    }

    setIsTakeoutSubmitting(true);

    try {
      // 支払額0(全額充当)の会計は支払い方法を選ばず「会計を確定」で確定するため、
      // 記録上は売掛系(credit)に寄せる(従来の全額売掛ワンタップと同じ扱い)。
      const effectivePaymentMethod = takeoutZeroPayable ? 'credit' : takeoutPaymentMethod;
      const selectedPaymentOption = TAKEOUT_PAYMENT_METHOD_OPTIONS.find((option) => option.id === effectivePaymentMethod);
      // 現金＋カード/QR の分割会計。成立時は payments[] に現金/カードの内訳を持たせて記録する。
      const paymentSplit = computePaymentSplit(effectivePaymentMethod, takeoutPaymentAmount, takeoutCartTotal);
      const paymentMethodLabel = paymentSplit.isSplit
        ? `現金＋${getSplitMethodLabel(paymentSplit.otherMethod)}`
        : effectivePaymentMethod === 'credit'
          ? '売掛'
          : (selectedPaymentOption?.label || effectivePaymentMethod);
      const paymentAmountNumber = effectivePaymentMethod === 'cash'
        ? Number(takeoutPaymentAmount || 0)
        : Number(takeoutCartTotal);
      const modeTax = resolveModeTaxSettings(storeSettings, registerMode === 'pos' ? 'pos' : 'order');
      const reducedTax = modeTax.reducedRate;
      const standardTax = modeTax.standardRate;
      const taxRounding = modeTax.rounding;
      const transactionRef = doc(collection(db, 'stores', storeId, 'transactions'));
      const sessionId = `takeout-${transactionRef.id}`;
      const nowIso = new Date().toISOString();
      const businessDate = nowIso.slice(0, 10);

      // 原価(掛け率)連鎖の解決。優先度: 商品個別原価 > 商品掛け率 > ブランド掛け率 > 仕入先掛け率 > カテゴリー原価率 > カテゴリーグループ原価率 > 売り場原価率。
      // 既存の掛け率(brand/supplier.defaultCostRate, product.supplierCostRate)は読むだけ(編集中の値は上書きしない)。
      const pickRate = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
      const brandById = new Map();
      (productMasterBrands || []).forEach((brand) => {
        if (brand?.id) brandById.set(String(brand.id), brand);
      });
      const supplierById = new Map();
      (productMasterSuppliers || []).forEach((supplier) => {
        if (supplier?.id) supplierById.set(String(supplier.id), supplier);
      });
      const salesAreaRateById = new Map();
      const salesAreaRateByName = new Map();
      (productMasterSalesAreas || []).forEach((area) => {
        const rate = pickRate(area?.costRate);
        if (rate === null) return;
        if (area.id) salesAreaRateById.set(String(area.id), rate);
        if (area.name) salesAreaRateByName.set(String(area.name), rate);
      });
      const categoryRateById = new Map();
      (productMasterCategories || []).forEach((category) => {
        const rate = pickRate(category?.costRate);
        if (rate !== null && category.id) categoryRateById.set(String(category.id), rate);
      });
      const groupRateById = new Map();
      (productMasterCategoryGroups || []).forEach((group) => {
        const rate = pickRate(group?.costRate);
        if (rate !== null && group.id) groupRateById.set(String(group.id), rate);
      });
      const resolveSalesAreaRate = (item) => {
        if (item.salesAreaId && salesAreaRateById.has(String(item.salesAreaId))) return salesAreaRateById.get(String(item.salesAreaId));
        if (item.salesAreaName && salesAreaRateByName.has(String(item.salesAreaName))) return salesAreaRateByName.get(String(item.salesAreaName));
        return null;
      };
      const resolveItemCost = (item) => {
        // 1) 商品個別原価(単価・登録あれば)＝正確な原価。
        const unitIncl = pickRate(item.productCostTaxIncludedUnit);
        if (unitIncl !== null) {
          const unitExcl = pickRate(item.productCostTaxExcludedUnit);
          return { source: 'product_cost', unitIncl, unitExcl: unitExcl !== null ? unitExcl : unitIncl, rate: null };
        }
        // 2) 掛け率連鎖。
        const brand = item.brandId ? brandById.get(String(item.brandId)) : null;
        const supplier = brand?.supplierId ? supplierById.get(String(brand.supplierId)) : null;
        const productRate = pickRate(item.productSupplierCostRate);
        if (productRate !== null) return { source: 'product_rate', rate: productRate };
        const brandRate = pickRate(brand?.defaultCostRate);
        if (brandRate !== null) return { source: 'brand_rate', rate: brandRate };
        const supplierRate = pickRate(supplier?.defaultCostRate);
        if (supplierRate !== null) return { source: 'supplier_rate', rate: supplierRate };
        const categoryRate = item.categoryId ? (categoryRateById.get(String(item.categoryId)) ?? null) : null;
        if (categoryRate !== null) return { source: 'category_rate', rate: categoryRate };
        const groupRate = item.categoryGroupId ? (groupRateById.get(String(item.categoryGroupId)) ?? null) : null;
        if (groupRate !== null) return { source: 'category_group_rate', rate: groupRate };
        const areaRate = resolveSalesAreaRate(item);
        if (areaRate !== null) return { source: 'sales_area_rate', rate: areaRate };
        return { source: null, rate: null };
      };

      // 商品ごとの税率・商品個別割引(percent)を適用して明細を作る。
      // totalPrice/salesTax* は個別割引後の税込/税抜/税。元の税込は originalLineTotal に保持。
      const items = takeoutCart.map((item) => {
        const quantity = Number(item.quantity || 1);
        const figures = computeCartLineFigures(item, modeTax, registerMode);
        const itemRate = figures.itemRate;
        const isReducedItem = figures.isReducedItem;
        const hasLineDiscount = Number(figures.discountMoney || 0) > 0;

        // 原価スナップ: 掛け率連鎖(商品原価>商品掛け率>ブランド>仕入先>売り場)で原価を算出して保存する。
        // 集計(日計)はこのスナップを読むため、ここで保存しないと粗利に入らない。
        const costInfo = resolveItemCost(item);
        const hasCost = costInfo.source !== null;
        let costTaxIncludedAmount = null;
        let costTaxExcludedAmount = null;
        let unitCostSnapshot = null;
        let costRateValue = null;
        if (costInfo.source === 'product_cost') {
          unitCostSnapshot = costInfo.unitIncl;
          costTaxIncludedAmount = Math.round(costInfo.unitIncl * quantity);
          costTaxExcludedAmount = Math.round(costInfo.unitExcl * quantity);
        } else if (costInfo.rate !== null && Number(figures.includedRaw) < 0) {
          // 値引き行(マイナス明細。メガネ会計のイベント割引等)は原価0。売価×率だと原価がマイナスになり
          // 粗利を過大にするため(原価は商品側の定価×率で既に計上済み)。
          costRateValue = costInfo.rate;
          unitCostSnapshot = 0;
          costTaxIncludedAmount = 0;
          costTaxExcludedAmount = 0;
        } else if (costInfo.rate !== null) {
          costRateValue = costInfo.rate;
          const costFraction = Math.max(0, Math.min(100, Number(costInfo.rate))) / 100;
          // 原価は「定価(割引前)×掛け率」で固定する。割引後(net)に掛けると値引き分だけ原価が
          // 過小＝粗利過大になり、セールでも原価率が変わらない不具合になるため baseRaw を使う。
          costTaxIncludedAmount = Math.round(figures.includedRaw * costFraction);
          costTaxExcludedAmount = Math.round(figures.baseRaw * costFraction);
          unitCostSnapshot = Math.round(Number(item.takeoutPrice || 0) * costFraction);
        }
        const grossProfitTaxIncluded = hasCost ? (figures.includedNet - costTaxIncludedAmount) : null;
        const grossProfitTaxExcluded = hasCost ? (figures.baseNet - costTaxExcludedAmount) : null;

        return {
          id: item.id,
          menuItemId: item.id,
          productId: item.productId || '',
          sourceType: item.sourceType || 'takeout',
          name: item.name || '未設定商品',
          categoryId: item.categoryId || '',
          categoryName: item.categoryName || 'カテゴリー未設定',
          salesAreaId: item.salesAreaId || '',
          salesAreaName: item.salesAreaName || '',
          categoryGroupId: item.categoryGroupId || '',
          categoryGroupName: item.categoryGroupName || '',
          // 分析「ブランド別」用。2026-10 以前の明細には無く、分析側で商品から補完している。
          brandId: item.brandId || '',
          brandName: item.brandName || '',
          unitPrice: Number(item.takeoutPrice || 0),
          quantity,
          totalPrice: figures.includedNet,
          originalLineTotal: figures.includedRaw,
          lineDiscount: hasLineDiscount
            ? {
                type: item.lineDiscount?.type === 'amount' ? 'amount' : 'percent',
                value: item.lineDiscount?.type === 'amount'
                  ? (Number(item.lineDiscount?.value) || figures.discountMoney)
                  : figures.discountPercent,
                amount: figures.discountMoney,
                discountId: item.lineDiscount?.discountId || null,
                name: item.lineDiscount?.name
                  || (item.lineDiscount?.type === 'amount'
                      ? `¥${Number(figures.discountMoney || 0).toLocaleString()}OFF`
                      : `${figures.discountPercent}%OFF`),
                accountingCategory: item.lineDiscount?.accountingCategory || 'sales_discount'
              }
            : null,
          barcode: item.barcode || '',
          sku: item.sku || '',
          stockQuantity: item.stockQuantity ?? null,
          isTakeout: isReducedItem,
          allowsTakeout: true,
          taxRate: itemRate,
          salesTaxRate: itemRate,
          salesTaxRateType: isReducedItem ? 'reduced' : 'standard',
          salesTaxIncludedAmount: figures.includedNet,
          salesTaxExcludedAmount: figures.baseNet,
          salesTaxAmount: figures.taxNet,
          taxIncludedAmount: figures.includedNet,
          // 原価スナップ(掛け率連鎖)。日計の粗利集計はこれを読む。costSource で原価の出所が分かる。
          costPrice: hasCost ? unitCostSnapshot : null,
          costRate: costRateValue,
          costSource: costInfo.source,
          costTaxIncludedAmount,
          costTaxExcludedAmount,
          grossProfitTaxIncluded,
          grossProfitTaxExcluded,
          status: 'paid',
          paymentStatus: 'paid',
          paidAtClient: nowIso
        };
      });

      // 税率ブロック別に集計。明細は個別割引適用後なので、ここで按分するのは全体割引のみ。
      const sumItemsBy = (predicate, key) => items
        .filter(predicate)
        .reduce((sum, it) => sum + Number(it[key] || 0), 0);
      const reducedInclRaw = sumItemsBy((it) => it.salesTaxRateType === 'reduced', 'salesTaxIncludedAmount');
      const standardInclRaw = sumItemsBy((it) => it.salesTaxRateType === 'standard', 'salesTaxIncludedAmount');
      const grossLineTotal = reducedInclRaw + standardInclRaw;
      // 課税ベース(reducedIncluded/standardIncluded)は settlement 分解後に算出する。
      // 全額方式: 金券/売掛・販促(settlement)は課税対象から差し引かず、売上値引きのみ控除する。

      const selectedAccountingAdjustmentItems = Array.isArray(takeoutSelectedDiscount?.items) && takeoutSelectedDiscount.items.length > 0
        ? takeoutSelectedDiscount.items
        : takeoutSelectedDiscount
          ? [{
              id: takeoutSelectedDiscount.id || null,
              name: takeoutSelectedDiscount.name || '',
              type: takeoutSelectedDiscount.type || takeoutDiscountType,
              value: Number(takeoutSelectedDiscount.value ?? takeoutDiscountValue) || 0,
              accountingCategory: takeoutSelectedDiscount.accountingCategory || 'sales_discount',
              allowsChange: takeoutSelectedDiscount.allowsChange === true,
              count: takeoutSelectedDiscount.type === 'amount'
                ? Number(takeoutSelectedDiscount.quantity || takeoutSelectedDiscount.count || 1)
                : 1,
              quantity: takeoutSelectedDiscount.type === 'amount'
                ? Number(takeoutSelectedDiscount.quantity || takeoutSelectedDiscount.count || 1)
                : 1,
              amount: Number(takeoutDiscountType === 'percent' ? takeoutDiscountAmount : takeoutDiscountValue || 0)
            }]
          : [];

      // お釣りON金券は「額面のうち支払いに充当した分」と「現金で返すお釣り」に分ける。
      // settlement配分は充当額(amount)で行い、額面(faceAmount)とお釣り(changeAmount)は明細に残して
      // 日計・レシートで「金券回収=額面」を出せるようにする。
      const voucherChangeAmountFinal = Math.max(0, Number(takeoutVoucherChangeAmount) || 0);
      let voucherChangeRemaining = voucherChangeAmountFinal;
      const adjustmentItemsWithChange = selectedAccountingAdjustmentItems.map((item) => {
        if (voucherChangeRemaining <= 0) return item;
        const isChangeEligible = item.accountingCategory === 'voucher_payment' &&
          item.allowsChange === true &&
          (item.type || 'amount') === 'amount';
        if (!isChangeEligible) return item;
        const face = Math.max(0, Number(item.amount) || 0);
        const change = Math.min(face, voucherChangeRemaining);
        voucherChangeRemaining -= change;
        return { ...item, faceAmount: face, changeAmount: change, amount: face - change };
      });

      const appliedDiscount = Number(takeoutDiscountAmount) > 0
        ? {
            id: takeoutSelectedDiscount?.id || null,
            name: takeoutDiscountLabel,
            type: takeoutSelectedDiscount?.type || takeoutDiscountType,
            value: Number(takeoutSelectedDiscount?.value ?? takeoutDiscountValue) || 0,
            count: takeoutSelectedDiscount?.type === 'amount'
              ? Number(takeoutSelectedDiscount?.quantity || takeoutSelectedDiscount?.count || 1)
              : 1,
            quantity: takeoutSelectedDiscount?.type === 'amount'
              ? Number(takeoutSelectedDiscount?.quantity || takeoutSelectedDiscount?.count || 1)
              : 1,
            amount: Number(takeoutDiscountAmount),
            accountingCategory: takeoutSelectedDiscount?.accountingCategory || 'sales_discount',
            items: adjustmentItemsWithChange
          }
        : null;

      // 値引き総額を会計区分(売上値引き/販促費/金券・売掛)に振り分ける。
      // テイクアウト経路は従来すべて discountAmount(売上値引き)に寄せていたが、
      // 全額売掛などは voucher_payment として日計で別枠集計する必要があるため分解する。
      // 商品個別割引(takeoutLineDiscountItems)も区分付きでここに合算する。
      const settlementByCategory = { sales_discount: 0, promo_expense: 0, voucher_payment: 0 };
      // 区分ごとの明細(名前つき)。日計の「割引/金券」欄は name をそのまま表示するため、
      // 全体割引名で集約せず「実際にその区分へ寄与した割引」の名前で残す。
      // (例: 商品の販促費30% と 支払のおまっちぇ を併用した際、販促費が「おまっちぇ」名義で
      //  表示される不具合の対策)
      const settlementItemsByCategory = { sales_discount: [], promo_expense: [], voucher_payment: [] };
      const totalSettlementAmount = Math.max(
        0,
        (Number(takeoutLineDiscountTotal) || 0) + (Number(takeoutDiscountAmount) || 0)
      );
      if (totalSettlementAmount > 0) {
        const combinedAdjustmentItems = [
          ...takeoutLineDiscountItems,
          ...adjustmentItemsWithChange
        ];
        const allocationItems = combinedAdjustmentItems.length > 0
          ? combinedAdjustmentItems
          : [{ accountingCategory: 'sales_discount', amount: totalSettlementAmount }];
        const rawItemsTotal = allocationItems.reduce(
          (sum, item) => sum + Math.max(Number(item.amount) || 0, 0),
          0
        );

        if (rawItemsTotal > 0) {
          // 合計が一致する通常ケースは按分せず各割引の金額をそのまま使う。
          // (按分すると 3850×(500/3850)=499.99999999999994 のような浮動小数点誤差で
          //  スタンプカード値引き500円が499円、最後の項目が3351円になる等のズレが出る)
          const isExactMatch = totalSettlementAmount === rawItemsTotal;
          let allocated = 0;
          allocationItems.forEach((item, index) => {
            const category = item.accountingCategory === 'promo_expense' || item.accountingCategory === 'voucher_payment'
              ? item.accountingCategory
              : 'sales_discount';
            const itemAmount = Math.max(Number(item.amount) || 0, 0);
            const isLast = index === allocationItems.length - 1;
            const portion = isExactMatch
              ? itemAmount
              : isLast
                ? totalSettlementAmount - allocated
                // 先に乗算してから除算する(比率を先に出すと誤差が乗る)。
                : Math.floor((totalSettlementAmount * itemAmount) / rawItemsTotal);
            settlementByCategory[category] += portion;
            allocated += portion;
            if (portion > 0 || Number(item.changeAmount) > 0) {
              settlementItemsByCategory[category].push({
                id: item.id || category,
                name: item.name
                  || (category === 'promo_expense'
                    ? '販促費'
                    : category === 'voucher_payment' ? '金券/売掛' : '値引き'),
                type: item.type || '',
                value: Number(item.value ?? portion) || 0,
                amount: portion,
                count: Number(item.count ?? 1) || 1,
                quantity: Number(item.quantity ?? item.count ?? 1) || 1,
                accountingCategory: category,
                // お釣りON金券: 額面(充当+お釣り)とお釣り額。日計は faceAmount を回収額として読む。
                ...(Number(item.changeAmount) > 0
                  ? {
                      faceAmount: Number(item.faceAmount) || portion + Number(item.changeAmount),
                      changeAmount: Number(item.changeAmount)
                    }
                  : {})
              });
            }
          });
        } else {
          settlementByCategory.sales_discount = totalSettlementAmount;
        }
      }

      const salesDiscountFinal = Math.max(0, settlementByCategory.sales_discount);
      const promoExpenseFinal = Math.max(0, settlementByCategory.promo_expense);
      const voucherFinal = Math.max(0, settlementByCategory.voucher_payment);
      const settlementAdjustmentTotalFinal = promoExpenseFinal + voucherFinal;
      const salesAmountBeforeSettlementFinal = Math.max(0, Number(takeoutCartRawTotal) - salesDiscountFinal);
      // 区分別の明細が取れていればそれを使う(名前が正しい)。取れないときだけ集約1件で補完する。
      const voucherItemsFinal = settlementItemsByCategory.voucher_payment.length > 0
        ? settlementItemsByCategory.voucher_payment
        : (voucherFinal > 0
          ? [{ id: 'voucher_payment', name: '金券/売掛', amount: voucherFinal, value: voucherFinal, count: 1, quantity: 1 }]
          : []);
      const promoExpenseItemsFinal = settlementItemsByCategory.promo_expense.length > 0
        ? settlementItemsByCategory.promo_expense
        : (promoExpenseFinal > 0
          ? [{ id: 'promo_expense', name: '販促費', amount: promoExpenseFinal, value: promoExpenseFinal, count: 1, quantity: 1 }]
          : []);

      // 全額方式(A): 課税ベース = 商品(税込) − 売上値引き − 販促費。金券/売掛は充当(満額課税)なので差し引かない。PosRegister と同一挙動。
      const taxableIncludedTotal = Math.max(0, salesAmountBeforeSettlementFinal - promoExpenseFinal);
      const discountRatio = grossLineTotal > 0 ? taxableIncludedTotal / grossLineTotal : 1;
      const reducedIncluded = Math.round(reducedInclRaw * discountRatio);
      const standardIncluded = Math.round(standardInclRaw * discountRatio);
      const reducedBreakdown = splitTaxIncludedAmount(reducedIncluded, reducedTax, taxRounding);
      const standardBreakdown = splitTaxIncludedAmount(standardIncluded, standardTax, taxRounding);
      const subTotalAmount = Number(reducedBreakdown.baseAmount) + Number(standardBreakdown.baseAmount);
      const totalTaxAmount = Number(reducedBreakdown.taxAmount) + Number(standardBreakdown.taxAmount);

      const taxSummary = {
        reducedTaxRate: Number(reducedTax),
        standardTaxRate: Number(standardTax),
        reducedTaxIncluded: Number(reducedIncluded),
        reducedTaxExcluded: Number(reducedBreakdown.baseAmount),
        reducedTaxAmount: Number(reducedBreakdown.taxAmount),
        standardTaxIncluded: Number(standardIncluded),
        standardTaxExcluded: Number(standardBreakdown.baseAmount),
        standardTaxAmount: Number(standardBreakdown.taxAmount)
      };

      const taxBreakdown = {
        reduced: {
          rate: Number(reducedTax),
          sales: Number(reducedIncluded),
          baseAmount: Number(reducedBreakdown.baseAmount),
          tax: Number(reducedBreakdown.taxAmount)
        },
        standard: {
          rate: Number(standardTax),
          sales: Number(standardIncluded),
          baseAmount: Number(standardBreakdown.baseAmount),
          tax: Number(standardBreakdown.taxAmount)
        }
      };

      const registerContext = getActiveRegisterContext(storeId, storeSettings?.registers, storeSettings?.departments);
      // 売上の部門/モードは「会計時のpos/orderトグル(=売上種別)」で決める。
      // registerId/Name(締め用)は物理レジ(registerContext)のまま。
      const saleMode = registerMode === 'pos' ? 'pos' : 'order';
      const saleDepartment = (() => {
        if (registerContext.registerMode === saleMode) {
          return {
            id: registerContext.departmentId || (saleMode === 'pos' ? 'retail' : 'restaurant'),
            name: registerContext.departmentName || (saleMode === 'pos' ? '物販' : '飲食')
          };
        }
        const dept = getAvailableDepartments(storeSettings?.departments).find((d) => d.registerMode === saleMode);
        return dept
          ? { id: dept.id, name: dept.name }
          : { id: saleMode === 'pos' ? 'retail' : 'restaurant', name: saleMode === 'pos' ? '物販' : '飲食' };
      })();
      const hasManualSale = items.some((item) => item?.sourceType === 'manual');
      const hasBarcodeSale = items.some((item) => item?.sourceType === 'barcode');
      const hasRetailSale = items.some((item) => item?.sourceType === 'retail');

      const salesSubChannel = registerMode === 'pos'
        ? hasManualSale
          ? 'pos_manual'
          : hasBarcodeSale
            ? 'pos_barcode'
            : hasRetailSale
              ? 'pos_product_master'
              : 'pos_sale'
        : 'order_takeout';

      const salesSubChannelLabel = registerMode === 'pos'
        ? hasManualSale
          ? '手入力販売'
          : hasBarcodeSale
            ? 'バーコード販売'
            : hasRetailSale
              ? '商品マスター販売'
              : 'POS販売'
        : 'テイクアウト注文会計';

      // 金券お釣りは現金ドロワーから出るため、現金マイナスの入金内訳として記録する。
      // 日計の入金内訳は payments[] を優先合算するので、現金内訳・ドロワー突合に自動で効く
      // (反対仕訳の現金払戻と同じ経路)。isVoucherChange はレシートの内訳表示で除外するための印。
      const paymentsForRecord = voucherChangeAmountFinal > 0
        ? [
            // お釣りが出る=金券が支払残額を全て充当した状態なので通常 takeoutCartTotal は 0 だが、
            // 万一残額があれば選択中の支払方法の入金として保持する(payments[]は日計で排他的に使われるため)。
            ...(paymentSplit.isSplit
              ? paymentSplit.payments
              : Number(takeoutCartTotal) > 0
                ? [{ method: effectivePaymentMethod, amount: Number(takeoutCartTotal) }]
                : []),
            { method: 'cash', amount: -voucherChangeAmountFinal, isVoucherChange: true }
          ]
        : (paymentSplit.isSplit ? paymentSplit.payments : null);

      const takeoutPaymentResultPayload = {
        totalAmount: Number(takeoutCartTotal),
        total: Number(takeoutCartTotal),
        paymentAmount: Number(paymentAmountNumber),
        amountPaid: Number(paymentAmountNumber),
        receivedAmount: Number(paymentAmountNumber),
        changeAmount: Number(effectivePaymentMethod === 'cash' ? takeoutChangeAmount : 0),
        change: Number(effectivePaymentMethod === 'cash' ? takeoutChangeAmount : 0),
        voucherChangeAmount: Number(voucherChangeAmountFinal),
        method: effectivePaymentMethod,
        paymentMethod: effectivePaymentMethod,
        paymentMethodLabel,
        payments: paymentsForRecord,
        isSplitPayment: paymentSplit.isSplit,
        transactionId: transactionRef.id,
        sessionId,
        tableId: 'takeout',
        tableDisplayName: registerMode === 'pos' ? 'POSレジ' : 'テイクアウト',
        tableName: registerMode === 'pos' ? 'POSレジ' : 'テイクアウト',
        isSessionComplete: true,
        canPrintReceipt: true,
        receiptType: 'takeout',
        receiptScopeLabel: registerMode === 'pos' ? 'POSレジ' : 'テイクアウト',
        title: '領収書',
        items,
        subTotal: Number(subTotalAmount),
        taxAmount: Number(totalTaxAmount),
        taxAmountReduced: Number(reducedBreakdown.taxAmount),
        taxAmountStandard: Number(standardBreakdown.taxAmount),
        taxRateReduced: Number(reducedTax),
        taxRateStandard: Number(standardTax),
        // レシートに税率別の税込対象額を出すため、会計伝票と同じ税内訳を渡す。
        taxBreakdown,
        taxSummary,
        discountAmount: Number(salesDiscountFinal),
        promoExpenseAmount: Number(promoExpenseFinal),
        voucherAmount: Number(voucherFinal),
        // 支払い内訳の券名(おまっち等)/販促名をレシートに出すため引き継ぐ(トースト印字/ブラウザ印刷)。
        vouchers: voucherItemsFinal,
        promoExpenseItems: promoExpenseItemsFinal,
        settlementAdjustmentTotal: Number(settlementAdjustmentTotalFinal),
        salesAmountBeforeSettlementAdjustments: Number(salesAmountBeforeSettlementFinal),
        lineDiscountTotal: Number(takeoutLineDiscountTotal) || 0,
        lineDiscountItems: takeoutLineDiscountItems,
        storeId,
        // ドロワー開放条件・自動印刷はレジモード別設定を見る。isTakeout だけだと POSレジの会計も
        // ORDER 扱いになり、POS側の「現金を含む会計だけ」が効かなかった【10-19】。
        registerMode: registerMode === 'pos' ? 'pos' : 'order',
        isTakeout: true,
        orderType: 'takeout',
        serviceType: 'takeout'
      };

      // groom会計依頼の呼出中で、その明細がまだカートに残っている場合のみ紐付ける
      // (呼出後に明細を全て消して別の会計をしたケースでは paid 化しない)。
      const groomRequestForPayment = activeCheckoutRequest &&
        takeoutCart.some((item) => String(item.id || '').startsWith(`groomreq:${activeCheckoutRequest.id}:`))
        ? activeCheckoutRequest
        : null;

      // 予約会計は、決済の前にまだこのレジが呼出中かを確かめる
      // (他レジに引き継がれた/会計済みの伝票を二重に売り上げないため)。
      if (groomRequestForPayment) {
        const requestSnap = await getDoc(doc(db, 'stores', storeId, 'checkoutRequests', groomRequestForPayment.id));
        const latest = requestSnap.exists() ? requestSnap.data() : null;
        const ownId = activeRegister?.id || 'pos';
        if (!latest || latest.status !== 'claimed' || (latest.claimedBy && latest.claimedBy !== ownId)) {
          setPosMessage(
            latest?.status === 'paid'
              ? 'この予約会計はすでに会計済みです。'
              : 'この予約会計は他のレジに引き継がれました。予約会計の明細をカートから外してからお会計してください。',
            'error'
          );
          return;
        }
      }

      // --- カード会計: この端末に割り当てた Stripe リーダーで決済 ---
      // レジに reader 割当があり支払いにカードが含まれる時のみ端末へ送る。
      // 未割当レジ/現金/QR/売掛は従来どおり(端末を通さない)。分割はカード分のみ。
      let stripePaymentIntentId = null;
      const takeoutCardAmount = paymentSplit.isSplit
        ? (paymentSplit.otherMethod === 'card' ? Number(paymentSplit.otherPortion) : 0)
        : (effectivePaymentMethod === 'card' ? Number(takeoutCartTotal) : 0);
      if (takeoutCardAmount > 0 && registerContext.stripeReaderId) {
        try {
          const cardResult = await term.runCardPayment({
            orderId: transactionRef.id,
            amount: takeoutCardAmount,
            registerId: registerContext.id,
          });
          stripePaymentIntentId = cardResult?.paymentIntentId || null;
        } catch (paymentError) {
          // 失敗/中止。モーダルが理由を表示済み。売上は記録せず中断(finally でロック解除)。
          return;
        }
      }

      const batch = writeBatch(db);

      batch.set(transactionRef, {
          sessionId,
          tableId: 'takeout',
          tableDisplayName: registerMode === 'pos' ? 'POSレジ' : 'テイクアウト',
          tableName: registerMode === 'pos' ? 'POSレジ' : 'テイクアウト',

          registerId: registerContext.id,
          registerName: registerContext.name,
          departmentId: saleDepartment.id,
          departmentName: saleDepartment.name,
          registerMode: saleMode,
          salesChannel: saleMode === 'pos' ? 'pos_register' : 'order_register',
          salesChannelLabel: saleMode === 'pos' ? 'POSレジ' : 'ORDERレジ',
          salesSubChannel,
          salesSubChannelLabel,

          orderType: 'takeout',
          serviceType: 'takeout',
          isTakeout: true,
          orderFlow: 'postpay',

          customerIds: ['takeout_guest'],
          customerSummaries: [{
            customerId: 'takeout_guest',
            orderIds: [],
            orderCount: 1,
            totalAmount: Number(takeoutCartTotal)
          }],

          items,
          guestCount: 0,

          periodId: 'takeout',
          periodName: 'テイクアウト',

          subTotal: Number(subTotalAmount),
          subtotal: Number(subTotalAmount),
          rawTotalAmount: Number(takeoutCartRawTotal),
          discountAmount: Number(salesDiscountFinal),
          promoExpenseAmount: Number(promoExpenseFinal),
          voucherAmount: Number(voucherFinal),
          voucherChangeAmount: Number(voucherChangeAmountFinal),
          // 履歴からの再印字でレシートにお預かり/おつりを出すため保存する(現金以外は釣銭0)。
          paymentAmount: Number(paymentAmountNumber),
          receivedAmount: Number(paymentAmountNumber),
          changeAmount: Number(effectivePaymentMethod === 'cash' ? takeoutChangeAmount : 0),
          settlementAdjustmentTotal: Number(settlementAdjustmentTotalFinal),
          salesAmountBeforeSettlementAdjustments: Number(salesAmountBeforeSettlementFinal),
          lineDiscountTotal: Number(takeoutLineDiscountTotal) || 0,
          lineDiscountItems: takeoutLineDiscountItems,
          promoExpenseItems: promoExpenseItemsFinal,
          vouchers: voucherItemsFinal,
          totalAmount: Number(takeoutCartTotal),
          totalPrice: Number(takeoutCartTotal),

          taxAmount: Number(totalTaxAmount),
          taxAmountReduced: Number(reducedBreakdown.taxAmount),
          taxAmountStandard: Number(standardBreakdown.taxAmount),
          taxRateReduced: Number(reducedTax),
          taxRateStandard: Number(standardTax),

          totalReducedIncl: Number(reducedIncluded),
          totalStandardIncl: Number(standardIncluded),

          taxSummary,
          taxBreakdown,

          discountType: takeoutDiscountType || 'none',
          discountValue: Number(takeoutDiscountValue) || 0,
          discountName: Number(takeoutDiscountAmount) > 0 ? takeoutDiscountLabel : '',
          discountDetail: appliedDiscount,
          appliedDiscount,
          appliedDiscounts: appliedDiscount ? [appliedDiscount] : [],

          paymentMethod: effectivePaymentMethod,
          paymentMethodGroup: effectivePaymentMethod,
          paymentMethodLabel,
          ...(paymentsForRecord ? { payments: paymentsForRecord } : {}),
          ...(paymentSplit.isSplit ? { isSplitPayment: true } : {}),
          ...(stripePaymentIntentId ? { stripePaymentIntentId, cardPaymentProvider: 'stripe_terminal' } : {}),

          timestamp: serverTimestamp(),
          paidAt: serverTimestamp(),
          businessDate,

          isPaid: true,

          // groom会計依頼との紐付け(②の売上→CRMポイント付与で personId/bookingId を使う)。
          ...(groomRequestForPayment ? {
            source: 'groom',
            sourceRequestId: groomRequestForPayment.id,
            groomBookingId: groomRequestForPayment.bookingId || null,
            groomTenantId: groomRequestForPayment.groomTenantId || null,
            personId: groomRequestForPayment.personId || null,
            crmLineUserId: groomRequestForPayment.lineUserId || null
          } : {}),

          // レジで読み込んだ会員(会員コード)。groom会計依頼が person を運んでいる場合はそちらを優先する。
          ...(!groomRequestForPayment?.personId && crmMember?.personId
            ? { personId: crmMember.personId, crmSource: 'member_code' }
            : {}),
          ...(crmPointsRedeemable > 0 ? { crmPointsRedeemed: crmPointsRedeemable, crmPointsRedeemedYen: crmPointsRedeemable * Math.max(Number(crmMember?.redeem?.yenPerPoint) || 1, 1) } : {}),
          // クーポン(LINE 配信)。取消で戻すときにコードを使う
          ...couponTransactionField(takeoutCouponItem),

          // 「取消してカートに戻す」からの打ち直し。元の(取消済み)会計のID。
          ...(recheckoutSource?.transactionIds?.length ? { recheckoutOf: recheckoutSource.transactionIds } : {})
        });

      // 元の会計にも打ち直した伝票を残す(履歴から行き来できるように)。金額・状態は触らない。
      (recheckoutSource?.transactionIds || []).forEach((originalId) => {
        batch.update(doc(db, 'stores', storeId, 'transactions', originalId), {
          recheckoutTransactionIds: arrayUnion(transactionRef.id),
          updatedAt: serverTimestamp()
        });
      });

      if (groomRequestForPayment) {
        batch.update(doc(db, 'stores', storeId, 'checkoutRequests', groomRequestForPayment.id), {
          status: 'paid',
          paidAt: serverTimestamp(),
          transactionId: transactionRef.id,
          updatedAt: serverTimestamp()
        });
      }

      const retailQuantityByProductId = new Map();
      const retailMetaByProductId = new Map();
      takeoutCart.forEach((item) => {
        if (item.sourceType !== 'retail' || !item.productId) return;
        if (item.inventoryUnmanaged) return; // 在庫管理をしない商品は減算しない(固定)
        const quantity = Math.max(Number(item.quantity || 0), 0);
        if (quantity <= 0) return;
        retailQuantityByProductId.set(
          item.productId,
          (retailQuantityByProductId.get(item.productId) || 0) + quantity
        );
        if (!retailMetaByProductId.has(item.productId)) {
          retailMetaByProductId.set(item.productId, {
            name: item.name || item.productName || '',
            productGroupId: item.productGroupId || item.groupId || ''
          });
        }
      });

      retailQuantityByProductId.forEach((quantity, productId) => {
        const productRef = doc(db, 'stores', storeId, 'products', productId);
        batch.update(productRef, {
          inventoryQuantity: increment(-quantity),
          quantity: increment(-quantity),
          lastPosSoldAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
        // ※stockMovements(販売監査ログ)は会計バッチに同梱しない。commit成立後の
        //   別バッチ(下部 movementBatch)で fire-and-forget に記録する(2026-08-14の会計失敗事故対策)。
      });

      // クーポンの使用済み(LINE 配信)。⚠ポイントより先に送る(ポイントが失敗したら戻せるように)。
      // 失敗したら会計を中断する(使用済み・期限切れ・別の端末で先に使われた等)。
      const couponForTx = takeoutCouponItem?.couponCode && Number(takeoutCouponItem.amount) > 0 ? takeoutCouponItem : null;
      if (couponForTx) {
        try {
          await crmRedeemCoupon({ code: couponForTx.couponCode, txId: transactionRef.id, discountYen: Number(couponForTx.amount) || 0 });
        } catch (couponError) {
          console.error('クーポン利用エラー:', couponError);
          setPosMessage(`クーポンを使えませんでした。${couponError?.message || ''}`, 'error');
          return; // 会計は確定しない
        }
      }

      // ポイント利用の確定。⚠必ず batch.commit() の直前(カード決済と同じスロット)。
      // ここで失敗したら会計を中断する。売上だけ確定してポイントが引かれない状態を作らない。
      if (crmMember?.personId && crmPointsRedeemable > 0) {
        try {
          await crmRedeemPoints({
            personId: crmMember.personId,
            points: crmPointsRedeemable,
            txId: transactionRef.id
          });
        } catch (redeemError) {
          // 残高不足・単位違反などは理由が分からないと直せないのでそのまま出す。
          console.error('ポイント利用エラー:', redeemError);
          if (couponForTx) crmRedeemCoupon({ code: couponForTx.couponCode, txId: transactionRef.id, refund: true }).catch(() => {});
          setPosMessage(`ポイントを利用できませんでした。${redeemError?.message || ''}`, 'error');
          return; // 会計は確定しない(伝票は未commitなので売上は立たない)
        }
      }

      try {
        await batch.commit();
      } catch (commitError) {
        // 伝票が残らなかったのでクーポンを使える状態に戻す(ポイントは従来どおり)
        if (couponForTx) crmRedeemCoupon({ code: couponForTx.couponCode, txId: transactionRef.id, refund: true }).catch(() => {});
        throw commitError;
      }

      // レジ(ORDER)のテイクアウトをキッチンディスプレイの注文カードに出す。
      // ⚠ 会計バッチには入れない。キッチン側の書き込みが失敗しても会計は成立させる
      //   (2026-08-14 の会計失敗事故と同じ理由)。失敗したら口頭で伝えてもらう。
      // ⚠ Web予約の受け渡し・再会計(取消→打ち直し)は作り直さない(既に作っている/作った分のため)。
      if (registerMode !== 'pos' && !activeTakeoutOrder?.id && !recheckoutSource) {
        const menuItemsById = {};
        (Array.isArray(menuItems) ? menuItems : []).forEach((menuItem) => {
          if (menuItem?.id) menuItemsById[String(menuItem.id)] = menuItem;
        });
        const kitchenOrder = buildRegisterTakeoutKitchenOrder({
          cart: takeoutCart,
          menuItemsById,
          transactionId: transactionRef.id,
          registerId: registerContext.id,
          registerName: registerContext.name,
          staffUid: getAuth().currentUser?.uid || '',
          customerName: crmMember?.displayName || ''
        });
        if (kitchenOrder) {
          addDoc(collection(db, 'stores', storeId, 'orders'), {
            ...kitchenOrder,
            timestamp: serverTimestamp(),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          }).catch((kitchenError) => {
            console.error('[PosMain] takeout kitchen order failed', kitchenError?.message);
            setPosMessage('会計は完了しました。キッチン表示に送れなかったので、キッチンへ口頭で伝えてください。', 'error');
          });
        }
      }

      // 店頭(retail)販売の在庫連動。棚卸し進行中なら棚卸しカウントへ反映し、
      // 在庫連携ON(prodのみ)なら販売後の在庫をShopifyへ反映する(関数側でゲート)。
      if (retailQuantityByProductId.size > 0) {
        const soldProductIds = [...retailQuantityByProductId.keys()];

        void (async () => {
          try {
            const activeStocktake = await getActiveStocktake(storeId);
            if (activeStocktake?.id) {
              const soldItems = [...retailQuantityByProductId.entries()]
                .map(([productId, quantity]) => ({ productId, quantity }));
              await applyStocktakeSaleAdjustment(storeId, activeStocktake.id, soldItems);
            }
          } catch (stocktakeError) {
            console.error('棚卸し連動エラー:', stocktakeError);
          }
        })();

        void (async () => {
          try {
            const idToken = await getAuth().currentUser?.getIdToken?.();
            if (idToken) {
              await pushInventoryToShopify({ storeId, productIds: soldProductIds, idToken });
            }
          } catch (shopifyError) {
            console.error('Shopify在庫反映エラー:', shopifyError);
          }
        })();

        // 販売による在庫減の監査ログ(stockMovements type=sale)。会計バッチには同梱しない:
        // ルール拒否や通信断で会計まで失敗した事故(2026-08-14)の再発防止で、commit成立後の
        // fire-and-forget とする(記録欠落は許容し、会計を人質にしない)。
        // 減算は increment のため before/after は持てず、負のdeltaと伝票/レジで追跡する。
        void (async () => {
          try {
            const movementBatch = writeBatch(db);
            retailQuantityByProductId.forEach((quantity, productId) => {
              const meta = retailMetaByProductId.get(productId) || {};
              movementBatch.set(doc(collection(db, 'stores', storeId, 'stockMovements')), {
                productId,
                productGroupId: meta.productGroupId || '',
                type: 'sale',
                quantity: -quantity,
                transactionId: transactionRef.id,
                registerId: registerContext.id,
                note: meta.name ? `POS販売(${meta.name})` : 'POS販売',
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp()
              });
            });
            await movementBatch.commit();
          } catch (movementError) {
            console.warn('販売履歴(stockMovements)の記録に失敗:', movementError);
          }
        })();
      }

      clearActivePosHoldAfterPayment();
      setRecheckoutSource(null);
      setActiveCheckoutRequest(null);
      // ⚠ Web予約の会計が成立したら受け渡し済みにする。ここで例外にしない。
      //   投げると、会計は通っているのにエラー表示になり二重会計を招く。
      if (activeTakeoutOrder?.id) {
        updateDoc(doc(db, 'stores', storeId, 'takeoutOrders', activeTakeoutOrder.id), {
          status: 'handed',
          handedAt: new Date(),
          updatedAt: new Date()
        }).catch((err) => {
          console.error('[PosMain] takeoutOrder handed 更新に失敗', err?.message);
        });
        setActiveTakeoutOrder(null);
      }
      clearCrmMember(); // 会員は会計ごとに解除(次のお客様に持ち越さない)
      setTakeoutCart([]);
      setTakeoutPaymentAmount('');
      setTakeoutPaymentMethod('');
      clearTakeoutDiscount();
      setIsTakeoutMode(false);
      onPaymentResult?.(takeoutPaymentResultPayload);
    } catch (error) {
      console.error('[PosMain] takeout transaction failed', {
        message: error?.message,
        code: error?.code,
        stack: error?.stack,
        error
      });
      alert(`テイクアウト会計の保存に失敗しました${error?.message ? `: ${error.message}` : ''}`);
    } finally {
      setIsTakeoutSubmitting(false);
    }
  };

  // 全額売掛/全額手入力の即会計フローは廃止。モーダルで「適用」した後、
  // 支払額0の会計は「会計を確定」ボタン(takeoutZeroPayable)で確定する。

  const getSessionByTableId = (tableId) => (
    displaySessions.find((session) => String(session.tableId) === String(tableId)) || null
  );

  const resetMoveMode = () => {
    setMovingSession(null);
    setMoveError('');
  };

  const moveSessionToTable = async ({ session, nextTableId }) => {
    if (!storeId || !session?.id || !nextTableId) return;

    const oldTableId = String(session.tableId || '').trim();
    const normalizedNextTableId = String(nextTableId || '').trim();

    const nextLayoutItem = layoutItems.find((item) =>
      item.type === 'table' &&
      String(item.label || '') === String(normalizedNextTableId)
    );

    const nextTableDisplayName = String(
      nextLayoutItem?.displayName || ''
    ).trim();

    if (!oldTableId || !normalizedNextTableId) return;

    if (oldTableId === normalizedNextTableId) {
      resetMoveMode();
      return;
    }

    const occupiedSession = getSessionByTableId(normalizedNextTableId);
    if (occupiedSession) {
      setMoveError(`テーブル ${normalizedNextTableId} は利用中です。空席を選んでください。`);
      return;
    }

    setIsMovingTable(true);
    setMoveError('');

    try {
      const batch = writeBatch(db);

      batch.set(doc(db, 'stores', storeId, 'tables', oldTableId), {
        tableId: oldTableId,
        currentSessionId: null,
        currentSessionStatus: 'idle',
        updatedAt: serverTimestamp()
      }, { merge: true });

      batch.set(doc(db, 'stores', storeId, 'tableSessions', oldTableId), {
        tableId: oldTableId,
        sessionId: null,
        status: 'idle',
        updatedAt: serverTimestamp(),
        movedToTableId: normalizedNextTableId,
        lastMovedSessionId: session.id,
        lastMovedAt: serverTimestamp()
      }, { merge: true });

      batch.delete(doc(db, 'stores', storeId, 'tableEntryGuards', oldTableId));

      batch.set(doc(db, 'stores', storeId, 'tables', normalizedNextTableId), {
        tableId: normalizedNextTableId,
        currentSessionId: session.id,
        currentSessionStatus: 'active',
        updatedAt: serverTimestamp()
      }, { merge: true });

      batch.set(doc(db, 'stores', storeId, 'tableSessions', normalizedNextTableId), {
        tableId: normalizedNextTableId,
        sessionId: session.id,
        status: 'active',
        updatedAt: serverTimestamp(),
        movedFromTableId: oldTableId,
        movedAt: serverTimestamp()
      }, { merge: true });

      batch.set(doc(db, 'stores', storeId, 'tableEntryGuards', normalizedNextTableId), {
        tableId: normalizedNextTableId,
        sessionId: session.id,
        movedFromTableId: oldTableId,
        updatedAt: serverTimestamp()
      }, { merge: true });

      batch.update(doc(db, 'stores', storeId, 'sessions', session.id), {
        tableId: normalizedNextTableId,
        tableNumber: normalizedNextTableId,
        tableDisplayName: nextTableDisplayName,
        tableName: nextTableDisplayName,
        movedFromTableId: oldTableId,
        movedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });

      const ordersQuery = query(
        collection(db, 'stores', storeId, 'orders'),
        where('sessionId', '==', session.id)
      );
      const ordersSnapshot = await getDocs(ordersQuery);
      ordersSnapshot.forEach((orderDoc) => {
      batch.update(orderDoc.ref, {
        tableId: normalizedNextTableId,
        tableNumber: normalizedNextTableId,
        tableDisplayName: nextTableDisplayName,
        tableName: nextTableDisplayName,
        updatedAt: serverTimestamp()
      });
      });

      const requestsQuery = query(
        collection(db, 'stores', storeId, 'serviceRequests'),
        where('sessionId', '==', session.id)
      );
      const requestsSnapshot = await getDocs(requestsQuery);
      requestsSnapshot.forEach((requestDoc) => {
      batch.update(requestDoc.ref, {
        tableId: normalizedNextTableId,
        tableNumber: normalizedNextTableId,
        tableDisplayName: nextTableDisplayName,
        tableName: nextTableDisplayName,
        updatedAt: serverTimestamp()
      });
      });

      await batch.commit();

      resetMoveMode();
    } catch (error) {
      console.error('[PosMain] moveSessionToTable failed', error);
      setMoveError('席移動に失敗しました。通信状況を確認して、もう一度お試しください。');
    } finally {
      setIsMovingTable(false);
    }
  };

  const handleApplyTableMenuOverride = async ({
    tableId,
    tableName,
    periodId,
    periodName,
    durationMinutes
  }) => {
    setMenuOverrideProcessing(true);

    try {
      await saveTableMenuOverride({
        storeId,
        tableId,
        tableName,
        periodId,
        periodName,
        durationMinutes
      });

      setMenuOverrideOpen(false);
    } catch (error) {
      console.error('Failed to save table menu override:', error);
      alert('時間帯メニューの変更に失敗しました。通信状況を確認して、もう一度お試しください。');
    } finally {
      setMenuOverrideProcessing(false);
    }
  };

  const handleTableAction = (tableId) => {
    const targetTableId = String(tableId || '').trim();
    if (!targetTableId) return;

    if (movingSession) {
      moveSessionToTable({
        session: movingSession,
        nextTableId: targetTableId
      });
      return;
    }

    const session = getSessionByTableId(targetTableId);
    if (session) {
      onSelectSession(session.id);
    }
  };

  const handleTableLongPress = (tableId) => {
    const targetTableId = String(tableId || '').trim();
    if (!targetTableId) return;

    const session = getSessionByTableId(targetTableId);

    // 空席を長押ししても移動元にはしない
    if (!session) return;

    setMovingSession(session);
    setMoveError('');
  };


  // バーコード/卓番号の確定処理(手入力Enter・グローバルスキャナ共通)。
  const processScannedValue = (raw) => {
    const normalizedInput = normalizeScannedCode(raw).trim();
    if (!normalizedInput) return;

    // クーポン(CP+12桁・LINE 配信)は割引として読み込む。
    if (isCouponScanCode(normalizedInput)) {
      applyTakeoutCoupon(normalizedInput);
      return;
    }

    // 会員バーコード(MB+12桁)は商品ではなく会員照会へ回す。
    if (/^MB\d{10,13}$/i.test(normalizedInput)) {
      lookupCrmMemberByCode(normalizedInput);
      return;
    }

    // POSレジ、またはテイクアウト会計中はバーコードを会計リストへ直接追加する。
    if (registerMode === 'pos' || isTakeoutMode) {
      // 商品として解決できなかった12桁数字は会員番号として照会する(商品が見つかる限り従来動作は不変)。
      addPosProductByCode(normalizedInput).then(async (result) => {
        // 追加済み / 候補選択中 / 在庫でブロック は案内不要。
        if (result !== 'notfound') return;
        // 12桁は会員番号の可能性がある。⚠**先に照会してから**案内を出すこと。
        //   先に案内を出して後で消すと、会員が当たる場合でも「見つかりませんでした」が
        //   一瞬見えてしまう(2026-10-07 ユーザー指摘)。
        //   12桁の商品バーコード(UPC-A)は少数で、外れた時の案内が1往復遅れるだけ。
        if (/^\d{12}$/.test(normalizedInput)) {
          const hit = await lookupCrmMemberByCode(normalizedInput, { silent: true });
          if (hit) return;
        }
        // ⚠桁数に関わらず必ず案内を出す(以前は12桁のときしか出ず、13桁=商品の98%は
        //   読めなくても無反応に近かった)。
        setScanNotFound(normalizedInput);
      });
      return;
    }
    void resolveOrderScan(normalizedInput);
  };

  // ORDER(イートイン): 卓として存在を確かめてから会計画面へ遷移する。
  // ⚠以前は入力値をそのまま sessionId として渡していたため、会員番号や打ち間違いでも
  //   「どこの卓でもない空の会計伝票」が開いてしまっていた。当たらなければ遷移しない。
  const resolveOrderScan = async (value) => {
    // お会計バーコード("OC"+卓番号+本人番号 / 旧: sessionId[.本人ID末尾])。本人が分かれば会計画面でその人の分を選択済みにする。
    const parsed = parseCheckoutBarcodeValue(value);
    const { sessionId: scannedSessionId, customerToken } = parsed;
    // 大文字小文字は区別しない(リーダー設定やCaps Lockで英字の大小が反転して届くことがある)。
    // 卓番号が複数の卓に当たる(ごくまれ)時は推測で開かない。
    if (parsed.sessionCode && displaySessions.filter((session) => sessionMatchesCheckoutScan(session.id, parsed)).length > 1) {
      setScanNotFound(value);
      return;
    }
    const lowered = value.toLowerCase();
    const matched = displaySessions.find((session) => (
      sessionMatchesCheckoutScan(session.id, parsed)
      || String(session.tableId || '').trim().toLowerCase() === lowered
      || String(session.tableNumber || '').trim().toLowerCase() === lowered
    ));
    if (matched) {
      onScanSession(matched.id, { customerToken });
      return;
    }

    // 購読が追いついていない直後のセッションもあるので、実データも一度だけ確認する。
    if (storeId && scannedSessionId && !scannedSessionId.includes('/')) {
      try {
        const snapshot = await getDoc(doc(db, 'stores', storeId, 'sessions', scannedSessionId));
        if (snapshot.exists() && snapshot.data()?.status === 'active') {
          onScanSession(scannedSessionId, { customerToken });
          return;
        }
      } catch (error) {
        // ID形式エラー等は「見つからない」として扱う(遷移はしない)。
      }
    }

    // 卓として当たらない数字は会員番号として照会する。
    if (/^\d{10,13}$/.test(value)) {
      const hit = await lookupCrmMemberByCode(value, { silent: true });
      if (hit) return;
    }

    setScanNotFound(value);
  };

  const handleScanSubmit = (event) => {
    event.preventDefault();
    if (!scanInput.trim()) return;
    processScannedValue(scanInput);
    setScanInput('');
  };

  // 箱のインクリメンタル検索(POSのみ)の候補。
  const [searchResults, setSearchResults] = useState([]);
  const [searchLoading, setSearchLoading] = useState(false);

  // スキャンはグローバル一本化: フォーカス位置に関係なくスキャナ読取をカートへ流す。
  // 検索窓(箱)にフォーカス中はグローバル側は捕捉せず(入力欄を壊さない)、箱自身の
  // バッファ式ハンドラ(posScanKeyDown)がスキャン速度を検出してカートへ流す。
  useGlobalBarcodeScanner({
    // 別タブ(日計/分析/設定)へ移動中は keep-alive で裏に残るため、非アクティブ時は捕捉しない。
    // ORDER(イートイン)もお会計バーコード/卓番号を検索窓にカーソルが無くても読めるようにする。
    active: isActive,
    onScan: processScannedValue
  });

  // 箱フォーカス中のスキャン: 高速連続入力はバッファして1回でカート確定。
  // 低速の手入力(検索)はそのまま onChange に通す(検索に使う)。
  const posScanKeyDown = useScannerBufferedInput({
    commit: (value) => {
      processScannedValue(value);
      setScanInput('');
      setSearchResults([]);
    }
  });

  // 入力に応じて searchKeywords を前方一致で引き候補表示(250msデバウンス)。
  useEffect(() => {
    if (registerMode !== 'pos' || isTakeoutMode || !storeId) { setSearchResults([]); setSearchLoading(false); return undefined; }
    const term = scanInput.trim().toLowerCase();
    if (term.length < 2) { setSearchResults([]); setSearchLoading(false); return undefined; }

    let cancelled = false;
    setSearchLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const productsRef = collection(db, 'stores', storeId, 'products');
        const snapshot = await getDocs(query(productsRef, where('searchKeywords', 'array-contains', term), limit(20)));
        if (cancelled) return;
        setSearchResults(snapshot.docs.map((docSnap) => buildResolvedPosProduct({ id: docSnap.id, ...docSnap.data() })));
      } catch (error) {
        if (!cancelled) setSearchResults([]);
        console.error('[pos search]', error);
      } finally {
        if (!cancelled) setSearchLoading(false);
      }
    }, 250);

    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [scanInput, registerMode, isTakeoutMode, storeId]);

  const handleMouseDown = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragging(true);
  };

  useEffect(() => {
    const handleMouseMove = (event) => {
      if (!isDragging || !containerRef.current) return;

      const containerWidth = containerRef.current.offsetWidth;
      const newRatio = (event.clientX / containerWidth) * 100;

      if (newRatio > 30 && newRatio < 75) {
        setSplitRatio(newRatio);
      }
    };

    const handleMouseUp = () => {
      setIsDragging(false);
    };

    if (isDragging) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging]);

  useEffect(() => {
    if (!mapWrapperRef.current) return undefined;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setMapDimensions({
          width: Math.floor(entry.contentRect.width),
          height: Math.floor(entry.contentRect.height)
        });
      }
    });

    resizeObserver.observe(mapWrapperRef.current);
    return () => resizeObserver.disconnect();
  }, [viewMode]);

  // 中央の会計リスト列。POSレジ・ORDERテイクアウトの両方で共有する。
  const renderTakeoutCartColumn = () => (
    <div className="flex min-h-0 min-w-0 flex-col bg-white">
      <div className={`shrink-0 border-b border-gray-100 px-4 pb-4 ${registerMode === 'pos' ? 'pt-3' : 'pt-4'}`}>
        {registerMode === 'pos' ? (
          // POSは税込合計を右の会計パネルに集約。ここは 割引・売掛 / 保留 / クリア (+ドロワー) の横並び。
          // ドロワーは iPadアプリ・権限があるときだけ出るので、grid ではなく flex で並べる。
          // iPad横でも改行しないよう文字は折り返さず、文字の長さに応じて幅を配る。クリアは×だけの正方形。
          // 幅1120px未満(iPad 第9世代の横など)では文字のアイコンを隠して1行に収める。
          <div className="flex gap-1.5 max-[1119px]:[&>button:not([data-clear])>svg]:hidden">
            <button
              type="button"
              onClick={() => setShowTakeoutDiscountModal(true)}
              disabled={takeoutCart.length === 0}
              className={`flex h-11 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-xl border px-1 text-xs font-black transition-all active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${
                takeoutDiscountAmount > 0
                  ? 'border-ui bg-ui-50 text-ui'
                  : 'border-ui-100 bg-white text-ui hover:bg-ui-50'
              }`}
            >
              <Percent size={14} className="shrink-0" />
              割引・売掛
            </button>
            <button
              type="button"
              onClick={holdCurrentPosCart}
              disabled={takeoutCart.length === 0}
              className="flex h-11 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-gray-200 bg-white px-1 text-xs font-black text-gray-900 transition-all hover:bg-gray-50 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <PauseCircle size={14} className="shrink-0" />
              保留する
            </button>
            <EventDepositButton
              storeId={storeId}
              mode="pos"
              iconSize={14}
              onResult={(result) => setPosMessage(result.message, result.type)}
              className="flex h-11 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-gray-200 bg-white px-1 text-xs font-black text-gray-900 transition-all hover:bg-gray-50 active:scale-95"
            />
            <CashDrawerButton
              storeId={storeId}
              mode="pos"
              iconSize={14}
              onResult={(result) => setPosMessage(result.message, result.type)}
              className="flex h-11 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-gray-200 bg-white px-1 text-xs font-black text-gray-900 transition-all hover:bg-gray-50 active:scale-95"
            />
            {/* クリアは会計を消す操作なので、押し間違えにくい一番右に置く。 */}
            <button
              type="button"
              onClick={async () => {
                // 再会計の途中は元の会計がもう取消済み。クリアすると売上が消えたままになるので確かめる。
                if (recheckoutSource && !(await appConfirm(
                  '元の会計は取消済みです。クリアすると、打ち直さないままになります。クリアしますか？',
                  { okLabel: 'クリアする', tone: 'danger' }
                ))) return;
                clearCrmMember(); // 会計を破棄したら会員も解除
                setTakeoutCart([]);
                setTakeoutPaymentAmount('');
                setTakeoutPaymentMethod('');
                setActivePosHoldId('');
                setIsTakeoutMode(false); // クリアで履歴表示へ戻る(×ボタン廃止に伴う戻り導線)
                setPosMessage('仮伝票をクリアしました。', 'success');
              }}
              disabled={takeoutCart.length === 0}
              data-clear
              title="クリア"
              aria-label="仮伝票をクリア"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-500 shadow-sm transition-all hover:bg-gray-50 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X size={18} strokeWidth={2.5} />
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setShowTakeoutDiscountModal(true)}
              disabled={takeoutCart.length === 0}
              className={`flex h-11 shrink-0 items-center gap-2 rounded-xl border px-4 text-sm font-black transition-all active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 ${
                takeoutDiscountAmount > 0
                  ? 'border-ui-100 bg-ui-50 text-ui shadow-sm'
                  : 'border-ui-100 bg-ui-50 text-ui hover:border-ui-100 hover:bg-ui-50'
              }`}
            >
              <Percent size={16} />
              割引・売掛
            </button>

            <div className="text-right">
              {takeoutDiscountAmount > 0 && (
                <div className="mb-1 flex items-center justify-end gap-2 text-xs font-black text-ui">
                  <span className="max-w-[160px] truncate">{takeoutDiscountLabel}</span>
                  <span className="font-mono">-¥{takeoutDiscountAmount.toLocaleString()}</span>
                </div>
              )}
              <div className="text-xs font-black text-gray-500">税込合計</div>
              <div className="font-mono text-3xl font-black text-gray-900">
                ¥{takeoutCartTotal.toLocaleString()}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {recheckoutSource && takeoutCart.length > 0 && (
          <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold leading-snug text-amber-800">
            <div className="font-black">再会計中：元の会計{recheckoutSource.label ? `（${recheckoutSource.label}）` : ''}は取消済みです</div>
            {recheckoutSource.skippedNames?.length > 0 && (
              <div className="mt-0.5">{recheckoutSource.skippedNames.join('・')}は入れ直してください。</div>
            )}
          </div>
        )}
        {takeoutCart.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-gray-300">
            <ShoppingBag size={56} strokeWidth={1.5} />
            <p className="mt-3 text-sm font-black">
              商品を選択してください
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {takeoutCart.map((item) => {
              const lineAmount = Number(item.takeoutPrice || 0) * Number(item.quantity || 0);
              const linePct = item.lineDiscount?.type === 'percent'
                ? Math.max(0, Math.min(100, Number(item.lineDiscount.value) || 0))
                : 0;
              const lineDiscountInput = item.lineDiscount?.type === 'amount'
                ? Math.max(0, Math.min(lineAmount, Math.floor(Number(item.lineDiscount.value) || 0)))
                : (linePct > 0 ? Math.floor(lineAmount * (linePct / 100)) : 0);
              const lineNet = Math.max(0, lineAmount - lineDiscountInput);
              const hasLineDiscount = lineDiscountInput > 0;
              const isJustAdded = Boolean(lastAddedCartItem)
                && !item.lineDiscount
                && baseLineId(item.id) === lastAddedCartItem.baseId;
              return (
              <div
                key={item.id}
                ref={(el) => {
                  if (el) cartRowRefs.current.set(item.id, el);
                  else cartRowRefs.current.delete(item.id);
                }}
                className={`rounded-2xl border p-4 transition-colors duration-500 ${
                  isJustAdded
                    ? 'border-ui bg-ui-50 ring-2 ring-ui-100' // 追加した商品=スチールブルー(いま操作している所)
                    : 'border-gray-100 bg-gray-50'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-black text-gray-800">
                      {item.name}
                    </div>
                    <div className="mt-1 text-xs font-bold text-gray-500">
                      ¥{Number(item.takeoutPrice || 0).toLocaleString()} / {item.categoryName}
                    </div>
                    {hasLineDiscount && (
                      <div className="mt-1 inline-flex items-center gap-1 rounded-md bg-ui-50 px-2 py-0.5 text-[11px] font-black text-ui">
                        <Percent size={11} />
                        {item.lineDiscount?.name
                          ? item.lineDiscount.name
                          : (item.lineDiscount?.type === 'amount'
                              ? `¥${lineDiscountInput.toLocaleString()}OFF`
                              : `${linePct}%OFF`)}
                        <span className="font-mono">-¥{lineDiscountInput.toLocaleString()}</span>
                      </div>
                    )}
                    {item.sourceType === 'retail' && (
                      <div className="mt-1 text-[11px] font-black text-gray-900">
                        商品マスター在庫対象 / 在庫 {Number(item.stockQuantity ?? 0).toLocaleString()} / 選択 {Number(item.quantity || 0).toLocaleString()}
                      </div>
                    )}
                    {item.sourceType === 'manual' && (
                      <div className="mt-1 text-[11px] font-black text-gray-500">
                        手入力商品 / 在庫対象外
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => removeTakeoutCartItem(item.id)}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white text-red-400 shadow-sm hover:bg-red-50 hover:text-red-500"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>

                <div className="mt-4 flex items-center justify-between gap-3">
                  <div className="flex items-center rounded-xl border border-gray-200 bg-white p-1 shadow-sm">
                    <button
                      type="button"
                      onClick={() => updateTakeoutCartQuantity(item.id, -1)}
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100"
                    >
                      <Minus size={15} />
                    </button>
                    <span className="w-10 text-center font-mono text-lg font-black text-gray-800">
                      {Number(item.quantity || 0)}
                    </span>
                    <button
                      type="button"
                      onClick={() => updateTakeoutCartQuantity(item.id, 1)}
                      title={item.lineDiscount ? '割引した行には足せません。商品を読むと定価の行に入ります' : undefined}
                      disabled={
                        Boolean(item.lineDiscount) || (POS_ENFORCE_STOCK_LIMIT &&
                        registerMode === 'pos' &&
                        item.sourceType === 'retail' &&
                        Number(item.quantity || 0) >= Number(item.stockQuantity || 0))
                      }
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-ui hover:bg-ui-50 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-white"
                    >
                      <Plus size={15} />
                    </button>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setLineDiscountMode(item.lineDiscount?.type === 'amount' ? 'amount' : 'percent');
                        setLineDiscountManualValue(
                          item.lineDiscount ? String(Number(item.lineDiscount.value) || '') : ''
                        );
                        setLineDiscountCategory(item.lineDiscount?.accountingCategory || 'sales_discount');
                        setLineDiscountTargetQty(Number(item.quantity || 0));
                        setLineDiscountTargetId(item.id);
                      }}
                      className={`flex h-9 items-center gap-1 rounded-lg border px-3 text-xs font-black transition-all active:scale-95 ${
                        hasLineDiscount
                          ? 'border-ui-100 bg-ui-50 text-ui'
                          : 'border-gray-200 bg-white text-gray-500 hover:border-ui-100 hover:bg-ui-50 hover:text-ui'
                      }`}
                    >
                      <Percent size={13} />
                      割引
                    </button>

                    <div className="text-right">
                      {hasLineDiscount && (
                        <div className="font-mono text-xs font-bold text-gray-500 line-through">
                          ¥{lineAmount.toLocaleString()}
                        </div>
                      )}
                      <div className={`font-mono text-lg font-black ${hasLineDiscount ? 'text-ui' : 'text-gray-900'}`}>
                        ¥{lineNet.toLocaleString()}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
    <div ref={containerRef} className="relative flex h-full select-none overflow-hidden bg-gray-100">
      {/* 左=残り全部。右(履歴)は日付操作まで1行に収まる幅を最低限確保する(iPad横で重ならないように) */}
      <div className="flex h-full min-w-[300px] flex-1 flex-col p-4 pr-1">
            {/* スキャン枠の上ラインを右ペインの白カード枠の上ラインに合わせる(両方とも各ペインのp-4=16px)。
                右はカード端=下のカート枠端で一直線。カード p-4 にして中の開くの右が下のクリアの右と揃う。 */}
        {/* 会員バー: 読み込み中は左ペイン最上部に常時表示する。
            ⚠会計せず放置すると次のお客様の会計に紐づく事故になるため、目立たせ・解除しやすくする。 */}
        {crmMember && (
          /* ランクがあればカードと同じメタリック、無ければ従来の緑。 */
          <div
            style={memberBarStyle(crmMember.rank)}
            className={`mb-2 flex shrink-0 items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-white shadow-md ${
              crmMember.rank ? '' : 'bg-gray-900'
            }`}
          >
            {/* 帯を押しても「詳細」と同じく、会員検索の詳細（携帯番号・手動付与・累計）を開く。 */}
            <button
              type="button"
              onClick={openCrmMemberDetail}
              title="会員の詳細を開く"
              className="flex min-w-0 items-center gap-3 text-left"
            >
              {crmMember.rank && (
                <span
                  className="shrink-0 rounded-md bg-black/25 px-2 py-0.5 text-[10px] font-black tracking-[0.12em]"
                  style={{ color: rankTheme(crmMember.rank)?.label }}
                >
                  {crmMember.rank.name}
                </span>
              )}
              <span className="truncate text-sm font-black">
                会員: {crmMember.displayName ? `${crmMember.displayName} 様` : '会員さま'}
              </span>
              <span className="shrink-0 rounded-full bg-white/20 px-2.5 py-0.5 text-xs font-black">
                利用可能 {crmMember.pointBalance.toLocaleString()}pt
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={openCrmMemberDetail}
              className="shrink-0 rounded-lg border border-white/60 px-3 py-1 text-xs font-black text-white transition hover:bg-white/15 active:scale-95"
            >
              詳細
            </button>
            <button
              type="button"
              onClick={() => clearCrmMember({ notify: true })}
              className="shrink-0 rounded-lg bg-white/90 px-3 py-1 text-xs font-black text-gray-900 transition hover:bg-white active:scale-95"
            >
              解除
            </button>
            </div>
          </div>
        )}
        <div className="mb-4 flex shrink-0 items-center gap-3">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-500 shadow-sm transition-all hover:border-gray-300 hover:bg-gray-50 hover:text-gray-700 active:scale-95"
              title="モード選択へ戻る"
              aria-label="モード選択へ戻る"
            >
              <ChevronLeft size={20} />
            </button>
          )}
          <div className="flex-1 rounded-xl bg-white px-4 py-3.5 shadow-sm">
            <form onSubmit={handleScanSubmit} className="flex items-center gap-2">
              <div className="relative flex-grow">
                <Barcode className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                <input
                  ref={inputRef}
                  type="text"
                  value={scanInput}
                  // POSは商品名(日本語)でも検索するため生テキスト。ORDERは卓番号/バーコードなので従来通り正規化。
                  onChange={(event) => { if (scanCandidates.length > 0) setScanCandidates([]); setScanInput(registerMode === 'pos' ? event.target.value : normalizeScannedCode(event.target.value)); }}
                  onKeyDown={posScanKeyDown}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-11 w-full rounded-xl pl-11 pr-11 text-base font-bold outline-none focus:border-ui"
                  placeholder={registerMode === 'pos' ? '商品名 / 品番 / バーコードで検索・スキャン...' : '卓番号・バーコードをスキャン...'}
                />
                {(scanInput !== '' || scanCandidates.length > 0) && (
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { setScanInput(''); setSearchResults([]); setScanCandidates([]); }}
                    className="absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center"
                    aria-label="検索語を消す"
                  >
                    {/* 検索窓の×は全アプリ共通の形(SearchField と同じ)【AKUTOブランド基準 10-11】 */}
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-gray-100 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900">
                      <X size={14} strokeWidth={2.5} />
                    </span>
                  </button>
                )}
                {(scanCandidates.length > 0 || (registerMode === 'pos' && scanInput.trim().length >= 2 && (searchLoading || searchResults.length > 0))) && (
                  <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-[28rem] overflow-auto rounded-lg border border-gray-200 bg-white shadow-xl">
                    {(scanCandidates.length > 0 ? scanCandidates : searchResults).map((product) => {
                      const variantDetail = [product.size, product.colorName].map((v) => String(v || '').trim()).filter(Boolean).join(' / ');
                      const outOfStock = POS_ENFORCE_STOCK_LIMIT && Number(product.resolvedStock ?? 0) <= 0;
                      return (
                        <button
                          key={product.id}
                          type="button"
                          disabled={outOfStock}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => { addPosProductToCart(product); setScanInput(''); setSearchResults([]); setScanCandidates([]); }}
                          className="flex w-full items-center justify-between gap-3 border-b border-gray-100 px-3 py-2.5 text-left hover:bg-ui-50 active:bg-ui-50 disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-bold text-gray-900">{product.name || '商品'}</span>
                            <span className="block truncate text-xs text-gray-500">
                              {variantDetail ? `${variantDetail} ・ ` : ''}
                              {[product.barcode, product.sku || product.productCode].filter(Boolean).join(' / ') || 'コードなし'}
                            </span>
                          </span>
                          <span className="shrink-0 text-right">
                            <span className="block text-sm font-black text-gray-800">¥{Number(product.resolvedPrice || 0).toLocaleString()}</span>
                            <span className="block text-[10px] font-bold text-gray-500">在庫 {Number(product.resolvedStock ?? 0).toLocaleString()}{outOfStock ? '（なし）' : ''}</span>
                          </span>
                        </button>
                      );
                    })}
                    {scanCandidates.length === 0 && searchLoading && searchResults.length === 0 && (
                      <div className="px-3 py-2 text-sm text-gray-500">検索中...</div>
                    )}
                    {scanCandidates.length === 0 && !searchLoading && searchResults.length === 0 && (
                      <div className="px-3 py-2 text-sm text-gray-500">一致する商品がありません</div>
                    )}
                  </div>
                )}
              </div>
              <button
                type="submit"
                title="開く"
                aria-label="開く"
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-white transition-colors ${
                  'bg-gray-900 hover:bg-gray-800' /* 主ボタン=黒(レジの種類で色を変えない) */
                }`}
              >
                <Search size={18} />
              </button>
              {/* 会計が無くても使えるように、スキャン枠の隣に常設する
                  （ポイントカードのご案内は会計の前後どちらでも起きる）。
                  ⚠POS・ORDER の**両方**に出す。ポイントカードのご案内は卓のお客様にも行う。 */}
              <button
                type="button"
                onClick={() => setMemberSearchOpen(true)}
                title="会員検索・携帯番号の登録"
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 text-xs font-black text-gray-900 transition-colors hover:bg-gray-100 active:scale-95"
              >
                <User size={16} strokeWidth={2.8} />
                会員検索
              </button>
            </form>
          </div>
        </div>

        <div className="relative flex flex-grow flex-col overflow-hidden rounded-xl bg-white shadow-sm">
          {!isTakeoutMode && registerMode !== 'pos' && (
            <div className="z-10 flex items-center justify-between gap-3 border-b bg-gray-50 p-3 font-bold text-gray-700">
              <span>{`利用中テーブル (${displaySessions.length})`}</span>
              {registerMode !== 'pos' && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMenuOverrideOpen(true)}
                    className="flex h-9 items-center gap-2 rounded-lg border border-ui-100 bg-white px-3 text-xs font-black text-ui transition-colors hover:bg-ui-50 active:scale-95"
                  >
                    <Clock size={15} />
                    時間帯メニュー変更
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsTakeoutMode(true)}
                    className="flex h-9 items-center gap-2 rounded-lg border border-ui-100 bg-white px-3 text-xs font-black text-ui transition-colors hover:bg-ui-50 active:scale-95"
                  >
                    <ShoppingBag size={15} />
                    {registerMode === 'pos' ? 'POSレジ' : 'テイクアウト注文'}
                  </button>

                  {/* 店外イベントの売上をまとめて入金する(カートを通さない)。 */}
                  <EventDepositButton
                    storeId={storeId}
                    mode={registerMode}
                    onResult={(result) => setPosMessage(result.message, result.type)}
                    className="flex h-9 items-center gap-2 rounded-lg border border-ui-100 bg-white px-3 text-xs font-black text-ui transition-colors hover:bg-ui-50 active:scale-95"
                  />

                  <button
                    type="button"
                    onClick={openStaffOrderTerminal}
                    className="flex h-9 items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 text-xs font-black text-gray-800 transition-colors hover:bg-gray-50 active:scale-95"
                  >
                    <ClipboardList size={15} />
                    スタッフ注文
                  </button>
                  <CashDrawerButton
                    storeId={storeId}
                    mode={registerMode}
                    onResult={(result) => setPosMessage(result.message, result.type)}
                    className="flex h-9 items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 text-xs font-black text-gray-800 transition-colors hover:bg-gray-50 active:scale-95"
                  />
                </div>
              )}
            </div>
          )}

          <div className="relative flex-grow overflow-hidden bg-gray-100" ref={mapWrapperRef}>

            {registerMode === 'pos' ? (
              <div className="flex h-full min-h-0 flex-col bg-gray-50">
                {/* iPad小画面でもカートを広く見せるため、売り場カラムは細め(約1/3)・カートを中央で広く。 */}
                <div className="grid min-h-0 flex-1 grid-cols-[minmax(96px,1fr)_minmax(0,2fr)] gap-0">
                  <div className="min-h-0 overflow-y-auto border-r border-gray-100 bg-gray-50/70 px-4 pb-4 pt-3">
                    {/* よく売る商品をワンタップで出せるお気に入り(モーダル)。売り場ボタンの一番上に配置。 */}
                    <button
                      type="button"
                      onClick={() => setFavoritesModalOpen(true)}
                      className="mb-2 flex h-11 w-full items-center gap-2 rounded-xl border border-gray-700 bg-gray-800 px-2.5 text-left shadow-sm transition-all hover:bg-gray-900 active:scale-[0.99]"
                    >
                      <Star size={16} className="shrink-0 text-gray-200" />
                      <span className="text-xs font-black leading-tight text-white">お気に入り</span>
                    </button>

                    {productMasterSalesAreas.length === 0 ? (
                      <div className="mb-4 rounded-xl border border-dashed border-gray-200 bg-white p-3 text-center text-[11px] font-bold text-gray-500">
                        売り場が未登録です。商品マスター設定で追加してください。
                      </div>
                    ) : (
                      <div className="mb-4 grid grid-cols-1 gap-1.5">
                        {sortedSalesAreas.map((salesArea) => (
                          <button
                            key={salesArea.id || salesArea.name}
                            type="button"
                            onClick={() => setUncodedSalesArea(salesArea)}
                            className="flex min-h-[48px] items-center rounded-xl border border-gray-200 bg-white px-2.5 py-2 text-left shadow-sm transition-all hover:border-ui-100 hover:bg-ui-50 active:scale-[0.99]"
                          >
                            <span className="whitespace-normal break-words text-xs font-black leading-tight text-gray-800">
                              {salesArea.displayName || salesArea.name}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                  </div>

                  {renderTakeoutCartColumn()}
                </div>
              </div>
            ) : isTakeoutMode ? (
              <>
              <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl bg-white shadow-sm">
                <div className="flex shrink-0 items-center justify-between gap-3 border-b bg-gray-50 px-5 py-3">
                  <button
                    type="button"
                    onClick={closeTakeoutMode}
                    className="flex items-center rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-gray-500 shadow-sm transition-colors hover:text-gray-800"
                  >
                    <ChevronLeft size={18} className="mr-1" />
                    戻る
                  </button>

                {/* Webからの予約注文。⚠ キッチンで「準備できた」にした分だけ出る。
                    件数を必ず出す。0件のとき押せるだけだと「無いのか壊れているのか」
                    が分からない。 */}
                <button
                  type="button"
                  onClick={() => setIsTakeoutOrderPickerOpen(true)}
                  disabled={readyTakeoutOrders.length === 0}
                  className={`flex items-center gap-2 rounded-lg px-4 py-1.5 text-sm font-black shadow-sm transition-colors ${
                    readyTakeoutOrders.length > 0
                      ? 'bg-amber-500 text-white hover:bg-amber-600'
                      : 'cursor-not-allowed border border-gray-200 bg-white text-gray-300'
                  }`}
                >
                  <ShoppingBag size={16} />
                  テイクアウト予約注文
                  <span className={`rounded-full px-2 py-0.5 text-xs font-black ${
                    readyTakeoutOrders.length > 0 ? 'bg-white/25' : 'bg-gray-100 text-gray-500'
                  }`}>
                    {readyTakeoutOrders.length}
                  </span>
                </button>
                </div>

                <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 xl:grid-cols-2">
                  <div className="min-h-0 overflow-y-auto border-r border-gray-100 bg-gray-50/70 p-4">
                    <div className="mb-2 text-xs font-black uppercase tracking-widest text-gray-500">
                      カテゴリー
                    </div>
                    {takeoutCategories.length === 0 ? (
                      <div className="mb-5 rounded-2xl border border-dashed border-gray-200 bg-white p-4 text-center text-xs font-bold text-gray-500">
                        テイクアウト価格が設定された商品がありません。
                      </div>
                    ) : (
                      <div className="mb-5 grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => setTakeoutCategoryFilter('')}
                          className={`flex min-h-[56px] flex-col justify-center rounded-2xl border px-4 py-3 text-left text-sm font-black shadow-sm transition-all active:scale-[0.99] ${
                            takeoutCategoryFilter === ''
                              ? 'border-ui bg-ui text-white'
                              : 'border-gray-200 bg-white text-gray-800 hover:border-ui-100 hover:bg-ui-50'
                          }`}
                        >
                          すべて
                        </button>
                        {takeoutCategories.map((category) => (
                          <button
                            key={category.id || category.name}
                            type="button"
                            onClick={() => setTakeoutCategoryFilter(category.id)}
                            className={`flex min-h-[56px] flex-col justify-center rounded-2xl border px-4 py-3 text-left text-sm font-black shadow-sm transition-all active:scale-[0.99] ${
                              takeoutCategoryFilter === category.id
                                ? 'border-ui bg-ui text-white'
                                : 'border-gray-200 bg-white text-gray-800 hover:border-ui-100 hover:bg-ui-50'
                            }`}
                          >
                            <span className="leading-tight break-words">{category.name}</span>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="mb-3 text-xs font-black uppercase tracking-widest text-gray-500">
                      商品リスト
                    </div>

                    {filteredTakeoutMenuItems.length === 0 ? (
                      <div className="rounded-2xl border border-dashed border-gray-200 bg-white p-6 text-center">
                        <p className="text-sm font-black text-gray-500">
                          {takeoutMenuItems.length === 0
                            ? 'テイクアウト価格が設定された商品がありません。'
                            : 'このカテゴリーに商品がありません。'}
                        </p>
                        {takeoutMenuItems.length === 0 && (
                          <p className="mt-2 text-xs font-bold leading-relaxed text-gray-500">
                            メニュー設定で「テイクアウト価格」を入力すると、ここに表示されます。
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {filteredTakeoutMenuItems.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => addTakeoutCartItem(item)}
                            className="flex w-full items-center justify-between gap-3 rounded-2xl border border-gray-100 bg-white px-4 py-3 text-left shadow-sm transition-all hover:border-ui-100 hover:bg-ui-50 active:scale-[0.99]"
                          >
                            <div className="min-w-0">
                              <div className="truncate text-sm font-black text-gray-800">
                                {item.name || '未設定商品'}
                              </div>
                              <div className="mt-1 truncate text-[11px] font-bold text-gray-500">
                                {item.categoryName}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <span className="font-mono text-base font-black text-gray-900">
                                ¥{Number(item.takeoutPrice || 0).toLocaleString()}
                              </span>
                              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-gray-900 text-white">
                                <Plus size={17} strokeWidth={3} />
                              </span>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {renderTakeoutCartColumn()}
                </div>
              </div>
              </>
            ) : (
              <>

            {movingSession && (
              <div className="absolute left-4 right-4 top-4 z-20 rounded-2xl border border-ui-100 bg-white/95 p-4 shadow-xl backdrop-blur">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-black text-ui">
                      <MoveRight size={17} />
                      席移動モード
                    </div>
                    <p className="mt-1 text-sm font-bold text-gray-700">
                      {getTableDisplayLabel(movingSession)} から移動先の空席を選択してください。
                    </p>
                    {moveError && (
                      <p className="mt-2 text-xs font-bold text-red-500">
                        {moveError}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={resetMoveMode}
                    disabled={isMovingTable}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gray-100 text-gray-500 transition-colors hover:bg-gray-200 disabled:opacity-50"
                  >
                    <X size={17} />
                  </button>
                </div>
              </div>
            )}

            {viewMode === 'list' ? (
              <div className="grid h-full grid-cols-1 content-start gap-3 overflow-y-auto p-3 xl:grid-cols-2">
                {displaySessions.map((session) => {
                  const isMoveSource = movingSession?.id === session.id;

                  return (
                    <div
                      key={session.id}
                      className={`rounded-xl border bg-white p-3 text-left shadow-sm transition-all ${
                        isMoveSource ? 'border-ui ring-2 ring-ui-100' : 'hover:bg-ui-50'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectSession(session.id)}
                        className="flex w-full items-center justify-between text-left"
                      >
                        <div>
                          <span className="block text-lg font-bold">
                            {getTableDisplayLabel(session)}
                          </span>
                          <span className="text-xs text-gray-500">
                            {session.createdAt?.toLocaleTimeString?.() || '--:--'} 開始
                          </span>
                        </div>
                        <ChevronLeft className="rotate-180 text-gray-300" />
                      </button>

                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setMovingSession(session);
                          setMoveError('');
                          setViewMode('map');
                        }}
                        className={`mt-3 flex h-9 w-full items-center justify-center gap-2 rounded-lg text-xs font-black transition-all ${
                          isMoveSource
                            ? 'bg-ui text-white'
                            : 'bg-gray-100 text-gray-500 hover:bg-ui-50 hover:text-ui'
                        }`}
                      >
                        <MoveRight size={15} />
                        席移動
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
                {mapLoading ? (
                  <LoadingSpinner size={24} className="m-auto" />
                ) : (
                  mapDimensions.width > 0 &&
                  mapDimensions.height > 0 && (
                    <FloorMapCanvas
                      key={`map-${mapDimensions.width}-${mapDimensions.height}`}
                      mode="view"
                      items={layoutItems}
                      sessions={displaySessions}
                      orders={orders}
                      calls={calls}
                      checks={checks}
                      tableMenuOverrides={tableMenuOverrides}
                      width={mapDimensions.width}
                      height={mapDimensions.height}
                      darkTheme={false}
                      movingTableId={movingSession?.tableId || null}
                      onTableSelect={handleTableAction}
                      onTableLongPress={handleTableLongPress}
                    />
                  )
                )}
              </div>
            )}
              </>
            )}
          </div>
        </div>
      </div>

      <div className="relative z-20 -ml-2 mr-[-8px] flex w-4 items-center justify-center">
        <div
          className={`h-12 w-1.5 cursor-col-resize rounded-full shadow-sm transition-all ${
            isDragging ? 'scale-110 bg-ui' : 'bg-gray-300 hover:bg-gray-400'
          }`}
          onMouseDown={handleMouseDown}
        />
      </div>

      {/* POSは右(履歴・会計)を少し細くして、左の商品選択・仮伝票を広くする(iPad横で上のボタンが改行しないように)。
          最小幅は履歴の「履歴」ボタンと日付ステッパーが重ならない幅。ORDERは従来どおり。 */}
      <div
        style={{ width: registerMode === 'pos' ? `max(${96 - splitRatio}%, 440px)` : `max(${100 - splitRatio}%, 480px)` }}
        className="flex h-full shrink-0 flex-col p-4 pl-1"
      >
        {isTakeoutMode ? (
          <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl bg-white shadow-sm">
            {/* ヘッダー(POS会計タイトル)を廃止し縦を詰める。閉じる×は合計ボックス右上へ集約。
                body を縦flexにし、合計/支払い方法は固定・入力エリアを伸ばして下の隙間を無くす。 */}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
              <div className="mb-1.5 shrink-0 rounded-2xl border border-gray-200 bg-gray-50 px-4 pb-1 pt-2">
                <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-bold text-gray-500">
                  <span>商品 {takeoutCart.reduce((sum, item) => sum + Number(item.quantity || 0), 0).toLocaleString()}点</span>
                  {takeoutDiscountAmount > 0 && (
                    <span>{takeoutDiscountSummaryLabel} -¥{takeoutDiscountAmount.toLocaleString()}</span>
                  )}
                  {takeoutVoucherChangeAmount > 0 && (
                    <span className="text-ui">金券お釣り ¥{takeoutVoucherChangeAmount.toLocaleString()}</span>
                  )}
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-sm font-black text-gray-600">お支払い額</span>
                  <span className="min-w-0 truncate font-mono text-4xl font-black tracking-tight text-gray-900">
                    ¥{takeoutCartTotal.toLocaleString()}
                  </span>
                </div>
              </div>

              {/* 会員(ポイント)。会員バーコード(MB+番号)のスキャン、または番号入力で照会する。 */}
              <div className="mb-1.5 shrink-0 rounded-2xl border border-gray-200 bg-gray-100/50 px-3 py-2">
                {crmMember ? (
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-black text-gray-900">
                        {crmMember.displayName ? `${crmMember.displayName} 様` : '会員さま'}
                      </div>
                      <div className="text-[11px] font-bold text-gray-900">
                        利用可能 {crmMember.pointBalance.toLocaleString()}pt
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => clearCrmMember()}
                      className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-black text-gray-900 hover:bg-gray-100"
                    >
                      解除
                    </button>
                  </div>
                ) : (
                  <form
                    onSubmit={(e) => { e.preventDefault(); lookupCrmMemberByCode(crmCodeInput); setCrmCodeInput(''); }}
                    className="flex items-center gap-2"
                  >
                    <input
                      value={crmCodeInput}
                      onChange={(e) => setCrmCodeInput(e.target.value)}
                      inputMode="numeric"
                      placeholder="会員番号（スキャンも可）"
                      className="border-2 border-gray-200 bg-white hover:border-gray-300 min-w-0 flex-1 rounded-lg px-2 py-1.5 text-sm font-bold outline-none focus:border-ui"
                    />
                    <button
                      type="submit"
                      disabled={crmMemberBusy || !crmCodeInput.trim()}
                      className="shrink-0 rounded-lg bg-gray-900 px-3 py-1.5 text-xs font-black text-white disabled:opacity-40"
                    >
                      {crmMemberBusy ? '照会中…' : '照会'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMemberSearchOpen(true)}
                      className="shrink-0 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-black text-gray-900 hover:bg-gray-100"
                    >
                      検索
                    </button>
                  </form>
                )}
                {crmMemberMsg && (
                  <div className="mt-1 text-[11px] font-bold text-red-600">{crmMemberMsg}</div>
                )}
              </div>

              {!takeoutZeroPayable && (
                <div className="mb-[11.5px] mt-[5.5px] shrink-0">
                  <div className="grid grid-cols-3 gap-2">
                    {TAKEOUT_PAYMENT_METHOD_OPTIONS.map((method) => (
                      <button
                        key={method.id}
                        type="button"
                        onClick={() => setTakeoutPaymentMethod(method.id)}
                        className={`flex items-center justify-center gap-2 rounded-xl border py-2.5 text-sm font-black transition-all active:scale-[0.98] ${
                          takeoutPaymentMethod === method.id
                            ? method.activeClassName
                            : method.inactiveClassName
                        }`}
                      >
                        <method.icon size={15} />
                        {method.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {takeoutZeroPayable ? (
                <div className={`mb-3 mt-[5.5px] flex min-h-0 flex-1 flex-col items-center justify-center rounded-2xl border-2 border-dashed p-6 ${
                  registerMode === 'pos' ? 'border-ui-100 bg-ui-50/40' : 'border-ui-100 bg-ui-50/40'
                }`}>
                  <div className={`mb-4 flex h-20 w-20 items-center justify-center rounded-[1.75rem] bg-white shadow-sm ${
                    registerMode === 'pos' ? 'text-ui' : 'text-ui'
                  }`}>
                    <HandCoins size={44} strokeWidth={2.2} />
                  </div>
                  <p className="text-xl font-black text-gray-700">お支払いは不要です</p>
                  <p className="mt-2 text-center text-sm font-bold text-gray-500">
                    割引・金券・売掛で全額充当されています。
                    <br />
                    「会計を確定」を押すと会計が完了します。
                  </p>
                  {takeoutVoucherChangeAmount > 0 && (
                    <div className="mt-4 flex items-baseline gap-3 rounded-2xl bg-white px-5 py-3 shadow-sm">
                      <span className="text-sm font-bold text-gray-500">お釣り（現金）</span>
                      <span className="font-mono text-3xl font-black tracking-tight text-ui">
                        ¥{takeoutVoucherChangeAmount.toLocaleString()}
                      </span>
                    </div>
                  )}
                </div>
              ) : takeoutPaymentMethod === 'cash' ? (
                <div className="flex min-h-0 flex-1 flex-col pb-2">
                  <div className="mb-2 grid shrink-0 grid-cols-2 gap-2">
                    <div className="min-w-0 rounded-2xl border border-gray-200 bg-gray-50 px-3 py-2">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-bold text-gray-500">お預かり</span>
                        <span className="truncate text-right font-mono text-3xl font-black tracking-tight text-gray-900">
                          ¥{(Number(takeoutPaymentAmount) || 0).toLocaleString()}
                        </span>
                      </div>
                    </div>

                    <div className="min-w-0 rounded-2xl border border-gray-200 bg-gray-50 px-3 py-2">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-bold text-gray-500">おつり</span>
                        <span className={`truncate text-right font-mono text-3xl font-black tracking-tight ${takeoutChangeAmount < 0 ? 'text-red-500' : 'text-ui'}`}>
                          ¥{takeoutChangeAmount.toLocaleString()}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 4列均等。各行=クイック加算1つ＋数字3つ(行優先)。全ボタン同じ幅。 */}
                  <div className="grid min-h-[200px] flex-1 grid-cols-4 grid-rows-4 gap-1.5">
                    {[
                      { row: 1000, nums: [7, 8, 9] },
                      { row: 5000, nums: [4, 5, 6] },
                      { row: 10000, nums: [1, 2, 3] }
                    ].map(({ row, nums }) => (
                      <React.Fragment key={row}>
                        <button
                          type="button"
                          onClick={() => setTakeoutPaymentAmount((previous) => String((parseInt(previous, 10) || 0) + row))}
                          className="min-h-[50px] rounded-xl border border-gray-200 bg-white px-2 text-sm font-black text-gray-600 shadow-sm transition-all hover:bg-gray-50 active:scale-95"
                        >
                          +{row.toLocaleString()}
                        </button>
                        {nums.map((number) => (
                          <button
                            key={number}
                            type="button"
                            onClick={() => setTakeoutPaymentAmount((previous) => `${previous}${number}`)}
                            className="min-h-[50px] rounded-xl border border-gray-200 bg-white text-xl font-bold text-gray-700 shadow-sm transition-all hover:bg-gray-50 active:scale-95"
                          >
                            {number}
                          </button>
                        ))}
                      </React.Fragment>
                    ))}

                    <button
                      type="button"
                      onClick={() => setTakeoutPaymentAmount(String(takeoutCartTotal))}
                      className="min-h-[50px] rounded-xl border border-ui-100 bg-ui-50 px-2 text-sm font-black text-ui shadow-sm transition-all hover:bg-ui-50 active:scale-95"
                    >
                      ちょうど
                    </button>
                    <button
                      type="button"
                      onClick={() => setTakeoutPaymentAmount((previous) => `${previous}0`)}
                      className="min-h-[50px] rounded-xl border border-gray-200 bg-white text-xl font-bold text-gray-700 shadow-sm transition-all hover:bg-gray-50 active:scale-95"
                    >
                      0
                    </button>
                    <button
                      type="button"
                      onClick={() => setTakeoutPaymentAmount((previous) => `${previous}00`)}
                      className="min-h-[50px] rounded-xl border border-gray-200 bg-white text-lg font-bold text-gray-600 shadow-sm transition-all hover:bg-gray-50 active:scale-95"
                    >
                      00
                    </button>
                    <button
                      type="button"
                      onClick={() => setTakeoutPaymentAmount((previous) => previous.slice(0, -1))}
                      className="min-h-[50px] rounded-xl border border-red-100 bg-red-50 text-sm font-black text-red-500 shadow-sm transition-all hover:bg-red-100 active:scale-95"
                    >
                      削除
                    </button>
                  </div>
                </div>
              ) : (
                takeoutPaymentSplit.isSplit ? (
                  <div className="mb-3 flex min-h-[200px] flex-1 flex-col justify-center gap-3 rounded-2xl border-2 border-dashed border-ui-100 bg-ui-50/40 p-5">
                    <div className="mb-1 text-center text-sm font-black text-ui">
                      現金・{getSplitMethodLabel(takeoutPaymentSplit.otherMethod)}の分割会計
                    </div>
                    <div className="flex items-center justify-between rounded-2xl bg-white px-5 py-4 shadow-sm">
                      <span className="text-sm font-bold text-gray-500">現金預かり</span>
                      <span className="font-mono text-3xl font-black tracking-tight text-gray-900">
                        ¥{takeoutPaymentSplit.cashPortion.toLocaleString()}
                      </span>
                    </div>
                    <div className={`flex items-center justify-between rounded-2xl px-5 py-4 shadow-sm ${
                      takeoutPaymentSplit.otherMethod === 'qr' ? 'bg-[#9333EA] text-white' : 'bg-[#2563EB] text-white'
                    }`}>
                      <span className="text-sm font-bold opacity-90">
                        {getSplitMethodLabel(takeoutPaymentSplit.otherMethod)}支払い
                      </span>
                      <span className="font-mono text-3xl font-black tracking-tight">
                        ¥{takeoutPaymentSplit.otherPortion.toLocaleString()}
                      </span>
                    </div>
                    <p className="mt-1 text-center text-xs font-bold text-gray-500">
                      会計額 ¥{takeoutCartTotal.toLocaleString()} − 現金預かり ¥{takeoutPaymentSplit.cashPortion.toLocaleString()}
                    </p>
                  </div>
                ) : (
                <div className={`mb-3 flex min-h-[200px] flex-1 flex-col items-center justify-center rounded-2xl border-2 border-dashed ${
                  selectedTakeoutPaymentMethodOption?.panelClassName || 'border-gray-200 bg-gray-50 text-gray-500'
                }`}>
                  {!takeoutPaymentMethod && (
                    <>
                      <div className="mb-4 flex h-24 w-24 items-center justify-center rounded-[2rem] bg-white text-gray-300 shadow-sm">
                        <CreditCard size={52} />
                      </div>
                      <p className="text-xl font-black text-gray-700">支払い方法を選択</p>
                      <p className="mt-2 text-sm font-bold text-gray-500">
                        現金・カード・QRのいずれかを選んでください
                      </p>
                    </>
                  )}

                  {takeoutPaymentMethod && selectedTakeoutPaymentMethodOption && (
                    <>
                      <div className={`mb-4 flex h-28 w-28 items-center justify-center rounded-[2rem] ${selectedTakeoutPaymentMethodOption.panelIconClassName}`}>
                        {TakeoutPaymentIcon ? <TakeoutPaymentIcon size={64} strokeWidth={2.5} /> : <CreditCard size={64} strokeWidth={2.5} />}
                      </div>
                      <p className={`text-2xl font-black ${selectedTakeoutPaymentMethodOption.panelTitleClassName}`}>
                        {selectedTakeoutPaymentMethodOption.label}
                      </p>
                      <p className={`mt-2 text-sm font-bold ${selectedTakeoutPaymentMethodOption.panelTextClassName}`}>
                        {selectedTakeoutPaymentMethodOption.label}でテイクアウト注文を会計します。
                      </p>
                    </>
                  )}
                </div>
                )
              )}
            </div>

            <div className="shrink-0 border-t border-gray-200 bg-gray-50 p-3">
              <button
                type="button"
                disabled={
                  takeoutCart.length === 0 ||
                  isTakeoutSubmitting ||
                  (!takeoutZeroPayable && (
                    !takeoutPaymentMethod ||
                    (takeoutPaymentMethod === 'cash' && (Number(takeoutPaymentAmount) || 0) < takeoutCartTotal)
                  ))
                }
                onClick={handleSubmitTakeoutTransaction}
                className={`flex min-h-[56px] w-full items-center justify-center gap-3 rounded-xl px-3 text-lg font-black shadow-lg transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-500 disabled:shadow-none ${
                  takeoutZeroPayable
                    ? 'bg-gray-900 text-white hover:bg-gray-800 hover:shadow-xl'
                    : takeoutPaymentActionClassName
                }`}
              >
                <Check size={24} />
                {isTakeoutSubmitting
                  ? '会計処理中...'
                  : takeoutCart.length === 0
                    ? '商品を選択してください'
                    : takeoutZeroPayable
                      ? '会計を確定'
                      : takeoutPaymentActionLabel}
                {isTakeoutSubmitting && (
                  <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                )}
              </button>
            </div>
          </div>
        ) : (
          <PosTransactionHistoryPage
            storeId={storeId}
            ownRegisterId={activeRegister?.id}
            registers={allRegisters}
            posHolds={posHolds}
            onResumeHold={restorePosHold}
            onDeleteHold={deletePosHold}
            checkoutRequests={checkoutRequests}
            activeCheckoutRequestId={activeCheckoutRequest?.id || null}
            onClaimCheckoutRequest={claimCheckoutRequest}
            onReleaseCheckoutRequest={releaseCheckoutRequest}
            onRecheckout={registerMode === 'pos' ? loadRecheckoutIntoCart : null}
            isRecheckoutBlocked={takeoutCart.length > 0}
          />
        )}
      </div>
    </div>

    {/* 卓にも会員にも当たらなかったとき。以前は空の会計伝票へ遷移してしまっていた。 */}
    {scanNotFound && (
      <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
        <div className="w-full max-w-xs rounded-2xl bg-white p-6 text-center shadow-2xl">
          <h3 className="text-lg font-black text-gray-900">見つかりませんでした</h3>
          <p className="mt-3 break-all text-sm font-bold text-gray-500">
            「{scanNotFound}」に一致する卓・会員がありません。
          </p>
          <p className="mt-2 text-xs font-bold text-gray-500">
            卓番号と会員番号をご確認ください。
          </p>
          <button
            type="button"
            onClick={() => { setScanNotFound(''); inputRef.current?.focus(); }}
            className="mt-5 h-11 w-full rounded-xl bg-gray-900 text-sm font-black text-white transition hover:bg-black active:scale-95"
          >
            閉じる
          </button>
        </div>
      </div>
    )}

    {memberSearchOpen && (
      <PosMemberSearchModal
        storeId={storeId}
        onClose={() => { setMemberSearchOpen(false); setMemberSearchFocus(null); }}
        onLoadMember={loadSearchedMember}
        focusMember={memberSearchFocus}
        loadedPersonId={crmMember?.personId || ''}
      />
    )}

    <PosModals
      showSuccessModal={false}
      setShowSuccessModal={() => {}}
      lastTransaction={null}
      setPaymentAmount={setTakeoutPaymentAmount}
      showSplitModal={false}
      setShowSplitModal={() => {}}
      totalAmount={takeoutSubtotalAfterLine}
      rawTotalAmount={takeoutSubtotalAfterLine}
      splitCount={2}
      setSplitCount={() => {}}
      showDiscountModal={showTakeoutDiscountModal}
      setShowDiscountModal={setShowTakeoutDiscountModal}
      discounts={discounts}
      setDiscountType={setTakeoutDiscountType}
      setDiscountValue={setTakeoutDiscountValue}
      setSelectedDiscount={setTakeoutSelectedDiscount}
      discountQuantities={takeoutDiscountQuantities}
      setDiscountQuantities={setTakeoutDiscountQuantities}
      showAbortModal={false}
      setShowAbortModal={() => {}}
      abortReason="manual_abort"
      setAbortReason={() => {}}
      onConfirmAbort={() => {}}
      tableId="takeout"
      tableDisplayName="テイクアウト"
      selectedDiscount={takeoutSelectedDiscount}
      crmMember={crmMember}
      crmPointsToUse={crmPointsToUse}
      setCrmPointsToUse={setCrmPointsToUse}
      crmMaxUsablePoints={crmMaxUsablePoints}
      storeSettings={settings}
    />

    {lineDiscountTarget && (() => {
      const lineQuantity = Number(lineDiscountTarget.quantity || 0);
      const targetQty = Math.max(1, Math.min(lineQuantity, Number(lineDiscountTargetQty) || lineQuantity));
      const targetLineAmount = Number(lineDiscountTarget.takeoutPrice || 0) * targetQty;
      const category = lineDiscountCategory === 'promo_expense' ? 'promo_expense' : 'sales_discount';
      const categoryLabel = category === 'promo_expense' ? '販促費' : '売上値引き';
      const mode = lineDiscountMode === 'amount' ? 'amount' : 'percent';
      const closeModal = () => { setLineDiscountTargetId(null); setLineDiscountManualValue(''); };
      const switchMode = (next) => { setLineDiscountMode(next); setLineDiscountManualValue(''); };
      const rawNum = Number(lineDiscountManualValue) || 0;
      const inputPct = mode === 'percent' ? Math.max(0, Math.min(100, rawNum)) : 0;
      const inputAmount = mode === 'amount' ? Math.max(0, Math.min(targetLineAmount, Math.floor(rawNum))) : 0;
      const previewDiscount = mode === 'percent'
        ? (inputPct > 0 ? Math.floor(targetLineAmount * (inputPct / 100)) : 0)
        : inputAmount;

      const appendDigit = (digit) => setLineDiscountManualValue((prev) => {
        const base = (prev && prev !== '0') ? prev : '';
        if (mode === 'percent') {
          const next = (base + digit).slice(0, 3);
          return String(Math.min(100, Number(next) || 0));
        }
        const next = (base + digit).slice(0, 7);
        return String(Math.min(targetLineAmount, Number(next) || 0));
      });
      const backspaceDigit = () => setLineDiscountManualValue((prev) => String(prev || '').slice(0, -1));
      const applyManual = () => {
        if (previewDiscount <= 0) return;
        applyLineDiscount(lineDiscountTarget.id, {
          type: mode,
          value: mode === 'percent' ? inputPct : inputAmount,
          discountId: null,
          name: mode === 'percent'
            ? `${categoryLabel} ${inputPct}%引き`
            : `${categoryLabel} ¥${inputAmount.toLocaleString()}引き`,
          accountingCategory: category
        }, targetQty);
        closeModal();
      };

      const keypadKeys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', 'back'];

      return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-gray-900/60 p-6 backdrop-blur-sm">
          <div className="w-full max-w-md overflow-hidden rounded-3xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b bg-gray-900 px-6 py-5 text-white">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[11px] font-black uppercase tracking-widest text-white/70">
                  <Percent size={14} />
                  単品割引
                </div>
                <h3 className="mt-1 truncate text-lg font-black">{lineDiscountTarget.name}</h3>
                <p className="text-xs font-bold text-white/80">
                  対象金額 ¥{targetLineAmount.toLocaleString()}（{targetQty}点）
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/90 transition-all hover:bg-white/20 active:scale-95"
                aria-label="閉じる"
              >
                <X size={20} />
              </button>
            </div>

            <div className="space-y-5 p-6">
              {lineQuantity > 1 && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-black uppercase tracking-widest text-gray-500">割引する点数</span>
                    <span className="text-[11px] font-bold text-gray-500">
                      {targetQty < lineQuantity ? `残り ${lineQuantity - targetQty} 点は別の行になります` : 'この行の全部'}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="flex items-center rounded-xl border-2 border-gray-200 bg-white p-1">
                      <button
                        type="button"
                        onClick={() => setLineDiscountTargetQty(Math.max(1, targetQty - 1))}
                        disabled={targetQty <= 1}
                        className="flex h-10 w-10 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 disabled:text-gray-300 disabled:hover:bg-white"
                        aria-label="1点減らす"
                      >
                        <Minus size={16} />
                      </button>
                      <span className="w-16 text-center font-mono text-2xl font-black text-gray-800">{targetQty}</span>
                      <button
                        type="button"
                        onClick={() => setLineDiscountTargetQty(Math.min(lineQuantity, targetQty + 1))}
                        disabled={targetQty >= lineQuantity}
                        className="flex h-10 w-10 items-center justify-center rounded-lg text-ui hover:bg-ui-50 disabled:text-gray-300 disabled:hover:bg-white"
                        aria-label="1点増やす"
                      >
                        <Plus size={16} />
                      </button>
                    </div>
                    <span className="text-sm font-black text-gray-500">/ 全 {lineQuantity} 点</span>
                    {targetQty < lineQuantity && (
                      <button
                        type="button"
                        onClick={() => setLineDiscountTargetQty(lineQuantity)}
                        className="ml-auto rounded-lg border border-gray-200 px-3 py-2 text-xs font-black text-gray-500 hover:bg-gray-50"
                      >
                        全部
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div>
                <div className="mb-2 text-xs font-black uppercase tracking-widest text-gray-500">会計区分</div>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: 'sales_discount', label: '売上値引き', desc: '通常の値引き' },
                    { id: 'promo_expense', label: '販促費', desc: '社割・販促など' }
                  ].map((option) => {
                    const isSelected = category === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setLineDiscountCategory(option.id)}
                        className={`rounded-xl border-2 px-4 py-3 text-left transition-all active:scale-95 ${
                          isSelected
                            ? 'border-ui bg-ui-50'
                            : 'border-gray-100 bg-white hover:border-ui-100 hover:bg-ui-50/40'
                        }`}
                      >
                        <div className={`text-sm font-black ${isSelected ? 'text-ui' : 'text-gray-700'}`}>{option.label}</div>
                        <div className="mt-0.5 text-[11px] font-bold text-gray-500">{option.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="mb-2 text-xs font-black uppercase tracking-widest text-gray-500">割引方法</div>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: 'percent', label: '％割引' },
                    { id: 'amount', label: '金額割引' }
                  ].map((option) => {
                    const isSelected = mode === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => switchMode(option.id)}
                        className={`rounded-xl border-2 px-4 py-3 text-sm font-black transition-all active:scale-95 ${
                          isSelected
                            ? 'border-ui bg-ui-50 text-ui'
                            : 'border-gray-100 bg-white text-gray-600 hover:border-ui-100 hover:bg-ui-50/40'
                        }`}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-black uppercase tracking-widest text-gray-500">
                    {mode === 'amount' ? '割引額' : '割引率'}
                  </span>
                  {previewDiscount > 0 && (
                    <span className="text-sm font-black text-ui">
                      -¥{previewDiscount.toLocaleString()} → ¥{(targetLineAmount - previewDiscount).toLocaleString()}
                    </span>
                  )}
                </div>
                <div className="flex h-16 items-center justify-end rounded-xl border-2 border-gray-200 bg-gray-50 px-5">
                  {mode === 'amount' && (
                    <span className="mr-1 text-2xl font-black text-gray-300">￥</span>
                  )}
                  <span className="font-mono text-4xl font-black text-gray-800">{lineDiscountManualValue || '0'}</span>
                  {mode === 'percent' && (
                    <span className="ml-1 text-2xl font-black text-gray-300">%</span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {keypadKeys.map((key) => {
                  if (key === 'C') {
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setLineDiscountManualValue('')}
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
                        onClick={backspaceDigit}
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
                      onClick={() => appendDigit(key)}
                      className="flex h-14 items-center justify-center rounded-xl border-2 border-gray-100 bg-white text-2xl font-black text-gray-800 transition-all hover:border-ui-100 hover:bg-ui-50/40 active:scale-95"
                    >
                      {key}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                disabled={previewDiscount <= 0}
                onClick={applyManual}
                className="flex h-14 w-full items-center justify-center rounded-xl bg-gray-900 font-black text-white shadow-lg shadow-gray-200 transition-all hover:bg-gray-800 active:scale-95 disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-400 disabled:shadow-none"
              >
                {categoryLabel}で適用
              </button>

              {lineDiscountTarget.lineDiscount && (
                <button
                  type="button"
                  onClick={() => { clearLineDiscount(lineDiscountTarget.id); closeModal(); }}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border-2 border-gray-100 py-3 text-sm font-black text-gray-500 transition-all hover:bg-gray-50 active:scale-95"
                >
                  <X size={16} />
                  この商品の割引を解除
                </button>
              )}
            </div>
          </div>
        </div>
      );
    })()}


    <TableMenuOverrideModal
      open={menuOverrideOpen}
      periods={periods}
      layoutItems={layoutItems}
      activeSessions={displaySessions}
      processing={menuOverrideProcessing}
      onClose={() => setMenuOverrideOpen(false)}
      onApply={handleApplyTableMenuOverride}
    />

    {uncodedSalesArea && (
      <UncodedSaleModal
        open
        salesArea={uncodedSalesArea}
        productCategoryGroups={productMasterCategoryGroups}
        productCategories={productMasterCategories}
        onClose={() => setUncodedSalesArea(null)}
        onConfirm={addUncodedItemToCart}
      />
    )}

    <PosFavoritesModal
      storeId={storeId}
      open={favoritesModalOpen}
      onClose={() => setFavoritesModalOpen(false)}
      onPickProduct={(rawProduct) => addPosProductToCart(buildResolvedPosProduct(rawProduct))}
    />

    <TerminalPaymentModal state={term.modal} onCancel={term.cancel} onClose={term.close} onSimulate={term.simulate} />

    {/* Webからのテイクアウト予約注文の一覧。
        ⚠ 選ぶとレジのカートへ展開する。**いまのカートは置き換わる**ので、
          打ちかけがあるときは確認を出す。 */}
    {isTakeoutOrderPickerOpen && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
          <div className="flex shrink-0 items-center justify-between border-b px-5 py-4">
            <div className="flex items-center gap-2">
              <ShoppingBag size={20} className="text-amber-500" />
              <span className="text-lg font-black text-gray-800">テイクアウト予約注文</span>
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-black text-amber-700">
                準備できた分 {readyTakeoutOrders.length}件
              </span>
            </div>
            <button
              type="button"
              onClick={() => setIsTakeoutOrderPickerOpen(false)}
              className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-700"
            >
              <X size={20} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {readyTakeoutOrders.length === 0 ? (
              <p className="py-10 text-center text-sm font-bold text-gray-500">
                会計できる予約注文はありません。
                <br />
                キッチンで「準備できた」にすると、ここに出ます。
              </p>
            ) : (
              <div className="space-y-3">
                {readyTakeoutOrders.map((order) => {
                  const pickup = order.pickupAt?.toDate?.();
                  const jst = pickup ? new Date(pickup.getTime() + 9 * 3600 * 1000) : null;
                  const pad = (v) => String(v).padStart(2, '0');
                  const when = jst
                    ? `${jst.getUTCMonth() + 1}/${jst.getUTCDate()} ${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`
                    : '日時未設定';
                  return (
                    <button
                      key={order.id}
                      type="button"
                      onClick={async () => {
                        // ⚠ window.confirm は使わない（このリポジトリの規約）。appConfirm を使う。
                        if (takeoutCart.length > 0
                          && !(await appConfirm('現在の仮伝票を置き換えて、テイクアウト予約注文を呼び出しますか？', { okLabel: '呼び出す' }))) {
                          return;
                        }
                        loadTakeoutOrderIntoCart(order);
                      }}
                      className="w-full rounded-2xl border border-gray-200 bg-white p-4 text-left shadow-sm transition-all hover:border-amber-400 hover:bg-amber-50 active:scale-[0.99]"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-black text-amber-600">{when} お渡し</div>
                          <div className="mt-0.5 truncate text-base font-black text-gray-800">
                            {order.customerName} 様
                          </div>
                          <div className="text-xs font-bold text-gray-500">{order.customerTel}</div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="text-xl font-black text-gray-900">
                            ¥{Number(order.totalAmount || 0).toLocaleString()}
                          </div>
                          <div className="text-[10px] font-bold text-gray-500">{order.totalQuantity}点</div>
                        </div>
                      </div>
                      <ul className="mt-3 space-y-1 border-t border-gray-100 pt-2">
                        {(order.items || []).map((line, idx) => (
                          <li key={idx} className="flex items-start justify-between gap-2 text-xs font-bold text-gray-600">
                            <span className="flex-1">{String(line.name || '').replace(/\s*\n\s*/g, ' ')}</span>
                            <span className="shrink-0">×{line.quantity}</span>
                          </li>
                        ))}
                      </ul>
                      {order.note && (
                        <p className="mt-2 rounded-lg bg-gray-50 px-2 py-1.5 text-[11px] font-bold text-gray-500">
                          {order.note}
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    )}

    </>
  );
};
