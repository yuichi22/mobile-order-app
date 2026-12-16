// 分析画面を「ポータルに埋め込む閲覧専用ページ」(/embed/analytics) で使うときのデータの出どころ。
// 埋め込みでは Firestore を直接読まず、POS の関数 getEmbedAnalytics から入場券付きで受け取る
// （お客様・スタッフを特定できる項目は関数側で外してある）。通常の POS 画面では null のまま。
import { createContext, useContext } from 'react';

export const AnalyticsEmbedContext = createContext(null);

/** 埋め込み中なら { storeId, masters, load(kind, payload) }、通常画面なら null */
export const useAnalyticsEmbed = () => useContext(AnalyticsEmbedContext);
