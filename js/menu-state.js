// 商品管理（厨房側）の状態をお客様画面・厨房画面で共有するための純粋ロジック。
// 状態は Firestore の menuState/current（単一ドキュメント）に置き、
//   { items: { 商品ID: { soldOut: bool, hidden: bool } },
//     order: { "モード:カテゴリID": [商品ID, ...] } }
// の形で持つ。静的メニュー（menu.js / frozen-menu.js）は土台のまま一切変更せず、
// ここでの上書きだけを重ねる。状態が読めない・壊れている場合は「上書きなし」として
// 通常表示にフォールバックするのが前提（お客様の注文を止めない）。
//
// 並び順のキーを「モード:カテゴリID」にした理由:
// - お客様が実際に見る並びは、モード（テイクアウト／店内／冷凍）×カテゴリタブごとに
//   決まる（同じサイドメニューでも店内とテイクアウトでは商品集合も並びも違う。
//   例：テイクアウトのサイドには先頭固定 TAKEOUT_SIDE_HEAD がある）。
// - 厨房の商品管理も「メニュー（モード）×カテゴリ」を選んで並び替える UI なので、
//   キーをそのまま対応させると、厨房で見えている順＝お客様に見える順になる。
// - 売り切れ・非表示（items）は商品ID単位で全モード・全カテゴリ共有にする。
//   同じ商品が店内とテイクアウトの両方に出る場合、売り切れは両方に効くのが正しい。
//   仮想カテゴリ（季節・早割）に出る商品も、実カテゴリ側で付けた状態がそのまま効く。

export const MENU_STATE_COLLECTION = "menuState";
export const MENU_STATE_DOC_ID = "current";

// 並び順のキー（モード × カテゴリID）
export function orderKeyFor(mode, catId) { return `${mode}:${catId}`; }

// Firestore から読んだ生データを検証・正規化する。
// 全体が壊れていれば null（＝上書きなしとして通常表示にフォールバック）。
// 一部だけ壊れている場合は、壊れた要素を落として使える部分だけを残す。
// 両方 false の商品は「通常」と同じなので落とす（状態を持たない商品は items に入れない）。
export function normalizeMenuState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const items = {};
  if (raw.items !== undefined) {
    if (!raw.items || typeof raw.items !== "object" || Array.isArray(raw.items)) return null;
    for (const [id, v] of Object.entries(raw.items)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      // フラグは厳密に true のときだけ有効にする（壊れた値で商品が消える・売り切れる方向には倒さない）
      const e = { soldOut: v.soldOut === true, hidden: v.hidden === true };
      if (e.soldOut || e.hidden) items[id] = e;
    }
  }
  const order = {};
  if (raw.order !== undefined) {
    if (!raw.order || typeof raw.order !== "object" || Array.isArray(raw.order)) return null;
    for (const [key, v] of Object.entries(raw.order)) {
      if (!Array.isArray(v)) continue;
      const ids = [...new Set(v.filter(x => typeof x === "string" && x))];
      if (ids.length) order[key] = ids;
    }
  }
  return { items, order };
}

// 保存用に整形する（両方 false の商品と空の並び順を落とし、ドキュメントを小さく保つ）
export function serializeMenuState(state) {
  const items = {};
  for (const [id, v] of Object.entries((state && state.items) || {})) {
    if (v && (v.soldOut || v.hidden)) items[id] = { soldOut: !!v.soldOut, hidden: !!v.hidden };
  }
  const order = {};
  for (const [key, v] of Object.entries((state && state.order) || {})) {
    if (Array.isArray(v) && v.length) order[key] = v.slice();
  }
  return { items, order };
}

export function menuStateEntry(state, id) {
  if (!state || !state.items) return null;
  return state.items[id] || null;
}
export function isStateHidden(state, id) { const e = menuStateEntry(state, id); return !!(e && e.hidden); }
export function isStateSoldOut(state, id) { const e = menuStateEntry(state, id); return !!(e && e.soldOut); }
export function hasOrderOverride(state, key) {
  return !!(state && state.order && Array.isArray(state.order[key]) && state.order[key].length);
}

// 並び順の上書きだけを適用する（安定ソート）。
// 上書きに載っている商品はその順に並べ、載っていない商品は元の相対順のまま後ろに残す
// （後から静的メニューに商品が増えても、上書き済みカテゴリの末尾側に自然に付く）。
export function applyOrderOverride(items, ids) {
  if (!Array.isArray(ids) || !ids.length) return items.slice();
  const rank = new Map(ids.map((id, i) => [id, i]));
  return items
    .map((m, i) => [m, i])
    .sort((a, b) => {
      const ra = rank.has(a[0].id) ? rank.get(a[0].id) : ids.length;
      const rb = rank.has(b[0].id) ? rank.get(b[0].id) : ids.length;
      return ra - rb || a[1] - b[1];
    })
    .map(pair => pair[0]);
}

// 静的メニューの商品リストに商品管理の上書きを重ねる。
// - hidden の商品は除く
// - soldOut の商品は、元オブジェクトを書き換えず複製に soldOut: true を付けて残す
// - orderKey に並び順の上書きがあれば、その順序で出す（無ければ入力順のまま）
// state が null（未取得・不正）の場合は入力をそのまま返す（通常表示へのフォールバック）。
export function applyMenuState(items, state, orderKey) {
  if (!state) return items;
  let out = items.filter(m => !isStateHidden(state, m.id));
  out = out.map(m => isStateSoldOut(state, m.id) ? { ...m, soldOut: true } : m);
  if (orderKey && hasOrderOverride(state, orderKey)) out = applyOrderOverride(out, state.order[orderKey]);
  return out;
}
