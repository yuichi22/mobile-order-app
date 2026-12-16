// embedAnalyticsLogic.js
// ポータル（AKUTO Core）の「分析」に、POS の分析画面を閲覧専用で埋め込む（2026-12-16）。Firestore に触れない純粋関数。
// - 入場券: Core が issueAnalyticsTicket（共有シークレット）で受け取り、埋め込みページが getEmbedAnalytics に毎回渡す。
//   保存は analyticsTickets/{sha256}（ルールに載せない＝クライアントから読めない）。8時間有効・何度でも使える（閲覧専用）
// - 返すデータからお客様・スタッフを特定できる項目を外す（sanitizeRecord）。分析の計算に使う金額・数量・分類はそのまま
import { createHash } from "node:crypto";

export const ANALYTICS_TICKET_TTL_MS = 8 * 3600 * 1000;
export const MAX_RANGE_DAYS = 400; // 1回で返す期間（週次の53週＋任意期間1年を収める）

const str = (v) => String(v ?? "").trim();
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const ticketDocId = (ticket) => createHash("sha256").update(String(ticket)).digest("hex");
export const isTicketFormat = (t) => typeof t === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(t);

/** Core からの本文 { tenantId, spaceIds: [...] } */
export function parseTicketRequest(body) {
  const b = body || {};
  const tenantId = str(b.tenantId);
  const spaceIds = Array.isArray(b.spaceIds) ? [...new Set(b.spaceIds.map(str))].filter((s) => ID_RE.test(s)).slice(0, 50) : [];
  if (!ID_RE.test(tenantId) || spaceIds.length === 0) return null;
  return { tenantId, spaceIds };
}

/** 入場券の文書が使えるか。使えれば null、だめなら理由 */
export function ticketProblem(doc, storeId, now = Date.now()) {
  if (!doc) return "not-found";
  if (!(Number(doc.expiresAtMs) > now)) return "expired";
  if (!Array.isArray(doc.storeIds) || !doc.storeIds.includes(storeId)) return "store-not-allowed";
  return null;
}

// お客様・スタッフを特定できる項目（キー名で外す）。金額・数量・分類・日時は残す
const PRIVATE_KEY = /^(person|customer|member|line(User|Id|Name)|phone|tel|email|mail|address|zip|postal|note|memo|comment|staff|cashier|operator|createdBy|updatedBy|uid|userId|userName|displayName|receipt(Email|To)|signature|card(Last|Holder|Brand)|last4|guestName|reserver|reservation(Name|Phone)|restoredBy|stripe|paymentIntent|crmSource|reason|reversalReason)/i;
// 客数を数えるのに使う ID は、元の値が分からない形（ハッシュ）にして残す
const anonId = (v) => (str(v) ? `h_${createHash("sha256").update(str(v)).digest("hex").slice(0, 16)}` : "");

/** 取引・注文の文書から個人の項目を外す（入れ子もたどる）。customerSummaries は注文の結び付きと人数だけ残す */
export function sanitizeRecord(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.map((v) => sanitizeRecord(v, depth + 1));
  if (!value || typeof value !== "object") return value;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (value._seconds != null && value._nanoseconds != null) return new Date(value._seconds * 1000).toISOString();
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "customerSummaries") {
      out[k] = Array.isArray(v) ? v.map((s) => ({
        orderIds: Array.isArray(s?.orderIds) ? s.orderIds.map(str) : [],
        guestCount: Number(s?.guestCount) || 0,
        ...(str(s?.customerId) ? { customerId: anonId(s.customerId) } : {}),
      })) : [];
      continue;
    }
    if (k === "customerIds") { out[k] = Array.isArray(v) ? v.map(anonId).filter(Boolean) : []; continue; }
    if (k === "customerCount" || k === "guestCount") { out[k] = Number(v) || 0; continue; }
    if (PRIVATE_KEY.test(k)) continue;
    out[k] = sanitizeRecord(v, depth + 1);
  }
  return out;
}

/** 期間（ISO 文字列）を確かめる */
export function parseRange(startIso, endIso) {
  const start = new Date(String(startIso || ""));
  const end = new Date(String(endIso || ""));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return null;
  if ((end - start) / 86400000 > MAX_RANGE_DAYS) return null;
  return { start, end };
}

/** 店舗の基本設定から分析で使う分だけ（部門・レジ・税） */
export function pickStoreSettings(data) {
  const d = data || {};
  return {
    name: str(d.name),
    taxRate: Number(d.taxRate ?? 10),
    taxRateReduced: Number(d.taxRateReduced ?? 8),
    menuPriceTaxMode: d.menuPriceTaxMode === "tax_excluded" ? "tax_excluded" : "tax_included",
    departments: Array.isArray(d.departments) ? sanitizeRecord(d.departments) : [],
    registers: Array.isArray(d.registers)
      ? d.registers.map((r) => ({ id: str(r?.id), name: str(r?.name), departmentId: str(r?.departmentId) }))
      : (d.registers && typeof d.registers === "object" ? sanitizeRecord(d.registers) : []),
  };
}
