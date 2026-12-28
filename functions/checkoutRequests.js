// checkoutRequests.js
// groom(予約アプリ)からの会計依頼伝票の受け口。
// 「作業完了・お会計」でgroomが自拠点の tenantId/spaceId 付きで伝票を送り、
// coreLinks/{tenantId__spaceId} で店舗を逆引きして stores/{storeId}/checkoutRequests に積む。
// POSレジは pending を購読して呼出→会計する(UIは別途)。
// - 認証: Authorization: Bearer <CORE_SALES_SECRET>(プロビジョニング/売上同期と同じ第一者共有シークレット)
// - 冪等: requestId(groom側発番, 例 groom_{tenantId}_{bookingId}) がdoc ID。
//   再送は現状返却、cancelled/expired への再送は pending に復活させる(内容も更新)。
// - 状態機械: pending → claimed → paid(終端) / cancelled / expired(期限切れは遅延判定)
import { onRequest } from "firebase-functions/v2/https";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { timingSafeEqual } from "node:crypto";

const REGION = "asia-northeast1";
const DB_ID = "main";

if (!getApps().length) initializeApp();
const db = getFirestore(DB_ID);

const str = (v) => String(v ?? "").trim();

const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
};

// 送信から12時間で失効(レジ側はグレー表示、groomから再送で復活)
const EXPIRES_HOURS = 12;
// メガネカルテ等の予約販売は送信側が有効期限を指定できる(お渡し予定日+7日など)。上限60日。
const MAX_EXPIRES_HOURS = 24 * 60;

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_LINES = 50;
const MAX_AMOUNT = 10_000_000; // 円。トリミング会計の上限ガード

// 明細行を検証して保存形に正規化。不正なら null。
function normalizeLine(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = str(raw.name);
  const qty = Number(raw.qty ?? 1);
  const unitPrice = Number(raw.unitPrice);
  const taxRate = Number(raw.taxRate ?? 10);
  const taxRateType = raw.taxRateType === "reduced" ? "reduced" : "standard";
  if (!name || name.length > 200) return null;
  if (!Number.isInteger(qty) || qty <= 0 || qty > 999) return null;
  // 負値はイベント割引等の値引き行(メガネカルテ)。伝票全体の totalAmount >= 0 は呼び出し側で検証済み。
  if (!Number.isInteger(unitPrice) || Math.abs(unitPrice) > MAX_AMOUNT) return null;
  if (![8, 10].includes(taxRate)) return null;
  return { name, qty, unitPrice, taxRate, taxRateType };
}

// 検証済みリクエストから伝票docの中身(不変部分)を組む
function buildRequestFields({ tenantId, spaceId, source, request, lines }) {
  return {
    requestId: str(request.requestId),
    source,
    coreTenantId: tenantId,
    coreSpaceId: spaceId,
    groomTenantId: str(request.groomTenantId) || null,
    bookingId: str(request.bookingId),
    personId: str(request.personId) || null,
    lineUserId: str(request.lineUserId) || null,
    customerName: str(request.customerName) || null,
    totalAmount: Number(request.totalAmount),
    lines,
    note: str(request.note) || null,
    // お渡し予定日(YYYY-MM-DD)。メガネカルテ等の予約販売でレジの並び順・表示に使う。
    handoverDate: /^\d{4}-\d{2}-\d{2}$/.test(str(request.handoverDate)) ? str(request.handoverDate) : null,
  };
}

export const receiveCheckoutRequest = onRequest(
  { region: REGION, cors: false, invoker: "public" },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

    const secret = str(process.env.CORE_SALES_SECRET);
    const authz = req.get("authorization") || "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length) : "";
    if (!secret || !safeEqual(bearer, secret)) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const tenantId = str(body.tenantId);
    const spaceId = str(body.spaceId);
    const source = str(body.source) || "groom";
    const action = str(body.action) || "create";
    const request = body.request && typeof body.request === "object" ? body.request : {};
    const requestId = str(request.requestId);

    if (!tenantId || !spaceId || !REQUEST_ID_RE.test(requestId) || !["create", "cancel"].includes(action)) {
      return res.status(400).json({ ok: false, error: "invalid_request" });
    }

    let lines = null;
    if (action === "create") {
      const rawLines = Array.isArray(request.lines) ? request.lines : [];
      lines = rawLines.map(normalizeLine);
      const total = Number(request.totalAmount);
      if (
        !str(request.bookingId) ||
        !Number.isInteger(total) || total < 0 || total > MAX_AMOUNT ||
        lines.length === 0 || lines.length > MAX_LINES || lines.some((l) => l === null)
      ) {
        return res.status(400).json({ ok: false, error: "invalid_request" });
      }
    }

    try {
      const linkSnap = await db.collection("coreLinks").doc(`${tenantId}__${spaceId}`).get();
      const storeId = str(linkSnap.data()?.storeId);
      if (!linkSnap.exists || !storeId) {
        return res.status(404).json({ ok: false, error: "space_not_linked" });
      }

      const reqRef = db
        .collection("stores").doc(storeId)
        .collection("checkoutRequests").doc(requestId);

      const status = await db.runTransaction(async (tx) => {
        const snap = await tx.get(reqRef);
        const now = FieldValue.serverTimestamp();
        const cur = snap.exists ? snap.data() || {} : null;
        const curStatus = cur ? str(cur.status) : null;
        const expired =
          cur &&
          (curStatus === "expired" ||
            (cur.expiresAt instanceof Timestamp && cur.expiresAt.toMillis() < Date.now()));

        if (action === "cancel") {
          if (!cur) return "not_found";
          if (curStatus === "paid") return "paid";
          if (curStatus === "cancelled") return "cancelled";
          tx.update(reqRef, {
            status: "cancelled",
            cancelledAt: now,
            cancelledFrom: source,
            updatedAt: now,
          });
          return "cancelled";
        }

        // action === "create"
        const fields = buildRequestFields({ tenantId, spaceId, source, request, lines });
        // 有効期限: 送信側指定(1〜1440h)があれば採用、無指定は従来の12h(groom互換)。
        const reqHours = Number(request.expiresHours);
        const expiresHours = Number.isFinite(reqHours) && reqHours >= 1
          ? Math.min(Math.floor(reqHours), MAX_EXPIRES_HOURS)
          : EXPIRES_HOURS;
        const expiresAt = Timestamp.fromMillis(Date.now() + expiresHours * 60 * 60 * 1000);

        if (!cur) {
          tx.set(reqRef, {
            ...fields,
            status: "pending",
            expiresAt,
            createdAt: now,
            updatedAt: now,
            claimedBy: null,
            claimedAt: null,
            paidAt: null,
            transactionId: null,
            cancelledAt: null,
            cancelledFrom: null,
          });
          return "pending";
        }
        if (curStatus === "paid") return "paid";
        if (curStatus === "cancelled" || expired) {
          // 再送: 内容を更新して pending に復活
          tx.set(reqRef, {
            ...fields,
            status: "pending",
            expiresAt,
            createdAt: cur.createdAt || now,
            updatedAt: now,
            claimedBy: null,
            claimedAt: null,
            paidAt: null,
            transactionId: null,
            cancelledAt: null,
            cancelledFrom: null,
          });
          return "pending";
        }
        // pending / claimed の再送は冪等 no-op(会計中の金額差し替えを防ぐ)
        return curStatus || "pending";
      });

      if (action === "cancel" && status === "not_found") {
        return res.status(404).json({ ok: false, error: "request_not_found" });
      }

      console.log(`[receiveCheckoutRequest] ${action} ${storeId}/${requestId} -> ${status}`);
      return res.json({ ok: true, storeId, requestId, status });
    } catch (e) {
      console.error("[receiveCheckoutRequest] error:", e);
      return res.status(500).json({ ok: false, error: e?.message || "internal error" });
    }
  }
);

// ── Core(会員証)からの「この注文にポイントをつける」完了通知 ─────────────────────
// 注文アプリが crmCreateBindToken で作った一時トークン(stores/{storeId}/crmBinds/{token})を、
// 会員証(LIFF)が本人の person と一緒に送ってくる。卓セッションの crmMembers[注文主] に記録し、
// レジはそれを会員として自動で載せる(2026-10-12)。認証は他の S2S と同じ Bearer CORE_SALES_SECRET。
export const completeCrmBind = onRequest(
  { region: REGION, cors: false, invoker: "public" },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    // 注文アプリがお会計画面を開いた時の空打ち(認証前に 200 で返してインスタンスだけ起こす。2026-10-16)
    // ⚠no-cors の fetch では独自ヘッダーが落ちるのでクエリで受ける
    if (String(req.query?.warmup || "") === "1") return res.status(200).json({ ok: true, warm: true });
    const secret = str(process.env.CORE_SALES_SECRET);
    const authz = req.get("authorization") || "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length) : "";
    if (!secret || !safeEqual(bearer, secret)) return res.status(401).json({ ok: false, error: "unauthorized" });

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const storeId = str(body.storeId);
    const token = str(body.token);
    const personId = str(body.personId);
    if (!storeId || !token || !personId || token.length > 128) return res.status(400).json({ ok: false, error: "invalid_request" });
    try {
      const bindRef = db.collection("stores").doc(storeId).collection("crmBinds").doc(token);
      const bindSnap = await bindRef.get();
      const b = bindSnap.exists ? bindSnap.data() || {} : null;
      const createdMs = b?.createdAt?.toMillis?.() ?? 0;
      if (!b || b.status === "cancelled" || Date.now() - createdMs > 30 * 60 * 1000) {
        return res.status(404).json({ ok: false, error: "bind_not_found" });
      }
      const sessionRef = db.collection("stores").doc(storeId).collection("sessions").doc(str(b.sessionId));
      const sessionSnap = await sessionRef.get();
      if (!sessionSnap.exists || sessionSnap.data()?.status !== "active") return res.status(404).json({ ok: false, error: "bind_not_found" });
      const customerId = str(b.customerId) || "guest";
      const now = new Date();
      const member = { personId, displayName: str(body.displayName) || null, memberCode: str(body.memberCode) || null, boundAt: now.toISOString(), source: "line" };
      await sessionRef.set({ crmMembers: { [customerId]: member } }, { merge: true });
      await bindRef.set({ status: "done", personId, completedAt: now }, { merge: true });
      const basic = await db.collection("stores").doc(storeId).collection("settings").doc("basic").get();
      return res.json({ ok: true, storeName: str(basic.data()?.name) || null, customerId });
    } catch (e) {
      console.error("[completeCrmBind] error:", e);
      return res.status(500).json({ ok: false, error: "internal" });
    }
  }
);

// ── Core(ポータルの配信)からの売り場マスタ照会 ──────────────────────────
// ポイントアップの「対象売り場」の候補を、売上の実績ではなく POS の売り場マスタ
// (stores/{storeId}/productSalesAreas)から出すためのS2S(2026-10-11)。
// 売上がまだ無い店(suomi izumo 等)でも売り場を選べるようにする。認証・拠点逆引きは lookupPosProduct と同じ。
export const listPosSalesAreas = onRequest(
  { region: REGION, cors: false, invoker: "public" },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    const secret = str(process.env.CORE_SALES_SECRET);
    const authz = req.get("authorization") || "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length) : "";
    if (!secret || !safeEqual(bearer, secret)) return res.status(401).json({ ok: false, error: "unauthorized" });

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const tenantId = str(body.tenantId);
    const spaceId = str(body.spaceId);
    if (!tenantId || !spaceId) return res.status(400).json({ ok: false, error: "invalid_request" });
    try {
      const linkSnap = await db.collection("coreLinks").doc(`${tenantId}__${spaceId}`).get();
      const storeId = str(linkSnap.data()?.storeId);
      if (!linkSnap.exists || !storeId) return res.status(404).json({ ok: false, error: "space_not_linked" });
      const snap = await db.collection("stores").doc(storeId).collection("productSalesAreas").get();
      const areas = snap.docs
        .map((d) => ({ id: d.id, name: str(d.data()?.name), sortOrder: Number(d.data()?.sortOrder ?? 0) || 0, archived: d.data()?.isArchived === true }))
        .filter((a) => a.name && !a.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "ja"))
        .map((a) => ({ id: a.id, name: a.name }));
      return res.json({ ok: true, areas });
    } catch (e) {
      console.error("[listPosSalesAreas] error:", e);
      return res.status(500).json({ ok: false, error: "internal" });
    }
  }
);

// ── Core(ポータルのクーポン作成・2026-12-29)から、対象に選ぶ商品・メニュー・ブランドを探す ──
// q が空ならブランドとメニューの全部(商品は出さない＝数万件あるため)。q があれば名前の前方一致・バーコード/品番の完全一致。
export const listPosCouponTargets = onRequest(
  { region: REGION, cors: false, invoker: "public" },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    const secret = str(process.env.CORE_SALES_SECRET);
    const authz = req.get("authorization") || "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length) : "";
    if (!secret || !safeEqual(bearer, secret)) return res.status(401).json({ ok: false, error: "unauthorized" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const tenantId = str(body.tenantId);
    const spaceId = str(body.spaceId);
    const q = str(body.q).slice(0, 60);
    if (!tenantId || !spaceId) return res.status(400).json({ ok: false, error: "invalid_request" });
    try {
      const linkSnap = await db.collection("coreLinks").doc(`${tenantId}__${spaceId}`).get();
      const storeId = str(linkSnap.data()?.storeId);
      if (!linkSnap.exists || !storeId) return res.status(404).json({ ok: false, error: "space_not_linked" });
      const storeRef = db.collection("stores").doc(storeId);
      const ql = q.toLowerCase();
      const [brandSnap, menuSnap] = await Promise.all([
        storeRef.collection("brands").select("name", "isArchived").get(),
        storeRef.collection("menuItems").select("name", "price", "isArchived", "isActive", "isHidden").get(),
      ]);
      const brands = brandSnap.docs
        .map((d) => ({ name: str(d.data()?.name), archived: d.data()?.isArchived === true }))
        .filter((b) => b.name && !b.archived && (!ql || b.name.toLowerCase().includes(ql)))
        .map((b) => b.name);
      const menu = menuSnap.docs
        .map((d) => ({ id: d.id, name: str(d.data()?.name), price: Number(d.data()?.price || 0) || 0, archived: d.data()?.isArchived === true }))
        .filter((m) => m.name && !m.archived && (!ql || m.name.toLowerCase().includes(ql)))
        .slice(0, 60);
      let products = [];
      if (q) {
        const col = storeRef.collection("products");
        const isSellable = (p) => p && p.isArchived !== true && p.isActive !== false;
        const hits = new Map();
        const add = (snap) => snap.docs.forEach((d) => { if (!hits.has(d.id) && isSellable(d.data())) hits.set(d.id, d.data()); });
        await Promise.all([
          ...["barcode", "sku", "productCode"].map((f) => col.where(f, "==", q).limit(5).get().then(add)),
          col.where("name", ">=", q).where("name", "<=", `${q}\uf8ff`).limit(30).get().then(add),
        ]);
        products = [...hits.entries()].slice(0, 40).map(([id, p]) => ({
          id, name: str(p.name), brandName: str(p.brandName) || null,
          code: str(p.barcode) || str(p.sku) || str(p.productCode) || null,
          price: Number(p.priceTaxIncluded ?? p.price ?? 0) || 0,
        }));
      }
      return res.json({ ok: true, brands, menu, products });
    } catch (e) {
      console.error("[listPosCouponTargets] error:", e);
      return res.status(500).json({ ok: false, error: "internal" });
    }
  }
);

// ── Core(メガネカルテ)からの商品バーコード照会 ─────────────────────────
// カルテ入力でフレーム等をスキャン→POS商品マスタからブランド・品番・価格を自動入力するためのS2S。
// 認証・拠点逆引きは receiveCheckoutRequest と同じ(Bearer CORE_SALES_SECRET / coreLinks)。
// POSレジのスキャンと同じ優先順位: barcode完全一致 → sku → productCode。
export const lookupPosProduct = onRequest(
  { region: REGION, cors: false, invoker: "public" },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method Not Allowed" });

    const secret = str(process.env.CORE_SALES_SECRET);
    const authz = req.get("authorization") || "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length) : "";
    if (!secret || !safeEqual(bearer, secret)) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const tenantId = str(body.tenantId);
    const spaceId = str(body.spaceId);
    const code = str(body.code);
    if (!tenantId || !spaceId || !code || code.length > 100) {
      return res.status(400).json({ ok: false, error: "invalid_request" });
    }

    try {
      const linkSnap = await db.collection("coreLinks").doc(`${tenantId}__${spaceId}`).get();
      const storeId = str(linkSnap.data()?.storeId);
      if (!linkSnap.exists || !storeId) {
        return res.status(404).json({ ok: false, error: "space_not_linked" });
      }

      const productsCol = db.collection("stores").doc(storeId).collection("products");
      const isSellable = (p) => p && p.isArchived !== true && p.isActive !== false;
      let hit = null;
      for (const field of ["barcode", "sku", "productCode"]) {
        const snap = await productsCol.where(field, "==", code).limit(5).get();
        hit = snap.docs.map((d) => ({ id: d.id, ...d.data() })).find(isSellable) || null;
        if (hit) break;
      }
      if (!hit) return res.json({ ok: true, found: false });

      return res.json({
        ok: true,
        found: true,
        product: {
          productId: hit.id,
          name: str(hit.name) || null,
          brandName: str(hit.brandName) || null,
          sku: str(hit.sku) || str(hit.productCode) || null,
          barcode: str(hit.barcode) || null,
          price: Number(hit.priceTaxIncluded ?? hit.price ?? 0) || 0,
          taxRate: Number.isFinite(Number(hit.taxRate)) ? Number(hit.taxRate) : 10,
        },
      });
    } catch (e) {
      console.error("[lookupPosProduct] error:", e);
      return res.status(500).json({ ok: false, error: e?.message || "internal error" });
    }
  }
);
