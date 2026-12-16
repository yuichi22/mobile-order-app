/* global process, Buffer */
// embedAnalytics.js
// ポータル（AKUTO Core）の「分析」に POS の分析画面を閲覧専用で埋め込む（2026-12-16）。
// - issueAnalyticsTicket: Core の issuePosAnalyticsView が呼ぶ（Bearer <CORE_SALES_SECRET>）。
//   Core が見せてよいと確かめた拠点（spaceIds）に結び付いた店舗（coreLinks）の分だけ見られる入場券を返す
// - getEmbedAnalytics: 埋め込みページ（/embed/analytics）が入場券を付けて呼ぶ。ログイン不要。
//   分析画面が Firestore から読んでいたもの（取引・EC注文・注文・分類・ブランド・商品の分類）を、
//   お客様・スタッフを特定できる項目を外して返す（embedAnalyticsLogic.sanitizeRecord）。書き込みは無い
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldPath, Timestamp, getFirestore } from "firebase-admin/firestore";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  ANALYTICS_TICKET_TTL_MS, isTicketFormat, parseRange, parseTicketRequest, pickStoreSettings,
  sanitizeRecord, ticketDocId, ticketProblem,
} from "./embedAnalyticsLogic.js";

const REGION = "asia-northeast1";
if (!getApps().length) initializeApp();
const db = getFirestore("main");
const str = (v) => String(v ?? "").trim();

const hasCoreSecret = (authorization) => {
  const secret = str(process.env.CORE_SALES_SECRET);
  const authz = String(authorization || "");
  const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length).trim() : "";
  if (!secret) return false;
  const a = Buffer.from(bearer);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
};

const appBase = () =>
  str(process.env.PROVISION_BASE_URL) || str(process.env.APP_BASE_URL) || `https://${process.env.GCLOUD_PROJECT}.web.app`;

export const issueAnalyticsTicket = onRequest({ region: REGION, cors: false, invoker: "public" }, async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method-not-allowed" });
  if (!hasCoreSecret(req.get("authorization"))) return res.status(401).json({ ok: false, error: "unauthorized" });
  const input = parseTicketRequest(req.body);
  if (!input) return res.status(400).json({ ok: false, error: "invalid-input" });
  try {
    const stores = [];
    for (const spaceId of input.spaceIds) {
      const link = await db.collection("coreLinks").doc(`${input.tenantId}__${spaceId}`).get();
      const storeId = str(link.data()?.storeId);
      if (!storeId || stores.some((s) => s.storeId === storeId)) continue;
      const basic = await db.doc(`stores/${storeId}/settings/basic`).get();
      stores.push({ spaceId, storeId, name: str(basic.data()?.name) || storeId });
    }
    if (stores.length === 0) return res.json({ ok: true, ticket: null, stores: [] });
    const ticket = randomBytes(32).toString("base64url");
    const expiresAtMs = Date.now() + ANALYTICS_TICKET_TTL_MS;
    await db.collection("analyticsTickets").doc(ticketDocId(ticket)).set({
      tenantId: input.tenantId, storeIds: stores.map((s) => s.storeId), stores,
      expiresAtMs, expiresAt: Timestamp.fromMillis(expiresAtMs), createdAt: Timestamp.now(),
    });
    return res.json({ ok: true, ticket, stores, expiresAtMs, viewUrl: `${appBase()}/embed/analytics` });
  } catch (e) {
    console.error("[issueAnalyticsTicket]", e);
    return res.status(500).json({ ok: false, error: "internal" });
  }
});

const colDocs = async (storeId, name) => {
  const snap = await db.collection("stores").doc(storeId).collection(name).get();
  return snap.docs.map((d) => ({ id: d.id, ...sanitizeRecord(d.data()) }));
};

async function byIds(storeId, name, ids, pick) {
  const out = [];
  const list = [...new Set((ids || []).map(str).filter(Boolean))].slice(0, 3000);
  for (let i = 0; i < list.length; i += 30) {
    const chunk = list.slice(i, i + 30);
    const snap = await db.collection("stores").doc(storeId).collection(name).where(FieldPath.documentId(), "in", chunk).get();
    snap.forEach((d) => out.push(pick(d)));
  }
  return out;
}

export const getEmbedAnalytics = onCall({ region: REGION, memory: "1GiB", timeoutSeconds: 120 }, async (request) => {
  const d = request.data || {};
  const ticket = str(d.ticket);
  const kind = str(d.kind);
  if (!isTicketFormat(ticket)) throw new HttpsError("invalid-argument", "入場券が正しくありません。");
  const tSnap = await db.collection("analyticsTickets").doc(ticketDocId(ticket)).get();
  const tData = tSnap.exists ? tSnap.data() : null;
  if (kind === "stores") {
    // 入場券で見られる店舗の一覧（店舗の切り替え用）
    const problem = ticketProblem(tData, tData?.storeIds?.[0] || "");
    if (problem) throw new HttpsError("permission-denied", "表示の期限が切れました。ポータルで開き直してください。");
    return { ok: true, stores: (tData.stores || []).map((s) => ({ storeId: str(s.storeId), name: str(s.name) })), expiresAtMs: tData.expiresAtMs };
  }
  const storeId = str(d.storeId);
  if (!storeId) throw new HttpsError("invalid-argument", "店舗が指定されていません。");
  const problem = ticketProblem(tData, storeId);
  if (problem) {
    throw new HttpsError("permission-denied", problem === "expired"
      ? "表示の期限が切れました。ポータルで開き直してください。"
      : "この店舗の分析は見られません。");
  }
  const store = db.collection("stores").doc(storeId);
  try {
    if (kind === "masters") {
      const [basic, business, categories, periods, menu, pc, pg, sa, closings] = await Promise.all([
        store.collection("settings").doc("basic").get(),
        store.collection("settings").doc("business").get(),
        store.collection("settings").doc("categories").get(),
        store.collection("settings").doc("periods").get(),
        store.collection("menuItems").select("name", "category").get(),
        colDocs(storeId, "productCategories"),
        colDocs(storeId, "productCategoryGroups"),
        colDocs(storeId, "productSalesAreas"),
        store.collection("dailyClosings").where("status", "==", "closed").get(),
      ]);
      const closedKeys = closings.docs.map((c) => str(c.data()?.dateKey) || c.id).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
      return {
        ok: true,
        storeSettings: pickStoreSettings(basic.data()),
        businessSettings: business.exists ? sanitizeRecord(business.data()) : null,
        categories: Array.isArray(categories.data()?.list) ? sanitizeRecord(categories.data().list) : [],
        periods: Array.isArray(periods.data()?.list) ? sanitizeRecord(periods.data().list) : [],
        menuItems: menu.docs.map((m) => ({ id: m.id, name: str(m.data()?.name), category: m.data()?.category ?? null })),
        productCategories: pc,
        productCategoryGroups: pg,
        productSalesAreas: sa,
        latestClosedDateKey: closedKeys[closedKeys.length - 1] || null,
      };
    }
    if (kind === "transactions") {
      const range = parseRange(d.start, d.end);
      if (!range) throw new HttpsError("invalid-argument", "期間が正しくありません（1回で約1年まで）。");
      const from = Timestamp.fromDate(range.start);
      const to = Timestamp.fromDate(range.end);
      const [tx, ec] = await Promise.all([
        store.collection("transactions").where("paidAt", ">=", from).where("paidAt", "<=", to).get(),
        store.collection("ecOrders").where("paidAt", ">=", from).where("paidAt", "<=", to).get().catch(() => null),
      ]);
      return {
        ok: true,
        transactions: tx.docs.map((t) => ({ id: t.id, ...sanitizeRecord(t.data()) })),
        ecOrders: ec ? ec.docs.map((t) => ({ id: t.id, ...sanitizeRecord(t.data()) })) : [],
      };
    }
    if (kind === "orders") {
      const orders = await byIds(storeId, "orders", d.ids, (o) => ({ id: o.id, ...sanitizeRecord(o.data()) }));
      return { ok: true, orders };
    }
    if (kind === "brands") {
      const snap = await store.collection("brands").select("name", "brandName").get();
      return { ok: true, brands: snap.docs.map((b) => ({ id: b.id, name: str(b.data()?.name || b.data()?.brandName) })) };
    }
    if (kind === "products") {
      const products = await byIds(storeId, "products", d.ids, (p) => {
        const x = p.data() || {};
        return { id: p.id, subCategoryId: str(x.subCategoryId), subCategoryName: str(x.subCategoryName), brandId: str(x.brandId), brandName: str(x.brandName) };
      });
      return { ok: true, products };
    }
    throw new HttpsError("invalid-argument", "unknown kind");
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error("[getEmbedAnalytics]", kind, e);
    throw new HttpsError("internal", "分析のデータを読み込めませんでした。");
  }
});
