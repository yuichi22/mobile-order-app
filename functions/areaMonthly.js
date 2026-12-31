/* global process, Buffer */
// areaMonthly.js
// 売り場ごとの月の売上・原価・入庫と、月末の在高（2026-12-31）。計算は areaMonthlyLogic.js。
// 置き場所: stores/{storeId}/areaMonthly/{YYYY-MM}
//   endStock: { asOfMs, takenAtMs, source, areas: {areaId: {name, qty, retail, cost, itemCount, noCostItems}}, total }
//   flow:     { computedAtMs, areas: {areaId: {name, sales, salesInTax, cogs, costedSales, noCostSales, qty, stockIn, stockInUnknown}}, total, unknownStockIns }
// - recordMonthEndInventory: 毎月1日 0:05（JST）。全店舗の前月末（＝その月の1日 0:00）の在高を記録し、前月の売上・入庫も作る。
//   在庫数は今の数から 0:00 以降の入出庫（stockMovements）を差し引いて 0:00 の数に戻す
// - getAreaMonthly: Core（ポータルの分析）が呼ぶ（Bearer <CORE_SALES_SECRET>）。Core が見せてよいと確かめた拠点に
//   結び付いた店舗（coreLinks）の、指定の月の doc を返す。売上・入庫が古ければ作り直してから返す
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest } from "firebase-functions/v2/https";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { timingSafeEqual } from "node:crypto";
import { stockInMonthsFor } from "./cashflowSync.js";
import {
  addStockIns, buildMaps, finalizeFlow, flowIsFresh, jstYm, monthStartMs, nextYm, parseAreaMonthlyRequest,
  prevYm, rollbackQuantities, summarizeEndStock, summarizeSales,
} from "./areaMonthlyLogic.js";

const REGION = "asia-northeast1";
if (!getApps().length) initializeApp();
const db = getFirestore("main");
const str = (v) => String(v ?? "").trim();
const toMs = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : Number.isFinite(Date.parse(v)) ? Date.parse(v) : 0);

const hasCoreSecret = (authorization) => {
  const secret = str(process.env.CORE_SALES_SECRET);
  const authz = String(authorization || "");
  const bearer = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length).trim() : "";
  if (!secret) return false;
  const a = Buffer.from(bearer);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
};

const PRODUCT_FIELDS = [
  "inventoryQuantity", "quantity", "inventoryUnmanaged", "isArchived", "salesAreaId", "brandId", "categoryId", "categoryGroupId",
  "priceTaxExcluded", "price", "costTaxExcluded", "supplierCostRate", "taxRate", "sku", "barcode", "shopifyVariantId",
];

async function loadMasters(storeRef) {
  const [areas, brands, suppliers, categories, groups] = await Promise.all([
    storeRef.collection("productSalesAreas").get(),
    storeRef.collection("brands").get(),
    storeRef.collection("suppliers").get(),
    storeRef.collection("productCategories").get(),
    storeRef.collection("productCategoryGroups").get(),
  ]);
  const docs = (q) => q.docs.map((d) => ({ id: d.id, ...d.data() }));
  return buildMaps({
    salesAreas: docs(areas), brands: docs(brands), suppliers: docs(suppliers), categories: docs(categories), categoryGroups: docs(groups),
  });
}

async function loadProducts(storeRef) {
  const snap = await storeRef.collection("products").select(...PRODUCT_FIELDS).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/** asOfMs 時点の在高（今の数から asOfMs 以降の入出庫を差し引く） */
export async function computeEndStock(storeId, asOfMs, { products = null, maps = null } = {}) {
  const storeRef = db.collection("stores").doc(storeId);
  const [list, m] = await Promise.all([products || loadProducts(storeRef), maps || loadMasters(storeRef)]);
  const moves = await storeRef.collection("stockMovements")
    .where("createdAt", ">=", Timestamp.fromMillis(asOfMs))
    .select("productId", "quantity", "beforeQuantity", "afterQuantity", "createdAt")
    .get();
  const movements = moves.docs.map((d) => ({ ...d.data(), createdAtMs: toMs(d.data().createdAt) }));
  const quantities = rollbackQuantities(list, movements, asOfMs);
  return { asOfMs, takenAtMs: Date.now(), source: "schedule", rolledBackMovements: movements.length, ...summarizeEndStock(list, m, quantities) };
}

/** 月の売上・原価・入庫 */
export async function computeFlow(storeId, ym, { products = null, maps = null } = {}) {
  const storeRef = db.collection("stores").doc(storeId);
  const [list, m] = await Promise.all([products || loadProducts(storeRef), maps || loadMasters(storeRef)]);
  const from = Timestamp.fromMillis(monthStartMs(ym));
  const to = Timestamp.fromMillis(monthStartMs(nextYm(ym)));
  const [tx, ec, stockIns] = await Promise.all([
    storeRef.collection("transactions").where("paidAt", ">=", from).where("paidAt", "<", to)
      .select("isPaid", "isMethodAdjustment", "totalAmount", "totalPrice", "settlementAdjustmentTotal", "items").get(),
    storeRef.collection("ecOrders").where("paidAt", ">=", from).where("paidAt", "<", to)
      .select("isPaid", "isCancelled", "totalAmount", "totalRefunded", "items").get().catch(() => null),
    stockInMonthsFor(storeId, ym, ym),
  ]);
  const productById = new Map(list.map((p) => [p.id, p]));
  const byVariant = new Map();
  const bySku = new Map();
  const byBarcode = new Map();
  for (const p of list) {
    const v = str(p.shopifyVariantId).replace(/\D/g, "");
    if (v) byVariant.set(v, p.id);
    if (str(p.sku)) bySku.set(str(p.sku), p.id);
    if (str(p.barcode)) byBarcode.set(str(p.barcode), p.id);
  }
  const ecProductOf = (line) => str(line?.matchedProductId)
    || byVariant.get(str(line?.shopifyVariantId).replace(/\D/g, ""))
    || (str(line?.sku) && bySku.get(str(line.sku)))
    || (str(line?.barcode) && byBarcode.get(str(line.barcode)))
    || "";
  const areas = summarizeSales({
    transactions: tx.docs.map((d) => d.data()),
    ecOrders: ec ? ec.docs.map((d) => d.data()) : [],
    maps: m, productById, ecProductOf,
  });
  addStockIns(areas, stockIns[0], m);
  return { computedAtMs: Date.now(), ...finalizeFlow(areas, m) };
}

const monthRef = (storeId, ym) => db.collection("stores").doc(storeId).collection("areaMonthly").doc(ym);

/** 全店舗の前月末の在高と前月の売上・入庫を記録する（毎月1日・手で呼ぶときも同じ） */
export async function recordMonthEnd(ym, { source = "schedule" } = {}) {
  const asOfMs = monthStartMs(nextYm(ym));
  const stores = await db.collection("stores").get();
  const results = [];
  for (const s of stores.docs) {
    try {
      const storeRef = db.collection("stores").doc(s.id);
      const [products, maps] = await Promise.all([loadProducts(storeRef), loadMasters(storeRef)]);
      if (products.length === 0) continue;
      const endStock = { ...(await computeEndStock(s.id, asOfMs, { products, maps })), source };
      const flow = await computeFlow(s.id, ym, { products, maps });
      await monthRef(s.id, ym).set({ ym, endStock, flow, updatedAt: Timestamp.now() }, { merge: true });
      results.push({ storeId: s.id, items: endStock.total.itemCount, cost: endStock.total.cost, rolledBack: endStock.rolledBackMovements });
    } catch (e) {
      console.error("[recordMonthEnd]", s.id, ym, e);
      results.push({ storeId: s.id, error: String(e?.message || e) });
    }
  }
  console.log("[recordMonthEnd]", ym, JSON.stringify(results));
  return results;
}

// 毎月1日 0:05（JST）に前月末の在高を記録する
export const recordMonthEndInventory = onSchedule(
  { region: REGION, schedule: "5 0 1 * *", timeZone: "Asia/Tokyo", timeoutSeconds: 540, memory: "1GiB" },
  async () => {
    await recordMonthEnd(prevYm(jstYm(Date.now())));
  },
);

async function storesFor(tenantId, spaceIds) {
  const stores = [];
  for (const spaceId of spaceIds) {
    const link = await db.collection("coreLinks").doc(`${tenantId}__${spaceId}`).get();
    const storeId = str(link.data()?.storeId);
    if (!storeId || stores.some((s) => s.storeId === storeId)) continue;
    const basic = await db.doc(`stores/${storeId}/settings/basic`).get();
    stores.push({ spaceId, storeId, name: str(basic.data()?.name) || storeId });
  }
  return stores;
}

export const getAreaMonthly = onRequest(
  { region: REGION, cors: false, invoker: "public", timeoutSeconds: 300, memory: "1GiB" },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method-not-allowed" });
    if (!hasCoreSecret(req.get("authorization"))) return res.status(401).json({ ok: false, error: "unauthorized" });
    const input = parseAreaMonthlyRequest(req.body);
    if (!input) return res.status(400).json({ ok: false, error: "invalid-input" });
    try {
      const now = Date.now();
      const thisYm = jstYm(now);
      const months = input.months.filter((ym) => ym <= thisYm);
      const stores = await storesFor(input.tenantId, input.spaceIds);
      const out = [];
      for (const store of stores) {
        const refs = months.map((ym) => monthRef(store.storeId, ym));
        const docs = refs.length ? await db.getAll(...refs) : [];
        const byYm = {};
        let ctx = null;
        for (let i = 0; i < months.length; i += 1) {
          const ym = months[i];
          const data = docs[i]?.exists ? docs[i].data() : {};
          let flow = data.flow || null;
          if (!flowIsFresh(flow, ym, now)) {
            if (!ctx) {
              const storeRef = db.collection("stores").doc(store.storeId);
              const [products, maps] = await Promise.all([loadProducts(storeRef), loadMasters(storeRef)]);
              ctx = { products, maps };
            }
            flow = await computeFlow(store.storeId, ym, ctx);
            await refs[i].set({ ym, flow, updatedAt: Timestamp.now() }, { merge: true });
          }
          byYm[ym] = { flow, endStock: data.endStock || null };
        }
        out.push({ spaceId: store.spaceId, storeId: store.storeId, name: store.name, months: byYm });
      }
      return res.json({ ok: true, thisYm, stores: out });
    } catch (e) {
      console.error("[getAreaMonthly]", e);
      return res.status(500).json({ ok: false, error: "internal" });
    }
  },
);
