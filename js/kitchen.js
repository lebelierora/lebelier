// 厨房受付ロジック：テイクアウト注文＋店内オーダーのリアルタイム表示・受付・完了・呼び出し対応・ブロック管理
// ログインは Firebase Auth（メールアドレス＋パスワード）。データ保護は Firestore ルール側で行う。

import { db, auth } from "./firebase-config.js?v=20251126-84";
import {
  collection, onSnapshot, query, where, doc, updateDoc, setDoc, deleteDoc, deleteField, serverTimestamp,
  getDocs, writeBatch,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  signInWithEmailAndPassword, onAuthStateChanged, signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  todayKey, addDays, isThursday, formatDateJP, lastSlot, toMin, toHHMM, occupiedTime, esc, yen, SEATS, seatLabel,
  CATEGORIES, itemsForCategory, orderTakeoutSide,
} from "./menu.js?v=20261201-123";
import { FROZEN_CATEGORIES, frozenItemsForCategory } from "./frozen-menu.js?v=20251130-116";
import {
  MENU_STATE_COLLECTION, MENU_STATE_DOC_ID, normalizeMenuState, serializeMenuState,
  isStateHidden, isStateSoldOut, hasOrderOverride, applyOrderOverride, orderKeyFor,
} from "./menu-state.js?v=20251130-1";

const $ = id => document.getElementById(id);

// 表示用の短い注文番号（英字1文字＋数字4桁）。ドキュメントIDから決定的に算出する表示専用コードで、
// 保存データ（orderNo等）は変更しない。js/customer.js にも同じ実装があり、両者は必ず一致させること。
function orderCodeFromId(id) {
  let h = 2166136261; // FNV-1a 32bit（offset basis）
  const s = String(id || "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  const letter = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[h % 26];
  const digits = 1000 + (Math.floor(h / 26) % 9000);
  return letter + digits;
}

// ---------- ログイン（Firebase Auth） ----------
let kitchenOpen = false;
$("login-btn").addEventListener("click", tryLogin);
$("login-pass").addEventListener("keydown", e => { if (e.key === "Enter") tryLogin(); });
async function tryLogin() {
  $("login-error").innerHTML = "";
  try {
    await signInWithEmailAndPassword(auth, $("login-email").value.trim(), $("login-pass").value);
  } catch (e) {
    console.error(e);
    $("login-error").innerHTML = `<div class="err" style="margin-top:10px;">ログインできませんでした。メールアドレスとパスワードをご確認ください。</div>`;
  }
}
onAuthStateChanged(auth, user => { if (user) openKitchen(); });
$("logout-btn").addEventListener("click", async () => { await signOut(auth); location.reload(); });

// ---------- 状態 ----------
let orders = [];        // takeoutOrders のスナップショット（全件→表示対象を抽出）
let dineinOrders = [];  // dineInOrders のスナップショット
let calls = [];         // calls（status=open のもの）
let blocked = [];       // blockedPhones
let adj = {};           // docId -> 確定予定時刻の調整オフセット（分）
let tabFilter = "all";  // "all" | "dinein" | "takeout"
// 音声：iOS Safari の再生ロック解除はページ読み込みごとにリセットされる（PassPRNT印刷の戻りで
// 再読み込みされるたびに無効化される）。そのため「有効にしたい意思」は localStorage に残し、
// 読み込み直後は未武装（soundEnabled=false）として、最初のタップで再武装する。
const SOUND_FLAG_KEY = "kitchenSoundEnabled";
let soundIntent = false; // 音を有効にしたい意思（永続化）
try { soundIntent = localStorage.getItem(SOUND_FLAG_KEY) === "1"; } catch (e) {}
let soundEnabled = false; // この読み込みで実際に鳴らせる状態（武装済み）か
let knownPending = new Set();
let knownDineinPending = new Set();
let knownCalls = new Set();
let started = false;
let startedDinein = false;
let startedCalls = false;
// 本日のテイクアウト受付停止（daySlots/{今日}.takeoutStopped）。フラグは「その日のドキュメント」に
// だけ立つので、翌日は新しいドキュメントにフラグが無く自動で通常受付に戻る（切り戻し忘れ防止）。
let todayTakeoutStopped = false;
let stopDateKey = null; // 停止フラグを購読中の日付キー（日付が変わったら張り替える）
let stopUnsub = null;

// ---------- 伝票印刷 ----------
// プリンター：スター精密 mC-Print3（TCP:192.168.11.40／80mm）。
// 経路は2つ：CloudPRNT（Worker 経由・画面切り替えなし）が本経路、PassPRNT（アプリ経由）が予備経路。
// localStorage の printRoute（"cloud" | "pass"、既定 "cloud"）で切り替え、厨房画面のトグルでも変更できる。
// タイミング（本人の決定）：店内注文は注文が入った瞬間。テイクアウト・冷凍は受け取りが
// 翌日以降なら注文が入った時点、当日受け取りなら厨房で確定した瞬間。呼び出しは印刷しない。
// 受付（確定）も同じ線引きで、受け取りが翌日以降のテイクアウト・冷凍は注文が入った時点で
// 自動受付する（本人の決定 2026-11-28）。当日受け取りは従来どおり厨房の受付ボタンで確定する。
// 店内注文も、伝票が出て厨房が作り始める以上、到着時に自動受付する（本人の決定 2026-11-30）。
// 席の開始ゲートで開けている席からしか注文できないため、自動受付でも安全。
// どちらの経路でも、印刷済みフラグ（printedAt）を出す前に Firestore へ記録しておくことが
// 二重印刷・ループ防止の要（PassPRNT は戻りURLでこのページが再読み込みされるため特に重要）。
// CloudPRNT の受け口は http（プリンターが https ではこの宛先に接続できないため実機確認のうえ http）。
const PRINTER_PORT = "TCP:192.168.11.40";
const CLOUDPRNT_BASE_URL = "https://ruberie-cloudprnt.lebelierora.workers.dev/p/_-KzOkgw2j4sD61KOxNDN1AyJ2sLWAFh3qb7k318";
const PRINT_ROUTE_KEY = "printRoute"; // localStorage: "cloud" | "pass"（既定は "cloud"）
function printRoute() {
  try { return localStorage.getItem(PRINT_ROUTE_KEY) === "pass" ? "pass" : "cloud"; }
  catch (e) { return "cloud"; }
}
const autoPrintAttempted = new Set(); // このページ表示中に自動印刷を試みた注文（メモリ上のループ防止）
const autoAcceptAttempted = new Set(); // このページ表示中に自動受付を試みた注文（メモリ上の二重実行防止）
const autoAcceptDineinAttempted = new Set(); // 店内注文の自動受付を試みた注文（同上）
let printReturn = null;               // PassPRNT からの戻り情報 {code, message, kind, id}
let printMsg = "";
let printMsgOk = true;

// PassPRNT の戻り（?printcb=kind:docId&passprnt_code=0&passprnt_message=SUCCESS）を読み取り、URLから消す。
// コード体系は PassPRNT 公式マニュアル（iOS版 Data Specifications）：passprnt_code=0 が成功。
(function readPrintReturn() {
  try {
    const q = new URLSearchParams(location.search);
    if (!q.has("passprnt_code")) return;
    const [kind, id] = (q.get("printcb") || "").split(":");
    printReturn = { code: q.get("passprnt_code"), message: q.get("passprnt_message") || "", kind, id };
    history.replaceState(null, "", location.pathname);
  } catch (e) { console.error(e); }
})();

function showPrintMsg() {
  const el = $("print-msg");
  if (!el || !printMsg) return;
  el.textContent = printMsg;
  el.classList.toggle("fail", !printMsgOk);
  el.classList.remove("hidden");
}

// 戻ってきた印刷結果を画面に表示し、失敗なら注文ドキュメントにも printStatus=failed を残す
async function handlePrintReturn() {
  if (!printReturn) return;
  const r = printReturn;
  printReturn = null;
  printMsgOk = r.code === "0";
  printMsg = printMsgOk
    ? "🖨 伝票を印刷しました"
    : `⚠ 伝票の印刷に失敗しました${r.message ? `（${r.message}）` : ""}。注文カードの「伝票を再印刷」ボタンで出し直せます。`;
  showPrintMsg();
  if (r.id && (r.kind === "dinein" || r.kind === "takeout")) {
    try {
      await updateDoc(doc(db, r.kind === "dinein" ? "dineInOrders" : "takeoutOrders", r.id),
        { printStatus: printMsgOk ? "printed" : "failed" });
    } catch (e) { console.error("印刷結果の記録に失敗", e); }
  }
}

// ==== PRINT-TICKET-BEGIN ====
// 伝票（PassPRNT用HTML・80mm）。項目・選択肢の並べ方は厨房カードの itemsHtml と同じルール。
function ticketItemsHtml(o) {
  return (o.items || []).map(i => {
    const custom = [i.cut ? (i.cut === "cut4" ? "4カット" : i.cut === "cut6" ? "6カット" : "未カット") : null,
                    i.pack ? (i.pack === "box" ? "箱" : "紙皿・ホイル") : null,
                    i.choice || null,
                    ...(i.toppings || [])].filter(Boolean).join("／");
    // 伝票では提供タイミングを既定（すぐ提供／でき次第）でも常時表示する（厨房カードは非既定のみのまま）
    // 旧文言「できた順」で保存された注文も「でき次第」と表示する（表示側の読み替え）
    const timing = i.timing
      ? `<div style="font-size:36px;font-weight:bold;">提供：${esc(i.timing === "できた順" ? "でき次第" : i.timing)}</div>` : "";
    return `<div style="font-size:40px;font-weight:bold;">${esc(i.name)} × ${i.qty}</div>` +
      (custom ? `<div style="font-size:34px;">${esc(custom)}</div>` : "") + timing;
  }).join("");
}
function buildTicketHtml(kind, o) {
  let head, sub;
  if (kind === "dinein") {
    head = "店内注文";
    sub = esc(o.seatLabel || seatLabel(o.seat));
  } else if (o.kind === "frozen") {
    head = "冷凍";
    sub = `受け取り ${esc(formatDateJP(o.confirmedDate || o.pickupDate))} ${esc(o.confirmedPickup || o.requestedPickup || "")}`;
  } else {
    head = "テイクアウト";
    sub = `受け取り ${esc(formatDateJP(o.pickupDate))} ${esc(o.confirmedPickup || o.requestedPickup || "")}`;
  }
  const dineinTime = tsSortKey(o.createdAt);
  return '<html><head><meta charset="utf-8"><meta name="format-detection" content="telephone=no"></head><body style="font-family:sans-serif;">' +
    '<div style="text-align:center;font-size:48px;font-weight:bold;">るべりえ</div>' +
    `<div style="text-align:center;font-size:54px;font-weight:bold;">${head}</div>` +
    `<div style="text-align:center;font-size:48px;font-weight:bold;">${sub}</div>` +
    '<hr>' +
    (kind === "dinein"
      ? `<div style="font-size:60px;font-weight:bold;">注文番号 ${esc(orderCodeFromId(o.id))}</div>${dineinTime.startsWith("9999") ? "" : `<div style="font-size:36px;">注文時刻 ${esc(dineinTime.slice(11))}</div>`}`
      : `<div style="font-size:40px;font-weight:bold;">${esc(o.name || "")} 様</div><div style="font-size:60px;font-weight:bold;">注文番号 ${esc(orderCodeFromId(o.id))}</div>`) +
    ticketItemsHtml(o) +
    (o.setMeal ? '<div style="font-size:36px;font-weight:bold;">平日セット対象：揚げ物をサービスで付ける</div>' : "") +
    (o.note ? `<div style="font-size:36px;">備考：${esc(o.note)}</div>` : "") +
    (o.kind === "frozen" && o.seal ? `<div style="font-size:36px;font-weight:bold;">温め方シール：${o.seal === "none" ? "不要（貼らない）" : "必要（各商品に貼る）"}</div>` : "") +
    '<hr>' +
    `<div style="font-size:42px;font-weight:bold;">合計 ${yen(o.total)}</div>` +
    '</body></html>';
}

// 伝票（CloudPRNT用プレーンテキスト・80mm）。内容・並びは buildTicketHtml と同じ。
// 文字サイズは HTML 版の px 配分に合わせ、Star Line の拡大コマンド（ESC i）で
// 行ごとに切り替える。太字は ESC E / ESC F を使う（実機未検証。効かなくても
// 印字内容・位置に影響しないよう、拡大コマンドとは独立に挟む）。
// 拡大・強調は必ず行の中で開始・解除を完結させ（行頭で開始し改行前に両方解除）、
// 伝票の末尾は通常サイズに戻してから空行を付ける（次の伝票への拡大漏れ防止）。
const TICKET_ESC = "\x1B";
// ESC i のパラメータ順は StarPRNT 公式仕様で [n1=縦, n2=横]（倍率-1）。
// v120 では [横, 縦] と取り違えていたため、"tall" の [0, 1] は実際は横2倍になり、
// 受け取り日時（sub・約35単位）が実効24単位でプリンター側に折り返されていた（2026-11-28 実機確認）。
// "wide" の [1, 0] は実効では縦2倍・横等倍で、その見た目を本人が承認済みのため変えない。
// "tall" は本来の意図どおり縦2倍・横等倍になる [1, 0] に直した（wide と同じバイト列だが、
// 横は等倍なので幅予算は48で扱う）。
const TICKET_SIZE_PARAM = { wide: [1, 0], big: [1, 1], tall: [1, 0] }; // ESC i の [縦, 横]（倍率-1）
const TICKET_SIZE_BUDGET = { normal: 48, wide: 24, big: 24, tall: 48 }; // 印字幅の予算（SJIS幅: 全角2・半角1）

// 伝票の1論理行: { t: 本文, size: normal|wide|big|tall, bold, center }
function tline(t, size = "normal", bold = false, center = false) {
  return { t, size, bold, center };
}
// 文字列の印字幅（SJIS のバイト数＝幅単位。SJIS に無い文字は "?" の1単位）
function ticketTextWidth(s) {
  return encodeSjisBytes(s).length;
}
// 幅予算で折り返す（文字の途中では割らない。折り返し2行目以降も字下げなし）
function wrapTicketLine(text, budget) {
  const chunks = [];
  let cur = "", w = 0;
  for (const ch of text) {
    const cw = ticketTextWidth(ch);
    if (cur && w + cw > budget) { chunks.push(cur); cur = ""; w = 0; }
    cur += ch; w += cw;
  }
  chunks.push(cur);
  return chunks;
}
// 1論理行を印字用文字列にする。拡大・強調は各物理行の中で開始・解除を完結させる。
function renderTicketLine(spec) {
  if (!spec.t) return "";
  const budget = TICKET_SIZE_BUDGET[spec.size];
  const p = TICKET_SIZE_PARAM[spec.size];
  const head = (p ? TICKET_ESC + "i" + String.fromCharCode(p[0], p[1]) : "") + (spec.bold ? TICKET_ESC + "E" : "");
  const tail = (spec.bold ? TICKET_ESC + "F" : "") + (p ? TICKET_ESC + "i\x00\x00" : "");
  return wrapTicketLine(spec.t, budget).map(chunk => {
    let s = chunk;
    if (spec.center) {
      const pad = Math.floor((budget - ticketTextWidth(chunk)) / 2);
      if (pad > 0) s = " ".repeat(pad) + s;
    }
    return head + s + tail;
  }).join("\n");
}
function ticketItemLines(o) {
  const out = [];
  for (const i of o.items || []) {
    const custom = [i.cut ? (i.cut === "cut4" ? "4カット" : i.cut === "cut6" ? "6カット" : "未カット") : null,
                    i.pack ? (i.pack === "box" ? "箱" : "紙皿・ホイル") : null,
                    i.choice || null,
                    ...(i.toppings || [])].filter(Boolean).join("／");
    out.push(tline(`${i.name} × ${i.qty}`, "wide", true));
    if (custom) out.push(tline(`　${custom}`));
    // HTML 版と同じく、伝票では提供タイミングを既定でも常時表示し、旧文言「できた順」は「でき次第」に読み替える
    if (i.timing) out.push(tline(`　提供：${i.timing === "できた順" ? "でき次第" : i.timing}`, "normal", true));
  }
  return out;
}
function ticketItemsText(o) {
  return ticketItemLines(o).map(l => l.t).join("\n");
}
function buildTicketText(kind, o) {
  let head, sub, subSize;
  if (kind === "dinein") {
    head = "店内注文";
    sub = o.seatLabel || seatLabel(o.seat);
    subSize = "big"; // 座席名は縦横2倍
  } else if (o.kind === "frozen") {
    head = "冷凍";
    sub = `受け取り ${formatDateJP(o.confirmedDate || o.pickupDate)} ${o.confirmedPickup || o.requestedPickup || ""}`;
    subSize = "tall"; // 受け取り日時は横2倍では1行に収まらないため縦だけ2倍
  } else {
    head = "テイクアウト";
    sub = `受け取り ${formatDateJP(o.pickupDate)} ${o.confirmedPickup || o.requestedPickup || ""}`;
    subSize = "tall";
  }
  const dineinTime = tsSortKey(o.createdAt);
  const specs = [
    tline("るべりえ", "wide", true, true),
    tline(head, "big", true, true),
    tline(sub, subSize, true, true),
    tline("--------------------------------"),
  ];
  if (kind === "dinein") {
    specs.push(tline(`注文番号 ${orderCodeFromId(o.id)}`, "big", true));
    if (!dineinTime.startsWith("9999")) specs.push(tline(`注文時刻 ${dineinTime.slice(11)}`, "wide", true));
  } else {
    specs.push(tline(`${o.name || ""} 様`, "wide", true), tline(`注文番号 ${orderCodeFromId(o.id)}`, "big", true));
  }
  const itemLines = ticketItemLines(o);
  specs.push(tline("--------------------------------"), ...(itemLines.length ? itemLines : [tline("")]));
  if (o.setMeal) specs.push(tline("平日セット対象：揚げ物をサービスで付ける", "normal", true));
  if (o.note) specs.push(tline(`備考：${o.note}`));
  if (o.kind === "frozen" && o.seal) {
    specs.push(tline(`温め方シール：${o.seal === "none" ? "不要（貼らない）" : "必要（各商品に貼る）"}`, "normal", true));
  }
  specs.push(tline("--------------------------------"), tline(`合計 ${yen(o.total)}`, "wide", true), tline(""), tline(""));
  return specs.map(renderTicketLine).join("\n").replace(/\r/g, "");
}
// ==== PRINT-TICKET-END ====

// ==== SJIS-LOGIC-BEGIN ====
// Shift_JIS エンコード（CloudPRNT の textB64 用）。外部ライブラリは使わず、
// TextDecoder('shift_jis') で全バイト列を復号して「文字→バイト列」の逆引き表を初回だけ作る。
// SJIS に無い文字は "?"（0x3F）にする。
let sjisMapCache = null;
function buildSjisMap() {
  const map = new Map();
  const dec = new TextDecoder("shift_jis");
  // 1バイト文字（ASCII・半角カナ）。リードバイト単独は復号エラー（U+FFFD）になるので自然に除かれる
  for (let b = 0x00; b <= 0xFF; b++) {
    const s = dec.decode(new Uint8Array([b]));
    if (s.length === 1 && s !== "�" && !map.has(s)) map.set(s, [b]);
  }
  // 2バイト文字
  const leads = [];
  for (let b = 0x81; b <= 0x9F; b++) leads.push(b);
  for (let b = 0xE0; b <= 0xFC; b++) leads.push(b);
  for (const lead of leads) {
    for (let t = 0x40; t <= 0xFC; t++) {
      if (t === 0x7F) continue;
      const s = dec.decode(new Uint8Array([lead, t]));
      if (s.length === 1 && s !== "�" && !map.has(s)) map.set(s, [lead, t]);
    }
  }
  // 復号側の割当ての都合で逆引きに現れないが、SJIS では同じバイトになる文字の補完
  if (!map.has("\\")) map.set("\\", [0x5C]);
  if (!map.has("~")) map.set("~", [0x7E]);
  map.set("¥", [0x5C]);        // U+00A5（円記号）。プリンターでは 0x5C が ¥ として印字される
  map.set("〜", [0x81, 0x60]); // U+301C（波ダッシュ）
  return map;
}
function encodeSjisBytes(str) {
  if (!sjisMapCache) sjisMapCache = buildSjisMap();
  const out = [];
  for (const ch of String(str)) {
    const bytes = sjisMapCache.get(ch);
    if (bytes) out.push(bytes[0], ...(bytes[1] !== undefined ? [bytes[1]] : []));
    else out.push(0x3F); // "?"
  }
  return new Uint8Array(out);
}
function encodeSjisBase64(str) {
  const bytes = encodeSjisBytes(str);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
// ==== SJIS-LOGIC-END ====

// PassPRNT を起動して伝票を出す（予備経路）。isAuto=true の自動印刷は「printedAt 未記録」の注文に1回だけ。
async function launchPrintPassPrnt(kind, o, isAuto) {
  const coll = kind === "dinein" ? "dineInOrders" : "takeoutOrders";
  const skey = `passprnt-launched:${kind}:${o.id}`;
  if (isAuto) {
    if (o.printedAt || autoPrintAttempted.has(o.id)) return false;
    try { if (sessionStorage.getItem(skey)) return false; } catch (e) {}
  }
  autoPrintAttempted.add(o.id);
  try { sessionStorage.setItem(skey, "1"); } catch (e) {}
  try {
    // 起動前に印刷済みフラグを記録する（戻り時の再読み込みで再び自動印刷しないため）
    await updateDoc(doc(db, coll, o.id), {
      printedAt: serverTimestamp(), printStatus: "sent", printCount: (o.printCount || 0) + 1,
    });
  } catch (e) {
    console.error("印刷フラグの記録に失敗", e);
    if (isAuto) return false; // フラグが書けないまま出すとループしかねないので自動は中止（手動ボタンで出せる）
  }
  const back = location.origin + location.pathname + "?printcb=" + encodeURIComponent(kind + ":" + o.id);
  const uri = "starpassprnt://v1/print/nopreview?" +
    "back=" + encodeURIComponent(back) +
    "&html=" + encodeURIComponent(buildTicketHtml(kind, o)) +
    "&size=576" +
    "&port=" + encodeURIComponent(PRINTER_PORT);
  window.location.href = uri;
  return true;
}

// ==== CLOUD-LOGIC-BEGIN ====
// CloudPRNT の状態確認の判定（純粋関数）。
// queued の間は、紙切れ・カバー開き等でプリンターが復旧後に同じジョブを自動で出すため、
// 絶対に failed にしない（先に failed にして再印刷すると二重印刷になる）。
// failed になるのは、プリンター側のエラーコードで完了した場合と、ジョブの有効期限
// （Worker 側10分）を過ぎて配布されなくなった場合だけ。
function cloudJobOutcome(st, elapsedMs) {
  if (st && st.state === "done") return st.ok ? "printed" : "failed";
  if (st && st.state === "expired") return "failed";
  if (elapsedMs > 11 * 60 * 1000) return "failed"; // 結果を確認できないまま保持期間を過ぎたら打ち切る
  return "wait";
}
// ==== CLOUD-LOGIC-END ====

const cloudWatchers = new Map(); // docId -> true（状態確認ポーリングの重複防止）

// CloudPRNT の印刷結果を約3秒間隔で追跡し、printStatus を確定させる。
// ページを開き直した場合は render() から再開される（cloudJobId が注文に残っているため）。
function watchCloudJob(kind, id, jobId) {
  if (cloudWatchers.has(id)) return;
  cloudWatchers.set(id, true);
  const coll = kind === "dinein" ? "dineInOrders" : "takeoutOrders";
  const startedAt = Date.now();
  const timer = setInterval(async () => {
    let st = null;
    try {
      const res = await fetch(`${CLOUDPRNT_BASE_URL}/status?job=${encodeURIComponent(jobId)}`);
      if (res.ok) st = await res.json();
    } catch (e) { /* 一時的な通信失敗は次の回に任せる */ }
    const outcome = cloudJobOutcome(st, Date.now() - startedAt);
    if (outcome === "wait") return;
    clearInterval(timer);
    cloudWatchers.delete(id);
    if (outcome === "printed") {
      await updateDoc(doc(db, coll, id), { printStatus: "printed" }).catch(() => {});
      printMsgOk = true;
      printMsg = "🖨 伝票を印刷しました";
    } else {
      await updateDoc(doc(db, coll, id), { printStatus: "failed" }).catch(() => {});
      printMsgOk = false;
      printMsg = "⚠ 伝票の印刷に失敗しました。注文カードの「伝票を再印刷」ボタンで出し直せます。";
    }
    showPrintMsg();
    maybeAutoPrintDinein(); // 店内注文の自動印刷の取りこぼし防止（ガード済みなので安全）
  }, 3000);
}

// CloudPRNT へ伝票ジョブを投入する（本経路）。ガード構造は PassPRNT 版と同じ
// （printedAt の先行記録・autoPrintAttempted・sessionStorage）。
// jobId は注文IDと印刷回数から決定的に作り、再送・二重タップでも同じジョブとして扱う。
async function launchPrintCloud(kind, o, isAuto) {
  const coll = kind === "dinein" ? "dineInOrders" : "takeoutOrders";
  const skey = `cloudprnt-launched:${kind}:${o.id}`;
  if (isAuto) {
    if (o.printedAt || autoPrintAttempted.has(o.id)) return false;
    try { if (sessionStorage.getItem(skey)) return false; } catch (e) {}
  }
  autoPrintAttempted.add(o.id);
  try { sessionStorage.setItem(skey, "1"); } catch (e) {}
  const jobId = `${kind}-${o.id}-${(o.printCount || 0) + 1}`;
  try {
    // PassPRNT 版と同じく「出す前に」フラグを記録する。cloudJobId も一緒に残し、
    // ページを開き直しても状態確認を再開できるようにする。
    await updateDoc(doc(db, coll, o.id), {
      printedAt: serverTimestamp(), printStatus: "sent",
      printCount: (o.printCount || 0) + 1, cloudJobId: jobId,
    });
  } catch (e) {
    console.error("印刷フラグの記録に失敗", e);
    if (isAuto) return false; // フラグが書けないまま出すとループしかねないので自動は中止（手動ボタンで出せる）
  }
  let submitted = false;
  try {
    const res = await fetch(CLOUDPRNT_BASE_URL + "/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId, textB64: encodeSjisBase64(buildTicketText(kind, o)) }),
    });
    if (!res.ok) throw new Error("submit failed: " + res.status);
    submitted = true;
  } catch (e) {
    console.error("CloudPRNT へのジョブ投入に失敗", e);
    // 応答が途中で切れただけで Worker には届いている可能性があるため、状態確認で
    // キューに入っている（または完了済み）ことが分かれば投入できたものとして扱う。
    // 入っていないことが確かめられた場合だけ失敗にする（二重印刷防止のため、
    // PassPRNT への自動フォールバックはしない。再印刷は手動ボタンから行う）。
    try {
      const res = await fetch(`${CLOUDPRNT_BASE_URL}/status?job=${encodeURIComponent(jobId)}`);
      if (res.ok) {
        const st = await res.json();
        if (st.state === "queued" || st.state === "done") submitted = true;
      }
    } catch (e2) { /* 状態確認も届かない場合は失敗として扱う */ }
  }
  if (!submitted) {
    await updateDoc(doc(db, coll, o.id), { printStatus: "failed" }).catch(() => {});
    printMsgOk = false;
    printMsg = "⚠ 伝票データを送れませんでした。注文カードの「伝票を再印刷」ボタンで出し直せます。";
    showPrintMsg();
    return false;
  }
  watchCloudJob(kind, o.id, jobId);
  return true;
}

// 印刷の発火点はすべてこのディスパッチャを通す（経路は printRoute() で切り替え）。
function launchPrint(kind, o, isAuto) {
  return printRoute() === "cloud" ? launchPrintCloud(kind, o, isAuto)
                                  : launchPrintPassPrnt(kind, o, isAuto);
}

// ==== ARRIVAL-PRINT-LOGIC-BEGIN ====
// 到着時自動印刷の対象判定（純粋関数）。テイクアウト・冷凍は、実効受け取り日
// （confirmedDate があればそれ、なければ pickupDate）が JST の今日より後なら、
// 確定を待たず注文が入った時点で印刷する。当日受け取りは対象外（当日は時刻の
// 調整が入るため、従来どおり確定した瞬間に印刷する）。冷凍は受け取りが常に
// 翌々日以降なので、この日付ルールで常に到着時印刷になる。
// 日付キーは YYYY-MM-DD 形式なので、文字列比較で前後を判定できる。
function printsOnArrival(o, todayStr) {
  if (!o || !todayStr) return false;
  const date = o.confirmedDate || o.pickupDate || "";
  return !!date && date > todayStr;
}
// ==== ARRIVAL-PRINT-LOGIC-END ====

// ==== SEAT-GATE-LOGIC-BEGIN ====
// 席の開始ゲート（2026-11-28 本人決定）: 店内注文は、厨房が「席の受付」を開けている間だけ
// 受け付ける。席セッションは Firestore の seatSessions/{席ID} =
// { open, gen, openedAt, lastClosedGen }。gen は席を開けるたびに増える「来店回」の番号で、
// お客様の注文・呼び出しには注文時点の gen が記録される。
// 開けてから3時間を超えたセッションは、閉じ忘れ対策として無効（閉じている）扱いにする。
// ※ js/customer.js にも同じ判定（TTL・開局判定）がある。両者は必ず一致させること。
const SEAT_SESSION_TTL_MS = 3 * 60 * 60 * 1000; // 3時間
function seatOpenedMs(sess) {
  if (!sess || sess.openedAt == null) return null;
  if (typeof sess.openedAt.toMillis === "function") return sess.openedAt.toMillis();
  const n = Number(sess.openedAt);
  return Number.isFinite(n) ? n : null;
}
function seatSessionOpen(sess, nowMs) {
  if (!sess || sess.open !== true) return false;
  const opened = seatOpenedMs(sess);
  if (opened == null) return true; // openedAt がまだ確定していない（開けた直後）は開いている扱い
  return nowMs - opened <= SEAT_SESSION_TTL_MS;
}
// 注文／呼び出しの gen が正規の来店回のものか: 現在開いている来店回と一致するか、
// 会計で閉じた直後の来店回（lastClosedGen）と一致すれば正規として扱う
// （閉じた直後に遅れて届いた注文も拾うため）。
function seatGateAccepts(orderGen, sess, nowMs) {
  if (typeof orderGen !== "number" || !sess) return false;
  if (seatSessionOpen(sess, nowMs) && sess.gen === orderGen) return true;
  if (typeof sess.lastClosedGen === "number" && sess.lastClosedGen === orderGen) return true;
  return false;
}
// ==== SEAT-GATE-LOGIC-END ====

// 席セッションの状態（seatSessions のスナップショット）とゲート稼働フラグ。
// seatGateReady が false の間（Firestore ルールへの seatSessions 追加が未配備で
// 読み込めていない間）は、ゲートを効かせず従来どおり全件を受け付ける・印刷する。
let seatSessions = {}; // 席ID -> セッションデータ
let seatGateReady = false;
// ゲート判定の入口: ゲート未稼働の間は常に true（従来動作）。
function seatGateOkFor(seatId, gen) {
  if (!seatGateReady) return true;
  return seatGateAccepts(gen, seatSessions[seatId], Date.now());
}

// ---------- 席パネル（席の開始ゲート） ----------
// 厨房画面上部の席チップ。タップで受付の開始／終了を切り替える。
// 開始すると gen が+1され、終了すると閉じた gen が lastClosedGen に残る。
function renderSeatPanel() {
  const box = $("seat-chips");
  if (!box) return;
  const now = Date.now();
  box.innerHTML = SEATS.map(s => {
    const sess = seatSessions[s.id];
    const open = seatGateReady && seatSessionOpen(sess, now);
    const expired = seatGateReady && !!sess && sess.open === true && !seatSessionOpen(sess, now);
    const state = open ? "受付中" : expired ? "期限切れ" : "受付なし";
    return `<button type="button" class="seat-chip ${open ? "open" : ""}" data-seat-toggle="${s.id}">${esc(s.label)}<span class="seat-state">${state}</span></button>`;
  }).join("");
  box.querySelectorAll("[data-seat-toggle]").forEach(b =>
    b.addEventListener("click", () => toggleSeat(b.dataset.seatToggle)));
  const note = $("seat-panel-note");
  if (note) {
    note.textContent = seatGateReady
      ? "席をタップすると店内注文の受付を開始／終了します。受付していない席からは注文できず、伝票も出ません。会計が済んだら席を閉じてください（開けてから3時間で自動的に無効になります）。"
      : "⚠ 席ゲートの状態を取得できていません。Firestore ルールに seatSessions の許可追加が必要です。それまでは従来どおり全席の注文を受け付けます。";
  }
}
// 席セッションを開ける／閉じる書き込み本体（個別タップと一括操作で共用する）。
// 開ける: gen を+1して openedAt を打つ。閉じる: 閉じた gen を lastClosedGen に残す。
async function openSeatSession(seatId, sess) {
  const nextGen = (sess && typeof sess.gen === "number" ? sess.gen : 0) + 1;
  await setDoc(doc(db, "seatSessions", seatId),
    { open: true, gen: nextGen, openedAt: serverTimestamp() }, { merge: true });
}
async function closeSeatSession(seatId, sess) {
  await setDoc(doc(db, "seatSessions", seatId),
    { open: false, lastClosedGen: sess && typeof sess.gen === "number" ? sess.gen : null }, { merge: true });
}
async function toggleSeat(seatId) {
  const sess = seatSessions[seatId] || null;
  const isOpen = seatSessionOpen(sess, Date.now());
  try {
    if (isOpen) {
      if (!confirm(`${seatLabel(seatId)}の受付を終了しますか？\nこの席からは注文できなくなります。会計が済んでから閉じてください。`)) return;
      await closeSeatSession(seatId, sess);
    } else {
      await openSeatSession(seatId, sess);
    }
  } catch (e) {
    console.error("席セッションの切り替えに失敗", e);
    alert("席の受付状態の変更に失敗しました。通信環境をご確認のうえ、もう一度お試しください。");
  }
}
// 全席一括で受付を開始する。既に受付中の席はそのまま（書き込まない）。書き込みは1席ずつ順番に行う。
async function openAllSeats() {
  try {
    for (const s of SEATS) {
      const sess = seatSessions[s.id] || null;
      if (seatSessionOpen(sess, Date.now())) continue;
      await openSeatSession(s.id, sess);
    }
  } catch (e) {
    console.error("全席の受付開始に失敗", e);
    alert("全席の受付開始に失敗しました。通信環境をご確認のうえ、もう一度お試しください。");
  }
}
// 全席一括で受付を終了する。確認は最初に1回だけ。受付中ではない席はそのまま（書き込まない）。
async function closeAllSeats() {
  if (!confirm("全席の受付を終了しますか？")) return;
  try {
    for (const s of SEATS) {
      const sess = seatSessions[s.id] || null;
      if (!seatSessionOpen(sess, Date.now())) continue;
      await closeSeatSession(s.id, sess);
    }
  } catch (e) {
    console.error("全席の受付終了に失敗", e);
    alert("全席の受付終了に失敗しました。通信環境をご確認のうえ、もう一度お試しください。");
  }
}
$("seat-open-all").addEventListener("click", openAllSeats);
$("seat-close-all").addEventListener("click", closeAllSeats);
renderSeatPanel();

// ==== AUTO-ACCEPT-LOGIC-BEGIN ====
// 事前予約の自動受付の対象判定（純粋関数）。受け取りが翌日以降のテイクアウト・冷凍は、
// 厨房が受付ボタンを押さなくても、注文が入った時点で自動的に受付（確定）にする
// （本人の決定 2026-11-28）。対象集合は到着時自動印刷（printsOnArrival）と同一にし、
// 印刷と受付が同じ注文に揃うようにする。当日受け取りは対象外（従来どおり手動確定）。
function autoAcceptOnArrival(o, todayStr) {
  return !!o && o.status === "pending" && printsOnArrival(o, todayStr);
}
// ==== AUTO-ACCEPT-LOGIC-END ====

// 店内注文の自動印刷：未印刷の確認待ちを来た順に試みる。
// CloudPRNT は画面遷移がないので全件まとめて投入し、Worker 側の FIFO に任せる。
// PassPRNT は戻るたびにページが再読み込みされるため、先頭の1件だけを対象にする。
function maybeAutoPrintDinein() {
  const targets = dineinOrders
    // 席の開始ゲート: ゲート稼働中は、来店回（gen）が一致する注文だけ自動印刷する。
    // 一致しない注文は印刷せず、カードに警告を出して店主の判断（却下／手動印刷）に委ねる。
    .filter(o => o.status === "pending" && !o.printedAt && seatGateOkFor(o.seat, o.gen))
    .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
  if (printRoute() === "cloud") targets.forEach(o => launchPrintCloud("dinein", o, true));
  else if (targets[0]) launchPrintPassPrnt("dinein", targets[0], true);
}

// テイクアウト・冷凍の到着時自動印刷：受け取りが翌日以降の注文は、確定を待たず
// 入った時点で伝票を出す（店内と同じ扱い）。当日受け取りは対象外（確定時に印刷）。
// 厨房ページを開いたときに初めて目にする未印刷の該当注文もここで拾う（店内と同じ挙動）。
// 経路別の投入方針も店内にそろえる（CloudPRNT は全件、PassPRNT は先頭1件）。
function maybeAutoPrintTakeout() {
  const tk = todayKey();
  const targets = orders
    .filter(o => (o.status === "pending" || o.status === "confirmed") && !o.printedAt && printsOnArrival(o, tk))
    .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
  if (printRoute() === "cloud") targets.forEach(o => launchPrintCloud("takeout", o, true));
  else if (targets[0]) launchPrintPassPrnt("takeout", targets[0], true);
}

// 受付（確定）処理の本体。厨房の「受付」ボタンと、事前予約の自動受付の両方から呼ぶ。
// frozenDate: 冷凍の日付変更（受付ボタンのセレクト値）。省略時は希望日（pickupDate）のまま確定する。
// 確定した瞬間の印刷もここで行う（到着時に印刷済みなら printedAt / 試行ガードで再印刷しない）。
async function acceptOrder(o, frozenDate) {
  const upd = {
    status: "confirmed", confirmedPickup: toHHMM(proposedTime(o)), confirmedAt: serverTimestamp(),
  };
  if (o.kind === "frozen") {
    const newDate = frozenDate || o.pickupDate;
    upd.pickupDate = newDate;
    upd.confirmedDate = newDate;
  }
  await updateDoc(doc(db, "takeoutOrders", o.id), upd);
  if (o.kind !== "frozen") {
    const oldDate = o.confirmedDate || o.pickupDate;
    const oldTime = o.confirmedPickup || o.requestedPickup;
    const newDate = upd.pickupDate || oldDate;
    if (oldDate !== newDate || oldTime !== upd.confirmedPickup) {
      await freeSlot(o);
      await takeSlot(o, newDate, upd.confirmedPickup);
    }
  }
  // 確定した瞬間に伝票を印刷する（当日受け取り分と、到着時印刷が未実施だった場合の再試行。
  // 翌日以降の受け取りは到着時に印刷済みのことが多く、その場合は printedAt ガードで再印刷しない。
  // 伝票には確定時刻を使う）
  if (!o.printedAt) {
    const confirmedOrder = { ...o, ...upd, pickupDate: upd.pickupDate || o.pickupDate };
    launchPrint("takeout", confirmedOrder, true);
  }
}

// 事前予約の自動受付：受け取りが翌日以降で確認待ちの注文を、注文が入った時点で
// 自動的に受付（確定）にする。厨房ページを開いたときに初めて目にする分もここで拾う
// （到着時自動印刷と同じ発火点）。二重実行防止は、status が confirmed になれば
// 対象外になるのが本筋で、更新が反映されるまでの間は autoAcceptAttempted で抑える。
// 失敗した注文はガードを外し、次のスナップショットで再試行できるようにする。
function maybeAutoAcceptTakeout() {
  const tk = todayKey();
  const targets = orders
    .filter(o => autoAcceptOnArrival(o, tk) && !autoAcceptAttempted.has(o.id))
    .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
  for (const o of targets) {
    autoAcceptAttempted.add(o.id);
    acceptOrder(o, null).catch(e => {
      console.error("事前予約の自動受付に失敗", e);
      autoAcceptAttempted.delete(o.id);
    });
  }
}

// 店内注文の自動受付：店内注文は入った瞬間に伝票が出て厨房が作り始めるため、
// 確認待ちのままではお客様の画面（お店の確認待ちです）と実態がずれる。到着時に
// 自動で受付（accepted）にする（本人の決定 2026-11-30）。
// 対象は到着時自動印刷とそろえ、確認待ち＋席の開始ゲート一致の注文だけにする。
// ゲート不一致の注文は自動受付せず、店主の判断（却下／手動受付）に委ねる。
// 印刷との順序：この関数は maybeAutoPrintDinein の後に呼ばれる。到着時印刷の
// 試行済み（printedAt 記録済み、または自動印刷を試みた）注文だけを対象にすることで、
// PassPRNT 経路で先頭1件ずつ印刷される場合も、未印刷の注文が受付だけ先行しない。
// 二重実行防止・失敗時の再試行は事前予約の自動受付と同じ形にする。
function maybeAutoAcceptDinein() {
  const targets = dineinOrders
    .filter(o => o.status === "pending" && seatGateOkFor(o.seat, o.gen)
      && (o.printedAt || autoPrintAttempted.has(o.id))
      && !autoAcceptDineinAttempted.has(o.id))
    .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
  for (const o of targets) {
    autoAcceptDineinAttempted.add(o.id);
    updateDoc(doc(db, "dineInOrders", o.id), { status: "accepted", acceptedAt: serverTimestamp() })
      .catch(e => {
        console.error("店内注文の自動受付に失敗", e);
        autoAcceptDineinAttempted.delete(o.id);
      });
  }
}

// カード内の印刷まわり（失敗警告／店内の大きな印刷ボタン／再印刷ボタン）
function printBlockHtml(kind, o) {
  const warn = o.printStatus === "failed" ? `<div class="print-warn">⚠ 印刷できていません</div>` : "";
  const big = kind === "dinein" && o.status === "pending" && !o.printedAt
    ? `<div class="act-row"><button class="print-flash-btn" data-print="${kind}|${o.id}">🖨 伝票を印刷</button></div>` : "";
  const re = `<div class="act-row"><button class="btn ghost" data-print="${kind}|${o.id}">${o.printedAt ? "伝票を再印刷" : "伝票を印刷"}</button></div>`;
  return warn + big + re;
}
function bindPrintButtons() {
  document.querySelectorAll("[data-print]").forEach(b => b.addEventListener("click", async () => {
    const [kind, id] = b.dataset.print.split("|");
    const o = (kind === "dinein" ? dineinOrders : orders).find(x => x.id === id);
    if (!o) return;
    b.disabled = true;
    await launchPrint(kind, o, false);
  }));
}

function openKitchen() {
  if (kitchenOpen) return;
  kitchenOpen = true;
  $("pin-gate").classList.add("hidden");
  $("kitchen-main").classList.remove("hidden");
  updateSoundUi();
  ensureRearm();
  startListeners();
  handlePrintReturn();
}

// ---------- 受け取り枠（daySlots）の保守 ----------
// 焼きピザの「1枠1注文」は日次サマリ daySlots/{日付}.taken{時刻: 注文番号} で管理する。
// お客様側が注文時に枠を取り、厨房側は確定時刻の変更・お渡し済み・来店なし・取り消しで枠を動かす/空ける。
async function freeSlot(o) {
  if (!o || o.kind === "frozen") return;
  const date = o.confirmedDate || o.pickupDate;
  const time = o.confirmedPickup || o.requestedPickup;
  if (!date || !time) return;
  try { await updateDoc(doc(db, "daySlots", date), { [`taken.${time}`]: deleteField() }); }
  catch (e) { console.error("枠の解放に失敗", e); }
}
async function takeSlot(o, date, time) {
  if (!o || o.kind === "frozen" || !date || !time) return;
  try { await setDoc(doc(db, "daySlots", date), { taken: { [time]: o.orderNo } }, { merge: true }); }
  catch (e) { console.error("枠の確保に失敗", e); }
}

// ---------- 本日のテイクアウト受付停止 ----------
// 対象は「今日受け取りのテイクアウト」だけ。店内注文・明日以降の予約・冷凍予約は止めない。
// フラグは daySlots/{今日} に merge で書く（taken マップは消さない）。厨房の全端末で状態を共有する。
function watchTodayStop() {
  if (stopUnsub) { stopUnsub(); stopUnsub = null; }
  stopDateKey = todayKey();
  stopUnsub = onSnapshot(doc(db, "daySlots", stopDateKey), snap => {
    todayTakeoutStopped = !!(snap.exists() && snap.data().takeoutStopped);
    renderStopControl();
  }, e => console.error("受付停止状態の購読に失敗", e));
}
function renderStopControl() {
  const banner = $("stop-banner");
  const btn = $("stop-btn");
  if (!banner || !btn) return;
  banner.classList.toggle("hidden", !todayTakeoutStopped);
  btn.textContent = todayTakeoutStopped ? "本日のテイクアウト受付を再開する" : "本日のテイクアウト受付を止める";
  btn.classList.toggle("stopped", todayTakeoutStopped);
  // 管理タブのラベルにも停止中を出す（管理ビューを開いていなくても分かるように）。
  const adminTab = $("view-tab-admin");
  if (adminTab) {
    adminTab.textContent = todayTakeoutStopped ? "⚙ 管理（受付停止中）" : "⚙ 管理";
    adminTab.classList.toggle("stopped", todayTakeoutStopped);
  }
}
async function setTakeoutStopped(stop) {
  if (stop && !confirm("本日のテイクアウト受付を止めますか？\n今日の受け取りのご注文ができなくなります（明日以降のご予約・店内注文・冷凍予約は通常通りです）。\n明日になると自動で通常受付に戻ります。")) return;
  const btn = $("stop-btn");
  if (btn) btn.disabled = true;
  try {
    if (stop) {
      await setDoc(doc(db, "daySlots", todayKey()),
        { takeoutStopped: true, takeoutStoppedAt: serverTimestamp() }, { merge: true });
    } else {
      await setDoc(doc(db, "daySlots", todayKey()),
        { takeoutStopped: false, takeoutStoppedAt: deleteField() }, { merge: true });
    }
  } catch (e) {
    console.error("受付停止状態の変更に失敗", e);
    alert("受付状態の変更に失敗しました。通信環境をご確認のうえ、もう一度お試しください。");
  } finally {
    if (btn) btn.disabled = false;
    renderStopControl(); // スナップショットでも更新されるが、失敗時表示の巻き戻しも兼ねる
  }
}
$("stop-btn").addEventListener("click", () => setTakeoutStopped(!todayTakeoutStopped));

// ---------- 画面のビュー切替（📋 注文／⚙ 管理） ----------
// 受付停止・印刷経路・注文集計は「管理」ビューに集約し、通常は「注文」ビューだけを表示して、
// 新しい注文が画面の上の方に出るようにする。切替は表示の hidden 切替のみで、状態は保持する
// （再読込すると「注文」ビューに戻る）。席パネル・サマリー・各種バナーは両ビュー共通で常時表示。
function setKitchenView(view) {
  const isAdmin = view === "admin";
  $("view-orders").classList.toggle("hidden", isAdmin);
  $("view-admin").classList.toggle("hidden", !isAdmin);
  $("view-tab-orders").classList.toggle("active", !isAdmin);
  $("view-tab-admin").classList.toggle("active", isAdmin);
}
$("view-tab-orders").addEventListener("click", () => setKitchenView("orders"));
$("view-tab-admin").addEventListener("click", () => setKitchenView("admin"));

// ---------- 商品管理（売り切れ・非表示・並び替え） ----------
// 状態は Firestore の menuState/current（単一ドキュメント）に置き、お客様画面が
// 読み込み時に1回取得して静的メニューへ重ねる（共有ロジックは js/menu-state.js）。
// 厨房は onSnapshot で購読し、操作のたびにドキュメント全体を保存し直す。
// 保存に失敗したら、最後に保存できた状態へ画面を巻き戻す。
// ルール未配備などで購読できない間は msReady が false のままになり、パネルに警告を出す
// （お客様画面は状態が無いものとして通常表示を続けるので、注文には影響しない）。
let msState = null;      // 現在の状態（正規化済み）。購読前・購読失敗時は null
let msSaved = null;      // 最後に保存できた状態（失敗時の巻き戻し先）
let msReady = false;     // 購読で状態が読めたか
let msMenu = "takeout";  // "takeout" | "dinein" | "frozen"
let msCat = null;        // 選択中のカテゴリID

function msCategories() {
  if (msMenu === "frozen") return FROZEN_CATEGORIES;
  // お客様側のタブ条件に合わせる（テイクアウトでは店内限定カテゴリを、店内ではテイクアウト専用カテゴリを出さない）
  return CATEGORIES.filter(c => !c.hidden
    && (msMenu === "dinein" || !c.dineInOnly)
    && (msMenu === "takeout" || !c.takeoutOnly));
}
// 厨房で扱う素の商品リスト（モード別フィルタまで。日付・早割ゲートはお客様側の文脈なので掛けない）
function msBaseItems() {
  const base = msMenu === "frozen" ? frozenItemsForCategory(msCat) : itemsForCategory(msCat);
  return base.filter(m => !m.hidden
    && (msMenu === "frozen" || msMenu === "dinein" || !m.dineInOnly)
    && (msMenu === "frozen" || msMenu === "takeout" || !m.takeoutOnly));
}
// お客様に見えている現在の実効順。お客様側 renderGrid と同じ重ね方にする：
// 素の並び → テイクアウトのサイド先頭固定 → 並び順の上書き（あれば）。
// 非表示の商品も厨房では見える必要があるため、ここでは除外しない。
function msEffectiveItems() {
  let items = msBaseItems();
  const key = orderKeyFor(msMenu, msCat);
  if (msMenu === "takeout" && msCat === "side") items = orderTakeoutSide(items);
  if (hasOrderOverride(msState, key)) items = applyOrderOverride(items, msState.order[key]);
  return items;
}
function msSaveMsg(text, fail) {
  const el = $("ms-save-state");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("fail", !!fail);
}
function renderMenuStatePanel() {
  const listEl = $("ms-list");
  if (!listEl) return;
  const cats = msCategories();
  if (!cats.some(c => c.id === msCat)) msCat = cats.length ? cats[0].id : null;
  const catSel = $("ms-cat-sel");
  if (catSel) {
    catSel.innerHTML = cats.map(c => `<option value="${c.id}" ${c.id === msCat ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  }
  if (!msReady || !msState) {
    listEl.innerHTML = `<p class="note" style="margin:0;">⚠ 商品管理の状態を読み込めていません。Firestore ルールに menuState の許可追加が必要です。それまではお客様の画面は通常表示のままです。</p>`;
    return;
  }
  const items = msEffectiveItems();
  if (!items.length) {
    listEl.innerHTML = `<p class="note" style="margin:0;">このカテゴリに商品はありません。</p>`;
    return;
  }
  listEl.innerHTML = items.map((m, i) => {
    const st = isStateHidden(msState, m.id) ? "hidden" : isStateSoldOut(msState, m.id) ? "soldout" : "normal";
    return `<div class="ms-row ${st === "hidden" ? "is-hidden" : st === "soldout" ? "is-soldout" : ""}">
      <div class="ms-name">${esc(m.name)}<span class="ms-price">${yen(m.price)}</span></div>
      <div class="ms-states">
        <button type="button" data-ms-state="normal" data-ms-id="${m.id}" class="${st === "normal" ? "active" : ""}">通常</button>
        <button type="button" data-ms-state="soldout" data-ms-id="${m.id}" class="${st === "soldout" ? "active" : ""}">売り切れ</button>
        <button type="button" data-ms-state="hidden" data-ms-id="${m.id}" class="${st === "hidden" ? "active" : ""}">非表示</button>
      </div>
      <div class="ms-move">
        <button type="button" data-ms-move="-1" data-ms-id="${m.id}" ${i === 0 ? "disabled" : ""}>↑</button>
        <button type="button" data-ms-move="1" data-ms-id="${m.id}" ${i === items.length - 1 ? "disabled" : ""}>↓</button>
      </div>
    </div>`;
  }).join("");
  listEl.querySelectorAll("[data-ms-state]").forEach(b =>
    b.addEventListener("click", () => setItemState(b.dataset.msId, b.dataset.msState)));
  listEl.querySelectorAll("[data-ms-move]").forEach(b =>
    b.addEventListener("click", () => moveItem(b.dataset.msId, Number(b.dataset.msMove))));
}
async function saveMenuState(next) {
  msSaveMsg("保存中…", false);
  try {
    await setDoc(doc(db, MENU_STATE_COLLECTION, MENU_STATE_DOC_ID),
      { ...serializeMenuState(next), updatedAt: serverTimestamp() });
    msState = next; msSaved = next;
    msSaveMsg("保存しました", false);
  } catch (e) {
    console.error("商品管理の保存に失敗", e);
    msState = msSaved; // 失敗したら最後に保存できた状態へ巻き戻す
    msSaveMsg("保存に失敗しました（元に戻しました）", true);
  }
  renderMenuStatePanel();
}
function setItemState(id, st) {
  if (!msState) return;
  const next = { items: { ...msState.items }, order: { ...msState.order } };
  if (st === "normal") delete next.items[id];
  else next.items[id] = { soldOut: st === "soldout", hidden: st === "hidden" };
  msState = next; // 先に画面へ反映し、保存の成否で確定／巻き戻しする
  renderMenuStatePanel();
  saveMenuState(next);
}
function moveItem(id, dir) {
  if (!msState) return;
  const ids = msEffectiveItems().map(m => m.id);
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  const key = orderKeyFor(msMenu, msCat);
  const next = { items: { ...msState.items }, order: { ...msState.order, [key]: ids } };
  msState = next;
  renderMenuStatePanel();
  saveMenuState(next);
}
const msMenuSel = $("ms-menu-sel");
if (msMenuSel) msMenuSel.addEventListener("change", () => { msMenu = msMenuSel.value; msCat = null; renderMenuStatePanel(); });
const msCatSel = $("ms-cat-sel");
if (msCatSel) msCatSel.addEventListener("change", () => { msCat = msCatSel.value; renderMenuStatePanel(); });
renderMenuStatePanel();

// ---------- 伝票印刷の経路切替（この端末の localStorage に保存） ----------
function renderPrintRoute() {
  const btn = $("print-route-btn");
  const state = $("print-route-state");
  if (!btn || !state) return;
  const cloud = printRoute() === "cloud";
  state.textContent = cloud ? "クラウド印刷（画面切り替えなし）" : "PassPRNT（アプリ経由）";
  btn.textContent = cloud ? "PassPRNTに切り替える" : "クラウド印刷に切り替える";
}
const printRouteBtn = $("print-route-btn");
if (printRouteBtn) printRouteBtn.addEventListener("click", () => {
  try { localStorage.setItem(PRINT_ROUTE_KEY, printRoute() === "cloud" ? "pass" : "cloud"); } catch (e) {}
  renderPrintRoute();
});
renderPrintRoute();

function startListeners() {
  // テスト段階では全件購読し、表示は「昨日以降の受け取り分」に絞る（件数は少ない前提）
  onSnapshot(collection(db, "takeoutOrders"), snap => {
    orders = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    // 新着（未受付）の検知
    const pendingIds = new Set(orders.filter(o => o.status === "pending").map(o => o.id));
    if (started) {
      for (const id of pendingIds) if (!knownPending.has(id)) playSound();
    }
    knownPending = pendingIds;
    started = true;
    render();
    maybeAutoPrintTakeout(); // 翌日以降の受け取りは、確定を待たず入った時点で伝票を出す
    maybeAutoAcceptTakeout(); // 翌日以降の受け取りは、受付ボタンを押さなくても入った時点で自動受付する
  });
  onSnapshot(collection(db, "dineInOrders"), snap => {
    dineinOrders = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const pendingIds = new Set(dineinOrders.filter(o => o.status === "pending").map(o => o.id));
    if (startedDinein) {
      for (const id of pendingIds) if (!knownDineinPending.has(id)) playSound();
    }
    knownDineinPending = pendingIds;
    startedDinein = true;
    render();
    maybeAutoPrintDinein(); // 店内注文は入った瞬間に伝票を出す
    maybeAutoAcceptDinein(); // 店内注文は伝票と同時に自動受付する（印刷試行済みのものだけ）
  });
  onSnapshot(collection(db, "seatSessions"), snap => {
    seatSessions = {};
    snap.docs.forEach(d => { seatSessions[d.id] = d.data(); });
    seatGateReady = true;
    renderSeatPanel();
    render(); // 注文カードのゲート警告表示を最新の席状態で描き直す
    renderCalls();
  }, e => {
    // ルール未配備などで読み込めない間はゲートを効かせない（従来動作にフォールバック）
    console.error("席セッションの購読に失敗", e);
    seatGateReady = false;
    renderSeatPanel();
  });
  // 商品管理の状態（menuState/current）を購読する。ルール未配備などで読めない場合は
  // msReady が false のままになり、パネルに警告を出す（お客様画面は通常表示を続ける）
  onSnapshot(doc(db, MENU_STATE_COLLECTION, MENU_STATE_DOC_ID), snap => {
    msState = snap.exists() ? normalizeMenuState(snap.data()) : { items: {}, order: {} };
    if (!msState) msState = { items: {}, order: {} };
    msSaved = msState;
    msReady = true;
    renderMenuStatePanel();
  }, e => {
    console.error("商品管理の購読に失敗", e);
    msReady = false;
    renderMenuStatePanel();
  });
  onSnapshot(query(collection(db, "calls"), where("status", "==", "open")), snap => {
    calls = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
    const ids = new Set(calls.map(c => c.id));
    if (startedCalls) {
      // 席の開始ゲート: 来店回が一致しない呼び出しは音を鳴らさず、警告として表示する
      for (const c of calls) if (!knownCalls.has(c.id) && seatGateOkFor(c.seat, c.gen)) playCallSound(c.purpose, c.custom);
    }
    knownCalls = ids;
    startedCalls = true;
    renderCalls();
  });
  onSnapshot(collection(db, "blockedPhones"), snap => {
    blocked = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderBlocked();
  });
  watchTodayStop();
  // カウントダウン更新＋日付が変わったら停止フラグの購読先（その日の daySlots）を張り替える
  setInterval(() => { render(); renderSeatPanel(); if (todayKey() !== stopDateKey) watchTodayStop(); }, 30000);
  // 未受付がある間は繰り返し知らせる。両方あるときは「呼び出しの声 → 注文の声」の順でキューに入れる
  setInterval(() => {
    const firstCall = calls.find(c => seatGateOkFor(c.seat, c.gen)); // ゲート不一致の呼び出しは繰り返し通知でも鳴らさない
    if (firstCall) playCallSound(firstCall.purpose, firstCall.custom); // 一番長く待っている呼び出しの用件で知らせる
    if (orders.some(o => o.status === "pending" && isVisible(o)) ||
        dineinOrders.some(o => o.status === "pending")) playSound();
  }, 4000);
}

// Firestore Timestamp → ミリ秒（未確定なら大きい値にして後ろに並べる）
function tsMillis(ts) { return ts && ts.toMillis ? ts.toMillis() : Number.MAX_SAFE_INTEGER; }
// 統合表示のソートキー（JSTの日付+時刻文字列）
function tsSortKey(ts) {
  if (!ts || !ts.toDate) return "9999-99-99 99:99";
  const parts = {};
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  for (const p of fmt.formatToParts(ts.toDate())) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day} ${String(+parts.hour % 24).padStart(2, "0")}:${parts.minute}`;
}

// 表示対象：受け取り日が昨日以降（過ぎた未完了も見落とさない）
function isVisible(o) {
  const y = new Date(Date.now() - 24 * 3600 * 1000);
  return true; // テスト段階は全件表示（完了は畳む）。件数が増えたら pickupDate で絞ること。
}
function activeOrders() {
  return orders.filter(o => o.status === "pending" || o.status === "confirmed")
    .sort((a, b) => (a.pickupDate + (a.confirmedPickup || a.requestedPickup))
      .localeCompare(b.pickupDate + (b.confirmedPickup || b.requestedPickup)));
}
function finishedOrders() {
  return orders.filter(o => o.status === "done" || o.status === "noshow" || o.status === "cancelled")
    .sort((a, b) => (b.pickupDate + b.requestedPickup).localeCompare(a.pickupDate + a.requestedPickup));
}
function doneCountFor(phone, excludeId) {
  return orders.filter(o => o.phone === phone && o.status === "done" && o.id !== excludeId).length;
}
function regularBadge(o) {
  const past = doneCountFor(o.phone, o.id);
  if (past === 0) return `<span class="badge first">初めての方</span>`;
  if (past >= 3) return `<span class="badge regular">⭐常連さん</span>`;
  return `<span class="badge">ご注文${past + 1}回目</span>`;
}

// JST現在時刻（分）
function nowMinJST() {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "numeric", hour12: false });
  const parts = {};
  for (const p of fmt.formatToParts(new Date())) parts[p.type] = p.value;
  return (+parts.hour % 24) * 60 + (+parts.minute);
}
function ceil5Now() { return Math.ceil((nowMinJST() + 1) / 5) * 5; } // 現在時刻を5分切り上げ（最低でも次の5分）

function adjRange(o) {
  const isToday = o.pickupDate === todayKey();
  const low = isToday ? Math.max(11 * 60, ceil5Now()) : 11 * 60;
  const high = toMin(lastSlot(o.pickupDate));
  return { low, high };
}
function proposedTime(o) {
  const base = toMin(o.requestedPickup);
  // 時刻の調整は当日予約のみ。前日以前の予約は希望時刻のまま確定する。
  if (o.pickupDate !== todayKey()) return base;
  const { low, high } = adjRange(o);
  return Math.min(high, Math.max(low, base + (adj[o.id] || 0)));
}
// 同じ日・同じ時刻に既にある別の有効な注文（確認待ち・確定）を返す。なければ null。
// 厨房で当日の時刻を調整したときの重複警告に使う。
function slotConflict(o, hhmm) {
  if (o.kind === "frozen") return null; // 冷凍予約は枠を占有しない
  return orders.find(x => x.id !== o.id && x.kind !== "frozen" && x.pickupDate === o.pickupDate
    && (x.status === "pending" || x.status === "confirmed") && occupiedTime(x) === hhmm) || null;
}
function countdownText(o) {
  if (o.status !== "confirmed" || !o.confirmedPickup) return "";
  const target = toMin(o.confirmedPickup);
  let diff;
  if (o.pickupDate === todayKey()) diff = target - nowMinJST();
  else if (o.pickupDate > todayKey()) return `<span class="countdown">${formatDateJP(o.pickupDate)}の受け取り</span>`;
  else diff = -999;
  if (diff > 0) return `<span class="countdown">あと${diff}分で受け取り</span>`;
  return `<span class="countdown over">受け取り時刻を過ぎています</span>`;
}

function activeDinein() {
  return dineinOrders.filter(o => o.status === "pending" || o.status === "accepted")
    .sort((a, b) => tsMillis(a.createdAt) - tsMillis(b.createdAt));
}
function finishedDinein() {
  return dineinOrders.filter(o => o.status === "done" || o.status === "cancelled")
    .sort((a, b) => tsMillis(b.createdAt) - tsMillis(a.createdAt));
}
// 店内＋テイクアウトの統合表示リスト（タブで絞り込み）
// 未受付（pending）は常に先頭に固定し、来た順に並べる。受付済みは受け取り時刻順（店内は注文順）。
function displayActive() {
  const list = [];
  const push = (kind, o, key) => list.push({ kind, o, key, pend: o.status === "pending" ? 0 : 1, pkey: tsSortKey(o.createdAt) });
  if (tabFilter === "frozen") {
    for (const o of activeOrders().filter(o => o.kind === "frozen"))
      push("takeout", o, o.pickupDate + " " + (o.confirmedPickup || o.requestedPickup));
  } else if (tabFilter !== "dinein") {
    for (const o of activeOrders().filter(o => tabFilter !== "takeout" || o.kind !== "frozen"))
      push("takeout", o, o.pickupDate + " " + (o.confirmedPickup || o.requestedPickup));
  }
  if (tabFilter !== "takeout" && tabFilter !== "frozen")
    for (const o of activeDinein()) push("dinein", o, tsSortKey(o.createdAt));
  return list.sort((a, b) => (a.pend - b.pend) || (a.pend === 0 ? a.pkey.localeCompare(b.pkey) : a.key.localeCompare(b.key)));
}
function displayFinished() {
  const list = [];
  for (const o of finishedOrders()) list.push({ kind: "takeout", o, key: o.pickupDate + " " + o.requestedPickup });
  for (const o of finishedDinein()) list.push({ kind: "dinein", o, key: tsSortKey(o.createdAt) });
  return list.sort((a, b) => b.key.localeCompare(a.key));
}

function render() {
  const disp = displayActive();
  // サマリーは店内＋テイクアウト合算（タブの絞り込みには影響されない）
  const pend = orders.filter(o => o.status === "pending").length
             + dineinOrders.filter(o => o.status === "pending").length;
  const conf = orders.filter(o => o.status === "confirmed").length
             + dineinOrders.filter(o => o.status === "accepted").length;
  $("sum-pending").textContent = `未受付 ${pend}件`;
  $("sum-confirmed").textContent = `対応中 ${conf}件`;
  $("flash-banner").classList.toggle("hidden", pend === 0);
  $("flash-banner").textContent = `新しい注文 ${pend}件`;
  $("no-orders").classList.toggle("hidden", disp.length > 0);
  const main = $("kitchen-main");
  main.classList.remove("density-xl", "density-lg", "density-md", "density-sm");
  main.classList.add(disp.length <= 2 ? "density-xl" : disp.length <= 4 ? "density-lg" : disp.length <= 6 ? "density-md" : "density-sm");
  $("order-grid").innerHTML = disp.map(e => e.kind === "takeout" ? cardHtml(e.o) : dineinCardHtml(e.o)).join("");
  $("finished-list").innerHTML = displayFinished().map(e => e.kind === "takeout" ? cardHtml(e.o) : dineinCardHtml(e.o)).join("");
  bindCardButtons();
  bindDineinButtons();
  bindPrintButtons();
  renderStats();
  // CloudPRNT の結果待ち（printStatus=sent）の注文は、ページを開き直しても追跡を再開する
  if (printRoute() === "cloud") {
    for (const o of dineinOrders) if (o.printStatus === "sent" && o.cloudJobId) watchCloudJob("dinein", o.id, o.cloudJobId);
    for (const o of orders) if (o.printStatus === "sent" && o.cloudJobId) watchCloudJob("takeout", o.id, o.cloudJobId);
  }
}

// ==== 注文集計（純粋計算） STATS-LOGIC-BEGIN ====
// 追加の通信は一切せず、厨房が読み込み済みの注文データをメモリ上で数えるだけ。
// 日付はJSTの日付キー（YYYY-MM-DD）で判定する。
function statsJstKey(date) {
  if (!date) return "";
  const parts = {};
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  });
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}
// periods: [{label, test(key)->bool}]。orders=takeoutOrders、dineinOrders=店内注文。
function computeStats(takeoutList, dineinList, periods) {
  const blank = () => ({ n: 0, amt: 0 });
  const rows = periods.map(p => ({
    label: p.label, test: p.test,
    takeout: blank(), frozen: blank(), dinein: blank(), total: blank(),
    early: 0, noshow: 0, cancelled: 0,
  }));
  const add = (row, cat, o) => {
    if (o.status === "cancelled") { if (cat !== "dinein") row.cancelled++; return; }
    row[cat].n++; row.total.n++;
    if (o.status === "done") {
      const t = Number(o.total) || 0;
      row[cat].amt += t; row.total.amt += t;
    }
    if (cat !== "dinein") {
      if (o.status === "noshow") row.noshow++;
      if ((o.items || []).some(i => String(i.name || "").includes("早割"))) row.early++;
    }
  };
  for (const o of takeoutList || []) {
    const key = o.confirmedDate || o.pickupDate || "";
    const cat = o.kind === "frozen" ? "frozen" : "takeout";
    for (const row of rows) if (row.test(key)) add(row, cat, o);
  }
  for (const o of dineinList || []) {
    const key = o.createdAt && o.createdAt.toDate ? statsJstKey(o.createdAt.toDate()) : "";
    for (const row of rows) if (row.test(key)) add(row, "dinein", o);
  }
  return rows.map(({ test, ...rest }) => rest);
}
// ==== STATS-LOGIC-END ====

function renderStats() {
  const body = $("stats-body");
  if (!body) return;
  const tk = todayKey();
  const mo = tk.slice(0, 7); // YYYY-MM
  const periods = [
    { label: "今日", test: k => k === tk },
    { label: "今月", test: k => !!k && k.startsWith(mo) },
    { label: "累計", test: () => true },
  ];
  const rows = computeStats(orders, dineinOrders, periods);
  const cell = c => `${c.n}件<span class="amt">${yen(c.amt)}</span>`;
  const trs = rows.map(r => `<tr><th class="rowh">${r.label}</th><td>${cell(r.takeout)}</td><td>${cell(r.frozen)}</td><td>${cell(r.dinein)}</td><td>${cell(r.total)}</td></tr>`).join("");
  const subs = rows.map(r => `${r.label}：早割 ${r.early}件・来店なし ${r.noshow}件・キャンセル ${r.cancelled}件`).join("<br>");
  body.innerHTML = `<table class="stats-table"><thead><tr><th></th><th>テイクアウト</th><th>冷凍</th><th>店内</th><th>合計</th></tr></thead><tbody>${trs}</tbody></table><div class="stats-sub">${subs}</div>`;
}

// ---------- 店内オーダーのカード ----------
function dineinCardHtml(o) {
  const isPending = o.status === "pending";
  const stLabel = o.status === "pending" ? "確認待ち" : o.status === "accepted" ? "受付済み" : o.status === "cancelled" ? "取り消し" : "提供済み";
  // 席の開始ゲート: 来店回（gen）が一致しない確認待ち注文は自動印刷せず、警告と却下ボタンを出す
  const gateNg = seatGateReady && isPending && !seatGateAccepts(o.gen, seatSessions[o.seat], Date.now());
  return `<div class="kcard ${isPending ? "pending" : ""}">
    <div>
      <div class="pdate"><span class="kind-chip">店内</span> ／ ${stLabel}</div>
      <div class="ptime">${esc(o.seatLabel || seatLabel(o.seat))}</div>
      <div style="font-weight:900;font-size:34px;letter-spacing:.05em;line-height:1.1;">注文番号 ${esc(orderCodeFromId(o.id))}</div>
    </div>
    <div>${itemsHtml(o)}</div>
    <div class="ktotal">合計 ${yen(o.total)}</div>
    ${gateNg ? `
    <div class="print-warn">⚠ 受付外の注文です（席が開いていない時間帯の注文の可能性があります）</div>
    <div class="act-row">
      <button class="btn ghost" data-dreject="${o.id}">却下する（取り消し）</button>
    </div>` : ""}
    ${printBlockHtml("dinein", o)}
    ${isPending ? `
    <div class="act-row">
      <button class="btn" data-daccept="${o.id}">受付する</button>
    </div>` : ""}
    ${o.status === "accepted" ? `
    <div class="act-row">
      <button class="btn" data-ddone="${o.id}">提供済みにする</button>
    </div>` : ""}
  </div>`;
}
function bindDineinButtons() {
  document.querySelectorAll("[data-daccept]").forEach(b => b.addEventListener("click", async () => {
    b.disabled = true;
    await updateDoc(doc(db, "dineInOrders", b.dataset.daccept), { status: "accepted", acceptedAt: serverTimestamp() });
  }));
  document.querySelectorAll("[data-ddone]").forEach(b => b.addEventListener("click", async () => {
    b.disabled = true;
    await updateDoc(doc(db, "dineInOrders", b.dataset.ddone), { status: "done", doneAt: serverTimestamp() });
  }));
  // 席の開始ゲートで弾いた注文の却下（取り消し）。完了リスト側に「取り消し」として残る
  document.querySelectorAll("[data-dreject]").forEach(b => b.addEventListener("click", async () => {
    if (!confirm("この注文を却下（取り消し）にしますか？")) return;
    b.disabled = true;
    await updateDoc(doc(db, "dineInOrders", b.dataset.dreject), { status: "cancelled", cancelledAt: serverTimestamp() });
  }));
}

// ---------- 呼び出し ----------
function renderCalls() {
  const area = $("calls-area");
  if (calls.length === 0) { area.innerHTML = ""; area.classList.add("hidden"); return; }
  area.classList.remove("hidden");
  area.innerHTML = `<h2 style="margin:4px 0 10px;">🔔 呼び出し ${calls.length}件</h2>` +
    calls.map(c => `<div class="call-card">
      <div class="call-seat">${esc(c.seatLabel || seatLabel(c.seat))}</div>
      <div style="font-weight:800;">${c.custom
        ? `<span class="kind-chip">ご要望</span> ${esc(c.purpose || "")}`
        : (c.purpose && c.purpose !== "通常の呼び出し" ? esc(c.purpose) : "店員を呼んでいます")}</div>
      ${seatGateReady && !seatGateAccepts(c.gen, seatSessions[c.seat], Date.now())
        ? `<div class="print-warn">⚠ 受付外の呼び出しです（席が開いていない時間帯の呼び出しの可能性があります）</div>` : ""}
      <div class="act-row">
        <button class="btn" data-call-done="${c.id}">対応した</button>
      </div>
    </div>`).join("");
  area.querySelectorAll("[data-call-done]").forEach(b => b.addEventListener("click", async () => {
    b.disabled = true;
    await updateDoc(doc(db, "calls", b.dataset.callDone), { status: "done", handledAt: serverTimestamp() });
  }));
}

// ---------- 絞り込みタブ ----------
document.querySelectorAll("#kind-tabs button").forEach(b => b.addEventListener("click", () => {
  tabFilter = b.dataset.tab;
  document.querySelectorAll("#kind-tabs button").forEach(x => x.classList.toggle("active", x === b));
  render();
}));

function itemsHtml(o) {
  return (o.items || []).map(i => {
    const custom = [i.cut ? (i.cut === "cut4" ? "4カット" : i.cut === "cut6" ? "6カット" : "未カット") : null,
                    i.pack ? (i.pack === "box" ? "箱" : "紙皿・ホイル") : null,
                    i.choice || null,
                    ...(i.toppings || [])].filter(Boolean).join("／");
    const timingLine = (i.timing && i.timing !== "すぐ提供" && i.timing !== "できた順" && i.timing !== "でき次第")
      ? `<div class="kcustom" style="color:#b3271e;font-weight:900;">⏰ 提供：${esc(i.timing)}</div>` : "";
    return `<div><div class="kitem">${esc(i.name)} × ${i.qty}</div>${custom ? `<div class="kcustom">${esc(custom)}</div>` : ""}${timingLine}</div>`;
  }).join("");
}

function cardHtml(o) {
  const isPending = o.status === "pending";
  const isTodayPickup = o.pickupDate === todayKey(); // 時刻調整ができるのは当日予約だけ
  const prop = proposedTime(o);
  const conflict = isPending && isTodayPickup ? slotConflict(o, toHHMM(prop)) : null;
  const diff = prop - toMin(o.requestedPickup);
  const diffHtml = diff === 0
    ? `<span class="note">希望通り</span>`
    : diff > 0 ? `<span class="diff-up">+${diff}分</span>` : `<span class="diff-down">${diff}分（希望より早い）</span>`;
  const mainTime = o.status === "confirmed" && o.confirmedPickup ? o.confirmedPickup : o.requestedPickup;
  return `<div class="kcard ${isPending ? "pending" : ""}">
    <div>
      <div class="pdate">${o.kind === "frozen" ? `<span class="kind-chip" style="background:#5b2c6f;">冷凍予約</span>` : `<span class="kind-chip" style="background:#2e86c1;">テイクアウト</span>`} ${esc(formatDateJP(o.pickupDate))} ／ ${o.status === "pending" ? "確認待ち" : o.status === "confirmed" ? "確定" : o.status === "done" ? "お渡し済み" : o.status === "cancelled" ? "取り消し" : "来店なし"}</div>
      <div class="ptime">${esc(mainTime)}</div>
      ${countdownText(o) ? `<div>${countdownText(o)}</div>` : ""}
      <div style="font-weight:900;font-size:34px;letter-spacing:.05em;line-height:1.1;">注文番号 ${esc(orderCodeFromId(o.id))}</div>
    </div>
    <div>${regularBadge(o)} <strong style="font-size:18px;">${esc(o.name)} 様</strong>
      <a href="tel:${esc(o.phone)}" style="font-weight:800;">${esc(o.phone)}</a></div>
    ${o.setMeal ? `<div class="setmeal-badge">平日セット対象：揚げ物をサービスで付ける</div>` : ""}
    ${o.note ? `<div class="kcustom">備考：${esc(o.note)}</div>` : ""}
    ${o.kind === "frozen" && o.seal ? `<div class="kcustom" style="font-weight:900;${o.seal === "none" ? "color:#c0392b;" : ""}">温め方シール：${o.seal === "none" ? "不要（貼らない）" : "必要（各商品に貼る）"}</div>` : ""}
    <div>${itemsHtml(o)}</div>
    <div class="ktotal">合計 ${yen(o.total)}</div>
    ${printBlockHtml("takeout", o)}
    ${isPending ? `
    <div>
      <div class="kcustom">お客様の希望：${esc(o.requestedPickup)}</div>
      ${isTodayPickup ? `
      <div style="font-weight:900;font-size:20px;">確定予定：${toHHMM(prop)} ${diffHtml}</div>
      ${conflict ? `<div style="color:var(--warn);font-weight:900;font-size:17px;">⚠ ${toHHMM(prop)} には別の注文（${esc(conflict.name)} 様）が入っています</div>` : ""}
      <div class="adj-row" style="margin-top:8px;">
        <button data-adj="${o.id}|-5">−5分</button>
        <button data-fastest="${o.id}">最短</button>
        <button data-adj="${o.id}|5">＋5分</button>
      </div>` : o.kind === "frozen" ? `
      <div style="font-weight:900;font-size:20px;">確定予定：${esc(o.requestedPickup)} <span class="note">希望通り</span></div>
      <div class="kcustom">冷凍は日付の変更ができます（ご用意できない日は、別の日で受け付けてください）</div>
      <div class="adj-row" style="margin-top:8px;">
        <select data-fzdate="${o.id}" style="flex:1;font-size:18px;font-weight:800;min-height:56px;border-radius:12px;border:2px solid var(--line);padding:0 10px;">
          ${frozenDateOptions(o)}
        </select>
      </div>` : `
      <div style="font-weight:900;font-size:20px;">確定予定：${esc(o.requestedPickup)} <span class="note">希望通り</span></div>
      <div class="kcustom">前日以前のご予約は、希望時刻のまま受け付けます（時刻の調整は当日のご予約のみ）</div>`}
    </div>
    <div class="act-row">
      <button class="btn" data-accept="${o.id}">この時間で受付</button>
    </div>
    <div class="act-row">
      <button class="btn ghost" data-noshow="${o.id}">来店なし</button>
      <button class="btn ghost danger" data-cancel="${o.id}">取り消し</button>
    </div>` : ""}
    ${o.status === "confirmed" ? `
    <div class="act-row">
      <button class="btn" data-done="${o.id}">お渡し済み</button>
      <button class="btn ghost" data-noshow="${o.id}">来店なし</button>
    </div>
    <div class="act-row">
      <button class="btn ghost danger" data-cancel="${o.id}">取り消し</button>
    </div>` : ""}
  </div>`;
}

// 冷凍予約の日付変更候補：希望日から1週間先まで（木曜定休を除く）
function frozenDateOptions(o) {
  const base = o.requestedDate || o.pickupDate;
  const opts = [];
  for (let i = 0; i <= 7; i++) {
    const k = addDays(base, i).key;
    if (isThursday(k)) continue;
    opts.push(`<option value="${k}" ${k === o.pickupDate ? "selected" : ""}>${esc(formatDateJP(k))}${i === 0 ? "（希望日）" : ""}</option>`);
  }
  return opts.join("");
}

function bindCardButtons() {
  document.querySelectorAll("[data-adj]").forEach(b => b.addEventListener("click", () => {
    const [id, d] = b.dataset.adj.split("|");
    adj[id] = (adj[id] || 0) + (+d);
    render();
  }));
  document.querySelectorAll("[data-fastest]").forEach(b => b.addEventListener("click", () => {
    const o = orders.find(x => x.id === b.dataset.fastest);
    if (!o) return;
    const { low } = adjRange(o);
    adj[o.id] = low - toMin(o.requestedPickup);
    render();
  }));
  document.querySelectorAll("[data-accept]").forEach(b => b.addEventListener("click", async () => {
    const o = orders.find(x => x.id === b.dataset.accept);
    if (!o) return;
    b.disabled = true;
    // 冷凍は日付変更セレクトの値を渡す。本体は acceptOrder に共通化（自動受付も同じ処理を通る）
    const sel = o.kind === "frozen" ? document.querySelector(`[data-fzdate="${o.id}"]`) : null;
    await acceptOrder(o, sel ? sel.value : null);
  }));
  document.querySelectorAll("[data-done]").forEach(b => b.addEventListener("click", async () => {
    const o = orders.find(x => x.id === b.dataset.done);
    b.disabled = true;
    await updateDoc(doc(db, "takeoutOrders", b.dataset.done), { status: "done", doneAt: serverTimestamp() });
    if (o) await freeSlot(o);
  }));
  document.querySelectorAll("[data-noshow]").forEach(b => b.addEventListener("click", async () => {
    const o = orders.find(x => x.id === b.dataset.noshow);
    if (!o) return;
    if (!confirm(`${o.name} 様の注文を「来店なし」にして、この電話番号を要注意リストに登録しますか？`)) return;
    b.disabled = true;
    await updateDoc(doc(db, "takeoutOrders", o.id), { status: "noshow", noshowAt: serverTimestamp() });
    await freeSlot(o);
    await setDoc(doc(db, "blockedPhones", o.phone), {
      phone: o.phone, name: o.name, reason: "来店なし", createdAt: serverTimestamp(),
    });
  }));
  // 取り消し：電話で取り消し連絡を受けた場合などに使う正式な取り消し。
  // 来店なしと違い、要注意リストには登録しない。枠はその場で空ける（冷凍は freeSlot が自動で何もしない）。
  document.querySelectorAll("[data-cancel]").forEach(b => b.addEventListener("click", async () => {
    const o = orders.find(x => x.id === b.dataset.cancel);
    if (!o) return;
    let msg = `${o.name} 様の注文を取り消しますか？取り消すと、この日時の枠が空いて他のお客様が注文できるようになります。`;
    if (o.printedAt) msg += `\n※伝票は印刷済みです。厨房の伝票は破棄してください。`;
    if (!confirm(msg)) return;
    b.disabled = true;
    await updateDoc(doc(db, "takeoutOrders", o.id), { status: "cancelled", cancelledAt: serverTimestamp() });
    await freeSlot(o);
  }));
}

// ---------- 要注意リスト ----------
function renderBlocked() {
  $("blocked-list").innerHTML = blocked.length === 0
    ? `<p class="note">登録されている番号はありません。</p>`
    : blocked.map(b => `<div class="card" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        <strong>${esc(b.phone)}</strong><span class="note">${esc(b.name || "")}／${esc(b.reason || "")}</span>
        <button class="btn ghost small" data-unblock="${esc(b.phone)}" style="margin-left:auto;">解除する</button>
      </div>`).join("");
  document.querySelectorAll("[data-unblock]").forEach(btn => btn.addEventListener("click", async () => {
    if (!confirm(`${btn.dataset.unblock} のブロックを解除しますか？`)) return;
    await deleteDoc(doc(db, "blockedPhones", btn.dataset.unblock));
  }));
}

// ---------- テストデータのリセット ----------
// 本番公開前に、テストで入れたデータを全削除してまっさらに戻すための機能。
// 削除対象：takeoutOrders / dineInOrders / calls の全ドキュメントと、daySlots の全ドキュメント（受け取り枠の解放）。
// blockedPhones（要注意リスト）は実データなので絶対に触らない。
// リセットが正常完了したらボタン一式を隠し、その端末の localStorage に覚えさせる（次回開いても出てこない）。
// 完全に消すのではなく、管理エリアの隅の小さいリンクから再表示できる。失敗・中断時は隠さない。
const RESET_HIDDEN_KEY = "kitchenTestResetHidden";
const RESET_TARGETS = [
  { name: "takeoutOrders", label: "テイクアウト・冷凍の注文" },
  { name: "dineInOrders", label: "店内注文" },
  { name: "calls", label: "呼び出し" },
  { name: "daySlots", label: "受け取り枠" },
];
let resetRefs = null; // 確認パネル表示時に取得した削除対象 { コレクション名: [参照...] }
let resetting = false;

function setResetStatus(msg, isErr) {
  const el = $("reset-status");
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle("err", !!isErr);
}
function applyResetVisibility() {
  let hidden = false;
  try { hidden = localStorage.getItem(RESET_HIDDEN_KEY) === "1"; } catch (e) {}
  $("reset-section").classList.toggle("hidden", hidden);
  $("reset-show-link").classList.toggle("hidden", !hidden);
}
$("reset-show-link").addEventListener("click", e => {
  e.preventDefault();
  try { localStorage.removeItem(RESET_HIDDEN_KEY); } catch (err) {}
  applyResetVisibility();
  $("reset-section").open = true;
});
applyResetVisibility();

$("reset-btn").addEventListener("click", async () => {
  if (resetting) return;
  const btn = $("reset-btn");
  btn.disabled = true;
  setResetStatus("件数を確認しています…", false);
  try {
    resetRefs = {};
    const lines = [];
    for (const t of RESET_TARGETS) {
      const snap = await getDocs(collection(db, t.name));
      resetRefs[t.name] = snap.docs.map(d => d.ref);
      lines.push(t.name === "daySlots" ? `受け取り枠：${snap.size}日分` : `${t.label}：${snap.size}件`);
    }
    $("reset-counts").textContent = lines.join(" ／ ");
    $("reset-confirm").classList.remove("hidden");
    setResetStatus("内容を確認して「削除を実行する」を押してください。", false);
  } catch (e) {
    console.error("リセット前の件数取得に失敗", e);
    resetRefs = null;
    setResetStatus(`件数の確認に失敗しました：${e.message || e}`, true);
  } finally {
    btn.disabled = false;
  }
});

$("reset-cancel").addEventListener("click", () => {
  resetRefs = null;
  $("reset-confirm").classList.add("hidden");
  setResetStatus("", false);
});

$("reset-exec").addEventListener("click", async () => {
  if (resetting || !resetRefs) return;
  const total = name => (resetRefs[name] || []).length;
  // 2回目の確認（1回目は確認パネルの表示）。文言を変えて誤操作を防ぐ。
  if (!confirm(`本当に全て削除しますか？\nテイクアウト・冷凍の注文 ${total("takeoutOrders")}件／店内注文 ${total("dineInOrders")}件／呼び出し ${total("calls")}件／受け取り枠 ${total("daySlots")}日分が消えます。\nこの操作は取り消せません。`)) return;
  resetting = true;
  $("reset-exec").disabled = true;
  $("reset-cancel").disabled = true;
  $("reset-btn").disabled = true;
  const doneCounts = {};
  try {
    for (const t of RESET_TARGETS) {
      const refs = resetRefs[t.name] || [];
      let deleted = 0;
      for (let i = 0; i < refs.length; i += 400) {
        const batch = writeBatch(db);
        refs.slice(i, i + 400).forEach(r => batch.delete(r));
        await batch.commit();
        deleted += Math.min(400, refs.length - i);
        doneCounts[t.name] = deleted;
        setResetStatus(`削除中… ${t.label} ${deleted}/${refs.length}${t.name === "daySlots" ? "日分" : "件"}`, false);
      }
      doneCounts[t.name] = deleted;
    }
    const orderTotal = (doneCounts.takeoutOrders || 0) + (doneCounts.dineInOrders || 0);
    setResetStatus(`リセット完了：注文${orderTotal}件（テイクアウト・冷凍 ${doneCounts.takeoutOrders || 0}件＋店内 ${doneCounts.dineInOrders || 0}件）・呼び出し${doneCounts.calls || 0}件・枠${doneCounts.daySlots || 0}日分を削除しました`, false);
    // 正常完了したのでボタン一式を隠し、この端末に覚えさせる（完了メッセージだけ残す）
    $("reset-confirm").classList.add("hidden");
    $("reset-controls").classList.add("hidden");
    resetRefs = null;
    try { localStorage.setItem(RESET_HIDDEN_KEY, "1"); } catch (e) {}
    $("reset-show-link").classList.remove("hidden");
  } catch (e) {
    console.error("リセットに失敗", e);
    const doneText = RESET_TARGETS.filter(t => doneCounts[t.name] !== undefined)
      .map(t => `${t.label} ${doneCounts[t.name]}${t.name === "daySlots" ? "日分" : "件"}`).join("／");
    setResetStatus(`リセットに失敗しました：${e.message || e}${doneText ? `（削除済み：${doneText}。残りはもう一度お試しください）` : ""}`, true);
    // 失敗時は隠さない（再実行できることを優先）
  } finally {
    resetting = false;
    $("reset-exec").disabled = false;
    $("reset-cancel").disabled = false;
    $("reset-btn").disabled = false;
  }
});

// ---------- 音声 ----------
// すべての通知音は単一キューを通して直列に鳴らす（同時に1つだけ。注文の声と呼び出しの声が重ならない）。
// 同じ audio 要素は「再生中＋待機中」で1つにまとめ、重複要求は捨てる。
// 次へ進む条件は 'ended' イベント。来ない場合の保険として「再生時間＋3秒」のタイムアウトでも進める。
// キュー先頭の再生がブラウザに拒否されたら、キューを空にして未武装状態に戻す（バナー表示）。
const playQueue = [];
let currentPlay = null; // { el, timer, finished }
function enqueuePlay(a) {
  if (!a) return;
  if (currentPlay && currentPlay.el === a) return;
  if (playQueue.includes(a)) return;
  playQueue.push(a);
  pumpQueue();
}
function pumpQueue() {
  if (currentPlay || playQueue.length === 0) return;
  const el = playQueue.shift();
  const state = { el, timer: null, finished: false };
  currentPlay = state;
  const finish = rejected => {
    if (state.finished) return;
    state.finished = true;
    el.removeEventListener("ended", onEnded);
    if (state.timer) clearTimeout(state.timer);
    if (currentPlay === state) currentPlay = null;
    if (rejected) {
      playQueue.length = 0; // 先頭が拒否されたら残りも鳴らさず、未武装化してタップ再武装を待つ
      handlePlayRejection();
      return;
    }
    pumpQueue();
  };
  const onEnded = () => finish(false);
  el.addEventListener("ended", onEnded);
  try { el.currentTime = 0; } catch (e) {}
  let p;
  try { p = el.play(); } catch (e) { finish(true); return; }
  if (p && p.catch) p.catch(err => { console.warn("音声の再生がブロックされました", err); finish(true); });
  const dur = isFinite(el.duration) && el.duration > 0 ? el.duration : 5;
  state.timer = setTimeout(() => finish(false), (dur + 3) * 1000);
}
function handlePlayRejection() {
  if (!soundIntent) return;
  soundEnabled = false; // この読み込みでは鳴らせない状態に戻す
  updateSoundUi();
  ensureRearm();
}
// ユーザージェスチャの中で audio 要素を一度再生→停止し、この読み込みでの再生ロックを解除する
function primeAudioEl(a) {
  if (!a) return;
  try {
    const p = a.play();
    if (p && p.catch) p.catch(() => {});
    a.pause();
    a.currentTime = 0;
  } catch (e) {}
}
// タップをきっかけに音声を再武装する。未対応の注文・呼び出しがあれば、その場で一度知らせる。
function armSound() {
  if (!soundIntent || soundEnabled) return;
  soundEnabled = true;
  primeAudioEl($("order-sound"));
  primeAudioEl($("call-sound"));
  for (const k of Object.keys(callAudioCache)) primeAudioEl(callAudioCache[k]);
  updateSoundUi();
  if (orders.some(o => o.status === "pending" && isVisible(o)) ||
      dineinOrders.some(o => o.status === "pending")) playSound();
  else if (calls.length > 0) playCallSound(calls[0].purpose, calls[0].custom);
}
let rearmListening = false;
function ensureRearm() {
  if (!soundIntent || soundEnabled || rearmListening) return;
  rearmListening = true;
  document.addEventListener("pointerdown", onRearmTap);
}
function onRearmTap() {
  document.removeEventListener("pointerdown", onRearmTap);
  rearmListening = false;
  armSound();
}
function updateSoundUi() {
  const banner = $("sound-banner");
  const state = $("sound-state");
  if (!state) return;
  if (soundIntent && !soundEnabled) {
    if (banner) banner.classList.remove("hidden");
    state.textContent = "音声：有効（画面をタップすると音が出るようになります）";
  } else if (soundEnabled) {
    if (banner) banner.classList.add("hidden");
    state.textContent = "音声：有効（新しい注文・呼び出しでモコの声が鳴ります）";
  } else {
    if (banner) banner.classList.add("hidden");
    state.textContent = "音声：未設定（ボタンを押すと鳴るようになります）";
  }
  $("sound-btn").textContent = soundIntent ? "音をテストする" : "音を有効にする";
}
function playSound() {
  if (!soundEnabled) return;
  enqueuePlay($("order-sound"));
}
// 呼び出しの用件ごとの音声（通常の呼び出しは従来の「お客様がお呼びです！」）
const CALL_SOUNDS = {
  "食後のドリンクをお願いします": "audio/moko-call-drink-v1.mp3",
  "食後のスイーツをお願いします": "audio/moko-call-sweets-v1.mp3",
  "空いた食器を下げてください": "audio/moko-call-dishes-v1.mp3",
  "お会計をお願いします": "audio/moko-call-bill-v1.mp3",
};
const callAudioCache = {};
function playCallSound(purpose, custom) {
  if (!soundEnabled) return;
  let a;
  // 自由記入の呼び出し（custom）は用件別音声を使わず、通常の呼び出し音にする
  if (!custom && purpose && CALL_SOUNDS[purpose]) {
    if (!callAudioCache[purpose]) { callAudioCache[purpose] = new Audio(CALL_SOUNDS[purpose]); callAudioCache[purpose].preload = "auto"; }
    a = callAudioCache[purpose];
  } else {
    a = $("call-sound");
  }
  enqueuePlay(a);
}
$("sound-btn").addEventListener("click", () => {
  soundIntent = true;
  try { localStorage.setItem(SOUND_FLAG_KEY, "1"); } catch (e) {}
  soundEnabled = true;
  primeAudioEl($("call-sound"));
  for (const k of Object.keys(callAudioCache)) primeAudioEl(callAudioCache[k]);
  updateSoundUi();
  playSound();
});
updateSoundUi();
ensureRearm();
