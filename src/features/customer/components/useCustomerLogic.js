import { useEffect, useMemo, useRef, useState } from 'react';
import { httpsCallable } from 'firebase/functions';
import { signInAnonymously } from 'firebase/auth';
import { useCustomerReceipts } from '../hooks/useCustomerReceipts';
import {
  addDoc,
  collection,
  serverTimestamp,
  doc,
  getDoc,
  getDocFromServer,
  onSnapshot,
  setDoc
} from 'firebase/firestore';

import { buildJoinUrl } from '../../../app/routing/appRouteState';
import { auth, db, functionsApi, initializeAuth } from '../../../shared/api/firebase/client';
import { getBusinessStatus } from '../../../shared/utils/businessHours';
import { decorateMenuItemAvailability } from '../../../shared/utils/menuAvailability';
import { useBusinessSettings, useCategoryData, useMenuData, usePeriodData } from '../../store/hooks';
import {
  hasPrefetchedStoreData,
  prefetchCustomerStoreData,
  readPrefetchedStoreSettings
} from '../../store/services/storePrefetchService';
import { useCustomerCart } from '../hooks/useCustomerCart';
import { useCustomerCurrentPeriod } from '../hooks/useCustomerCurrentPeriod';
import { useTableMenuOverride } from '../hooks/useTableMenuOverride';
import { useCustomerOrderHistory } from '../hooks/useCustomerOrderHistory';
import { useCustomerSessionState } from '../hooks/useCustomerSessionState';
import { ensureSessionInvite as ensureSessionInviteRequest } from '../services/customerInviteService';
import {
  bootstrapCustomerSession,
  restoreCustomerSessionMember
} from '../services/customerSessionService';
import {
  clearStoredTableEntryGuard,
  getStoredTableEntryGuard,
  setStoredTableEntryGuard
} from '../utils/entryGuards';
import {
  clearStoredParticipantIdentitiesForSession,
  getPreferredParticipantIdentity,
  linkStoredParticipantIdentityToTable,
  removeStoredParticipantIdentityForTable,
  setStoredParticipantIdentityForSession,
  setStoredParticipantIdentityForTable
} from '../utils/participantIdentity';
import {
  getStoredInviteToken,
  removeStoredInviteToken,
  setStoredInviteToken
} from '../utils/sessionInvite';
import { recordEntryEvent } from '../utils/entryTelemetry';
import { serverNow, syncServerClock } from '../../../shared/utils/serverClock';
import { getStepItemIds } from '../../../shared/utils/crossSellIncluded';

const BOOTSTRAP_TIMEOUT_MS = 12000;

// settings/basic の getDoc が宙吊りになり basicSettings が埋まらない
// （＝黒文字の既定フォールバックのまま）状態を復旧するためのリトライ間隔。
const BASIC_SETTINGS_WATCHDOG_MS = 6000;

const withTimeout = (promise, timeoutMs, timeoutMessage) => {
  let timeoutId = null;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = window.setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise])
    .then((result) => {
      if (timeoutId) window.clearTimeout(timeoutId);
      return result;
    })
    .catch((error) => {
      if (timeoutId) window.clearTimeout(timeoutId);
      throw error;
    });
};

const safeCall = (fn, fallback = null, label = 'safeCall') => {
  try {
    return fn();
  } catch (error) {
    console.warn(`[useCustomerLogic] ${label} failed`, error);
    return fallback;
  }
};

const safeGetStoredTableEntryGuard = (tableContext) => (
  safeCall(() => getStoredTableEntryGuard(tableContext), null, 'getStoredTableEntryGuard')
);

const safeClearStoredTableEntryGuard = (tableContext) => {
  safeCall(() => clearStoredTableEntryGuard(tableContext), undefined, 'clearStoredTableEntryGuard');
};

const safeSetStoredTableEntryGuard = (tableContext, sessionId) => {
  safeCall(() => setStoredTableEntryGuard(tableContext, sessionId), undefined, 'setStoredTableEntryGuard');
};

const safeGetPreferredParticipantIdentity = (params) => (
  safeCall(() => getPreferredParticipantIdentity(params), null, 'getPreferredParticipantIdentity')
);

const safeGetStoredInviteToken = (sessionId) => (
  safeCall(() => getStoredInviteToken(sessionId), '', 'getStoredInviteToken') || ''
);

const safeSetStoredInviteToken = (sessionId, token) => {
  safeCall(() => setStoredInviteToken(sessionId, token), undefined, 'setStoredInviteToken');
};

const safeRemoveStoredInviteToken = (sessionId) => {
  safeCall(() => removeStoredInviteToken(sessionId), undefined, 'removeStoredInviteToken');
};

const safeClearStoredParticipantIdentitiesForSession = (sessionId) => {
  safeCall(
    () => clearStoredParticipantIdentitiesForSession(sessionId),
    undefined,
    'clearStoredParticipantIdentitiesForSession'
  );
};

const safeSetStoredParticipantIdentityForSession = (sessionId, identity) => {
  safeCall(
    () => setStoredParticipantIdentityForSession(sessionId, identity),
    undefined,
    'setStoredParticipantIdentityForSession'
  );
};

const safeSetStoredParticipantIdentityForTable = (params, identity) => {
  safeCall(
    () => setStoredParticipantIdentityForTable(params, identity),
    undefined,
    'setStoredParticipantIdentityForTable'
  );
};

const safeLinkStoredParticipantIdentityToTable = (params) => {
  safeCall(
    () => linkStoredParticipantIdentityToTable(params),
    undefined,
    'linkStoredParticipantIdentityToTable'
  );
};

const safeRemoveStoredParticipantIdentityForTable = (params) => {
  safeCall(
    () => removeStoredParticipantIdentityForTable(params),
    undefined,
    'removeStoredParticipantIdentityForTable'
  );
};

export const useCustomerLogic = (
  sessionId,
  storeId,
  entryTableId = null,
  entryTableToken = null,
  onSessionCreated = null
) => {
  const isEntryPreview = Boolean(!sessionId && storeId && entryTableId);

  const entryTableContext = useMemo(() => (
    isEntryPreview
      ? { storeId, tableId: entryTableId, tableToken: entryTableToken }
      : null
  ), [entryTableId, entryTableToken, isEntryPreview, storeId]);

  // iPhone / Safari / WebView 対策：
  // useState 初期化中に localStorage 系を読まない。
  const [entryBootstrapStatus, setEntryBootstrapStatus] = useState('preparing');
  const [entryBootstrapError, setEntryBootstrapError] = useState('');
  // 「利用中」画面の「もう一度試す」用。進めると bootstrap を再実行する。
  const [entryBootstrapRetryNonce, setEntryBootstrapRetryNonce] = useState(0);
  const onSessionCreatedRef = useRef(onSessionCreated);

  const {
    user,
    loading,
    tableNumber,
    tableDisplayName,
    sessionStatus,
    sessionHostId,
    isSessionEnded,
    sessionError,
    sessionCreatedAtMs,
    sessionKeepAliveAtMs,
    isCurrentUserSessionMember
  } = useCustomerSessionState({ sessionId, storeId });

  const [sessionParticipantIdentity, setSessionParticipantIdentity] = useState(null);

  const storedParticipantIdentity = useMemo(() => (
    safeGetPreferredParticipantIdentity({
      sessionId,
      storeId,
      tableId: entryTableId || tableNumber || null
    })
  ), [entryTableId, sessionId, storeId, tableNumber]);

  const preferredParticipantIdentity = sessionParticipantIdentity || storedParticipantIdentity;

  const { menuItems = [], loading: menuLoading } = useMenuData(storeId);
  const { categories = [], loading: categoryLoading } = useCategoryData(storeId);
  const { periods = [], loading: periodsLoading } = usePeriodData(storeId);
  const { settings: businessSettings, loading: businessLoading } = useBusinessSettings(storeId);

  const [view, setView] = useState('welcome');
  const [activeCategory, setActiveCategory] = useState(null);
  const [activeModal, setActiveModal] = useState(null);
  const [isInviteModalOpen, setIsInviteModalOpen] = useState(false);
  const [modalItem, setModalItem] = useState(null);
  const [optionSelections, setOptionSelections] = useState({});
  const [optionQuantity, setOptionQuantity] = useState(1);
  const [toast, setToast] = useState(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [inviteToken, setInviteToken] = useState('');
  const [isMembershipRestoring, setIsMembershipRestoring] = useState(false);

  // 同一タブでのセッション切替直後は sessionStorage の prefetch が残っているので、
  // getDoc の完了を待たずにテーマ色/ロゴを即座に反映して黒文字表示を避ける。
  const [basicSettings, setBasicSettings] = useState(() => (
    storeId && hasPrefetchedStoreData(storeId) ? readPrefetchedStoreSettings(storeId) : null
  ));
  // どの storeId まで getDoc が確定したかを保持し、派生値で loaded を判定する
  // （effect 本体での同期 setState を避けるため）。
  const [basicSettingsLoadedStoreId, setBasicSettingsLoadedStoreId] = useState(null);
  // 店舗の Core(AKUTO)連携 {coreTenantId, coreSpaceId}。LINE 会員証(ポイント)の案内リンクに使う(2026-10-12)。
  // settings/* は公開読み取り。無い店(未連携)は null = 案内を出さない。
  const [coreLink, setCoreLink] = useState(null);
  // 卓セッションに紐づいた会員 {customerId: {personId, displayName, memberCode}}(「この注文にポイントをつける」の結果)
  const [sessionCrmMembers, setSessionCrmMembers] = useState({});
  // 公開のポイント情報(カード名義・付与率・倍率)。「このお会計で ◯pt」用
  const [crmPointInfo, setCrmPointInfo] = useState(null);
  const [basicSettingsRetryNonce, setBasicSettingsRetryNonce] = useState(0);
  const basicSettingsLoaded = Boolean(storeId) && basicSettingsLoadedStoreId === storeId;

  // 人数モーダル判定の正規ソース。
  // sessions/{sessionId}.partySize があるかどうかを見る。
  const [sessionPartySize, setSessionPartySize] = useState(null);
  const [sessionPartySizeLoaded, setSessionPartySizeLoaded] = useState(false);
  const [crossSellSettings, setCrossSellSettings] = useState(null);

  useEffect(() => {
    if (!storeId || !coreLink?.coreTenantId) return undefined;
    let alive = true;
    httpsCallable(functionsApi, 'crmPublicPointInfo')({ storeId })
      .then((res) => { if (alive) setCrmPointInfo(res.data || null); })
      .catch(() => { if (alive) setCrmPointInfo(null); });
    return () => { alive = false; };
  }, [storeId, coreLink?.coreTenantId]);

  useEffect(() => {
    if (!storeId) return undefined;

    let isMounted = true;

    const loadBasicSettings = async () => {
      try {
        const snapshot = await getDoc(doc(db, 'stores', storeId, 'settings', 'basic'));
        if (!isMounted) return;

        setBasicSettings(snapshot.exists() ? snapshot.data() : null);
        setBasicSettingsLoadedStoreId(storeId);
        // Core 連携は別文書。失敗しても注文には影響させない(案内が出ないだけ)
        getDoc(doc(db, 'stores', storeId, 'settings', 'terminal'))
          .then((t) => { if (isMounted) setCoreLink(t.exists() && t.data()?.coreTenantId ? { coreTenantId: t.data().coreTenantId, coreSpaceId: t.data().coreSpaceId || null } : null); })
          .catch(() => {});
      } catch (error) {
        console.error('Error loading basic settings:', error);
        if (!isMounted) return;
        // エラー(permission等)は解決済みとして扱い、宙吊り(未解決)のみをリトライ対象にする。
        setBasicSettingsLoadedStoreId(storeId);
      }
    };

    loadBasicSettings();

    return () => {
      isMounted = false;
    };
  }, [storeId, basicSettingsRetryNonce]);

  // getDoc が onNext/onError どちらも返さず basicSettings が確定しない場合に再取得する。
  useEffect(() => {
    if (!storeId || basicSettingsLoaded) return undefined;

    const timer = window.setTimeout(() => {
      setBasicSettingsRetryNonce((nonce) => nonce + 1);
    }, BASIC_SETTINGS_WATCHDOG_MS);

    return () => window.clearTimeout(timer);
  }, [storeId, basicSettingsLoaded, basicSettingsRetryNonce]);

  useEffect(() => {
    if (!storeId) return undefined;

    let isMounted = true;

    const loadCrossSellSettings = async () => {
      try {
        const snapshot = await getDoc(doc(db, 'stores', storeId, 'settings', 'crossSell'));

        if (!isMounted) return;

        setCrossSellSettings(snapshot.exists() ? snapshot.data() : null);
      } catch (error) {
        console.error('Error loading cross sell settings:', error);
        if (isMounted) setCrossSellSettings(null);
      }
    };

    loadCrossSellSettings();

    return () => {
      isMounted = false;
    };
  }, [storeId]);

  useEffect(() => {
    if (!storeId || !sessionId) {
      setSessionPartySize(null);
      setSessionPartySizeLoaded(false);
      return undefined;
    }

    setSessionPartySizeLoaded(false);

    const sessionRef = doc(db, 'stores', storeId, 'sessions', sessionId);

    // LINE(会員証)へ飛んで戻った直後、iOS Safari では購読の接続が切れたままで会員の紐づけ
    // (crmMembers)が届かないことがある(2026-10-15 実機: リロードしないとボタンが消えない)。
    // 画面が見えるようになった時にサーバーから読み直す(紐づけは数秒遅れて書かれるので数回)。
    let visTimers = [];
    const refetchSession = async () => {
      try {
        const snap = await getDocFromServer(sessionRef);
        const data = snap.exists() ? snap.data() : null;
        setSessionCrmMembers(data?.crmMembers && typeof data.crmMembers === 'object' ? data.crmMembers : {});
      } catch { /* オフライン等は購読に任せる */ }
    };
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      visTimers.forEach(clearTimeout);
      visTimers = [0, 2500, 6000, 12000].map((ms) => setTimeout(refetchSession, ms));
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);

    const unsubscribe = onSnapshot(
      sessionRef,
      (snapshot) => {
        const data = snapshot.exists() ? snapshot.data() : null;
        setSessionCrmMembers(data?.crmMembers && typeof data.crmMembers === 'object' ? data.crmMembers : {});
        const partySizeValue = data?.partySize;
        const numericPartySize = Number(partySizeValue);

        setSessionPartySize(
          Number.isFinite(numericPartySize) && numericPartySize > 0
            ? numericPartySize
            : null
        );

        setSessionPartySizeLoaded(true);
      },
      (error) => {
        console.error('Error loading customer session party size:', error);
        setSessionPartySize(null);
        setSessionPartySizeLoaded(true);
      }
    );

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      visTimers.forEach(clearTimeout);
    };
  }, [storeId, sessionId]);

  useEffect(() => {
    onSessionCreatedRef.current = onSessionCreated;
  }, [onSessionCreated]);

  // 保存済み participantToken は ref で参照する。effect の依存に入れると identity 保存の
  // たびに再実行され、bootstrap が created→restore と二重に飛んでいた(2026-09 実測)。
  const preferredParticipantTokenRef = useRef('');
  preferredParticipantTokenRef.current = preferredParticipantIdentity?.participantToken || '';

  useEffect(() => {
    if (!isEntryPreview || !entryTableContext) return undefined;

    let isMounted = true;

    const bootstrapEntrySession = async () => {
      setEntryBootstrapStatus('preparing');
      setEntryBootstrapError('');
      prefetchCustomerStoreData(storeId).catch(() => {});
      const bootstrapStartedAt = Date.now();

      try {
        await withTimeout(
          initializeAuth(),
          BOOTSTRAP_TIMEOUT_MS,
          '認証情報の確認に時間がかかっています。'
        );

        let nextUser = auth.currentUser;

        if (!nextUser) {
          const credential = await withTimeout(
            signInAnonymously(auth),
            BOOTSTRAP_TIMEOUT_MS,
            '認証情報の取得に時間がかかっています。'
          );

          nextUser = credential.user;
        }

        const idToken = await withTimeout(
          nextUser.getIdToken(),
          BOOTSTRAP_TIMEOUT_MS,
          '認証情報の取得に時間がかかっています。'
        );

        const result = await withTimeout(
          bootstrapCustomerSession({
            idToken,
            storeId,
            tableId: entryTableId,
            tableToken: entryTableToken,

            // タブを閉じた本人の復元を可能にするため participantToken は送る。
            // ただしサーバー側で「現在テーブルの active session と一致する token だけ restore」する前提。
            participantToken: preferredParticipantTokenRef.current
          }),
          BOOTSTRAP_TIMEOUT_MS,
          'セッション開始に時間がかかっています。'
        );

        if (!isMounted) return;

        syncServerClock(result?.serverNow);
        recordEntryEvent('bootstrap_result', {
          storeId,
          tableId: entryTableId,
          sessionId: result?.sessionId || '',
          action: result?.action || '',
          hadStoredToken: Boolean(preferredParticipantTokenRef.current),
          uid: nextUser?.uid || '',
          bootstrapMs: Date.now() - bootstrapStartedAt
        });

        // joined = 注文前のセッションにテーブルQRで合流(同卓の2台目以降)。restore と同じ扱い。
        if (result.action === 'restore' || result.action === 'created' || result.action === 'joined') {
          if (result.participantToken && result.participantId) {
            const identity = {
              sessionId: result.sessionId,
              participantToken: result.participantToken,
              participantId: result.participantId
            };

            safeSetStoredParticipantIdentityForSession(result.sessionId, identity);
            safeSetStoredParticipantIdentityForTable(
              { storeId, tableId: entryTableId },
              identity
            );
            setSessionParticipantIdentity(identity);
          }

          safeClearStoredTableEntryGuard(entryTableContext);

          const resolvedInviteToken = result.inviteToken || safeGetStoredInviteToken(result.sessionId);

          if (resolvedInviteToken) {
            safeSetStoredInviteToken(result.sessionId, resolvedInviteToken);
          }

          onSessionCreatedRef.current?.(result.sessionId, entryTableId, entryTableToken);
          return;
        }

        if (result.action === 'occupied' || result.action === 'blocked_reuse') {
          // ⚠ ここで保存済み identity を消してはいけない。一時的に弾かれただけの本人が
          //   復帰用トークンを失い、恒久ロックになっていた(2026-09 「利用中です」多発の一因)。
          safeClearStoredTableEntryGuard(entryTableContext);

          setEntryBootstrapStatus('locked');
          return;
        }

        if (result.action === 'disabled') {
          setEntryBootstrapStatus('disabled');
          return;
        }

        if (result.action === 'stopped') {
          setEntryBootstrapStatus('stopped');
          return;
        }

        setEntryBootstrapStatus('error');
        setEntryBootstrapError('テーブル情報の確認に失敗しました。');
      } catch (error) {
        console.error('Customer entry bootstrap error:', error);

        if (!isMounted) return;

        recordEntryEvent('bootstrap_error', {
          storeId,
          tableId: entryTableId,
          message: String(error?.message || '').slice(0, 120),
          bootstrapMs: Date.now() - bootstrapStartedAt
        });

        setEntryBootstrapStatus('error');
        setEntryBootstrapError(error.message || 'テーブル情報の確認に失敗しました。');
      }
    };

    bootstrapEntrySession();

    return () => {
      isMounted = false;
    };
  }, [
    entryBootstrapRetryNonce,
    entryTableContext,
    entryTableId,
    entryTableToken,
    isEntryPreview,
    storeId
  ]);

  const showToast = (message, type = 'success') => setToast({ message, type });

  const {
    cart,
    setCart,
    cartTotal,
    confirmAddToCart,
    decreaseCartItem,
    removeCartItem,
    normalizeCartItems
  } = useCustomerCart(showToast);

  const safeCart = Array.isArray(cart) ? cart : [];
  const customerParticipantId = preferredParticipantIdentity?.participantId || '';
  const resolvedTableNumber = tableNumber || entryTableId || null;
  const baseCurrentPeriod = useCustomerCurrentPeriod(periods);
  const tableMenuOverride = useTableMenuOverride({
    storeId,
    tableId: resolvedTableNumber,
    periods
  });
  const currentPeriod = tableMenuOverride?.period || baseCurrentPeriod;
  // 端末の時計ではなくサーバー補正後の時刻で営業時間を判定する
  const businessStatus = useMemo(() => getBusinessStatus(businessSettings, serverNow()), [businessSettings]);

  const {
    orderHistory,
    historyLoading,
    myTotal,
    grandTotal,
    myOrderHistory,
    registerOptimisticOrder
  } = useCustomerOrderHistory({
    sessionId,
    storeId,
    user,
    participantId: customerParticipantId
  });

const {
  receipts: customerReceipts,
  latestReceipt,
  receiptsLoading
} = useCustomerReceipts({
  sessionId,
  storeId,
  participantId: customerParticipantId,
  userId: user?.uid || ''
});

  const contentLoading = menuLoading || categoryLoading || periodsLoading || businessLoading;

  useEffect(() => {
    if (categories.length > 0 && !activeCategory) {
      setActiveCategory(categories[0].id);
    }
  }, [categories, activeCategory]);

  useEffect(() => {
    if (resolvedTableNumber) {
      setView((currentView) => (currentView === 'welcome' ? 'menu' : currentView));
    }
  }, [resolvedTableNumber]);

  useEffect(() => {
    setInviteToken(safeGetStoredInviteToken(sessionId));
  }, [sessionId]);

  useEffect(() => {
    if (!sessionParticipantIdentity?.sessionId || !sessionId) return;

    if (String(sessionParticipantIdentity.sessionId) !== String(sessionId)) {
      setSessionParticipantIdentity(null);
    }
  }, [sessionId, sessionParticipantIdentity?.sessionId]);

  useEffect(() => {
    if (!sessionId) return;

    if (sessionStatus !== 'active' || isSessionEnded) {
      safeRemoveStoredInviteToken(sessionId);
      setInviteToken('');
      setSessionParticipantIdentity(null);

      if (isSessionEnded) {
        safeClearStoredParticipantIdentitiesForSession(sessionId);

        if (storeId && resolvedTableNumber) {
          safeRemoveStoredParticipantIdentityForTable({
            storeId,
            tableId: resolvedTableNumber
          });
        }

        if (storeId && entryTableId) {
          safeRemoveStoredParticipantIdentityForTable({
            storeId,
            tableId: entryTableId
          });
        }
      }
    }
  }, [
    entryTableId,
    resolvedTableNumber,
    sessionId,
    sessionStatus,
    isSessionEnded,
    storeId
  ]);

  useEffect(() => {
    if (
      !sessionId
      || !storeId
      || !user
      || sessionStatus !== 'active'
      || !preferredParticipantIdentity?.participantToken
      || isCurrentUserSessionMember !== false
    ) {
      setIsMembershipRestoring(false);
      return undefined;
    }

    let isMounted = true;

    const restoreMembership = async () => {
      setIsMembershipRestoring(true);

      try {
        const idToken = await auth.currentUser?.getIdToken();
        if (!idToken) return;

        const result = await restoreCustomerSessionMember({
          idToken,
          storeId,
          sessionId,
          participantToken: preferredParticipantIdentity.participantToken
        });

        if (!isMounted) return;

        if (result.participantToken && result.participantId) {
          const identity = {
            sessionId,
            participantToken: result.participantToken,
            participantId: result.participantId
          };

          safeSetStoredParticipantIdentityForSession(sessionId, identity);

          if (resolvedTableNumber) {
            safeSetStoredParticipantIdentityForTable(
              { storeId, tableId: resolvedTableNumber },
              identity
            );
          }

          setSessionParticipantIdentity(identity);
        }
      } catch (error) {
        console.error('Customer session membership restore error:', error);
      } finally {
        if (isMounted) setIsMembershipRestoring(false);
      }
    };

    restoreMembership();

    return () => {
      isMounted = false;
    };
  }, [
    isCurrentUserSessionMember,
    preferredParticipantIdentity?.participantToken,
    resolvedTableNumber,
    sessionId,
    sessionStatus,
    storeId,
    user
  ]);

  useEffect(() => {
    if (!sessionId || !storeId || !resolvedTableNumber || !preferredParticipantIdentity) return;

    safeLinkStoredParticipantIdentityToTable({
      sessionId,
      storeId,
      tableId: resolvedTableNumber
    });
  }, [preferredParticipantIdentity, resolvedTableNumber, sessionId, storeId]);

  useEffect(() => {
    if (
      sessionStatus !== 'active' ||
      !sessionId ||
      !storeId ||
      !resolvedTableNumber ||
      !user ||
      // ホストだけでなく、合流した同席者にも同席者QRを出す(3人目以降の合流用)。
      (user.uid !== sessionHostId && isCurrentUserSessionMember !== true) ||
      inviteToken
    ) {
      return undefined;
    }

    let isMounted = true;

    const ensureInviteToken = async () => {
      try {
        const idToken = await auth.currentUser?.getIdToken();
        if (!idToken) return;

        const result = await ensureSessionInviteRequest({
          idToken,
          storeId,
          sessionId
        });

        if (!isMounted) return;

        safeSetStoredInviteToken(sessionId, result.inviteToken);
        setInviteToken(result.inviteToken);
      } catch {
        // 招待トークンの取得に失敗しても表示は維持する
      }
    };

    ensureInviteToken();

    return () => {
      isMounted = false;
    };
  }, [sessionId, storeId, resolvedTableNumber, user, sessionHostId, isCurrentUserSessionMember, inviteToken, sessionStatus]);

  const getLocalDateKey = (date = serverNow()) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const isMenuItemCustomerVisible = (item, todayKey = getLocalDateKey()) => {
    const visibility = item?.customerVisibility || 'visible';

    if (visibility === 'hidden') {
      return false;
    }

    if (visibility !== 'scheduled') {
      return true;
    }

    const fromDate = String(item?.visibleFromDate || '').trim();
    const toDate = String(item?.visibleToDate || '').trim();

    if (fromDate && todayKey < fromDate) {
      return false;
    }

    if (toDate && todayKey > toDate) {
      return false;
    }

    return true;
  };

  const availableMenuItems = useMemo(
    () => menuItems.map((item) => decorateMenuItemAvailability(item)),
    [menuItems]
  );

  // クロスセルの「商品を指定」ステップに載っている商品の ID。
  // 顧客画面で非表示(hidden)の商品も、そのステップの中だけは選べるようにする（セットだけで出す品）。
  const crossSellStepItemIds = useMemo(() => {
    const ids = new Set();
    const flows = Array.isArray(crossSellSettings?.flows) ? crossSellSettings.flows : [];

    flows
      .filter((flow) => flow?.enabled !== false)
      .forEach((flow) => {
        (Array.isArray(flow?.steps) ? flow.steps : []).forEach((step) => {
          getStepItemIds(step).forEach((id) => ids.add(id));
        });
      });

    return ids;
  }, [crossSellSettings]);

  const customerVisibleMenuItems = useMemo(() => {
    const todayKey = getLocalDateKey();
    return availableMenuItems.flatMap((item) => {
      if (isMenuItemCustomerVisible(item, todayKey)) return [item];

      // 非表示の商品でも「商品を指定」ステップに載っていれば、そのステップ専用として残す
      if ((item?.customerVisibility || 'visible') === 'hidden' && crossSellStepItemIds.has(String(item.id))) {
        return [{ ...item, crossSellStepOnly: true }];
      }

      return [];
    });
  }, [availableMenuItems, crossSellStepItemIds]);

  const filteredMenuItems = useMemo(() => {
    if (!activeCategory) return [];

    const timeAllowedItems = customerVisibleMenuItems.filter((item) => {
      if (!item.periods || item.periods.length === 0) return true;
      if (!currentPeriod) return false;
      return item.periods.includes(currentPeriod.id);
    });

    return timeAllowedItems.filter((item) => item.category === activeCategory);
  }, [customerVisibleMenuItems, currentPeriod, activeCategory]);

  const menuItemsById = useMemo(
    () => Object.fromEntries(customerVisibleMenuItems.map((item) => [item.id, item])),
    [customerVisibleMenuItems]
  );

  const inviteUrl = useMemo(() => {
    if (!sessionId || !storeId || !inviteToken) return '';
    return `${window.location.origin}${buildJoinUrl(sessionId, storeId, inviteToken)}`;
  }, [sessionId, storeId, inviteToken]);

  const inviteQrUrl = useMemo(() => {
    if (!inviteUrl) return '';
    return `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(inviteUrl)}`;
  }, [inviteUrl]);

  // 注文ボタンが「弾かれた」事象を記録する(原因調査用の恒久テレメトリ)。
  // 発火はエラー時のみ＝低頻度。fire-and-forget・個人情報なし・失敗は無視(注文UXは止めない)。
  const recordOrderBlockEvent = (reason, details = {}) => {
    try {
      if (!storeId) return;
      addDoc(collection(db, 'stores', storeId, 'orderBlockEvents'), {
        reason,
        sessionId: sessionId || '',
        tableId: resolvedTableNumber || '',
        participantId: customerParticipantId || '',
        menuLoading: Boolean(menuLoading),
        menuCount: Object.keys(menuItemsById).length,
        currentPeriodId: currentPeriod?.id || '',
        currentPeriodName: currentPeriod?.name || '',
        cartItemIds: safeCart.map((item) => item.id),
        clientTime: new Date().toISOString(),
        createdAt: serverTimestamp(),
        ...details
      }).catch(() => {});
    } catch {
      /* テレメトリ失敗は無視 */
    }
  };

  const placeOrder = async () => {
    if (!sessionId) {
      showToast('セッション準備中です。少し待ってからお試しください。', 'error');
      return;
    }

    if (isProcessing || safeCart.length === 0 || !user || !resolvedTableNumber) return;

    if (isMembershipRestoring || isCurrentUserSessionMember === false) {
      showToast('接続を復元中です。少し待ってからお試しください。', 'error');
      return;
    }

    if (!customerParticipantId) {
      showToast('参加情報を準備中です。少し待ってからお試しください。', 'error');
      return;
    }

    if (!businessStatus.isTakingOrders) {
      recordOrderBlockEvent('not-taking-orders', { businessMessage: businessStatus.message });
      showToast(businessStatus.message, 'error');
      return;
    }

    // 混雑時にメニュー購読が未完了/一瞬空になると menuItemsById が空になり、
    // カート内商品が「存在しない」と誤判定されて「〇〇は現在注文できません」の
    // 赤エラーが出てしまう。事前チェックはメニューがロード済みのときだけ行い、
    // 未ロード時は弾かずサーバ側の再検証（存在/売り切れ/在庫）に委ねる。
    const menuReady = !menuLoading && Object.keys(menuItemsById).length > 0;

    if (menuReady) {
      const unavailableItem = safeCart.find((item) => !menuItemsById[item.id]);
      if (unavailableItem) {
        if (import.meta.env.DEV) {
          console.warn('[placeOrder] availability guard', {
            reason: 'item-not-in-loaded-menu',
            itemId: unavailableItem.id,
            itemName: unavailableItem.name,
            menuCount: Object.keys(menuItemsById).length,
            menuLoading,
            storeId
          });
        }
        recordOrderBlockEvent('item-not-in-menu', {
          itemId: unavailableItem.id,
          itemName: unavailableItem.name
        });
        showToast(`${unavailableItem.name} は現在注文できません`, 'error');
        return;
      }

      const soldOutItem = safeCart.find((item) => menuItemsById[item.id]?.isSoldOut);
      if (soldOutItem) {
        recordOrderBlockEvent('sold-out', { itemId: soldOutItem.id, itemName: soldOutItem.name });
        showToast(`${soldOutItem.name} は売り切れのため注文できません`, 'error');
        return;
      }

      const exceededLimitedItem = safeCart.find((item) => {
        const latestItem = menuItemsById[item.id];
        if (!latestItem || !Number.isFinite(latestItem.remainingQuantity)) return false;
        return item.quantity > latestItem.remainingQuantity;
      });

      if (exceededLimitedItem) {
        const latestItem = menuItemsById[exceededLimitedItem.id];
        recordOrderBlockEvent('stock-exceeded', {
          itemId: exceededLimitedItem.id,
          itemName: exceededLimitedItem.name,
          remaining: latestItem.remainingQuantity,
          requested: exceededLimitedItem.quantity
        });
        showToast(`${exceededLimitedItem.name} の残りは ${latestItem.remainingQuantity} 点です`, 'error');
        return;
      }
    } else if (import.meta.env.DEV) {
      console.warn('[placeOrder] menu not ready, skipping client pre-check (server will validate)', {
        menuLoading,
        menuCount: Object.keys(menuItemsById).length,
        storeId,
        cartItemIds: safeCart.map((item) => item.id)
      });
    }

    const externalCustomer = user?.spaceOsCustomerUid
      ? {
          provider: 'spaceos',
          tenantId: user.spaceOsTenantId || '',
          uid: user.spaceOsCustomerUid
        }
      : null;

    setIsProcessing(true);

    try {

      const resolvedPartySize = Number(sessionPartySize || 0);
      const orderPartySize = resolvedPartySize > 0 ? resolvedPartySize : null;

      const isPrepayFlow = businessSettings?.orderFlow === 'prepay';
      // カートを空にする前に楽観反映用の内容を控える。
      const optimisticItems = safeCart.map((item) => ({
        ...item,
        quantity: Number(item.quantity || 0),
        unitPrice: Number(item.unitPrice ?? item.price ?? 0),
        status: 'pending',
        kitchenStatus: 'pending'
      }));
      const optimisticTotal = Number(cartTotal || 0);
      let placedOrderId = '';


      if (isPrepayFlow) {
        const idToken = await auth.currentUser?.getIdToken();

        if (!idToken) {
          showToast('ログイン状態を確認できませんでした。', 'error');
          return;
        }

        const response = await fetch('/api/createPrepayOrder', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
          },
            body: JSON.stringify({
              storeId,
              sessionId,
              tableId: resolvedTableNumber,
              partySize: orderPartySize,
              participantId: customerParticipantId,
              cart: safeCart,
              totalPrice: cartTotal,
              externalCustomer
            })
        });

        const payload = await response.json().catch(() => ({}));

        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error?.message || '事前決済注文に失敗しました。');
        }

        placedOrderId = String(payload.orderId || '');
          } else {
            const idToken = await auth.currentUser?.getIdToken();

            if (!idToken) {
              showToast('ログイン状態を確認できませんでした。', 'error');
              return;
            }

            const response = await fetch('/api/createPostpayOrder', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`
              },
              body: JSON.stringify({
                storeId,
                sessionId,
                tableId: resolvedTableNumber,
                partySize: orderPartySize,
                participantId: customerParticipantId,
                cart: safeCart,
                totalPrice: cartTotal,
                externalCustomer
              })
            });

            const payload = await response.json().catch(() => ({}));

            if (!response.ok || !payload?.ok) {
              throw new Error(payload?.error?.message || '注文の送信に失敗しました。');
            }

            placedOrderId = String(payload.orderId || '');
          }

      // 成立した注文を即座に画面へ反映(会計金額・注文履歴・お会計ボタンの空白期間をなくす)。
      // 実データが onSnapshot で届いたら同一 orderId で自動的に置き換わる。
      if (placedOrderId) {
        registerOptimisticOrder?.({
          id: placedOrderId,
          sessionId,
          tableId: resolvedTableNumber,
          tableNumber: resolvedTableNumber,
          participantId: customerParticipantId,
          customerId: customerParticipantId,
          userId: user?.uid || customerParticipantId,
          items: optimisticItems,
          totalPrice: optimisticTotal,
          status: 'pending',
          paymentStatus: isPrepayFlow ? 'paid' : 'unpaid',
          orderFlow: isPrepayFlow ? 'prepay' : 'postpay',
          partySize: orderPartySize,
          timestamp: new Date()
        });
      }

      setCart([]);
      setView('history');
      setToast(null);
    } catch (error) {
      showToast(error.message || '注文の送信に失敗しました', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // 未注文自動退席の「注文を続ける」。延長時刻をセッションに記録し、
  // サーバーの autoVacate cron はこの時刻を起点に数え直す。
  const keepNoOrderSessionAlive = async () => {
    if (!storeId || !sessionId) return;

    try {
      await setDoc(
        doc(db, 'stores', storeId, 'sessions', sessionId),
        { noOrderKeepAliveAt: serverTimestamp() },
        { merge: true }
      );
    } catch (error) {
      console.warn('[keepNoOrderSessionAlive] failed', error);
    }
  };

  // 未注文自動退席の「退席する」。サーバー側で注文ゼロを確認のうえ即時退席。
  const leaveNoOrderSession = async () => {
    if (!storeId || !sessionId) {
      throw new Error('セッション情報を確認できませんでした。');
    }

    const idToken = await auth.currentUser?.getIdToken();

    if (!idToken) {
      throw new Error('ログイン状態を確認できませんでした。');
    }

    const response = await fetch('/api/leaveNoOrderSession', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify({ storeId, sessionId })
    });

    const payload = await response.json().catch(() => ({}));

    if (!response.ok || !payload?.ok) {
      throw new Error(payload?.error?.message || '退席処理に失敗しました。');
    }
  };

  const handleCallStaff = async (type) => {
    if (!sessionId) {
      showToast('セッション準備中のため、少し待ってからお試しください。', 'error');
      return;
    }

    if (!user || !resolvedTableNumber) return;

    if (isMembershipRestoring || isCurrentUserSessionMember === false) {
      showToast('接続を復元中です。少し待ってからお試しください。', 'error');
      return;
    }

    const requestType = type === 'accounting' ? 'check' : 'call';

    try {
      await addDoc(collection(db, 'stores', storeId, 'serviceRequests'), {
        tableId: resolvedTableNumber,
        sessionId,
        type: requestType,
        status: 'pending',
        createdAt: serverTimestamp()
      });

      if (requestType === 'check') {
        setView('history');
        setActiveModal('accounting_instruction');
      } else {
        showToast('スタッフをお呼びしました');
        setActiveModal(null);
      }
    } catch {
      showToast('送信に失敗しました', 'error');
    }
  };

  const effectiveSessionStatus = isEntryPreview
    ? (entryBootstrapStatus === 'preparing' ? 'preparing' : entryBootstrapStatus)
    : sessionStatus;

  return {
    user,
    // お会計バーコードに本人(注文の customerId)を含め、レジでその人の分を選べるようにする。
    customerParticipantId,
    loading,
    contentLoading,
    menuItems: filteredMenuItems,
    allMenuItems: customerVisibleMenuItems,
    menuItemsById,
    categories,
    view,
    setView,
    basicSettings,
    coreLink,
    sessionCrmMembers,
    crmPointInfo,
    sessionPartySize,
    sessionPartySizeLoaded,
    tableNumber: resolvedTableNumber,
    tableDisplayName,
    activeCategory,
    setActiveCategory,
    cart,
    setCart,
    orderHistory,
    customerReceipts,
    latestReceipt,
    receiptsLoading,
    myOrderHistory,
    historyLoading,
    activeModal,
    setActiveModal,
    isInviteModalOpen,
    setIsInviteModalOpen,
    modalItem,
    setModalItem,
    toast,
    setToast,
    currentPeriod,
    businessStatus,
    isProcessing,
    sessionStatus: effectiveSessionStatus,
    sessionHostId,
    isSessionEnded: isEntryPreview ? false : isSessionEnded,
    sessionError: isEntryPreview ? entryBootstrapError : sessionError,
    retryEntryBootstrap: isEntryPreview
      ? () => setEntryBootstrapRetryNonce((nonce) => nonce + 1)
      : null,
    cartTotal,
    myTotal,
    grandTotal,
    inviteUrl,
    inviteQrUrl,
    isMembershipRestoring,
    crossSellSettings,
    confirmAddToCart,
    decreaseCartItem,
    removeCartItem,
    normalizeCartItems,
    placeOrder,
    handleCallStaff,
    orderHistory,
    sessionCreatedAtMs,
    sessionKeepAliveAtMs,
    keepNoOrderSessionAlive,
    leaveNoOrderSession
  };
};