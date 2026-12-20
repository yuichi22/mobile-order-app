import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useAuth } from '../providers/useAuth';
import AppLoading from '../../shared/components/feedback/AppLoading';
import { lazyWithRetry, preloadOnIdle } from '../../shared/utils/lazyWithRetry';
import {
  canAccessAdminPanel,
  canAccessKitchen,
  normalizeUserRole
} from '../../shared/utils/roles';
import { isStoreStopped } from '../../shared/utils/storeAccess';
import { buildSessionUrl, buildPendingCustomerEntryUrl, getRouteState } from './appRouteState';
import SlugEntryRedirect from './SlugEntryRedirect';
import MobileModeSwitcher from '../../shared/components/MobileModeSwitcher';
import { useCoreEntitlements } from '../../shared/hooks/useCoreEntitlements';
import {
  IS_PHONE_AT_BOOT,
  MOBILE_MODES,
  applyDesktopViewport,
  loadMobileMode,
  saveMobileMode
} from '../../shared/utils/mobileDeviceMode';
import { CUSTOMER_DISPLAY_PATH } from '../../features/customerDisplay/customerDisplayService';

const loadLoginPage = () => import('../../features/auth/pages/LoginPage');
const loadRegisterPage = () => import('../../features/auth/pages/RegisterPage');
const loadResetPasswordPage = () => import('../../features/auth/pages/ResetPasswordPage');
const loadPasswordResetConfirmPage = () => import('../../features/auth/pages/PasswordResetConfirmPage');
const loadEmailActionPage = () => import('../../features/auth/pages/EmailActionPage');
const loadLauncherPage = () => import('../../features/launcher/pages/LauncherPage');
const loadSessionJoinPage = () => import('../../features/customer/pages/SessionJoinPage');
const loadSessionStartPage = () => import('../../features/customer/pages/SessionStartPage');
const loadCustomerPage = () => import('../../features/customer/pages/CustomerPage');
const loadKitchenPage = () => import('../../features/kitchen/pages/KitchenPage');
const loadAdminPage = () => import('../../features/admin/pages/AdminPage');
const loadPlatformAdminPage = () => import('../../features/platform/pages/PlatformAdminPage');
const loadPlatformSignupPage = () => import('../../features/platform/pages/PlatformSignupPage');
const loadServePage = () => import('../../features/serve/pages/ServePage');
const loadStaffOrderPage = () => import('../../features/staff-order/pages/StaffOrderPage');
const loadStocktakePage = () => import('../../features/inventory/pages/StocktakePage');
const loadMobileTagRegisterPage = () => import('../../features/mobile/pages/MobileTagRegisterPage');
const loadCoreSsoPage = () => import('../../features/auth/pages/CoreSsoPage');
const loadCustomerDisplayPage = () => import('../../features/customerDisplay/CustomerDisplayPage');

const ServePage = lazyWithRetry(loadServePage, 'serve-page');
const StaffOrderPage = lazyWithRetry(loadStaffOrderPage, 'staff-order-page');
const StocktakePage = lazyWithRetry(loadStocktakePage, 'stocktake-page');
const StocktakeStoreMismatch = lazyWithRetry(() => import('../../features/inventory/components/StocktakeStoreMismatch'), 'stocktake-store-mismatch');
const MobileTagRegisterPage = lazyWithRetry(loadMobileTagRegisterPage, 'mobile-tag-register-page');
const CoreSsoPage = lazyWithRetry(loadCoreSsoPage, 'core-sso-page');
const CustomerDisplayPage = lazyWithRetry(loadCustomerDisplayPage, 'customer-display-page');

const LoginPage = lazyWithRetry(loadLoginPage, 'login-page');
const RegisterPage = lazyWithRetry(loadRegisterPage, 'register-page');
const ResetPasswordPage = lazyWithRetry(loadResetPasswordPage, 'reset-password-page');
const PasswordResetConfirmPage = lazyWithRetry(loadPasswordResetConfirmPage, 'reset-password-confirm-page');
const EmailActionPage = lazyWithRetry(loadEmailActionPage, 'email-action-page');
const LauncherPage = lazyWithRetry(loadLauncherPage, 'launcher-page');
const SessionJoinPage = lazyWithRetry(loadSessionJoinPage, 'session-join-page');
const SessionStartPage = lazyWithRetry(loadSessionStartPage, 'session-start-page');
const CustomerPage = lazyWithRetry(loadCustomerPage, 'customer-page');
const KitchenPage = lazyWithRetry(loadKitchenPage, 'kitchen-page');
const AdminPage = lazyWithRetry(loadAdminPage, 'admin-page');
const PlatformAdminPage = lazyWithRetry(loadPlatformAdminPage, 'platform-admin-page');
const PlatformSignupPage = lazyWithRetry(loadPlatformSignupPage, 'platform-signup-page');

const RouteLoader = () => <AppLoading />;

const QR_NAVIGATION_TIMEOUT_MS = 1800;

// 公開URL(スラッグ) /haus 等の1セグメントパス。既存のローカルパスは除外する。
// 形式は Core 側の slugRules (英小文字始まり・英小文字数字ハイフン・3〜30文字) と同じ。
const SLUG_PATH_RE = /^\/([a-z][a-z0-9-]{1,28}[a-z0-9])$/;
const LOCAL_TOP_PATHS = new Set([
  'login',
  'signup',
  'reset-password',
  'auth',
  'm',
  'staff-order',
  'stocktake',
  'register',
  'api',
  't',
  'sso',
  'embed',
  'display' // お客様モニター(/display)。ここに無いと店舗スラッグとして扱われ、トップへ戻されて行き来が止まらない
]);
// スマホで使う単独画面(QR から開く)。PC版の幅に広げない。
const PHONE_ONLY_PATHS = new Set(['/stocktake', '/m/tag-register']);
const matchEntrySlug = (pathname) => {
  const m = String(pathname || '').match(SLUG_PATH_RE);
  if (!m || LOCAL_TOP_PATHS.has(m[1])) return null;
  return m[1];
};

const AppRouter = () => {
  const { currentUser, storeId: contextStoreId, role, storeAccessStatus, loading, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const routeState = useMemo(() => getRouteState(location), [location]);
  const navigationState = location.state || {};
  const urlStoreId = routeState.storeId;
  const urlInviteToken = routeState.inviteToken;
  const normalizedRole = normalizeUserRole(role);
  const isSuperAdmin = normalizedRole === 'super_admin';
  const isAuthTransitioning = Boolean(
    loading ||
    (currentUser && !currentUser.isAnonymous && typeof storeAccessStatus === 'undefined')
  );

  const activeStoreId = currentUser && !currentUser.isAnonymous
    ? (isSuperAdmin && urlStoreId ? urlStoreId : contextStoreId)
    : (urlStoreId || contextStoreId);
  // スマホは最後に選んだ画面(提供/オーダー/PC版)から始める。初回は提供モード。
  const [mode, setMode] = useState(() => {
    if (routeState.mode !== 'launcher') return routeState.mode;

    if (IS_PHONE_AT_BOOT) return loadMobileMode() || 'serve';

    return 'admin';
  });

  const switchMode = (nextMode) => {
    setMode(nextMode);
    if (IS_PHONE_AT_BOOT) saveMobileMode(nextMode);

    const params = new URLSearchParams(location.search);

    params.delete('start_table');
    params.delete('table_token');
    params.delete('session');
    params.delete('action');
    params.delete('customer_entry');
    params.delete('invite');

    if (nextMode === 'admin') {
      params.delete('mode');
    } else {
      params.delete('admin_tab');
      params.set('mode', nextMode);
    }

    const nextSearch = params.toString();
    navigate(
      {
        pathname: '/',
        search: nextSearch ? `?${nextSearch}` : ''
      },
      { replace: true }
    );
  };

  const [pendingSessionNavigation, setPendingSessionNavigation] = useState(null);
  const [staffOrderAuthGraceExpired, setStaffOrderAuthGraceExpired] = useState(false);
  const pendingSessionNavigationRef = useRef(null);

  const resolvedMode = routeState.mode !== 'launcher' ? routeState.mode : mode;
  const resolvedTableId = routeState.tableId || navigationState.entryTableId || null;
  const resolvedTableToken = routeState.tableToken || navigationState.entryTableToken || null;
  const resolvedSessionId = routeState.sessionId;

  // POSのみの契約(ORDERなし)はスマホで提供・オーダーを出さない(開いたらPC版へ)。
  // 契約情報が無い店舗は管理画面と同じくフェイルオープン。
  const coreEnt = useCoreEntitlements(activeStoreId);
  const posOnlyContract = coreEnt.hasData && coreEnt.pos && !coreEnt.order;

  const effectiveMode = useMemo(() => {
    if (IS_PHONE_AT_BOOT && posOnlyContract && (resolvedMode === 'serve' || resolvedMode === 'staffOrder')) {
      return canAccessAdminPanel(normalizedRole) ? 'admin' : 'launcher';
    }
    if (resolvedMode === 'kitchen' && !canAccessKitchen(normalizedRole)) return 'launcher';
    if (resolvedMode === 'serve' && !canAccessKitchen(normalizedRole)) return 'launcher';
    if (resolvedMode === 'staffOrder' && !canAccessKitchen(normalizedRole)) return 'launcher';
    if (resolvedMode === 'platform' && !isSuperAdmin) return 'launcher';
    if (resolvedMode === 'admin' && !canAccessAdminPanel(normalizedRole)) return 'launcher';
    return resolvedMode;
  }, [resolvedMode, isSuperAdmin, normalizedRole, posOnlyContract]);

  // スマホの画面切り替え: 権限と契約で使える画面だけ出す。PC版のときだけ viewport を PC 幅にする。
  const mobileAllowedModes = useMemo(() => MOBILE_MODES.filter((m) => {
    if (m === 'admin') return canAccessAdminPanel(normalizedRole);
    return !posOnlyContract && canAccessKitchen(normalizedRole);
  }), [normalizedRole, posOnlyContract]);
  const isStaffOrderPath = location.pathname === '/staff-order';
  const mobileCurrentMode = isStaffOrderPath ? 'staffOrder' : effectiveMode;
  // お客様モニター(/display)はスマホでも端末幅のまま全画面で出す(切り替えボタン・PC幅表示を出さない)。
  const isCustomerDisplayPath = location.pathname === CUSTOMER_DISPLAY_PATH;
  const showMobileSwitcher = IS_PHONE_AT_BOOT && Boolean(currentUser) && !currentUser.isAnonymous
    && !isCustomerDisplayPath
    && MOBILE_MODES.includes(mobileCurrentMode);
  const mobileSwitcher = (variant) => (showMobileSwitcher ? (
    <MobileModeSwitcher
      currentMode={mobileCurrentMode}
      allowedModes={mobileAllowedModes}
      onSelect={switchMode}
      variant={variant}
    />
  ) : null);

  useEffect(() => {
    if (!IS_PHONE_AT_BOOT) return;
    // 棚卸し・下げ札登録はスマホ用の単独画面。端末に「PC版」が記憶されていても PC 幅にしない。
    const isPhoneOnlyPath = PHONE_ONLY_PATHS.has(location.pathname);
    applyDesktopViewport(showMobileSwitcher && mobileCurrentMode === 'admin' && !isPhoneOnlyPath);
  }, [showMobileSwitcher, mobileCurrentMode, location.pathname]);

  useEffect(() => {
    if (!currentUser) return undefined;

    return preloadOnIdle([
      loadLauncherPage,
      loadAdminPage,
      ...(isSuperAdmin ? [loadPlatformAdminPage] : []),
      ...(canAccessKitchen(normalizedRole) ? [loadKitchenPage, loadServePage, loadStaffOrderPage] : []),
      ...(currentUser.isAnonymous ? [loadCustomerPage] : [])
    ]);
  }, [currentUser, isSuperAdmin, normalizedRole]);

  useEffect(() => {
    if (effectiveMode !== 'entry' && effectiveMode !== 'joining') return undefined;

    loadCustomerPage().catch(() => {});
    return undefined;
  }, [effectiveMode]);

  const finalizeEntry = (sessionId, targetStoreId, tableId = null, tableToken = null) => {
    const targetUrl = buildSessionUrl(sessionId, targetStoreId);
    const pendingState = {
      sessionId,
      storeId: targetStoreId,
      tableId,
      tableToken,
      targetUrl
    };

    loadCustomerPage().catch(() => {});
    pendingSessionNavigationRef.current = pendingState;
    setPendingSessionNavigation(pendingState);
    navigate(targetUrl, {
      replace: true,
      state: {
        entryTableId: tableId || null,
        entryTableToken: tableToken || null
      }
    });
  };

  useEffect(() => {
    if (location.pathname !== '/staff-order') {
      setStaffOrderAuthGraceExpired(false);
      return undefined;
    }

    if (currentUser) {
      setStaffOrderAuthGraceExpired(false);
      return undefined;
    }

    setStaffOrderAuthGraceExpired(false);

    const timer = window.setTimeout(() => {
      setStaffOrderAuthGraceExpired(true);
    }, 1500);

    return () => {
      window.clearTimeout(timer);
    };
  }, [currentUser, location.pathname]);

  useEffect(() => {
    if (!pendingSessionNavigation) return undefined;

    const isReady = effectiveMode === 'customer'
      && resolvedSessionId === pendingSessionNavigation.sessionId
      && urlStoreId === pendingSessionNavigation.storeId;

    if (!isReady) return undefined;

    pendingSessionNavigationRef.current = null;
    const clearTimer = window.setTimeout(() => {
      setPendingSessionNavigation(null);
    }, 0);

    return () => {
      window.clearTimeout(clearTimer);
    };
  }, [effectiveMode, pendingSessionNavigation, resolvedSessionId, urlStoreId]);

  useEffect(() => {
    if (!pendingSessionNavigation) return undefined;

    const fallbackTimer = window.setTimeout(() => {
      if (pendingSessionNavigationRef.current?.sessionId === pendingSessionNavigation.sessionId) {
        window.location.replace(pendingSessionNavigation.targetUrl);
      }
    }, QR_NAVIGATION_TIMEOUT_MS);

    return () => {
      window.clearTimeout(fallbackTimer);
    };
  }, [pendingSessionNavigation]);

  // 公開URL(スラッグ)入口はログイン状態に関係なく Core ディープリンクへ変換する。
  const entrySlug = matchEntrySlug(location.pathname);
  if (entrySlug) {
    return <SlugEntryRedirect slug={entrySlug} />;
  }

  // AKUTO Core ポータルの「開く」（入場券でログインしてから ?app=… 付きでトップへ）
  if (location.pathname === '/sso') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <CoreSsoPage />
      </Suspense>
    );
  }

  if (isAuthTransitioning) {
    return <RouteLoader />;
  }

  if (location.pathname === '/signup') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <PlatformSignupPage />
      </Suspense>
    );
  }

  if (location.pathname === '/reset-password/confirm') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <PasswordResetConfirmPage />
      </Suspense>
    );
  }

  if (location.pathname === '/auth/action') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <EmailActionPage />
      </Suspense>
    );
  }

  if (location.pathname === '/reset-password') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <ResetPasswordPage />
      </Suspense>
    );
  }

  if (location.pathname === '/m/tag-register') {
    // スマホ引き継ぎ: ページ自身がワンタイムコードを引き換えて自動ログインする(通常の認証ゲート不要)。
    return (
      <Suspense fallback={<RouteLoader />}>
        <MobileTagRegisterPage />
      </Suspense>
    );
  }

  if (location.pathname === '/staff-order') {
    if (!currentUser) {
      if (!staffOrderAuthGraceExpired) {
        return <RouteLoader />;
      }

      const redirectPath = `${location.pathname}${location.search || ''}`;

      return (
        <Suspense fallback={<RouteLoader />}>
          <LoginPage redirectTo={redirectPath} />
        </Suspense>
      );
    }

    if (!activeStoreId) {
      return <RouteLoader />;
    }

    return (
      <Suspense fallback={<RouteLoader />}>
        <StaffOrderPage storeId={activeStoreId} headerAction={mobileSwitcher('header')} />
      </Suspense>
    );
  }

  if (location.pathname === CUSTOMER_DISPLAY_PATH) {
    if (!currentUser || currentUser.isAnonymous) {
      return (
        <Suspense fallback={<RouteLoader />}>
          <LoginPage redirectTo={`${CUSTOMER_DISPLAY_PATH}${location.search || ''}`} />
        </Suspense>
      );
    }

    if (!activeStoreId) {
      return <RouteLoader />;
    }

    return (
      <Suspense fallback={<RouteLoader />}>
        <CustomerDisplayPage storeId={activeStoreId} />
      </Suspense>
    );
  }

  if (location.pathname === '/stocktake') {
    if (!currentUser || currentUser.isAnonymous) {
      const redirectPath = `${location.pathname}${location.search || ''}`;

      return (
        <Suspense fallback={<RouteLoader />}>
          <LoginPage redirectTo={redirectPath} />
        </Suspense>
      );
    }

    if (!activeStoreId) {
      return <RouteLoader />;
    }

    // QR の店舗とログイン中の店舗が違うときは、ログイン中の店舗の棚卸しに数えてしまわないよう先に確かめる。
    if (!isSuperAdmin && urlStoreId && contextStoreId && urlStoreId !== contextStoreId) {
      return (
        <Suspense fallback={<RouteLoader />}>
          <StocktakeStoreMismatch
            qrStoreId={urlStoreId}
            currentStoreId={contextStoreId}
            onRelogin={logout}
            onUseCurrent={() => navigate(`/stocktake?store_id=${encodeURIComponent(contextStoreId)}`, { replace: true })}
          />
        </Suspense>
      );
    }

    return (
      <Suspense fallback={<RouteLoader />}>
        <StocktakePage storeId={activeStoreId} />
      </Suspense>
    );
  }

  if (currentUser && !currentUser.isAnonymous && isStoreStopped(storeAccessStatus)) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-white p-6 text-center">
        <div className="mb-6 flex h-24 w-24 items-center justify-center rounded-full bg-white shadow-sm">
          <ShieldAlert className="h-12 w-12 text-gray-300" />
        </div>
        <h2 className="mb-2 text-2xl font-black text-slate-900">この店舗は現在利用停止中です</h2>
        <p className="max-w-md text-sm leading-relaxed text-slate-600">
          利用停止中のため、このアカウントでは利用できません。再開されるまでしばらくお待ちください。
        </p>
      </div>
    );
  }

  if (effectiveMode === 'joining') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <SessionJoinPage
          sessionId={resolvedSessionId}
          storeId={urlStoreId}
          inviteToken={urlInviteToken}
          onJoin={(sessionId) => finalizeEntry(sessionId, urlStoreId)}
        />
      </Suspense>
    );
  }

  if (effectiveMode === 'entry') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <SessionStartPage
          key={`entry:${urlStoreId || ''}:${resolvedTableId || ''}:${resolvedTableToken || ''}`}
          tableId={resolvedTableId}
          storeId={urlStoreId}
          tableToken={resolvedTableToken}
          onEntryReady={() => navigate(
            buildPendingCustomerEntryUrl(resolvedTableId, urlStoreId, resolvedTableToken),
            {
              replace: true,
              state: {
                entryTableId: resolvedTableId,
                entryTableToken: resolvedTableToken
              }
            }
          )}
        />
      </Suspense>
    );
  }

  if (effectiveMode === 'customer') {
    return (
      <Suspense fallback={<RouteLoader />}>
        <CustomerPage
          sessionId={resolvedSessionId}
          storeId={activeStoreId}
          entryTableId={resolvedTableId || pendingSessionNavigation?.tableId || null}
          entryTableToken={resolvedTableToken || pendingSessionNavigation?.tableToken || null}
          onSessionCreated={(sessionId, createdTableId, createdTableToken) => finalizeEntry(
            sessionId,
            urlStoreId,
            createdTableId || resolvedTableId || pendingSessionNavigation?.tableId || null,
            createdTableToken || resolvedTableToken || pendingSessionNavigation?.tableToken || null
          )}
          onBack={() => { window.location.href = '/login'; }}
        />
      </Suspense>
    );
  }

  if (!currentUser) {
    if (location.pathname === '/register') {
      return (
        <Suspense fallback={<RouteLoader />}>
          <RegisterPage />
        </Suspense>
      );
    }

    return (
      <Suspense fallback={<RouteLoader />}>
        <LoginPage />
      </Suspense>
    );
  }

  const switchToSettings = () => {
    setMode('admin');

    const params = new URLSearchParams(location.search);

    params.delete('mode');
    params.delete('start_table');
    params.delete('table_token');
    params.delete('session');
    params.delete('action');
    params.delete('customer_entry');
    params.delete('invite');
    params.set('admin_tab', 'settings');
    params.set('return_to', 'kitchen');

    navigate(
      {
        pathname: '/',
        search: `?${params.toString()}`
      },
      { replace: true }
    );
  };

  if (!activeStoreId) {
    return (
      <Suspense fallback={<RouteLoader />}>
        <LoginPage />
      </Suspense>
    );
  }

    switch (effectiveMode) {
      case 'kitchen':
        return (
          <Suspense fallback={<RouteLoader />}>
            <KitchenPage
              storeId={activeStoreId}
              onBack={() => switchMode('launcher')}
              onSwitchToRegister={() => switchMode('admin')}
              onSwitchToSettings={switchToSettings}
            />
          </Suspense>
        );

      case 'serve':
        return (
          <Suspense fallback={<RouteLoader />}>
            <ServePage storeId={activeStoreId} headerAction={mobileSwitcher('header')} />
          </Suspense>
        );

      case 'staffOrder':
        return (
          <Suspense fallback={<RouteLoader />}>
            <StaffOrderPage storeId={activeStoreId} headerAction={mobileSwitcher('header')} />
          </Suspense>
        );

      case 'admin':
        return (
          <Suspense fallback={<RouteLoader />}>
            <AdminPage
              onBack={() => switchMode('launcher')}
              onSwitchToKitchen={() => switchMode('kitchen')}
            />
            {mobileSwitcher('desktop')}
          </Suspense>
        );

      case 'platform':
        return (
          <Suspense fallback={<RouteLoader />}>
            <PlatformAdminPage
              onOpenStoreAdmin={(targetStoreId) => {
                const params = new URLSearchParams(location.search);
                params.set('store_id', targetStoreId);
                params.delete('start_table');
                params.delete('table_token');
                params.delete('session');
                params.delete('action');
                params.delete('customer_entry');
                params.delete('invite');
                params.delete('mode');

                navigate(
                  {
                    pathname: '/',
                    search: `?${params.toString()}`
                  },
                  { replace: true }
                );

                setMode('admin');
              }}
            />
          </Suspense>
        );

      case 'launcher':
      default:
        return (
          <Suspense fallback={<RouteLoader />}>
            <LauncherPage
              onModeSelect={switchMode}
              onStartCustomer={() => {
                const tableId = prompt('テーブル番号を入力してください');
                if (tableId) {
                  navigate(`/?start_table=${tableId}&store_id=${activeStoreId}`, { replace: true });
                }
              }}
            />
          </Suspense>
        );
    }
};

export default AppRouter;
