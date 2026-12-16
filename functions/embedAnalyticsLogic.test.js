import test from "node:test";
import assert from "node:assert/strict";
import { parseTicketRequest, ticketProblem, sanitizeRecord, parseRange, pickStoreSettings, isTicketFormat } from "./embedAnalyticsLogic.js";

test("Core からの本文", () => {
  assert.deepEqual(parseTicketRequest({ tenantId: "t1", spaceIds: ["s1", "s1", "x/y", "s2"] }), { tenantId: "t1", spaceIds: ["s1", "s2"] });
  assert.equal(parseTicketRequest({ tenantId: "t1", spaceIds: [] }), null);
  assert.equal(parseTicketRequest({ spaceIds: ["s1"] }), null);
});

test("入場券: 期限と店舗", () => {
  const now = 1000;
  assert.equal(ticketProblem(null, "a", now), "not-found");
  assert.equal(ticketProblem({ expiresAtMs: 999, storeIds: ["a"] }, "a", now), "expired");
  assert.equal(ticketProblem({ expiresAtMs: 2000, storeIds: ["b"] }, "a", now), "store-not-allowed");
  assert.equal(ticketProblem({ expiresAtMs: 2000, storeIds: ["a"] }, "a", now), null);
  assert.equal(isTicketFormat("a".repeat(43)), true);
  assert.equal(isTicketFormat("short"), false);
});

test("個人の項目を外し、金額・明細・注文の結び付きは残す", () => {
  const tx = {
    totalAmount: 1100, personId: "p1", customerName: "山田", memberNo: "123", staffName: "店員", note: "x",
    paidAt: { toDate: () => new Date("2026-12-01T00:00:00Z") },
    customerSummaries: [{ orderIds: ["o1"], guestCount: 2, customerName: "山田", phone: "090" }],
    items: [{ name: "コーヒー", quantity: 1, costPrice: 100, salesAreaId: "a1", customerName: "山田" }],
    crmPointsUsed: 50, customerIds: ["c1", "c2"], customerCount: 2,
  };
  const s = sanitizeRecord(tx);
  assert.deepEqual(Object.keys(s).sort(), ["crmPointsUsed", "customerCount", "customerIds", "customerSummaries", "items", "paidAt", "totalAmount"]);
  assert.equal(s.customerIds.length, 2);
  assert.notEqual(s.customerIds[0], "c1");
  assert.notEqual(s.customerIds[0], s.customerIds[1]);
  assert.equal(s.paidAt, "2026-12-01T00:00:00.000Z");
  assert.deepEqual(s.customerSummaries, [{ orderIds: ["o1"], guestCount: 2 }]);
  assert.deepEqual(s.items[0], { name: "コーヒー", quantity: 1, costPrice: 100, salesAreaId: "a1" });
});

test("期間と店舗の設定", () => {
  assert.ok(parseRange("2026-01-01T00:00:00Z", "2026-12-31T00:00:00Z"));
  assert.equal(parseRange("2025-01-01T00:00:00Z", "2026-12-31T00:00:00Z"), null);
  assert.equal(parseRange("x", "y"), null);
  const st = pickStoreSettings({ name: "HAUS", departments: [{ id: "d1", name: "物販", registerMode: "pos" }], registers: [{ id: "r1", name: "1", departmentId: "d1", deviceToken: "secret" }], stripeKey: "sk" });
  assert.deepEqual(st.registers, [{ id: "r1", name: "1", departmentId: "d1" }]);
  assert.equal(st.stripeKey, undefined);
});

test("取り消しの理由・決済の ID・操作した人は外す", () => {
  const out = sanitizeRecord({
    totalAmount: 500, stripePaymentIntentId: "pi_1", reversalReason: "山田様の返品", crmSource: "line",
    cancellations: [{ amount: 500, reason: "お客様都合" }], items: [{ name: "A", restoredBy: "uid1" }],
  });
  assert.deepEqual(out, { totalAmount: 500, cancellations: [{ amount: 500 }], items: [{ name: "A" }] });
});
