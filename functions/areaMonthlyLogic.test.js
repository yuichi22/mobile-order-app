import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addStockIns, buildMaps, finalizeFlow, flowIsFresh, jstYm, monthStartMs, nextYm, parseAreaMonthlyRequest, prevYm,
  rollbackQuantities, shelfGrossProfit, summarizeEndStock, summarizeSales,
} from "./areaMonthlyLogic.js";

const maps = buildMaps({
  salesAreas: [{ id: "a1", name: "アパレル", costRate: 50 }, { id: "a2", name: "雑貨" }],
  brands: [{ id: "b1", defaultCostRate: 60, supplierId: "s1" }, { id: "b2", supplierId: "s2" }],
  suppliers: [{ id: "s2", defaultCostRate: 40 }],
});

test("月の境目は JST", () => {
  assert.equal(monthStartMs("2027-01"), Date.parse("2026-12-31T15:00:00Z"));
  assert.equal(nextYm("2026-12"), "2027-01");
  assert.equal(prevYm("2027-01"), "2026-12");
  assert.equal(jstYm(Date.parse("2026-12-31T15:05:00Z")), "2027-01");
});

test("在高: 原価の順・マイナスと管理外は数えない・原価不明は数だけ", () => {
  const products = [
    { id: "p1", salesAreaId: "a1", inventoryQuantity: 2, priceTaxExcluded: 1000, costTaxExcluded: 300 },
    { id: "p2", salesAreaId: "a1", inventoryQuantity: 1, priceTaxExcluded: 1000, brandId: "b1" },
    { id: "p3", salesAreaId: "a2", inventoryQuantity: 1, priceTaxExcluded: 1000, brandId: "b2" },
    { id: "p4", salesAreaId: "a2", inventoryQuantity: 3, priceTaxExcluded: 500 },
    { id: "p5", salesAreaId: "a1", inventoryQuantity: -2, priceTaxExcluded: 1000 },
    { id: "p6", inventoryQuantity: 5, priceTaxExcluded: 1000, inventoryUnmanaged: true },
    { id: "p7", inventoryQuantity: 1, priceTaxExcluded: 100, salesAreaId: "a1" },
  ];
  const r = summarizeEndStock(products, maps);
  assert.deepEqual(r.areas.a1, { name: "アパレル", qty: 4, retail: 3100, cost: 600 + 600 + 50, itemCount: 3, noCostItems: 0 });
  assert.deepEqual(r.areas.a2, { name: "雑貨", qty: 4, retail: 2500, cost: 400, itemCount: 2, noCostItems: 1 });
  assert.equal(r.total.cost, 1650);
});

test("巻き戻し: 基準時刻以降の増減を差し引く（前後の数があればその差）", () => {
  const q = rollbackQuantities(
    [{ id: "p1", inventoryQuantity: 3 }, { id: "p2", inventoryQuantity: 0 }],
    [
      { productId: "p1", quantity: -1, createdAtMs: 200 },
      { productId: "product:p2", quantity: 5, beforeQuantity: 2, afterQuantity: 0, createdAtMs: 300 },
      { productId: "p1", quantity: 10, createdAtMs: 50 },
    ],
    100,
  );
  assert.equal(q.get("p1"), 4);
  assert.equal(q.get("p2"), 2);
});

test("売上: 会計の値引きを割り振り、原価の控えのある明細だけ原価に、売り場は明細→名前→商品→メニュー", () => {
  const productById = new Map([["p9", { salesAreaId: "a2" }]]);
  const transactions = [
    {
      totalAmount: 1980, settlementAdjustmentTotal: 0,
      items: [
        { salesAreaId: "a1", totalPrice: 1100, salesTaxExcludedAmount: 1000, costPrice: 400, costTaxExcludedAmount: 400, quantity: 1 },
        { salesAreaName: "雑貨", totalPrice: 1100, salesTaxExcludedAmount: 1000, quantity: 1 },
      ],
    },
    { totalAmount: 550, items: [{ productId: "p9", totalPrice: 550, salesTaxExcludedAmount: 500, quantity: 1 }] },
    { totalAmount: 1080, items: [{ name: "ケーキ", totalPrice: 1080, salesTaxExcludedAmount: 1000, costPrice: 100, costTaxExcludedAmount: 200, quantity: 2 }] },
    { isPaid: false, totalAmount: 9999, items: [{ salesAreaId: "a1", totalPrice: 9999 }] },
    { isReversal: true, totalAmount: -1100, items: [{ salesAreaId: "a1", totalPrice: -1100, salesTaxExcludedAmount: -1000, costPrice: 400, costTaxExcludedAmount: -400, quantity: -1 }] },
  ];
  const areas = summarizeSales({ transactions, maps, productById });
  const f = finalizeFlow(areas, maps);
  assert.equal(f.areas.a1.sales, 900 - 1000);
  assert.equal(f.areas.a1.cogs, 0);
  assert.equal(f.areas.a2.sales, 900 + 500);
  assert.equal(f.areas.a2.noCostSales, 1400);
  assert.equal(f.areas.__menu__.name, "メニュー・飲食");
  assert.equal(f.areas.__menu__.cogs, 200);
});

test("ネット: 商品に結べた明細は商品の売り場、結べない明細はネット（売り場不明）。返金を差し引く", () => {
  const productById = new Map([["p1", { salesAreaId: "a1", priceTaxExcluded: 1000, costTaxExcluded: 300, taxRate: 10 }]]);
  const ecOrders = [
    { isPaid: true, totalAmount: 3300, totalRefunded: 1100, items: [{ sku: "X", totalPrice: 1100, quantity: 1 }, { totalPrice: 2200, quantity: 1 }] },
    { isPaid: true, isCancelled: true, totalAmount: 1100, items: [{ sku: "X", totalPrice: 1100 }] },
  ];
  const f = finalizeFlow(summarizeSales({ ecOrders, maps, productById, ecProductOf: (l) => (l.sku === "X" ? "p1" : "") }), maps);
  assert.equal(f.areas.a1.salesInTax, 733);
  assert.equal(f.areas.a1.cogs, 300);
  assert.equal(f.areas.__ec__.salesInTax, 1467);
  assert.equal(f.areas.__ec__.noCostSales, 1333);
});

test("入庫を売り場ごとに・棚の粗利", () => {
  const areas = {};
  addStockIns(areas, { rows: [{ areaId: "a1", amount: 500 }, { areaId: "", amount: 100 }], unknownCount: 2 }, maps);
  const f = finalizeFlow(areas, maps);
  assert.equal(f.areas.a1.stockIn, 500);
  assert.equal(f.areas.salesarea_999.stockIn, 100);
  assert.equal(f.unknownStockIns, 2);
  assert.deepEqual(shelfGrossProfit({ sales: 1000, stockIn: 500 }, { cost: 800 }, { cost: 700 }), { sales: 1000, cogs: 600, gross: 400 });
  assert.equal(shelfGrossProfit(null, null, null), null);
});

test("作り直しの判定と依頼の確かめ", () => {
  const ym = "2026-12";
  const settled = monthStartMs("2027-01") + 4 * 86400000;
  assert.equal(flowIsFresh({ computedAtMs: settled }, ym, settled + 1e10), true);
  assert.equal(flowIsFresh({ computedAtMs: 1000 }, ym, 1000 + 30 * 60000), true);
  assert.equal(flowIsFresh({ computedAtMs: 1000 }, ym, 1000 + 61 * 60000), false);
  assert.equal(flowIsFresh(null, ym), false);
  assert.deepEqual(parseAreaMonthlyRequest({ tenantId: "t1", spaceIds: ["s1", "s1", "bad id"], months: ["2026-12", "2026-13", "2026-11"] }),
    { tenantId: "t1", spaceIds: ["s1"], months: ["2026-11", "2026-12"] });
  assert.equal(parseAreaMonthlyRequest({ tenantId: "t1", spaceIds: [], months: ["2026-12"] }), null);
});
