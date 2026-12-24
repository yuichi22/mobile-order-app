import { test } from "node:test";
import assert from "node:assert/strict";
import { currentUnitCost, monthRange, summarizeStockIns } from "./stockInMonths.js";

const ctx = (over = {}) => ({
  products: new Map([
    ["p1", { brandId: "b1", salesAreaId: "a1", costTaxExcluded: 1000 }],
    ["p2", { brandId: "b2", priceTaxExcluded: 5000 }],
    ["p3", { brandId: "b3", salesAreaId: "a1" }],
    ["p4", {}],
  ]),
  layers: new Map([["s1", { unitCostTaxExcluded: 900 }]]),
  brands: new Map([
    ["b1", {}],
    ["b2", { defaultSalesAreaId: "a2", defaultCostRate: 60 }],
    ["b3", { supplierId: "sup" }],
  ]),
  suppliers: new Map([["sup", {}]]),
  areas: new Map([["a1", {}]]),
  ...over,
});

test("入庫ロットの原価を先に使い、無ければ商品の原価", () => {
  const r = summarizeStockIns(
    [
      { id: "s1", productId: "product:p1", quantity: 2, month: "2026-07" },
      { id: "s2", productId: "p1", quantity: 1, month: "2026-07" },
    ],
    ctx(),
  );
  assert.deepEqual(r, [
    { month: "2026-07", count: 2, unknownCount: 0, unknownQty: 0, rows: [{ areaId: "a1", brandId: "b1", amount: 2800, qty: 3 }] },
  ]);
});

test("売り場はブランドのデフォルト売り場に寄せ、掛け率で原価を出す", () => {
  const [m] = summarizeStockIns([{ id: "x", productId: "p2", quantity: 1, month: "2026-07" }], ctx());
  assert.deepEqual(m.rows, [{ areaId: "a2", brandId: "b2", amount: 3000, qty: 1 }]);
});

test("原価を出せない入庫は数だけ数える・月ごとに分ける", () => {
  const r = summarizeStockIns(
    [
      { id: "x", productId: "p3", quantity: 4, month: "2026-08" },
      { id: "y", productId: "p4", quantity: 1, month: "2026-07" },
      { id: "z", productId: "p1", quantity: 0, month: "2026-07" },
    ],
    ctx(),
  );
  assert.deepEqual(
    r.map((m) => [m.month, m.count, m.unknownCount, m.unknownQty, m.rows.length]),
    [
      ["2026-07", 1, 1, 1, 0],
      ["2026-08", 1, 1, 4, 0],
    ],
  );
});

test("原価: 税込だけなら税抜に直す・掛け率は100%まで", () => {
  assert.equal(currentUnitCost({ costTaxIncluded: 1100 }), 1000);
  assert.equal(currentUnitCost({ supplierCostRate: 150, priceTaxExcluded: 2000 }), 2000);
  assert.equal(currentUnitCost({ priceTaxExcluded: 2000 }, null, null, { costRate: 50 }), 1000);
  assert.equal(currentUnitCost({ costTaxExcluded: 0, priceTaxExcluded: 2000 }), null);
});

test("monthRange", () => {
  assert.deepEqual(monthRange("2026-11", "2027-02"), ["2026-11", "2026-12", "2027-01", "2027-02"]);
  assert.deepEqual(monthRange("2026-07", "2026-07"), ["2026-07"]);
});

test("currentUnitCost: カテゴリーグループの原価率は仕入先の次・売り場の前", () => {
  const product = { priceTaxExcluded: 1000, categoryGroupId: "g1" };
  assert.equal(currentUnitCost(product, null, null, { costRate: 60 }, { costRate: 40 }), 400);
  assert.equal(currentUnitCost(product, null, { defaultCostRate: 50 }, { costRate: 60 }, { costRate: 40 }), 500);
  assert.equal(currentUnitCost(product, null, null, { costRate: 60 }, null), 600);
});

test("currentUnitCost: カテゴリーの原価率はカテゴリーグループより先", () => {
  const product = { priceTaxExcluded: 1000 };
  assert.equal(currentUnitCost(product, null, null, { costRate: 60 }, { costRate: 40 }, { costRate: 30 }), 300);
  assert.equal(currentUnitCost(product, null, { defaultCostRate: 50 }, null, null, { costRate: 30 }), 500);
});
