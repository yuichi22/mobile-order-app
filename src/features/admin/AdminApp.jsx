import React, { Suspense, useEffect, useRef, useState } from 'react';
import { confirmLeaveIfUnsaved } from './settings/components/SaveControls';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  BarChart3,
  CalendarCheck,
  ChefHat,
  ArrowLeftRight,
  ChevronLeft,
  CreditCard,
  Search,
  Settings,
  ShoppingBag,
  Utensils,
  X} from 'lucide-react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { getIdToken } from 'firebase/auth';
import { useStoreSettings } from '../store/hooks';

import { useAuth } from '../../app/providers/useAuth';
import { auth, db } from '../../shared/api/firebase/client';
import { appConfirm } from '../../shared/components/feedback/AppConfirmDialog';
import LoadingSpinner from '../../shared/components/feedback/LoadingSpinner';
import NotificationToast from '../../shared/components/feedback/NotificationToast';
import UpdateBanner from '../../shared/components/UpdateBanner';
import { buildPosReceiptPrintPayload } from '../../shared/utils/posReceiptPrint';
import { openPosReceiptBrowserPrint } from '../../shared/utils/posReceiptBrowserPrint';
import {
  describeDrawerError,
  isCashDrawerSupported,
  issueReceipt,
  openCashDrawer,
  resolveReceiptMode,
  shouldAutoPrintReceipt,
  shouldOpenDrawerForPayment
} from '../../shared/utils/receiptPrinting';
import { lazyWithRetry, preloadOnIdle } from '../../shared/utils/lazyWithRetry';
import { useCoreEntitlements } from '../../shared/hooks/useCoreEntitlements';
import { useGlobalBarcodeScanner } from '../../shared/hooks/useGlobalBarcodeScanner';
import { useScannerBufferedInput } from '../../shared/hooks/useScannerBufferedInput';
import { normalizeScannedCode, toHalfWidthCode } from '../../shared/utils/halfWidth';
import {
  canAccessAdminTab,
  canAccessAnalytics,
  canAccessSettings,
  normalizeUserRole
} from '../../shared/utils/roles';

const loadAnalyticsPage = () => import('./Analytics/pages/AnalyticsPage');
const loadStoreSettingsPage = () => import('./settings/pages/StoreSettingsPage');
const loadPosHomePage = () => import('../pos/pages/PosHomePage');
import { useCrmMember } from '../pos/hooks/useCrmMember';
import { publishCustomerDisplayPaid } from '../customerDisplay/customerDisplayService';

const loadPosRegisterPage = () => import('../pos/pages/PosRegisterPage');
const loadPosReceiptPage = () => import('../pos/pages/PosReceiptPage');

const AnalyticsPage = lazyWithRetry(loadAnalyticsPage, 'analytics-page');
const StoreSettingsPage = lazyWithRetry(loadStoreSettingsPage, 'store-settings-page');
const PosHomePage = lazyWithRetry(loadPosHomePage, 'pos-home-page');
const PosRegisterPage = lazyWithRetry(loadPosRegisterPage, 'pos-register-page');
const PosReceiptPage = lazyWithRetry(loadPosReceiptPage, 'pos-receipt-page');

const TabLoader = () => (
  <div className="flex h-full items-center justify-center">
    <LoadingSpinner />
  </div>
);

// 上のバーのファイルのタブ【AKUTOブランド基準 10-09】。選択中は下の画面(gray-100)とつながる。
// 縁・根元の曲線・バーの下線=--mode-line、選択中のタブと画面の地=--mode-bg(レジの種類で切り替え。下の REGISTER_MODE_TONE)。
const FileTab = ({ active, icon: Icon, label, onClick, trailing = null, ariaLabel, title }) => (
  <button
    type="button"
    onClick={async (event) => { if (await confirmLeaveIfUnsaved()) onClick?.(event); }}
    aria-current={active ? 'page' : undefined}
    aria-label={ariaLabel}
    title={title}
    className={`relative -mb-px flex h-12 shrink-0 items-center gap-2 whitespace-nowrap rounded-t-xl border border-b-0 px-4 text-sm font-black transition-colors ${
      active
        ? 'border-[var(--mode-line)] bg-[var(--mode-bg)] text-gray-900'
        : 'border-transparent text-gray-500 hover:border-gray-300 hover:text-gray-900'
    }`}
  >
    {active && (
      <>
        {/* 根元の曲線【10-15】: グラデーションで描くと、iPad など拡大率が整数でない画面で縦線とずれて交差する。
            角丸の「枠線」で描き、ほかの線と同じく画面の点に揃えて描かせる。
            外側の四角=画面の地(バーの下線とタブの縦線の下端を隠す・1px広くして継ぎ目を消す)、内側=バーの地に縁2辺＋角丸12px。内側の端1pxをタブの縦線に重ねる */}
        <span aria-hidden className="pointer-events-none absolute bottom-0 -left-[13px] h-3 w-[14px] bg-[var(--mode-bg)]">
          <span className="absolute inset-y-0 -left-px w-[14px] rounded-br-xl border-b border-r border-[var(--mode-line)] bg-white" />
        </span>
        <span aria-hidden className="pointer-events-none absolute bottom-0 -right-[13px] h-3 w-[14px] bg-[var(--mode-bg)]">
          <span className="absolute inset-y-0 -right-px w-[14px] rounded-bl-xl border-b border-l border-[var(--mode-line)] bg-white" />
        </span>
      </>
    )}
    <Icon size={17} strokeWidth={2.5} />
    {label}
    {trailing}
  </button>
);

// レジの種類ごとの線と地【試作 10-09】。形は同じで、線の色と画面の地だけ変えて見分ける。
const REGISTER_MODE_TONE = {
  order: { '--mode-line': '#3B6E8F', '--mode-bg': '#EEF3F6' }, // ORDER=スチールブルーの線＋青みの地
  pos: { '--mode-line': '#0B1220', '--mode-bg': '#F3F4F6' }, // POS=ミッドナイトの線＋グレーの地
};

const AdminApp = ({ onBack, onSwitchToKitchen, onSwitchToServe }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const { currentUser: user, storeId, role } = useAuth();
  const { settings: storeSettings } = useStoreSettings(storeId);

  const initialParams = new URLSearchParams(location.search);

  const initialAdminTab = initialParams.get('admin_tab') === 'settings'
    ? 'settings'
    : 'pos';

  const [activeTab, setActiveTab] = useState(initialAdminTab);
  const [settingsReturnMode, setSettingsReturnMode] = useState(
    initialParams.get('return_to') === 'kitchen' ? 'kitchen' : 'pos'
  );
  const [activeSessions, setActiveSessions] = useState([]);
  // CRM会員(ポイント)。⚠卓検索(PosMain)と会計画面(PosRegister)は別コンポーネントで
  // 行き来のたびにアンマウントされるため、会員はここで1つだけ持って両方に渡す。
  const crm = useCrmMember(storeId);
  const [toast, setToast] = useState(null);
  const [posView, setPosView] = useState('scan');
  const getStoredRegisterMode = () => {
    if (typeof window === 'undefined' || !storeId) return 'order';

    try {
      const saved = window.localStorage.getItem(`akuto:${storeId}:adminRegisterMode`);
      return saved === 'pos' ? 'pos' : 'order';
    } catch (error) {
      return 'order';
    }
  };

  const saveStoredRegisterMode = (nextMode) => {
    if (typeof window === 'undefined' || !storeId) return;

    try {
      window.localStorage.setItem(
        `akuto:${storeId}:adminRegisterMode`,
        nextMode === 'pos' ? 'pos' : 'order'
      );
    } catch (error) {
      // localStorage が使えない環境では画面内 state のみで維持する。
    }
  };

  const [registerMode, setRegisterMode] = useState(() => getStoredRegisterMode());
  const lastRegisterModeRef = useRef(registerMode);
  const [currentPosSessionId, setCurrentPosSessionId] = useState(null);
  const [posCheckoutCustomerToken, setPosCheckoutCustomerToken] = useState('');
  const [lastPaymentData, setLastPaymentData] = useState(null);
  const [posSettingsSubTab, setPosSettingsSubTab] = useState(null);
  const [posSettingsProductKeyword, setPosSettingsProductKeyword] = useState('');
  const clearPosProductKeyword = () => setPosSettingsProductKeyword('');
  const [paymentResultToast, setPaymentResultToast] = useState(null);
  const [isPaymentResultReceiptPrinting, setIsPaymentResultReceiptPrinting] = useState(false);
  const paymentResultToastRef = useRef(null);

  // 会計完了トーストは、次の会計だけでなく履歴ボタン等「他の操作」でも閉じたい。
  // トースト自身(印刷/閉じるボタン)以外をポインタ操作した時点で閉じる。
  useEffect(() => {
    if (!paymentResultToast) return undefined;
    const handlePointerDown = (event) => {
      const toastEl = paymentResultToastRef.current;
      if (toastEl && toastEl.contains(event.target)) return;
      setPaymentResultToast(null);
    };
    // 会計完了直後の同一クリックで即閉じしないよう、次のイベントループから購読する。
    const timer = window.setTimeout(() => {
      document.addEventListener('pointerdown', handlePointerDown, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [paymentResultToast]);

  const normalizedRole = normalizeUserRole(role);
  const canViewAnalytics = canAccessAnalytics(normalizedRole);
  const canViewSettings = canAccessSettings(normalizedRole);
  const showAdminHeader = canViewAnalytics || canViewSettings;

  // Core契約による出し分け: 片方のみ契約ならそのレジモードに固定。
  // キャッシュ無し(未連携/未取得)や両方false(異常時)はフェイルオープンで従来通り。
  const coreEnt = useCoreEntitlements(storeId);
  const entOrderOnly = coreEnt.hasData && coreEnt.order && !coreEnt.pos;
  const entPosOnly = coreEnt.hasData && coreEnt.pos && !coreEnt.order;

  // 契約外モードに入っていたら即座に許可モードへ寄せる(レンダー中の状態調整パターン)。
  if (entOrderOnly && registerMode !== 'order') {
    setRegisterMode('order');
  } else if (entPosOnly && registerMode !== 'pos') {
    setRegisterMode('pos');
  }


  useEffect(() => {
    const normalizedMode = registerMode === 'pos' ? 'pos' : 'order';
    lastRegisterModeRef.current = normalizedMode;
    saveStoredRegisterMode(normalizedMode);
  }, [registerMode, storeId]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const adminTab = params.get('admin_tab');
    const returnTo = params.get('return_to');

    if (adminTab === 'settings') {
      setActiveTab('settings');
      setSettingsReturnMode(returnTo === 'kitchen' ? 'kitchen' : 'pos');

      params.delete('admin_tab');
      params.delete('return_to');

      navigate(
        {
          pathname: location.pathname,
          search: params.toString() ? `?${params.toString()}` : ''
        },
        { replace: true }
      );
    }
  }, [location.pathname, location.search, navigate]);

  const closeSettings = () => {
    if (settingsReturnMode === 'kitchen' && typeof onSwitchToKitchen === 'function') {
      setSettingsReturnMode('pos');
      onSwitchToKitchen();
      return;
    }

    setSettingsReturnMode('pos');
    const restoredMode = lastRegisterModeRef.current === 'pos' ? 'pos' : 'order';
    setRegisterMode(restoredMode);
    setActiveTab('pos');
  };

  const switchFromSettingsToRegister = () => {
    setSettingsReturnMode('pos');
    setActiveTab('pos');
  };

  const activeAdminTab = (() => {
    if (activeTab === 'dailyClosing') {
      return canViewAnalytics ? 'dailyClosing' : 'pos';
    }

    return canAccessAdminTab(normalizedRole, activeTab) ? activeTab : 'pos';
  })();

  // 重いサブ画面(日計/分析/設定)の本体マウントを、タブ点灯の描画より1ティック遅らせる。
  // 同じコミットで点灯と重い本体を組むと、点灯のペイントが本体構築にブロックされ
  // 「押してもワンテンポ点かない」体感になる(特にlazyチャンク読込済みの2回目以降)。
  // setTimeout(0)=ペイント後のマクロタスクなので、点灯を先に描いてから本体を組める。
  const [mountedAdminTab, setMountedAdminTab] = useState(activeAdminTab);
  useEffect(() => {
    if (mountedAdminTab === activeAdminTab) return undefined;
    const timerId = window.setTimeout(() => setMountedAdminTab(activeAdminTab), 0);
    return () => window.clearTimeout(timerId);
  }, [activeAdminTab, mountedAdminTab]);

  // 設定/日計/分析 はすべてサブ画面タブ。入っている間はレジ切替トグルを「戻る」ピルに差し替える。
  const showRegisterModeToggle = activeAdminTab === 'pos' && !entOrderOnly && !entPosOnly;
  // 片方のみ契約の拠点では切替はできないが、現在のレジモードは見せる(固定バッジ)。
  const showRegisterModeBadge = activeAdminTab === 'pos' && (entOrderOnly || entPosOnly);
  const showSelectedRegisterReturnButton = activeAdminTab === 'dailyClosing'
    || activeAdminTab === 'analytics'
    || activeAdminTab === 'settings';

  // POSモードの設定画面ではどの画面にいてもバーコード読取を捕捉し、右上検索にセット
  // →(StoreSettings側で)商品マスターへ移動して検索結果を表示する。
  useGlobalBarcodeScanner({
    active: activeAdminTab === 'settings' && registerMode === 'pos',
    onScan: (value) => setPosSettingsProductKeyword(normalizeScannedCode(value))
  });

  // 右上検索窓にバーコードを読む時、高速入力でも取りこぼさないようスキャン分は
  // バッファして1回で確定する(手入力は従来通り onChange に委ねる)。
  const handleProductSearchScanKeyDown = useScannerBufferedInput({
    commit: (value) => setPosSettingsProductKeyword(toHalfWidthCode(value))
  });

  useEffect(() => {
    if (!storeId) return undefined;

    return preloadOnIdle([
      loadPosHomePage,
      loadPosRegisterPage,
      loadPosReceiptPage,
      ...(canViewAnalytics ? [loadAnalyticsPage] : []),
      ...(canViewSettings ? [loadStoreSettingsPage] : [])
    ]);
  }, [storeId, canViewAnalytics, canViewSettings]);

  useEffect(() => {
    if (!user || !storeId || activeAdminTab !== 'pos') return undefined;

    const sessionsCollectionRef = collection(db, 'stores', storeId, 'sessions');
    // 表示に使うのは status==='active'（開いている卓）のみ。全履歴(paid/idle/archived等)を
    // 読み込むとレジ復帰のたびに肥大化しもたつくため、active だけを購読する。
    const activeSessionsQuery = query(sessionsCollectionRef, where('status', '==', 'active'));

    const unsubscribe = onSnapshot(activeSessionsQuery, (snapshot) => {
      const allSessions = snapshot.docs
        .map((sessionDoc) => ({
          id: sessionDoc.id,
          ...sessionDoc.data(),
          createdAt: sessionDoc.data().createdAt?.toDate
            ? sessionDoc.data().createdAt.toDate()
            : new Date()
        }))
        .sort((left, right) => right.createdAt - left.createdAt);

      const latestByTable = new Map();

      allSessions.forEach((session) => {
        if (
          session.tableId &&
          !latestByTable.has(session.tableId) &&
          session.status !== 'archived'
        ) {
          latestByTable.set(session.tableId, session);
        }
      });

      setActiveSessions(Array.from(latestByTable.values()));
    });

    return () => unsubscribe();
  }, [user, storeId, activeAdminTab]);

  // options.customerToken: お会計バーコードに含まれる本人の照合キー。会計画面でその人の分を選択済みにする。
  const handlePosScan = (id, options = {}) => {
    setPaymentResultToast(null);
    setPosCheckoutCustomerToken(typeof options?.customerToken === 'string' ? options.customerToken : '');
    setCurrentPosSessionId(id);
    setPosView('register');
  };

  
  const closePaymentResultToast = () => {
    setPaymentResultToast(null);
  };

  // 次の会計で右ペインにお支払額が入った時点で、前回の会計完了トーストを自動で閉じる。
  // 会計完了時は支払額フィールドが '' にリセットされてからトーストが出るため、
  // 下位(PosMain/PosRegister)から届くこの通知は必ず「新しい会計の開始」を表し、
  // 同一取引の直後に誤って消えることはない。setState は冪等なので入力中に複数回来ても無害。
  const handleCheckoutAmountEntered = () => {
    setPaymentResultToast((current) => (current ? null : current));
  };

  const handlePaymentResultToast = (payload) => {
    if (!payload) {
      setPaymentResultToast(null);
      return;
    }

    setPaymentResultToast(payload);

    // お客様モニターに合計・お預かり・おつりを出す(モニターが無い店では何も書かない)。
    publishCustomerDisplayPaid(storeId, payload);

    // 会計完了でキャッシュドロワーを開く【10-17】。会計結果はこの通知に一本化されている(旧完了画面 PosReceipt は
    // 表示されない)ため、ここで開く。開く条件はレシート設定の「ドロワーを開く」(すべて/現金を含む会計だけ)。
    // iPadアプリ以外は何もしない。開けなかったら閉じるまで消えない通知で理由を出す。
    const drawerMode = resolveReceiptMode(payload, registerMode);
    if (isCashDrawerSupported() && shouldOpenDrawerForPayment(payload, storeSettings, drawerMode)) {
      openCashDrawer({ settings: storeSettings, mode: drawerMode }).catch((error) => {
        console.error('[cash drawer open error]', error);
        setToast({ type: 'error', message: 'ドロワーを開けませんでした', description: describeDrawerError(error), dismissible: true, autoCloseMs: 0 });
      });
    }

    // 電子(QR)領収書はORDER(セッション/注文)会計専用。POS会計では発行しない。
    const mobileReceiptReady = payload.transactionId && payload.sessionId && drawerMode === 'order'
      ? ensurePaymentResultMobileReceipt(payload).catch((error) => {
        console.error('[admin pos mobile receipt issue error]', error);
        return payload;
      })
      : Promise.resolve(payload);

    // 会計時の自動レシート印刷【10-18】。レシート設定「会計時に自動でレシートを印刷する」が ON のとき。
    // 旧完了画面の廃止後どこからも呼ばれておらず、自動では出ていなかった。
    // ドロワー開放とはプリンタへの送信を順番待ちにしている(receiptPrinting の runStarExclusive)。
    if (shouldAutoPrintReceipt(storeSettings, drawerMode)) {
      mobileReceiptReady.then((printableToast) => printPaymentResultReceipt(printableToast || payload, drawerMode));
    }
  };

  const ensurePaymentResultMobileReceipt = async (baseToast = paymentResultToast) => {
    if (!baseToast) return baseToast;

    if (baseToast.receiptId || baseToast.receiptNo) {
      return baseToast;
    }

    const normalizedStoreId = storeId || baseToast.storeId || '';
    const normalizedSessionId = baseToast.sessionId || '';
    const normalizedTransactionId = baseToast.transactionId || '';

    if (!normalizedStoreId || !normalizedSessionId || !normalizedTransactionId || !auth.currentUser) {
      return paymentResultToast;
    }

    const token = await getIdToken(auth.currentUser);
    const response = await fetch('/api/issuePostpayReceipt', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        storeId: normalizedStoreId,
        sessionId: normalizedSessionId,
        transactionId: normalizedTransactionId,
        recipientName: baseToast.recipientName || ''
      })
    });

    const payload = await response.json().catch(() => ({}));

    if (!response.ok || !payload?.ok) {
      throw new Error(payload?.error?.message || 'モバイル領収書の発行に失敗しました。');
    }

    const nextToast = {
      ...baseToast,
      receiptId: payload.receiptId || '',
      receiptNo: payload.receiptNo || ''
    };

    setPaymentResultToast((currentToast) => {
      if (!currentToast || currentToast.transactionId !== nextToast.transactionId) {
        return currentToast;
      }
      return {
        ...currentToast,
        receiptId: nextToast.receiptId,
        receiptNo: nextToast.receiptNo
      };
    });
    return nextToast;
  };

  const handlePrintPaymentResultReceipt = async () => {
    if (!paymentResultToast || isPaymentResultReceiptPrinting) return;

    const receiptMode = resolveReceiptMode(paymentResultToast, registerMode);
    let printableToast = paymentResultToast;
    // 電子(QR)領収書はORDER(セッション/注文)会計専用。POS会計では発行しない。
    // 発行に失敗(招待無効など)しても物理レシート印刷は止めない。
    if (receiptMode === 'order') {
      try {
        printableToast = await ensurePaymentResultMobileReceipt();
      } catch (mobileReceiptError) {
        console.error('[admin pos mobile receipt issue error]', mobileReceiptError);
        printableToast = paymentResultToast;
      }
    }
    await printPaymentResultReceipt(printableToast, receiptMode);
  };

  // 会計結果のレシートを印刷する(手動の「レシート印刷」と自動印刷の共通処理)。
  // 失敗したらブラウザ印刷へ切り替えるか確認する。
  const printPaymentResultReceipt = async (printableToast, receiptMode) => {
    setIsPaymentResultReceiptPrinting(true);
    try {
      await issueReceipt({
        data: printableToast,
        settings: storeSettings,
        mode: receiptMode
      });
      return;
    } catch (error) {
      const errorText = error?.message || error?.errorMessage || error?.code || JSON.stringify(error) || String(error);
      console.error('[admin pos payment result receipt print error]', errorText, error);

      const shouldFallback = await appConfirm(
        `レシートプリンターへの印刷に失敗しました。\n\n${errorText}\n\nブラウザ印刷を開きますか？`,
        { title: 'レシート印刷', okLabel: 'ブラウザ印刷を開く' }
      );

      if (!shouldFallback) {
        return;
      }

      const payload = buildPosReceiptPrintPayload(printableToast, storeSettings);
      openPosReceiptBrowserPrint(payload);
    } finally {
      setIsPaymentResultReceiptPrinting(false);
    }
  };


  const handlePosComplete = () => {
    // POS register completion is now handled by the non-blocking payment result toast.
    // Keep this callback as a safe no-op so old receipt completion screen cannot flash.
  };

  const handlePosNext = () => {
    setPosView('scan');
    setCurrentPosSessionId(null);
    setLastPaymentData(null);
  };

  const switchRegisterMode = (nextMode) => {
    const normalizedMode = nextMode === 'pos' ? 'pos' : 'order';
    lastRegisterModeRef.current = normalizedMode;
    setRegisterMode(normalizedMode);
    saveStoredRegisterMode(normalizedMode);

    // 設定画面を開いている時は、画面遷移せず設定内容だけ切り替える。
    // レジ画面上で押した時だけ、レジ画面に戻して選択モードを反映する。
    if (activeAdminTab !== 'settings') {
      setActiveTab('pos');

      if (posView !== 'scan') {
        setPosView('scan');
        setCurrentPosSessionId(null);
        setLastPaymentData(null);
      }
    }
  };

  const openSettingsForCurrentRegisterMode = () => {
    setSettingsReturnMode('pos');
    setActiveTab('settings');
  };

  const isFixedPosLayout = activeAdminTab === 'pos';

  const appShellClassName = 'flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col overflow-hidden bg-[var(--mode-bg)] font-sans text-gray-800 supports-[height:100svh]:h-[100svh] supports-[height:100svh]:max-h-[100svh]';

  const mainClassName = isFixedPosLayout
    ? showAdminHeader
      ? 'min-h-0 flex-grow overflow-hidden h-[calc(100dvh-72px)] max-h-[calc(100dvh-72px)] supports-[height:100svh]:h-[calc(100svh-72px)] supports-[height:100svh]:max-h-[calc(100svh-72px)]'
      : 'min-h-0 flex-grow overflow-hidden h-[100dvh] max-h-[100dvh] supports-[height:100svh]:h-[100svh] supports-[height:100svh]:max-h-[100svh]'
    : showAdminHeader
      ? 'min-h-0 flex-grow overflow-y-auto px-6 py-6 h-[calc(100dvh-72px)] max-h-[calc(100dvh-72px)] supports-[height:100svh]:h-[calc(100svh-72px)] supports-[height:100svh]:max-h-[calc(100svh-72px)]'
      : 'min-h-0 flex-grow overflow-y-auto px-6 py-6 h-[100dvh] max-h-[100dvh] supports-[height:100svh]:h-[100svh] supports-[height:100svh]:max-h-[100svh]';

  if (user && !storeId) {
    return <TabLoader />;
  }

  return (
    <div className={appShellClassName} style={REGISTER_MODE_TONE[registerMode === 'pos' ? 'pos' : 'order']}>
      <UpdateBanner />
      {toast && (
        <NotificationToast
          message={toast.message}
          description={toast.description}
          type={toast.type}
          dismissible={toast.dismissible}
          autoCloseMs={toast.autoCloseMs ?? 3000}
          onClose={() => setToast(null)}
        />
      )}

      {showAdminHeader && (
        // shrink-0【10-17】: 下の main は高さを 100dvh-72px で固定しているため、iOSアプリでステータスバー分の
        // safe-area 余白が足されると縦にはみ出し、ヘッダーまで押し縮められる。枠(下線)だけが2〜3px上に詰まり、
        // 中のタブとその根元の曲線が下線より下にずれて段違いになっていた(Safari/PC は余白0なので目立たない)。
        <header className="sticky top-0 z-40 box-border min-h-[72px] w-full shrink-0 border-b border-[var(--mode-line)] bg-white px-5 pt-[env(safe-area-inset-top)] print:hidden">
          <div className="grid min-h-[72px] grid-cols-[1fr_auto_1fr] items-center gap-4">
            <div className="flex min-w-0 items-end gap-1 self-end pl-3">
              {/* レジのタブ。レジにいる間は ⇄ で POS/ORDER を切り替え、他のタブからは押すとレジに戻る。 */}
              {showRegisterModeToggle && (
                <FileTab
                  active
                  icon={registerMode === 'pos' ? ShoppingBag : CreditCard}
                  label={registerMode === 'pos' ? 'POSレジ' : 'ORDERレジ'}
                  onClick={() => switchRegisterMode(registerMode === 'order' ? 'pos' : 'order')}
                  ariaLabel={registerMode === 'order' ? 'POSレジへ切り替え' : 'ORDERレジへ切り替え'}
                  title={registerMode === 'order' ? 'POSレジへ切り替え' : 'ORDERレジへ切り替え'}
                  trailing={<ArrowLeftRight size={15} strokeWidth={2.75} className="ml-1 text-[var(--mode-line)]" />}
                />
              )}

              {showRegisterModeBadge && (
                <FileTab
                  active
                  icon={registerMode === 'pos' ? ShoppingBag : CreditCard}
                  label={registerMode === 'pos' ? 'POSレジ' : 'ORDERレジ'}
                  onClick={() => {}}
                  title="ご契約プランではこのレジのみ利用できます"
                />
              )}

              {showSelectedRegisterReturnButton && (
                <FileTab
                  active={false}
                  icon={registerMode === 'pos' ? ShoppingBag : CreditCard}
                  label={registerMode === 'pos' ? 'POSレジ' : 'ORDERレジ'}
                  onClick={() => {
                    // 設定からの戻りはキッチン復帰等の分岐を持つ closeSettings を使う。
                    if (activeAdminTab === 'settings') {
                      closeSettings();
                      return;
                    }
                    const currentMode = registerMode === 'pos' ? 'pos' : 'order';
                    lastRegisterModeRef.current = currentMode;
                    saveStoredRegisterMode(currentMode);
                    setRegisterMode(currentMode);
                    setActiveTab('pos');
                  }}
                  ariaLabel={registerMode === 'pos' ? 'POSレジに戻る' : 'ORDERレジに戻る'}
                />
              )}

              {canViewAnalytics && (
                <>
                  <FileTab
                    active={activeAdminTab === 'dailyClosing'}
                    icon={CalendarCheck}
                    label="日計"
                    onClick={() => {
                      const currentMode = registerMode === 'pos' ? 'pos' : 'order';
                      lastRegisterModeRef.current = currentMode;
                      saveStoredRegisterMode(currentMode);
                      setActiveTab('dailyClosing');
                    }}
                  />

                  <FileTab
                    active={activeAdminTab === 'analytics'}
                    icon={BarChart3}
                    label="分析"
                    onClick={() => {
                      const currentMode = registerMode === 'pos' ? 'pos' : 'order';
                      lastRegisterModeRef.current = currentMode;
                      saveStoredRegisterMode(currentMode);
                      setActiveTab('analytics');
                    }}
                  />
                </>
              )}

              {canViewSettings && (
                <FileTab
                  active={activeAdminTab === 'settings'}
                  icon={Settings}
                  label="設定"
                  onClick={() => {
                    if (activeAdminTab === 'settings') {
                      closeSettings();
                      return;
                    }
                    openSettingsForCurrentRegisterMode();
                  }}
                />
              )}
            </div>

            <button
              type="button"
              onClick={async () => {
                if (!(await confirmLeaveIfUnsaved())) return;
                const currentMode = registerMode === 'pos' ? 'pos' : 'order';
                lastRegisterModeRef.current = currentMode;
                saveStoredRegisterMode(currentMode);
                setRegisterMode(currentMode);
                setActiveTab('pos');
              }}
              className="flex min-w-0 flex-col items-center justify-center rounded-2xl px-5 py-2 transition-all hover:bg-gray-50 active:scale-95"
            >
              {storeSettings?.customerLogoUrl ? (
                <img
                  src={storeSettings.customerLogoUrl}
                  alt={storeSettings?.name || '店舗ロゴ'}
                  className="max-h-6 max-w-[120px] object-contain"
                />
              ) : (
                <div className="max-w-[160px] truncate text-sm font-black tracking-tight text-gray-900">
                  {storeSettings?.name || 'AKUTO'}
                </div>
              )}
            </button>

            <div className="flex min-w-0 justify-end gap-3">
              {activeAdminTab === 'settings' && registerMode === 'pos' ? (
                <div className="relative w-full max-w-sm">
                  <Search size={18} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
                  <input
                    value={posSettingsProductKeyword}
                    onChange={(event) => setPosSettingsProductKeyword(event.target.value)}
                    onKeyDown={handleProductSearchScanKeyDown}
                    placeholder="商品検索"
                    className="h-11 w-full rounded-xl border-2 border-gray-200 bg-white pl-11 pr-11 text-base font-bold text-gray-900 outline-none transition placeholder:text-gray-400 hover:border-gray-300 focus:border-ui"
                  />
                  {posSettingsProductKeyword && (
                    <button
                      type="button"
                      onClick={clearPosProductKeyword}
                      className="absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center"
                      aria-label="検索語を消す"
                    >
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-gray-100 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900">
                        <X size={14} strokeWidth={2.5} />
                      </span>
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {registerMode !== 'pos' && (
                    <button
                      type="button"
                      onClick={async () => {
                        if (!(await confirmLeaveIfUnsaved())) return;
                        const go = activeAdminTab === 'settings' && settingsReturnMode === 'kitchen'
                          ? switchFromSettingsToRegister
                          : (onSwitchToKitchen || onBack);
                        go?.();
                      }}
                      className="flex h-11 shrink-0 items-center gap-2 rounded-xl bg-gray-900 px-5 text-sm font-black text-white transition-colors hover:bg-gray-800 active:scale-95"
                    >
                      {activeAdminTab === 'settings' && settingsReturnMode === 'kitchen' ? (
                        <CreditCard size={18} strokeWidth={2.8} />
                      ) : (
                        <ChefHat size={18} strokeWidth={2.8} />
                      )}
                      {activeAdminTab === 'settings' && settingsReturnMode === 'kitchen'
                        ? 'レジモードへ'
                        : 'キッチンモードへ'}
                    </button>
                  )}

                  {typeof onSwitchToServe === 'function' && (
                    <button
                      type="button"
                      onClick={async () => { if (await confirmLeaveIfUnsaved()) onSwitchToServe(); }}
                      className="flex h-11 shrink-0 items-center gap-2 rounded-xl bg-gray-900 px-5 text-sm font-black text-white transition-colors hover:bg-gray-800 active:scale-95"
                    >
                      <Utensils size={18} strokeWidth={2.8} />
                      提供モードへ
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </header>
      )}

      <main className={mainClassName}>
        {/* POS/ORDERメインは keep-alive: 日計/分析/設定に移っても破棄せず hidden で残し、
            戻る時の再マウント(セッション別getDocs/全再計算/レジUI再描画)のもたつきを無くす。 */}
        <div className={`h-full min-h-0 overflow-hidden ${activeAdminTab === 'pos' ? '' : 'hidden'}`}>
            <Suspense fallback={<TabLoader />}>
              {posView === 'scan' && (
                <PosHomePage
                  activeSessions={activeSessions}
                  onScanSession={handlePosScan}
                  onSelectSession={handlePosScan}
                  storeId={storeId}
                  registerMode={registerMode}
                  isActive={activeAdminTab === 'pos'}
                  onBack={!showAdminHeader ? onBack : undefined}
                  onPaymentResult={handlePaymentResultToast}
                  onCheckoutAmountEntered={handleCheckoutAmountEntered}
                  crm={crm}
                />
              )}

              {posView === 'register' && currentPosSessionId && (
                <PosRegisterPage
                  // 会計画面のまま別の卓のお会計バーコードを読んだ時は作り直す(前の卓の入力・割引を持ち越さない)。
                  key={currentPosSessionId}
                  sessionId={currentPosSessionId}
                  activeSessions={activeSessions}
                  onSwitchSession={handlePosScan}
                  initialCustomerToken={posCheckoutCustomerToken}
                  onBack={() => setPosView('scan')}
                  onComplete={handlePosComplete}
                  onPaymentResult={handlePaymentResultToast}
                  onCheckoutAmountEntered={handleCheckoutAmountEntered}
                  storeId={storeId}
                  crm={crm}
                />
              )}

              {posView === 'receipt' && lastPaymentData && (
                <PosReceiptPage
                  data={lastPaymentData}
                  onNext={handlePosNext}
                  storeId={storeId}
                />
              )}
            </Suspense>

            {paymentResultToast && (
              <div className="pointer-events-none fixed bottom-6 right-6 z-[320] w-[360px] max-w-[calc(100vw-3rem)]">
                <div ref={paymentResultToastRef} className="pointer-events-auto rounded-3xl border border-gray-200 bg-white p-5 text-gray-900 shadow-2xl">
                  <div className="mb-4 flex items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-black text-gray-900">会計完了</p>
                      <h3 className="mt-1 text-xl font-black tracking-tight">
                        {paymentResultToast.isSplitPayment
                          ? `${paymentResultToast.paymentMethodLabel || '現金＋カード'}会計`
                          : paymentResultToast.method === 'cash'
                            ? '現金会計'
                            : paymentResultToast.method === 'card'
                              ? 'カード会計'
                              : paymentResultToast.method === 'qr'
                                ? 'QR決済'
                                : paymentResultToast.method === 'credit'
                                  ? '売掛会計'
                                  : '会計'}
                      </h3>
                    </div>

                    <button
                      type="button"
                      onClick={closePaymentResultToast}
                      className="flex h-9 w-9 items-center justify-center rounded-full bg-gray-100 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-800"
                      aria-label="閉じる"
                    >
                      ×
                    </button>
                  </div>

                  <div className="space-y-2 rounded-2xl bg-gray-50 p-4">
                    <div className="flex items-center justify-between text-sm font-bold text-gray-600">
                      <span>代金</span>
                      <span className="font-mono text-xl font-black text-gray-900">
                        {/* 代金は満額(売掛/金券の充当前)。全額売掛でも0円にならない。 */}
                        ¥{(Number(paymentResultToast.totalAmount ?? paymentResultToast.total ?? 0) + Number(paymentResultToast.voucherAmount || 0)).toLocaleString()}
                      </span>
                    </div>

                    {/* 一部売掛: 満額のうち売掛充当分を明記(残りは現金/カード等)。全額売掛はタイトルで示すため省略。 */}
                    {Number(paymentResultToast.voucherAmount || 0) > 0 && Number(paymentResultToast.totalAmount || 0) > 0 && (
                      <div className="flex items-center justify-between border-t border-dashed border-gray-200 pt-2 text-sm font-bold text-ui">
                        <span>売掛</span>
                        <span className="font-mono text-xl font-black">
                          ¥{Number(paymentResultToast.voucherAmount || 0).toLocaleString()}
                        </span>
                      </div>
                    )}

                    {paymentResultToast.isSplitPayment && Array.isArray(paymentResultToast.payments) && (
                      <div className="space-y-2 border-t border-dashed border-gray-200 pt-2">
                        {paymentResultToast.payments.map((payment, index) => (
                          <div key={`${payment.method}-${index}`} className="flex items-center justify-between text-sm font-bold text-gray-600">
                            <span>{payment.method === 'cash' ? '現金' : payment.method === 'qr' ? 'QR決済' : 'カード'}</span>
                            <span className="font-mono text-xl font-black text-gray-900">
                              ¥{Number(payment.amount || 0).toLocaleString()}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {!paymentResultToast.isSplitPayment && paymentResultToast.method === 'cash' && (
                      <>
                        <div className="flex items-center justify-between text-sm font-bold text-gray-600">
                          <span>預かり金</span>
                          <span className="font-mono text-xl font-black text-gray-900">
                            ¥{Number(paymentResultToast.paymentAmount || 0).toLocaleString()}
                          </span>
                        </div>

                        <div className="flex items-center justify-between border-t border-dashed border-gray-200 pt-2 text-ui">
                          <span className="text-sm font-black">お釣り</span>
                          <span className="font-mono text-3xl font-black">
                            ¥{Number(paymentResultToast.changeAmount || paymentResultToast.change || 0).toLocaleString()}
                          </span>
                        </div>
                      </>
                    )}
                  </div>

                  {paymentResultToast.canPrintReceipt && (
                    <button
                      type="button"
                      onClick={handlePrintPaymentResultReceipt}
                      disabled={isPaymentResultReceiptPrinting}
                      className="mt-4 flex w-full items-center justify-center rounded-2xl bg-gray-900 py-4 text-sm font-black text-white shadow-lg transition-colors hover:bg-black disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isPaymentResultReceiptPrinting
                        ? '印刷中...'
                        : paymentResultToast.receiptType === 'partial'
                          ? 'この会計のレシートを印刷'
                          : 'レシートを印刷'}
                    </button>
                  )}

                  {!paymentResultToast.canPrintReceipt && (
                    <p className="mt-3 text-center text-xs font-bold text-gray-500">
                      この会計のレシートを準備できませんでした。
                    </p>
                  )}
                </div>
              </div>
            )}
        </div>

        {/* 重いサブ画面へ入った直後の1ティック(点灯を先に描くための待ち)は軽いローダーを見せる。 */}
        {activeAdminTab !== 'pos' && activeAdminTab !== mountedAdminTab && <TabLoader />}

        {activeAdminTab === 'dailyClosing' && mountedAdminTab === 'dailyClosing' && canViewAnalytics && (
          <Suspense fallback={<TabLoader />}>
            <AnalyticsPage storeId={storeId} mode="dailyClosing" />
          </Suspense>
        )}

        {activeAdminTab === 'analytics' && mountedAdminTab === 'analytics' && canViewAnalytics && (
          <Suspense fallback={<TabLoader />}>
            <AnalyticsPage storeId={storeId} mode="analytics" />
          </Suspense>
        )}

        {activeAdminTab === 'settings' && mountedAdminTab === 'settings' && canViewSettings && (
          <Suspense fallback={<TabLoader />}>
            <StoreSettingsPage
              user={user}
              storeId={storeId}
              initialSettingsMode={registerMode === 'pos' ? 'pos' : 'order'}
              posProductKeyword={posSettingsProductKeyword}
              onPosProductKeywordChange={setPosSettingsProductKeyword}
              onPosSettingsSubTabChange={setPosSettingsSubTab}
            />
          </Suspense>
        )}
      </main>
    </div>
  );
};

export default AdminApp;
