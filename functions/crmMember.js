// crmMember.js
// レジから会員ポイントを扱うための Core 中継（onCall）。
// 共有シークレットはサーバだけが持つ（ブラウザには絶対に出さない）。
// - crmLookupMember: 会員コード → 氏名/残高/利用ルール（レジで読み取った直後の表示）
// - crmRedeemPoints: ポイント利用 / 取消時の戻し（refund）
// 店舗↔Core拠点の対応は settings/terminal のみを出所にする（クライアントの申告は信用しない）。
import { onCall, HttpsError } from "firebase-functions/v2/https";
import crypto from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const REGION = "asia-northeast1";
const DB_ID = "main";

if (!getApps().length) initializeApp();
const db = getFirestore(DB_ID);

const str = (v) => String(v ?? "").trim();

const ROLE_MAP = {
  admin: "owner",
  owner: "owner",
  manager: "manager",
  staff: "staff",
  super_admin: "super_admin",
};

/** users/{uid} の storeId/role を見る既存規約（posTerminal.js と同じ）。 */
async function assertStoreStaff(request, storeId) {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "ログインが必要です。");
  const snap = await db.collection("users").doc(uid).get();
  if (!snap.exists) throw new HttpsError("permission-denied", "権限がありません。");
  const d = snap.data() || {};
  if (str(d.storeId) !== str(storeId)) throw new HttpsError("permission-denied", "権限がありません。");
  const role = ROLE_MAP[str(d.role).toLowerCase()];
  if (!role) throw new HttpsError("permission-denied", "権限がありません。");
  return role;
}

/** 店舗 → Core の tenant/space（settings/terminal が唯一の出所） */
async function resolveCoreLink(storeId) {
  const snap = await db.collection("stores").doc(storeId).collection("settings").doc("terminal").get();
  const t = snap.exists ? snap.data() || {} : {};
  const coreTenantId = str(t.coreTenantId);
  const coreSpaceId = str(t.coreSpaceId);
  if (!coreTenantId) {
    throw new HttpsError("failed-precondition", "この店舗は Akuto と連携されていません。");
  }
  return { coreTenantId, coreSpaceId: coreSpaceId || null };
}

/** Core の共有シークレット付きエンドポイントを叩く。 */
async function callCore(path, body, idempotencyKey) {
  const base = str(process.env.CORE_CRM_BASE) ||
    str(process.env.CORE_CRM_POINTS_URL).replace(/\/receiveCrmPointEvent$/, "");
  const secret = str(process.env.CORE_SALES_SECRET);
  if (!base || !secret) {
    throw new HttpsError("failed-precondition", "サーバー設定が不足しています。運営にお問い合わせください。");
  }
  const res = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Core の構造化エラーを、レジで出す日本語メッセージに変換
    const err = str(data?.error);
    if (err === "unknown_member_code" || err === "unknown_member") {
      throw new HttpsError("not-found", "会員が見つかりません。");
    }
    if (err === "insufficient_balance") {
      throw new HttpsError("failed-precondition", `ポイントが不足しています（残高 ${data?.balance ?? 0}pt）。`);
    }
    if (err === "invalid_unit") {
      throw new HttpsError("invalid-argument", `${data?.unit}pt 単位でご利用いただけます。`);
    }
    if (err === "friend_required") {
      throw new HttpsError("failed-precondition", "友だち追加が終わるとポイントを使えます。レジ画面のQRをご案内ください。");
    }
    throw new HttpsError("internal", `Core: ${err || res.status}`);
  }
  return data;
}

/** 会員コード → 氏名/残高/利用ルール */
export const crmLookupMember = onCall({ region: REGION }, async (request) => {
  const storeId = str(request.data?.storeId);
  const memberCode = str(request.data?.memberCode);
  // groom の会計依頼は会員コードでなく personId を運んでくるので、そちらでも引けるようにする。
  const personId = str(request.data?.personId);
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  // ウォームアップ: レジの起動時に1回だけ叩き、この関数と Core 側の両方を起こしておく。
  // ⚠朝イチの1件目だけコールドスタートで待たされるのを消すのが目的。お客様は1人も引かない。
  //   ⚠ここで throw すると画面に無用なエラーが出るので、失敗しても握りつぶす。
  if (request.data?.warmup === true) {
    await assertStoreStaff(request, storeId);
    const warmLink = await resolveCoreLink(storeId);
    try {
      await callCore("lookupCrmMember", {
        coreTenantId: warmLink.coreTenantId,
        coreSpaceId: warmLink.coreSpaceId,
        warmup: true,
      });
    } catch {
      return { ok: true, warmed: false };
    }
    return { ok: true, warmed: true };
  }
  if (!memberCode && !personId) {
    throw new HttpsError("invalid-argument", "memberCode or personId required.");
  }
  await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);

  const data = await callCore("lookupCrmMember", {
    coreTenantId: link.coreTenantId,
    coreSpaceId: link.coreSpaceId,
    ...(memberCode ? { memberCode } : { personId }),
    // 再照会(友だち追加の直後): Core が LINE に友だちを確認し、保留ポイントを残高へ移す
    ...(request.data?.recheck === true ? { recheck: true } : {}),
  });
  return {
    ok: true,
    personId: data.personId,
    displayName: data.displayName || null,
    pointBalance: Number(data.pointBalance || 0),
    // カードの格（会員バーの色）と会員番号。⚠ランク判定は Core 側（お客様のカードと同じ）。
    rank: data.rank || null,
    memberCode: data.memberCode || null,
    // テナントのポイント設定。OFFでも残高>0なら使い切りまで利用可（旧Coreは未定義=true扱い）
    pointsEnabled: data.pointsEnabled !== false,
    redeem: data.redeem || { yenPerPoint: 1, unit: 1 },
    // 登録状態(友だち追加が済んでいるか)と友だち追加待ちのポイント(2026-10-10)。旧Coreは未定義=完了扱い
    registration: data.registration || { complete: true },
    heldPoints: Number(data.heldPoints || 0),
  };
});

/**
 * ポイント利用（refund=true で会計取消時の戻し）。
 * ⚠冪等キーは `redeem-{txId}`。会計IDそのままにすると、同じ会計の「付与」
 *   （onTransactionCreatedSyncCrmPoints が Idempotency-Key: txId で送る）と衝突し、
 *   Core が duplicate と判定して**ポイントを使うと付与されない**という事故になる
 *   （dev の実会計で発生: duplicate:true で付与ゼロ）。groom 側も同じ理由で redeem- を付けている。
 */
const redeemKey = (txId) => `redeem-${txId}`;

export const crmRedeemPoints = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId);
  const personId = str(d.personId);
  const points = Math.floor(Number(d.points) || 0);
  const txId = str(d.txId);
  const refund = d.refund === true;

  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  if (!personId) throw new HttpsError("invalid-argument", "personId required.");
  if (points <= 0) throw new HttpsError("invalid-argument", "points must be positive.");
  if (!txId) throw new HttpsError("invalid-argument", "txId required.");
  await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);

  const data = await callCore(
    "redeemCrmPoints",
    {
      coreTenantId: link.coreTenantId,
      coreSpaceId: link.coreSpaceId,
      personId,
      points,
      idempotencyKey: redeemKey(txId),
      provider: "pos",
      refund,
    },
    redeemKey(txId)
  );
  return { ok: true, ...data };
});

// ──────────────────────────────────────────────────────────────────────────────
// クーポン(2026-12-29): LINE 配信で届いたクーポンのバーコード(CP+12桁)をレジで読む。
// 照会で中身(割引・対象)を返し、どの明細が対象かはレジ(src/shared/utils/crmCoupon.js)が決める。
// 使用済みは会計の batch.commit() の直前(ポイント利用と同じスロット)。会計を全部取り消したら refund で戻す。
const COUPON_CODE_RE = /^CP\d{12}$/;
const COUPON_REASON_JA = {
  not_found: "このクーポンは見つかりません。",
  stopped: "このクーポンは配布を終了しました。",
  not_started: "このクーポンはまだ使えません（開始前）。",
  expired: "このクーポンは期限切れです。",
  used: "このクーポンは使用済みです。",
  space: "このクーポンはこの店舗では使えません。",
};

export const crmLookupCoupon = onCall({ region: REGION }, async (request) => {
  const storeId = str(request.data?.storeId);
  const code = str(request.data?.code).toUpperCase();
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);
  if (!COUPON_CODE_RE.test(code)) throw new HttpsError("invalid-argument", "クーポンのバーコードではありません。");
  const data = await callCore("lookupCrmCoupon", { coreTenantId: link.coreTenantId, coreSpaceId: link.coreSpaceId, code });
  if (data.ok !== true) {
    const reason = str(data.reason) || "not_found";
    return { ok: false, reason, message: COUPON_REASON_JA[reason] || "このクーポンは使えません。", coupon: data.coupon || null };
  }
  return { ok: true, code, personId: data.personId || null, coupon: data.coupon };
});

export const crmRedeemCoupon = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId);
  const code = str(d.code).toUpperCase();
  const txId = str(d.txId);
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  if (!COUPON_CODE_RE.test(code)) throw new HttpsError("invalid-argument", "code required.");
  if (!txId) throw new HttpsError("invalid-argument", "txId required.");
  await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);
  const data = await callCore("redeemCrmCoupon", {
    coreTenantId: link.coreTenantId, coreSpaceId: link.coreSpaceId,
    code, txId, storeId, discountYen: Math.max(0, Math.floor(Number(d.discountYen) || 0)), refund: d.refund === true,
  }, `coupon-${d.refund === true ? "undo-" : ""}${txId}`);
  if (data.ok !== true) {
    const reason = str(data.reason) || "not_found";
    throw new HttpsError("failed-precondition", COUPON_REASON_JA[reason] || "このクーポンは使えません。");
  }
  return { ok: true, ...data };
});

// ──────────────────────────────────────────────────────────────────────────────
// ポイントカードのご案内（2026-10-05）の3本。
// 既存会員の多くは固定電話で登録されている（prod 17,781人中 3,320人=18.7%）。
// 名寄せキーは電話番号の数字列の完全一致なので、その人がポイントカードに携帯で登録すると
// 既存 person に繋がらず、過去のポイントと LTV が引き継がれない。
// 先にレジで探して携帯番号を主番号に入れ、手書きスタンプの途中分もここで引き継ぐ。
//
// ⚠全桁の電話番号・番地・LTV・生年月日は Core 側で既に落ちている。
//   ここで足して返さないこと（端末に無ければ漏れない）。

/** 日本の携帯番号か（070/080/090 の11桁）。Core 側 lib/jpPhone.js と同じ規則。 */
const isJpMobile = (raw) => {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("81") && d.length >= 11) d = `0${d.slice(2)}`;
  return /^0[789]0\d{8}$/.test(d);
};

/** 担当スタッフ（監査記録に残す）。Core は検証できないので POS の認証済み uid を正とする。 */
const actorOf = (request, storeId, role) => ({
  uid: String(request.auth?.uid || ""),
  role: String(role || ""),
  storeId: String(storeId || ""),
});

/**
 * 既存会員の検索（電話番号 / 氏名 / ふりがな / 町名・番地のスペース区切りAND）。
 * ⚠**複数ヒットする前提**。prod には 871番号・1,837人の重複（家族で1番号を共有）があり、
 *   1件目を自動選択すると他人のポイントを渡す事故になる。必ず人に選ばせる。
 */
export const crmSearchMembers = onCall({ region: REGION }, async (request) => {
  const storeId = str(request.data?.storeId);
  const q = str(request.data?.q);
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  // ウォームアップ: レジの起動時に1回だけ叩き、この関数と Core の検索（一覧の読み込みまで）を起こしておく。
  // ⚠crmLookupMember の暖機とは別の関数なので、あちらを起こしても検索は速くならない。
  //   失敗しても握りつぶす（暖機は「できたら得」なだけ）。
  if (request.data?.warmup === true) {
    await assertStoreStaff(request, storeId);
    const warmLink = await resolveCoreLink(storeId);
    try {
      await callCore("searchCrmMembers", {
        coreTenantId: warmLink.coreTenantId,
        coreSpaceId: warmLink.coreSpaceId,
        warmup: true,
      });
    } catch {
      return { ok: true, warmed: false };
    }
    return { ok: true, warmed: true };
  }
  if (q.replace(/[\s\u3000]+/g, "").length < 3) {
    throw new HttpsError("invalid-argument", "3文字以上で検索してください。");
  }
  await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);

  const data = await callCore("searchCrmMembers", {
    coreTenantId: link.coreTenantId,
    coreSpaceId: link.coreSpaceId,
    q,
    limit: 20,
  });
  return {
    ok: true,
    members: Array.isArray(data.members) ? data.members : [],
    matchCount: Number(data.matchCount || 0),
    truncated: data.truncated === true,
    // ⚠付与率もそのまま返すこと。レジは「¥○○ → ○pt」を先に見せてから付与する。
    //   ここで落とすと画面側が付与率0と解釈し、付与ボタンがずっと押せなくなる。
    pointsPerYen: Number(data.pointsPerYen || 0),
    pointsEnabled: data.pointsEnabled !== false,
    stampCardYen: Number(data.stampCardYen || 30000),
    // 手動付与1回あたりの上限。Core が返す（古い Core は返さないので下の既定値に揃える）。
    grantLimitYen: Number(data.grantLimitYen || LEGACY_STAMP_GRANT_LIMIT_YEN),
  };
});

/**
 * 主番号（携帯）の登録 / 直近15分の取消。
 * action: "set" で携帯を主番号にし、旧主番号は副番号へ降格（索引は両方に残る）。
 * action: "undo" で元に戻す（登録したスタッフ本人・15分以内のみ）。
 */
export const crmSetMemberPhone = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId);
  const personId = str(d.personId);
  const action = str(d.action) || "set";
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  if (!personId) throw new HttpsError("invalid-argument", "personId required.");
  if (action === "set" && !isJpMobile(d.phone)) {
    // サーバ側でも弾くが、往復させる前にここで止める（打ち間違いが一番多い）
    throw new HttpsError("invalid-argument", "携帯番号（090/080/070）を入力してください。");
  }
  if (action === "undo" && !str(d.changeId)) {
    throw new HttpsError("invalid-argument", "changeId required.");
  }
  const role = await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);

  return callCore("updateCrmMemberPhone", {
    coreTenantId: link.coreTenantId,
    coreSpaceId: link.coreSpaceId,
    personId,
    action,
    ...(action === "undo" ? { changeId: str(d.changeId) } : { phone: str(d.phone) }),
    actor: actorOf(request, storeId, role),
  });
});

/**
 * ポイント移行（手動付与）1回あたりの上限。2026-11-01 ユーザー決定で 30,000円 → 50,000円。
 * Core（suomi-admin の grantCrmLegacyStamp）も同じ値で弾く。変えるときは両方そろえる。
 */
const LEGACY_STAMP_GRANT_LIMIT_YEN = 50000;

/**
 * 手書きスタンプカードの途中分をポイントにする。
 * ⚠入力は**金額（円）**。ポイントは Core が付与率から計算する（元帳に amount と points の
 *   両方が残り、後から「何に対する付与か」を追える）。
 * ⚠1回 50,000円まで。超える分は複数回に分ける。
 * ⚠grantId は呼び出し側が作る冪等キー。通信が切れて再送しても二重付与にならない。
 */
export const crmGrantLegacyStamp = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId);
  const personId = str(d.personId);
  const amount = Math.floor(Number(d.amount) || 0);
  const reason = str(d.reason);
  const grantId = str(d.grantId);

  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  if (!personId) throw new HttpsError("invalid-argument", "personId required.");
  if (!grantId) throw new HttpsError("invalid-argument", "grantId required.");
  if (!reason) throw new HttpsError("invalid-argument", "付与の理由を入力してください。");
  if (amount <= 0) throw new HttpsError("invalid-argument", "金額を入力してください。");
  if (amount > LEGACY_STAMP_GRANT_LIMIT_YEN) {
    throw new HttpsError(
      "invalid-argument",
      `1回あたり ¥${LEGACY_STAMP_GRANT_LIMIT_YEN.toLocaleString()} までです。超える分は分けて付与してください。`,
    );
  }
  const role = await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);

  const data = await callCore(
    "grantCrmLegacyStamp",
    {
      coreTenantId: link.coreTenantId,
      coreSpaceId: link.coreSpaceId,
      personId,
      amount,
      reason,
      idempotencyKey: `stamp-${grantId}`,
      confirm: d.confirm === true,
      actor: actorOf(request, storeId, role),
    },
    `stamp-${grantId}`,
  );
  // 枚数から見て多すぎる付与は Core が確認を求めてくる（200 で返るのでエラーにならない）。
  if (data?.requiresConfirm === true) return { ok: false, ...data };
  return { ok: true, ...data };
});

/**
 * 累計のお買い上げ金額(LTV)の内訳照会と修正。
 * action: "detail" = 内訳と履歴 / "adjust" = 正しい累計に直す
 *
 * ⚠**ポイントには触らない**。ポイントは会計と手動付与で積んだ結果で、
 *   LTV の補正で動かすと二重計上になる。
 * ⚠取込元(AppSheet)のカード枚数が空白・不正確なお客様の LTV を概算に直すための口。
 *   ランク（カードの格）に直結するので、誰が・いつ・いくら→いくら・なぜ を必ず残す。
 */
export const crmMemberLtv = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId);
  const personId = str(d.personId);
  const action = str(d.action) || "detail";
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  if (!personId) throw new HttpsError("invalid-argument", "personId required.");

  const role = await assertStoreStaff(request, storeId);
  const link = await resolveCoreLink(storeId);

  if (action === "detail") {
    const data = await callCore("crmMemberLtv", {
      coreTenantId: link.coreTenantId,
      coreSpaceId: link.coreSpaceId,
      personId,
      action: "detail",
    });
    return { ok: true, ...data };
  }

  const ltvTotal = Math.floor(Number(d.ltvTotal));
  const reason = str(d.reason);
  const adjustId = str(d.adjustId);
  if (!adjustId) throw new HttpsError("invalid-argument", "adjustId required.");
  if (!reason) throw new HttpsError("invalid-argument", "修正の理由を入力してください。");
  if (!Number.isFinite(ltvTotal) || ltvTotal < 0) {
    throw new HttpsError("invalid-argument", "金額を入力してください。");
  }

  const data = await callCore(
    "crmMemberLtv",
    {
      coreTenantId: link.coreTenantId,
      coreSpaceId: link.coreSpaceId,
      personId,
      action: "adjust",
      ltvTotal,
      reason,
      adjustId,
      confirm: d.confirm === true,
      actor: actorOf(request, storeId, role),
    },
    `ltv-${adjustId}`
  );
  // 大きな修正は Core が確認を求めてくる（200 で返るのでエラーにならない）。
  if (data?.requiresConfirm === true) return { ok: false, ...data };
  return { ok: true, ...data };
});

// ── テーブル注文(顧客アプリ)向け: 「この注文にポイントをつける」(2026-10-12) ──
// 顧客は匿名ログイン。卓セッションが active であることだけを条件にする(他人の卓には紐づけられないよう
// sessionId を知っている=その卓の QR を読んだ人、という前提。トークンは30分で失効)。

/** 卓の注文主(customerId)用の一時トークンを作る。会員証(LIFF)に渡して Core→POS で完了させる。 */
export const crmCreateBindToken = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId), sessionId = str(d.sessionId), customerId = str(d.customerId) || "guest";
  if (!storeId || !sessionId) throw new HttpsError("invalid-argument", "storeId / sessionId required.");
  const sessionSnap = await db.collection("stores").doc(storeId).collection("sessions").doc(sessionId).get();
  if (!sessionSnap.exists || sessionSnap.data()?.status !== "active") throw new HttpsError("failed-precondition", "この卓のご利用は終了しています。");
  const token = crypto.randomBytes(24).toString("base64url");
  await db.collection("stores").doc(storeId).collection("crmBinds").doc(token).set({
    sessionId, customerId, status: "pending", createdAt: new Date(), uid: request.auth?.uid || null,
  });
  return { ok: true, token };
});

/** 端末が覚えている会員(前回紐づけた人)を、この卓の注文主にもう一度つける。会員コードと person の一致を Core で確かめる。 */
export const crmApplyRememberedMember = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId), sessionId = str(d.sessionId), customerId = str(d.customerId) || "guest";
  const personId = str(d.personId), memberCode = str(d.memberCode).replace(/\D/g, "");
  if (!storeId || !sessionId || !personId || !memberCode) throw new HttpsError("invalid-argument", "storeId / sessionId / personId / memberCode required.");
  const sessionRef = db.collection("stores").doc(storeId).collection("sessions").doc(sessionId);
  const sessionSnap = await sessionRef.get();
  if (!sessionSnap.exists || sessionSnap.data()?.status !== "active") throw new HttpsError("failed-precondition", "この卓のご利用は終了しています。");
  const link = await resolveCoreLink(storeId);
  const data = await callCore("lookupCrmMember", { coreTenantId: link.coreTenantId, coreSpaceId: link.coreSpaceId, memberCode });
  if (str(data.personId) !== personId) throw new HttpsError("failed-precondition", "会員情報が一致しません。もう一度 LINE からつけ直してください。");
  const member = { personId, displayName: data.displayName || null, memberCode: data.memberCode || memberCode, boundAt: new Date().toISOString(), source: "device" };
  await sessionRef.set({ crmMembers: { [customerId]: member } }, { merge: true });
  return { ok: true, displayName: member.displayName };
});

/** この卓の注文主から会員を外す(「今回はつけない」「別の人にする」)。 */
export const crmClearSessionMember = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const storeId = str(d.storeId), sessionId = str(d.sessionId), customerId = str(d.customerId) || "guest";
  if (!storeId || !sessionId) throw new HttpsError("invalid-argument", "storeId / sessionId required.");
  const sessionRef = db.collection("stores").doc(storeId).collection("sessions").doc(sessionId);
  await sessionRef.set({ crmMembers: { [customerId]: FieldValue.delete() } }, { merge: true });
  return { ok: true };
});

/** 公開情報: カード名義・付与率・利用レート・全員倍率(「このお会計で ◯pt」用)。5分キャッシュ。認証不要。 */
const pointInfoCache = new Map(); // storeId -> { at, data }
export const crmPublicPointInfo = onCall({ region: REGION }, async (request) => {
  const storeId = str(request.data?.storeId);
  if (!storeId) throw new HttpsError("invalid-argument", "storeId required.");
  const hit = pointInfoCache.get(storeId);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  let link;
  try { link = await resolveCoreLink(storeId); } catch { return { ok: true, linked: false }; }
  const data = await callCore("crmPointInfo", { coreTenantId: link.coreTenantId, coreSpaceId: link.coreSpaceId });
  const out = {
    ok: true, linked: true,
    brandName: data.brandName || null,
    pointsEnabled: data.pointsEnabled !== false,
    pointsPerYen: Number(data.pointsPerYen || 0),
    yenPerPoint: Number(data.yenPerPoint || 1),
    campaignMultiplier: Number(data.campaignMultiplier || 1),
    campaignName: data.campaignName || null,
  };
  pointInfoCache.set(storeId, { at: Date.now(), data: out });
  return out;
});
