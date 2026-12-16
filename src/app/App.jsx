import React, { Suspense } from 'react';

import { AuthProvider } from './providers/AuthProvider';
import AppRouter from './routing/AppRouter';
import CoreSpaceLinkGuard from './routing/CoreSpaceLinkGuard';
import { AppConfirmHost } from '../shared/components/feedback/AppConfirmDialog';
import AppLoading from '../shared/components/feedback/AppLoading';
import { lazyWithRetry } from '../shared/utils/lazyWithRetry';

// ポータルに埋め込む閲覧専用の分析（ログインしない。AuthProvider の匿名ログイン等も動かさない）
const EmbedAnalyticsPage = lazyWithRetry(
  () => import('../features/admin/Analytics/embed/EmbedAnalyticsPage'),
  'embed-analytics-page'
);
const isEmbedAnalyticsPath = () => /^\/embed\/analytics\/?$/.test(window.location.pathname);

const App = () => {
  if (isEmbedAnalyticsPath()) {
    return (
      <Suspense fallback={<AppLoading />}>
        <EmbedAnalyticsPage />
      </Suspense>
    );
  }
  return (
    <AuthProvider>
      <AppRouter />
      {/* Akuto Core ポータルの「開く」リンク(?tenantId&spaceId&app)の拠点突き合わせ */}
      <CoreSpaceLinkGuard />
      <AppConfirmHost />
    </AuthProvider>
  );
};

export default App;
