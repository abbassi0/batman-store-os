import { AsyncLocalStorage } from "node:async_hooks";
import { generateTrustWallet, deriveTrustWalletAddresses, deriveSolanaLegacyRecovery } from "./wallet-gen.mjs";

let BOT_TOKEN = process.env.BOT_TOKEN || "[REDACTED]";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "[REDACTED]";
const FALLBACK_BINANCE_ID = process.env.FALLBACK_BINANCE_ID || "781940437";
let STORE_NAME = process.env.STORE_NAME || "Batman Store";
let BOT_USERNAME = process.env.BOT_USERNAME || "Batmanstore_bot";
const REF_BONUS_CENTS = 25;
const REF_JOIN_CENTS = 25;
const REF_TOP_MIN_CENTS = 250;
const REF_BUY_MIN_CENTS = 400;
const ADMIN_URL = process.env.ADMIN_URL || ((process.env.PUBLIC_URL || "").replace(/\/+$/, "") + "/admin");

let API = "https://api.telegram.org/bot" + BOT_TOKEN;
const botTokenCtx = new AsyncLocalStorage();
const reqCtx = new AsyncLocalStorage();
const __LOCKS = new Map();
async function withLock(key, fn) {
  const k = String(key);
  const prev = __LOCKS.get(k) || Promise.resolve();
  let release;
  const cur = new Promise((r) => { release = r; });
  const tail = prev.then(() => cur, () => cur);
  __LOCKS.set(k, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (__LOCKS.get(k) === tail) __LOCKS.delete(k);
  }
}
const __RL = new Map();
function isRateLimited(uid) {
  if (!uid) return false;
  const k = String(uid);
  const now = Date.now();
  let e = __RL.get(k);
  if (!e || now - e.t > 10000) {
    if (__RL.size > 3000) __RL.clear();
    __RL.set(k, { t: now, n: 1 });
    return false;
  }
  e.n++;
  return e.n > 18;
}
function curActorUid() {
  const s = reqCtx.getStore();
  return (s && s.uid) ? s.uid : ACTOR_UID;
}
function curBotToken() {
  const s = botTokenCtx.getStore();
  return (s && s.token) ? s.token : BOT_TOKEN;
}
function curBotApi() {
  return "https://api.telegram.org/bot" + curBotToken();
}
function curBotId() {
  const s = botTokenCtx.getStore();
  return (s && s.botId) ? s.botId : "primary";
}
function curStoreName() {
  const s = botTokenCtx.getStore();
  return (s && s.botName) ? s.botName : STORE_NAME;
}
async function withUserBot(kv, uid, fn) {
  try {
    const ui = await jget(kv, "uinfo:" + String(uid), null);
    if (ui && ui.bot_id && ui.bot_id !== "primary") {
      const cfg = await getConfig(kv);
      const b = (Array.isArray(cfg.bots) ? cfg.bots : []).find(function (x) { return x && x.id === ui.bot_id && x.token; });
      if (b) return await botTokenCtx.run({ token: b.token, botId: b.id, botName: b.name || STORE_NAME }, fn);
    }
  } catch (e) { }
  return await fn();
}

async function syncBotRuntimeCfg(kv) {
  try {
    const rt = await jget(kv, "bot_runtime_cfg", null);
    if (!rt) return;
    if (rt.bot_token && String(rt.bot_token).includes(":")) {
      BOT_TOKEN = String(rt.bot_token).trim();
      API = "https://api.telegram.org/bot" + BOT_TOKEN;
    }
    if (rt.bot_username) BOT_USERNAME = String(rt.bot_username).replace(/^@/, "").trim();
    if (rt.store_name) STORE_NAME = String(rt.store_name).trim();
  } catch (e) { }
}

// ---------- Telegram helpers ----------
let ACTOR_UID = null; let DEADKV = null;
async function tg(method, payload) {
  if (payload && payload._nt) { payload = Object.assign({}, payload); delete payload._nt; } else { try { payload = await i18nPayload(method, payload); } catch (e) { } }
  const _sn = curStoreName();
  if (_sn && payload) {
    if (typeof payload.text === "string") payload = Object.assign({}, payload, { text: payload.text.replace(/Batman Store|باتمان ستور/g, _sn) });
    if (typeof payload.caption === "string") payload = Object.assign({}, payload, { caption: payload.caption.replace(/Batman Store|باتمان ستور/g, _sn) });
  }
  if (payload && typeof payload.text === "string" && payload.text.length > 4090) {
    payload = Object.assign({}, payload, { text: payload.text.slice(0, 4050) + "\n..." });
  }
  if (payload && typeof payload.caption === "string" && payload.caption.length > 1020) {
    payload = Object.assign({}, payload, { caption: payload.caption.slice(0, 990) + "..." });
  }
  const apiBase = curBotApi();
  const bodyStr = JSON.stringify(payload);
  let r, j;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      r = await fetch(apiBase + "/" + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bodyStr,
        signal: AbortSignal.timeout(15000),
      });
      try { j = await r.json(); } catch (_) { j = { ok: false, error_code: r.status || 500, description: "non-json response" }; }
      if (attempt === 0 && j && j.error_code === 429) {
        const ra = Math.min(5, Math.max(1, Number(j.parameters && j.parameters.retry_after) || 1));
        await new Promise((res) => setTimeout(res, ra * 1000));
        continue;
      }
      if (attempt === 0 && !r.ok && (r.status === 502 || r.status === 503 || r.status === 504)) {
        await new Promise((res) => setTimeout(res, 400));
        continue;
      }
      break;
    } catch (e) {
      if (attempt === 0) {
        await new Promise((res) => setTimeout(res, 400));
        continue;
      }
      return { ok: false, error_code: 0, description: String(e && e.message || e).slice(0, 120) };
    }
  }
  try { if (j && j.ok === false && j.error_code === 403 && payload && Number(payload.chat_id) > 0 && DEADKV && /bot was blocked|user is deactivated|bot can't initiate/i.test(String(j.description || ""))) await DEADKV.put("dead:" + payload.chat_id, String(Date.now())); } catch (e) { }
  if (j && j.ok === false && payload && /can't parse entities/i.test(String(j.description || ""))) {
    // safety net: if custom HTML ever has an unclosed tag, strip parse_mode so customer still gets the message!
    try {
      const plainP = Object.assign({}, payload);
      delete plainP.parse_mode;
      const rHtml = await fetch(apiBase + "/" + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(plainP), signal: AbortSignal.timeout(15000) });
      return await rHtml.json().catch(() => ({ ok: false }));
    } catch (_) { return j; }
  }
  if (j && j.ok === false && payload && payload.reply_markup && /style|button|reply markup/i.test(String(j.description || ""))) {
    // safety net: if Telegram ever rejects button styles, resend the same message without colors
    try {
      const r2 = await fetch(apiBase + "/" + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({}, payload, { reply_markup: stripStyles(payload.reply_markup) })), signal: AbortSignal.timeout(15000) });
      return await r2.json().catch(() => ({ ok: false }));
    } catch (_) { return j; }
  }
  return j || { ok: false };
}
function send(chatId, text, extra) {
  return tg("sendMessage", Object.assign({
    chat_id: chatId, text: text, parse_mode: "HTML", disable_web_page_preview: true,
  }, extra || {}));
}
async function editOrSend(chatId, mid, text, extra) {
  if (mid) {
    const r = await tg("editMessageText", Object.assign({
      chat_id: chatId, message_id: mid, text: text, parse_mode: "HTML", disable_web_page_preview: true,
    }, extra || {}));
    if (r && r.ok) return r;
  }
  return send(chatId, text, extra);
}
function answerCb(id, text) {
  return tg("answerCallbackQuery", { callback_query_id: id, text: text || "" });
}
// Button colors (Bot API "style": primary = blue, success = green, danger = red). Applied by action so every screen is consistent.
function styleOf(data) {
  const d = String(data || "");
  if (d === "referrals") return "primary";
  if (d === "topup" || d === "topup_start" || d.startsWith("topup_start:") || d.startsWith("buy:") || d.startsWith("approve:") || d.startsWith("delivered:") || d.startsWith("bc:confirm:")) return "success";
  if (d.startsWith("reject:") || d === "bc:cancelq") return "danger";
  return "";
}
function btn(text, data, style) { const b = { text: text, callback_data: data }; const st = style === undefined ? styleOf(data) : style; if (st) b.style = st; return b; }
function stripStyles(o) {
  if (Array.isArray(o)) return o.map(stripStyles);
  if (o && typeof o === "object") { const r = {}; for (const k of Object.keys(o)) { if (k === "style" && typeof o[k] === "string") continue; r[k] = stripStyles(o[k]); } return r; }
  return o;
}
function kb(rows) { return { inline_keyboard: rows }; }
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function usd(cents) { return "$" + (cents / 100).toFixed(2); }
function parseUsd(s) {
  const raw = String(s || "").trim();
  if (!raw || /[-eE+]/.test(raw)) return null;
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const v = Number(cleaned);
  if (!isFinite(v) || v <= 0 || v > 10000) return null;
  return Math.round(v * 100);
}

// ---------- KV helpers ----------
async function jget(kv, key, dflt) {
  const v = await kv.get(key, "json");
  return v === null || v === undefined ? dflt : v;
}
function pj(v, d) { if (typeof v !== "string" || v.slice(0, 4) === "b64:") return d; try { return JSON.parse(v); } catch (e) { return d; } }

// short-lived in-memory cache for display-only catalog reads (never balances, never purchase logic)
const _dc = new Map();
const DC_TTL_MS = 30000;
async function jgetC(kv, key, dflt) {
  const now = Date.now();
  const e = _dc.get(key);
  if (e && now - e.t < DC_TTL_MS) return e.v;
  const v = await jget(kv, key, dflt);
  if (_dc.size > 500) _dc.clear();
  _dc.set(key, { t: now, v: v });
  return v;
}
async function getBal(kv, uid) {
  const v = await kv.get("bal:" + uid);
  const n = parseInt(v || "0", 10);
  return isNaN(n) ? 0 : n;
}
// ---------- Withdrawals: customer requests, manual payout by the owner ----------
// Rule (owner, 2026-12-09): withdrawable = deposited - spent - already withdrawn.
// Bonus and referral credit are spendable in the store but never withdrawable.
const WD_MIN_CENTS = 500;
const WD_SKIP = ["1050592914"];
async function wdReady(kv) {
  if (typeof kv.__sql !== "function") return false;
  try { await kv.__sql("CREATE TABLE IF NOT EXISTS withdrawals(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, amount_cents INTEGER, address TEXT, status TEXT, ts INTEGER, decided INTEGER, note TEXT)"); return true; } catch (e) { return false; }
}
function wdSum(r) {
  try { const row = (r && r.results && r.results[0]) || {}; return parseInt(row.s || 0, 10) || 0; } catch (e) { return 0; }
}
async function wdTotals(kv, uid) {
  const u = String(uid);
  const dep = await kv.__sqlAll("SELECT COALESCE(SUM(CAST(json_extract(value,'$.amount_cents') AS INTEGER)),0) s FROM kv WHERE key LIKE 'topup:%' AND json_extract(value,'$.uid')=?1 AND json_extract(value,'$.status')='approved'", u);
  const spn = await kv.__sqlAll("SELECT COALESCE(SUM(CAST(json_extract(value,'$.price') AS INTEGER)),0) s FROM kv WHERE key LIKE 'manual:%' AND json_extract(value,'$.uid')=?1 AND json_extract(value,'$.status')!='refunded'", u);
  const wdr = await kv.__sqlAll("SELECT COALESCE(SUM(amount_cents),0) s FROM withdrawals WHERE uid=?1 AND status='approved'", u);
  const bon = await kv.__sqlAll("SELECT COALESCE(SUM(CAST(json_extract(value,'$.bonus_cents') AS INTEGER)),0) s FROM kv WHERE key LIKE 'topup:%' AND json_extract(value,'$.uid')=?1 AND json_extract(value,'$.status')='approved'", u);
  return { dep: wdSum(dep), spent: wdSum(spn), wd: wdSum(wdr), bonus: wdSum(bon) };
}
async function wdCap(kv, uid) {
  const bal = await getBal(kv, uid);
  let t = { dep: 0, spent: 0, wd: 0, bonus: 0 };
  try { t = await wdTotals(kv, uid); } catch (e) { }
  let cap = t.dep - t.spent - t.wd;
  if (cap > bal) cap = bal;
  return { cap: Math.max(0, cap), bal: bal, dep: t.dep, spent: t.spent, wd: t.wd, bonus: t.bonus };
}
async function wdPending(kv, uid) {
  try {
    const r = await kv.__sqlAll("SELECT id, amount_cents, address, ts FROM withdrawals WHERE uid=?1 AND status='pending' ORDER BY id DESC LIMIT 1", String(uid));
    return (r && r.results && r.results[0]) || null;
  } catch (e) { return null; }
}
async function wdBump(kv) { try { await kv.put("adminver", String(Date.now())); } catch (e) { } }
async function sendWithdraw(kv, chatId, mid, uid) {
  if (!(await wdReady(kv))) return send(chatId, tx("wd.off"));
  const c = await wdCap(kv, uid);
  const pend = await wdPending(kv, uid);
  let t = tx("wd.text", { balance: usd(c.bal), cap: usd(c.cap), dep: usd(c.dep), spent: usd(c.spent), wd: usd(c.wd), bonus: usd(c.bonus), min: usd(WD_MIN_CENTS) });
  if (pend) t += tx("wd.pending", { amount: usd(pend.amount_cents), addr: esc(pend.address) });
  const rows = [];
  if (!pend && c.cap >= WD_MIN_CENTS) rows.push([btn(tx("btn.wd_start"), "wd_start", "success")]);
  rows.push([btn(tx("btn.main_menu"), "menu")]);
  return editOrSend(chatId, mid, t, { reply_markup: kb(rows) });
}
async function wdDecide(kv, wid, approve) {
  if (!(await wdReady(kv))) return { ok: false, error: "withdrawal store not available" };
  const rs = await kv.__sqlAll("SELECT * FROM withdrawals WHERE id=?1", wid);
  const w = (rs && rs.results && rs.results[0]) || null;
  if (!w || w.status !== "pending") return { ok: false, error: "already handled" };
  if (!approve) {
    const r = await kv.__sql("UPDATE withdrawals SET status='rejected', decided=?1 WHERE id=?2 AND status='pending'", Date.now(), wid);
    if (!r || !r.meta || r.meta.changes !== 1) return { ok: false, error: "already handled" };
    await wdBump(kv);
    await logEvent(kv, "Withdrawal #" + wid + " rejected: " + usd(w.amount_cents) + " (buyer " + w.uid + "). Balance untouched.");
    await send(w.uid, tx("wd.rejected", { wid: wid, addr: w.address ? tx("wd.req_addr", { addr: esc(w.address) }) : "" }));
    return { ok: true };
  }
  const claim = await kv.__sql("UPDATE withdrawals SET status='approved', decided=?1 WHERE id=?2 AND status='pending'", Date.now(), wid);
  if (!claim || !claim.meta || claim.meta.changes !== 1) return { ok: false, error: "already handled" };
  const ded = await kv.__sql("UPDATE kv SET value = CAST(CAST(COALESCE(value,'0') AS INTEGER) - ?1 AS TEXT) WHERE key = ?2 AND CAST(COALESCE(value,'0') AS INTEGER) >= ?1", w.amount_cents, "bal:" + String(w.uid));
  if (!ded || !ded.meta || ded.meta.changes !== 1) {
    await kv.__sql("UPDATE withdrawals SET status='pending', decided=0 WHERE id=?1", wid);
    return { ok: false, error: "balance is no longer enough, nothing was deducted" };
  }
  const nbRow = await kv.__sqlAll("SELECT CAST(COALESCE(value,'0') AS INTEGER) v FROM kv WHERE key=?1", "bal:" + String(w.uid));
  const nb = parseInt(((nbRow && nbRow.results && nbRow.results[0]) || {}).v || 0, 10) || 0;
  await wdBump(kv);
  await logEvent(kv, "Withdrawal #" + wid + " approved: " + usd(w.amount_cents) + " deducted (buyer " + w.uid + ", address " + w.address + "). Balance now " + usd(nb) + ".");
  await send(w.uid, tx("wd.approved", { amount: usd(w.amount_cents), addr: esc(w.address), balance: usd(nb) }), { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) });
  return { ok: true, deducted: w.amount_cents, balance: nb };
}

function adminList(raw) { return String(raw === null || raw === undefined ? "" : raw).split(",").map(function (x) { return x.trim(); }).filter(Boolean); }
async function getAdmin(kv) { const r = await kv.get("admin"); const l = adminList(r); return l.length ? l[0] : null; }
async function getAdminIds(kv) { return adminList(await kv.get("admin")); }
async function sendAdmins(kv, text, extra) { const ids = await getAdminIds(kv); const ex = Object.assign({ _nt: 1 }, extra || {}); for (const id of ids) { try { await send(id, text, ex); } catch (e) { } } }
const ADMC = new Map();
async function isAdmin(kv, uid) {
  const l = await getAdminIds(kv);
  const r = l.indexOf(String(uid)) >= 0;
  try { if (ADMC.size > 5000) ADMC.clear(); ADMC.set(String(uid), { a: r, t: Date.now() }); } catch (e) { }
  return r;
}
async function isOwner(kv, uid) {
  const l = await getAdminIds(kv);
  return l.length > 0 && l[0] === String(uid);
}
async function getUsers(kv) {
  const raw = await jget(kv, "users", []);
  const seen = {}; const out = [];
  for (const u of raw) { const k = String(u); if (!seen[k]) { seen[k] = 1; out.push(k); } }
  if (out.length !== raw.length) await kv.put("users", JSON.stringify(out));
  return out;
}
async function bannedSet(kv) { return new Set((await jget(kv, "banned", [])).map(String)); }

// ---------- Extra features (all OFF until switched on in the admin panel) ----------
async function getFeat(kv) { return (await jget(kv, "feat", {})) || {}; }
async function gateCfg(kv) {
  const f = await getFeat(kv);
  const mc = Number(f.gate_min_cents), fr = Number(f.gate_friends);
  return {
    balOn: f.gate_bal === undefined ? true : !!f.gate_bal,
    refOn: f.gate_ref === undefined ? true : !!f.gate_ref,
    minCents: (f.gate_min_cents !== undefined && isFinite(mc) && mc >= 0) ? Math.round(mc) : 500,
    friends: (f.gate_friends !== undefined && isFinite(fr) && fr >= 1) ? Math.round(fr) : REF_UNLOCK_JOINS
  };
}
// A user who topped up with their own money (one approved top-up of $2.50 or more) is not held by the referral-credit rule.
// The flag reftop:<uid> is set when such a top-up is approved; for earlier top-ups it is found once by scanning approved top-ups, then remembered.
const FB_MIN_CENTS = 500, FB_CAP_CENTS = 2500;
// First top-up bonus (manual): offered only when the customer has no other approved top-up. Bonus = the top-up amount, up to FB_CAP_CENTS.
async function fbBonusCents(kv, t, tid) {
  try {
    if (!t || !((t.amount_cents || 0) >= FB_MIN_CENTS)) return 0;
    if (await kv.get("fbdone:" + t.uid)) return 0;
    const tl = await kv.list({ prefix: "topup:" });
    const names = tl.keys.map(function (k) { return k.name; }).filter(function (n) { return n !== "topup:" + tid; });
    for (let i = 0; i < names.length; i += 80) {
      const part = names.slice(i, i + 80);
      const m = typeof kv.__mget === "function" ? await kv.__mget(part) : null;
      for (const n of part) {
        const r = m ? pj(m[n], null) : await jget(kv, n, null);
        if (r && String(r.uid) === String(t.uid) && r.status === "approved") return 0;
      }
    }
    return Math.min(t.amount_cents, FB_CAP_CENTS);
  } catch (e) { return 0; }
}
async function fbRecvLine(kv, uid, tid, cents) {
  const b = await fbBonusCents(kv, { uid: uid, amount_cents: cents }, tid);
  return b > 0 ? "\n\n" + tx("topup.firstdouble", { total: usd(cents + b) }) : "";
}
async function hasPaidTopup(kv, uid) {
  if (await kv.get("reftop:" + uid)) return true;
  if (await kv.get("reftopchk:" + uid)) return false;
  let found = false;
  const tl = await kv.list({ prefix: "topup:" });
  const names = tl.keys.map(function (k) { return k.name; });
  for (let i = 0; i < names.length && !found; i += 80) {
    const part = names.slice(i, i + 80);
    const m = typeof kv.__mget === "function" ? await kv.__mget(part) : null;
    for (const n of part) {
      const t = m ? pj(m[n], null) : await jget(kv, n, null);
      if (t && String(t.uid) === String(uid) && t.status === "approved" && (t.amount_cents || 0) >= REF_TOP_MIN_CENTS) { found = true; break; }
    }
  }
  await kv.put("reftopchk:" + uid, "1");
  if (found) await kv.put("reftop:" + uid, "1");
  return found;
}
async function gateBlocked(kv, uid, bal) {
  // Referral-funded balance rule: a customer with ANY referral footprint (joined via link count, referral credit, or referral earnings - old or new, pending counted)
  // and no approved own top-up of $2.50+ must top up at least $2.50 once before buying, whatever the balance amount.
  try {
    if (bal >= 50 && !(await hasPaidTopup(kv, uid))) {
      const joined = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10);
      const rc = parseInt((await kv.get("refcr:" + uid)) || "0", 10);
      const st = await jget(kv, "ref:stats:" + uid, { count: 0 });
      if (joined > 0 || rc > 0 || (st.count || 0) > 0) return { refTop: true, refLow: false };
    }
  } catch (e) { }
  const gc = await gateCfg(kv);
  if (!gc.balOn && !gc.refOn) return null;
  if (bal < 50) return null;
  if (gc.balOn && bal >= gc.minCents) return null;
  if (gc.refOn && (await refWaiver(kv, uid, gc))) return null;
  return gc;
}

// Buying WITH referrals is still a purchase, so the same v117 activation rule applies on that path:
// any referral footprint (joined count, referral credit or referral earnings - old or new, pending counted)
// and no approved own top-up of REF_TOP_MIN_CENTS blocks the referral order until the customer activates.
async function refTopBlocked(kv, uid) {
  try {
    if (await hasPaidTopup(kv, uid)) return false;
    const ok = parseInt((await kv.get("ref:ok:" + uid)) || "0", 10);
    const joined = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10);
    const rc = parseInt((await kv.get("refcr:" + uid)) || "0", 10);
    const st = await jget(kv, "ref:stats:" + uid, { count: 0 });
    if (ok > 0 || joined > 0 || rc > 0 || (st.count || 0) > 0) return true;
  } catch (e) { }
  return false;
}
async function discPrice(kv, uid, p) {
  const out = { cents: p.price_cents, pct: 0, code: "", deal: false };
  try {
    const f = await getFeat(kv);
    let best = 0, code = "", deal = false;
    if (f.deal) {
      const d = await jget(kv, "deal", null);
      if (d && d.pid === p.id && d.until > Date.now() && d.pct > 0) { best = d.pct; deal = true; }
      else if (d && d.pid && d.until > Date.now() && d.pid === (p.pid || "") && d.pct > 0) { best = d.pct; deal = true; }
    }
    if (f.coupon) {
      const a = await jget(kv, "cpnact:" + uid, null);
      if (a && a.code) {
        const cLive = await jget(kv, "cpn:" + a.code, null);
        const alreadyUsed = await kv.get("cpnu:" + a.code + ":" + uid);
        if (cLive && !cLive.off && (!cLive.exp || cLive.exp >= Date.now()) && (!cLive.max || (cLive.used || 0) < cLive.max) && !alreadyUsed) {
          const cpct = Math.min(95, Math.max(0, Number(cLive.pct) || 0));
          if (cpct > best) { best = cpct; code = a.code; deal = false; }
        }
      }
    }
    best = Math.min(95, Math.max(0, Number(best) || 0));
    if (best > 0) { out.pct = best; out.code = code; out.deal = deal; out.cents = Math.max(1, Math.round(p.price_cents * (100 - best) / 100)); }
  } catch (e) { }
  return out;
}
async function useDisc(kv, uid, dpx) {
  if (!dpx || !dpx.code) return;
  try {
    await kv.delete("cpnact:" + uid);
    await kv.put("cpnu:" + dpx.code + ":" + uid, "1");
    const c = await jget(kv, "cpn:" + dpx.code, null);
    if (c) { c.used = (c.used || 0) + 1; await kv.put("cpn:" + dpx.code, JSON.stringify(c)); }
  } catch (e) { }
}
async function notifyBack(kv, pid, limit) {
  let sent = 0;
  try {
    const p = await jget(kv, "prod:" + pid, null);
    const stock = await jget(kv, "stock:" + pid, []);
    if (!p || !p.active || !(stock.length || (p.supplier_stock || 0) > 0)) return 0;
    const subs = await jget(kv, "notify:" + pid, []);
    if (!subs.length) return 0;
    const take = subs.slice(0, limit || 25), rest = subs.slice(limit || 25);
    await prefetchLangs(kv, take);
    for (const u of take) {
      try { await send(u, "🔔 Good news! <b>" + esc(p.name) + "</b> is back in stock.", { reply_markup: kb([[btn("🛍 Open product", "prod:" + pid, "primary")]]) }); sent++; } catch (e) { }
    }
    await kv.put("notify:" + pid, JSON.stringify(rest));
    if (!rest.length) { const idx = (await jget(kv, "notify:idx", [])).filter(function (x) { return x !== pid; }); await kv.put("notify:idx", JSON.stringify(idx)); }
  } catch (e) { }
  return sent;
}
async function topList(kv) {
  const c = await jget(kv, "topcache", null);
  if (c && c.at > Date.now() - 600000) return c.rows;
  const users = (await getUsers(kv)).slice(0, 3000);
  const rows = [];
  for (let i = 0; i < users.length; i += 90) {
    const part = users.slice(i, i + 90);
    const m = await kv.__mget(part.map(function (u) { return "ref:stats:" + u; }));
    for (const u of part) { const st = pj(m["ref:stats:" + u], null); if (st && st.count > 0) rows.push({ uid: u, n: st.count }); }
  }
  rows.sort(function (a, b) { return b.n - a.n; });
  const top = rows.slice(0, 10);
  await kv.put("topcache", JSON.stringify({ at: Date.now(), rows: top }));
  return top;
}
async function saveUinfo(kv, from) {
  try {
    if (!from || !from.id) return;
    const k = "uinfo:" + from.id; const cur = await jget(kv, k, null);
    try { LANGC.set(String(from.id), { l: cur && cur.l && I18N[cur.l] ? cur.l : "en", has: !!(cur && cur.l), t: Date.now() }); } catch (e) { }
    const fn = from.first_name || "", ln = from.last_name || "", un = from.username || "", lg = from.language_code || "";
    const la = Math.floor(Date.now() / 86400000);
    const bid = curBotId();
    if (!cur || cur.fn !== fn || cur.ln !== ln || cur.un !== un || (lg && cur.lg !== lg) || cur.la !== la || (bid !== "primary" && cur.bot_id !== bid)) await kv.put(k, JSON.stringify({ fn: fn, ln: ln, un: un, lg: lg || (cur && cur.lg) || "", first: (cur && cur.first) || Date.now(), l: (cur && cur.l) || undefined, nu: (cur && cur.nu) || undefined, la: la, bot_id: bid !== "primary" ? bid : (cur && cur.bot_id) || undefined }));
  } catch (e) { }
}
async function trackUser(kv, uid) {
  try { if (await kv.get("uinfo:" + String(uid))) return; } catch (e) { }
  const users = await getUsers(kv);
  const k = String(uid);
  if (!users.includes(k)) {
    users.push(k);
    await kv.put("users", JSON.stringify(users));
    try { if (!(await kv.get("uinfo:" + k))) await kv.put("uinfo:" + k, JSON.stringify({ fn: "", ln: "", un: "", first: Date.now() })); } catch (e) { }
  }
}

// ---------- Referral program ----------
// A referral is attributed when a NEW user starts the bot via t.me/<bot>?start=ref_<uid>.
// It becomes successful when that user completes their first purchase; the referrer
// then gets REF_BONUS_CENTS on their store balance (store credit, not cash).
function refCostOf(p) {
  const c = parseInt(p.ref_cost || 0, 10);
  if (c >= 7 && c <= 20) return c;
  const pc = p.price_cents || 0;
  if (pc > 999) return pc < 2000 ? 50 : pc < 3000 ? 55 : pc < 4500 ? 60 : pc < 10000 ? 65 : 70;
  return pc < 200 ? 7 : pc < 400 ? 8 : pc < 800 ? 9 : 10;
}
async function refAvail(kv, uid) {
  const ok = parseInt((await kv.get("ref:ok:" + uid)) || "0", 10);
  const used = parseInt((await kv.get("ref:used:" + uid)) || "0", 10);
  return { ok: ok, used: used, avail: Math.max(0, ok - used) };
}
async function sendOffer(kv, chatId, uid) {
  try {
    const link = refLink(uid);
    const share = "https://t.me/share/url?url=" + encodeURIComponent(link) + "&text=" + encodeURIComponent("🎁 Join Batman Store: AI subscriptions at great prices. Use my link!");
    await send(chatId, tx("offer.new"), { reply_markup: kb([[{ text: tx("btn.offer_invite"), url: share }]]) });
    await send(chatId, tx("offer.double"), { reply_markup: kb([[btn(tx("menu.topup"), "topup")]]) });
  } catch (e) { }
}
async function buyRef(kv, uid, chatId, pid, cbId, from) {
  const p = await jget(kv, "prod:" + pid, null);
  if (!p || !p.active || !catShows(await catCfg(kv), p.name, folderOf(p))) { await answerCb(cbId, "Product no longer available"); return; }
  const stock = await jget(kv, "stock:" + pid, []);
  const instant = stock.length > 0;
  if (!instant && (p.supplier_stock || 0) <= 0) { await answerCb(cbId, "Out of stock"); await send(chatId, tx("buy.out_of_stock"), { reply_markup: kb([[btn(tx("btn.back_product"), "prod:" + pid)], [btn(tx("menu.products"), "catalog")]]) }); return; }
  if (await refTopBlocked(kv, uid)) {
    await answerCb(cbId, tx("buy.activate"));
    return send(chatId, tx("buy.reftop", { min: usd(REF_TOP_MIN_CENTS) }), { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  const cost = refCostOf(p);
  const balR = await getBal(kv, uid);
  if (balR <= 199) {
    await answerCb(cbId, "Balance too low");
    return send(chatId, tx("buyref.lowbal", { balance: usd(balR) }), { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  const r = await refAvail(kv, uid);
  if (r.avail < cost) {
    await answerCb(cbId, "Not enough referrals");
    return send(chatId, tx("buyref.short", { cost: cost, avail: r.avail }), { reply_markup: kb([[btn(tx("btn.invite_friends"), "referrals")], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  await kv.put("ref:used:" + uid, String(r.used + cost));
  const left = r.avail - cost;
  const buyerName = from ? ((from.first_name || "") + " " + (from.last_name || "")).trim() : "";
  const buyerUser = from && from.username ? "@" + from.username : "no-username";
  const admin = await getAdmin(kv);
  if (instant) {
    const unit = stock.shift();
    await kv.put("stock:" + pid, JSON.stringify(stock));
    const orders = await jget(kv, "orders:" + uid, []);
    orders.unshift({ pid: pid, name: p.name, price: 0, refs: cost, unit: unit, ts: Date.now() });
    await kv.put("orders:" + uid, JSON.stringify(orders.slice(0, 20)));
    await logEvent(kv, "Referral order (instant): " + p.name + " - " + cost + " referrals (buyer " + uid + ")");
    await answerCb(cbId, "Success ✅");
    await send(chatId, tx("buyref.done_instant", { name: esc(p.name), unit: esc(unit), cost: cost, left: left }));
    await confirmExtra(kv, chatId, p);
    if (admin) await sendAdmins(kv, "🎁 <b>Referral purchase (instant)</b>\nProduct: " + esc(p.name) + "\nPaid with " + cost + " referrals\nBuyer: " + esc(buyerName) + " " + esc(buyerUser) + " (" + uid + ")");
    return;
  }
  const oid = await newId(kv, "manual:");
  const order = { oid: oid, pid: pid, name: p.name, price: 0, refs: cost, uid: String(uid), buyer_name: buyerName, buyer_username: buyerUser, ts: Date.now(), status: "pending" };
  await kv.put("manual:" + oid, JSON.stringify(order));
  p.supplier_stock = (p.supplier_stock || 1) - 1;
  await kv.put("prod:" + pid, JSON.stringify(p));
  const orders = await jget(kv, "orders:" + uid, []);
  orders.unshift({ oid: oid, pid: pid, name: p.name, price: 0, refs: cost, manual: true, status: "pending", ts: Date.now() });
  await kv.put("orders:" + uid, JSON.stringify(orders.slice(0, 20)));
  await logEvent(kv, "Referral order #" + oid + ": " + p.name + " - " + cost + " referrals (buyer " + uid + ")");
  await answerCb(cbId, "Order received ✅");
  await send(chatId, tx("buyref.done", { name: esc(p.name), cost: cost, left: left }));
  await confirmExtra(kv, chatId, p);
  if (admin) {
    await sendAdmins(kv, "🎁 <b>New referral order #" + oid + "</b>\nProduct: " + esc(p.name) + "\nPaid with " + cost + " referrals (no balance used)\nBuyer: " + esc(buyerName) + " " + esc(buyerUser) + " (" + uid + ")\nSupplier stock left: " + p.supplier_stock,
      { reply_markup: kb([[btn("✅ Mark as delivered", "delivered:" + oid)]]) });
  }
}
function refLink(uid) { return "https://t.me/" + BOT_USERNAME + "?start=ref_" + uid; }
// 10+ successful referrals (friends who made their first purchase) waive the $5 minimum-balance rule.
// Second way to unlock: 10 friends JOINED through the user's link. The unlock is stored once as ref:unlock:<uid> and never removed.
const REF_UNLOCK_JOINS = 10;
async function effJoined(kv, uid) {
  const j = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10);
  const np = parseInt((await kv.get("ref:np:" + uid)) || "0", 10);
  return Math.max(0, j - np);
}
async function refWaiver(kv, uid, gc) {
  if (gc && !gc.refOn) return false;
  const need = gc ? gc.friends : REF_UNLOCK_JOINS;
  const st = await jget(kv, "ref:stats:" + uid, { count: 0, earned: 0 });
  if ((st.count || 0) >= need) return true;
  if (await kv.get("ref:unlock:" + uid)) return true;
  const j = await effJoined(kv, uid);
  if (j >= need) { await kv.put("ref:unlock:" + uid, "1"); return true; }
  return false;
}
async function gateText(kv, uid, bal, gc) {
  if (gc && gc.refTop) return gc.refLow ? tx("buy.refmin", { collected: usd(gc.rc || 0) }) : tx("buy.reftop", { min: usd(REF_TOP_MIN_CENTS) });
  gc = gc || (await gateCfg(kv));
  const j = await effJoined(kv, uid);
  return tx("buy.gate", { need: gc.friends, balance: usd(bal), joined: Math.min(j, gc.friends), topup_more: usd(Math.max(0, gc.minCents - bal)), link: refLink(uid), min: usd(gc.minCents) });
}
async function creditReferral(kv, uid) {
  const r = await jget(kv, "ref:referred:" + uid, null);
  if (!r || r.credited || r.paid) return;
  if (r.rstatus && r.rstatus !== "accepted") return;
  r.credited = true;
  await kv.put("ref:referred:" + uid, JSON.stringify(r));
  const nb = (await getBal(kv, r.referrer)) + REF_BONUS_CENTS;
  await kv.put("bal:" + r.referrer, String(nb));
  try { await kv.put("refcr:" + r.referrer, String(parseInt((await kv.get("refcr:" + r.referrer)) || "0", 10) + REF_BONUS_CENTS)); } catch (e) { }
  const st = await jget(kv, "ref:stats:" + r.referrer, { count: 0, earned: 0 });
  st.count += 1;
  st.earned += REF_BONUS_CENTS;
  await kv.put("ref:stats:" + r.referrer, JSON.stringify(st));
  await logEvent(kv, "Referral reward: " + usd(REF_BONUS_CENTS) + " to " + r.referrer + " (referral " + uid + " made their first purchase)");
  await send(r.referrer,
    tx("ref.reward", { bonus: usd(REF_BONUS_CENTS), balance: usd(nb), link: refLink(r.referrer) }),
    { reply_markup: kb([[btn(tx("btn.my_referrals"), "referrals"), btn(tx("menu.products"), "catalog")]]) });
}
let PM = { binance: true, bep20: false, addr: "", binid: "", guide: false, kbm: false, solana: false, saddr: "", btc: false, baddr: "", eth: false, eaddr: "", trx: false, taddr: "" };
const PAY_METHODS = [{ id: "binance", label: "Binance Pay" }, { id: "bep20", label: "USDT BEP20" }, { id: "solana", label: "SOL (Solana)" }, { id: "btc", label: "BTC (Bitcoin)" }, { id: "eth", label: "ETH (Ethereum)" }, { id: "trx", label: "TRX (Tron)" }];
async function loadPM(kv) {
  if (globalThis.__PM_AT && (Date.now() - globalThis.__PM_AT) < 10000) return;
  globalThis.__PM_AT = Date.now();
  try { STC = await getStatCfg(kv); } catch (e) {}
  const c = (await jget(kv, "config", null)) || {};
  const a = c.bep20_address ? String(c.bep20_address).trim() : "";
  const addr = /^0x[0-9a-fA-F]{40}$/.test(a) ? a : "";
  const pm = c.pm || {};
  PM.binid = c.binance_id || FALLBACK_BINANCE_ID;
  PM.guide = c.guide_on === true;
  PM.kbm = c.kbm === true;
  PM.gb = gbCfg(c).on;
  PM.addr = addr;
  PM.binance = (pm.binance === undefined ? true : !!pm.binance) && PM.binid !== "PENDING";
  PM.bep20 = (pm.bep20 === undefined ? !!addr : !!pm.bep20) && !!addr;
  const sa = c.solana_address ? String(c.solana_address).trim() : "";
  const saddr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sa) ? sa : "";
  PM.saddr = saddr;
  PM.solana = (pm.solana === undefined ? !!saddr : !!pm.solana) && !!saddr;
  const ba = c.btc_address ? String(c.btc_address).trim() : "";
  const baddr = /^(bc1[a-zA-HJ-NP-Z0-9]{25,60}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(ba) ? ba : "";
  PM.baddr = baddr;
  PM.btc = (pm.btc === undefined ? !!baddr : !!pm.btc) && !!baddr;
  const ea = c.eth_address ? String(c.eth_address).trim() : "";
  const eaddr = /^0x[0-9a-fA-F]{40}$/.test(ea) ? ea : "";
  PM.eaddr = eaddr;
  PM.eth = (pm.eth === undefined ? !!eaddr : !!pm.eth) && !!eaddr;
  const ta = c.trx_address ? String(c.trx_address).trim() : "";
  const taddr = /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(ta) ? ta : "";
  PM.taddr = taddr;
  PM.trx = (pm.trx === undefined ? !!taddr : !!pm.trx) && !!taddr;
  PM.cpm = cpmVisible(c);
  PM.packs = packsVisible(c);
}
// ---------------- Custom payment methods (admin-defined) ----------------
const DEFAULT_PACKS = [
  { id: "k1", name: "AI Pack", items: ["p2", "p66", "p50", "p1", "p94", "p21"], price: 999, on: true },
  { id: "k2", name: "Design Pack", items: ["p9", "p76", "p35", "p12", "p88"], price: 999, on: true },
  { id: "k3", name: "Productivity Pack", items: ["p62", "p73", "p14", "p20", "p31", "p16", "p36"], price: 999, on: true },
  { id: "k4", name: "Dev Pack", items: ["p34", "p29", "p54"], price: 999, on: true }];
function packsList(c) { const v = c && c.packs; if (Array.isArray(v)) return v.filter(function (k) { return k && k.id && k.name && Array.isArray(k.items); }); return DEFAULT_PACKS.slice(); }
function packsVisible(c) { return packsList(c).filter(function (k) { return k.on !== false && k.items.length >= 3 && k.price > 0; }).slice(0, 10); }
function packOrig(k, byId) { let t = 0; for (const pid of k.items) { const p = byId[pid]; if (!p || p.active === false || typeof p.price_cents !== "number") return -1; t += p.price_cents; } return t; }
function cpmList(c) { return Array.isArray(c && c.cpm) ? c.cpm.filter(function (m) { return m && m.id && m.name; }) : []; }
function cpmVisible(c) { return cpmList(c).filter(function (m) { return m.on !== false && m.addr; }).slice(0, 10); }
const CPM_ADDR_RE = /^[A-Za-z0-9_@.:\-]{3,120}$/;
function cpmInstr(m) {
  const parts = String(m.text || "").split("<id>");
  let t = "💳 <b>Top up with " + esc(m.name) + "</b>\n\n" + parts.map(function (p) { return p; }).join("<code>" + esc(m.addr) + "</code>");
  if (m.details) t += "\n\nℹ️ " + esc(m.details);
  t += "\n" + tx("topup.after_send");
  return t;
}
const PAY_CONJ = { ar: ["\u060c ", " \u0623\u0648 "], hi: [", ", " \u092f\u093e "], ru: [", ", " \u0438\u043b\u0438 "], fr: [", ", " ou "] };
function payPhrase(lang) {
  const parts = [];
  if (PM.binance) parts.push("Binance Pay");
  if (PM.bep20) parts.push("USDT (BEP20)");
  if (PM.solana) parts.push("SOL (Solana)");
  if (PM.btc) parts.push("BTC (Bitcoin)");
  if (PM.eth) parts.push("ETH (Ethereum)");
  if (PM.trx) parts.push("TRX (Tron)");
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  const cj = (lang && PAY_CONJ[lang]) || [", ", " or "];
  return parts.slice(0, -1).join(cj[0]) + cj[1] + parts[parts.length - 1];
}
function adaptDefault(key, t) {
  const nM = (PM.binance ? 1 : 0) + (PM.bep20 ? 1 : 0) + (PM.solana ? 1 : 0) + (PM.btc ? 1 : 0) + (PM.eth ? 1 : 0) + (PM.trx ? 1 : 0);
  const none = nM === 0;
  const ph = payPhrase();
  if (key === "welcome") {
    if (none) return t.replace("Top up with Binance (USDT) and your product is delivered automatically as soon as the payment is confirmed.\n", "");
    if (ph && ph !== "Binance Pay") return t.replace("Top up with Binance (USDT)", "Top up with " + ph);
    return t;
  }
  if (key === "topup.info") {
    if (PM.bep20 || PM.solana || PM.btc) return t.replace("\u26a0\ufe0f Pay only via Binance Pay (USDT). Never send to any other address.", "\u26a0\ufe0f Send only USDT, and only to the details shown in this message. Never send to any other address.");
    return t;
  }
  if (key === "topup.ask_ref") {
    if (PM.binance && (PM.bep20 || PM.solana || PM.btc)) return "Now send the <b>Binance Order ID</b> (Binance Pay), or the <b>TxID</b> or a <b>screenshot</b> of the transaction (crypto transfer):";
    if (!PM.binance && (PM.bep20 || PM.solana || PM.btc)) return "Now send the <b>TxID</b> of your transfer, or a <b>screenshot</b> of the transaction (you find the TxID in your wallet's transaction details):";
    return t;
  }
  if (key === "topup.short_ref") {
    if (PM.binance && (PM.bep20 || PM.solana || PM.btc)) return "\u274c That Order ID / TxID looks too short. Send it again, or send a screenshot of the transaction (or /cancel)";
    if (!PM.binance && (PM.bep20 || PM.solana || PM.btc)) return "\u274c That TxID looks too short. Send it again, or send a screenshot of the transaction (or /cancel)";
    return t;
  }
  if (key.indexOf("bc.") === 0 && /\.m$/.test(key)) {
    t = t.replace("Top up your balance with Binance Pay in a minute", "Top up your balance" + (ph ? " with " + ph : "") + " in a minute");
    t = t.replace("<b>Paying is easy:</b> Binance Pay, USDT, done.", "<b>Paying is easy:</b> " + (ph ? ph + ", done." : "top up, done."));
    t = t.replace("top up with Binance, browse", "top up" + (ph ? " with " + ph : "") + ", browse");
    return t;
  }
  return t;
}
async function getBep20(kv) {
  const c = await jget(kv, "config", null);
  const a = c && c.bep20_address ? String(c.bep20_address).trim() : "";
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? a : "";
}
async function getBinanceId(kv) {
  const c = await jget(kv, "config", null);
  return (c && c.binance_id) || FALLBACK_BINANCE_ID;
}

const BRANDS = [
  ["ChatGPT", ["chatgpt", "chat gpt", "openai"]],
  ["Claude", ["claude"]],
  ["Gemini / Google AI", ["gemini", "google ai"]],
  ["Grok", ["grok"]],
  ["CapCut", ["capcut"]],
  ["Netflix", ["netflix"]],
  ["Notion", ["notion"]],
  ["Prime Video", ["prime video", "amazon prime", "prime"]],
  ["YouTube", ["youtube"]],
  ["Spotify", ["spotify"]],
  ["Canva", ["canva"]],
  ["Cursor", ["cursor"]],
  ["ElevenLabs", ["elevenlabs"]],
  ["Figma", ["figma"]],
  ["Microsoft 365", ["microsoft", "office", "365"]],
  ["Zoom", ["zoom"]],
  ["Codex", ["codex"]],
  ["Miro", ["miro"]],
  ["Higgsfield", ["higgsfield"]],
  ["Lovable", ["lovable"]],
  ["OpenRouter", ["openrouter"]],
  ["Apple TV", ["apple tv"]],
  ["Surfshark", ["surfshark", "vpn"]],
  ["Mercury", ["mercury"]],
  ["Stripe", ["stripe"]],
  ["Wordwall", ["wordwall"]],
  ["AI Tools", ["runway", "manus", "gamma", "pangram", "wispr", "arize", "fin ia"]],
  ["Design Tools", ["framer", "mobbin", "magic patterns", "autodesk", "picsart"]],
  ["Dev Tools", ["langsmith", "sentry", "replit", "n8n", "railway", "warp", "posthog", "jetbrains"]],
  ["Productivity", ["textexpander", "readwise", "granola", "supercut", "ilovepdf", "airtable", "linear", "jam team"]],
  ["Learning", ["skillshare", "udemy", "duolingo", "scribd", "waking up", "elevenreader"]],
];
function brandOf(name) {
  const n = String(name || "").toLowerCase();
  for (const b of BRANDS) { for (const k of b[1]) { if (n.indexOf(k) >= 0) return b[0]; } }
  return "Other";
}
// One category description used by the bot menu (label, icon, color).
const CAT_SHORT = { "Gemini / Google AI": "Gemini", "Design Tools": "Design", "Dev Tools": "Dev", "Microsoft 365": "Microsoft" };
const CAT_GROUPS = {
  ai: { icon: "🤖", style: "primary", col: "#4f46e5", list: ["ChatGPT", "Claude", "Gemini / Google AI", "Grok", "Codex", "Cursor", "Higgsfield", "Lovable", "OpenRouter", "AI Tools"] },
  media: { icon: "🎬", style: "danger", col: "#e11d48", list: ["CapCut", "Netflix", "Prime Video", "YouTube", "Apple TV", "Spotify", "ElevenLabs"] },
  design: { icon: "🎨", style: "", col: "#f59e0b", list: ["Canva", "Figma", "Miro", "Design Tools"] },
  work: { icon: "💼", style: "success", col: "#16a34a", list: ["Notion", "Microsoft 365", "Zoom", "Productivity", "Stripe", "Mercury"] },
  dev: { icon: "🛠", style: "primary", col: "#0891b2", list: ["Dev Tools"] },
  sec: { icon: "🔒", style: "success", col: "#0d9488", list: ["Surfshark"] },
  learn: { icon: "📚", style: "danger", col: "#7c3aed", list: ["Learning", "Wordwall"] },
};
function catInfo(b) {
  let g = null;
  for (const k of Object.keys(CAT_GROUPS)) { if (CAT_GROUPS[k].list.indexOf(b) >= 0) { g = CAT_GROUPS[k]; break; } }
  if (!g) g = { icon: "📦", style: "", col: "#6b7280" };
  return { icon: g.icon, style: g.style, col: g.col, label: CAT_SHORT[b] || b };
}
function catLabel(b, n) { const i = catInfo(b); return i.icon + " " + i.label + "  " + n; }
function folderOf(p) { return (p && p.folder) ? p.folder : brandOf(p ? p.name : ""); }
async function getConfig(kv) { return (await jget(kv, "config", {})) || {}; }
async function logEvent(kv, text) {
  const logs = await jget(kv, "logs", []);
  logs.unshift({ ts: Date.now(), text: String(text).slice(0, 200) });
  await kv.put("logs", JSON.stringify(logs.slice(0, 60)));
}

// ---------- Store Stats screen (public, owner-configurable) ----------
// Defaults: screen OFF, every line shows LIVE numbers, nothing typed.
// The owner can type his own figures per line (he also sells outside Telegram).
const STATLINES = [
  ["sold", "\ud83d\uded2", "Total sold"],
  ["users", "\ud83d\udc65", "Users"],
  ["rating", "\u2b50", "Rating"],
  ["orders", "\ud83d\udce6", "Manual orders"],
  ["ok", "\u2705", "Delivered orders"],
  ["bad", "\u23f3", "Pending orders"],
];
let STC = { on: 0, lines: {} };
async function getStatCfg(kv) {
  const c = await jget(kv, "statcfg", null);
  return { on: c && c.on ? 1 : 0, lines: (c && c.lines) || {} };
}
async function statLive(kv) {
  const out = {};
  out.sold = String(parseInt((await kv.get("sales")) || "0", 10) || 0);
  out.users = String((await jget(kv, "users", [])).length);
  out.rating = "No ratings yet";
  const ol = await kv.list({ prefix: "manual:" });
  const names = (ol && ol.keys ? ol.keys : []).map(function (k) { return k.name; });
  let m = {};
  if (names.length) {
    if (typeof kv.__mget === "function") m = await kv.__mget(names);
    else for (const n of names) { const v = await kv.get(n); if (v != null) m[n] = v; }
  }
  let tot = 0, del = 0;
  for (const n of names) { const o = pj(m[n], null); if (!o) continue; tot++; if (o.status === "delivered") del++; }
  out.orders = String(tot);
  out.ok = String(del);
  out.bad = String(tot - del);
  return out;
}
function statLineVal(cfg, live, k) {
  const l = (cfg.lines || {})[k] || {};
  if (l.mode === "typed" && l.val !== undefined && String(l.val) !== "") return String(l.val).slice(0, 40);
  return live[k];
}

// ---------- Customizable Daily Gift Box Engine (prizes + exact drop rates %) ----------
const GB_LABELS = {
  ar: "🎁 صندوق الهدية",
  en: "🎁 Gift Box",
  fr: "🎁 Boîte Cadeau",
  ru: "🎁 Подарочный бокс",
  hi: "🎁 गिफ्ट बॉक्स"
};
function gbCfg(cfg) {
  const g = (cfg && cfg.giftbox) || null;
  if (!g) {
    return {
      on: true,
      cooldown_hours: 24,
      min_refs: 0,
      prizes: [
        { cents: 5, weight: 50 },
        { cents: 10, weight: 30 },
        { cents: 25, weight: 15 },
        { cents: 50, weight: 4 },
        { cents: 100, weight: 1 }
      ]
    };
  }
  const prizes = Array.isArray(g.prizes) ? g.prizes.map(function (p) {
    return {
      cents: Math.max(0, Math.min(100000, Math.round(Number(p && p.cents) || 0))),
      weight: Math.max(0, Math.min(100000, Number(p && p.weight) || 0))
    };
  }).filter(function (p) { return p.weight > 0; }).slice(0, 20) : [];
  return {
    on: g.on !== false,
    cooldown_hours: Math.max(1, Math.min(720, parseInt(g.cooldown_hours, 10) || 24)),
    min_refs: Math.max(0, Math.min(100, parseInt(g.min_refs, 10) || 0)),
    prizes: prizes.length ? prizes : [{ cents: 5, weight: 100 }]
  };
}
function gbMenuBtnLabel() {
  try {
    const au = curActorUid();
    const lc = au ? LANGC.get(String(au)) : null;
    return GB_LABELS[(lc && lc.l) || "en"] || GB_LABELS.en;
  } catch (e) { return GB_LABELS.en; }
}
function gbRollPrize(prizes) {
  let total = 0;
  for (const p of prizes) total += Number(p.weight) || 0;
  if (!(total > 0)) return prizes[0] || { cents: 0, weight: 100 };
  const u32 = new Uint32Array(1);
  crypto.getRandomValues(u32);
  let r = (u32[0] / 4294967296) * total;
  for (const p of prizes) {
    r -= Number(p.weight) || 0;
    if (r <= 0) return p;
  }
  return prizes[prizes.length - 1];
}
async function gbSendScreen(kv, chatId, uid, mid) {
  const cfg = await getConfig(kv);
  const g = gbCfg(cfg);
  const lang = await langOf(uid);
  const L = {
    ar: {
      off: "🎁 صندوق الهدية متوقف حالياً.",
      title: "🎁 <b>صندوق الهدية اليومي</b>",
      sub: "افتح الصندوق واربح رصيداً فورياً للشراء من المتجر!",
      prizes: "🎯 <b>الجوائز المتاحة ونسبة السقوط:</b>",
      empty: "حظ أوفر المرة القادمة",
      streak: "🔥 سلسلتك المتتالية",
      ready: "✅ صندوقك جاهز للفتح الآن!",
      wait: "⏳ لقد فتحت صندوقك بالفعل! متبقي:",
      needRef: "👥 تحتاج إلى <b>{n}</b> إحالة مقبولة على الأقل لفتح الصندوق (لديك حالياً: {cur}).",
      btnOpen: "🎁 افتح صندوق الهدية الآن!",
      btnShop: "🛍 تسوّق برصيدك",
      btnRef: "🎁 ادعُ أصدقاءك",
      btnBack: "◀️ القائمة الرئيسية"
    },
    fr: {
      off: "🎁 La Boîte Cadeau est actuellement désactivée.",
      title: "🎁 <b>Boîte Cadeau Quotidienne</b>",
      sub: "Ouvrez votre boîte et gagnez du solde instantané pour la boutique !",
      prizes: "🎯 <b>Récompenses possibles :</b>",
      empty: "Plus de chance la prochaine fois",
      streak: "🔥 Série actuelle",
      ready: "✅ Votre boîte est prête à être ouverte !",
      wait: "⏳ Déjà ouverte ! Prochaine boîte dans :",
      needRef: "👥 Vous devez avoir au moins <b>{n}</b> parrainage(s) (actuel : {cur}).",
      btnOpen: "🎁 Ouvrir la Boîte Cadeau !",
      btnShop: "🛍 Boutique",
      btnRef: "🎁 Inviter des amis",
      btnBack: "◀️ Menu principal"
    },
    ru: {
      off: "🎁 Подарочный бокс временно отключён.",
      title: "🎁 <b>Ежедневный Подарочный Бокс</b>",
      sub: "Откройте бокс и получите мгновенный бонус на баланс магазина!",
      prizes: "🎯 <b>Возможные награды:</b>",
      empty: "Повезёт в следующий раз",
      streak: "🔥 Ваша серия",
      ready: "✅ Ваш бокс готов к открытию!",
      wait: "⏳ Уже открыто! Следующий бокс через:",
      needRef: "👥 Нужно минимум <b>{n}</b> реферал(ов) (сейчас: {cur}).",
      btnOpen: "🎁 Открыть Подарочный Бокс!",
      btnShop: "🛍 В магазин",
      btnRef: "🎁 Пригласить друзей",
      btnBack: "◀️ Главное меню"
    },
    hi: {
      off: "🎁 गिफ्ट बॉक्स अभी बंद है।",
      title: "🎁 <b>डेली गिफ्ट बॉक्स</b>",
      sub: "बॉक्स खोलें और स्टोर में खरीदारी के लिए तुरंत बैलेंस जीतें!",
      prizes: "🎯 <b>उपलब्ध इनाम:</b>",
      empty: "अगली बार बेहतर किस्मत",
      streak: "🔥 आपकी स्ट्रीक",
      ready: "✅ आपका गिफ्ट बॉक्स खुलने के लिए तैयार है!",
      wait: "⏳ पहले ही खोला जा चुका है! अगला बॉक्स:",
      needRef: "👥 खोलने के लिए कम से कम <b>{n}</b> रेफरल चाहिए (अभी: {cur})।",
      btnOpen: "🎁 अभी गिफ्ट बॉक्स खोलें!",
      btnShop: "🛍 शॉपिंग करें",
      btnRef: "🎁 दोस्तों को बुलाएँ",
      btnBack: "◀️ मुख्य मेनू"
    },
    en: {
      off: "🎁 Gift Box is currently disabled.",
      title: "🎁 <b>Daily Gift Box</b>",
      sub: "Open your box and win instant store credit!",
      prizes: "🎯 <b>Possible Rewards & Drop Rates:</b>",
      empty: "Better luck next time",
      streak: "🔥 Current Streak",
      ready: "✅ Your Gift Box is ready to open!",
      wait: "⏳ Already claimed! Next box in:",
      needRef: "👥 You need at least <b>{n}</b> referral(s) to open (current: {cur}).",
      btnOpen: "🎁 Open Gift Box Now!",
      btnShop: "🛍 Shop With Balance",
      btnRef: "🎁 Invite Friends",
      btnBack: "◀️ Main Menu"
    }
  }[lang] || null;
  const T = L || { off: "🎁 Gift Box is currently disabled.", title: "🎁 <b>Daily Gift Box</b>", sub: "Open your box and win instant store credit!", prizes: "🎯 <b>Possible Rewards:</b>", empty: "Better luck next time", streak: "🔥 Streak", ready: "✅ Ready!", wait: "⏳ Next box in:", needRef: "👥 Need {n} refs ({cur})", btnOpen: "🎁 Open Gift Box Now!", btnShop: "🛍 Shop", btnRef: "🎁 Invite", btnBack: "◀️ Main Menu" };
  if (!g.on) return editOrSend(chatId, mid, T.off, { reply_markup: kb([[btn(T.btnBack, "menu")]]) });

  const totalW = g.prizes.reduce(function (a, b) { return a + (Number(b.weight) || 0); }, 0) || 1;
  const pLines = g.prizes.map(function (p) {
    const pct = ((Number(p.weight) || 0) * 100 / totalW);
    const pctStr = pct % 1 === 0 ? pct.toFixed(0) : pct.toFixed(1);
    const lbl = p.cents > 0 ? ("<b>" + usd(p.cents) + "</b>") : T.empty;
    return "• " + lbl + "  (<code>" + pctStr + "%</code>)";
  }).join("\n");

  const rec = await jget(kv, "gb:last:" + uid, { ts: 0, streak: 0, total_cents: 0, opens: 0 });
  const cdMs = g.cooldown_hours * 3600000;
  const remMs = (rec.ts || 0) + cdMs - Date.now();
  const rows = [];
  let statusLine = T.ready;
  if (remMs > 0) {
    const hrs = Math.floor(remMs / 3600000);
    const mins = Math.max(1, Math.ceil((remMs % 3600000) / 60000));
    statusLine = T.wait + " <b>" + hrs + "h " + mins + "m</b>";
    rows.push([btn(T.btnShop, "catalog", "primary")]);
  } else if (g.min_refs > 0) {
    const rj = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10) || 0;
    const ra = await refAvail(kv, uid);
    const curR = Math.max(rj, ra.ok || 0);
    if (curR < g.min_refs) {
      statusLine = T.needRef.replace("{n}", String(g.min_refs)).replace("{cur}", String(curR));
      rows.push([btn(T.btnRef, "referrals", "primary")]);
    } else {
      rows.push([btn(T.btnOpen, "giftbox_open", "success")]);
    }
  } else {
    rows.push([btn(T.btnOpen, "giftbox_open", "success")]);
  }
  rows.push([btn(T.btnBack, "menu")]);
  const msgText = T.title + "\n" + T.sub + "\n\n" + T.prizes + "\n" + pLines +
    (rec.streak > 0 ? ("\n\n" + T.streak + ": <b>" + rec.streak + "</b>") : "") +
    "\n\n" + statusLine;
  return editOrSend(chatId, mid, msgText, { _nt: 1, reply_markup: kb(rows) });
}
async function gbOpenBox(kv, chatId, uid, mid, cbId) {
  const cfg = await getConfig(kv);
  const g = gbCfg(cfg);
  const lang = await langOf(uid);
  if (!g.on) return answerCb(cbId, ({ ar: "🎁 صندوق الهدية متوقف حالياً", fr: "🎁 Boîte Cadeau désactivée", ru: "🎁 Подарочный бокс отключён", hi: "🎁 गिफ्ट बॉक्स बंद है", en: "🎁 Gift Box is OFF" }[lang] || "🎁 Gift Box is OFF"), true);
  const rec = await jget(kv, "gb:last:" + uid, { ts: 0, streak: 0, total_cents: 0, opens: 0 });
  const cdMs = g.cooldown_hours * 3600000;
  const now = Date.now();
  if (rec.ts && (now - rec.ts) < cdMs) {
    const remMs = rec.ts + cdMs - now;
    const hrs = Math.floor(remMs / 3600000);
    const mins = Math.max(1, Math.ceil((remMs % 3600000) / 60000));
    await answerCb(cbId, "⏳ " + hrs + "h " + mins + "m", true);
    return gbSendScreen(kv, chatId, uid, mid);
  }
  if (g.min_refs > 0) {
    const rj = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10) || 0;
    const ra = await refAvail(kv, uid);
    if (Math.max(rj, ra.ok || 0) < g.min_refs) {
      const nrToast = { ar: "تحتاج " + g.min_refs + " إحالات", fr: "Il faut " + g.min_refs + " parrainages", ru: "Нужно " + g.min_refs + " рефералов", hi: g.min_refs + " रेफरल चाहिए", en: "Need " + g.min_refs + " referrals" }[lang] || ("Need " + g.min_refs + " referrals");
      await answerCb(cbId, nrToast, true);
      return gbSendScreen(kv, chatId, uid, mid);
    }
  }
  await answerCb(cbId, "🎁 ...");
  const won = gbRollPrize(g.prizes);
  const cents = Math.max(0, Math.round(Number(won.cents) || 0));
  const newStreak = (rec.ts && (now - rec.ts) <= cdMs * 2.2) ? ((rec.streak || 0) + 1) : 1;
  await kv.put("gb:last:" + uid, JSON.stringify({
    ts: now,
    streak: newStreak,
    total_cents: (rec.total_cents || 0) + cents,
    opens: (rec.opens || 0) + 1
  }));
  let nb = await getBal(kv, uid);
  if (cents > 0) {
    nb += cents;
    await kv.put("bal:" + uid, String(nb));
    const prevGbBonus = parseInt((await kv.get("gb:bonus:" + uid)) || "0", 10) || 0;
    await kv.put("gb:bonus:" + uid, String(prevGbBonus + cents));
  }
  const st = await jget(kv, "gb:stats", { opens: 0, total_given_cents: 0 });
  st.opens = (st.opens || 0) + 1;
  st.total_given_cents = (st.total_given_cents || 0) + cents;
  await kv.put("gb:stats", JSON.stringify(st));
  await logEvent(kv, "Gift Box opened by " + uid + ": +" + usd(cents) + " (streak " + newStreak + ")");

  const winMsgs = {
    ar: cents > 0
      ? ("🎉 <b>مبروك! فتحت صندوق الهدية!</b>\n\n🎁 ربحت: <b>+" + usd(cents) + "</b>\n💰 رصيدك الآن: <b>" + usd(nb) + "</b>\n🔥 سلسلتك: <b>" + newStreak + "</b>\n\n👇 استعمل رصيدك للشراء الآن أو اشحن الفرق!")
      : ("🎁 <b>فتحت صندوق الهدية!</b>\n\n😅 حظ أوفر في المرة القادمة! ارجع بعد <b>" + g.cooldown_hours + " ساعة</b> لمحاولة جديدة.\n💰 رصيدك الحالي: <b>" + usd(nb) + "</b>"),
    fr: cents > 0
      ? ("🎉 <b>Félicitations ! Boîte Cadeau ouverte !</b>\n\n🎁 Vous avez gagné : <b>+" + usd(cents) + "</b>\n💰 Votre solde : <b>" + usd(nb) + "</b>\n🔥 Série : <b>" + newStreak + "</b>")
      : ("🎁 <b>Boîte Cadeau ouverte !</b>\n\n😅 Plus de chance dans <b>" + g.cooldown_hours + "h</b> !\n💰 Votre solde : <b>" + usd(nb) + "</b>"),
    ru: cents > 0
      ? ("🎉 <b>Поздравляем! Вы открыли бокс!</b>\n\n🎁 Выигрыш: <b>+" + usd(cents) + "</b>\n💰 Ваш баланс: <b>" + usd(nb) + "</b>\n🔥 Серия: <b>" + newStreak + "</b>")
      : ("🎁 <b>Бокс открыт!</b>\n\n😅 Повезёт через <b>" + g.cooldown_hours + " ч.</b>!\n💰 Баланс: <b>" + usd(nb) + "</b>"),
    hi: cents > 0
      ? ("🎉 <b>बधाई हो! गिफ्ट बॉक्स खुल गया!</b>\n\n🎁 आपने जीते: <b>+" + usd(cents) + "</b>\n💰 आपका बैलेंस: <b>" + usd(nb) + "</b>\n🔥 स्ट्रीक: <b>" + newStreak + "</b>")
      : ("🎁 <b>गिफ्ट बॉक्स खुल गया!</b>\n\n😅 अगली बार बेहतर किस्मत! <b>" + g.cooldown_hours + " घंटे</b> बाद फिर कोशिश करें।"),
    en: cents > 0
      ? ("🎉 <b>Congrats! You opened the Gift Box!</b>\n\n🎁 You won: <b>+" + usd(cents) + "</b>\n💰 New Balance: <b>" + usd(nb) + "</b>\n🔥 Streak: <b>" + newStreak + "</b>\n\n👇 Use your credit to buy now or top up the difference!")
      : ("🎁 <b>Gift Box Opened!</b>\n\n😅 Better luck next time! Come back in <b>" + g.cooldown_hours + "h</b> for another free box.\n💰 Balance: <b>" + usd(nb) + "</b>")
  };
  const shopLbl = { ar: "🛍 اشترِ الآن برصيدك", fr: "🛍 Acheter maintenant", ru: "🛍 Купить сейчас", hi: "🛍 अभी खरीदें", en: "🛍 Shop Now" }[lang] || "🛍 Shop Now";
  const topLbl = { ar: "➕ شحن الرصيد", fr: "➕ Recharger", ru: "➕ Пополнить", hi: "➕ रिचार्ज", en: "➕ Top Up" }[lang] || "➕ Top Up";
  const backLbl = { ar: "◀️ القائمة الرئيسية", fr: "◀️ Menu", ru: "◀️ Меню", hi: "◀️ मेनू", en: "◀️ Main Menu" }[lang] || "◀️ Main Menu";
  return editOrSend(chatId, mid, winMsgs[lang] || winMsgs.en, {
    _nt: 1,
    reply_markup: kb([[btn(shopLbl, "catalog", "success"), btn(topLbl, "topup", "primary")], [btn(backLbl, "menu")]])
  });
}

// ---------- Smart FAQ Auto-Responder Before Human Support (5 Languages) ----------
function defaultFaqItems() {
  return [
    {
      id: "f1",
      q: {
        ar: "⚡ كيف أفعّل الاشتراك بعد الشراء؟",
        en: "⚡ How do I activate my subscription after buying?",
        fr: "⚡ Comment activer mon abonnement après l'achat ?",
        ru: "⚡ Как активировать подписку после покупки?",
        hi: "⚡ खरीदने के बाद सब्सक्रिप्शन कैसे एक्टिवेट करें?"
      },
      a: {
        ar: "✅ مباشرة بعد الشراء، المنتجات الفورية تصلك في الدردشة في نفس الثانية.\nأما الطلبات اليدوية (مثل التفعيل على إيميلك) فيتم تنفيذها خلال دقائق قليلة — فقط أرسل إيميلك عند الطلب واتبع التعليمات.",
        en: "✅ Instant products are delivered automatically in chat within seconds.\nManual activations (on your own email) are completed within a few minutes — just follow the instructions sent after checkout.",
        fr: "✅ Les produits instantanés sont livrés automatiquement en quelques secondes.\nLes activations manuelles prennent quelques minutes — suivez simplement les instructions reçues.",
        ru: "✅ Мгновенные товары приходят в чат за секунды.\nРучная активация занимает несколько минут — просто следуйте инструкциям после заказа.",
        hi: "✅ इंस्टेंट उत्पाद कुछ ही सेकंड में चैट में मिल जाते हैं।\nमैनुअल एक्टिवेशन में कुछ मिनट लगते हैं — ऑर्डर के बाद दिए गए निर्देशों का पालन करें।"
      }
    },
    {
      id: "f2",
      q: {
        ar: "🛡️ هل يوجد ضمان على المنتجات؟",
        en: "🛡️ Do products come with a warranty?",
        fr: "🛡️ Les produits ont-ils une garantie ?",
        ru: "🛡️ Есть ли гарантия на товары?",
        hi: "🛡️ क्या सभी उत्पादों पर वारंटी है?"
      },
      a: {
        ar: "🛡️ نعم! جميع منتجاتنا واشتراكاتنا مضمونة طوال مدة الاشتراك كاملة.\nفي حال واجهت أي مشكلة، تواصل معنا مع رقم الطلب وسنقوم بالتعويض أو الحل فوراً.",
        en: "🛡️ Yes! All our subscriptions include a full-duration warranty.\nIf you ever face an issue, contact us with your Order ID and we will fix or replace it promptly.",
        fr: "🛡️ Oui ! Tous nos abonnements incluent une garantie sur toute la durée.\nEn cas de souci, contactez-nous avec votre numéro de commande pour un remplacement rapide.",
        ru: "🛡️ Да! На все подписки действует гарантия на весь срок.\nПри любой проблеме напишите нам номер заказа — мы быстро всё решим.",
        hi: "🛡️ हाँ! हमारे सभी सब्सक्रिप्शन पर पूरी अवधि की वारंटी मिलती है।\nकिसी भी समस्या के लिए अपना ऑर्डर नंबर भेजकर हमसे संपर्क करें।"
      }
    },
    {
      id: "f3",
      q: {
        ar: "💳 كيف أشحن رصيدي في البوت؟",
        en: "💳 How do I top up my wallet balance?",
        fr: "💳 Comment recharger mon solde ?",
        ru: "💳 Как пополнить баланс?",
        hi: "💳 मैं अपना वॉलेट बैलेंस कैसे रिचार्ज करूँ?"
      },
      a: {
        ar: "💳 اضغط على زر <b>➕ شحن الرصيد</b> من القائمة الرئيسية، اختر الشبكة المناسبة (USDT BEP20 / SOL / TRX / BTC...)، أرسل المبلغ ثم اضغط <b>✅ إرسال إثبات الدفع</b> وأدخل المبلغ والـ TxID أو صورة الوصل ليتم شحن رصيدك بسرعة!",
        en: "💳 Tap <b>➕ Top Up</b> from the main menu, pick your preferred crypto network, send the payment, then tap <b>✅ Submit a top-up</b> and enter your amount + TxID / screenshot.",
        fr: "💳 Appuyez sur <b>➕ Recharger</b>, choisissez votre réseau crypto, envoyez le paiement puis envoyez le montant + TxID ou capture d'écran.",
        ru: "💳 Нажмите <b>➕ Пополнить</b> в главном меню, выберите сеть, отправьте перевод и отправьте сумму + TxID или скриншот.",
        hi: "💳 मुख्य मेनू से <b>➕ टॉप अप</b> दबाएँ, नेटवर्क चुनें, पेमेंट भेजें और अमाउंट + TxID या स्क्रीनशॉट सबमिट करें।"
      }
    },
    {
      id: "f4",
      q: {
        ar: "⏳ كم يستغرق قبول الشحن أو التسليم؟",
        en: "⏳ How fast are top-ups & deliveries processed?",
        fr: "⏳ Combien de temps prend la validation ?",
        ru: "⏳ Как быстро подтверждается пополнение и доставка?",
        hi: "⏳ रिचार्ज और डिलीवरी में कितना समय लगता है?"
      },
      a: {
        ar: "⚡ التسليم الفوري: <b>أقل من ثانية واحدة</b>.\n💳 مراجعة الشحن والطلبات اليدوية: غالباً خلال <b>1 إلى 10 دقائق</b>. نعمل يومياً لخدمتك بأسرع وقت!",
        en: "⚡ Instant stock: <b>less than 1 second</b>.\n💳 Top-up verification & manual orders: usually <b>1–10 minutes</b>.",
        fr: "⚡ Stock instantané : <b>moins d'1 seconde</b>.\n💳 Vérification recharge & commandes manuelles : généralement <b>1 à 10 minutes</b>.",
        ru: "⚡ Мгновенные товары: <b>менее 1 секунды</b>.\n💳 Проверка пополнения и ручные заказы: обычно <b>1–10 минут</b>.",
        hi: "⚡ इंस्टेंट स्टॉक: <b>1 सेकंड से कम</b>।\n💳 टॉप-अप और मैनुअल ऑर्डर: आमतौर पर <b>1–10 मिनट</b>।"
      }
    }
  ];
}
function faqCfg(cfg) {
  const f = (cfg && cfg.faq) || null;
  if (!f) return { on: true, items: defaultFaqItems() };
  const items = Array.isArray(f.items) ? f.items.map(function (it, idx) {
    const q = typeof it.q === "object" && it.q ? it.q : { ar: String(it.q || ""), en: String(it.q || "") };
    const a = typeof it.a === "object" && it.a ? it.a : { ar: String(it.a || ""), en: String(it.a || "") };
    return { id: String(it.id || ("f" + (idx + 1))).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || ("f" + (idx + 1)), q: q, a: a };
  }).filter(function (it) { return Object.values(it.q).some(function (v) { return String(v || "").trim().length > 0; }); }).slice(0, 15) : [];
  return { on: f.on !== false, items: items };
}
function faqPickLang(obj, lang) {
  if (!obj || typeof obj !== "object") return String(obj || "");
  return String(obj[lang] || obj.en || obj.ar || obj.fr || obj.ru || obj.hi || "").trim();
}
async function faqSendMenu(kv, chatId, uid, mid) {
  const cfg = await getConfig(kv);
  const f = faqCfg(cfg);
  if (!f.on || !f.items.length) {
    await kv.put("state:" + uid, JSON.stringify({ step: "support" }));
    return editOrSend(chatId, mid, tx("support.prompt"), { reply_markup: kb([[btn(tx("btn.cancel"), "cancel")]]) });
  }
  const lang = await langOf(uid);
  const T = {
    ar: { title: "🤖 <b>المساعد الذكي والأسئلة الشائعة</b>\n\nاختر سؤالك للحصول على إجابة فورية، أو اضغط بالأسفل للتحدث مع فريق الدعم مباشرة:", human: "💬 التحدث مع الدعم البشري مباشرة", back: "◀️ القائمة الرئيسية" },
    fr: { title: "🤖 <b>Aide Instantanée (FAQ)</b>\n\nChoisissez une question pour une réponse immédiate, ou contactez notre support humain ci-dessous :", human: "💬 Parler au support humain", back: "◀️ Menu principal" },
    ru: { title: "🤖 <b>Быстрая помощь (FAQ)</b>\n\nВыберите вопрос для мгновенного ответа или напишите оператору ниже:", human: "💬 Написать в поддержку", back: "◀️ Главное меню" },
    hi: { title: "🤖 <b>स्मार्ट सहायता (FAQ)</b>\n\nतुरंत उत्तर पाने के लिए प्रश्न चुनें, या नीचे सपोर्ट टीम से बात करें:", human: "💬 सपोर्ट टीम से बात करें", back: "◀️ मुख्य मेनू" },
    en: { title: "🤖 <b>Instant Help & FAQ</b>\n\nTap a question for an instant answer, or tap below to message human support:", human: "💬 Message Human Support", back: "◀️ Main Menu" }
  }[lang] || { title: "🤖 <b>Instant Help & FAQ</b>\n\nTap a question for an instant answer, or message support below:", human: "💬 Message Human Support", back: "◀️ Main Menu" };

  const rows = f.items.map(function (it) {
    return [btn(faqPickLang(it.q, lang).slice(0, 60), "faq:" + it.id, "")];
  });
  rows.push([btn(T.human, "support_human", "primary")]);
  rows.push([btn(T.back, "menu")]);
  return editOrSend(chatId, mid, T.title, { _nt: 1, reply_markup: kb(rows) });
}
async function faqSendAnswer(kv, chatId, uid, mid, fid) {
  const cfg = await getConfig(kv);
  const f = faqCfg(cfg);
  const item = f.items.find(function (x) { return x.id === fid; });
  if (!item) return faqSendMenu(kv, chatId, uid, mid);
  const lang = await langOf(uid);
  const T = {
    ar: { shop: "🛍 تصفح المنتجات", topup: "➕ شحن الرصيد", human: "💬 مازلت أحتاج الدعم البشري", back: "◀️ كل الأسئلة الشائعة" },
    fr: { shop: "🛍 Boutique", topup: "➕ Recharger", human: "💬 Contacter le support", back: "◀️ Toutes les questions" },
    ru: { shop: "🛍 Товары", topup: "➕ Пополнить", human: "💬 Написать в поддержку", back: "◀️ Все вопросы" },
    hi: { shop: "🛍 उत्पाद देखें", topup: "➕ रिचार्ज", human: "💬 सपोर्ट से बात करें", back: "◀️ सभी प्रश्न" },
    en: { shop: "🛍 Browse Products", topup: "➕ Top Up", human: "💬 Still Need Human Support", back: "◀️ All FAQs" }
  }[lang] || { shop: "🛍 Products", topup: "➕ Top Up", human: "💬 Human Support", back: "◀️ All FAQs" };
  const qTxt = esc(faqPickLang(item.q, lang));
  const aTxt = faqPickLang(item.a, lang);
  return editOrSend(chatId, mid, "<b>" + qTxt + "</b>\n\n" + aTxt, {
    _nt: 1,
    reply_markup: kb([
      [btn(T.shop, "catalog", "success"), btn(T.topup, "topup", "primary")],
      [btn(T.human, "support_human", "")],
      [btn(T.back, "support", "")]
    ])
  });
}

// ---------- Buyer UI ----------
function mainMenu() {
  const rows = [
    [btn(tx("menu.products"), "catalog", "primary"), btn(tx("menu.packs"), "packs")],
    [btn(tx("menu.balance"), "balance", "primary"), btn(tx("menu.topup"), "topup")],
    [btn(tx("menu.orders"), "orders", "success"), btn(tx("menu.invite"), "referrals", "success")],
    [btn(tx("menu.support"), "support", "")],
    [btn(KB_LANG, "langmenu", "")],
  ];
  if (PM.gb) rows.splice(3, 0, [btn(gbMenuBtnLabel(), "giftbox", "success")]);
  // Owner-ordered highlight (2026-12-03): the AI Pack as the best seller, full width on top.
  // Shown only while that pack is visible; name and price always live.
  const hot = (PM.packs || []).filter(function (k) { return k.id === "k1"; })[0];
  if (hot) rows.unshift([btn(tx("menu.hot", { name: "💎 " + hot.name, price: usd(hot.price) }), "pack:" + hot.id, "success")]);
  if (STC.on) rows.splice(rows.length - 1, 0, [btn(tx("menu.stats"), "stats", "")]);
  return kb(rows);
}
async function welcomeText(kv) {
  const cfg = await getConfig(kv);
  if (cfg.welcome) return cfg.welcome;
  return tx("welcome");
}
let LASTSNAP = null;
async function getSnap(kv) {
  try {
    let snap = await kv.get("catcache", "json");
    if (!snap || !snap.list) {
      const built = await buildCatalog(kv);
      if (built.list && built.list.length) { snap = built; try { await kv.put("catcache", JSON.stringify(snap), { expirationTtl: 3600 }); } catch (e) { } }
      else if (LASTSNAP && LASTSNAP.list && LASTSNAP.list.length) return LASTSNAP; // rebuild came back empty (KV lag); keep the last good catalog
      else snap = built;
    }
    LASTSNAP = snap;
    return snap;
  } catch (e) {
    if (LASTSNAP) return LASTSNAP; // KV limit reached: show the last known catalog instead of failing
    throw e;
  }
}
// The bot menu reads the catalog snapshot (catcache): one KV read instead of one per product.
async function confirmExtra(kv, chatId, p) {
  try {
    let t = String(p.confirm_msg || "").trim();
    if (!t) { const m = await jget(kv, "confmsg", {}); t = String((m && m[folderOf(p)]) || "").trim(); }
    if (!t) return;
    await send(chatId, esc(t).split("{name}").join(esc(p.name)).split("{price}").join(usd(p.price_cents)));
  } catch (e) { }
}
async function catCfg(kv) {
  try { const r = await kv.get("catmode"); const c = r ? JSON.parse(r) : null; if (c && c.on) return { on: true, kw: String(c.kw || "gemini").toLowerCase().split(",").map(function (x) { return x.trim(); }).filter(Boolean) }; } catch (e) { }
  return { on: false, kw: [] };
}
function catShows(cfg, name, folder) {
  if (!cfg.on) return true;
  const h = (String(name || "") + " " + String(folder || "")).toLowerCase();
  return cfg.kw.some(function (k) { return h.indexOf(k) >= 0; });
}
// ---------- Keyboard menu style (reply keyboard, switch in the panel) ----------
const KB_OFFERS = "Gemini Activation";
const KB_OFFERS_OLD = "\u062a\u0641\u0639\u064a\u0644 \u062c\u0645\u0646\u0627\u064a";
const KB_HOME = "\ud83c\udfe0 Home", KB_SUP = "\ud83d\udcac Support", KB_BAL = "\ud83d\udcb0 My Balance", KB_ORD = "\ud83d\udce6 My Orders", KB_INV = "\ud83c\udf81 Invite & Earn", KB_SUB = "\u2705 Submit a top-up", KB_HOW = "\ud83d\udcd6 How to pay", KB_WD = "\ud83d\udcb8 Withdraw";
function nrm(x) { return String(x == null ? "" : x).replace(/\ufe0f/g, "").trim(); }
function rk(rows) { return { keyboard: rows.map(function (r) { return r.map(function (t) { return { text: t }; }); }), resize_keyboard: true, is_persistent: true, input_field_placeholder: "Choose a menu..." }; }
const KB_KEEP = { AI: 1, CDK: 1, API: 1, VPN: 1, UPI: 1, FW: 1, TV: 1, USD: 1, PC: 1 };
function kbProdLabel(p) {
  let n = String(p.name || "").trim(), term = "";
  const m = n.match(/^(.*?)[\s\-\u2013\u2014|:]*\(?\b(\d+)\s*(MONTHS?|MO|M|YEARS?|YRS?|Y|DAYS?|D)\b\)?\s*$/i);
  if (m && m[1].trim()) {
    n = m[1].trim(); const q = parseInt(m[2], 10); const u = m[3].toUpperCase().charAt(0);
    term = q + " " + (u === "M" ? "month" : u === "Y" ? "year" : "day") + (q === 1 ? "" : "s");
  }
  n = n.split(/\s+/).map(function (w) { return (/^[A-Z]+$/.test(w) && w.length > 2 && !KB_KEEP[w]) ? w.charAt(0) + w.slice(1).toLowerCase() : w; }).join(" ");
  const l = n.toLowerCase();
  const e = /cdk|key/.test(l) ? "\ud83d\udd11" : /ultra/.test(l) ? "\ud83d\udc51" : /plus/.test(l) ? "\ud83d\udc8e" : /pro/.test(l) ? "\u2b50" : /gpt/.test(l) ? "\ud83e\udd16" : "\ud83c\udf81";
  return e + " " + n + (term ? " \u2022 " + term : "") + " \u2022 " + usd(p.price_cents);
}
async function kbShown(kv) {
  if (globalThis.__KBS && (Date.now() - globalThis.__KBS_AT) < 10000) return globalThis.__KBS;
  const snap = await getSnap(kv); const cfg = await catCfg(kv);
  const list = snap.list.filter(function (p) { return catShows(cfg, p.name, p.folder); });
  const used = {}; const items = [];
  for (const p of list) { let lb = kbProdLabel(p); if (used[lb]) lb += " #" + p.id; used[lb] = 1; items.push({ id: p.id, label: lb, cents: p.price_cents }); }
  const __kbs = { cfg: cfg, items: items };
  globalThis.__KBS = __kbs; globalThis.__KBS_AT = Date.now();
  return __kbs;
}
function kbOffersTitle(cfg) { return cfg.on && /gemini/i.test((cfg.kw || []).join(" ")) ? "Gemini Offers" : "Products"; }
async function kbMainRows(kv) {
  await loadPM(kv);
  const sh = await kbShown(kv);
  let from = null; for (const it of sh.items) { if (from === null || it.cents < from) from = it.cents; }
  const offers = KB_OFFERS;
  const nPM = (PM.binance ? 1 : 0) + (PM.bep20 ? 1 : 0) + (PM.solana ? 1 : 0) + (PM.btc ? 1 : 0) + (PM.eth ? 1 : 0) + (PM.trx ? 1 : 0);
  const top = "\u2795 Top Up" + (nPM !== 1 ? "" : PM.bep20 ? " \u2022 USDT BEP20" : PM.solana ? " \u2022 SOL" : PM.btc ? " \u2022 BTC" : PM.eth ? " \u2022 ETH" : PM.trx ? " \u2022 TRX" : " \u2022 Binance Pay");
  const rows = [[offers, KB_PACKS], [top], [KB_BAL, KB_ORD], [KB_INV, KB_WD]];
  if (PM.gb) rows.push([gbMenuBtnLabel()]);
  rows.push([KB_LANG, KB_SUP], [KB_HOME]);
  return rows;
}
async function mmk(kv) { return PM.kbm ? rk(await kbMainRows(kv)) : mainMenu(); }
async function kbSendHome(kv, chatId, uid) {
  const bal = await getBal(kv, uid);
  const st = await jget(kv, "ref:stats:" + uid, { count: 0, earned: 0 });
  const jn = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10);
  return send(chatId, tx("kb.card", { uid: String(uid), balance: usd(bal), friends: Math.max(jn, st.count || 0) }), { reply_markup: rk(await kbMainRows(kv)) });
}
async function kbSendOffers(kv, chatId) {
  const sh = await kbShown(kv);
  if (!sh.cfg.on || sh.items.length < 1 || sh.items.length > 10) return sendCatalog(kv, chatId);
  const rows = sh.items.map(function (it) { return [it.label]; });
  rows.push([KB_HOME, KB_SUP]);
  return send(chatId, tx("kb.offers", { title: kbOffersTitle(sh.cfg) }), { reply_markup: rk(rows) });
}
async function kbTopupRows(kv) {
  await loadPM(kv);
  const rows = [];
  if (PM.binance || PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx || (PM.cpm && PM.cpm.length)) rows.push([KB_SUB]);
  if (PM.guide && (PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx)) rows.push([KB_HOW]);
  rows.push([KB_HOME, KB_SUP]);
  return rows;
}
async function kbRoute(kv, msg, uid, chatId, text) {
  const t = nrm(text);
  const cbk = function (d) { return handleCallback({ callback_query: { id: "kb", from: msg.from, message: { chat: { id: chatId }, message_id: 0 }, data: d } }, kv); };
  let act = "";
  if (t === nrm(KB_HOME)) act = "home";
  else if (t === nrm(KB_SUP)) act = "support";
  else if (t.indexOf(nrm("\u2795 Top Up")) === 0) act = "topup";
  else if (t === nrm(KB_BAL)) act = "balance";
  else if (t === nrm(KB_ORD)) act = "orders";
  else if (t === nrm(KB_INV)) act = "referrals";
  else if (t === nrm(KB_WD)) act = "withdraw";
  else if (Object.values(GB_LABELS).some(function (lb) { return t === nrm(lb); })) act = "giftbox";
  else if (t === nrm(KB_LANG)) act = "lang";
  else if (t === nrm(KB_PACKS)) act = "packs";
  else if (t === nrm(KB_SUB)) act = "submit";
  else if (t === nrm(KB_HOW)) act = "how";
  else if (t === nrm(KB_OFFERS) || t === nrm(KB_OFFERS_OLD) || (t.indexOf(nrm("\ud83d\udecd ")) === 0 && /Offers|Products/.test(t))) act = "offers";
  let pid = "";
  if (!act) {
    const sh = await kbShown(kv);
    for (const it of sh.items) { if (nrm(it.label) === t) { pid = it.id; break; } }
    if (!pid) return null;
  }
  await kv.delete("state:" + uid);
  if (pid) return { r: await sendProduct(kv, chatId, pid) };
  if (act === "lang") return { r: await sendLangPicker(chatId) };
  if (act === "packs") return { r: await sendPacksList(kv, chatId, 0) };
  if (act === "home") return { r: await kbSendHome(kv, chatId, uid) };
  if (act === "offers") return { r: await kbSendOffers(kv, chatId) };
  if (act === "support") return { r: await cbk("support") };
  if (act === "orders") return { r: await cbk("orders") };
  if (act === "referrals") return { r: await cbk("referrals") };
  if (act === "withdraw") return { r: await sendWithdraw(kv, chatId, 0, uid) };
  if (act === "giftbox") return { r: await cbk("giftbox") };
  if (act === "balance") return { r: await send(chatId, tx("balance.text", { balance: usd(await getBal(kv, uid)) }), { reply_markup: rk(await kbMainRows(kv)) }) };
  if (act === "topup") return { r: await sendTopupChoice(kv, chatId, 0) };
  if (act === "how") {
    await loadPM(kv);
    if (!(PM.guide && (PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx))) return { r: await sendTopupInfo(kv, chatId, 0, rk(await kbTopupRows(kv))) };
    const rowsG2 = [];
    if (PM.bep20) rowsG2.push([btn("\ud83d\udfe1 USDT BEP20", "gnet_bep20")]);
    if (PM.solana) rowsG2.push([btn("\ud83d\udfe3 SOL Solana", "gnet_solana")]);
    if (PM.btc) rowsG2.push([btn("\ud83d\udfe0 BTC Bitcoin", "gnet_btc")]);
    if (PM.eth) rowsG2.push([btn("\ud83d\udd37 ETH Ethereum", "gnet_eth")]);
    if (PM.trx) rowsG2.push([btn("\ud83d\udd34 TRX Tron", "gnet_trx")]);
    return { r: await send(chatId, tx("guide.net"), { reply_markup: kb(rowsG2) }) };
  }
  if (act === "submit") {
    await loadPM(kv);
    if (!PM.binance && !PM.bep20 && !PM.solana && !PM.btc && !PM.eth && !PM.trx && !(PM.cpm && PM.cpm.length)) return { r: await send(chatId, tx("topup.disabled"), { reply_markup: rk(await kbTopupRows(kv)) }) };
    return { r: await beginTopup(kv, uid, chatId, null, "") };
  }
  return null;
}
async function sendCatalog(kv, chatId, mid, page) {
  const snap = await getSnap(kv);
  const cfg = await catCfg(kv);
  if (cfg.on) {
    const rowsF = [];
    const bestF = bestOf(snap.list, cfg);
    if (bestF) rowsF.push([btn("🔥 Best seller · " + usd(bestF.price_cents) + "  ·  " + bestF.name, "prod:" + bestF.id, "primary")]);
    for (const p of snap.list) { if (!catShows(cfg, p.name, p.folder)) continue; if (bestF && p.id === bestF.id) continue; rowsF.push([btn(usd(p.price_cents) + "  ·  " + p.name, "prod:" + p.id, "primary")]); }
    rowsF.push([btn(tx("btn.main_menu"), "menu", "")]);
    if (rowsF.length === 1) return editOrSend(chatId, mid, tx("catalog.empty"), { reply_markup: kb(rowsF) });
    return editOrSend(chatId, mid, tx("catalog.flat"), { reply_markup: kb(rowsF) });
  }
  const counts = {};
  const order = [];
  for (const p of snap.list) {
    const b = p.folder;
    if (!(b in counts)) { counts[b] = 0; order.push(b); }
    counts[b] += 1;
  }
  const PAGE_SIZE = 12;
  const totalPages = Math.max(1, Math.ceil(order.length / PAGE_SIZE));
  let pg = parseInt(page, 10); if (!(pg >= 1)) pg = 1; if (pg > totalPages) pg = totalPages;
  const slice = order.slice((pg - 1) * PAGE_SIZE, pg * PAGE_SIZE);
  const rows = [];
  if (pg === 1) { const bestC = bestOf(snap.list, cfg); if (bestC) rows.push([btn("🔥 Best seller · " + usd(bestC.price_cents) + "  ·  " + bestC.name, "prod:" + bestC.id, "primary")]); }
  let row3 = [];
  for (const b of slice) {
    row3.push(btn(catLabel(b, counts[b]), "fold:" + b, catInfo(b).style));
    if (row3.length === 2) { rows.push(row3); row3 = []; }
  }
  if (row3.length) rows.push(row3);
  if (totalPages > 1) {
    const nav = [];
    if (pg > 1) nav.push(btn(tx("btn.page_prev"), "catalog:" + (pg - 1), ""));
    if (pg < totalPages) nav.push(btn(tx("btn.page_next"), "catalog:" + (pg + 1), ""));
    if (nav.length) rows.push(nav);
  }
  rows.push([btn(tx("btn.main_menu"), "menu", "")]);
  if (!order.length) {
    return editOrSend(chatId, mid, tx("catalog.empty"), { reply_markup: kb(rows) });
  }
  const title = tx("catalog.title") + (totalPages > 1 ? "\n\n" + tx("catalog.page", { page: pg, pages: totalPages }) : "");
  return editOrSend(chatId, mid, title, { reply_markup: kb(rows) });
}
async function sendFolder(kv, chatId, brand, mid) {
  const snap = await getSnap(kv);
  const rows = [];
  const fl = snap.list.filter(function (p) { return p.folder === brand; });
  fl.sort(function (a, b) { return (b.name === BEST_NAME ? 1 : 0) - (a.name === BEST_NAME ? 1 : 0); });
  for (const p of fl) {
    rows.push([btn((p.name === BEST_NAME ? "🔥 " : "") + usd(p.price_cents) + "  ·  " + p.name, "prod:" + p.id, "primary")]);
  }
  rows.push([btn(tx("btn.back_categories"), "catalog", "")]);
  if (rows.length === 1) {
    return editOrSend(chatId, mid, tx("folder.empty"), { reply_markup: kb(rows) });
  }
  return editOrSend(chatId, mid, tx("folder.title", { category: esc(brand) }), { reply_markup: kb(rows) });
}
async function sendProduct(kv, chatId, pid, mid) {
  const p = await jget(kv, "prod:" + pid, null);
  if (!p || !p.active || !catShows(await catCfg(kv), p.name, folderOf(p))) return editOrSend(chatId, mid, tx("product.gone"), { reply_markup: kb([[btn("⬅️ Back", "catalog")]]) });
  const stock = await jget(kv, "stock:" + pid, []);
  const sup = p.supplier_stock || 0;
  let stockLine = tx("product.sold_out_word");
  let canBuy = false;
  if (stock.length) { stockLine = tx("product.stock_instant", { n: stock.length }); canBuy = true; }
  else if (sup > 0) { stockLine = tx("product.stock_manual", { n: sup }); canBuy = true; }
  const txt = tx("product.page", { name: esc(p.name), desc: esc(p.desc || "").split("{price}").join(usd(p.price_cents)), price: usd(p.price_cents), stock: stockLine, soldout: canBuy ? "" : tx("product.sold_out_note") });
  const rows = [];
  p.id = pid;
  const dpx = await discPrice(kv, chatId, p);
  const ftp = await getFeat(kv);
  let txt2 = txt;
  if (dpx.pct) txt2 += "\n\n🏷 " + (dpx.deal ? "Deal of the day: " : "Coupon applied: ") + dpx.pct + "% off. Your price: <b>" + usd(dpx.cents) + "</b>";
  if (canBuy) rows.push([btn(tx("btn.buy", { price: usd(dpx.cents) }), "buy:" + pid)]);
  if (canBuy) rows.push([btn(tx("btn.buyref", { n: refCostOf(p) }), "buyref:" + pid)]);
  // 2-product bundle button hidden by owner order (ready-made packs replace it)
  if (p.name === BEST_NAME) txt2 = "🔥 <b>Best seller</b>\n\n" + txt2;
  if (!canBuy && ftp.notify) rows.push([btn("🔔 Notify me when back in stock", "nt:" + pid)]);
  if (canBuy && ftp.coupon) rows.push([btn("🏷 Have a coupon?", "cpn")]);
  rows.push([btn(tx("btn.back_products"), "catalog", "")]);
  const extra = { reply_markup: kb(rows) };
  if (p.image) extra.link_preview_options = { url: p.image, prefer_large_media: true };
  return editOrSend(chatId, mid, txt2, extra);
}
async function buy(kv, uid, chatId, pid, cbId, from) { return withLock("stock:" + String(pid), () => buyInner(kv, uid, chatId, pid, cbId, from)); }
async function buyInner(kv, uid, chatId, pid, cbId, from) {
  const p = await jget(kv, "prod:" + pid, null);
  if (p) p.id = pid;
  const dpx = p ? await discPrice(kv, uid, p) : null;
  if (!p || !p.active || !catShows(await catCfg(kv), p.name, folderOf(p))) { await answerCb(cbId, "Product no longer available"); return; }
  const stock = await jget(kv, "stock:" + pid, []);
  const bal = await getBal(kv, uid);
  if (!stock.length && (p.supplier_stock || 0) > 0) {
    return buyManual(kv, uid, chatId, pid, p, bal, cbId, from);
  }
  if (!stock.length) {
    await answerCb(cbId, "Out of stock");
    await send(chatId, tx("buy.out_of_stock"), { reply_markup: kb([[btn(tx("btn.back_product"), "prod:" + pid)], [btn(tx("menu.products"), "catalog")]]) });
    return;
  }
  const __gc = await gateBlocked(kv, uid, bal);
  if (__gc) {
    await answerCb(cbId, "Purchases unlock at $5");
    await send(chatId, await gateText(kv, uid, bal, __gc),
      { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.invite_friends"), "referrals")]]) });
    return;
  }
  if (bal < dpx.cents) {
    await answerCb(cbId, "Insufficient balance");
    await send(chatId,
      tx("buy.insufficient", { price: usd(dpx.cents), balance: usd(bal) }),
      { reply_markup: kb([[btn(tx("menu.topup"), "topup")]]) });
    return;
  }
  const unit = stock.shift();
  await kv.put("stock:" + pid, JSON.stringify(stock));
  await kv.put("bal:" + uid, String(bal - dpx.cents));
  const orders = await jget(kv, "orders:" + uid, []);
  orders.unshift({ pid: pid, name: p.name, price: dpx.cents, unit: unit, ts: Date.now() });
  await kv.put("orders:" + uid, JSON.stringify(orders.slice(0, 20)));
  const sales = parseInt((await kv.get("sales")) || "0", 10) + 1;
  const revenue = parseInt((await kv.get("revenue")) || "0", 10) + dpx.cents;
  await kv.put("sales", String(sales));
  await kv.put("revenue", String(revenue));
  await logEvent(kv, "Instant sale: " + p.name + " - " + usd(dpx.cents) + " (buyer " + uid + ")");
  await creditReferral(kv, uid);
  await useDisc(kv, uid, dpx);
  await answerCb(cbId, "Success ✅");
  await send(chatId,
    tx("buy.success", { name: esc(p.name), unit: esc(unit), balance: usd(bal - dpx.cents) }));
  await confirmExtra(kv, chatId, p);
  if (dpx.pct) await send(chatId, "🏷 Discount applied: " + dpx.pct + "% off.");
  const admin = await getAdmin(kv);
  if (admin) {
    await sendAdmins(kv,
      "🛒 <b>New sale!</b>\nProduct: " + esc(p.name) + "\nPrice: " + usd(dpx.cents) +
      "\nBuyer: " + uid + "\nStock left: " + stock.length);
  }
}


// ---------- Bundle discount (2 different products, discount on the total) + Best seller ----------
const BEST_NAME = "Gemini Ultra 6M";
function bundleCfg(f) { f = f || {}; let pct = parseFloat(f.bpct); if (!isFinite(pct) || pct < 1 || pct > 90) pct = 30; return { on: f.bundle !== 0, pct: pct }; }
function bestOf(list, cfg) { for (const p of list || []) { if (p.name === BEST_NAME && catShows(cfg, p.name, p.folder)) return p; } return null; }
async function bundleItem(kv, pid, cfg) {
  const p = await jget(kv, "prod:" + pid, null);
  if (!p || !p.active || !catShows(cfg, p.name, folderOf(p))) return null;
  const stock = await jget(kv, "stock:" + pid, []);
  const instant = stock.length > 0;
  if (!instant && !((p.supplier_stock || 0) > 0)) return null;
  return { pid: pid, p: p, stock: stock, instant: instant };
}
function bundleMath(items, pct) {
  const sub = items[0].p.price_cents + items[1].p.price_cents;
  const D = Math.round(sub * pct / 100);
  const d0 = Math.round(D * items[0].p.price_cents / sub);
  const d1 = D - d0;
  return { sub: sub, disc: D, total: sub - D, prices: [items[0].p.price_cents - d0, items[1].p.price_cents - d1] };
}
async function bundleSummary(kv, chatId, items, pct, mid) {
  const m = bundleMath(items, pct);
  const t = "🧺 <b>Your bundle</b>\n\n1. " + esc(items[0].p.name) + " (" + usd(items[0].p.price_cents) + ")\n2. " + esc(items[1].p.name) + " (" + usd(items[1].p.price_cents) + ")\n\nSubtotal: " + usd(m.sub) + "\nBundle discount (" + pct + "%): -" + usd(m.disc) + "\n<b>Total: " + usd(m.total) + "</b>";
  return editOrSend(chatId, mid, t, { reply_markup: kb([[btn("✅ Pay " + usd(m.total), "bnd:pay")], [btn("🗑 Clear bundle", "bnd:clear")], [btn(tx("btn.main_menu"), "menu", "")]]) });
}
async function bundleAdd(kv, uid, chatId, pid, cbId, mid) {
  const bc = bundleCfg(await getFeat(kv));
  if (!bc.on) { await answerCb(cbId, "Bundle offer is not active"); return; }
  const cfg = await catCfg(kv);
  const it = await bundleItem(kv, pid, cfg);
  if (!it) { await answerCb(cbId, "Product not available"); return; }
  const cur = await jget(kv, "bundle:" + uid, []);
  if (cur.indexOf(pid) >= 0) { await answerCb(cbId, "Pick a different product for the second item"); return; }
  if (!cur.length) {
    await kv.put("bundle:" + uid, JSON.stringify([pid]), { expirationTtl: 3600 });
    await answerCb(cbId, "Added to bundle ✅");
    return send(chatId, "🧺 <b>" + esc(it.p.name) + "</b> is in your bundle.\nPick one more <b>different</b> product to get <b>" + bc.pct + "% off</b> the total.",
      { reply_markup: kb([[btn("🛍 Choose second product", "catalog")], [btn(tx("btn.back_product"), "prod:" + pid)], [btn("🗑 Clear bundle", "bnd:clear")]]) });
  }
  const it0 = await bundleItem(kv, cur[0], cfg);
  if (!it0) { await kv.put("bundle:" + uid, JSON.stringify([pid]), { expirationTtl: 3600 }); await answerCb(cbId, "First item is no longer available, started a new bundle"); return; }
  await kv.put("bundle:" + uid, JSON.stringify([cur[0], pid]), { expirationTtl: 3600 });
  await answerCb(cbId, "Bundle ready ✅");
  return bundleSummary(kv, chatId, [it0, it], bc.pct, null);
}
async function bundlePay(kv, uid, chatId, cbId, from) { return withLock("stock:bundle", () => bundlePayInner(kv, uid, chatId, cbId, from)); }
async function bundlePayInner(kv, uid, chatId, cbId, from) {
  const bc = bundleCfg(await getFeat(kv));
  if (!bc.on) { await answerCb(cbId, "Bundle offer is not active"); return; }
  const cur = await jget(kv, "bundle:" + uid, []);
  if (cur.length !== 2 || cur[0] === cur[1]) { await answerCb(cbId, "Your bundle is empty or expired"); return; }
  const cfg = await catCfg(kv);
  const it0 = await bundleItem(kv, cur[0], cfg), it1 = await bundleItem(kv, cur[1], cfg);
  if (!it0 || !it1) { await kv.delete("bundle:" + uid); await answerCb(cbId, "A product is no longer available"); await send(chatId, "⚠️ One of the products in your bundle is no longer available. Your bundle was cleared and you were not charged.", { reply_markup: kb([[btn("🛍 Products", "catalog")]]) }); return; }
  const items = [it0, it1];
  const m = bundleMath(items, bc.pct);
  const bal = await getBal(kv, uid);
  const __gc = await gateBlocked(kv, uid, bal);
  if (__gc) {
    await answerCb(cbId, "Purchases unlock at $5");
    await send(chatId, await gateText(kv, uid, bal, __gc), { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.invite_friends"), "referrals")]]) });
    return;
  }
  if (bal < m.total) {
    await answerCb(cbId, "Insufficient balance");
    await send(chatId, tx("buy.insufficient", { price: usd(m.total), balance: usd(bal) }), { reply_markup: kb([[btn(tx("menu.topup"), "topup")]]) });
    return;
  }
  await kv.delete("bundle:" + uid);
  await kv.put("bal:" + uid, String(bal - m.total));
  const buyerName = from ? ((from.first_name || "") + " " + (from.last_name || "")).trim() : "";
  const buyerUser = from && from.username ? "@" + from.username : "no-username";
  const orders = await jget(kv, "orders:" + uid, []);
  const msgs = [], adminMsgs = [];
  for (let i = 0; i < 2; i++) {
    const it = items[i], p = it.p, price = m.prices[i];
    if (it.instant) {
      const unit = it.stock.shift();
      await kv.put("stock:" + it.pid, JSON.stringify(it.stock));
      orders.unshift({ pid: it.pid, name: p.name, price: price, unit: unit, ts: Date.now(), bundle: true });
      msgs.push(tx("buy.success", { name: esc(p.name), unit: esc(unit), balance: usd(bal - m.total) }));
      adminMsgs.push({ t: "🛒 <b>New sale (bundle)!</b>\nProduct: " + esc(p.name) + "\nPrice: " + usd(price) + "\nBuyer: " + uid + "\nStock left: " + it.stock.length });
    } else {
      const oid = await newId(kv, "manual:");
      await kv.put("manual:" + oid, JSON.stringify({ oid: oid, pid: it.pid, name: p.name, price: price, uid: String(uid), buyer_name: buyerName, buyer_username: buyerUser, ts: Date.now(), status: "pending", bundle: true }));
      p.supplier_stock = (p.supplier_stock || 1) - 1;
      await kv.put("prod:" + it.pid, JSON.stringify(p));
      orders.unshift({ oid: oid, pid: it.pid, name: p.name, price: price, manual: true, status: "pending", ts: Date.now(), bundle: true });
      msgs.push(tx("buy.order_confirmed", { name: esc(p.name), oid: oid, balance: usd(bal - m.total) }));
      adminMsgs.push({ t: "🛒 <b>New manual order #" + oid + " (bundle)</b>\nProduct: " + esc(p.name) + "\nPrice: " + usd(price) + "\nBuyer: " + esc(buyerName) + " " + esc(buyerUser) + " (" + uid + ")\nSupplier stock left: " + p.supplier_stock, kbd: kb([[btn("✅ Mark as delivered", "delivered:" + oid)]]) });
    }
  }
  await kv.put("orders:" + uid, JSON.stringify(orders.slice(0, 20)));
  const sales = parseInt((await kv.get("sales")) || "0", 10) + 2;
  const revenue = parseInt((await kv.get("revenue")) || "0", 10) + m.total;
  await kv.put("sales", String(sales));
  await kv.put("revenue", String(revenue));
  await logEvent(kv, "Bundle sale: " + it0.p.name + " + " + it1.p.name + " - " + usd(m.total) + " (buyer " + uid + ")");
  await creditReferral(kv, uid);
  await answerCb(cbId, "Success ✅");
  for (const t of msgs) await send(chatId, t);
  await send(chatId, tx("bundle.disc", { pct: bc.pct, disc: usd(m.disc), total: usd(m.total) }));
  await confirmExtra(kv, chatId, it0.p);
  await confirmExtra(kv, chatId, it1.p);
  const admin = await getAdmin(kv);
  if (admin) for (const a of adminMsgs) await sendAdmins(kv, a.t, a.kbd ? { reply_markup: a.kbd } : undefined);
}


// ---------- Delete ALL orders / support messages / top-ups (owner only, confirm + backup file first) ----------
const DALL = {
  orders: { label: "orders", prefixes: ["manual:", "orders:"] },
  support: { label: "support messages", prefixes: ["support:"] },
  topups: { label: "top-ups", prefixes: ["topup:"] }
};
async function dallCollect(kv, kind) {
  const d = DALL[kind]; const recs = {}; let names = [];
  for (const p of d.prefixes) { const l = await kv.list({ prefix: p }); for (const k of l.keys) names.push(k.name); }
  for (let i = 0; i < names.length; i += 90) {
    const part = names.slice(i, i + 90);
    const m = typeof kv.__mget === "function" ? await kv.__mget(part) : null;
    for (const n of part) recs[n] = m ? m[n] : await kv.get(n);
  }
  let main = 0, open = 0, hist = 0;
  for (const n of names) {
    let o = null; try { o = JSON.parse(recs[n]); } catch (e) { }
    if (kind === "orders") { if (n.indexOf("manual:") === 0) { main++; if (!o || o.status !== "delivered") open++; } else hist++; }
    else if (kind === "topups") { main++; if (o && o.status === "pending") open++; }
    else main++;
  }
  return { names: names, recs: recs, main: main, open: open, hist: hist };
}
async function stockAllRun(kv, chatId, mid, uid, cbId, mode, n, count, stamp) {
  const age = Math.floor(Date.now() / 60000) - parseInt(stamp, 36);
  if (!(age >= 0 && age <= 5)) { await answerCb(cbId, "Expired"); return send(chatId, "⌛ This confirmation expired. Send /stock again."); }
  if (!(mode === "set" || mode === "add") || !isFinite(n) || n < 0 || n > 99999) { await answerCb(cbId, "Bad values"); return; }
  const ids = await jget(kv, "prods", []);
  if (!ids.length) { await answerCb(cbId, "No products"); return; }
  if (ids.length !== count) { await answerCb(cbId, "Count changed"); return send(chatId, "⚠️ The product count changed (now " + ids.length + ", you confirmed " + count + "). Nothing changed. Send /stock again."); }
  await answerCb(cbId, "Backing up...");
  const keys = ids.map(function (pid) { return "prod:" + pid; });
  const m = typeof kv.__mget === "function" ? await kv.__mget(keys) : null;
  const prods = [];
  for (const pid of ids) {
    const p = m ? pj(m["prod:" + pid], null) : await jget(kv, "prod:" + pid, null);
    if (p) prods.push({ pid: pid, p: p });
  }
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const json = JSON.stringify({ kind: "stock_all", op: mode === "add" ? "+" + n : "set " + n, exported_at: new Date().toISOString(), count: prods.length,
    products: prods.map(function (x) { return { pid: x.pid, name: x.p.name, supplier_stock_before: x.p.supplier_stock || 0 }; }) });
  let okB = false;
  try {
    const fd = new FormData(); fd.append("chat_id", String(chatId)); fd.append("caption", "Backup before bulk stock change (" + (mode === "add" ? "+" + n : "set " + n) + " on " + prods.length + " products)");
    fd.append("document", new Blob([json], { type: "application/json" }), "backup_stock_" + iso + ".json");
    const r = await fetch(API + "/sendDocument", { method: "POST", body: fd }); const j = await r.json(); okB = !!(j && j.ok);
  } catch (e) { okB = false; }
  if (!okB) return send(chatId, "❌ The backup file could not be sent, so NOTHING was changed. Try again.");
  const pairs = [];
  for (const x of prods) {
    const cur = x.p.supplier_stock || 0;
    x.p.supplier_stock = Math.max(0, Math.min(999999, Math.round(mode === "add" ? cur + n : n)));
    delete x.p.id;
    pairs.push(["prod:" + x.pid, JSON.stringify(x.p)]);
  }
  if (typeof kv.__mbatch === "function") await kv.__mbatch(pairs);
  else for (const pr of pairs) await kv.put(pr[0], pr[1]);
  await kv.delete("catcache");
  try { await kv.put("adminver_p", String(Date.now())); } catch (e) { }
  await logEvent(kv, "Bulk manual stock by " + uid + ": " + (mode === "add" ? "+" + n : "set to " + n) + " on " + prods.length + " products");
  const admins0 = await getAdminIds(kv);
  if (admins0.length && String(admins0[0]) !== String(uid)) {
    try { await send(admins0[0], "⚠️ Admin <code>" + uid + "</code> changed the manual stock of ALL " + prods.length + " products (" + (mode === "add" ? "+" + n : "set to " + n) + ")."); } catch (e) { }
  }
  return editOrSend(chatId, mid, "✅ Done. Manual stock of <b>" + prods.length + "</b> products " + (mode === "add" ? "increased by <b>" + n + "</b>" : "set to <b>" + n + "</b>") + ". Instant stock items were not touched.", {});
}
async function dallPrompt(kv, chatId, kind) {
  const c = await dallCollect(kv, kind);
  const label = DALL[kind].label;
  if (!c.names.length) return send(chatId, "ℹ️ There are no " + label + " to delete.");
  const stamp = Math.floor(Date.now() / 60000).toString(36);
  let t = "⚠️ <b>Delete ALL " + label + "?</b>\\n\\n";
  if (kind === "orders") t += "Orders: <b>" + c.main + "</b> (still open / not delivered: <b>" + c.open + "</b>)\\nCustomer order histories: <b>" + c.hist + "</b>\\n";
  else if (kind === "topups") t += "Top-ups: <b>" + c.main + "</b> (still pending: <b>" + c.open + "</b>)\\n";
  else t += "Support messages: <b>" + c.main + "</b>\\n";
  t += "\\nA backup file is sent to you first; nothing is deleted if the backup fails.\\nBalances, users, products, counters and stats are NOT touched.\\nThis cannot be undone. Valid for 5 minutes.";
  return send(chatId, t, { reply_markup: kb([[btn("🗑 Yes, delete all " + label + " (" + c.names.length + ")", "dall:" + kind + ":" + c.names.length + ":" + stamp)], [btn("✖ Cancel", "dall:cancel")]]) });
}
async function dallRun(kv, chatId, uid, cbId, kind, n, stamp) {
  if (!DALL[kind]) { await answerCb(cbId, "Unknown"); return; }
  const age = Math.floor(Date.now() / 60000) - parseInt(stamp, 36);
  if (!(age >= 0 && age <= 5)) { await answerCb(cbId, "Expired"); return send(chatId, "⌛ This confirmation expired. Send the command again."); }
  const c = await dallCollect(kv, kind);
  if (c.names.length !== n) { await answerCb(cbId, "Count changed"); return send(chatId, "⚠️ The count changed (now " + c.names.length + ", you confirmed " + n + "). Nothing deleted. Send the command again."); }
  if (!c.names.length) { await answerCb(cbId, "Nothing to delete"); return; }
  await answerCb(cbId, "Backing up...");
  const label = DALL[kind].label;
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const json = JSON.stringify({ kind: kind, exported_at: new Date().toISOString(), count: c.names.length, records: c.recs });
  if (json.length > 45 * 1024 * 1024) return send(chatId, "❌ The backup would be too large for Telegram. Nothing deleted.");
  let ok = false;
  try {
    const fd = new FormData(); fd.append("chat_id", String(chatId)); fd.append("caption", "Backup before deleting ALL " + label + " (" + c.names.length + " records)");
    fd.append("document", new Blob([json], { type: "application/json" }), "backup_" + kind + "_" + iso + ".json");
    const r = await fetch(API + "/sendDocument", { method: "POST", body: fd }); const j = await r.json(); ok = !!(j && j.ok);
  } catch (e) { ok = false; }
  if (!ok) return send(chatId, "❌ The backup file could not be sent, so NOTHING was deleted. Try again.");
  for (const p of DALL[kind].prefixes) {
    if (typeof kv.__delprefix === "function") await kv.__delprefix(p);
    else { for (const k of (await kv.list({ prefix: p })).keys) await kv.delete(k.name); }
  }
  try { await kv.put("adminver", String(Date.now())); await kv.put("adminver_p", String(Date.now())); await kv.put("adminver_u", String(Date.now())); } catch (e) { }
  const left = await dallCollect(kv, kind);
  await logEvent(kv, "DELETE ALL " + label + ": " + c.names.length + " records removed by owner " + uid + " (backup sent)");
  return send(chatId, (left.names.length ? "⚠️ Deleted, but " + left.names.length + " records remain (new ones arrived). " : "✅ ") + "Deleted " + (c.names.length - left.names.length) + " " + label + " records. Backup file above. Balances and users untouched.");
}

// ---------- Broadcast template library ----------
// Ready-made messages the admin picks from /promos and confirms before sending.
// Sending window (GMT+0): Mon-Fri 02:00-23:00, Sat-Sun 14:00-23:00.
// Outside the window a confirmed message queues and goes out at the next open time.
const BROADCAST_TEMPLATES = [
  { t: "Fresh stock alert", m: "🛍 <b>Fresh stock just landed at Batman Store!</b>\n\nChatGPT, Gemini, Claude and more are ready to grab. Open the shop and get yours before it sells out 👇" },
  { t: "Weekend picks", m: "💎 <b>Weekend mode ON.</b>\n\nYour favorite subscriptions are in stock right now at Batman Store. Browse the catalog and activate in minutes." },
  { t: "Most wanted", m: "🔥 <b>Most wanted this week:</b> AI subscriptions at great prices.\n\nReal stock, fast delivery. See what's available 👇" },
  { t: "Back in stock", m: "✅ <b>Back in stock!</b>\n\nPopular items sell fast, but the catalog has been refilled. Check your favorites now 👇" },
  { t: "New arrivals", m: "🆕 <b>New products just added to Batman Store!</b>\n\nBe the first to check them out 👇" },
  { t: "Going fast", m: "⏰ <b>Popular products go fast.</b>\n\nIf you've had your eye on something, now is a good time." },
  { t: "Night owl", m: "🌙 <b>Late-night shopping?</b>\n\nBatman Store never closes. Your activation is one tap away." },
  { t: "Top-up reminder", m: "💰 <b>Running low?</b>\n\nTop up your balance with Binance Pay in a minute and never miss a drop. Tap <b>Top Up</b> in the menu." },
  { t: "$5 unlock", m: "🔓 <b>Reminder:</b> with $5.00 in your balance, the whole store is unlocked.\n\nTop up today and shop whenever you want." },
  { t: "Easy payment", m: "💳 <b>Paying is easy:</b> Binance Pay, USDT, done.\n\nYour balance is credited right after confirmation." },
  { t: "Be ready", m: "⚡ <b>Pro tip:</b> keep your balance topped up so you never miss a restock.\n\nIt takes less than a minute." },
  { t: "Balance check", m: "👀 <b>Quick check:</b> how is your balance looking?\n\nTop up now and you are ready for anything in the shop." },
  { t: "Referral invite", m: "🎁 <b>Invite friends, earn money!</b>\n\nYou get <b>$0.25</b> for every friend who makes their first purchase. Your personal link is waiting in <b>Invite & Earn</b> 👇" },
  { t: "Referral how-to", m: "💵 <b>How it works:</b> share your link, your friend joins and buys, you get <b>$0.25</b> on your balance.\n\nSimple as that. Find your link in the menu." },
  { t: "Referral nudge", m: "🚀 <b>Know someone who needs a subscription?</b>\n\nShare your Batman Store link and earn <b>$0.25</b> when they make their first order." },
  { t: "Referral unlimited", m: "♾️ <b>No limit:</b> every friend who buys earns you <b>$0.25</b>.\n\n10 friends = $2.50 on your balance. Start sharing!" },
  { t: "Support reminder", m: "🆘 <b>Question or problem?</b>\n\nReal humans answer. Tap <b>Support</b> in the menu and we will help you out." },
  { t: "Real stock", m: "📊 <b>What you see is what is in stock.</b>\n\nBatman Store shows real availability, updated with every order." },
  { t: "How delivery works", m: "📦 <b>Instant products arrive the second you buy.</b> Manual activations are prepared by the team and delivered in this chat.\n\nEither way, you are covered." },
  { t: "No hidden fees", m: "🤝 <b>No hidden fees, no surprises.</b>\n\nThe price you see is the price you pay." },
  { t: "Order history", m: "🧾 <b>Every order you make is saved in My Orders.</b>\n\nFull history, always available." },
  { t: "We miss you", m: "👋 <b>Haven't seen you in a while!</b>\n\nThe catalog has grown since your last visit. Come take a look 👇" },
  { t: "Feedback ask", m: "💬 <b>Tell us what to add!</b>\n\nMissing a product? Send it via <b>Support</b> and we will try to stock it." },
  { t: "Getting started", m: "💎 <b>New to Batman Store?</b>\n\nStart here: top up with Binance, browse the catalog, and your product lands in this chat." },
  { t: "Sunday plan", m: "☀️ <b>Easy day?</b>\n\nPerfect time to sort your subscriptions for the week. One tap and done." },
  { t: "Monday start", m: "💪 <b>New week, fresh start.</b>\n\nMake sure your subscriptions are ready. Check the catalog 👇" },
  { t: "Friday plan", m: "🎉 <b>Friday!</b>\n\nSort your weekend entertainment now: subscriptions ready in minutes." },
  { t: "Midweek check", m: "🐪 <b>Midweek check:</b> everything you need is in stock.\n\nOne less thing to worry about." },
  { t: "Evening scroll", m: "🌆 <b>Evening scroll? Make it useful:</b> your next subscription is two taps away." }
];

// ---------- Editable texts (admin can override any of these; defaults live here) ----------
// Registry: key -> [group, label, kind, default, placeholders]
const TEXT_DEFS = {"menu.withdraw":["Main menu","Button: withdraw","button","💸 Withdraw",[]],"wd.text":["Withdraw","Withdraw screen","html","💸 <b>Withdraw your balance</b>\n\n💰 Balance: <b>{balance}</b>\n✅ You can withdraw: <b>{cap}</b>\n\n📥 Deposited: {dep}\n🛒 Spent: {spent}\n💸 Already withdrawn: {wd}\n🎁 Bonus credit (not withdrawable): {bonus}\n\n<i>Only money you deposited and did not spend can be withdrawn. Bonus and referral credit stay usable in the store, never withdrawable.</i>\n\n💵 Minimum withdrawal: <b>{min}</b>",["balance", "cap", "dep", "spent", "wd", "bonus", "min"]],"wd.pending":["Withdraw","Pending line","html","\n⏳ Pending request: <b>{amount}</b> to <code>{addr}</code>",["amount", "addr"]],"btn.wd_start":["Withdraw","Button: request withdrawal","button","💸 Request withdrawal",[]],"wd.ask_amount":["Withdraw","Ask amount","html","💸 How much do you want to withdraw (USD)?\n\nAvailable: <b>{cap}</b> · minimum <b>{min}</b>\nType the number only, e.g. 10.",["cap", "min"]],"wd.bad_amount":["Withdraw","Bad amount","html","❌ Type a valid amount in USD, e.g. 10 (or /cancel to stop).",[]],"wd.low":["Withdraw","Below minimum","html","❌ The minimum withdrawal is <b>{min}</b>.",["min"]],"wd.over":["Withdraw","Above cap","html","❌ You can withdraw up to <b>{cap}</b> right now. Type a smaller amount.",["cap"]],"wd.ask_addr":["Withdraw","Ask address","html","💸 Send the wallet address where you want to receive <b>{amount}</b>.\n\n⚠️ Check it carefully: a wrong address cannot be undone.",["amount"]],"wd.bad_addr":["Withdraw","Bad address","html","❌ That does not look like a wallet address. Send it again (one line, no spaces).",[]],"wd.confirm":["Withdraw","Confirm screen","html","💸 <b>Confirm withdrawal</b>\n\nAmount: <b>{amount}</b>\nAddress:\n<code>{addr}</code>\n\nCheck the address. Nothing leaves your balance until our team approves and pays.",["amount", "addr"]],"btn.wd_send":["Withdraw","Button: confirm request","button","✅ Confirm request",[]],"wd.done":["Withdraw","Request created","html","⏳ <b>Withdrawal requested</b>\n\nRequest <b>#{id}</b> for <b>{amount}</b> was sent to our team.\nAddress:\n<code>{addr}</code>\n\nNothing is deducted yet. You get a message here once it is paid.",["id", "amount", "addr"]],"wd.already":["Withdraw","Already pending","html","⏳ You already have a withdrawal request waiting for approval. You can send a new one once it is handled.",[]],"wd.off":["Withdraw","Unavailable","html","🚧 Withdrawals are not available right now. Please try again later.",[]],"topup.after_send":["Top up","fixed footer line appended to custom payment instructions","html","After sending, press the button below and send the amount and the TxID or a screenshot of the transaction.",[]],"menu.packs":["Main menu", "Button: Packs", "button", "🎁 Packs", []], "menu.hot":["Main menu", "Button: best seller pack highlight", "button", "🔥 Best seller: {name} · {price}", ["name", "price"]],"packs.title":["Packs", "Packs list title", "html", "🎁 <b>Ready-made packs</b>\n\nEvery pack costs <b>$9.99</b> - real value $20-$30. Tap one to see what is inside.", []],"packs.page":["Packs", "Pack page with crossed-out value", "html", "💎 <b>{name}</b>\n\n{items}\n\nReal value: <s>{orig}</s>\nYour price: <b>{price}</b> - you save {save}\n\n📦 Delivery works like normal products: our team prepares your order.", ["name", "items", "orig", "price", "save"]],"packs.page_noorig":["Packs", "Pack page without crossed-out value", "html", "💎 <b>{name}</b>\n\n{items}\n\nYour price: <b>{price}</b>\n\n📦 Delivery works like normal products: our team prepares your order.", ["name", "items", "price"]],"packs.empty":["Packs", "No packs", "html", "No packs available right now.", []],"packs.gone":["Packs", "Pack gone", "html", "This pack is no longer available.", []],"packs.oos":["Packs", "Pack item out of stock", "html", "❗ One product in this pack is out of stock right now. Please try again later.", []],"btn.buypack":["Packs", "Button: buy pack", "button", "✅ Buy this pack - {price}", ["price"]],
 "menu.products":["Main menu","Button: Products","button","🛍 Products",[]],
 "menu.balance":["Main menu","Button: My Balance","button","💰 My Balance",[]],
 "menu.topup":["Main menu","Button: Top Up","button","➕ Top Up",[]],
 "menu.orders":["Main menu","Button: My Orders","button","📦 My Orders",[]],"menu.stats":["Main menu","Button: Store Stats","button","📊 Store Stats",[]],
 "menu.support":["Main menu","Button: Support","button","🆘 Support",[]],
 "menu.invite":["Main menu","Button: Invite & Earn","button","🎁 Invite & Earn",[]],
 "btn.buyref":["Buttons","Button: Buy with referrals","button","🎁 Buy with referrals ({n})",["n"]],
 "buyref.short":["Buying","Not enough referrals","html","🎁 <b>Not enough approved referrals</b>\n\nThis product costs <b>{cost}</b> approved referrals. You have <b>{avail}</b> available.\n\nShare your invite link. Each referral is checked by the store owner before it counts.",["cost","avail"]],
 "buyref.done":["Buying","Referral order confirmed","html","✅ <b>Order confirmed:</b> {name}\n\n🎁 Paid with <b>{cost}</b> referrals. Referrals left: <b>{left}</b>.\n🕐 Your delivery is being prepared. You will get a message here when it is delivered.",["name","cost","left"]],
 "buyref.done_instant":["Buying","Referral order (instant)","html","✅ <b>Success:</b> {name}\n\n<code>{unit}</code>\n\n🎁 Paid with <b>{cost}</b> referrals. Referrals left: <b>{left}</b>.",["name","unit","cost","left"]],
 "ref.balance":["Invite & Earn","Approved referrals line","html","\n\n🎁 <b>Referral purchases</b>\nApproved referrals: <b>{ok}</b> · Used: <b>{used}</b> · Available: <b>{avail}</b>\nEach referral is checked by the store owner before it counts. Use them with the \"Buy with referrals\" button on a product page.",["ok","used","avail"]],
 "buyref.lowbal":["Buying","Referral buy: balance too low","html","🔒 <b>Balance too low</b>\n\nTo buy with referrals your balance must be above <b>$1.99</b>.\nYour balance: <b>{balance}</b>\n\nTop up and try again.",["balance"]],
 "offer.new":["Welcome","New-user offer (sent once)","html","🎁 <b>Special offer for new members!</b>\nInvite 10 friends and get 1 month of Gemini Ultra FREE, or 12 months of Gemini Pro FREE! 🚀\n👉 Get your invite link and start here 🔥",[]],
 "btn.offer_invite":["Buttons","Button: Invite friends (offer)","button","📤 Invite friends",[]],
 "btn.main_menu":["Buttons","Button: Main menu (back)","button","⬅️ Main menu",[]],
 "btn.back":["Buttons","Button: Back","button","⬅️ Back",[]],
 "btn.cancel":["Buttons","Button: Cancel","button","❌ Cancel",[]],
 "btn.back_product":["Buttons","Button: Back to product","button","⬅️ Back to product",[]],
 "btn.back_categories":["Buttons","Button: Back to categories","button","⬅️ Back to categories",[]],
 "btn.back_products":["Buttons","Button: Back to products","button","⬅️ Back to products",[]],
 "btn.buy":["Buttons","Button: Buy now","button","✅ Buy now ({price})",["price"]],
 "btn.invite_friends":["Buttons","Button: Invite friends","button","👥 Invite friends",[]],
 "btn.submit_topup":["Buttons","Button: Submit a top-up","button","📤 Submit a top-up",[]],
 "btn.my_referrals":["Buttons","Button: My referrals","button","🎁 My referrals",[]],
 "welcome":["Welcome","Welcome message (start screen)","html","💎 Welcome to <b>Batman Store</b>\n\nYour store for digital subscriptions and activations at great prices.\nTop up with Binance (USDT) and your product is delivered automatically as soon as the payment is confirmed.\n\n🛡️ All products come with a <b>warranty for the whole duration</b>, with direct support - just keep your payment receipt.\n\nChoose below 👇",[]],
 "catalog.title":["Products","Categories heading","html","🛍 <b>Products</b>\n\nPick a category. The number is how many products it has.",[]],
 "catalog.flat":["Products","Product list heading (Gemini-only mode)","html","🛍 <b>Products</b>\n\nPick a product. Price first, then name.",[]],
 "catalog.page":["Products","Page indicator","html","Page {page} of {pages}",["page","pages"]], "btn.page_prev":["Buttons","Button: Previous page","button","⬅️ Previous",[]], "btn.page_next":["Buttons","Button: Next page","button","Next ➡️",[]], "catalog.empty":["Products","No products yet","html","🛍 No products yet. New products are coming soon.",[]],
 "folder.title":["Products","Category heading","html","📁 <b>{category}</b>\n\nPick a product. Price first, then name.",["category"]],
 "folder.empty":["Products","Empty category","html","😕 This category is empty right now.",[]],
 "product.page":["Products","Product page","html","\ud83d\uded2 <b>{name}</b>\n\n{desc}\n\n\ud83d\udcb5 Price: <b>{price}</b>\n\ud83d\udce6 Stock: {stock}{soldout}\n\ud83d\udee1\ufe0f <b>Warranty:</b> covered for the whole duration, with direct support - tap \ud83d\udcac Support anytime.",["name","desc","price","stock","soldout"]],
 "product.stock_instant":["Products","Stock line (instant)","plain","{n} available (instant delivery)",["n"]],
 "product.stock_manual":["Products","Stock line (manual)","plain","{n} available",["n"]],
 "product.sold_out_word":["Products","Stock line (sold out)","plain","sold out",[]],
 "product.sold_out_note":["Products","Sold-out note","plain","\n\nThis product is sold out right now.",[]],
 "product.gone":["Products","Product no longer available","html","😕 This product is no longer available.",[]],
 "buy.out_of_stock":["Buying","Out of stock message","html","😕 This product is out of stock right now. It will be restocked soon, please check back later.",[]],
 "buy.insufficient":["Buying","Not enough balance","html","❌ Not enough balance.\n\nPrice: {price}\nYour balance: {balance}\n\nTop up and try again 👇",["price","balance"]],
 "buy.success":["Buying","Instant purchase success","html","✅ <b>Purchase successful:</b> {name}\n\nHere is your product 👇\n<code>{unit}</code>\n\n💰 New balance: {balance}\n\nThank you for your trust 🙏",["name","unit","balance"]],
 "buy.order_confirmed":["Buying","Manual order confirmed","html","✅ <b>Order confirmed:</b> {name}\n\n🕐 Your delivery is being prepared and will be sent to you here shortly.\nOrder #{oid}\n\n💰 New balance: {balance}\n\nThank you for your trust 🙏",["name","oid","balance"]],
 "buy.gate":["Buying","Buying locked (gate) message","html","🔒 <b>Buying is locked for now</b>\n\nTo buy, either have <b>{min}</b> in your balance or invite <b>{need} friends</b>.\n\nYour balance: <b>{balance}</b>\nFriends joined: <b>{joined} of {need}</b>\n\n<b>Choose one:</b>\n1. Top up <b>{topup_more}</b> more to reach {min}.\n2. Invite {need} friends with your link:\n\n<code>{link}</code>",["need","balance","joined","topup_more","link","min"]],
 "order.delivered":["Orders","Order delivered notice","html","✅ <b>Your order #{oid} has been delivered:</b> {name}\n\nIf anything is missing, tap 🆘 Support and we will help you.",["oid","name"]],
 "orders.empty":["Orders","No purchases yet","html","📦 You have no purchases yet.",[]],
 "orders.title":["Orders","Recent purchases heading","html","📦 <b>Your recent purchases:</b>\n",[]],
 "orders.pending":["Orders","Status: being prepared","plain","Being prepared",[]],
 "orders.delivered":["Orders","Status: delivered","plain","Delivered",[]],
 "balance.text":["Balance","Balance screen","html","💰 Your current balance: <b>{balance}</b>",["balance"]],
 "topup.disabled":["Top up","Top-ups disabled","html","💳 Top-ups are temporarily unavailable. Please check back later.",[]],
 "topup.info":["Top up","Top-up instructions","html","💳 <b>Top up with Binance</b>\n\n1. Open Binance and send USDT via Binance Pay to this ID:\n<code>{binance_id}</code>\n2. After sending, press the button below and send the amount and the Order ID of the transfer.\n3. Our team confirms it and your balance is credited.\n\n⚠️ Pay only via Binance Pay (USDT). Never send to any other address.",["binance_id"]],
 "topup.bep20":["Top up","USDT BEP20 block (shown only when an address is set)","html","\n\n\ud83d\udfe1 <b>Or pay with USDT on BEP20 (BNB Smart Chain)</b>\nSend USDT <b>only on the BEP20 network</b> to this address:\n<code>{addr}</code>\n\n\ud83d\udca1 Log into your own wallet or platform (Trust Wallet, MetaMask, or any exchange), choose USDT on the BEP20 network, and send to the address above.\n\u26a0\ufe0f Send only USDT on BEP20. Other coins or other networks will be lost.\nAfter sending, press the button below and send the amount and the TxID or a screenshot of the transaction.",["addr"]],
 "topup.bep20only":["Top up","Top-up instructions when only USDT BEP20 is ON","html","\ud83d\udcb3 <b>Top up with USDT (BEP20)</b>\n\nSend USDT <b>only on the BEP20 network</b> (BNB Smart Chain) to this address:\n<code>{addr}</code>\n\n\ud83d\udca1 Log into your own wallet or platform (Trust Wallet, MetaMask, or any exchange), choose USDT on the BEP20 network, and send to the address above.\n\u26a0\ufe0f Send only USDT on BEP20. Other coins or other networks will be lost.\nAfter sending, press the button below and send the amount and the TxID or a screenshot of the transaction.\nOur team confirms it and your balance is credited.",["addr"]],
 "topup.solana":["Top up","SOL (Solana) block (shown only when an address is set)","html","\n\n\ud83d\udfe3 <b>Or pay with SOL (Solana)</b>\nSend SOL <b>only on the Solana network</b> to this address:\n<code>{addr}</code>\n\n\ud83d\udcb1 Rate now: <b>{rate}</b> - send the SOL amount equal to the USD you want to add.\n\ud83d\udca1 Log into your own wallet or platform (Phantom, Trust Wallet, or any exchange), and send SOL to the address above.\n\u26a0\ufe0f Send only SOL on Solana. Other coins or other networks will be lost.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.",["addr","rate"]],
 "topup.solanaonly":["Top up","Top-up instructions when only SOL (Solana) is ON","html","\ud83d\udcb3 <b>Top up with SOL (Solana)</b>\n\nSend SOL <b>only on the Solana network</b> to this address:\n<code>{addr}</code>\n\n\ud83d\udcb1 Rate now: <b>{rate}</b>\nSend the SOL amount equal to the USD you want to add - your wallet shows the USD value before you confirm.\n\ud83d\udca1 Log into your own wallet or platform (Phantom, Trust Wallet, or any exchange), and send SOL to the address above.\n\u26a0\ufe0f Send only SOL on Solana. Other coins or other networks will be lost.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.\nOur team confirms it and your balance is credited.",["addr","rate"]],
 "guide.pay":["Top up","How to pay guide (BEP20)","html","\ud83d\udcd6 <b>How to pay with USDT (BEP20)</b>\n\n<b>From Binance (app):</b>\n1\ufe0f\u20e3 Open Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2\ufe0f\u20e3 Tap <b>Withdraw Asset</b>\n3\ufe0f\u20e3 Choose your account and the asset <b>USDT</b>\n4\ufe0f\u20e3 Paste the store address from the Top up screen (tap the address to copy it)\n5\ufe0f\u20e3 Network: choose <b>BNB Smart Chain (BEP20)</b>. Only this one!\n6\ufe0f\u20e3 Enter the amount and tap <b>Withdraw</b>, then confirm with your security verification\n7\ufe0f\u20e3 Come back here, tap <b>Submit a top-up</b>, send the amount, then the <b>TxID</b> or a <b>screenshot</b> of the transaction \u2705\n\n<b>From any other wallet:</b> choose USDT, paste the address, select the <b>BEP20 / BNB Smart Chain</b> network, send, then send us the TxID or a screenshot.\n\n\u26a0\ufe0f Send only USDT on BEP20. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "btn.howtopay":["Top up","How to pay button","button","\ud83d\udcd6 How to pay",[]],
 "kb.card":["Main menu","Status card (keyboard menu style)","html","\ud83e\udd87 <b>Batman Store</b>\nYour store for Gemini and AI subscriptions.\n\n\ud83d\udc64 User ID: <code>{uid}</code>\n\ud83d\udcb0 Wallet: <b>{balance} USD</b>\n\ud83c\udf81 Friends invited: <b>{friends}</b>\n\nSelect an option below:",["uid","balance","friends"]],
 "kb.offers":["Products","Offers header (keyboard menu style)","html","\ud83e\udd87 <b>{title}</b> \ud83d\udc8e\n\n\u2728 Pick an offer \ud83d\udc47\n\ud83d\udcb0 Top up first, then buy.",["title"]],
 "topup.ask_amount":["Top up","Ask amount","html","💵 How much did you send (USD)? Type the number only, e.g. 10",[]],
 "topup.bad_amount":["Top up","Invalid amount","html","❌ Type a valid amount in USD, e.g. 10 (or /cancel to stop)",[]],
 "topup.btc":["Top up","BTC (Bitcoin) block (shown only when an address is set)","html","\n\n\ud83d\udfe0 <b>Or pay with BTC (Bitcoin)</b>\nSend BTC <b>only on the Bitcoin network</b> to this address:\n<code>{addr}</code>\n\n\ud83d\udcb1 Rate now: <b>{rate}</b> - send the BTC amount equal to the USD you want to add.\n\ud83d\udca1 Log into your own wallet or platform (Trust Wallet, OKX, or any exchange), and send BTC to the address above.\n\u26a0\ufe0f Send only Bitcoin (BTC) to this address. Other assets will be lost forever.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.",["addr","rate"]],
 "topup.btconly":["Top up","Top-up instructions when only BTC (Bitcoin) is ON","html","\ud83d\udcb3 <b>Top up with BTC (Bitcoin)</b>\n\nSend BTC <b>only on the Bitcoin network</b> to this address:\n<code>{addr}</code>\n\n\ud83d\udcb1 Rate now: <b>{rate}</b>\nSend the BTC amount equal to the USD you want to add - your wallet shows the USD value before you confirm.\n\ud83d\udca1 Log into your own wallet or platform (Trust Wallet, OKX, or any exchange), and send BTC to the address above.\n\u26a0\ufe0f Send only Bitcoin (BTC) to this address. Other assets will be lost forever.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.\nOur team confirms it and your balance is credited.",["addr","rate"]],
 "topup.eth":["Top up","ETH (Ethereum) block (shown only when an address is set)","html","\n\n🔷 <b>Or pay with ETH (Ethereum)</b>\nSend ETH <b>only on the Ethereum network (ERC20)</b> to this address:\n<code>{addr}</code>\n\n⚠️ For ETH choose the <b>Ethereum (ERC20)</b> network, not BNB Smart Chain. ETH sent on another network will be lost.\n💱 Rate now: <b>{rate}</b> - send the ETH amount equal to the USD you want to add.\n💡 Log into your own wallet or platform (Trust Wallet, OKX, or any exchange), and send ETH on the Ethereum network to the address above.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.",["addr","rate"]],
 "topup.ethonly":["Top up","Top-up instructions when only ETH (Ethereum) is ON","html","💳 <b>Top up with ETH (Ethereum)</b>\n\nSend ETH <b>only on the Ethereum network (ERC20)</b> to this address:\n<code>{addr}</code>\n\n⚠️ Send only Ethereum (ETH) on the <b>Ethereum network</b> to this address. Other assets or other networks (like BNB Smart Chain) will be lost forever.\n💱 Rate now: <b>{rate}</b>\nSend the ETH amount equal to the USD you want to add - your wallet shows the USD value before you confirm.\n💡 Log into your own wallet or platform (Trust Wallet, OKX, or any exchange), and send ETH on the Ethereum network to the address above.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.\nOur team confirms it and your balance is credited.",["addr","rate"]],
 "topup.trx":["Top up","TRX (Tron) block (shown only when an address is set)","html","\n\n🔴 <b>Or pay with TRX (Tron)</b>\nSend TRX <b>only on the Tron network (TRC20)</b> to this address:\n<code>{addr}</code>\n\n💱 Rate now: <b>{rate}</b> - send the TRX amount equal to the USD you want to add.\n💡 Log into your own wallet or platform (Trust Wallet, OKX, or any exchange), and send TRX to the address above.\n⚠️ Send only Tron (TRX) to this address. Other assets will be lost forever.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.",["addr","rate"]],
 "topup.trxonly":["Top up","Top-up instructions when only TRX (Tron) is ON","html","💳 <b>Top up with TRX (Tron)</b>\n\nSend TRX <b>only on the Tron network (TRC20)</b> to this address:\n<code>{addr}</code>\n\n💱 Rate now: <b>{rate}</b>\nSend the TRX amount equal to the USD you want to add - your wallet shows the USD value before you confirm.\n💡 Log into your own wallet or platform (Trust Wallet, OKX, or any exchange), and send TRX to the address above.\n⚠️ Send only Tron (TRX) to this address. Other assets will be lost forever.\nAfter sending, press the button below and send the USD amount and the TxID or a screenshot of the transaction.\nOur team confirms it and your balance is credited.",["addr","rate"]],
 "topup.picknet":["Top up","Network picker (shown when both BEP20 and Solana are ON)","html","\n\n\ud83c\udf10 <b>Choose the network you want to pay with:</b>",[]],
 "topup.okx":["Top up","OKX step-by-step help","html","\ud83d\udcd8 <b>Paying from OKX - step by step</b>\n\n1. Open the OKX app and log into your own account.\n2. Tap <b>Assets</b> then <b>Withdraw</b>.\n3. Choose the coin: <b>USDT</b> (for BEP20), <b>SOL</b> (for Solana), <b>BTC</b> (for Bitcoin), <b>ETH</b> (for Ethereum) or <b>TRX</b> (for Tron).\n4. Choose the network: USDT \u2192 <b>BNB Smart Chain (BEP20)</b> - SOL \u2192 <b>Solana</b> - BTC \u2192 <b>Bitcoin</b> - ETH \u2192 <b>Ethereum (ERC20)</b> - TRX \u2192 <b>Tron (TRC20)</b>.\n5. Paste the store address from the previous message.\n6. Enter the amount (your USD amount, or the coin equivalent at the shown rate).\n7. On the confirm screen OKX shows its withdrawal fee and minimum - OKX sets these and they can change. The store receives what arrives after the fee, so send a little extra if needed.\n8. Confirm the withdrawal.\n9. When OKX marks it sent, come back here, tap <b>Submit a top-up</b>, and send your USD amount + the TxID or a screenshot.",[]],
 "guide.net":["Top up","How to pay: step 1 network picker","html","📖 <b>How to pay</b>\n\n<b>Step 1 of 2:</b> which coin / network will you use to top up?",[]],
 "guide.app":["Top up","How to pay: step 2 app picker","html","📖 <b>How to pay with {coin}</b>\n\n<b>Step 2 of 2:</b> which app will you send from?",[]],
 "guide.bin.bep20":["Top up","Guide: Binance to USDT BEP20","html","📖 <b>Pay with USDT (BEP20) from Binance</b>\n\n1️⃣ Open Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Tap <b>Withdraw Asset</b>\n3️⃣ Choose your account and the asset <b>USDT</b>\n4️⃣ Paste the store address from the Top up screen (tap the address to copy it)\n5️⃣ Network: choose <b>BNB Smart Chain (BEP20)</b>. Only this one!\n6️⃣ Enter the amount and tap <b>Withdraw</b>, then confirm with your security verification\n7️⃣ Come back here, tap <b>Submit a top-up</b>, send the amount, then the <b>TxID</b> or a <b>screenshot</b> of the transaction ✅\n\n⚠️ Send only USDT on BEP20. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.bin.solana":["Top up","Guide: Binance to SOL Solana","html","📖 <b>Pay with SOL (Solana) from Binance</b>\n\n1️⃣ Open Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Tap <b>Withdraw Asset</b>\n3️⃣ Choose your account and the asset <b>SOL</b>\n4️⃣ Paste the store Solana address from the Top up screen (tap the address to copy it)\n5️⃣ Network: choose <b>Solana</b>. Only this one!\n6️⃣ Enter the SOL amount equal to the USD you want (the Top up screen shows the current SOL/USD rate) and tap <b>Withdraw</b>, then confirm with your security verification\n7️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> of the transaction ✅\n\n⚠️ Send only SOL on the Solana network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.bin.btc":["Top up","Guide: Binance to BTC Bitcoin","html","📖 <b>Pay with BTC (Bitcoin) from Binance</b>\n\n1️⃣ Open Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Tap <b>Withdraw Asset</b>\n3️⃣ Choose your account and the asset <b>BTC</b>\n4️⃣ Paste the store Bitcoin address from the Top up screen (tap the address to copy it)\n5️⃣ Network: choose <b>Bitcoin</b>. Only this one!\n6️⃣ Enter the BTC amount equal to the USD you want (the Top up screen shows the current BTC/USD rate) and tap <b>Withdraw</b>, then confirm with your security verification\n7️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> of the transaction ✅\n\n⚠️ Send only BTC on the Bitcoin network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.other.bep20":["Top up","Guide: other wallet to USDT BEP20","html","📖 <b>Pay with USDT (BEP20) from another wallet</b>\n\n1️⃣ Open your wallet app (Trust Wallet, MetaMask, or any other)\n2️⃣ Choose <b>USDT</b> and tap <b>Send</b>\n3️⃣ Paste the store address from the Top up screen (tap the address to copy it)\n4️⃣ Network: choose <b>BEP20 / BNB Smart Chain</b>. Only this one!\n5️⃣ Enter the amount and confirm the transaction\n6️⃣ Come back here, tap <b>Submit a top-up</b>, send the amount, then the <b>TxID</b> or a <b>screenshot</b> ✅\n\n⚠️ Send only USDT on BEP20. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.other.solana":["Top up","Guide: other wallet to SOL Solana","html","📖 <b>Pay with SOL (Solana) from another wallet</b>\n\n1️⃣ Open your wallet app (Trust Wallet, Phantom, or any other)\n2️⃣ Choose <b>SOL</b> and tap <b>Send</b>\n3️⃣ Paste the store Solana address from the Top up screen (tap the address to copy it)\n4️⃣ Network: choose <b>Solana</b>. Only this one!\n5️⃣ Enter the SOL amount equal to the USD you want (the Top up screen shows the current SOL/USD rate) and confirm\n6️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> ✅\n\n⚠️ Send only SOL on the Solana network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.bin.eth":["Top up","Guide: Binance to ETH Ethereum","html","📖 <b>Pay with ETH (Ethereum) from Binance</b>\n\n1️⃣ Open Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Tap <b>Withdraw Asset</b>\n3️⃣ Choose your account and the asset <b>ETH</b>\n4️⃣ Paste the store address from the Top up screen (tap the address to copy it)\n5️⃣ Network: choose <b>Ethereum (ERC20)</b>. Only this one! Not BNB Smart Chain.\n6️⃣ Enter the ETH amount equal to the USD you want (the Top up screen shows the current ETH/USD rate) and tap <b>Withdraw</b>, then confirm with your security verification\n7️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> of the transaction ✅\n\n⚠️ Send only ETH on the Ethereum network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.bin.trx":["Top up","Guide: Binance to TRX Tron","html","📖 <b>Pay with TRX (Tron) from Binance</b>\n\n1️⃣ Open Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Tap <b>Withdraw Asset</b>\n3️⃣ Choose your account and the asset <b>TRX</b>\n4️⃣ Paste the store Tron address from the Top up screen (tap the address to copy it)\n5️⃣ Network: choose <b>Tron (TRC20)</b>. Only this one!\n6️⃣ Enter the TRX amount equal to the USD you want (the Top up screen shows the current TRX/USD rate) and tap <b>Withdraw</b>, then confirm with your security verification\n7️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> of the transaction ✅\n\n⚠️ Send only TRX on the Tron network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.other.eth":["Top up","Guide: other wallet to ETH Ethereum","html","📖 <b>Pay with ETH (Ethereum) from another wallet</b>\n\n1️⃣ Open your wallet app (Trust Wallet, MetaMask, or any other)\n2️⃣ Choose <b>ETH</b> on the <b>Ethereum</b> network and tap <b>Send</b>\n3️⃣ Paste the store address from the Top up screen (tap the address to copy it)\n4️⃣ Network: <b>Ethereum (ERC20)</b>. Only this one! For ETH you must choose the Ethereum network, not BNB Smart Chain.\n5️⃣ Enter the ETH amount equal to the USD you want (the Top up screen shows the current ETH/USD rate) and confirm\n6️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> ✅\n\n⚠️ Send only ETH on the Ethereum network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.other.trx":["Top up","Guide: other wallet to TRX Tron","html","📖 <b>Pay with TRX (Tron) from another wallet</b>\n\n1️⃣ Open your wallet app (Trust Wallet, TronLink, or any other)\n2️⃣ Choose <b>TRX</b> and tap <b>Send</b>\n3️⃣ Paste the store Tron address from the Top up screen (tap the address to copy it)\n4️⃣ Network: <b>Tron (TRC20)</b>. Only this one!\n5️⃣ Enter the TRX amount equal to the USD you want (the Top up screen shows the current TRX/USD rate) and confirm\n6️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> ✅\n\n⚠️ Send only TRX on the Tron network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "guide.other.btc":["Top up","Guide: other wallet to BTC Bitcoin","html","📖 <b>Pay with BTC (Bitcoin) from another wallet</b>\n\n1️⃣ Open your wallet app (Trust Wallet, or any other)\n2️⃣ Choose <b>BTC</b> and tap <b>Send</b>\n3️⃣ Paste the store Bitcoin address from the Top up screen (tap the address to copy it)\n4️⃣ Network: choose <b>Bitcoin</b>. Only this one!\n5️⃣ Enter the BTC amount equal to the USD you want (the Top up screen shows the current BTC/USD rate) and confirm\n6️⃣ Come back here, tap <b>Submit a top-up</b>, send the USD amount, then the <b>TxID</b> or a <b>screenshot</b> ✅\n\n⚠️ Send only BTC on the Bitcoin network. Other coins or other networks will be lost.\nOur team confirms it and your balance is credited.",[]],
 "topup.ask_ref":["Top up","Ask Binance Order ID","html","Now send the <b>Binance Order ID</b> of the transfer (you find it in the transfer details in Binance):",[]],
 "topup.short_ref":["Top up","Order ID too short","html","❌ That Order ID looks too short. Send it again (or /cancel)",[]],
 "topup.received":["Top up","Request received","html","✅ Your top-up request #{tid} was received.\nAmount: {amount}\nCoin / network: {method}\n\nOnce confirmed, your balance will be credited and you will be notified here.\n\n⏳ Processing may take more than 60 minutes due to network congestion and high load on the network servers.",["tid","amount","method"]],
 "topup.firstdouble":["Top up","First top-up doubled line","html","🎁 This is your first top-up, so it gets doubled: you will receive <b>{total}</b> in total.",["total"]],
 "offer.double":["Welcome","Double first top-up offer (new users)","html","🎁 <b>Double your first top-up!</b>\n\nTop up <b>$5</b> or more and get 2x the balance on your first top-up (up to <b>$25</b>).\n\nExample: top up $10 and get $20 to spend.",[]],
 "topup.confirmed":["Top up","Top-up confirmed","html","✅ <b>Your top-up is confirmed!</b>\n<b>{amount}</b> was added to your balance.\n🪙 Coin / network: {method}\n💰 New balance: {balance}",["amount","balance","method"]],
 "topup.rejected":["Top up","Top-up rejected","html","❌ Your top-up request #{tid} · {method} was not confirmed. If you did send the payment, please contact support.",["tid","method"]],
 "support.prompt":["Support","Support prompt","html","🆘 Type your message for support and send it. It will reach our team.",[]],
 "support.received":["Support","Support message received","html","✅ Your message reached our team. We will reply here as soon as possible.",[]],
 "support.reply":["Support","Support reply to user","html","🆘 <b>Support reply:</b>\n\n{text}",["text"]],
 "balance.updated":["Balance","Balance updated by store","html","💰 <b>Balance updated by the store.</b>\nNew balance: <b>{balance}</b>",["balance"]],
 "ref.page":["Invite & Earn","Invite & Earn screen (referral description)","html","🎁 <b>Invite & Earn</b>\n\nShare your personal link. When someone joins Batman Store from it, you get <b>{bonus}</b> on your balance right away. Collect $4.00 in referrals to be able to buy.\n\n🔗 Your link:\n<code>{link}</code>\n\n👥 Joined with your link: <b>{joined}</b>\n✅ Made their first purchase (rewarded): <b>{rewarded}</b>\n🔓 To buy without $5.00 in your balance, invite {need} friends (joined {joined_cap} of {need})\n💵 Earned: <b>{earned}</b>",["bonus","link","joined","rewarded","need","joined_cap","earned"]],
 "ref.joined":["Invite & Earn", "Referral joined notice (to referrer)", "html", "🎉 <b>New referral!</b>\n\nSomeone joined Batman Store with your link. <b>{bonus}</b> was added to your balance.\n💰 Your balance: <b>{balance}</b>\n\n⚠️ You need to collect <b>$4.00</b> in referrals before you can buy. Collected so far: <b>{collected}</b>.\n\nKeep sharing your link:\n<code>{link}</code>", ["bonus", "balance", "collected", "link"]],
 "buy.refmin":["Buying", "Referral credit: less than $4 collected", "html", "🔒 <b>Not enough referral earnings</b>\n\nYou need to collect <b>$4.00</b> in referrals to buy.\nCollected so far: <b>{collected}</b>\n\nInvite more friends.", ["collected"]],
 "buy.reftop":["Buying", "Referral credit: activate account with top-up", "html", "💳 <b>Activate your account</b>\n\nThe minimum balance must be <b>{min}</b> to activate the account. Top up at least <b>{min}</b>, then come back and buy.", ["min"]],
 "ref.reward":["Invite & Earn","Referral reward notice","html","🎉 <b>Referral reward!</b>\n\nSomeone you invited just made their first purchase. <b>{bonus}</b> was added to your balance.\n💰 New balance: {balance}\n\nKeep sharing your link:\n<code>{link}</code>",["bonus","balance","link"]],
};
const BC_DEFAULTS = BROADCAST_TEMPLATES.map(function (t) { return { t: t.t, m: t.m }; });
BC_DEFAULTS.forEach(function (t, i) {
  TEXT_DEFS["bc." + i + ".t"] = ["Broadcast templates", "Template " + (i + 1) + " title", "button", t.t, []];
  TEXT_DEFS["bc." + i + ".m"] = ["Broadcast templates", "Template " + (i + 1) + " message", "html", t.m, []];
});
let DBGX = null;
let TXO = {}; let TXO_L = {}; let TXO_AT = 0;
function applyBcOverrides() {
  BC_DEFAULTS.forEach(function (d, i) {
    BROADCAST_TEMPLATES[i].t = tx("bc." + i + ".t");
    BROADCAST_TEMPLATES[i].m = tx("bc." + i + ".m");
  });
}
async function loadTexts(kv, force) {
  if (!force && Date.now() - TXO_AT < 120000) return;
  try { await syncBotRuntimeCfg(kv); } catch (e) { }
  try { TXO = (await kv.get("texts", "json")) || {}; } catch (e) { TXO = TXO || {}; }
  try { TXO_L = (await kv.get("texts_lang", "json")) || {}; } catch (e) { TXO_L = TXO_L || {}; }
  TXO_AT = Date.now();
  try { await loadPM(kv); } catch (e) { }
  applyBcOverrides();
}
function phsIn(str) { const out = []; String(str).replace(/\{([a-z_]+)\}/g, function (m, k) { out.push(k); return m; }); return out; }
function htmlBalanced(str) {
  const re = /<(\/?)(b|i|u|s|code|pre|a|strong|em|tg-spoiler)(\s[^>]*)?>/gi; const st = []; let m;
  while ((m = re.exec(str))) { if (m[1]) { if (st.pop() !== m[2].toLowerCase()) return false; } else st.push(m[2].toLowerCase()); }
  return st.length === 0 && !/<(?!\/?(b|i|u|s|code|pre|a|strong|em|tg-spoiler)[\s>])/i.test(str.replace(/<a\s[^>]*>/gi, "<a>"));
}
function validateText(key, val) {
  const d = TEXT_DEFS[key]; if (!d) return "Unknown text key";
  val = String(val);
  const max = d[2] === "button" ? 64 : 3500;
  if (val.length > max) return "Too long (max " + max + " characters)";
  const bad = phsIn(val).filter(function (p) { return d[4].indexOf(p) < 0; });
  if (bad.length) return "Unknown placeholder: {" + bad[0] + "}. Allowed: " + (d[4].map(function (p) { return "{" + p + "}"; }).join(" ") || "none");
  if (d[2] === "html" && !htmlBalanced(val)) return "HTML tags are not balanced (use only b, i, u, s, code, pre, a)";
  return "";
}
function tx(key, vars) {
  const d = TEXT_DEFS[key]; if (!d) return String(key || ""); let t = d[3];
  const o = TXO[key];
  if (typeof o === "string" && o.trim() && !validateText(key, o)) t = o; else t = adaptDefault(key, t);
  const res = t.replace(/\{([a-z_]+)\}/g, function (m, k) { return vars && vars[k] !== undefined ? String(vars[k]) : m; });
  try { if (key.indexOf("bc.") !== 0 && res && !(typeof o === "string" && o.trim() && !validateText(key, o))) { if (TXREG.size > 700) TXREG.clear(); TXREG.set(res, { k: key, v: vars || {} }); } } catch (e) { }
  return res;
}
// ---------- Customer languages (ar, hi, ru, fr; English is the base text) ----------
const I18N = {"ar": {"S": {"catalog.page": "صفحة {page} من {pages}", "btn.page_prev": "⬅️ السابق", "btn.page_next": "التالي ➡️",  "menu.withdraw": "💸 سحب الرصيد", "wd.text": "💸 <b>سحب رصيدك</b>\n\n💰 الرصيد: <b>{balance}</b>\n✅ يمكنك سحب: <b>{cap}</b>\n\n📥 إجمالي الإيداع: {dep}\n🛒 إجمالي الشراء: {spent}\n💸 المسحوب سابقًا: {wd}\n🎁 المكافأة (غير قابلة للسحب): {bonus}\n\n<i>يمكنك سحب المال الذي أودعته ولم تصرفه فقط. المكافأة ورصيد الإحالة يبقيان للشراء من المتجر ولا يمكن سحبهما.</i>\n\n💵 الحد الأدنى للسحب: <b>{min}</b>", "wd.pending": "\n⏳ طلب قيد الانتظار: <b>{amount}</b> إلى <code>{addr}</code>", "btn.wd_start": "💸 طلب سحب", "wd.ask_amount": "💸 كم تريد أن تسحب (بالدولار)؟\n\nالمتاح: <b>{cap}</b> · الحد الأدنى <b>{min}</b>\nاكتب الرقم فقط، مثال: 10.", "wd.bad_amount": "❌ اكتب مبلغًا صحيحًا بالدولار، مثال: 10 (أو /cancel للإلغاء).", "wd.low": "❌ الحد الأدنى للسحب هو <b>{min}</b>.", "wd.over": "❌ يمكنك سحب <b>{cap}</b> كحد أقصى الآن. اكتب مبلغًا أصغر.", "wd.ask_addr": "💸 أرسل عنوان المحفظة الذي تريد استلام <b>{amount}</b> عليه.\n\n⚠️ تحقق منه جيدًا: العنوان الخاطئ لا يمكن إرجاعه.", "wd.bad_addr": "❌ هذا لا يبدو عنوان محفظة. أرسله مرة أخرى (سطر واحد بدون فراغات).", "wd.confirm": "💸 <b>تأكيد السحب</b>\n\nالمبلغ: <b>{amount}</b>\nالعنوان:\n<code>{addr}</code>\n\nتحقق من العنوان. لا يُخصم شيء من رصيدك حتى يوافق فريقنا ويرسل المبلغ.", "btn.wd_send": "✅ تأكيد الطلب", "wd.done": "⏳ <b>تم إرسال طلب السحب</b>\n\nالطلب <b>#{id}</b> بمبلغ <b>{amount}</b> وصل إلى فريقنا.\nالعنوان:\n<code>{addr}</code>\n\nلم يُخصم أي شيء بعد. ستوصلك رسالة هنا بعد الإرسال.", "wd.already": "⏳ لديك طلب سحب قيد الانتظار. يمكنك إرسال طلب جديد بعد معالجته.", "wd.off": "🚧 السحب غير متاح حاليًا. حاول لاحقًا.", "menu.products": "🛍 المنتجات", "menu.balance": "💰 رصيدي", "menu.topup": "➕ شحن الرصيد", "menu.orders": "📦 طلباتي", "menu.support": "🆘 الدعم", "menu.invite": "🎁 ادعُ واربح", "btn.buyref": "🎁 اشترِ بالإحالات ({n})", "buyref.short": "🎁 <b>عدد الإحالات المقبولة غير كافٍ</b>\n\nهذا المنتج يكلّف <b>{cost}</b> إحالة مقبولة. لديك <b>{avail}</b> متاحة.\n\nشارك رابط الدعوة الخاص بك. يتم فحص كل إحالة من مالك المتجر قبل احتسابها.", "buyref.done": "✅ <b>تم تأكيد الطلب:</b> {name}\n\n🎁 تم الدفع بـ <b>{cost}</b> إحالة. الإحالات المتبقية: <b>{left}</b>.\n🕐 جارٍ تجهيز طلبك. ستصلك رسالة هنا عند التسليم.", "buyref.done_instant": "✅ <b>تم بنجاح:</b> {name}\n\n<code>{unit}</code>\n\n🎁 تم الدفع بـ <b>{cost}</b> إحالة. الإحالات المتبقية: <b>{left}</b>.", "ref.balance": "\n\n🎁 <b>الشراء بالإحالات</b>\nالإحالات المقبولة: <b>{ok}</b> · المستخدمة: <b>{used}</b> · المتاحة: <b>{avail}</b>\nيتم فحص كل إحالة من مالك المتجر قبل احتسابها. استخدمها عبر زر \"اشترِ بالإحالات\" في صفحة المنتج.", "buyref.lowbal": "🔒 <b>رصيدك منخفض</b>\n\nللشراء بالإحالات يجب أن يكون رصيدك أعلى من <b>$1.99</b>.\nرصيدك: <b>{balance}</b>\n\nاشحن رصيدك وحاول مرة أخرى.", "offer.new": "🎁 <b>عرض خاص للأعضاء الجدد!</b>\nادعُ 10 أصدقاء واحصل على شهر من Gemini Ultra مجانًا، أو 12 شهرًا من Gemini Pro مجانًا! 🚀\n👉 احصل على رابط الدعوة وابدأ من هنا 🔥", "btn.offer_invite": "📤 ادعُ أصدقاءك", "btn.main_menu": "⬅️ القائمة الرئيسية", "btn.back_categories": "⬅️ العودة إلى الأقسام", "btn.back_products": "⬅️ العودة إلى المنتجات", "btn.buy": "✅ اشترِ الآن ({price})", "btn.invite_friends": "👥 ادعُ أصدقاءك", "btn.submit_topup": "📤 إرسال طلب شحن", "btn.my_referrals": "🎁 إحالاتي", "welcome": "💎 مرحبًا بك في <b>Batman Store</b>\n\nمتجرك للاشتراكات والتفعيلات الرقمية بأسعار ممتازة.\n{topline}\n🛡️ جميع المنتجات مع <b>ضمان طوال المدة</b> ودعم مباشر، فقط احتفظ بإيصال الدفع.\n\nاختر من الأسفل 👇", "catalog.title": "🛍 <b>المنتجات</b>\n\nاختر قسمًا. الرقم هو عدد المنتجات فيه.", "catalog.flat": "🛍 <b>المنتجات</b>\n\nاختر منتجًا. السعر أولًا ثم الاسم.", "catalog.empty": "🛍 لا توجد منتجات بعد. منتجات جديدة قريبًا.", "folder.title": "📁 <b>{category}</b>\n\nاختر منتجًا. السعر أولًا ثم الاسم.", "folder.empty": "😕 هذا القسم فارغ حاليًا.", "product.page": "🛒 <b>{name}</b>\n\n{desc}\n\n💵 السعر: <b>{price}</b>\n📦 المخزون: {stock}{soldout}\n🛡️ <b>الضمان:</b> يغطي كامل المدة مع دعم مباشر - اضغط 💬 الدعم في أي وقت.", "product.stock_instant": "{n} متوفر (تسليم فوري)", "product.stock_manual": "{n} متوفر", "product.sold_out_word": "نفد المخزون", "product.sold_out_note": "\n\nهذا المنتج نفد حاليًا.", "product.gone": "😕 هذا المنتج لم يعد متوفرًا.", "buy.out_of_stock": "😕 هذا المنتج نفد حاليًا. سيُعاد توفيره قريبًا، يرجى المحاولة لاحقًا.", "buy.insufficient": "❌ الرصيد غير كافٍ.\n\nالسعر: {price}\nرصيدك: {balance}\n\nاشحن رصيدك وحاول مرة أخرى 👇", "buy.success": "✅ <b>تمت عملية الشراء بنجاح:</b> {name}\n\nإليك منتجك 👇\n<code>{unit}</code>\n\n💰 رصيدك الجديد: {balance}\n\nشكرًا لثقتك 🙏", "buy.order_confirmed": "✅ <b>تم تأكيد الطلب:</b> {name}\n\n🕐 جارٍ تجهيز طلبك وسيصلك هنا قريبًا.\nرقم الطلب #{oid}\n\n💰 رصيدك الجديد: {balance}\n\nشكرًا لثقتك 🙏", "buy.gate": "🔒 <b>الشراء مقفل حاليًا</b>\n\nللشراء، يجب أن يكون في رصيدك <b>{min}</b> أو أن تدعو <b>{need} أصدقاء</b>.\n\nرصيدك: <b>{balance}</b>\nالأصدقاء المنضمون: <b>{joined} من {need}</b>\n\n<b>اختر واحدًا:</b>\n1. اشحن <b>{topup_more}</b> إضافية للوصول إلى {min}.\n2. ادعُ {need} أصدقاء برابطك:\n\n<code>{link}</code>", "order.delivered": "✅ <b>تم تسليم طلبك #{oid}:</b> {name}\n\nإذا كان هناك شيء ناقص، اضغط 🆘 الدعم وسنساعدك.", "orders.empty": "📦 ليس لديك أي مشتريات بعد.", "orders.title": "📦 <b>مشترياتك الأخيرة:</b>\n", "orders.pending": "قيد التجهيز", "orders.delivered": "تم التسليم", "balance.text": "💰 رصيدك الحالي: <b>{balance}</b>", "topup.disabled": "💳 شحن الرصيد غير متاح مؤقتًا. يرجى المحاولة لاحقًا.", "topup.info": "<b>الشحن عبر Binance</b>\n\n1. افتح Binance وأرسل USDT عبر Binance Pay إلى هذا المعرّف:\n<code>{binance_id}</code>\n2. بعد الإرسال، اضغط الزر أدناه وأرسل المبلغ ومعرّف الطلب (Order ID) للتحويل.\n3. يؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.\n\n{warn}", "btn.howtopay": "📖 طريقة الدفع", "kb.card": "💎 <b>Batman Store</b>\nمتجرك لاشتراكات Gemini والذكاء الاصطناعي.\n\n👤 معرّف المستخدم: <code>{uid}</code>\n💰 المحفظة: <b>{balance} USD</b>\n🎁 الأصدقاء المدعوون: <b>{friends}</b>\n\nاختر من الخيارات أدناه:", "kb.offers": "💎 <b>{title}</b> 💎\n\n✨ اختر عرضًا 👇\n💰 اشحن رصيدك أولًا ثم اشترِ.", "topup.ask_amount": "💵 كم أرسلت (بالدولار USD)؟ اكتب الرقم فقط، مثال: 10", "topup.bad_amount": "❌ اكتب مبلغًا صحيحًا بالدولار، مثال: 10 (أو /cancel للإيقاف)", "topup.picknet": "\n\n🌐 <b>اختر الشبكة التي تريد الدفع بها:</b>", "guide.net": "📖 <b>طريقة الدفع</b>\n\n<b>الخطوة 1 من 2:</b> ما العملة / الشبكة التي ستستخدمها للشحن؟", "guide.app": "📖 <b>طريقة الدفع بـ {coin}</b>\n\n<b>الخطوة 2 من 2:</b> من أي تطبيق سترسل؟", "topup.ask_ref": "أرسل الآن <b>معرّف طلب Binance (Order ID)</b> للتحويل (تجده في تفاصيل التحويل داخل Binance):", "topup.ask_ref.b": "أرسل الآن <b>معرّف طلب Binance (Order ID)</b> (Binance Pay)، أو <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة (تحويل عملات رقمية):", "topup.ask_ref.c": "أرسل الآن <b>TxID</b> الخاص بتحويلك، أو <b>لقطة شاشة</b> للمعاملة (تجد الـ TxID في تفاصيل المعاملة داخل محفظتك):", "topup.short_ref": "❌ معرّف الطلب قصير جدًا. أرسله مرة أخرى (أو /cancel)", "topup.short_ref.b": "❌ معرّف الطلب / TxID قصير جدًا. أرسله مرة أخرى، أو أرسل لقطة شاشة للمعاملة (أو /cancel)", "topup.short_ref.c": "❌ الـ TxID قصير جدًا. أرسله مرة أخرى، أو أرسل لقطة شاشة للمعاملة (أو /cancel)", "topup.firstdouble": "🎁 هذا أول شحن لك، لذلك سيتم مضاعفته: ستحصل على <b>{total}</b> في المجموع.", "offer.double": "🎁 <b>ضاعف أول شحن لك!</b>\n\nاشحن <b>$5</b> أو أكثر واحصل على ضعف الرصيد عند أول شحن (حتى <b>$25</b>).\n\nمثال: اشحن $10 واحصل على $20 للإنفاق.", "topup.received": "✅ تم استلام طلب الشحن #{tid}.\nالمبلغ: {amount}\nالعملة / الشبكة: {method}\n\nبعد التأكيد سيُضاف الرصيد إلى حسابك وسيصلك إشعار هنا.\n\n⏳ قد تستغرق المعالجة أكثر من 60 دقيقة بسبب ازدحام الشبكة والضغط العالي على خوادم الشبكة.", "topup.confirmed": "✅ <b>تم تأكيد شحن رصيدك!</b>\nتمت إضافة <b>{amount}</b> إلى رصيدك.\n🪙 العملة / الشبكة: {method}\n💰 رصيدك الجديد: {balance}", "topup.rejected": "❌ لم يتم تأكيد طلب الشحن #{tid} · {method}. إذا كنت قد أرسلت الدفعة فعلًا، يرجى التواصل مع الدعم.", "support.prompt": "🆘 اكتب رسالتك للدعم وأرسلها. ستصل إلى فريقنا.", "support.received": "✅ وصلت رسالتك إلى فريقنا. سنرد عليك هنا في أقرب وقت ممكن.", "support.reply": "🆘 <b>رد الدعم:</b>\n\n{text}", "balance.updated": "💰 <b>تم تحديث رصيدك من المتجر.</b>\nالرصيد الجديد: <b>{balance}</b>", "ref.page": "🎁 <b>ادعُ واربح</b>\n\nشارك رابطك الشخصي. عندما ينضم شخص إلى Batman Store من خلاله، تحصل فوراً على <b>{bonus}</b> في رصيدك. اجمع $4.00 من الإحالات لتتمكن من الشراء.\n\n🔗 رابطك:\n<code>{link}</code>\n\n👥 المنضمون عبر رابطك: <b>{joined}</b>\n✅ أتمّوا أول عملية شراء (تمت مكافأتك): <b>{rewarded}</b>\n🔓 للشراء دون وجود $5.00 في رصيدك، ادعُ {need} أصدقاء (انضم {joined_cap} من {need})\n💵 الأرباح: <b>{earned}</b>", "ref.reward": "🎉 <b>مكافأة إحالة!</b>\n\nشخص دعوته أتمّ للتو أول عملية شراء. تمت إضافة <b>{bonus}</b> إلى رصيدك.\n💰 رصيدك الجديد: {balance}\n\nواصل مشاركة رابطك:\n<code>{link}</code>", "topup.okx": "📘 <b>الدفع من OKX - خطوة بخطوة</b>\n\n1. افتح تطبيق OKX وسجّل الدخول إلى حسابك.\n2. اضغط <b>Assets</b> ثم <b>Withdraw</b>.\n3. اختر العملة: <b>USDT</b> (لشبكة BEP20)، <b>SOL</b> (لـ Solana)، <b>BTC</b> (لـ Bitcoin)، <b>ETH</b> (لـ Ethereum) أو <b>TRX</b> (لـ Tron).\n4. اختر الشبكة: USDT ← <b>BNB Smart Chain (BEP20)</b> - SOL ← <b>Solana</b> - BTC ← <b>Bitcoin</b> - ETH ← <b>Ethereum (ERC20)</b> - TRX ← <b>Tron (TRC20)</b>.\n5. الصق عنوان المتجر من الرسالة السابقة.\n6. أدخل المبلغ (بالدولار، أو ما يعادله بالعملة حسب السعر المعروض).\n7. في شاشة التأكيد تعرض OKX رسوم السحب والحد الأدنى - تحددها OKX وقد تتغير. يستلم المتجر ما يصل بعد الرسوم، فأرسل مبلغًا أكبر قليلًا عند الحاجة.\n8. أكّد عملية السحب.\n9. عندما تعرض OKX أنها أُرسلت، عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل مبلغك بالدولار + الـ TxID أو لقطة شاشة.", "guide.pay": "📖 <b>طريقة الدفع بـ USDT (BEP20)</b>\n\n<b>من Binance (التطبيق):</b>\n1️⃣ افتح Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ اضغط <b>Withdraw Asset</b>\n3️⃣ اختر حسابك والأصل <b>USDT</b>\n4️⃣ الصق عنوان المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n5️⃣ الشبكة: اختر <b>BNB Smart Chain (BEP20)</b>. هذه فقط!\n6️⃣ أدخل المبلغ واضغط <b>Withdraw</b>، ثم أكّد بالتحقق الأمني\n7️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ ثم <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة ✅\n\n<b>من أي محفظة أخرى:</b> اختر USDT، والصق العنوان، واختر شبكة <b>BEP20 / BNB Smart Chain</b>، وأرسل، ثم أرسل لنا الـ TxID أو لقطة شاشة.\n\n⚠️ أرسل USDT فقط عبر BEP20. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "topup.bep20": "\n\n🟡 <b>أو ادفع بـ USDT on BEP20 (BNB Smart Chain)</b>\nأرسل USDT <b>فقط عبر شبكة BEP20</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, MetaMask، أو أي منصة تداول)، واختر USDT وأرسل إلى العنوان أعلاه.\n⚠️ أرسل USDT فقط عبر BEP20. أي عملات أخرى أو شبكات أخرى ستضيع.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ والـ TxID أو لقطة شاشة للمعاملة.", "topup.bep20only": "💳 <b>الشحن بـ USDT (BEP20)</b>\n\nأرسل USDT <b>فقط عبر شبكة BEP20 (BNB Smart Chain)</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, MetaMask، أو أي منصة تداول)، واختر USDT وأرسل إلى العنوان أعلاه.\n⚠️ أرسل USDT فقط عبر BEP20. أي عملات أخرى أو شبكات أخرى ستضيع.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ والـ TxID أو لقطة شاشة للمعاملة.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.bin.bep20": "📖 <b>الدفع بـ USDT (BEP20) من Binance</b>\n\n1️⃣ افتح Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ اضغط <b>Withdraw Asset</b>\n3️⃣ اختر حسابك والأصل <b>USDT</b>\n4️⃣ الصق عنوان المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n5️⃣ الشبكة: اختر <b>BNB Smart Chain (BEP20)</b>. هذه فقط!\n6️⃣ أدخل المبلغ واضغط <b>Withdraw</b>، ثم أكّد بالتحقق الأمني\n7️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ ثم <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة ✅\n\n⚠️ أرسل USDT فقط عبر BEP20. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.other.bep20": "📖 <b>الدفع بـ USDT (BEP20) من محفظة أخرى</b>\n\n1️⃣ افتح تطبيق محفظتك (Trust Wallet, MetaMask، أو أي تطبيق آخر)\n2️⃣ اختر <b>USDT</b> واضغط <b>Send</b>\n3️⃣ الصق عنوان المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n4️⃣ الشبكة: <b>BEP20 / BNB Smart Chain</b>. هذه فقط!\n5️⃣ أدخل المبلغ وأكّد المعاملة\n6️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ ثم <b>TxID</b> أو <b>لقطة شاشة</b> ✅\n\n⚠️ أرسل USDT فقط عبر BEP20. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "topup.solana": "\n\n🟣 <b>أو ادفع بـ SOL (Solana)</b>\nأرسل SOL <b>فقط عبر شبكة Solana</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💱 السعر الآن: <b>{rate}</b> - أرسل مبلغ SOL يعادل الدولارات التي تريد إضافتها.\n💡 ادخل إلى محفظتك أو منصتك (Phantom, Trust Wallet، أو أي منصة تداول)، واختر SOL وأرسل إلى العنوان أعلاه.\n⚠️ أرسل SOL فقط عبر Solana. أي عملات أخرى أو شبكات أخرى ستضيع.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.", "topup.solanaonly": "💳 <b>الشحن بـ SOL (Solana)</b>\n\nأرسل SOL <b>فقط عبر شبكة Solana</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💱 السعر الآن: <b>{rate}</b>\nأرسل مبلغ SOL يعادل الدولارات التي تريد إضافتها - تعرض محفظتك القيمة بالدولار قبل التأكيد.\n💡 ادخل إلى محفظتك أو منصتك (Phantom, Trust Wallet، أو أي منصة تداول)، واختر SOL وأرسل إلى العنوان أعلاه.\n⚠️ أرسل SOL فقط عبر Solana. أي عملات أخرى أو شبكات أخرى ستضيع.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.bin.solana": "📖 <b>الدفع بـ SOL (Solana) من Binance</b>\n\n1️⃣ افتح Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ اضغط <b>Withdraw Asset</b>\n3️⃣ اختر حسابك والأصل <b>SOL</b>\n4️⃣ الصق عنوان Solana المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n5️⃣ الشبكة: اختر <b>Solana</b>. هذه فقط!\n6️⃣ أدخل مبلغ SOL المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر SOL/USD الحالي) واضغط <b>Withdraw</b>، ثم أكّد بالتحقق الأمني\n7️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة ✅\n\n⚠️ أرسل SOL فقط عبر Solana. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.other.solana": "📖 <b>الدفع بـ SOL (Solana) من محفظة أخرى</b>\n\n1️⃣ افتح تطبيق محفظتك (Phantom, Trust Wallet، أو أي تطبيق آخر)\n2️⃣ اختر <b>SOL</b> واضغط <b>Send</b>\n3️⃣ الصق عنوان Solana المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n4️⃣ الشبكة: <b>Solana</b>. هذه فقط!\n5️⃣ أدخل مبلغ SOL المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر SOL/USD الحالي) وأكّد\n6️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> ✅\n\n⚠️ أرسل SOL فقط عبر Solana. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "topup.btc": "\n\n🟠 <b>أو ادفع بـ BTC (Bitcoin)</b>\nأرسل BTC <b>فقط عبر شبكة Bitcoin</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💱 السعر الآن: <b>{rate}</b> - أرسل مبلغ BTC يعادل الدولارات التي تريد إضافتها.\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, OKX، أو أي منصة تداول)، واختر BTC وأرسل إلى العنوان أعلاه.\n⚠️ أرسل Bitcoin (BTC) فقط إلى هذا العنوان. الأصول الأخرى ستضيع نهائيًا.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.", "topup.btconly": "💳 <b>الشحن بـ BTC (Bitcoin)</b>\n\nأرسل BTC <b>فقط عبر شبكة Bitcoin</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💱 السعر الآن: <b>{rate}</b>\nأرسل مبلغ BTC يعادل الدولارات التي تريد إضافتها - تعرض محفظتك القيمة بالدولار قبل التأكيد.\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, OKX، أو أي منصة تداول)، واختر BTC وأرسل إلى العنوان أعلاه.\n⚠️ أرسل Bitcoin (BTC) فقط إلى هذا العنوان. الأصول الأخرى ستضيع نهائيًا.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.bin.btc": "📖 <b>الدفع بـ BTC (Bitcoin) من Binance</b>\n\n1️⃣ افتح Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ اضغط <b>Withdraw Asset</b>\n3️⃣ اختر حسابك والأصل <b>BTC</b>\n4️⃣ الصق عنوان Bitcoin المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n5️⃣ الشبكة: اختر <b>Bitcoin</b>. هذه فقط!\n6️⃣ أدخل مبلغ BTC المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر BTC/USD الحالي) واضغط <b>Withdraw</b>، ثم أكّد بالتحقق الأمني\n7️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة ✅\n\n⚠️ أرسل BTC فقط عبر Bitcoin. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.other.btc": "📖 <b>الدفع بـ BTC (Bitcoin) من محفظة أخرى</b>\n\n1️⃣ افتح تطبيق محفظتك (Trust Wallet, OKX، أو أي تطبيق آخر)\n2️⃣ اختر <b>BTC</b> واضغط <b>Send</b>\n3️⃣ الصق عنوان Bitcoin المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n4️⃣ الشبكة: <b>Bitcoin</b>. هذه فقط!\n5️⃣ أدخل مبلغ BTC المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر BTC/USD الحالي) وأكّد\n6️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> ✅\n\n⚠️ أرسل BTC فقط عبر Bitcoin. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "topup.eth": "\n\n🔷 <b>أو ادفع بـ ETH (Ethereum)</b>\nأرسل ETH <b>فقط عبر شبكة Ethereum (ERC20)</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n⚠️ هذا هو نفس عنوان USDT على BEP20، لكن الشبكة مختلفة: لـ ETH اختر <b>Ethereum (ERC20)</b> وليس BNB Smart Chain. سيضيع ETH المرسل عبر شبكة أخرى.\n💱 السعر الآن: <b>{rate}</b> - أرسل مبلغ ETH يعادل الدولارات التي تريد إضافتها.\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, OKX، أو أي منصة تداول)، واختر ETH وأرسل إلى العنوان أعلاه.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.", "topup.ethonly": "💳 <b>الشحن بـ ETH (Ethereum)</b>\n\nأرسل ETH <b>فقط عبر شبكة Ethereum (ERC20)</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n⚠️ أرسل Ethereum (ETH) فقط عبر <b>شبكة Ethereum</b> إلى هذا العنوان. العملات الأخرى أو الشبكات الأخرى (مثل BNB Smart Chain) ستضيع نهائيًا.\n💱 السعر الآن: <b>{rate}</b>\nأرسل مبلغ ETH يعادل الدولارات التي تريد إضافتها - تعرض محفظتك القيمة بالدولار قبل التأكيد.\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, OKX، أو أي منصة تداول)، واختر ETH وأرسل إلى العنوان أعلاه.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.bin.eth": "📖 <b>الدفع بـ ETH (Ethereum) من Binance</b>\n\n1️⃣ افتح Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ اضغط <b>Withdraw Asset</b>\n3️⃣ اختر حسابك والأصل <b>ETH</b>\n4️⃣ الصق عنوان المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n5️⃣ الشبكة: اختر <b>Ethereum (ERC20)</b>. هذه فقط! ليس BNB Smart Chain.\n6️⃣ أدخل مبلغ ETH المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر ETH/USD الحالي) واضغط <b>Withdraw</b>، ثم أكّد بالتحقق الأمني\n7️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة ✅\n\n⚠️ أرسل ETH فقط عبر Ethereum. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.other.eth": "📖 <b>الدفع بـ ETH (Ethereum) من محفظة أخرى</b>\n\n1️⃣ افتح تطبيق محفظتك (Trust Wallet, OKX، أو أي تطبيق آخر)\n2️⃣ اختر <b>ETH</b> على شبكة <b>Ethereum</b> واضغط <b>Send</b>\n3️⃣ الصق عنوان المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n4️⃣ الشبكة: <b>Ethereum (ERC20)</b>. هذه فقط! العنوان نفسه يُستخدم أيضًا لـ USDT على BEP20 - لـ ETH يجب اختيار شبكة Ethereum.\n5️⃣ أدخل مبلغ ETH المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر ETH/USD الحالي) وأكّد\n6️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> ✅\n\n⚠️ أرسل ETH فقط عبر Ethereum. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "topup.trx": "\n\n🔴 <b>أو ادفع بـ TRX (Tron)</b>\nأرسل TRX <b>فقط عبر شبكة Tron (TRC20)</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💱 السعر الآن: <b>{rate}</b> - أرسل مبلغ TRX يعادل الدولارات التي تريد إضافتها.\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, OKX، أو أي منصة تداول)، واختر TRX وأرسل إلى العنوان أعلاه.\n⚠️ أرسل Tron (TRC20) (TRX) فقط إلى هذا العنوان. الأصول الأخرى ستضيع نهائيًا.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.", "topup.trxonly": "💳 <b>الشحن بـ TRX (Tron)</b>\n\nأرسل TRX <b>فقط عبر شبكة Tron (TRC20)</b> إلى هذا العنوان:\n<code>{addr}</code>\n\n💱 السعر الآن: <b>{rate}</b>\nأرسل مبلغ TRX يعادل الدولارات التي تريد إضافتها - تعرض محفظتك القيمة بالدولار قبل التأكيد.\n💡 ادخل إلى محفظتك أو منصتك (Trust Wallet, OKX، أو أي منصة تداول)، واختر TRX وأرسل إلى العنوان أعلاه.\n⚠️ أرسل Tron (TRC20) (TRX) فقط إلى هذا العنوان. الأصول الأخرى ستضيع نهائيًا.\nبعد الإرسال، اضغط الزر أدناه وأرسل المبلغ بالدولار والـ TxID أو لقطة شاشة للمعاملة.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.bin.trx": "📖 <b>الدفع بـ TRX (Tron) من Binance</b>\n\n1️⃣ افتح Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ اضغط <b>Withdraw Asset</b>\n3️⃣ اختر حسابك والأصل <b>TRX</b>\n4️⃣ الصق عنوان Tron المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n5️⃣ الشبكة: اختر <b>Tron (TRC20)</b>. هذه فقط!\n6️⃣ أدخل مبلغ TRX المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر TRX/USD الحالي) واضغط <b>Withdraw</b>، ثم أكّد بالتحقق الأمني\n7️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> للمعاملة ✅\n\n⚠️ أرسل TRX فقط عبر Tron. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "guide.other.trx": "📖 <b>الدفع بـ TRX (Tron) من محفظة أخرى</b>\n\n1️⃣ افتح تطبيق محفظتك (Trust Wallet, OKX، أو أي تطبيق آخر)\n2️⃣ اختر <b>TRX</b> واضغط <b>Send</b>\n3️⃣ الصق عنوان Tron المتجر من شاشة الشحن (اضغط على العنوان لنسخه)\n4️⃣ الشبكة: <b>Tron (TRC20)</b>. هذه فقط!\n5️⃣ أدخل مبلغ TRX المعادل للدولارات التي تريدها (تعرض شاشة الشحن سعر TRX/USD الحالي) وأكّد\n6️⃣ عُد إلى هنا، واضغط <b>إرسال طلب شحن</b>، وأرسل المبلغ بالدولار ثم <b>TxID</b> أو <b>لقطة شاشة</b> ✅\n\n⚠️ أرسل TRX فقط عبر Tron. أي عملات أخرى أو شبكات أخرى ستضيع.\nيؤكد فريقنا العملية ويُضاف الرصيد إلى حسابك.", "btn.language": "🌐 اللغة", "topup.after_send": "بعد الإرسال، اضغط الزر أدناه وأرسل المبلغ والـ TxID أو لقطة شاشة للمعاملة.", "menu.packs": "🎁 الباقات", "menu.hot": "🔥 الأكثر مبيعًا: {name} · {price}", "packs.title": "🎁 <b>باقات جاهزة</b>\n\nكل باقة بـ <b>$9.99</b> - قيمتها الحقيقية $20-$30. اضغط على واحدة لترى ما بداخلها.", "packs.page": "💎 <b>{name}</b>\n\n{items}\n\nالقيمة الحقيقية: <s>{orig}</s>\nسعرك: <b>{price}</b> - توفر {save}\n\n📦 التوصيل مثل المنتجات العادية: فريقنا يجهّز طلبك.", "packs.page_noorig": "💎 <b>{name}</b>\n\n{items}\n\nسعرك: <b>{price}</b>\n\n📦 التوصيل مثل المنتجات العادية: فريقنا يجهّز طلبك.", "packs.empty": "لا توجد باقات متاحة الآن.", "packs.gone": "هذه الباقة لم تعد متاحة.", "packs.oos": "❗ أحد منتجات هذه الباقة نفد من المخزون الآن. حاول مرة أخرى لاحقًا.", "btn.buypack": "✅ اشترِ هذه الباقة - {price}", "ref.joined": "🎉 <b>إحالة جديدة!</b>\n\nانضم شخص إلى Batman Store عبر رابطك. تمت إضافة <b>{bonus}</b> إلى رصيدك.\n💰 رصيدك: <b>{balance}</b>\n\n⚠️ تحتاج إلى جمع <b>$4.00</b> من الإحالات قبل أن تتمكن من الشراء. المجموع حتى الآن: <b>{collected}</b>.\n\nواصل مشاركة رابطك:\n<code>{link}</code>", "buy.refmin": "🔒 <b>أرباح الإحالات غير كافية</b>\n\nتحتاج إلى جمع <b>$4.00</b> من الإحالات للشراء.\nالمجموع حتى الآن: <b>{collected}</b>\n\nادعُ المزيد من الأصدقاء.", "buy.reftop": "💳 <b>فعّل حسابك</b>\n\nيجب أن يكون الحد الأدنى للرصيد <b>{min}</b> لتفعيل الحساب. اشحن <b>{min}</b> على الأقل ثم عد للشراء."}, "L": [["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 أخبار سارة! <b>{a}</b> عاد إلى المخزون.", "w"], ["🛍 Open product", "🛍 فتح المنتج", "w"], ["Product no longer available", "المنتج لم يعد متوفرًا", "w"], ["Out of stock", "نفد المخزون", "w"], ["Balance too low", "الرصيد منخفض", "w"], ["Not enough referrals", "الإحالات غير كافية", "w"], ["Success ✅", "تم بنجاح ✅", "w"], ["Order received ✅", "تم استلام الطلب ✅", "w"], ["Purchases unlock at $5", "يتم فتح الشراء عند $5", "w"], ["Insufficient balance", "الرصيد غير كافٍ", "w"], ["Bundle offer is not active", "عرض الحزمة غير مفعّل", "w"], ["Product not available", "المنتج غير متوفر", "w"], ["Pick a different product for the second item", "اختر منتجًا مختلفًا للعنصر الثاني", "w"], ["Added to bundle ✅", "تمت الإضافة إلى الحزمة ✅", "w"], ["First item is no longer available, started a new bundle", "العنصر الأول لم يعد متوفرًا، تم بدء حزمة جديدة", "w"], ["Bundle ready ✅", "الحزمة جاهزة ✅", "w"], ["Your bundle is empty or expired", "حزمتك فارغة أو منتهية", "w"], ["A product is no longer available", "أحد المنتجات لم يعد متوفرًا", "w"], ["Bundle cleared", "تم مسح الحزمة", "w"], ["🔔 We'll message you when it's back.", "🔔 سنراسلك عندما يعود.", "w"], ["The store is under maintenance. We'll be back soon.", "المتجر تحت الصيانة. سنعود قريبًا.", "w"], ["⬅️ Back", "⬅️ رجوع", "w"], ["🧺 Bundle: 2 products, {n}% off", "🧺 حزمة: منتجان، خصم {n}%", "w"], ["🔔 Notify me when back in stock", "🔔 أعلمني عند توفره مجددًا", "w"], ["🏷 Have a coupon?", "🏷 هل لديك كوبون؟", "w"], ["🔥 Best seller · ", "🔥 الأكثر مبيعًا · ", "f"], ["🔥 <b>Best seller</b>\n\n", "🔥 <b>الأكثر مبيعًا</b>\n\n", "f"], ["🏷 Deal of the day: {n}% off. Your price: <b>{p}</b>", "🏷 عرض اليوم: خصم {n}%. سعرك: <b>{p}</b>", "f"], ["🏷 Coupon applied: {n}% off. Your price: <b>{p}</b>", "🏷 تم تطبيق الكوبون: خصم {n}%. سعرك: <b>{p}</b>", "f"], ["🏷 Discount applied: {n}% off.", "🏷 تم تطبيق الخصم: {n}%.", "w"], ["🧺 <b>Your bundle</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nSubtotal: {e}\nBundle discount ({n}%): -{f}\n<b>Total: {g}</b>", "🧺 <b>حزمتك</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nالمجموع الفرعي: {e}\nخصم الحزمة ({n}%): -{f}\n<b>الإجمالي: {g}</b>", "w"], ["✅ Pay {p}", "✅ ادفع {p}", "w"], ["🗑 Clear bundle", "🗑 مسح الحزمة", "w"], ["🛍 Choose second product", "🛍 اختر المنتج الثاني", "w"], ["🛍 Products", "🛍 المنتجات", "w"], ["🧺 <b>{a}</b> is in your bundle.\nPick one more <b>different</b> product to get <b>{n}% off</b> the total.", "🧺 <b>{a}</b> في حزمتك.\nاختر منتجًا <b>مختلفًا</b> آخر لتحصل على خصم <b>{n}%</b> من الإجمالي.", "w"], ["⚠️ One of the products in your bundle is no longer available. Your bundle was cleared and you were not charged.", "⚠️ أحد المنتجات في حزمتك لم يعد متوفرًا. تم مسح الحزمة ولم يتم خصم أي مبلغ منك.", "w"], ["🧺 Bundle discount applied: {n}% off (-{d}). Total paid: {t}.", "🧺 تم تطبيق خصم الحزمة: {n}% (-{d}). الإجمالي المدفوع: {t}.", "w"], ["🗑 Bundle cleared.", "🗑 تم مسح الحزمة.", "w"], ["❗ Problem with my order", "❗ مشكلة في طلبي", "w"], ["🏆 Top inviters", "🏆 أفضل الداعين", "w"], ["🏆 <b>Top inviters</b>\n", "🏆 <b>أفضل الداعين</b>\n", "f"], ["\nNo one yet. Be the first!", "\nلا أحد بعد. كن الأول!", "f"], [". User …{a} — {n} friends", ". مستخدم …{a} — {n} أصدقاء", "f"], ["🎁 The top {n} inviters of the month get {p} store credit.", "🎁 أفضل {n} داعين في الشهر يحصلون على رصيد متجر بقيمة {p}.", "f"], ["🏷 Type your coupon code (or /cancel).", "🏷 اكتب رمز الكوبون (أو /cancel).", "w"], ["❌ This coupon is not valid.", "❌ هذا الكوبون غير صالح.", "w"], ["✅ Coupon applied: {n}% off your next purchase.", "✅ تم تطبيق الكوبون: خصم {n}% على مشترياتك القادمة.", "w"], ["❗ Tell us what is wrong with your order and send it. Our team will check it and reply here.", "❗ أخبرنا بما هو خاطئ في طلبك وأرسله. سيراجعه فريقنا ويرد هنا.", "w"], ["✅ Operation cancelled.", "✅ تم إلغاء العملية.", "w"], [" - {n} referrals\n", " - {n} إحالة\n", "f"], ["(order #{n})", "(طلب #{n})", "f"], ["🛠 The store is under maintenance. We'll be back soon.\n📦 Due to the huge demand on the bot, all products are sold out. Stock will be replenished soon.", "🛠 المتجر تحت الصيانة. سنعود قريبًا.\n📦 بسبب الطلب الكبير على البوت، نفدت جميع المنتجات. سيتم تجديد المخزون قريبًا.", "f"], ["\n⏳ Back in ", "\n⏳ سنعود خلال ", "f"], ["💎✨ BATMAN STORE REOPENS SOON! ✨💎\n\n🎉 Free Gemini is coming!\n\n📦 What we are getting ready (about):\n💎 Gemini Ultra: about 48 - by referral\n⭐ Gemini Pro: about 70 - by referral\n🔥 Gemini Plus: about 107 - by referral\n\n🆓 100% FREE\n👥 Only through referrals: invite your friends to unlock yours\n\n👇 Tap the button below and start inviting! 🚀", "💎✨ BATMAN STORE يعود قريبًا! ✨💎\n\n🎉 Gemini المجاني قادم!\n\n📦 ما نجهّزه (تقريبًا):\n💎 Gemini Ultra: حوالي 48 - عبر الإحالة\n⭐ Gemini Pro: حوالي 70 - عبر الإحالة\n🔥 Gemini Plus: حوالي 107 - عبر الإحالة\n\n🆓 مجاني 100%\n👥 فقط عبر الإحالات: ادعُ أصدقاءك لتفتح حصتك\n\n👇 اضغط الزر أدناه وابدأ بالدعوة! 🚀", "w"], ["🎁 Invite friends", "🎁 ادعُ أصدقاءك", "w"], ["🏠 Home", "🏠 الرئيسية", "w"], ["💬 Support", "💬 الدعم", "w"], ["💰 My Balance", "💰 رصيدي", "w"], ["📦 My Orders", "📦 طلباتي", "w"], ["🎁 Invite & Earn", "🎁 ادعُ واربح", "w"], ["✅ Submit a top-up", "✅ إرسال طلب شحن", "w"], ["📖 How to pay", "📖 طريقة الدفع", "w"], ["➕ Top Up", "➕ شحن الرصيد", "f"], ["Choose a menu...", "اختر من القائمة...", "w"], ["🟨 Binance", "🟨 Binance", "w"], ["👛 Another wallet", "👛 محفظة أخرى", "w"], ["💳 <b>Top up with USDT</b>", "💳 <b>الشحن بـ USDT</b>", "f"], ["🌐 Language", "🌐 اللغة", "w"]], "units": ["س", "د"], "warn1": "⚠️ ادفع فقط عبر Binance Pay (USDT). لا ترسل أبدًا إلى أي عنوان آخر.", "warn2": "⚠️ أرسل USDT فقط، وفقط إلى البيانات الموضحة في هذه الرسالة. لا ترسل أبدًا إلى أي عنوان آخر.", "topline": "اشحن رصيدك عبر {ph} ويُسلَّم منتجك تلقائيًا فور تأكيد الدفع.", "lset": "✅ تم تغيير اللغة إلى العربية."}, "hi": {"S": {"catalog.page": "पेज {page} / {pages}", "btn.page_prev": "⬅️ पिछला", "btn.page_next": "अगला ➡️",  "menu.withdraw": "💸 निकासी", "wd.text": "💸 <b>अपना बैलेंस निकालें</b>\n\n💰 बैलेंस: <b>{balance}</b>\n✅ निकाल सकते हैं: <b>{cap}</b>\n\n📥 जमा: {dep}\n🛒 खर्च: {spent}\n💸 पहले निकाला: {wd}\n🎁 बोनस (निकाला नहीं जा सकता): {bonus}\n\n<i>सिर्फ़ वही पैसा निकाला जा सकता है जो आपने जमा किया और खर्च नहीं किया। बोनस और रेफ़रल क्रेडिट स्टोर में खर्च हो सकते हैं, निकाले नहीं जा सकते।</i>\n\n💵 कम से कम निकासी: <b>{min}</b>", "wd.pending": "\n⏳ लंबित अनुरोध: <b>{amount}</b> → <code>{addr}</code>", "btn.wd_start": "💸 निकासी का अनुरोध", "wd.ask_amount": "💸 आप कितना निकालना चाहते हैं (USD)?\n\nउपलब्ध: <b>{cap}</b> · कम से कम <b>{min}</b>\nसिर्फ़ नंबर लिखें, जैसे 10.", "wd.bad_amount": "❌ USD में सही रकम लिखें, जैसे 10 (या /cancel से रोकें).", "wd.low": "❌ कम से कम निकासी <b>{min}</b> है.", "wd.over": "❌ अभी आप <b>{cap}</b> तक निकाल सकते हैं. छोटी रकम लिखें.", "wd.ask_addr": "💸 वह वॉलेट पता भेजें जहाँ आप <b>{amount}</b> पाना चाहते हैं.\n\n⚠️ पता ध्यान से जाँचें: गलत पता वापस नहीं हो सकता.", "wd.bad_addr": "❌ यह वॉलेट पता नहीं लगता. दोबारा भेजें (एक लाइन, बिना स्पेस).", "wd.confirm": "💸 <b>निकासी की पुष्टि</b>\n\nरकम: <b>{amount}</b>\nपता:\n<code>{addr}</code>\n\nपता जाँचें. हमारी टीम के मंज़ूर करने और भेजने तक बैलेंस से कुछ नहीं कटता.", "btn.wd_send": "✅ अनुरोध की पुष्टि", "wd.done": "⏳ <b>निकासी का अनुरोध भेजा गया</b>\n\nअनुरोध <b>#{id}</b>, रकम <b>{amount}</b> हमारी टीम को भेजा गया.\nपता:\n<code>{addr}</code>\n\nअभी कुछ नहीं कटा. भुगतान के बाद यहाँ संदेश आएगा.", "wd.already": "⏳ आपका एक निकासी अनुरोध पहले से लंबित है. उसके निपटने के बाद नया भेज सकते हैं.", "wd.off": "🚧 अभी निकासी उपलब्ध नहीं है. बाद में कोशिश करें.", "menu.products": "🛍 प्रोडक्ट्स", "menu.balance": "💰 मेरा बैलेंस", "menu.topup": "➕ टॉप अप", "menu.orders": "📦 मेरे ऑर्डर", "menu.support": "🆘 सपोर्ट", "menu.invite": "🎁 इनवाइट करें और कमाएं", "btn.buyref": "🎁 रेफ़रल से खरीदें ({n})", "buyref.short": "🎁 <b>मंज़ूर किए गए रेफ़रल कम हैं</b>\n\nइस प्रोडक्ट की कीमत <b>{cost}</b> मंज़ूर रेफ़रल है। आपके पास <b>{avail}</b> उपलब्ध हैं।\n\nअपना इनवाइट लिंक शेयर करें। हर रेफ़रल गिने जाने से पहले स्टोर मालिक द्वारा जाँचा जाता है।", "buyref.done": "✅ <b>ऑर्डर कन्फ़र्म हुआ:</b> {name}\n\n🎁 <b>{cost}</b> रेफ़रल से भुगतान हुआ। बचे हुए रेफ़रल: <b>{left}</b>।\n🕐 आपकी डिलीवरी तैयार की जा रही है। डिलीवरी होने पर यहाँ मैसेज मिलेगा।", "buyref.done_instant": "✅ <b>सफल:</b> {name}\n\n<code>{unit}</code>\n\n🎁 <b>{cost}</b> रेफ़रल से भुगतान हुआ। बचे हुए रेफ़रल: <b>{left}</b>।", "ref.balance": "\n\n🎁 <b>रेफ़रल से खरीदारी</b>\nमंज़ूर रेफ़रल: <b>{ok}</b> · इस्तेमाल किए: <b>{used}</b> · उपलब्ध: <b>{avail}</b>\nहर रेफ़रल गिने जाने से पहले स्टोर मालिक द्वारा जाँचा जाता है। प्रोडक्ट पेज पर \"रेफ़रल से खरीदें\" बटन से इस्तेमाल करें।", "buyref.lowbal": "🔒 <b>बैलेंस कम है</b>\n\nरेफ़रल से खरीदने के लिए आपका बैलेंस <b>$1.99</b> से ज़्यादा होना चाहिए।\nआपका बैलेंस: <b>{balance}</b>\n\nटॉप अप करें और फिर कोशिश करें।", "offer.new": "🎁 <b>नए मेंबर्स के लिए खास ऑफ़र!</b>\n10 दोस्तों को इनवाइट करें और 1 महीने का Gemini Ultra मुफ़्त पाएं, या 12 महीने का Gemini Pro मुफ़्त! 🚀\n👉 अपना इनवाइट लिंक लें और यहीं से शुरू करें 🔥", "btn.offer_invite": "📤 दोस्तों को इनवाइट करें", "btn.main_menu": "⬅️ मुख्य मेनू", "btn.back_categories": "⬅️ कैटेगरी पर वापस", "btn.back_products": "⬅️ प्रोडक्ट्स पर वापस", "btn.buy": "✅ अभी खरीदें ({price})", "btn.invite_friends": "👥 दोस्तों को इनवाइट करें", "btn.submit_topup": "📤 टॉप अप भेजें", "btn.my_referrals": "🎁 मेरे रेफ़रल", "welcome": "💎 <b>Batman Store</b> में आपका स्वागत है\n\nडिजिटल सब्सक्रिप्शन और एक्टिवेशन के लिए आपका स्टोर, बेहतरीन कीमतों पर।\n{topline}\n🛡️ सभी प्रोडक्ट्स के साथ <b>पूरी अवधि की वारंटी</b> और सीधा सपोर्ट मिलता है - बस अपनी पेमेंट रसीद संभालकर रखें।\n\nनीचे चुनें 👇", "catalog.title": "🛍 <b>प्रोडक्ट्स</b>\n\nकैटेगरी चुनें। नंबर बताता है कि उसमें कितने प्रोडक्ट्स हैं।", "catalog.flat": "🛍 <b>प्रोडक्ट्स</b>\n\nप्रोडक्ट चुनें। पहले कीमत, फिर नाम।", "catalog.empty": "🛍 अभी कोई प्रोडक्ट नहीं है। नए प्रोडक्ट्स जल्द आ रहे हैं।", "folder.title": "📁 <b>{category}</b>\n\nप्रोडक्ट चुनें। पहले कीमत, फिर नाम।", "folder.empty": "😕 यह कैटेगरी अभी खाली है।", "product.page": "🛒 <b>{name}</b>\n\n{desc}\n\n💵 कीमत: <b>{price}</b>\n📦 स्टॉक: {stock}{soldout}\n🛡️ <b>वारंटी:</b> पूरी अवधि के लिए, सीधे सपोर्ट के साथ - कभी भी 💬 सपोर्ट दबाएं।", "product.stock_instant": "{n} उपलब्ध (तुरंत डिलीवरी)", "product.stock_manual": "{n} उपलब्ध", "product.sold_out_word": "स्टॉक खत्म", "product.sold_out_note": "\n\nयह प्रोडक्ट अभी स्टॉक में नहीं है।", "product.gone": "😕 यह प्रोडक्ट अब उपलब्ध नहीं है।", "buy.out_of_stock": "😕 यह प्रोडक्ट अभी स्टॉक में नहीं है। जल्द ही दोबारा आएगा, कृपया बाद में देखें।", "buy.insufficient": "❌ बैलेंस पर्याप्त नहीं है।\n\nकीमत: {price}\nआपका बैलेंस: {balance}\n\nटॉप अप करें और फिर कोशिश करें 👇", "buy.success": "✅ <b>खरीदारी सफल:</b> {name}\n\nयह रहा आपका प्रोडक्ट 👇\n<code>{unit}</code>\n\n💰 नया बैलेंस: {balance}\n\nभरोसे के लिए धन्यवाद 🙏", "buy.order_confirmed": "✅ <b>ऑर्डर कन्फ़र्म हुआ:</b> {name}\n\n🕐 आपकी डिलीवरी तैयार की जा रही है और जल्द ही यहीं भेजी जाएगी।\nऑर्डर #{oid}\n\n💰 नया बैलेंस: {balance}\n\nभरोसे के लिए धन्यवाद 🙏", "buy.gate": "🔒 <b>खरीदारी अभी लॉक है</b>\n\nखरीदने के लिए या तो आपके बैलेंस में <b>{min}</b> होने चाहिए या <b>{need} दोस्तों</b> को इनवाइट करें।\n\nआपका बैलेंस: <b>{balance}</b>\nजुड़े दोस्त: <b>{joined} / {need}</b>\n\n<b>एक चुनें:</b>\n1. {min} तक पहुँचने के लिए <b>{topup_more}</b> और टॉप अप करें।\n2. अपने लिंक से {need} दोस्तों को इनवाइट करें:\n\n<code>{link}</code>", "order.delivered": "✅ <b>आपका ऑर्डर #{oid} डिलीवर हो गया:</b> {name}\n\nअगर कुछ कम है तो 🆘 सपोर्ट दबाएं, हम मदद करेंगे।", "orders.empty": "📦 आपने अभी तक कोई खरीदारी नहीं की है।", "orders.title": "📦 <b>आपकी हाल की खरीदारी:</b>\n", "orders.pending": "तैयार किया जा रहा है", "orders.delivered": "डिलीवर हो गया", "balance.text": "💰 आपका मौजूदा बैलेंस: <b>{balance}</b>", "topup.disabled": "💳 टॉप अप अभी कुछ समय के लिए बंद है। कृपया बाद में देखें।", "topup.info": "💳 <b>Binance से टॉप अप करें</b>\n\n1. Binance खोलें और Binance Pay से इस ID पर USDT भेजें:\n<code>{binance_id}</code>\n2. भेजने के बाद नीचे का बटन दबाएं और राशि तथा ट्रांसफ़र की Order ID भेजें।\n3. हमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।\n\n{warn}", "btn.howtopay": "📖 भुगतान कैसे करें", "kb.card": "💎 <b>Batman Store</b>\nGemini और AI सब्सक्रिप्शन के लिए आपका स्टोर।\n\n👤 यूज़र ID: <code>{uid}</code>\n💰 वॉलेट: <b>{balance} USD</b>\n🎁 इनवाइट किए दोस्त: <b>{friends}</b>\n\nनीचे से एक विकल्प चुनें:", "kb.offers": "💎 <b>{title}</b> 💎\n\n✨ एक ऑफ़र चुनें 👇\n💰 पहले टॉप अप करें, फिर खरीदें।", "topup.ask_amount": "💵 आपने कितना भेजा (USD में)? सिर्फ़ नंबर लिखें, जैसे 10", "topup.bad_amount": "❌ USD में सही राशि लिखें, जैसे 10 (या रोकने के लिए /cancel)", "topup.picknet": "\n\n🌐 <b>वह नेटवर्क चुनें जिससे आप भुगतान करना चाहते हैं:</b>", "guide.net": "📖 <b>भुगतान कैसे करें</b>\n\n<b>स्टेप 1 / 2:</b> टॉप अप के लिए आप कौन सा कॉइन / नेटवर्क इस्तेमाल करेंगे?", "guide.app": "📖 <b>{coin} से भुगतान कैसे करें</b>\n\n<b>स्टेप 2 / 2:</b> आप किस ऐप से भेजेंगे?", "topup.ask_ref": "अब ट्रांसफ़र की <b>Binance Order ID</b> भेजें (यह Binance में ट्रांसफ़र की डिटेल्स में मिलती है):", "topup.ask_ref.b": "अब <b>Binance Order ID</b> (Binance Pay) भेजें, या ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> (क्रिप्टो ट्रांसफ़र):", "topup.ask_ref.c": "अब अपने ट्रांसफ़र की <b>TxID</b> भेजें, या ट्रांज़ैक्शन का <b>स्क्रीनशॉट</b> (TxID आपके वॉलेट की ट्रांज़ैक्शन डिटेल्स में मिलती है):", "topup.short_ref": "❌ यह Order ID बहुत छोटी लग रही है। दोबारा भेजें (या /cancel)", "topup.short_ref.b": "❌ यह Order ID / TxID बहुत छोटी लग रही है। दोबारा भेजें, या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें (या /cancel)", "topup.short_ref.c": "❌ यह TxID बहुत छोटी लग रही है। दोबारा भेजें, या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें (या /cancel)", "topup.firstdouble": "🎁 यह आपका पहला टॉप अप है, इसलिए यह दोगुना होगा: आपको कुल <b>{total}</b> मिलेंगे।", "offer.double": "🎁 <b>अपना पहला टॉप अप दोगुना करें!</b>\n\nपहले टॉप अप में <b>$5</b> या अधिक डालें और दोगुना बैलेंस पाएं (<b>$25</b> तक)।\n\nउदाहरण: $10 टॉप अप करें और खर्च करने के लिए $20 पाएं।", "topup.received": "✅ आपका टॉप अप अनुरोध #{tid} मिल गया।\nराशि: {amount}\nसिक्का / नेटवर्क: {method}\n\nकन्फ़र्म होने पर आपका बैलेंस जोड़ दिया जाएगा और आपको यहाँ सूचना मिलेगी।\n\n⏳ नेटवर्क में भीड़ और नेटवर्क सर्वर पर अधिक लोड के कारण प्रोसेसिंग में 60 मिनट से अधिक समय लग सकता है।", "topup.confirmed": "✅ <b>आपका टॉप अप कन्फ़र्म हो गया!</b>\n<b>{amount}</b> आपके बैलेंस में जुड़ गए।\n🪙 सिक्का / नेटवर्क: {method}\n💰 नया बैलेंस: {balance}", "topup.rejected": "❌ आपका टॉप अप अनुरोध #{tid} · {method} कन्फ़र्म नहीं हुआ। अगर आपने भुगतान भेजा था तो कृपया सपोर्ट से संपर्क करें।", "support.prompt": "🆘 सपोर्ट के लिए अपना मैसेज लिखकर भेजें। यह हमारी टीम तक पहुँचेगा।", "support.received": "✅ आपका मैसेज हमारी टीम तक पहुँच गया। हम जल्द से जल्द यहीं जवाब देंगे।", "support.reply": "🆘 <b>सपोर्ट का जवाब:</b>\n\n{text}", "balance.updated": "💰 <b>स्टोर ने आपका बैलेंस अपडेट किया।</b>\nनया बैलेंस: <b>{balance}</b>", "ref.page": "🎁 <b>इनवाइट करें और कमाएं</b>\n\nअपना पर्सनल लिंक शेयर करें। जब कोई इससे Batman Store से जुड़ता है, तो आपके बैलेंस में तुरंत <b>{bonus}</b> जुड़ते हैं। खरीदने के लिए रेफ़रल से $4.00 जमा करें।\n\n🔗 आपका लिंक:\n<code>{link}</code>\n\n👥 आपके लिंक से जुड़े: <b>{joined}</b>\n✅ पहली खरीदारी की (इनाम मिला): <b>{rewarded}</b>\n🔓 बैलेंस में $5.00 के बिना खरीदने के लिए {need} दोस्तों को इनवाइट करें ({joined_cap} / {need} जुड़े)\n💵 कमाई: <b>{earned}</b>", "ref.reward": "🎉 <b>रेफ़रल इनाम!</b>\n\nआपके इनवाइट किए किसी व्यक्ति ने अभी पहली खरीदारी की। <b>{bonus}</b> आपके बैलेंस में जुड़ गए।\n💰 नया बैलेंस: {balance}\n\nअपना लिंक शेयर करते रहें:\n<code>{link}</code>", "topup.okx": "📘 <b>OKX से भुगतान - स्टेप बाय स्टेप</b>\n\n1. OKX ऐप खोलें और अपने अकाउंट में लॉग इन करें।\n2. <b>Assets</b> फिर <b>Withdraw</b> दबाएं।\n3. कॉइन चुनें: <b>USDT</b> (BEP20 के लिए), <b>SOL</b> (Solana के लिए), <b>BTC</b> (Bitcoin के लिए), <b>ETH</b> (Ethereum के लिए) या <b>TRX</b> (Tron के लिए)।\n4. नेटवर्क चुनें: USDT → <b>BNB Smart Chain (BEP20)</b> - SOL → <b>Solana</b> - BTC → <b>Bitcoin</b> - ETH → <b>Ethereum (ERC20)</b> - TRX → <b>Tron (TRC20)</b>।\n5. पिछले मैसेज से स्टोर का एड्रेस पेस्ट करें।\n6. राशि डालें (आपकी USD राशि, या दिखाए गए रेट पर कॉइन के बराबर)।\n7. कन्फ़र्म स्क्रीन पर OKX अपनी निकासी फ़ीस और मिनिमम दिखाता है - ये OKX तय करता है और बदल सकते हैं। स्टोर को फ़ीस कटने के बाद जो पहुँचता है वही मिलता है, इसलिए ज़रूरत हो तो थोड़ा ज़्यादा भेजें।\n8. निकासी कन्फ़र्म करें।\n9. जब OKX इसे भेजा हुआ दिखाए, यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, और अपनी USD राशि + TxID या स्क्रीनशॉट भेजें।", "guide.pay": "📖 <b>USDT (BEP20) से भुगतान कैसे करें</b>\n\n<b>Binance (ऐप) से:</b>\n1️⃣ Binance खोलें: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ <b>Withdraw Asset</b> दबाएं\n3️⃣ अपना अकाउंट और एसेट <b>USDT</b> चुनें\n4️⃣ टॉप अप स्क्रीन से स्टोर का एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n5️⃣ नेटवर्क: <b>BNB Smart Chain (BEP20)</b> चुनें। सिर्फ़ यही!\n6️⃣ राशि डालें और <b>Withdraw</b> दबाएं, फिर अपनी सिक्योरिटी वेरिफ़िकेशन से कन्फ़र्म करें\n7️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, राशि भेजें, फिर ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n<b>किसी भी दूसरे वॉलेट से:</b> USDT चुनें, एड्रेस पेस्ट करें, <b>BEP20 / BNB Smart Chain</b> नेटवर्क चुनें, भेजें, फिर हमें TxID या स्क्रीनशॉट भेजें।\n\n⚠️ सिर्फ़ USDT को BEP20 पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "topup.bep20": "\n\n🟡 <b>या USDT on BEP20 (BNB Smart Chain) से भुगतान करें</b>\nUSDT <b>सिर्फ़ BEP20 नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, MetaMask, या कोई भी एक्सचेंज) में लॉग इन करें, USDT चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ सिर्फ़ USDT को BEP20 पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nभेजने के बाद नीचे का बटन दबाएं और राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।", "topup.bep20only": "💳 <b>USDT (BEP20) से टॉप अप करें</b>\n\nUSDT <b>सिर्फ़ BEP20 (BNB Smart Chain) नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, MetaMask, या कोई भी एक्सचेंज) में लॉग इन करें, USDT चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ सिर्फ़ USDT को BEP20 पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nभेजने के बाद नीचे का बटन दबाएं और राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.bin.bep20": "📖 <b>Binance से USDT (BEP20) में भुगतान करें</b>\n\n1️⃣ Binance खोलें: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ <b>Withdraw Asset</b> दबाएं\n3️⃣ अपना अकाउंट और एसेट <b>USDT</b> चुनें\n4️⃣ टॉप अप स्क्रीन से स्टोर का एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n5️⃣ नेटवर्क: <b>BNB Smart Chain (BEP20)</b> चुनें। सिर्फ़ यही!\n6️⃣ राशि डालें और <b>Withdraw</b> दबाएं, फिर अपनी सिक्योरिटी वेरिफ़िकेशन से कन्फ़र्म करें\n7️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, राशि भेजें, फिर ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ USDT को BEP20 पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.other.bep20": "📖 <b>दूसरे वॉलेट से USDT (BEP20) में भुगतान करें</b>\n\n1️⃣ अपना वॉलेट ऐप खोलें (Trust Wallet, MetaMask, या कोई भी दूसरा)\n2️⃣ <b>USDT</b> चुनें और <b>Send</b> दबाएं\n3️⃣ टॉप अप स्क्रीन से स्टोर का एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n4️⃣ नेटवर्क: <b>BEP20 / BNB Smart Chain</b>। सिर्फ़ यही!\n5️⃣ राशि डालें और ट्रांज़ैक्शन कन्फ़र्म करें\n6️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, राशि भेजें, फिर <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ USDT को BEP20 पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "topup.solana": "\n\n🟣 <b>या SOL (Solana) से भुगतान करें</b>\nSOL <b>सिर्फ़ Solana नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💱 अभी का रेट: <b>{rate}</b> - जितने USD जोड़ना चाहते हैं उतने के बराबर SOL भेजें।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Phantom, Trust Wallet, या कोई भी एक्सचेंज) में लॉग इन करें, SOL चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ सिर्फ़ SOL को Solana पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।", "topup.solanaonly": "💳 <b>SOL (Solana) से टॉप अप करें</b>\n\nSOL <b>सिर्फ़ Solana नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💱 अभी का रेट: <b>{rate}</b>\nजितने USD जोड़ना चाहते हैं उतने के बराबर SOL भेजें - कन्फ़र्म करने से पहले आपका वॉलेट USD वैल्यू दिखाता है।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Phantom, Trust Wallet, या कोई भी एक्सचेंज) में लॉग इन करें, SOL चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ सिर्फ़ SOL को Solana पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.bin.solana": "📖 <b>Binance से SOL (Solana) में भुगतान करें</b>\n\n1️⃣ Binance खोलें: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ <b>Withdraw Asset</b> दबाएं\n3️⃣ अपना अकाउंट और एसेट <b>SOL</b> चुनें\n4️⃣ टॉप अप स्क्रीन से स्टोर का Solana एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n5️⃣ नेटवर्क: <b>Solana</b> चुनें। सिर्फ़ यही!\n6️⃣ जितने USD चाहिए उतने के बराबर SOL राशि डालें (टॉप अप स्क्रीन पर मौजूदा SOL/USD रेट दिखता है) और <b>Withdraw</b> दबाएं, फिर अपनी सिक्योरिटी वेरिफ़िकेशन से कन्फ़र्म करें\n7️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ SOL को Solana पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.other.solana": "📖 <b>दूसरे वॉलेट से SOL (Solana) में भुगतान करें</b>\n\n1️⃣ अपना वॉलेट ऐप खोलें (Phantom, Trust Wallet, या कोई भी दूसरा)\n2️⃣ <b>SOL</b> चुनें और <b>Send</b> दबाएं\n3️⃣ टॉप अप स्क्रीन से स्टोर का Solana एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n4️⃣ नेटवर्क: <b>Solana</b>। सिर्फ़ यही!\n5️⃣ जितने USD चाहिए उतने के बराबर SOL राशि डालें (टॉप अप स्क्रीन पर मौजूदा SOL/USD रेट दिखता है) और कन्फ़र्म करें\n6️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ SOL को Solana पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "topup.btc": "\n\n🟠 <b>या BTC (Bitcoin) से भुगतान करें</b>\nBTC <b>सिर्फ़ Bitcoin नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💱 अभी का रेट: <b>{rate}</b> - जितने USD जोड़ना चाहते हैं उतने के बराबर BTC भेजें।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, OKX, या कोई भी एक्सचेंज) में लॉग इन करें, BTC चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ इस एड्रेस पर सिर्फ़ Bitcoin (BTC) भेजें। दूसरे एसेट हमेशा के लिए खो जाएंगे।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।", "topup.btconly": "💳 <b>BTC (Bitcoin) से टॉप अप करें</b>\n\nBTC <b>सिर्फ़ Bitcoin नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💱 अभी का रेट: <b>{rate}</b>\nजितने USD जोड़ना चाहते हैं उतने के बराबर BTC भेजें - कन्फ़र्म करने से पहले आपका वॉलेट USD वैल्यू दिखाता है।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, OKX, या कोई भी एक्सचेंज) में लॉग इन करें, BTC चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ इस एड्रेस पर सिर्फ़ Bitcoin (BTC) भेजें। दूसरे एसेट हमेशा के लिए खो जाएंगे।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.bin.btc": "📖 <b>Binance से BTC (Bitcoin) में भुगतान करें</b>\n\n1️⃣ Binance खोलें: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ <b>Withdraw Asset</b> दबाएं\n3️⃣ अपना अकाउंट और एसेट <b>BTC</b> चुनें\n4️⃣ टॉप अप स्क्रीन से स्टोर का Bitcoin एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n5️⃣ नेटवर्क: <b>Bitcoin</b> चुनें। सिर्फ़ यही!\n6️⃣ जितने USD चाहिए उतने के बराबर BTC राशि डालें (टॉप अप स्क्रीन पर मौजूदा BTC/USD रेट दिखता है) और <b>Withdraw</b> दबाएं, फिर अपनी सिक्योरिटी वेरिफ़िकेशन से कन्फ़र्म करें\n7️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ BTC को Bitcoin पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.other.btc": "📖 <b>दूसरे वॉलेट से BTC (Bitcoin) में भुगतान करें</b>\n\n1️⃣ अपना वॉलेट ऐप खोलें (Trust Wallet, OKX, या कोई भी दूसरा)\n2️⃣ <b>BTC</b> चुनें और <b>Send</b> दबाएं\n3️⃣ टॉप अप स्क्रीन से स्टोर का Bitcoin एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n4️⃣ नेटवर्क: <b>Bitcoin</b>। सिर्फ़ यही!\n5️⃣ जितने USD चाहिए उतने के बराबर BTC राशि डालें (टॉप अप स्क्रीन पर मौजूदा BTC/USD रेट दिखता है) और कन्फ़र्म करें\n6️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ BTC को Bitcoin पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "topup.eth": "\n\n🔷 <b>या ETH (Ethereum) से भुगतान करें</b>\nETH <b>सिर्फ़ Ethereum (ERC20) नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n⚠️ यह USDT BEP20 वाला ही एड्रेस है, लेकिन नेटवर्क अलग है: ETH के लिए <b>Ethereum (ERC20)</b> चुनें, BNB Smart Chain नहीं। दूसरे नेटवर्क पर भेजा गया ETH खो जाएगा।\n💱 अभी का रेट: <b>{rate}</b> - जितने USD जोड़ना चाहते हैं उतने के बराबर ETH भेजें।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, OKX, या कोई भी एक्सचेंज) में लॉग इन करें, ETH चुनें और ऊपर के एड्रेस पर भेजें।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।", "topup.ethonly": "💳 <b>ETH (Ethereum) से टॉप अप करें</b>\n\nETH <b>सिर्फ़ Ethereum (ERC20) नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n⚠️ इस एड्रेस पर सिर्फ़ Ethereum (ETH) को <b>Ethereum नेटवर्क</b> पर भेजें। दूसरे एसेट या दूसरे नेटवर्क (जैसे BNB Smart Chain) पर भेजा गया पैसा हमेशा के लिए खो जाएगा।\n💱 अभी का रेट: <b>{rate}</b>\nजितने USD जोड़ना चाहते हैं उतने के बराबर ETH भेजें - कन्फ़र्म करने से पहले आपका वॉलेट USD वैल्यू दिखाता है।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, OKX, या कोई भी एक्सचेंज) में लॉग इन करें, ETH चुनें और ऊपर के एड्रेस पर भेजें।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.bin.eth": "📖 <b>Binance से ETH (Ethereum) में भुगतान करें</b>\n\n1️⃣ Binance खोलें: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ <b>Withdraw Asset</b> दबाएं\n3️⃣ अपना अकाउंट और एसेट <b>ETH</b> चुनें\n4️⃣ टॉप अप स्क्रीन से स्टोर का एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n5️⃣ नेटवर्क: <b>Ethereum (ERC20)</b> चुनें। सिर्फ़ यही! BNB Smart Chain नहीं।\n6️⃣ जितने USD चाहिए उतने के बराबर ETH राशि डालें (टॉप अप स्क्रीन पर मौजूदा ETH/USD रेट दिखता है) और <b>Withdraw</b> दबाएं, फिर अपनी सिक्योरिटी वेरिफ़िकेशन से कन्फ़र्म करें\n7️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ ETH को Ethereum पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.other.eth": "📖 <b>दूसरे वॉलेट से ETH (Ethereum) में भुगतान करें</b>\n\n1️⃣ अपना वॉलेट ऐप खोलें (Trust Wallet, OKX, या कोई भी दूसरा)\n2️⃣ <b>Ethereum</b> नेटवर्क पर <b>ETH</b> चुनें और <b>Send</b> दबाएं\n3️⃣ टॉप अप स्क्रीन से स्टोर का एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n4️⃣ नेटवर्क: <b>Ethereum (ERC20)</b>। सिर्फ़ यही! यही एड्रेस USDT BEP20 के लिए भी इस्तेमाल होता है - ETH के लिए आपको Ethereum नेटवर्क चुनना होगा।\n5️⃣ जितने USD चाहिए उतने के बराबर ETH राशि डालें (टॉप अप स्क्रीन पर मौजूदा ETH/USD रेट दिखता है) और कन्फ़र्म करें\n6️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ ETH को Ethereum पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "topup.trx": "\n\n🔴 <b>या TRX (Tron) से भुगतान करें</b>\nTRX <b>सिर्फ़ Tron (TRC20) नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💱 अभी का रेट: <b>{rate}</b> - जितने USD जोड़ना चाहते हैं उतने के बराबर TRX भेजें।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, OKX, या कोई भी एक्सचेंज) में लॉग इन करें, TRX चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ इस एड्रेस पर सिर्फ़ Tron (TRC20) (TRX) भेजें। दूसरे एसेट हमेशा के लिए खो जाएंगे।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।", "topup.trxonly": "💳 <b>TRX (Tron) से टॉप अप करें</b>\n\nTRX <b>सिर्फ़ Tron (TRC20) नेटवर्क पर</b> इस एड्रेस पर भेजें:\n<code>{addr}</code>\n\n💱 अभी का रेट: <b>{rate}</b>\nजितने USD जोड़ना चाहते हैं उतने के बराबर TRX भेजें - कन्फ़र्म करने से पहले आपका वॉलेट USD वैल्यू दिखाता है।\n💡 अपने वॉलेट या प्लेटफ़ॉर्म (Trust Wallet, OKX, या कोई भी एक्सचेंज) में लॉग इन करें, TRX चुनें और ऊपर के एड्रेस पर भेजें।\n⚠️ इस एड्रेस पर सिर्फ़ Tron (TRC20) (TRX) भेजें। दूसरे एसेट हमेशा के लिए खो जाएंगे।\nभेजने के बाद नीचे का बटन दबाएं और USD राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.bin.trx": "📖 <b>Binance से TRX (Tron) में भुगतान करें</b>\n\n1️⃣ Binance खोलें: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ <b>Withdraw Asset</b> दबाएं\n3️⃣ अपना अकाउंट और एसेट <b>TRX</b> चुनें\n4️⃣ टॉप अप स्क्रीन से स्टोर का Tron एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n5️⃣ नेटवर्क: <b>Tron (TRC20)</b> चुनें। सिर्फ़ यही!\n6️⃣ जितने USD चाहिए उतने के बराबर TRX राशि डालें (टॉप अप स्क्रीन पर मौजूदा TRX/USD रेट दिखता है) और <b>Withdraw</b> दबाएं, फिर अपनी सिक्योरिटी वेरिफ़िकेशन से कन्फ़र्म करें\n7️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर ट्रांज़ैक्शन की <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ TRX को Tron पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "guide.other.trx": "📖 <b>दूसरे वॉलेट से TRX (Tron) में भुगतान करें</b>\n\n1️⃣ अपना वॉलेट ऐप खोलें (Trust Wallet, OKX, या कोई भी दूसरा)\n2️⃣ <b>TRX</b> चुनें और <b>Send</b> दबाएं\n3️⃣ टॉप अप स्क्रीन से स्टोर का Tron एड्रेस पेस्ट करें (एड्रेस दबाकर कॉपी करें)\n4️⃣ नेटवर्क: <b>Tron (TRC20)</b>। सिर्फ़ यही!\n5️⃣ जितने USD चाहिए उतने के बराबर TRX राशि डालें (टॉप अप स्क्रीन पर मौजूदा TRX/USD रेट दिखता है) और कन्फ़र्म करें\n6️⃣ यहाँ लौटें, <b>टॉप अप भेजें</b> दबाएं, USD राशि भेजें, फिर <b>TxID</b> या <b>स्क्रीनशॉट</b> भेजें ✅\n\n⚠️ सिर्फ़ TRX को Tron पर भेजें। दूसरे कॉइन या दूसरे नेटवर्क पर भेजा गया पैसा खो जाएगा।\nहमारी टीम इसे कन्फ़र्म करती है और आपका बैलेंस जुड़ जाता है।", "btn.language": "🌐 भाषा", "topup.after_send": "भेजने के बाद नीचे का बटन दबाएं और राशि तथा TxID या ट्रांज़ैक्शन का स्क्रीनशॉट भेजें।", "menu.packs": "🎁 पैक्स", "menu.hot": "🔥 सबसे ज़्यादा बिकता: {name} · {price}", "packs.title": "🎁 <b>रेडी-मेड पैक</b>\n\nहर पैक सिर्फ़ <b>$9.99</b> - असली कीमत $20-$30। अंदर क्या है देखने के लिए टैप करें।", "packs.page": "💎 <b>{name}</b>\n\n{items}\n\nअसली कीमत: <s>{orig}</s>\nआपकी कीमत: <b>{price}</b> - आपकी बचत {save}\n\n📦 डिलीवरी सामान्य प्रोडक्ट्स जैसी: हमारी टीम आपका ऑर्डर तैयार करती है।", "packs.page_noorig": "💎 <b>{name}</b>\n\n{items}\n\nआपकी कीमत: <b>{price}</b>\n\n📦 डिलीवरी सामान्य प्रोडक्ट्स जैसी: हमारी टीम आपका ऑर्डर तैयार करती है।", "packs.empty": "अभी कोई पैक उपलब्ध नहीं है।", "packs.gone": "यह पैक अब उपलब्ध नहीं है।", "packs.oos": "❗ इस पैक का एक प्रोडक्ट अभी स्टॉक में नहीं है। कृपया बाद में कोशिश करें।", "btn.buypack": "✅ यह पैक खरीदें - {price}", "ref.joined": "🎉 <b>नया रेफ़रल!</b>\n\nकोई आपके लिंक से Batman Store से जुड़ा। आपके बैलेंस में <b>{bonus}</b> जुड़ गए।\n💰 आपका बैलेंस: <b>{balance}</b>\n\n⚠️ खरीदने से पहले आपको रेफ़रल से <b>$4.00</b> जमा करने होंगे। अब तक जमा: <b>{collected}</b>।\n\nअपना लिंक शेयर करते रहें:\n<code>{link}</code>", "buy.refmin": "🔒 <b>रेफ़रल की कमाई कम है</b>\n\nखरीदने के लिए रेफ़रल से <b>$4.00</b> जमा करने होंगे।\nअब तक जमा: <b>{collected}</b>\n\nऔर दोस्तों को इनवाइट करें।", "buy.reftop": "💳 <b>अपना अकाउंट एक्टिवेट करें</b>\n\nअकाउंट एक्टिवेट करने के लिए न्यूनतम बैलेंस <b>{min}</b> होना चाहिए। कम से कम <b>{min}</b> टॉप अप करें, फिर वापस आकर खरीदें।"}, "L": [["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 खुशखबरी! <b>{a}</b> फिर से स्टॉक में आ गया है।", "w"], ["🛍 Open product", "🛍 प्रोडक्ट खोलें", "w"], ["Product no longer available", "प्रोडक्ट अब उपलब्ध नहीं है", "w"], ["Out of stock", "स्टॉक खत्म", "w"], ["Balance too low", "बैलेंस कम है", "w"], ["Not enough referrals", "रेफ़रल पर्याप्त नहीं हैं", "w"], ["Success ✅", "सफल ✅", "w"], ["Order received ✅", "ऑर्डर मिल गया ✅", "w"], ["Purchases unlock at $5", "खरीदारी $5 पर अनलॉक होती है", "w"], ["Insufficient balance", "बैलेंस पर्याप्त नहीं है", "w"], ["Bundle offer is not active", "बंडल ऑफ़र अभी चालू नहीं है", "w"], ["Product not available", "प्रोडक्ट उपलब्ध नहीं है", "w"], ["Pick a different product for the second item", "दूसरे आइटम के लिए अलग प्रोडक्ट चुनें", "w"], ["Added to bundle ✅", "बंडल में जोड़ा गया ✅", "w"], ["First item is no longer available, started a new bundle", "पहला आइटम अब उपलब्ध नहीं है, नया बंडल शुरू किया गया", "w"], ["Bundle ready ✅", "बंडल तैयार ✅", "w"], ["Your bundle is empty or expired", "आपका बंडल खाली है या समाप्त हो गया", "w"], ["A product is no longer available", "एक प्रोडक्ट अब उपलब्ध नहीं है", "w"], ["Bundle cleared", "बंडल हटा दिया गया", "w"], ["🔔 We'll message you when it's back.", "🔔 वापस आते ही हम आपको मैसेज करेंगे।", "w"], ["The store is under maintenance. We'll be back soon.", "स्टोर मेंटेनेंस में है। हम जल्द वापस आएंगे।", "w"], ["⬅️ Back", "⬅️ वापस", "w"], ["🧺 Bundle: 2 products, {n}% off", "🧺 बंडल: 2 प्रोडक्ट, {n}% की छूट", "w"], ["🔔 Notify me when back in stock", "🔔 स्टॉक में आने पर मुझे बताएं", "w"], ["🏷 Have a coupon?", "🏷 कोई कूपन है?", "w"], ["🔥 Best seller · ", "🔥 बेस्ट सेलर · ", "f"], ["🔥 <b>Best seller</b>\n\n", "🔥 <b>बेस्ट सेलर</b>\n\n", "f"], ["🏷 Deal of the day: {n}% off. Your price: <b>{p}</b>", "🏷 आज की डील: {n}% की छूट। आपकी कीमत: <b>{p}</b>", "f"], ["🏷 Coupon applied: {n}% off. Your price: <b>{p}</b>", "🏷 कूपन लागू: {n}% की छूट। आपकी कीमत: <b>{p}</b>", "f"], ["🏷 Discount applied: {n}% off.", "🏷 छूट लागू: {n}% की छूट।", "w"], ["🧺 <b>Your bundle</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nSubtotal: {e}\nBundle discount ({n}%): -{f}\n<b>Total: {g}</b>", "🧺 <b>आपका बंडल</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nसबटोटल: {e}\nबंडल छूट ({n}%): -{f}\n<b>कुल: {g}</b>", "w"], ["✅ Pay {p}", "✅ {p} का भुगतान करें", "w"], ["🗑 Clear bundle", "🗑 बंडल हटाएं", "w"], ["🛍 Choose second product", "🛍 दूसरा प्रोडक्ट चुनें", "w"], ["🛍 Products", "🛍 प्रोडक्ट्स", "w"], ["🧺 <b>{a}</b> is in your bundle.\nPick one more <b>different</b> product to get <b>{n}% off</b> the total.", "🧺 <b>{a}</b> आपके बंडल में है।\nकुल पर <b>{n}% की छूट</b> पाने के लिए एक और <b>अलग</b> प्रोडक्ट चुनें।", "w"], ["⚠️ One of the products in your bundle is no longer available. Your bundle was cleared and you were not charged.", "⚠️ आपके बंडल का एक प्रोडक्ट अब उपलब्ध नहीं है। बंडल हटा दिया गया और आपसे कोई पैसा नहीं कटा।", "w"], ["🧺 Bundle discount applied: {n}% off (-{d}). Total paid: {t}.", "🧺 बंडल छूट लागू: {n}% की छूट (-{d})। कुल भुगतान: {t}।", "w"], ["🗑 Bundle cleared.", "🗑 बंडल हटा दिया गया।", "w"], ["❗ Problem with my order", "❗ मेरे ऑर्डर में समस्या", "w"], ["🏆 Top inviters", "🏆 टॉप इनवाइटर", "w"], ["🏆 <b>Top inviters</b>\n", "🏆 <b>टॉप इनवाइटर</b>\n", "f"], ["\nNo one yet. Be the first!", "\nअभी कोई नहीं। पहले आप बनें!", "f"], [". User …{a} — {n} friends", ". यूज़र …{a} — {n} दोस्त", "f"], ["🎁 The top {n} inviters of the month get {p} store credit.", "🎁 महीने के टॉप {n} इनवाइटर को {p} स्टोर क्रेडिट मिलता है।", "f"], ["🏷 Type your coupon code (or /cancel).", "🏷 अपना कूपन कोड लिखें (या /cancel)।", "w"], ["❌ This coupon is not valid.", "❌ यह कूपन मान्य नहीं है।", "w"], ["✅ Coupon applied: {n}% off your next purchase.", "✅ कूपन लागू: आपकी अगली खरीदारी पर {n}% की छूट।", "w"], ["❗ Tell us what is wrong with your order and send it. Our team will check it and reply here.", "❗ बताएं कि आपके ऑर्डर में क्या समस्या है और भेजें। हमारी टीम जाँचकर यहीं जवाब देगी।", "w"], ["✅ Operation cancelled.", "✅ ऑपरेशन रद्द किया गया।", "w"], [" - {n} referrals\n", " - {n} रेफ़रल\n", "f"], ["(order #{n})", "(ऑर्डर #{n})", "f"], ["🛠 The store is under maintenance. We'll be back soon.\n📦 Due to the huge demand on the bot, all products are sold out. Stock will be replenished soon.", "🛠 स्टोर मेंटेनेंस में है। हम जल्द वापस आएंगे।\n📦 बॉट पर भारी मांग के कारण सभी प्रोडक्ट्स खत्म हो गए हैं। स्टॉक जल्द ही दोबारा भरा जाएगा।", "f"], ["\n⏳ Back in ", "\n⏳ वापसी में ", "f"], ["💎✨ BATMAN STORE REOPENS SOON! ✨💎\n\n🎉 Free Gemini is coming!\n\n📦 What we are getting ready (about):\n💎 Gemini Ultra: about 48 - by referral\n⭐ Gemini Pro: about 70 - by referral\n🔥 Gemini Plus: about 107 - by referral\n\n🆓 100% FREE\n👥 Only through referrals: invite your friends to unlock yours\n\n👇 Tap the button below and start inviting! 🚀", "💎✨ BATMAN STORE जल्द फिर खुलेगा! ✨💎\n\n🎉 मुफ़्त Gemini आ रहा है!\n\n📦 हम जो तैयार कर रहे हैं (लगभग):\n💎 Gemini Ultra: लगभग 48 - रेफ़रल से\n⭐ Gemini Pro: लगभग 70 - रेफ़रल से\n🔥 Gemini Plus: लगभग 107 - रेफ़रल से\n\n🆓 100% मुफ़्त\n👥 सिर्फ़ रेफ़रल से: अपना हिस्सा पाने के लिए दोस्तों को इनवाइट करें\n\n👇 नीचे का बटन दबाएं और इनवाइट करना शुरू करें! 🚀", "w"], ["🎁 Invite friends", "🎁 दोस्तों को इनवाइट करें", "w"], ["🏠 Home", "🏠 होम", "w"], ["💬 Support", "💬 सपोर्ट", "w"], ["💰 My Balance", "💰 मेरा बैलेंस", "w"], ["📦 My Orders", "📦 मेरे ऑर्डर", "w"], ["🎁 Invite & Earn", "🎁 इनवाइट करें और कमाएं", "w"], ["✅ Submit a top-up", "✅ टॉप अप भेजें", "w"], ["📖 How to pay", "📖 भुगतान कैसे करें", "w"], ["➕ Top Up", "➕ टॉप अप", "f"], ["Choose a menu...", "मेनू चुनें...", "w"], ["🟨 Binance", "🟨 Binance", "w"], ["👛 Another wallet", "👛 दूसरा वॉलेट", "w"], ["💳 <b>Top up with USDT</b>", "💳 <b>USDT से टॉप अप करें</b>", "f"], ["🌐 Language", "🌐 भाषा", "w"]], "units": ["घंटे", "मिनट"], "warn1": "⚠️ सिर्फ़ Binance Pay (USDT) से भुगतान करें। किसी और एड्रेस पर कभी न भेजें।", "warn2": "⚠️ सिर्फ़ USDT भेजें, और सिर्फ़ इस मैसेज में दी गई डिटेल्स पर। किसी और एड्रेस पर कभी न भेजें।", "topline": "{ph} से टॉप अप करें और भुगतान कन्फ़र्म होते ही आपका प्रोडक्ट अपने आप डिलीवर हो जाता है।", "lset": "✅ भाषा हिन्दी में बदल दी गई।"}, "ru": {"S": {"catalog.page": "Страница {page} из {pages}", "btn.page_prev": "⬅️ Назад", "btn.page_next": "Вперёд ➡️",  "menu.withdraw": "💸 Вывести", "wd.text": "💸 <b>Вывод баланса</b>\n\n💰 Баланс: <b>{balance}</b>\n✅ Доступно к выводу: <b>{cap}</b>\n\n📥 Пополнено: {dep}\n🛒 Потрачено: {spent}\n💸 Уже выведено: {wd}\n🎁 Бонус (не выводится): {bonus}\n\n<i>Вывести можно только те деньги, которые вы внесли и не потратили. Бонус и реферальный кредит остаются для покупок в магазине и не выводятся.</i>\n\n💵 Минимум для вывода: <b>{min}</b>", "wd.pending": "\n⏳ Заявка в ожидании: <b>{amount}</b> на <code>{addr}</code>", "btn.wd_start": "💸 Запросить вывод", "wd.ask_amount": "💸 Сколько вы хотите вывести (USD)?\n\nДоступно: <b>{cap}</b> · минимум <b>{min}</b>\nОтправьте только число, например 10.", "wd.bad_amount": "❌ Введите корректную сумму в USD, например 10 (или /cancel для отмены).", "wd.low": "❌ Минимальная сумма вывода — <b>{min}</b>.", "wd.over": "❌ Сейчас можно вывести до <b>{cap}</b>. Введите меньшую сумму.", "wd.ask_addr": "💸 Отправьте адрес кошелька, на который получить <b>{amount}</b>.\n\n⚠️ Проверьте его: неверный адрес нельзя отменить.", "wd.bad_addr": "❌ Это не похоже на адрес кошелька. Отправьте ещё раз (одна строка, без пробелов).", "wd.confirm": "💸 <b>Подтверждение вывода</b>\n\nСумма: <b>{amount}</b>\nАдрес:\n<code>{addr}</code>\n\nПроверьте адрес. Ничего не списывается, пока наша команда не одобрит и не отправит деньги.", "btn.wd_send": "✅ Подтвердить заявку", "wd.done": "⏳ <b>Заявка на вывод отправлена</b>\n\nЗаявка <b>#{id}</b> на <b>{amount}</b> отправлена нашей команде.\nАдрес:\n<code>{addr}</code>\n\nПока ничего не списано. После выплаты вы получите сообщение здесь.", "wd.already": "⏳ У вас уже есть заявка на вывод в ожидании. Новую можно отправить после её обработки.", "wd.off": "🚧 Вывод сейчас недоступен. Попробуйте позже.", "menu.products": "🛍 Товары", "menu.balance": "💰 Мой баланс", "menu.topup": "➕ Пополнить", "menu.orders": "📦 Мои заказы", "menu.support": "🆘 Поддержка", "menu.invite": "🎁 Приглашай и зарабатывай", "btn.buyref": "🎁 Купить за рефералы ({n})", "buyref.short": "🎁 <b>Недостаточно одобренных рефералов</b>\n\nЭтот товар стоит <b>{cost}</b> одобренных рефералов. У вас доступно <b>{avail}</b>.\n\nПоделитесь своей ссылкой-приглашением. Каждый реферал проверяется владельцем магазина, прежде чем он засчитывается.", "buyref.done": "✅ <b>Заказ подтверждён:</b> {name}\n\n🎁 Оплачено <b>{cost}</b> рефералами. Осталось рефералов: <b>{left}</b>.\n🕐 Ваш заказ готовится. Когда он будет выдан, вы получите сообщение здесь.", "buyref.done_instant": "✅ <b>Готово:</b> {name}\n\n<code>{unit}</code>\n\n🎁 Оплачено <b>{cost}</b> рефералами. Осталось рефералов: <b>{left}</b>.", "ref.balance": "\n\n🎁 <b>Покупки за рефералы</b>\nОдобренных рефералов: <b>{ok}</b> · Использовано: <b>{used}</b> · Доступно: <b>{avail}</b>\nКаждый реферал проверяется владельцем магазина, прежде чем он засчитывается. Используйте их кнопкой \"Купить за рефералы\" на странице товара.", "buyref.lowbal": "🔒 <b>Недостаточно средств на балансе</b>\n\nЧтобы купить за рефералы, ваш баланс должен быть выше <b>$1.99</b>.\nВаш баланс: <b>{balance}</b>\n\nПополните баланс и попробуйте снова.", "offer.new": "🎁 <b>Специальное предложение для новых участников!</b>\nПриглашайте 10 друзей и получите 1 месяц Gemini Ultra БЕСПЛАТНО или 12 месяцев Gemini Pro БЕСПЛАТНО! 🚀\n👉 Получите свою ссылку-приглашение и начните здесь 🔥", "btn.offer_invite": "📤 Пригласить друзей", "btn.main_menu": "⬅️ Главное меню", "btn.back_categories": "⬅️ Назад к категориям", "btn.back_products": "⬅️ Назад к товарам", "btn.buy": "✅ Купить ({price})", "btn.invite_friends": "👥 Пригласить друзей", "btn.submit_topup": "📤 Отправить пополнение", "btn.my_referrals": "🎁 Мои рефералы", "welcome": "💎 Добро пожаловать в <b>Batman Store</b>\n\nВаш магазин цифровых подписок и активаций по отличным ценам.\n{topline}\n🛡️ На все товары действует <b>гарантия на весь срок</b> с прямой поддержкой - просто сохраните чек об оплате.\n\nВыберите ниже 👇", "catalog.title": "🛍 <b>Товары</b>\n\nВыберите категорию. Число показывает, сколько в ней товаров.", "catalog.flat": "🛍 <b>Товары</b>\n\nВыберите товар. Сначала цена, потом название.", "catalog.empty": "🛍 Товаров пока нет. Скоро появятся новые.", "folder.title": "📁 <b>{category}</b>\n\nВыберите товар. Сначала цена, потом название.", "folder.empty": "😕 Эта категория сейчас пуста.", "product.page": "🛒 <b>{name}</b>\n\n{desc}\n\n💵 Цена: <b>{price}</b>\n📦 В наличии: {stock}{soldout}\n🛡️ <b>Гарантия:</b> на весь срок, с прямой поддержкой - нажмите 💬 Поддержка в любое время.", "product.stock_instant": "{n} в наличии (мгновенная выдача)", "product.stock_manual": "{n} в наличии", "product.sold_out_word": "распродано", "product.sold_out_note": "\n\nЭтот товар сейчас распродан.", "product.gone": "😕 Этот товар больше недоступен.", "buy.out_of_stock": "😕 Этого товара сейчас нет в наличии. Скоро он пополнится, загляните позже.", "buy.insufficient": "❌ Недостаточно средств.\n\nЦена: {price}\nВаш баланс: {balance}\n\nПополните баланс и попробуйте снова 👇", "buy.success": "✅ <b>Покупка выполнена:</b> {name}\n\nВот ваш товар 👇\n<code>{unit}</code>\n\n💰 Новый баланс: {balance}\n\nСпасибо за доверие 🙏", "buy.order_confirmed": "✅ <b>Заказ подтверждён:</b> {name}\n\n🕐 Ваш заказ готовится и скоро будет отправлен вам сюда.\nЗаказ #{oid}\n\n💰 Новый баланс: {balance}\n\nСпасибо за доверие 🙏", "buy.gate": "🔒 <b>Покупки пока заблокированы</b>\n\nЧтобы покупать, нужно иметь на балансе <b>{min}</b> или пригласить <b>{need} друзей</b>.\n\nВаш баланс: <b>{balance}</b>\nПрисоединились друзей: <b>{joined} из {need}</b>\n\n<b>Выберите один вариант:</b>\n1. Пополните ещё на <b>{topup_more}</b>, чтобы достичь {min}.\n2. Пригласите {need} друзей по своей ссылке:\n\n<code>{link}</code>", "order.delivered": "✅ <b>Ваш заказ #{oid} выдан:</b> {name}\n\nЕсли чего-то не хватает, нажмите 🆘 Поддержка, и мы поможем.", "orders.empty": "📦 У вас пока нет покупок.", "orders.title": "📦 <b>Ваши последние покупки:</b>\n", "orders.pending": "Готовится", "orders.delivered": "Выдан", "balance.text": "💰 Ваш текущий баланс: <b>{balance}</b>", "topup.disabled": "💳 Пополнение временно недоступно. Пожалуйста, зайдите позже.", "topup.info": "💳 <b>Пополнение через Binance</b>\n\n1. Откройте Binance и отправьте USDT через Binance Pay на этот ID:\n<code>{binance_id}</code>\n2. После отправки нажмите кнопку ниже и отправьте сумму и Order ID перевода.\n3. Наша команда подтвердит это, и баланс будет пополнен.\n\n{warn}", "btn.howtopay": "📖 Как оплатить", "kb.card": "💎 <b>Batman Store</b>\nВаш магазин подписок Gemini и ИИ.\n\n👤 ID пользователя: <code>{uid}</code>\n💰 Кошелёк: <b>{balance} USD</b>\n🎁 Приглашено друзей: <b>{friends}</b>\n\nВыберите вариант ниже:", "kb.offers": "💎 <b>{title}</b> 💎\n\n✨ Выберите предложение 👇\n💰 Сначала пополните баланс, потом покупайте.", "topup.ask_amount": "💵 Сколько вы отправили (в USD)? Введите только число, например 10", "topup.bad_amount": "❌ Введите корректную сумму в USD, например 10 (или /cancel для отмены)", "topup.picknet": "\n\n🌐 <b>Выберите сеть, через которую хотите платить:</b>", "guide.net": "📖 <b>Как оплатить</b>\n\n<b>Шаг 1 из 2:</b> какую монету / сеть вы будете использовать для пополнения?", "guide.app": "📖 <b>Как оплатить через {coin}</b>\n\n<b>Шаг 2 из 2:</b> из какого приложения вы будете отправлять?", "topup.ask_ref": "Теперь отправьте <b>Order ID Binance</b> этого перевода (он есть в деталях перевода в Binance):", "topup.ask_ref.b": "Теперь отправьте <b>Order ID Binance</b> (Binance Pay) или <b>TxID</b>, либо <b>скриншот</b> транзакции (крипто-перевод):", "topup.ask_ref.c": "Теперь отправьте <b>TxID</b> вашего перевода или <b>скриншот</b> транзакции (TxID есть в деталях транзакции в вашем кошельке):", "topup.short_ref": "❌ Этот Order ID слишком короткий. Отправьте его ещё раз (или /cancel)", "topup.short_ref.b": "❌ Этот Order ID / TxID слишком короткий. Отправьте его ещё раз или пришлите скриншот транзакции (или /cancel)", "topup.short_ref.c": "❌ Этот TxID слишком короткий. Отправьте его ещё раз или пришлите скриншот транзакции (или /cancel)", "topup.firstdouble": "🎁 Это ваше первое пополнение, поэтому оно удваивается: вы получите <b>{total}</b> в сумме.", "offer.double": "🎁 <b>Удвойте первое пополнение!</b>\n\nПополните на <b>$5</b> или больше и получите удвоенный баланс при первом пополнении (до <b>$25</b>).\n\nПример: пополните $10 и получите $20 для покупок.", "topup.received": "✅ Ваша заявка на пополнение #{tid} получена.\nСумма: {amount}\nМонета / сеть: {method}\n\nПосле подтверждения баланс будет пополнен, и вы получите уведомление здесь.\n\n⏳ Обработка может занять более 60 минут из-за перегрузки сети и высокой нагрузки на сетевые серверы.", "topup.confirmed": "✅ <b>Ваше пополнение подтверждено!</b>\n<b>{amount}</b> зачислено на ваш баланс.\n🪙 Монета / сеть: {method}\n💰 Новый баланс: {balance}", "topup.rejected": "❌ Заявка на пополнение #{tid} · {method} не подтверждена. Если вы действительно отправили платёж, пожалуйста, свяжитесь с поддержкой.", "support.prompt": "🆘 Напишите своё сообщение для поддержки и отправьте. Оно дойдёт до нашей команды.", "support.received": "✅ Ваше сообщение дошло до нашей команды. Мы ответим здесь как можно скорее.", "support.reply": "🆘 <b>Ответ поддержки:</b>\n\n{text}", "balance.updated": "💰 <b>Магазин обновил ваш баланс.</b>\nНовый баланс: <b>{balance}</b>", "ref.page": "🎁 <b>Приглашай и зарабатывай</b>\n\nПоделитесь личной ссылкой. Когда кто-то присоединится к Batman Store по ней, вы сразу получите <b>{bonus}</b> на баланс. Чтобы покупать, наберите $4.00 за рефералов.\n\n🔗 Ваша ссылка:\n<code>{link}</code>\n\n👥 Присоединились по вашей ссылке: <b>{joined}</b>\n✅ Сделали первую покупку (награда получена): <b>{rewarded}</b>\n🔓 Чтобы покупать без $5.00 на балансе, пригласите {need} друзей (присоединились {joined_cap} из {need})\n💵 Заработано: <b>{earned}</b>", "ref.reward": "🎉 <b>Награда за реферала!</b>\n\nПриглашённый вами человек только что сделал первую покупку. <b>{bonus}</b> зачислено на ваш баланс.\n💰 Новый баланс: {balance}\n\nПродолжайте делиться ссылкой:\n<code>{link}</code>", "topup.okx": "📘 <b>Оплата из OKX - шаг за шагом</b>\n\n1. Откройте приложение OKX и войдите в свой аккаунт.\n2. Нажмите <b>Assets</b>, затем <b>Withdraw</b>.\n3. Выберите монету: <b>USDT</b> (для BEP20), <b>SOL</b> (для Solana), <b>BTC</b> (для Bitcoin), <b>ETH</b> (для Ethereum) или <b>TRX</b> (для Tron).\n4. Выберите сеть: USDT → <b>BNB Smart Chain (BEP20)</b> - SOL → <b>Solana</b> - BTC → <b>Bitcoin</b> - ETH → <b>Ethereum (ERC20)</b> - TRX → <b>Tron (TRC20)</b>.\n5. Вставьте адрес магазина из предыдущего сообщения.\n6. Введите сумму (в USD или эквивалент в монете по показанному курсу).\n7. На экране подтверждения OKX показывает комиссию за вывод и минимум - их задаёт OKX, и они могут меняться. Магазин получает то, что дойдёт после комиссии, поэтому при необходимости отправьте чуть больше.\n8. Подтвердите вывод.\n9. Когда OKX отметит отправку, вернитесь сюда, нажмите <b>Отправить пополнение</b> и отправьте сумму в USD + TxID или скриншот.", "guide.pay": "📖 <b>Как оплатить USDT (BEP20)</b>\n\n<b>Из Binance (приложение):</b>\n1️⃣ Откройте Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Нажмите <b>Withdraw Asset</b>\n3️⃣ Выберите свой аккаунт и актив <b>USDT</b>\n4️⃣ Вставьте адрес магазина с экрана пополнения (нажмите на адрес, чтобы скопировать)\n5️⃣ Сеть: выберите <b>BNB Smart Chain (BEP20)</b>. Только эту!\n6️⃣ Введите сумму и нажмите <b>Withdraw</b>, затем подтвердите проверкой безопасности\n7️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму, затем <b>TxID</b> или <b>скриншот</b> транзакции ✅\n\n<b>Из любого другого кошелька:</b> выберите USDT, вставьте адрес, выберите сеть <b>BEP20 / BNB Smart Chain</b>, отправьте, затем пришлите нам TxID или скриншот.\n\n⚠️ Отправляйте только USDT в сети BEP20. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "topup.bep20": "\n\n🟡 <b>Или оплатите через USDT on BEP20 (BNB Smart Chain)</b>\nОтправляйте USDT <b>только в сети BEP20</b> на этот адрес:\n<code>{addr}</code>\n\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, MetaMask или любая биржа), выберите USDT и отправьте на адрес выше.\n⚠️ Отправляйте только USDT в сети BEP20. Другие монеты или другие сети будут потеряны.\nПосле отправки нажмите кнопку ниже и отправьте сумму и TxID или скриншот транзакции.", "topup.bep20only": "💳 <b>Пополнение через USDT (BEP20)</b>\n\nОтправляйте USDT <b>только в сети BEP20 (BNB Smart Chain)</b> на этот адрес:\n<code>{addr}</code>\n\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, MetaMask или любая биржа), выберите USDT и отправьте на адрес выше.\n⚠️ Отправляйте только USDT в сети BEP20. Другие монеты или другие сети будут потеряны.\nПосле отправки нажмите кнопку ниже и отправьте сумму и TxID или скриншот транзакции.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.bin.bep20": "📖 <b>Оплата USDT (BEP20) из Binance</b>\n\n1️⃣ Откройте Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Нажмите <b>Withdraw Asset</b>\n3️⃣ Выберите свой аккаунт и актив <b>USDT</b>\n4️⃣ Вставьте адрес магазина с экрана пополнения (нажмите на адрес, чтобы скопировать)\n5️⃣ Сеть: выберите <b>BNB Smart Chain (BEP20)</b>. Только эту!\n6️⃣ Введите сумму и нажмите <b>Withdraw</b>, затем подтвердите проверкой безопасности\n7️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму, затем <b>TxID</b> или <b>скриншот</b> транзакции ✅\n\n⚠️ Отправляйте только USDT в сети BEP20. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.other.bep20": "📖 <b>Оплата USDT (BEP20) из другого кошелька</b>\n\n1️⃣ Откройте приложение кошелька (Trust Wallet, MetaMask или любое другое)\n2️⃣ Выберите <b>USDT</b> и нажмите <b>Send</b>\n3️⃣ Вставьте адрес магазина с экрана пополнения (нажмите на адрес, чтобы скопировать)\n4️⃣ Сеть: <b>BEP20 / BNB Smart Chain</b>. Только эту!\n5️⃣ Введите сумму и подтвердите транзакцию\n6️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму, затем <b>TxID</b> или <b>скриншот</b> ✅\n\n⚠️ Отправляйте только USDT в сети BEP20. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "topup.solana": "\n\n🟣 <b>Или оплатите через SOL (Solana)</b>\nОтправляйте SOL <b>только в сети Solana</b> на этот адрес:\n<code>{addr}</code>\n\n💱 Курс сейчас: <b>{rate}</b> - отправьте сумму в SOL, равную USD, которые хотите добавить.\n💡 Войдите в свой кошелёк или платформу (Phantom, Trust Wallet или любая биржа), выберите SOL и отправьте на адрес выше.\n⚠️ Отправляйте только SOL в сети Solana. Другие монеты или другие сети будут потеряны.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.", "topup.solanaonly": "💳 <b>Пополнение через SOL (Solana)</b>\n\nОтправляйте SOL <b>только в сети Solana</b> на этот адрес:\n<code>{addr}</code>\n\n💱 Курс сейчас: <b>{rate}</b>\nОтправьте сумму в SOL, равную USD, которые хотите добавить - ваш кошелёк показывает стоимость в USD перед подтверждением.\n💡 Войдите в свой кошелёк или платформу (Phantom, Trust Wallet или любая биржа), выберите SOL и отправьте на адрес выше.\n⚠️ Отправляйте только SOL в сети Solana. Другие монеты или другие сети будут потеряны.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.bin.solana": "📖 <b>Оплата SOL (Solana) из Binance</b>\n\n1️⃣ Откройте Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Нажмите <b>Withdraw Asset</b>\n3️⃣ Выберите свой аккаунт и актив <b>SOL</b>\n4️⃣ Вставьте адрес магазина (Solana) с экрана пополнения (нажмите на адрес, чтобы скопировать)\n5️⃣ Сеть: выберите <b>Solana</b>. Только эту!\n6️⃣ Введите сумму в SOL, равную нужным вам USD (экран пополнения показывает текущий курс SOL/USD), и нажмите <b>Withdraw</b>, затем подтвердите проверкой безопасности\n7️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> транзакции ✅\n\n⚠️ Отправляйте только SOL в сети Solana. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.other.solana": "📖 <b>Оплата SOL (Solana) из другого кошелька</b>\n\n1️⃣ Откройте приложение кошелька (Phantom, Trust Wallet или любое другое)\n2️⃣ Выберите <b>SOL</b> и нажмите <b>Send</b>\n3️⃣ Вставьте адрес магазина (Solana) с экрана пополнения (нажмите на адрес, чтобы скопировать)\n4️⃣ Сеть: <b>Solana</b>. Только эту!\n5️⃣ Введите сумму в SOL, равную нужным вам USD (экран пополнения показывает текущий курс SOL/USD), и подтвердите\n6️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> ✅\n\n⚠️ Отправляйте только SOL в сети Solana. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "topup.btc": "\n\n🟠 <b>Или оплатите через BTC (Bitcoin)</b>\nОтправляйте BTC <b>только в сети Bitcoin</b> на этот адрес:\n<code>{addr}</code>\n\n💱 Курс сейчас: <b>{rate}</b> - отправьте сумму в BTC, равную USD, которые хотите добавить.\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, OKX или любая биржа), выберите BTC и отправьте на адрес выше.\n⚠️ Отправляйте на этот адрес только Bitcoin (BTC). Другие активы будут потеряны навсегда.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.", "topup.btconly": "💳 <b>Пополнение через BTC (Bitcoin)</b>\n\nОтправляйте BTC <b>только в сети Bitcoin</b> на этот адрес:\n<code>{addr}</code>\n\n💱 Курс сейчас: <b>{rate}</b>\nОтправьте сумму в BTC, равную USD, которые хотите добавить - ваш кошелёк показывает стоимость в USD перед подтверждением.\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, OKX или любая биржа), выберите BTC и отправьте на адрес выше.\n⚠️ Отправляйте на этот адрес только Bitcoin (BTC). Другие активы будут потеряны навсегда.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.bin.btc": "📖 <b>Оплата BTC (Bitcoin) из Binance</b>\n\n1️⃣ Откройте Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Нажмите <b>Withdraw Asset</b>\n3️⃣ Выберите свой аккаунт и актив <b>BTC</b>\n4️⃣ Вставьте адрес магазина (Bitcoin) с экрана пополнения (нажмите на адрес, чтобы скопировать)\n5️⃣ Сеть: выберите <b>Bitcoin</b>. Только эту!\n6️⃣ Введите сумму в BTC, равную нужным вам USD (экран пополнения показывает текущий курс BTC/USD), и нажмите <b>Withdraw</b>, затем подтвердите проверкой безопасности\n7️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> транзакции ✅\n\n⚠️ Отправляйте только BTC в сети Bitcoin. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.other.btc": "📖 <b>Оплата BTC (Bitcoin) из другого кошелька</b>\n\n1️⃣ Откройте приложение кошелька (Trust Wallet, OKX или любое другое)\n2️⃣ Выберите <b>BTC</b> и нажмите <b>Send</b>\n3️⃣ Вставьте адрес магазина (Bitcoin) с экрана пополнения (нажмите на адрес, чтобы скопировать)\n4️⃣ Сеть: <b>Bitcoin</b>. Только эту!\n5️⃣ Введите сумму в BTC, равную нужным вам USD (экран пополнения показывает текущий курс BTC/USD), и подтвердите\n6️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> ✅\n\n⚠️ Отправляйте только BTC в сети Bitcoin. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "topup.eth": "\n\n🔷 <b>Или оплатите через ETH (Ethereum)</b>\nОтправляйте ETH <b>только в сети Ethereum (ERC20)</b> на этот адрес:\n<code>{addr}</code>\n\n⚠️ Это тот же адрес, что и для USDT BEP20, но СЕТЬ другая: для ETH выберите <b>Ethereum (ERC20)</b>, а не BNB Smart Chain. ETH, отправленный по другой сети, будет потерян.\n💱 Курс сейчас: <b>{rate}</b> - отправьте сумму в ETH, равную USD, которые хотите добавить.\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, OKX или любая биржа), выберите ETH и отправьте на адрес выше.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.", "topup.ethonly": "💳 <b>Пополнение через ETH (Ethereum)</b>\n\nОтправляйте ETH <b>только в сети Ethereum (ERC20)</b> на этот адрес:\n<code>{addr}</code>\n\n⚠️ Отправляйте на этот адрес только Ethereum (ETH) в <b>сети Ethereum</b>. Другие активы или другие сети (например BNB Smart Chain) будут потеряны навсегда.\n💱 Курс сейчас: <b>{rate}</b>\nОтправьте сумму в ETH, равную USD, которые хотите добавить - ваш кошелёк показывает стоимость в USD перед подтверждением.\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, OKX или любая биржа), выберите ETH и отправьте на адрес выше.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.bin.eth": "📖 <b>Оплата ETH (Ethereum) из Binance</b>\n\n1️⃣ Откройте Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Нажмите <b>Withdraw Asset</b>\n3️⃣ Выберите свой аккаунт и актив <b>ETH</b>\n4️⃣ Вставьте адрес магазина с экрана пополнения (нажмите на адрес, чтобы скопировать)\n5️⃣ Сеть: выберите <b>Ethereum (ERC20)</b>. Только эту! Не BNB Smart Chain.\n6️⃣ Введите сумму в ETH, равную нужным вам USD (экран пополнения показывает текущий курс ETH/USD), и нажмите <b>Withdraw</b>, затем подтвердите проверкой безопасности\n7️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> транзакции ✅\n\n⚠️ Отправляйте только ETH в сети Ethereum. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.other.eth": "📖 <b>Оплата ETH (Ethereum) из другого кошелька</b>\n\n1️⃣ Откройте приложение кошелька (Trust Wallet, OKX или любое другое)\n2️⃣ Выберите <b>ETH</b> в сети <b>Ethereum</b> и нажмите <b>Send</b>\n3️⃣ Вставьте адрес магазина с экрана пополнения (нажмите на адрес, чтобы скопировать)\n4️⃣ Сеть: <b>Ethereum (ERC20)</b>. Только эту! Этот же адрес используется и для USDT BEP20 - для ETH нужно выбрать сеть Ethereum.\n5️⃣ Введите сумму в ETH, равную нужным вам USD (экран пополнения показывает текущий курс ETH/USD), и подтвердите\n6️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> ✅\n\n⚠️ Отправляйте только ETH в сети Ethereum. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "topup.trx": "\n\n🔴 <b>Или оплатите через TRX (Tron)</b>\nОтправляйте TRX <b>только в сети Tron (TRC20)</b> на этот адрес:\n<code>{addr}</code>\n\n💱 Курс сейчас: <b>{rate}</b> - отправьте сумму в TRX, равную USD, которые хотите добавить.\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, OKX или любая биржа), выберите TRX и отправьте на адрес выше.\n⚠️ Отправляйте на этот адрес только Tron (TRC20) (TRX). Другие активы будут потеряны навсегда.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.", "topup.trxonly": "💳 <b>Пополнение через TRX (Tron)</b>\n\nОтправляйте TRX <b>только в сети Tron (TRC20)</b> на этот адрес:\n<code>{addr}</code>\n\n💱 Курс сейчас: <b>{rate}</b>\nОтправьте сумму в TRX, равную USD, которые хотите добавить - ваш кошелёк показывает стоимость в USD перед подтверждением.\n💡 Войдите в свой кошелёк или платформу (Trust Wallet, OKX или любая биржа), выберите TRX и отправьте на адрес выше.\n⚠️ Отправляйте на этот адрес только Tron (TRC20) (TRX). Другие активы будут потеряны навсегда.\nПосле отправки нажмите кнопку ниже и отправьте сумму в USD и TxID или скриншот транзакции.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.bin.trx": "📖 <b>Оплата TRX (Tron) из Binance</b>\n\n1️⃣ Откройте Binance: <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Нажмите <b>Withdraw Asset</b>\n3️⃣ Выберите свой аккаунт и актив <b>TRX</b>\n4️⃣ Вставьте адрес магазина (Tron) с экрана пополнения (нажмите на адрес, чтобы скопировать)\n5️⃣ Сеть: выберите <b>Tron (TRC20)</b>. Только эту!\n6️⃣ Введите сумму в TRX, равную нужным вам USD (экран пополнения показывает текущий курс TRX/USD), и нажмите <b>Withdraw</b>, затем подтвердите проверкой безопасности\n7️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> транзакции ✅\n\n⚠️ Отправляйте только TRX в сети Tron. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "guide.other.trx": "📖 <b>Оплата TRX (Tron) из другого кошелька</b>\n\n1️⃣ Откройте приложение кошелька (Trust Wallet, OKX или любое другое)\n2️⃣ Выберите <b>TRX</b> и нажмите <b>Send</b>\n3️⃣ Вставьте адрес магазина (Tron) с экрана пополнения (нажмите на адрес, чтобы скопировать)\n4️⃣ Сеть: <b>Tron (TRC20)</b>. Только эту!\n5️⃣ Введите сумму в TRX, равную нужным вам USD (экран пополнения показывает текущий курс TRX/USD), и подтвердите\n6️⃣ Вернитесь сюда, нажмите <b>Отправить пополнение</b>, отправьте сумму в USD, затем <b>TxID</b> или <b>скриншот</b> ✅\n\n⚠️ Отправляйте только TRX в сети Tron. Другие монеты или другие сети будут потеряны.\nНаша команда подтвердит это, и баланс будет пополнен.", "btn.language": "🌐 Язык", "topup.after_send": "После отправки нажмите кнопку ниже и отправьте сумму и TxID или скриншот транзакции.", "menu.packs": "🎁 Пакеты", "menu.hot": "🔥 Хит продаж: {name} · {price}", "packs.title": "🎁 <b>Готовые пакеты</b>\n\nКаждый пакет стоит <b>$9.99</b> - реальная ценность $20-$30. Нажмите, чтобы увидеть содержимое.", "packs.page": "💎 <b>{name}</b>\n\n{items}\n\nРеальная ценность: <s>{orig}</s>\nВаша цена: <b>{price}</b> - вы экономите {save}\n\n📦 Доставка как обычно: наша команда готовит ваш заказ.", "packs.page_noorig": "💎 <b>{name}</b>\n\n{items}\n\nВаша цена: <b>{price}</b>\n\n📦 Доставка как обычно: наша команда готовит ваш заказ.", "packs.empty": "Сейчас пакетов нет.", "packs.gone": "Этот пакет больше недоступен.", "packs.oos": "❗ Один товар в этом пакете сейчас закончился. Попробуйте позже.", "btn.buypack": "✅ Купить этот пакет - {price}", "ref.joined": "🎉 <b>Новый реферал!</b>\n\nКто-то присоединился к Batman Store по вашей ссылке. <b>{bonus}</b> зачислено на ваш баланс.\n💰 Ваш баланс: <b>{balance}</b>\n\n⚠️ Прежде чем покупать, нужно набрать <b>$4.00</b> за рефералов. Набрано: <b>{collected}</b>.\n\nПродолжайте делиться ссылкой:\n<code>{link}</code>", "buy.refmin": "🔒 <b>Недостаточно заработано на рефералах</b>\n\nДля покупки нужно набрать <b>$4.00</b> за рефералов.\nНабрано: <b>{collected}</b>\n\nПригласите больше друзей.", "buy.reftop": "💳 <b>Активируйте аккаунт</b>\n\nДля активации аккаунта минимальный баланс должен быть <b>{min}</b>. Пополните не менее чем на <b>{min}</b>, затем вернитесь и купите."}, "L": [["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 Хорошие новости! <b>{a}</b> снова в наличии.", "w"], ["🛍 Open product", "🛍 Открыть товар", "w"], ["Product no longer available", "Товар больше недоступен", "w"], ["Out of stock", "Нет в наличии", "w"], ["Balance too low", "Недостаточно средств", "w"], ["Not enough referrals", "Недостаточно рефералов", "w"], ["Success ✅", "Успешно ✅", "w"], ["Order received ✅", "Заказ получен ✅", "w"], ["Purchases unlock at $5", "Покупки открываются от $5", "w"], ["Insufficient balance", "Недостаточно средств", "w"], ["Bundle offer is not active", "Предложение набора не активно", "w"], ["Product not available", "Товар недоступен", "w"], ["Pick a different product for the second item", "Выберите другой товар для второй позиции", "w"], ["Added to bundle ✅", "Добавлено в набор ✅", "w"], ["First item is no longer available, started a new bundle", "Первый товар больше недоступен, начат новый набор", "w"], ["Bundle ready ✅", "Набор готов ✅", "w"], ["Your bundle is empty or expired", "Ваш набор пуст или истёк", "w"], ["A product is no longer available", "Один из товаров больше недоступен", "w"], ["Bundle cleared", "Набор очищен", "w"], ["🔔 We'll message you when it's back.", "🔔 Мы напишем вам, когда он снова появится.", "w"], ["The store is under maintenance. We'll be back soon.", "Магазин на обслуживании. Скоро вернёмся.", "w"], ["⬅️ Back", "⬅️ Назад", "w"], ["🧺 Bundle: 2 products, {n}% off", "🧺 Набор: 2 товара, скидка {n}%", "w"], ["🔔 Notify me when back in stock", "🔔 Сообщить, когда появится", "w"], ["🏷 Have a coupon?", "🏷 Есть купон?", "w"], ["🔥 Best seller · ", "🔥 Хит продаж · ", "f"], ["🔥 <b>Best seller</b>\n\n", "🔥 <b>Хит продаж</b>\n\n", "f"], ["🏷 Deal of the day: {n}% off. Your price: <b>{p}</b>", "🏷 Предложение дня: скидка {n}%. Ваша цена: <b>{p}</b>", "f"], ["🏷 Coupon applied: {n}% off. Your price: <b>{p}</b>", "🏷 Купон применён: скидка {n}%. Ваша цена: <b>{p}</b>", "f"], ["🏷 Discount applied: {n}% off.", "🏷 Скидка применена: {n}%.", "w"], ["🧺 <b>Your bundle</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nSubtotal: {e}\nBundle discount ({n}%): -{f}\n<b>Total: {g}</b>", "🧺 <b>Ваш набор</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nПромежуточный итог: {e}\nСкидка на набор ({n}%): -{f}\n<b>Итого: {g}</b>", "w"], ["✅ Pay {p}", "✅ Оплатить {p}", "w"], ["🗑 Clear bundle", "🗑 Очистить набор", "w"], ["🛍 Choose second product", "🛍 Выбрать второй товар", "w"], ["🛍 Products", "🛍 Товары", "w"], ["🧺 <b>{a}</b> is in your bundle.\nPick one more <b>different</b> product to get <b>{n}% off</b> the total.", "🧺 <b>{a}</b> в вашем наборе.\nВыберите ещё один <b>другой</b> товар, чтобы получить <b>скидку {n}%</b> на итог.", "w"], ["⚠️ One of the products in your bundle is no longer available. Your bundle was cleared and you were not charged.", "⚠️ Один из товаров в вашем наборе больше недоступен. Набор очищен, деньги не списаны.", "w"], ["🧺 Bundle discount applied: {n}% off (-{d}). Total paid: {t}.", "🧺 Скидка на набор применена: {n}% (-{d}). Всего оплачено: {t}.", "w"], ["🗑 Bundle cleared.", "🗑 Набор очищен.", "w"], ["❗ Problem with my order", "❗ Проблема с заказом", "w"], ["🏆 Top inviters", "🏆 Лучшие приглашающие", "w"], ["🏆 <b>Top inviters</b>\n", "🏆 <b>Лучшие приглашающие</b>\n", "f"], ["\nNo one yet. Be the first!", "\nПока никого. Станьте первым!", "f"], [". User …{a} — {n} friends", ". Пользователь …{a} — друзей: {n}", "f"], ["🎁 The top {n} inviters of the month get {p} store credit.", "🎁 Топ-{n} приглашающих месяца получают {p} на баланс магазина.", "f"], ["🏷 Type your coupon code (or /cancel).", "🏷 Введите код купона (или /cancel).", "w"], ["❌ This coupon is not valid.", "❌ Этот купон недействителен.", "w"], ["✅ Coupon applied: {n}% off your next purchase.", "✅ Купон применён: скидка {n}% на следующую покупку.", "w"], ["❗ Tell us what is wrong with your order and send it. Our team will check it and reply here.", "❗ Опишите, что не так с вашим заказом, и отправьте. Наша команда проверит и ответит здесь.", "w"], ["✅ Operation cancelled.", "✅ Операция отменена.", "w"], [" - {n} referrals\n", " - рефералов: {n}\n", "f"], ["(order #{n})", "(заказ #{n})", "f"], ["🛠 The store is under maintenance. We'll be back soon.\n📦 Due to the huge demand on the bot, all products are sold out. Stock will be replenished soon.", "🛠 Магазин на обслуживании. Скоро вернёмся.\n📦 Из-за огромного спроса на бота все товары распроданы. Запасы скоро пополнят.", "f"], ["\n⏳ Back in ", "\n⏳ Вернёмся через ", "f"], ["💎✨ BATMAN STORE REOPENS SOON! ✨💎\n\n🎉 Free Gemini is coming!\n\n📦 What we are getting ready (about):\n💎 Gemini Ultra: about 48 - by referral\n⭐ Gemini Pro: about 70 - by referral\n🔥 Gemini Plus: about 107 - by referral\n\n🆓 100% FREE\n👥 Only through referrals: invite your friends to unlock yours\n\n👇 Tap the button below and start inviting! 🚀", "💎✨ BATMAN STORE СКОРО ОТКРОЕТСЯ! ✨💎\n\n🎉 Бесплатный Gemini уже скоро!\n\n📦 Что мы готовим (примерно):\n💎 Gemini Ultra: около 48 - по рефералам\n⭐ Gemini Pro: около 70 - по рефералам\n🔥 Gemini Plus: около 107 - по рефералам\n\n🆓 100% БЕСПЛАТНО\n👥 Только через рефералов: пригласите друзей, чтобы получить свой\n\n👇 Нажмите кнопку ниже и начните приглашать! 🚀", "w"], ["🎁 Invite friends", "🎁 Пригласить друзей", "w"], ["🏠 Home", "🏠 Главная", "w"], ["💬 Support", "💬 Поддержка", "w"], ["💰 My Balance", "💰 Мой баланс", "w"], ["📦 My Orders", "📦 Мои заказы", "w"], ["🎁 Invite & Earn", "🎁 Приглашай и зарабатывай", "w"], ["✅ Submit a top-up", "✅ Отправить пополнение", "w"], ["📖 How to pay", "📖 Как оплатить", "w"], ["➕ Top Up", "➕ Пополнить", "f"], ["Choose a menu...", "Выберите пункт меню...", "w"], ["🟨 Binance", "🟨 Binance", "w"], ["👛 Another wallet", "👛 Другой кошелёк", "w"], ["💳 <b>Top up with USDT</b>", "💳 <b>Пополнение через USDT</b>", "f"], ["🌐 Language", "🌐 Язык", "w"]], "units": ["ч", "мин"], "warn1": "⚠️ Платите только через Binance Pay (USDT). Никогда не отправляйте на другие адреса.", "warn2": "⚠️ Отправляйте только USDT и только по реквизитам из этого сообщения. Никогда не отправляйте на другие адреса.", "topline": "Пополните баланс через {ph}, и товар выдаётся автоматически сразу после подтверждения платежа.", "lset": "✅ Язык изменён на русский."}, "fr": {"S": {"catalog.page": "Page {page} sur {pages}", "btn.page_prev": "⬅️ Précédent", "btn.page_next": "Suivant ➡️",  "menu.withdraw": "💸 Retirer", "wd.text": "💸 <b>Retirer votre solde</b>\n\n💰 Solde : <b>{balance}</b>\n✅ Retirable : <b>{cap}</b>\n\n📥 Déposé : {dep}\n🛒 Dépensé : {spent}\n💸 Déjà retiré : {wd}\n🎁 Bonus (non retirable) : {bonus}\n\n<i>Seul l'argent que vous avez déposé et non dépensé peut être retiré. Le bonus et le crédit de parrainage restent utilisables en boutique, jamais retirables.</i>\n\n💵 Retrait minimum : <b>{min}</b>", "wd.pending": "\n⏳ Demande en attente : <b>{amount}</b> vers <code>{addr}</code>", "btn.wd_start": "💸 Demander un retrait", "wd.ask_amount": "💸 Combien voulez-vous retirer (USD) ?\n\nDisponible : <b>{cap}</b> · minimum <b>{min}</b>\nTapez le nombre uniquement, par ex. 10.", "wd.bad_amount": "❌ Tapez un montant valide en USD, par ex. 10 (ou /cancel pour arrêter).", "wd.low": "❌ Le retrait minimum est de <b>{min}</b>.", "wd.over": "❌ Vous pouvez retirer jusqu'à <b>{cap}</b> maintenant. Tapez un montant plus petit.", "wd.ask_addr": "💸 Envoyez l'adresse du portefeuille où recevoir <b>{amount}</b>.\n\n⚠️ Vérifiez-la : une mauvaise adresse ne peut pas être annulée.", "wd.bad_addr": "❌ Cela ne ressemble pas à une adresse de portefeuille. Renvoyez-la (une ligne, sans espaces).", "wd.confirm": "💸 <b>Confirmer le retrait</b>\n\nMontant : <b>{amount}</b>\nAdresse :\n<code>{addr}</code>\n\nVérifiez l'adresse. Rien ne quitte votre solde avant l'approbation et le paiement par notre équipe.", "btn.wd_send": "✅ Confirmer la demande", "wd.done": "⏳ <b>Retrait demandé</b>\n\nLa demande <b>#{id}</b> de <b>{amount}</b> a été envoyée à notre équipe.\nAdresse :\n<code>{addr}</code>\n\nRien n'est encore déduit. Vous recevrez un message ici une fois payé.", "wd.already": "⏳ Vous avez déjà une demande de retrait en attente. Vous pourrez en envoyer une autre après traitement.", "wd.off": "🚧 Les retraits ne sont pas disponibles pour le moment. Réessayez plus tard.", "menu.products": "🛍 Produits", "menu.balance": "💰 Mon solde", "menu.topup": "➕ Recharger", "menu.orders": "📦 Mes commandes", "menu.support": "🆘 Support", "menu.invite": "🎁 Invitez et gagnez", "btn.buyref": "🎁 Acheter avec des parrainages ({n})", "buyref.short": "🎁 <b>Pas assez de parrainages approuvés</b>\n\nCe produit coûte <b>{cost}</b> parrainages approuvés. Vous en avez <b>{avail}</b> de disponibles.\n\nPartagez votre lien d'invitation. Chaque parrainage est vérifié par le propriétaire du magasin avant d'être compté.", "buyref.done": "✅ <b>Commande confirmée :</b> {name}\n\n🎁 Payé avec <b>{cost}</b> parrainages. Parrainages restants : <b>{left}</b>.\n🕐 Votre livraison est en préparation. Vous recevrez un message ici dès qu'elle sera livrée.", "buyref.done_instant": "✅ <b>Réussi :</b> {name}\n\n<code>{unit}</code>\n\n🎁 Payé avec <b>{cost}</b> parrainages. Parrainages restants : <b>{left}</b>.", "ref.balance": "\n\n🎁 <b>Achats par parrainage</b>\nParrainages approuvés : <b>{ok}</b> · Utilisés : <b>{used}</b> · Disponibles : <b>{avail}</b>\nChaque parrainage est vérifié par le propriétaire du magasin avant d'être compté. Utilisez-les avec le bouton \"Acheter avec des parrainages\" sur la page d'un produit.", "buyref.lowbal": "🔒 <b>Solde trop bas</b>\n\nPour acheter avec des parrainages, votre solde doit être supérieur à <b>$1.99</b>.\nVotre solde : <b>{balance}</b>\n\nRechargez puis réessayez.", "offer.new": "🎁 <b>Offre spéciale pour les nouveaux membres !</b>\nInvitez 10 amis et recevez 1 mois de Gemini Ultra GRATUIT, ou 12 mois de Gemini Pro GRATUIT ! 🚀\n👉 Récupérez votre lien d'invitation et commencez ici 🔥", "btn.offer_invite": "📤 Inviter des amis", "btn.main_menu": "⬅️ Menu principal", "btn.back_categories": "⬅️ Retour aux catégories", "btn.back_products": "⬅️ Retour aux produits", "btn.buy": "✅ Acheter ({price})", "btn.invite_friends": "👥 Inviter des amis", "btn.submit_topup": "📤 Envoyer une recharge", "btn.my_referrals": "🎁 Mes parrainages", "welcome": "💎 Bienvenue chez <b>Batman Store</b>\n\nVotre boutique d'abonnements et d'activations numériques à de super prix.\n{topline}\n🛡️ Tous les produits sont couverts par une <b>garantie pour toute la durée</b>, avec un support direct - gardez simplement votre reçu de paiement.\n\nChoisissez ci-dessous 👇", "catalog.title": "🛍 <b>Produits</b>\n\nChoisissez une catégorie. Le nombre indique combien de produits elle contient.", "catalog.flat": "🛍 <b>Produits</b>\n\nChoisissez un produit. D'abord le prix, puis le nom.", "catalog.empty": "🛍 Aucun produit pour le moment. De nouveaux produits arrivent bientôt.", "folder.title": "📁 <b>{category}</b>\n\nChoisissez un produit. D'abord le prix, puis le nom.", "folder.empty": "😕 Cette catégorie est vide pour le moment.", "product.page": "🛒 <b>{name}</b>\n\n{desc}\n\n💵 Prix : <b>{price}</b>\n📦 Stock : {stock}{soldout}\n🛡️ <b>Garantie :</b> valable pour toute la durée, avec un support direct - appuyez sur 💬 Support à tout moment.", "product.stock_instant": "{n} disponible(s) (livraison instantanée)", "product.stock_manual": "{n} disponible(s)", "product.sold_out_word": "épuisé", "product.sold_out_note": "\n\nCe produit est épuisé pour le moment.", "product.gone": "😕 Ce produit n'est plus disponible.", "buy.out_of_stock": "😕 Ce produit est en rupture de stock. Il sera bientôt réapprovisionné, revenez plus tard.", "buy.insufficient": "❌ Solde insuffisant.\n\nPrix : {price}\nVotre solde : {balance}\n\nRechargez puis réessayez 👇", "buy.success": "✅ <b>Achat réussi :</b> {name}\n\nVoici votre produit 👇\n<code>{unit}</code>\n\n💰 Nouveau solde : {balance}\n\nMerci de votre confiance 🙏", "buy.order_confirmed": "✅ <b>Commande confirmée :</b> {name}\n\n🕐 Votre livraison est en préparation et vous sera envoyée ici sous peu.\nCommande #{oid}\n\n💰 Nouveau solde : {balance}\n\nMerci de votre confiance 🙏", "buy.gate": "🔒 <b>Les achats sont verrouillés pour le moment</b>\n\nPour acheter, ayez <b>{min}</b> sur votre solde ou invitez <b>{need} amis</b>.\n\nVotre solde : <b>{balance}</b>\nAmis inscrits : <b>{joined} sur {need}</b>\n\n<b>Choisissez :</b>\n1. Rechargez <b>{topup_more}</b> de plus pour atteindre {min}.\n2. Invitez {need} amis avec votre lien :\n\n<code>{link}</code>", "order.delivered": "✅ <b>Votre commande #{oid} a été livrée :</b> {name}\n\nS'il manque quelque chose, appuyez sur 🆘 Support et nous vous aiderons.", "orders.empty": "📦 Vous n'avez encore aucun achat.", "orders.title": "📦 <b>Vos achats récents :</b>\n", "orders.pending": "En préparation", "orders.delivered": "Livrée", "balance.text": "💰 Votre solde actuel : <b>{balance}</b>", "topup.disabled": "💳 Les recharges sont temporairement indisponibles. Revenez plus tard.", "topup.info": "💳 <b>Recharger avec Binance</b>\n\n1. Ouvrez Binance et envoyez des USDT via Binance Pay à cet ID :\n<code>{binance_id}</code>\n2. Après l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant et l'Order ID du transfert.\n3. Notre équipe le confirme et votre solde est crédité.\n\n{warn}", "btn.howtopay": "📖 Comment payer", "kb.card": "💎 <b>Batman Store</b>\nVotre boutique d'abonnements Gemini et IA.\n\n👤 ID utilisateur : <code>{uid}</code>\n💰 Portefeuille : <b>{balance} USD</b>\n🎁 Amis invités : <b>{friends}</b>\n\nChoisissez une option ci-dessous :", "kb.offers": "💎 <b>{title}</b> 💎\n\n✨ Choisissez une offre 👇\n💰 Rechargez d'abord, puis achetez.", "topup.ask_amount": "💵 Combien avez-vous envoyé (en USD) ? Tapez uniquement le nombre, par ex. 10", "topup.bad_amount": "❌ Tapez un montant valide en USD, par ex. 10 (ou /cancel pour arrêter)", "topup.picknet": "\n\n🌐 <b>Choisissez le réseau avec lequel vous voulez payer :</b>", "guide.net": "📖 <b>Comment payer</b>\n\n<b>Étape 1 sur 2 :</b> quelle crypto / quel réseau utiliserez-vous pour recharger ?", "guide.app": "📖 <b>Comment payer avec {coin}</b>\n\n<b>Étape 2 sur 2 :</b> depuis quelle application allez-vous envoyer ?", "topup.ask_ref": "Envoyez maintenant l'<b>Order ID Binance</b> du transfert (vous le trouvez dans les détails du transfert dans Binance) :", "topup.ask_ref.b": "Envoyez maintenant l'<b>Order ID Binance</b> (Binance Pay), ou le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction (transfert crypto) :", "topup.ask_ref.c": "Envoyez maintenant le <b>TxID</b> de votre transfert, ou une <b>capture d'écran</b> de la transaction (le TxID se trouve dans les détails de la transaction de votre portefeuille) :", "topup.short_ref": "❌ Cet Order ID semble trop court. Envoyez-le à nouveau (ou /cancel)", "topup.short_ref.b": "❌ Cet Order ID / TxID semble trop court. Envoyez-le à nouveau, ou envoyez une capture d'écran de la transaction (ou /cancel)", "topup.short_ref.c": "❌ Ce TxID semble trop court. Envoyez-le à nouveau, ou envoyez une capture d'écran de la transaction (ou /cancel)", "topup.firstdouble": "🎁 C'est votre première recharge, elle est donc doublée : vous recevrez <b>{total}</b> au total.", "offer.double": "🎁 <b>Doublez votre première recharge !</b>\n\nRechargez <b>$5</b> ou plus et obtenez le double du solde sur votre première recharge (jusqu'à <b>$25</b>).\n\nExemple : rechargez $10 et obtenez $20 à dépenser.", "topup.received": "✅ Votre demande de recharge #{tid} a bien été reçue.\nMontant : {amount}\nCrypto / réseau : {method}\n\nUne fois confirmée, votre solde sera crédité et vous serez averti ici.\n\n⏳ Le traitement peut prendre plus de 60 minutes en raison de la congestion du réseau et de la forte charge des serveurs du réseau.", "topup.confirmed": "✅ <b>Votre recharge est confirmée !</b>\n<b>{amount}</b> ont été ajoutés à votre solde.\n🪙 Crypto / réseau : {method}\n💰 Nouveau solde : {balance}", "topup.rejected": "❌ Votre demande de recharge #{tid} · {method} n'a pas été confirmée. Si vous avez bien envoyé le paiement, contactez le support.", "support.prompt": "🆘 Écrivez votre message pour le support et envoyez-le. Il parviendra à notre équipe.", "support.received": "✅ Votre message est bien arrivé à notre équipe. Nous vous répondrons ici dès que possible.", "support.reply": "🆘 <b>Réponse du support :</b>\n\n{text}", "balance.updated": "💰 <b>Votre solde a été mis à jour par le magasin.</b>\nNouveau solde : <b>{balance}</b>", "ref.page": "🎁 <b>Invitez et gagnez</b>\n\nPartagez votre lien personnel. Quand quelqu'un rejoint Batman Store grâce à lui, vous recevez tout de suite <b>{bonus}</b> sur votre solde. Cumulez $4.00 de parrainages pour pouvoir acheter.\n\n🔗 Votre lien :\n<code>{link}</code>\n\n👥 Inscrits avec votre lien : <b>{joined}</b>\n✅ Ont fait leur premier achat (récompensés) : <b>{rewarded}</b>\n🔓 Pour acheter sans avoir $5.00 sur votre solde, invitez {need} amis ({joined_cap} sur {need} inscrits)\n💵 Gagné : <b>{earned}</b>", "ref.reward": "🎉 <b>Récompense de parrainage !</b>\n\nQuelqu'un que vous avez invité vient de faire son premier achat. <b>{bonus}</b> ont été ajoutés à votre solde.\n💰 Nouveau solde : {balance}\n\nContinuez à partager votre lien :\n<code>{link}</code>", "topup.okx": "📘 <b>Payer depuis OKX - pas à pas</b>\n\n1. Ouvrez l'application OKX et connectez-vous à votre compte.\n2. Appuyez sur <b>Assets</b> puis <b>Withdraw</b>.\n3. Choisissez la crypto : <b>USDT</b> (pour BEP20), <b>SOL</b> (pour Solana), <b>BTC</b> (pour Bitcoin), <b>ETH</b> (pour Ethereum) ou <b>TRX</b> (pour Tron).\n4. Choisissez le réseau : USDT → <b>BNB Smart Chain (BEP20)</b> - SOL → <b>Solana</b> - BTC → <b>Bitcoin</b> - ETH → <b>Ethereum (ERC20)</b> - TRX → <b>Tron (TRC20)</b>.\n5. Collez l'adresse du magasin du message précédent.\n6. Saisissez le montant (votre montant en USD, ou l'équivalent en crypto au taux affiché).\n7. Sur l'écran de confirmation, OKX affiche ses frais de retrait et son minimum - c'est OKX qui les fixe et ils peuvent changer. Le magasin reçoit ce qui arrive après les frais, envoyez donc un peu plus si besoin.\n8. Confirmez le retrait.\n9. Quand OKX l'indique comme envoyé, revenez ici, appuyez sur <b>Envoyer une recharge</b>, et envoyez votre montant en USD + le TxID ou une capture d'écran.", "guide.pay": "📖 <b>Comment payer avec USDT (BEP20)</b>\n\n<b>Depuis Binance (application) :</b>\n1️⃣ Ouvrez Binance : <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Appuyez sur <b>Withdraw Asset</b>\n3️⃣ Choisissez votre compte et l'actif <b>USDT</b>\n4️⃣ Collez l'adresse du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n5️⃣ Réseau : choisissez <b>BNB Smart Chain (BEP20)</b>. Uniquement celui-ci !\n6️⃣ Saisissez le montant et appuyez sur <b>Withdraw</b>, puis confirmez avec votre vérification de sécurité\n7️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant, puis le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction ✅\n\n<b>Depuis un autre portefeuille :</b> choisissez USDT, collez l'adresse, sélectionnez le réseau <b>BEP20 / BNB Smart Chain</b>, envoyez, puis envoyez-nous le TxID ou une capture d'écran.\n\n⚠️ Envoyez uniquement du USDT sur BEP20. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "topup.bep20": "\n\n🟡 <b>Ou payez avec USDT on BEP20 (BNB Smart Chain)</b>\nEnvoyez USDT <b>uniquement sur le réseau BEP20</b> à cette adresse :\n<code>{addr}</code>\n\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, MetaMask, ou n'importe quel exchange), choisissez USDT et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du USDT sur BEP20. Les autres cryptos ou les autres réseaux seront perdus.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant et le TxID ou une capture d'écran de la transaction.", "topup.bep20only": "💳 <b>Recharger avec USDT (BEP20)</b>\n\nEnvoyez USDT <b>uniquement sur le réseau BEP20 (BNB Smart Chain)</b> à cette adresse :\n<code>{addr}</code>\n\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, MetaMask, ou n'importe quel exchange), choisissez USDT et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du USDT sur BEP20. Les autres cryptos ou les autres réseaux seront perdus.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant et le TxID ou une capture d'écran de la transaction.\nNotre équipe le confirme et votre solde est crédité.", "guide.bin.bep20": "📖 <b>Payer en USDT (BEP20) depuis Binance</b>\n\n1️⃣ Ouvrez Binance : <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Appuyez sur <b>Withdraw Asset</b>\n3️⃣ Choisissez votre compte et l'actif <b>USDT</b>\n4️⃣ Collez l'adresse du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n5️⃣ Réseau : choisissez <b>BNB Smart Chain (BEP20)</b>. Uniquement celui-ci !\n6️⃣ Saisissez le montant et appuyez sur <b>Withdraw</b>, puis confirmez avec votre vérification de sécurité\n7️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant, puis le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction ✅\n\n⚠️ Envoyez uniquement du USDT sur BEP20. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "guide.other.bep20": "📖 <b>Payer en USDT (BEP20) depuis un autre portefeuille</b>\n\n1️⃣ Ouvrez votre application de portefeuille (Trust Wallet, MetaMask, ou une autre)\n2️⃣ Choisissez <b>USDT</b> et appuyez sur <b>Send</b>\n3️⃣ Collez l'adresse du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n4️⃣ Réseau : <b>BEP20 / BNB Smart Chain</b>. Uniquement celui-ci !\n5️⃣ Saisissez le montant et confirmez la transaction\n6️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant, puis le <b>TxID</b> ou une <b>capture d'écran</b> ✅\n\n⚠️ Envoyez uniquement du USDT sur BEP20. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "topup.solana": "\n\n🟣 <b>Ou payez avec SOL (Solana)</b>\nEnvoyez SOL <b>uniquement sur le réseau Solana</b> à cette adresse :\n<code>{addr}</code>\n\n💱 Taux actuel : <b>{rate}</b> - envoyez le montant en SOL équivalent aux USD que vous voulez ajouter.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Phantom, Trust Wallet, ou n'importe quel exchange), choisissez SOL et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du SOL sur Solana. Les autres cryptos ou les autres réseaux seront perdus.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.", "topup.solanaonly": "💳 <b>Recharger avec SOL (Solana)</b>\n\nEnvoyez SOL <b>uniquement sur le réseau Solana</b> à cette adresse :\n<code>{addr}</code>\n\n💱 Taux actuel : <b>{rate}</b>\nEnvoyez le montant en SOL équivalent aux USD que vous voulez ajouter - votre portefeuille affiche la valeur en USD avant la confirmation.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Phantom, Trust Wallet, ou n'importe quel exchange), choisissez SOL et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du SOL sur Solana. Les autres cryptos ou les autres réseaux seront perdus.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.\nNotre équipe le confirme et votre solde est crédité.", "guide.bin.solana": "📖 <b>Payer en SOL (Solana) depuis Binance</b>\n\n1️⃣ Ouvrez Binance : <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Appuyez sur <b>Withdraw Asset</b>\n3️⃣ Choisissez votre compte et l'actif <b>SOL</b>\n4️⃣ Collez l'adresse Solana du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n5️⃣ Réseau : choisissez <b>Solana</b>. Uniquement celui-ci !\n6️⃣ Saisissez le montant en SOL équivalent aux USD voulus (l'écran de recharge affiche le taux SOL/USD actuel) et appuyez sur <b>Withdraw</b>, puis confirmez avec votre vérification de sécurité\n7️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction ✅\n\n⚠️ Envoyez uniquement du SOL sur Solana. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "guide.other.solana": "📖 <b>Payer en SOL (Solana) depuis un autre portefeuille</b>\n\n1️⃣ Ouvrez votre application de portefeuille (Phantom, Trust Wallet, ou une autre)\n2️⃣ Choisissez <b>SOL</b> et appuyez sur <b>Send</b>\n3️⃣ Collez l'adresse Solana du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n4️⃣ Réseau : <b>Solana</b>. Uniquement celui-ci !\n5️⃣ Saisissez le montant en SOL équivalent aux USD voulus (l'écran de recharge affiche le taux SOL/USD actuel) et confirmez\n6️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> ✅\n\n⚠️ Envoyez uniquement du SOL sur Solana. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "topup.btc": "\n\n🟠 <b>Ou payez avec BTC (Bitcoin)</b>\nEnvoyez BTC <b>uniquement sur le réseau Bitcoin</b> à cette adresse :\n<code>{addr}</code>\n\n💱 Taux actuel : <b>{rate}</b> - envoyez le montant en BTC équivalent aux USD que vous voulez ajouter.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, OKX, ou n'importe quel exchange), choisissez BTC et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du Bitcoin (BTC) à cette adresse. Les autres actifs seront perdus définitivement.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.", "topup.btconly": "💳 <b>Recharger avec BTC (Bitcoin)</b>\n\nEnvoyez BTC <b>uniquement sur le réseau Bitcoin</b> à cette adresse :\n<code>{addr}</code>\n\n💱 Taux actuel : <b>{rate}</b>\nEnvoyez le montant en BTC équivalent aux USD que vous voulez ajouter - votre portefeuille affiche la valeur en USD avant la confirmation.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, OKX, ou n'importe quel exchange), choisissez BTC et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du Bitcoin (BTC) à cette adresse. Les autres actifs seront perdus définitivement.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.\nNotre équipe le confirme et votre solde est crédité.", "guide.bin.btc": "📖 <b>Payer en BTC (Bitcoin) depuis Binance</b>\n\n1️⃣ Ouvrez Binance : <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Appuyez sur <b>Withdraw Asset</b>\n3️⃣ Choisissez votre compte et l'actif <b>BTC</b>\n4️⃣ Collez l'adresse Bitcoin du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n5️⃣ Réseau : choisissez <b>Bitcoin</b>. Uniquement celui-ci !\n6️⃣ Saisissez le montant en BTC équivalent aux USD voulus (l'écran de recharge affiche le taux BTC/USD actuel) et appuyez sur <b>Withdraw</b>, puis confirmez avec votre vérification de sécurité\n7️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction ✅\n\n⚠️ Envoyez uniquement du BTC sur Bitcoin. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "guide.other.btc": "📖 <b>Payer en BTC (Bitcoin) depuis un autre portefeuille</b>\n\n1️⃣ Ouvrez votre application de portefeuille (Trust Wallet, OKX, ou une autre)\n2️⃣ Choisissez <b>BTC</b> et appuyez sur <b>Send</b>\n3️⃣ Collez l'adresse Bitcoin du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n4️⃣ Réseau : <b>Bitcoin</b>. Uniquement celui-ci !\n5️⃣ Saisissez le montant en BTC équivalent aux USD voulus (l'écran de recharge affiche le taux BTC/USD actuel) et confirmez\n6️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> ✅\n\n⚠️ Envoyez uniquement du BTC sur Bitcoin. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "topup.eth": "\n\n🔷 <b>Ou payez avec ETH (Ethereum)</b>\nEnvoyez ETH <b>uniquement sur le réseau Ethereum (ERC20)</b> à cette adresse :\n<code>{addr}</code>\n\n⚠️ C'est la même adresse que pour USDT BEP20, mais le RÉSEAU est différent : pour l'ETH, choisissez <b>Ethereum (ERC20)</b>, pas BNB Smart Chain. L'ETH envoyé sur un autre réseau sera perdu.\n💱 Taux actuel : <b>{rate}</b> - envoyez le montant en ETH équivalent aux USD que vous voulez ajouter.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, OKX, ou n'importe quel exchange), choisissez ETH et envoyez à l'adresse ci-dessus.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.", "topup.ethonly": "💳 <b>Recharger avec ETH (Ethereum)</b>\n\nEnvoyez ETH <b>uniquement sur le réseau Ethereum (ERC20)</b> à cette adresse :\n<code>{addr}</code>\n\n⚠️ Envoyez uniquement de l'Ethereum (ETH) sur le <b>réseau Ethereum</b> à cette adresse. Les autres actifs ou les autres réseaux (comme BNB Smart Chain) seront perdus définitivement.\n💱 Taux actuel : <b>{rate}</b>\nEnvoyez le montant en ETH équivalent aux USD que vous voulez ajouter - votre portefeuille affiche la valeur en USD avant la confirmation.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, OKX, ou n'importe quel exchange), choisissez ETH et envoyez à l'adresse ci-dessus.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.\nNotre équipe le confirme et votre solde est crédité.", "guide.bin.eth": "📖 <b>Payer en ETH (Ethereum) depuis Binance</b>\n\n1️⃣ Ouvrez Binance : <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Appuyez sur <b>Withdraw Asset</b>\n3️⃣ Choisissez votre compte et l'actif <b>ETH</b>\n4️⃣ Collez l'adresse du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n5️⃣ Réseau : choisissez <b>Ethereum (ERC20)</b>. Uniquement celui-ci ! Pas BNB Smart Chain.\n6️⃣ Saisissez le montant en ETH équivalent aux USD voulus (l'écran de recharge affiche le taux ETH/USD actuel) et appuyez sur <b>Withdraw</b>, puis confirmez avec votre vérification de sécurité\n7️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction ✅\n\n⚠️ Envoyez uniquement du ETH sur Ethereum. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "guide.other.eth": "📖 <b>Payer en ETH (Ethereum) depuis un autre portefeuille</b>\n\n1️⃣ Ouvrez votre application de portefeuille (Trust Wallet, OKX, ou une autre)\n2️⃣ Choisissez <b>ETH</b> sur le réseau <b>Ethereum</b> et appuyez sur <b>Send</b>\n3️⃣ Collez l'adresse du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n4️⃣ Réseau : <b>Ethereum (ERC20)</b>. Uniquement celui-ci ! La même adresse sert aussi pour USDT BEP20 - pour l'ETH, vous devez choisir le réseau Ethereum.\n5️⃣ Saisissez le montant en ETH équivalent aux USD voulus (l'écran de recharge affiche le taux ETH/USD actuel) et confirmez\n6️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> ✅\n\n⚠️ Envoyez uniquement du ETH sur Ethereum. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "topup.trx": "\n\n🔴 <b>Ou payez avec TRX (Tron)</b>\nEnvoyez TRX <b>uniquement sur le réseau Tron (TRC20)</b> à cette adresse :\n<code>{addr}</code>\n\n💱 Taux actuel : <b>{rate}</b> - envoyez le montant en TRX équivalent aux USD que vous voulez ajouter.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, OKX, ou n'importe quel exchange), choisissez TRX et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du Tron (TRC20) (TRX) à cette adresse. Les autres actifs seront perdus définitivement.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.", "topup.trxonly": "💳 <b>Recharger avec TRX (Tron)</b>\n\nEnvoyez TRX <b>uniquement sur le réseau Tron (TRC20)</b> à cette adresse :\n<code>{addr}</code>\n\n💱 Taux actuel : <b>{rate}</b>\nEnvoyez le montant en TRX équivalent aux USD que vous voulez ajouter - votre portefeuille affiche la valeur en USD avant la confirmation.\n💡 Connectez-vous à votre propre portefeuille ou plateforme (Trust Wallet, OKX, ou n'importe quel exchange), choisissez TRX et envoyez à l'adresse ci-dessus.\n⚠️ Envoyez uniquement du Tron (TRC20) (TRX) à cette adresse. Les autres actifs seront perdus définitivement.\nAprès l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant en USD et le TxID ou une capture d'écran de la transaction.\nNotre équipe le confirme et votre solde est crédité.", "guide.bin.trx": "📖 <b>Payer en TRX (Tron) depuis Binance</b>\n\n1️⃣ Ouvrez Binance : <b>Assets</b> &gt; <b>Overview</b> &gt; <b>Send</b>\n2️⃣ Appuyez sur <b>Withdraw Asset</b>\n3️⃣ Choisissez votre compte et l'actif <b>TRX</b>\n4️⃣ Collez l'adresse Tron du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n5️⃣ Réseau : choisissez <b>Tron (TRC20)</b>. Uniquement celui-ci !\n6️⃣ Saisissez le montant en TRX équivalent aux USD voulus (l'écran de recharge affiche le taux TRX/USD actuel) et appuyez sur <b>Withdraw</b>, puis confirmez avec votre vérification de sécurité\n7️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> de la transaction ✅\n\n⚠️ Envoyez uniquement du TRX sur Tron. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "guide.other.trx": "📖 <b>Payer en TRX (Tron) depuis un autre portefeuille</b>\n\n1️⃣ Ouvrez votre application de portefeuille (Trust Wallet, OKX, ou une autre)\n2️⃣ Choisissez <b>TRX</b> et appuyez sur <b>Send</b>\n3️⃣ Collez l'adresse Tron du magasin depuis l'écran de recharge (appuyez sur l'adresse pour la copier)\n4️⃣ Réseau : <b>Tron (TRC20)</b>. Uniquement celui-ci !\n5️⃣ Saisissez le montant en TRX équivalent aux USD voulus (l'écran de recharge affiche le taux TRX/USD actuel) et confirmez\n6️⃣ Revenez ici, appuyez sur <b>Envoyer une recharge</b>, envoyez le montant en USD, puis le <b>TxID</b> ou une <b>capture d'écran</b> ✅\n\n⚠️ Envoyez uniquement du TRX sur Tron. Les autres cryptos ou les autres réseaux seront perdus.\nNotre équipe le confirme et votre solde est crédité.", "btn.language": "🌐 Langue", "topup.after_send": "Après l'envoi, appuyez sur le bouton ci-dessous et envoyez le montant et le TxID ou une capture d'écran de la transaction.", "menu.packs": "🎁 Packs", "menu.hot": "🔥 Meilleure vente : {name} · {price}", "packs.title": "🎁 <b>Packs prêts</b>\n\nChaque pack coûte <b>$9.99</b> - valeur réelle 20-30 $. Touchez un pack pour voir son contenu.", "packs.page": "💎 <b>{name}</b>\n\n{items}\n\nValeur réelle : <s>{orig}</s>\nVotre prix : <b>{price}</b> - vous économisez {save}\n\n📦 Livraison comme les produits normaux : notre équipe prépare votre commande.", "packs.page_noorig": "💎 <b>{name}</b>\n\n{items}\n\nVotre prix : <b>{price}</b>\n\n📦 Livraison comme les produits normaux : notre équipe prépare votre commande.", "packs.empty": "Aucun pack disponible pour le moment.", "packs.gone": "Ce pack n'est plus disponible.", "packs.oos": "❗ Un produit de ce pack est en rupture de stock. Réessayez plus tard.", "btn.buypack": "✅ Acheter ce pack - {price}", "ref.joined": "🎉 <b>Nouveau parrainage !</b>\n\nQuelqu'un a rejoint Batman Store avec votre lien. <b>{bonus}</b> ont été ajoutés à votre solde.\n💰 Votre solde : <b>{balance}</b>\n\n⚠️ Vous devez cumuler <b>$4.00</b> de parrainages avant de pouvoir acheter. Cumulé jusqu'ici : <b>{collected}</b>.\n\nContinuez à partager votre lien :\n<code>{link}</code>", "buy.refmin": "🔒 <b>Gains de parrainage insuffisants</b>\n\nVous devez cumuler <b>$4.00</b> de parrainages pour acheter.\nCumulé jusqu'ici : <b>{collected}</b>\n\nInvitez plus d'amis.", "buy.reftop": "💳 <b>Activez votre compte</b>\n\nLe solde minimum doit être de <b>{min}</b> pour activer le compte. Rechargez au moins <b>{min}</b>, puis revenez acheter."}, "L": [["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 Bonne nouvelle ! <b>{a}</b> est de retour en stock.", "w"], ["🛍 Open product", "🛍 Ouvrir le produit", "w"], ["Product no longer available", "Produit plus disponible", "w"], ["Out of stock", "Rupture de stock", "w"], ["Balance too low", "Solde trop bas", "w"], ["Not enough referrals", "Pas assez de parrainages", "w"], ["Success ✅", "Réussi ✅", "w"], ["Order received ✅", "Commande reçue ✅", "w"], ["Purchases unlock at $5", "Les achats se débloquent à partir de $5", "w"], ["Insufficient balance", "Solde insuffisant", "w"], ["Bundle offer is not active", "L'offre de pack n'est pas active", "w"], ["Product not available", "Produit indisponible", "w"], ["Pick a different product for the second item", "Choisissez un autre produit pour le deuxième article", "w"], ["Added to bundle ✅", "Ajouté au pack ✅", "w"], ["First item is no longer available, started a new bundle", "Le premier article n'est plus disponible, un nouveau pack a été commencé", "w"], ["Bundle ready ✅", "Pack prêt ✅", "w"], ["Your bundle is empty or expired", "Votre pack est vide ou a expiré", "w"], ["A product is no longer available", "Un produit n'est plus disponible", "w"], ["Bundle cleared", "Pack vidé", "w"], ["🔔 We'll message you when it's back.", "🔔 Nous vous écrirons dès son retour.", "w"], ["The store is under maintenance. We'll be back soon.", "La boutique est en maintenance. Nous revenons bientôt.", "w"], ["⬅️ Back", "⬅️ Retour", "w"], ["🧺 Bundle: 2 products, {n}% off", "🧺 Pack : 2 produits, {n}% de réduction", "w"], ["🔔 Notify me when back in stock", "🔔 Me prévenir du retour en stock", "w"], ["🏷 Have a coupon?", "🏷 Un code promo ?", "w"], ["🔥 Best seller · ", "🔥 Meilleure vente · ", "f"], ["🔥 <b>Best seller</b>\n\n", "🔥 <b>Meilleure vente</b>\n\n", "f"], ["🏷 Deal of the day: {n}% off. Your price: <b>{p}</b>", "🏷 Offre du jour : {n}% de réduction. Votre prix : <b>{p}</b>", "f"], ["🏷 Coupon applied: {n}% off. Your price: <b>{p}</b>", "🏷 Code promo appliqué : {n}% de réduction. Votre prix : <b>{p}</b>", "f"], ["🏷 Discount applied: {n}% off.", "🏷 Réduction appliquée : {n}%.", "w"], ["🧺 <b>Your bundle</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nSubtotal: {e}\nBundle discount ({n}%): -{f}\n<b>Total: {g}</b>", "🧺 <b>Votre pack</b>\n\n1. {a} ({b})\n2. {c} ({d})\n\nSous-total : {e}\nRéduction pack ({n}%) : -{f}\n<b>Total : {g}</b>", "w"], ["✅ Pay {p}", "✅ Payer {p}", "w"], ["🗑 Clear bundle", "🗑 Vider le pack", "w"], ["🛍 Choose second product", "🛍 Choisir le deuxième produit", "w"], ["🛍 Products", "🛍 Produits", "w"], ["🧺 <b>{a}</b> is in your bundle.\nPick one more <b>different</b> product to get <b>{n}% off</b> the total.", "🧺 <b>{a}</b> est dans votre pack.\nChoisissez un autre produit <b>différent</b> pour obtenir <b>{n}% de réduction</b> sur le total.", "w"], ["⚠️ One of the products in your bundle is no longer available. Your bundle was cleared and you were not charged.", "⚠️ L'un des produits de votre pack n'est plus disponible. Votre pack a été vidé et vous n'avez pas été débité.", "w"], ["🧺 Bundle discount applied: {n}% off (-{d}). Total paid: {t}.", "🧺 Réduction pack appliquée : {n}% (-{d}). Total payé : {t}.", "w"], ["🗑 Bundle cleared.", "🗑 Pack vidé.", "w"], ["❗ Problem with my order", "❗ Problème avec ma commande", "w"], ["🏆 Top inviters", "🏆 Meilleurs parrains", "w"], ["🏆 <b>Top inviters</b>\n", "🏆 <b>Meilleurs parrains</b>\n", "f"], ["\nNo one yet. Be the first!", "\nPersonne pour l'instant. Soyez le premier !", "f"], [". User …{a} — {n} friends", ". Utilisateur …{a} — {n} amis", "f"], ["🎁 The top {n} inviters of the month get {p} store credit.", "🎁 Les {n} meilleurs parrains du mois reçoivent {p} de crédit boutique.", "f"], ["🏷 Type your coupon code (or /cancel).", "🏷 Tapez votre code promo (ou /cancel).", "w"], ["❌ This coupon is not valid.", "❌ Ce code promo n'est pas valide.", "w"], ["✅ Coupon applied: {n}% off your next purchase.", "✅ Code promo appliqué : {n}% de réduction sur votre prochain achat.", "w"], ["❗ Tell us what is wrong with your order and send it. Our team will check it and reply here.", "❗ Dites-nous ce qui ne va pas avec votre commande et envoyez-le. Notre équipe vérifiera et répondra ici.", "w"], ["✅ Operation cancelled.", "✅ Opération annulée.", "w"], [" - {n} referrals\n", " - {n} parrainages\n", "f"], ["(order #{n})", "(commande #{n})", "f"], ["🛠 The store is under maintenance. We'll be back soon.\n📦 Due to the huge demand on the bot, all products are sold out. Stock will be replenished soon.", "🛠 La boutique est en maintenance. Nous revenons bientôt.\n📦 En raison de la très forte demande sur le bot, tous les produits sont épuisés. Le stock sera bientôt réapprovisionné.", "f"], ["\n⏳ Back in ", "\n⏳ De retour dans ", "f"], ["💎✨ BATMAN STORE REOPENS SOON! ✨💎\n\n🎉 Free Gemini is coming!\n\n📦 What we are getting ready (about):\n💎 Gemini Ultra: about 48 - by referral\n⭐ Gemini Pro: about 70 - by referral\n🔥 Gemini Plus: about 107 - by referral\n\n🆓 100% FREE\n👥 Only through referrals: invite your friends to unlock yours\n\n👇 Tap the button below and start inviting! 🚀", "💎✨ BATMAN STORE ROUVRE BIENTÔT ! ✨💎\n\n🎉 Gemini gratuit arrive !\n\n📦 Ce que nous préparons (environ) :\n💎 Gemini Ultra : environ 48 - par parrainage\n⭐ Gemini Pro : environ 70 - par parrainage\n🔥 Gemini Plus : environ 107 - par parrainage\n\n🆓 100% GRATUIT\n👥 Uniquement par parrainage : invitez vos amis pour débloquer le vôtre\n\n👇 Appuyez sur le bouton ci-dessous et commencez à inviter ! 🚀", "w"], ["🎁 Invite friends", "🎁 Inviter des amis", "w"], ["🏠 Home", "🏠 Accueil", "w"], ["💬 Support", "💬 Support", "w"], ["💰 My Balance", "💰 Mon solde", "w"], ["📦 My Orders", "📦 Mes commandes", "w"], ["🎁 Invite & Earn", "🎁 Invitez et gagnez", "w"], ["✅ Submit a top-up", "✅ Envoyer une recharge", "w"], ["📖 How to pay", "📖 Comment payer", "w"], ["➕ Top Up", "➕ Recharger", "f"], ["Choose a menu...", "Choisissez dans le menu...", "w"], ["🟨 Binance", "🟨 Binance", "w"], ["👛 Another wallet", "👛 Autre portefeuille", "w"], ["💳 <b>Top up with USDT</b>", "💳 <b>Recharger avec USDT</b>", "f"], ["🌐 Language", "🌐 Langue", "w"]], "units": ["h", "min"], "warn1": "⚠️ Payez uniquement via Binance Pay (USDT). N'envoyez jamais vers une autre adresse.", "warn2": "⚠️ Envoyez uniquement des USDT, et uniquement aux coordonnées indiquées dans ce message. N'envoyez jamais vers une autre adresse.", "topline": "Rechargez avec {ph} et votre produit est livré automatiquement dès que le paiement est confirmé.", "lset": "✅ Langue changée : Français."}, "en": {"name": "English"}, "names": {"en": "English", "ar": "العربية", "hi": "हिन्दी", "ru": "Русский", "fr": "Français"}};

// ---------- Top-up choice: crypto / bank transfer / credit card (added with the top-up bot) ----------
const TOPUP_BOT = "StripeTOPUPBot"; // username of the dedicated top-up bot, no @
const TP_TEXT = {"tp.title":["Top up choice","Screen title for the top-up choice","text","💰 <b>Top up</b>\n\nChoose how you want to top up:",[]],"tp.crypto":["Crypto button","Button: crypto top-up","button","🪙 Crypto",[]],"tp.bank":["Bank transfer button","Button: bank transfer","button","🏦 Bank transfer",[]],"tp.card":["Credit card button","Button: credit card","button","💳 Credit card",[]],"tp.bank_go":["Bank transfer line","Line shown when the customer picks bank transfer","text","Complete your top-up by bank transfer in the top-up bot:",[]],"tp.card_go":["Credit card line","Line shown when the customer picks credit card","text","Complete your top-up by credit card in the top-up bot:",[]],"tp.open":["Open top-up bot button","Button that opens the top-up bot","button","➡️ Open the top-up bot",[]]};
Object.assign(TEXT_DEFS, TP_TEXT);
const TP_I18N = {
  ar: {"tp.title":"💰 <b>شحن الرصيد</b>\n\nكيف تريد أن تشحن؟","tp.crypto":"🪙 عملات رقمية","tp.bank":"🏦 تحويل بنكي","tp.card":"💳 بطاقة بنكية","tp.bank_go":"أكمل الشحن بالتحويل البنكي في بوت الشحن:","tp.card_go":"أكمل الشحن بالبطاقة البنكية في بوت الشحن:","tp.open":"➡️ افتح بوت الشحن"},
  hi: {"tp.title":"💰 <b>टॉप अप</b>\n\nआप कैसे टॉप अप करना चाहते हैं?","tp.crypto":"🪙 क्रिप्टो","tp.bank":"🏦 बैंक ट्रांसफर","tp.card":"💳 क्रेडिट कार्ड","tp.bank_go":"बैंक ट्रांसफर से टॉप अप टॉप-अप बॉट में पूरा करें:","tp.card_go":"क्रेडिट कार्ड से टॉप अप टॉप-अप बॉट में पूरा करें:","tp.open":"➡️ टॉप-अप बॉट खोलें"},
  ru: {"tp.title":"💰 <b>Пополнение</b>\n\nКак вы хотите пополнить баланс?","tp.crypto":"🪙 Криптовалюта","tp.bank":"🏦 Банковский перевод","tp.card":"💳 Банковская карта","tp.bank_go":"Завершите пополнение банковским переводом в боте пополнения:","tp.card_go":"Завершите пополнение банковской картой в боте пополнения:","tp.open":"➡️ Открыть бот пополнения"},
  fr: {"tp.title":"💰 <b>Recharge</b>\n\nComment voulez-vous recharger ?","tp.crypto":"🪙 Crypto","tp.bank":"🏦 Virement bancaire","tp.card":"💳 Carte bancaire","tp.bank_go":"Finalisez votre recharge par virement bancaire dans le bot de recharge :","tp.card_go":"Finalisez votre recharge par carte bancaire dans le bot de recharge :","tp.open":"➡️ Ouvrir le bot de recharge"}
};
Object.keys(TP_I18N).forEach(function (l) { if (!I18N[l]) return; if (!I18N[l].S) I18N[l].S = {}; Object.assign(I18N[l].S, TP_I18N[l]); });
[["ar","⬅️ رجوع","❌ إلغاء","⬅️ العودة إلى المنتج"],["hi","⬅️ वापस","❌ रद्द करें","⬅️ उत्पाद पर वापस"],["ru","⬅️ Назад","❌ Отмена","⬅️ Назад к товару"],["fr","⬅️ Retour","❌ Annuler","⬅️ Retour au produit"]].forEach(function (x) { if (I18N[x[0]] && I18N[x[0]].S) { I18N[x[0]].S["btn.back"] = x[1]; I18N[x[0]].S["btn.cancel"] = x[2]; I18N[x[0]].S["btn.back_product"] = x[3]; } });

// ---------- Language pack: customer strings that were still English-only (added 2026-12-10) ----------
const XT_TEXT = {"topup.min": ["Top up", "Amount below the minimum top-up", "html", "❌ The minimum top-up is <b>{min} USDT</b>. Type an amount of {min} or more (or /cancel to stop).", ["min"]], "bundle.disc": ["Bundles", "Line shown after a bundle purchase with a discount", "text", "🧺 Bundle discount applied: {pct}% off (-{disc}). Total paid: {total}.", ["pct", "disc", "total"]], "wd.rejected": ["Withdrawals", "Message to the customer when a withdrawal is rejected", "html", "❌ <b>Withdrawal request #{wid} was not approved.</b>\n\nYour balance was not touched.{addr}\n\nIf you think this is a mistake, contact support.", ["wid", "addr"]], "wd.req_addr": ["Withdrawals", "Address line inside the rejected-withdrawal message", "text", "\nAddress on the request: <code>{addr}</code>", ["addr"]], "wd.approved": ["Withdrawals", "Message to the customer when a withdrawal is paid", "html", "✅ <b>Withdrawal approved and paid</b>\n\n{amount} was sent to:\n<code>{addr}</code>\n\nNew balance: <b>{balance}</b>", ["amount", "addr", "balance"]], "ref.unlocked": ["Referrals", "Milestone message when 10 friends joined", "html", "🎉 <b>10 friends joined with your link!</b>\nYou can now buy without the $5 minimum balance.", []], "ref.accepted": ["Referrals", "Message to the referrer when a referral is approved", "html", "🎁 <b>Referral accepted!</b>\nYour approved referrals: <b>{ok}</b> (available: <b>{avail}</b>). Use them with the \"Buy with referrals\" button on any product page.", ["ok", "avail"]], "pack.gone": ["Packs", "Toast when a pack no longer exists", "text", "Pack no longer available", []], "buy.activate": ["Buying", "Toast when the account must be activated first", "text", "Activate your account first", []], "err.busy": ["Errors", "Message when the store is overloaded", "text", "The store is very busy right now. Please try again in a little while.", []]};
Object.assign(TEXT_DEFS, XT_TEXT);
const XT_I18N = {"ar": {"topup.min": "❌ الحد الأدنى للشحن هو <b>{min} USDT</b>. اكتب مبلغًا قدره {min} أو أكثر (أو /cancel للتوقف).", "bundle.disc": "🧺 تم تطبيق خصم الحزمة: {pct}% (-{disc}). المبلغ المدفوع: {total}.", "wd.rejected": "❌ <b>طلب السحب #{wid} لم يُوافق عليه.</b>\n\nلم يُمس رصيدك.{addr}\n\nإذا كنت تعتقد أن هذا خطأ، تواصل مع الدعم.", "wd.req_addr": "\nالعنوان في الطلب: <code>{addr}</code>", "wd.approved": "✅ <b>تمت الموافقة على السحب ودفعه</b>\n\nتم إرسال {amount} إلى:\n<code>{addr}</code>\n\nالرصيد الجديد: <b>{balance}</b>", "ref.unlocked": "🎉 <b>انضم 10 أصدقاء عبر رابطك!</b>\nيمكنك الآن الشراء دون الحد الأدنى البالغ $5.", "ref.accepted": "🎁 <b>تم قبول الإحالة!</b>\nالإحالات المقبولة: <b>{ok}</b> (المتاحة: <b>{avail}</b>). استخدمها عبر زر \"الشراء بالإحالات\" في صفحة أي منتج.", "pack.gone": "الحزمة لم تعد متاحة", "buy.activate": "فعّل حسابك أولاً", "err.busy": "المتجر مشغول جدًا الآن. يرجى المحاولة بعد قليل."}, "hi": {"topup.min": "❌ न्यूनतम टॉप अप <b>{min} USDT</b> है। {min} या उससे अधिक राशि लिखें (या रोकने के लिए /cancel)।", "bundle.disc": "🧺 बंडल छूट लागू: {pct}% (−{disc})। कुल भुगतान: {total}।", "wd.rejected": "❌ <b>निकासी अनुरोध #{wid} स्वीकृत नहीं हुआ।</b>\n\nआपका बैलेंस नहीं बदला गया।{addr}\n\nअगर आपको लगता है कि यह गलती है, तो सपोर्ट से संपर्क करें।", "wd.req_addr": "\nअनुरोध में दिया पता: <code>{addr}</code>", "wd.approved": "✅ <b>निकासी स्वीकृत और भुगतान हो गया</b>\n\n{amount} यहाँ भेजा गया:\n<code>{addr}</code>\n\nनया बैलेंस: <b>{balance}</b>", "ref.unlocked": "🎉 <b>आपके लिंक से 10 दोस्त जुड़ गए!</b>\nअब आप $5 की न्यूनतम सीमा के बिना खरीद सकते हैं।", "ref.accepted": "🎁 <b>रेफ़रल स्वीकृत!</b>\nस्वीकृत रेफ़रल: <b>{ok}</b> (उपलब्ध: <b>{avail}</b>)। किसी भी उत्पाद पेज पर \"रेफ़रल से खरीदें\" बटन से इन्हें इस्तेमाल करें।", "pack.gone": "पैक अब उपलब्ध नहीं है", "buy.activate": "पहले अपना खाता सक्रिय करें", "err.busy": "स्टोर अभी बहुत व्यस्त है। कृपया थोड़ी देर बाद कोशिश करें।"}, "ru": {"topup.min": "❌ Минимальное пополнение — <b>{min} USDT</b>. Введите сумму {min} или больше (или /cancel, чтобы остановиться).", "bundle.disc": "🧺 Применена скидка на набор: {pct}% (−{disc}). Итого оплачено: {total}.", "wd.rejected": "❌ <b>Заявка на вывод #{wid} не одобрена.</b>\n\nВаш баланс не изменён.{addr}\n\nЕсли вы считаете, что это ошибка, напишите в поддержку.", "wd.req_addr": "\nАдрес в заявке: <code>{addr}</code>", "wd.approved": "✅ <b>Вывод одобрен и выплачен</b>\n\n{amount} отправлено на:\n<code>{addr}</code>\n\nНовый баланс: <b>{balance}</b>", "ref.unlocked": "🎉 <b>10 друзей присоединились по вашей ссылке!</b>\nТеперь вы можете покупать без минимального баланса $5.", "ref.accepted": "🎁 <b>Реферал принят!</b>\nОдобренные рефералы: <b>{ok}</b> (доступно: <b>{avail}</b>). Используйте их кнопкой «Купить за рефералы» на странице любого товара.", "pack.gone": "Набор больше недоступен", "buy.activate": "Сначала активируйте аккаунт", "err.busy": "Магазин сейчас очень загружен. Попробуйте, пожалуйста, чуть позже."}, "fr": {"topup.min": "❌ Le rechargement minimum est de <b>{min} USDT</b>. Saisissez un montant de {min} ou plus (ou /cancel pour arrêter).", "bundle.disc": "🧺 Remise pack appliquée : {pct}% (−{disc}). Total payé : {total}.", "wd.rejected": "❌ <b>La demande de retrait #{wid} n'a pas été approuvée.</b>\n\nVotre solde n'a pas été touché.{addr}\n\nSi vous pensez qu'il s'agit d'une erreur, contactez le support.", "wd.req_addr": "\nAdresse indiquée sur la demande : <code>{addr}</code>", "wd.approved": "✅ <b>Retrait approuvé et payé</b>\n\n{amount} a été envoyé à :\n<code>{addr}</code>\n\nNouveau solde : <b>{balance}</b>", "ref.unlocked": "🎉 <b>10 amis ont rejoint avec votre lien !</b>\nVous pouvez maintenant acheter sans le minimum de $5.", "ref.accepted": "🎁 <b>Parrainage accepté !</b>\nParrainages approuvés : <b>{ok}</b> (disponibles : <b>{avail}</b>). Utilisez-les avec le bouton « Acheter avec parrainages » sur la page d'un produit.", "pack.gone": "Pack plus disponible", "buy.activate": "Activez d'abord votre compte", "err.busy": "La boutique est très occupée en ce moment. Réessayez dans un instant."}};
Object.keys(XT_I18N).forEach(function (l) { if (!I18N[l]) return; if (!I18N[l].S) I18N[l].S = {}; Object.assign(I18N[l].S, XT_I18N[l]); });
// ---------- Complete 5-language audit patch (Stats, Gift Box, Top-up Crypto, Bundles, Coupons, Restock, Toasts) ----------
const AUDIT_S = {
  ar: { "menu.stats": "📊 إحصائيات المتجر" },
  hi: { "menu.stats": "📊 स्टोर आँकड़े" },
  ru: { "menu.stats": "📊 Статистика" },
  fr: { "menu.stats": "📊 Statistiques" }
};
const AUDIT_L = {
  ar: [
    ["🎁 Gift Box", "🎁 صندوق الهدية", "w"],
    ["Gemini Activation", "تفعيل Gemini", "w"],
    ["💳 <b>Top up with Crypto</b>", "💳 <b>الشحن بالعملات الرقمية</b>", "f"],
    ["📊 <b>Store Stats</b>", "📊 <b>إحصائيات المتجر</b>", "f"],
    ["No stats yet.", "لا توجد إحصائيات بعد.", "f"],
    ["🛒 Total sold:", "🛒 إجمالي المبيعات:", "f"],
    ["👥 Users:", "👥 المستخدمون:", "f"],
    ["⭐ Rating:", "⭐ التقييم:", "f"],
    ["No ratings yet", "لا توجد تقييمات بعد", "f"],
    ["📦 Manual orders:", "📦 الطلبات اليدوية:", "f"],
    ["✅ Delivered orders:", "✅ الطلبات المُسلّمة:", "f"],
    ["⏳ Pending orders:", "⏳ الطلبات قيد الانتظار:", "f"],
    ["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 خبر سار! <b>{a}</b> متوفر الآن في المخزون.", "w"],
    ["🛍 Open product", "🛍 عرض المنتج", "w"],
    ["🔔 Notify me when back in stock", "🔔 أبلغني عند التوفر", "w"],
    ["🔔 We'll message you when it's back.", "🔔 سنراسلك فور توفر المنتج مجدداً.", "w"],
    ["🏷 Have a coupon?", "🏷 لديك كوبون خصم؟", "w"],
    ["🏷 Discount applied: {n}% off.", "🏷 تم تطبيق الخصم: {n}%.", "f"],
    ["✅ Pay {a}", "✅ ادفع {a}", "w"],
    ["🛍 Choose second product", "🛍 اختر المنتج الثاني", "w"],
    ["🗑 Clear bundle", "🗑 تفريغ الحزمة", "w"],
    ["Bundle cleared", "تم تفريغ الحزمة", "w"],
    ["Cancelled", "تم الإلغاء", "w"],
    ["The store is under maintenance. We'll be back soon.", "المتجر تحت الصيانة حالياً. سنعود قريباً.", "w"]
  ],
  hi: [
    ["🎁 Gift Box", "🎁 गिफ्ट बॉक्स", "w"],
    ["Gemini Activation", "Gemini एक्टिवेशन", "w"],
    ["💳 <b>Top up with Crypto</b>", "💳 <b>क्रिप्टो से टॉप अप</b>", "f"],
    ["📊 <b>Store Stats</b>", "📊 <b>स्टोर आँकड़े</b>", "f"],
    ["No stats yet.", "अभी कोई आँकड़े नहीं हैं।", "f"],
    ["🛒 Total sold:", "🛒 कुल बिक्री:", "f"],
    ["👥 Users:", "👥 उपयोगकर्ता:", "f"],
    ["⭐ Rating:", "⭐ रेटिंग:", "f"],
    ["No ratings yet", "अभी कोई रेटिंग नहीं", "f"],
    ["📦 Manual orders:", "📦 मैनुअल ऑर्डर:", "f"],
    ["✅ Delivered orders:", "✅ डिलीवर ऑर्डर:", "f"],
    ["⏳ Pending orders:", "⏳ लंबित ऑर्डर:", "f"],
    ["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 खुशखबरी! <b>{a}</b> फिर से स्टॉक में आ गया है।", "w"],
    ["🛍 Open product", "🛍 उत्पाद देखें", "w"],
    ["🔔 Notify me when back in stock", "🔔 स्टॉक आने पर सूचित करें", "w"],
    ["🔔 We'll message you when it's back.", "🔔 स्टॉक आते ही हम आपको संदेश भेजेंगे।", "w"],
    ["🏷 Have a coupon?", "🏷 कूपन कोड है?", "w"],
    ["🏷 Discount applied: {n}% off.", "🏷 छूट लागू: {n}% की बचत।", "f"],
    ["✅ Pay {a}", "✅ भुगतान करें {a}", "w"],
    ["🛍 Choose second product", "🛍 दूसरा उत्पाद चुनें", "w"],
    ["🗑 Clear bundle", "🗑 बंडल साफ़ करें", "w"],
    ["Bundle cleared", "बंडल साफ़ किया गया", "w"],
    ["Cancelled", "रद्द किया गया", "w"],
    ["The store is under maintenance. We'll be back soon.", "स्टोर अभी मेंटेनेंस में है। हम जल्द लौटेंगे।", "w"]
  ],
  ru: [
    ["🎁 Gift Box", "🎁 Подарочный бокс", "w"],
    ["Gemini Activation", "Активация Gemini", "w"],
    ["💳 <b>Top up with Crypto</b>", "💳 <b>Пополнение криптовалютой</b>", "f"],
    ["📊 <b>Store Stats</b>", "📊 <b>Статистика магазина</b>", "f"],
    ["No stats yet.", "Статистики пока нет.", "f"],
    ["🛒 Total sold:", "🛒 Всего продано:", "f"],
    ["👥 Users:", "👥 Пользователи:", "f"],
    ["⭐ Rating:", "⭐ Рейтинг:", "f"],
    ["No ratings yet", "Оценок пока нет", "f"],
    ["📦 Manual orders:", "📦 Ручные заказы:", "f"],
    ["✅ Delivered orders:", "✅ Доставлено заказов:", "f"],
    ["⏳ Pending orders:", "⏳ Заказы в ожидании:", "f"],
    ["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 Хорошие новости! <b>{a}</b> снова в наличии.", "w"],
    ["🛍 Open product", "🛍 Открыть товар", "w"],
    ["🔔 Notify me when back in stock", "🔔 Уведомить о поступлении", "w"],
    ["🔔 We'll message you when it's back.", "🔔 Мы напишем вам, когда товар появится.", "w"],
    ["🏷 Have a coupon?", "🏷 Есть купон?", "w"],
    ["🏷 Discount applied: {n}% off.", "🏷 Скидка применена: -{n}%.", "f"],
    ["✅ Pay {a}", "✅ Оплатить {a}", "w"],
    ["🛍 Choose second product", "🛍 Выбрать второй товар", "w"],
    ["🗑 Clear bundle", "🗑 Очистить набор", "w"],
    ["Bundle cleared", "Набор очищен", "w"],
    ["Cancelled", "Отменено", "w"],
    ["The store is under maintenance. We'll be back soon.", "Магазин на техническом обслуживании. Скоро вернёмся.", "w"]
  ],
  fr: [
    ["🎁 Gift Box", "🎁 Boîte Cadeau", "w"],
    ["Gemini Activation", "Activation Gemini", "w"],
    ["💳 <b>Top up with Crypto</b>", "💳 <b>Recharger en Crypto</b>", "f"],
    ["📊 <b>Store Stats</b>", "📊 <b>Statistiques de la boutique</b>", "f"],
    ["No stats yet.", "Aucune statistique pour le moment.", "f"],
    ["🛒 Total sold:", "🛒 Total vendu :", "f"],
    ["👥 Users:", "👥 Utilisateurs :", "f"],
    ["⭐ Rating:", "⭐ Note :", "f"],
    ["No ratings yet", "Aucune note pour l'instant", "f"],
    ["📦 Manual orders:", "📦 Commandes manuelles :", "f"],
    ["✅ Delivered orders:", "✅ Commandes livrées :", "f"],
    ["⏳ Pending orders:", "⏳ Commandes en attente :", "f"],
    ["🔔 Good news! <b>{a}</b> is back in stock.", "🔔 Bonne nouvelle ! <b>{a}</b> est de nouveau en stock.", "w"],
    ["🛍 Open product", "🛍 Voir le produit", "w"],
    ["🔔 Notify me when back in stock", "🔔 Me prévenir du retour en stock", "w"],
    ["🔔 We'll message you when it's back.", "🔔 Nous vous préviendrons dès son retour.", "w"],
    ["🏷 Have a coupon?", "🏷 Vous avez un code promo ?", "w"],
    ["🏷 Discount applied: {n}% off.", "🏷 Remise appliquée : -{n}%.", "f"],
    ["✅ Pay {a}", "✅ Payer {a}", "w"],
    ["🛍 Choose second product", "🛍 Choisir le 2e produit", "w"],
    ["🗑 Clear bundle", "🗑 Vider le pack", "w"],
    ["Bundle cleared", "Pack vidé", "w"],
    ["Cancelled", "Annulé", "w"],
    ["The store is under maintenance. We'll be back soon.", "La boutique est en maintenance. Nous revenons bientôt.", "w"]
  ]
};
Object.keys(AUDIT_S).forEach(function (l) { if (I18N[l] && I18N[l].S) Object.assign(I18N[l].S, AUDIT_S[l]); });
const BUY_TOAST_L = {
  ar: [
    ["Product no longer available", "المنتج لم يعد متوفراً", "w"],
    ["Out of stock", "نفد المخزون", "w"],
    ["Purchases unlock at $5", "يُفتح الشراء عند رصيد $5", "w"],
    ["Insufficient balance", "الرصيد غير كافٍ", "w"],
    ["Success ✅", "تم بنجاح ✅", "w"],
    ["Order received ✅", "تم استلام الطلب ✅", "w"]
  ],
  fr: [
    ["Product no longer available", "Produit plus disponible", "w"],
    ["Out of stock", "Rupture de stock", "w"],
    ["Purchases unlock at $5", "Achats débloqués à 5$", "w"],
    ["Insufficient balance", "Solde insuffisant", "w"],
    ["Success ✅", "Succès ✅", "w"],
    ["Order received ✅", "Commande reçue ✅", "w"]
  ],
  ru: [
    ["Product no longer available", "Товар больше недоступен", "w"],
    ["Out of stock", "Нет в наличии", "w"],
    ["Purchases unlock at $5", "Покупки открываются от $5", "w"],
    ["Insufficient balance", "Недостаточно средств", "w"],
    ["Success ✅", "Успешно ✅", "w"],
    ["Order received ✅", "Заказ принят ✅", "w"]
  ],
  hi: [
    ["Product no longer available", "उत्पाद अब उपलब्ध नहीं है", "w"],
    ["Out of stock", "स्टॉक समाप्त", "w"],
    ["Purchases unlock at $5", "$5 बैलेंस पर खरीदारी खुलती है", "w"],
    ["Insufficient balance", "बैलेंस अपर्याप्त है", "w"],
    ["Success ✅", "सफल ✅", "w"],
    ["Order received ✅", "ऑर्डर प्राप्त हुआ ✅", "w"]
  ]
};
Object.keys(BUY_TOAST_L).forEach(function (l) { if (I18N[l] && Array.isArray(I18N[l].L)) BUY_TOAST_L[l].forEach(function (r) { I18N[l].L.push(r); }); });
Object.keys(AUDIT_L).forEach(function (l) { if (I18N[l] && Array.isArray(I18N[l].L)) AUDIT_L[l].forEach(function (r) { I18N[l].L.push(r); }); });
function topupBotName() { return String(TOPUP_BOT || "").replace(/^@/, "").trim(); }
async function tpAllowed(kv, which) {
  const c = await getConfig(kv);
  return which === "bank" ? c.tp_bank_on !== false : c.tp_card_on !== false;
}
async function tpFlagCommand(kv, text) {
  const which = (text === "/bankon" || text === "/bankoff") ? "bank" : (text === "/cardon" || text === "/cardoff") ? "card" : "";
  if (!which) return null;
  const on = (text === "/bankon" || text === "/cardon");
  const c = await getConfig(kv);
  if (which === "bank") c.tp_bank_on = on; else c.tp_card_on = on;
  await kv.put("config", JSON.stringify(c));
  const otherOn = which === "bank" ? (c.tp_card_on !== false) : (c.tp_bank_on !== false);
  return (which === "bank" ? "Bank transfer" : "Card") + " is now " + (on ? "ON" : "OFF") + " in the Top-up menu." + (on ? "" : (otherOn ? "" : " Only Crypto shows now."));
}
async function sendTopupChoice(kv, chatId, mid, rkm) {
  // Always open Crypto addresses/networks directly (Bank & Card appear below them when enabled!)
  return sendTopupInfo(kv, chatId, mid, rkm);
}
async function sendTopupBotLink(chatId, which) {
  const bot = topupBotName();
  if (!bot) return sendTopupInfo(DEADKV, chatId, 0);
  const isBank = which === "bank";
  const link = "https://t.me/" + bot + "?start=" + (isBank ? "bank" : "card");
  return send(chatId, tx(isBank ? "tp.bank_go" : "tp.card_go"), { reply_markup: { inline_keyboard: [[{ text: tx("tp.open"), url: link }]] } });
}
const LANG_CODES = ["en", "ar", "hi", "ru", "fr"];
const LANG_NAMES = { en: "English", ar: "العربية", hi: "हिन्दी", ru: "Русский", fr: "Français" };
const LANG_SET_EN = "✅ Language changed to English.";
const KB_LANG = "🌐 Language";
const KB_PACKS = "🎁 Packs";
const LANGC = new Map(); const TXREG = new Map(); const CBL = new Map();
let I18N_READY = false; let I18N_REV = null;
function i18nBuild() {
  if (I18N_READY) return; I18N_READY = true;
  LANG_CODES.forEach(function (l) {
    const d = I18N[l]; if (!d || !d.L) return;
    d.rx = d.L.map(function (e) {
      const names = []; const src = e[0].replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)\}/g, function (m, k) { names.push(k); return "([\\s\\S]*?)"; });
      return { re: new RegExp(e[2] === "w" ? "^" + src + "$" : src, e[2] === "w" ? "" : "g"), names: names, tr: e[1], w: e[2] === "w", en: e[0] };
    });
  });
  // reverse map: translated button label -> English (for reply-keyboard routing)
  I18N_REV = new Map(); I18N_TOP = [];
  ["ar", "hi", "ru", "fr"].forEach(function (l) {
    const d = I18N[l];
    d.rx.forEach(function (x) { if (x.w && !x.names.length) I18N_REV.set(nrm(x.tr), x.en); });
    Object.keys(d.S).forEach(function (k) { if ((k.indexOf("menu.") === 0 || k.indexOf("btn.") === 0) && TEXT_DEFS[k] && !/\{/.test(d.S[k]) && !/\{/.test(TEXT_DEFS[k][3])) I18N_REV.set(nrm(d.S[k]), TEXT_DEFS[k][3]); });
    I18N_TOP.push(nrm(d.S["menu.topup"]));
  });
}
let I18N_TOP = [];
function unTr(text) {
  try {
    i18nBuild(); const t = nrm(text);
    if (I18N_REV.has(t)) return I18N_REV.get(t);
    for (const p of I18N_TOP) { if (p && t.indexOf(p) === 0) return "\u2795 Top Up" + t.slice(p.length); }
  } catch (e) { }
  return text;
}
function trVar(lang, v) { const h = TXREG.get(v); if (h) { const r = trRender(lang, h.k, h.v); if (r !== null) return r; } return v; }
function trRender(lang, key, vars) {
  const d = I18N[lang]; if (!d) return null;
  let k2 = key;
  if (key === "topup.ask_ref" || key === "topup.short_ref") {
    const crypto = PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx;
    if (crypto && PM.binance) k2 = key + ".b"; else if (crypto) k2 = key + ".c";
  }
  let t = (TXO_L && TXO_L[lang] && typeof TXO_L[lang][key] === "string" && TXO_L[lang][key].trim()) ? TXO_L[lang][key] : d.S[k2];
  if (typeof t !== "string") return null;
  vars = vars || {};
  return t.replace(/\{([a-zA-Z_]+)\}/g, function (m, k) {
    if (key === "welcome" && k === "topline") {
      const nM = (PM.binance ? 1 : 0) + (PM.bep20 ? 1 : 0) + (PM.solana ? 1 : 0) + (PM.btc ? 1 : 0) + (PM.eth ? 1 : 0) + (PM.trx ? 1 : 0);
      if (nM === 0) return ""; const ph = payPhrase(lang);
      return d.topline.replace("{ph}", ph && ph !== "Binance Pay" ? ph : "Binance (USDT)") + "\n";
    }
    if (key === "topup.info" && k === "warn") return (PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx) ? d.warn2 : d.warn1;
    if (vars[k] === undefined) return m;
    return trVar(lang, String(vars[k]));
  });
}
function trText(text, lang) {
  if (typeof text !== "string" || !text || !lang || lang === "en") return text;
  const d = I18N[lang]; if (!d) return text;
  i18nBuild();
  const hit = TXREG.get(text);
  if (hit) { const r = trRender(lang, hit.k, hit.v); if (r !== null) return r; }
  let out = text, changed = false;
  for (const x of d.rx) { if (x.w) { const m = x.re.exec(out); if (m) { return x.tr.replace(/\{(\w+)\}/g, function (mm, k) { const i = x.names.indexOf(k); return i >= 0 ? trVar(lang, m[i + 1]) : mm; }); } } }
  TXREG.forEach(function (h, en) {
    if (en.length >= 18 && out.indexOf(en) >= 0) { const r = trRender(lang, h.k, h.v); if (r !== null) { out = out.split(en).join(r); changed = true; } }
  });
  for (const x of d.rx) {
    if (x.w) continue;
    x.re.lastIndex = 0;
    out = out.replace(x.re, function () { const m = arguments; changed = true; return x.tr.replace(/\{(\w+)\}/g, function (mm, k) { const i = x.names.indexOf(k); return i >= 0 ? m[i + 1] : mm; }); });
  }
  if (changed && /(⏳|\n⏳)/.test(out) && d.units) {
    out = out.replace(/(\d+) h(?: (\d+) min)?\.\s*$/, function (m, h, mi) { return h + " " + d.units[0] + (mi ? " " + mi + " " + d.units[1] : "") + "."; }).replace(/(\d+) minutes?\.\s*$/, function (m, n) { return n + " " + d.units[1] + "."; });
  }
  return out;
}
function trMarkup(mk, lang) {
  if (!mk || lang === "en") return mk;
  const walk = function (o) {
    if (Array.isArray(o)) return o.map(walk);
    if (o && typeof o === "object") { const r = {}; for (const k of Object.keys(o)) { if ((k === "text" || k === "input_field_placeholder") && typeof o[k] === "string") r[k] = trText(o[k], lang); else r[k] = walk(o[k]); } return r; }
    return o;
  };
  return walk(mk);
}
async function langOf(id) {
  try {
    const n = Number(id); if (!(n > 0)) return "en";
    const k = String(n); const c = LANGC.get(k);
    if (c && Date.now() - c.t < 120000) return c.l;
    if (!DEADKV) return "en";
    const ui = pj(await DEADKV.get("uinfo:" + k), null);
    const l = ui && ui.l && I18N[ui.l] ? ui.l : "en";
    if (LANGC.size > 5000) LANGC.clear();
    LANGC.set(k, { l: l, has: !!(ui && ui.l), t: Date.now() });
    return l;
  } catch (e) { return "en"; }
}
async function prefetchLangs(kv, ids) {
  try {
    if (typeof kv.__mget !== "function") return;
    const need = ids.map(String).filter(function (u) { const c = LANGC.get(u); return !(c && Date.now() - c.t < 120000); });
    if (!need.length) return;
    const mm = await kv.__mget(need.map(function (u) { return "uinfo:" + u; }));
    need.forEach(function (u) { const ui = pj(mm["uinfo:" + u], null); LANGC.set(u, { l: ui && ui.l && I18N[ui.l] ? ui.l : "en", has: !!(ui && ui.l), t: Date.now() }); });
  } catch (e) { }
}
async function i18nPayload(method, payload) {
  try {
    if (!payload) return payload;
    if (method === "sendMessage" || method === "editMessageText" || method === "sendPhoto" || method === "sendDocument") {
      const l = await langOf(payload.chat_id); if (l === "en") return payload;
      const p = Object.assign({}, payload);
      if (typeof p.text === "string") p.text = trText(p.text, l);
      if (typeof p.caption === "string") p.caption = trText(p.caption, l);
      if (p.reply_markup) p.reply_markup = trMarkup(p.reply_markup, l);
      return p;
    }
    if (method === "answerCallbackQuery") {
      const l = CBL.get(String(payload.callback_query_id)) || "en"; if (l === "en" || !payload.text) return payload;
      return Object.assign({}, payload, { text: trText(payload.text, l) });
    }
  } catch (e) { }
  return payload;
}
function langPickerText() { return "🌐 <b>Choose your language · اختر لغتك</b>"; }
function langPickerKb() { return kb([[btn("🇬🇧 English", "lang:en", "")], [btn("🇪🇬 العربية", "lang:ar", "")], [btn("🇮🇳 हिन्दी", "lang:hi", "")], [btn("🇷🇺 Русский", "lang:ru", "")], [btn("🇫🇷 Français", "lang:fr", "")], [btn(tx("btn.back"), "menu")]]); }
function sendLangPicker(chatId) { return tg("sendMessage", { chat_id: chatId, text: langPickerText(), parse_mode: "HTML", reply_markup: langPickerKb() }); }
async function setLang(kv, uid, l) {
  const k = "uinfo:" + uid; const cur = (await jget(kv, k, null)) || { fn: "", ln: "", un: "", first: Date.now() };
  const prev = { l: cur.l || "", nu: !!cur.nu };
  cur.l = l; delete cur.nu;
  await kv.put(k, JSON.stringify(cur));
  LANGC.set(String(uid), { l: l, has: true, t: Date.now() });
  return prev;
}
async function markNewUser(kv, uid) {
  try { const k = "uinfo:" + uid; const cur = (await jget(kv, k, null)) || { fn: "", ln: "", un: "", first: Date.now() }; if (!cur.l && !cur.nu) { cur.nu = 1; await kv.put(k, JSON.stringify(cur)); } } catch (e) { }
}

const BC_PAGE = 5;
function inSendWindow(d) {
  const day = d.getUTCDay();
  const h = d.getUTCHours();
  if (day === 0 || day === 6) return h >= 14 && h < 23;
  return h >= 2 && h < 23;
}
function nextWindowOpen(now) {
  const d = new Date(now.getTime());
  for (let i = 0; i < 8; i++) {
    const day = d.getUTCDay();
    const startH = (day === 0 || day === 6) ? 14 : 2;
    const open = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), startH, 0, 0));
    if (open.getTime() > now.getTime()) return open;
    d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCHours(0, 0, 0, 0);
  }
  return d;
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function fmtWhen(d) {
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return DAYS[d.getUTCDay()] + " " + hh + ":" + mm + " GMT";
}
// Sends at most 40 users per invocation (platform request budget); the rest continues automatically.
async function processBroadcasts(kv) {
  if (!inSendWindow(new Date())) return { sent: 0, waiting: true };
  let job = await jget(kv, "bcjob", null);
  if (!job) {
    const q = await jget(kv, "bcqueue", []);
    if (!q.length) return { sent: 0, waiting: false };
    job = { text: q[0], cursor: 0 };
    await kv.put("bcqueue", JSON.stringify(q.slice(1)));
    await kv.put("bcjob", JSON.stringify(job));
  }
  const users = await getUsers(kv);
  const uniq = [];
  const seen = {};
  for (const u of users) { const s = String(u); if (!seen[s]) { seen[s] = 1; uniq.push(s); } }
  const chunk = uniq.slice(job.cursor, job.cursor + 40);
  let sent = 0;
  const bset = await bannedSet(kv);
  for (const u of chunk) {
    if (bset.has(String(u))) continue;
    try { const r = await send(u, job.text, { _nt: 1 }); if (r && r.ok) sent++; } catch (e) { }
  }
  job.cursor += chunk.length;
  if (job.cursor >= uniq.length) {
    await kv.delete("bcjob");
    await logEvent(kv, "Broadcast delivered to " + job.cursor + " users");
    const admin = await getAdmin(kv);
    if (admin) await send(admin, "✅ Broadcast delivered to " + job.cursor + " users.");
    return { sent: sent, done: true, total: job.cursor };
  }
  await kv.put("bcjob", JSON.stringify(job));
  return { sent: sent, done: false, remaining: uniq.length - job.cursor };
}
async function claimTopup(db, kv, tid) {
  const key = "topup:" + tid;
  if (db && typeof db.prepare === "function") {
    try {
      const r = await db.prepare("UPDATE kv SET value = json_set(value, '$.status', 'processing') WHERE key = ? AND json_extract(value, '$.status') = 'pending'").bind(key).run();
      return !!(r && r.meta && r.meta.changes === 1);
    } catch (e) { return false; }
  }
  const t = await jget(kv, key, null);
  if (!t || t.status !== "pending") return false;
  t.status = "processing";
  await kv.put(key, JSON.stringify(t));
  return true;
}
function aaCfg(cfg) {
  const a = (cfg && cfg.aa) || {};
  let ds = (a.delay_sec != null && isFinite(a.delay_sec)) ? Math.round(a.delay_sec) : ((a.delay_min != null && isFinite(a.delay_min)) ? Math.round(a.delay_min) : 60);
  return { on: a.on === false ? false : true, max_cents: (a.max_cents != null && isFinite(a.max_cents)) ? Math.round(a.max_cents) : 499, delay_sec: Math.max(10, Math.min(3600, ds)), on_since: (a.on_since != null && isFinite(a.on_since)) ? Math.round(a.on_since) : 0 };
}
async function autoApproveTopups(kv, db) {
  const aa = aaCfg(await getConfig(kv));
  if (!aa.on || !aa.on_since) return;
  const cutoff = Date.now() - aa.delay_sec * 1000;
  const tl = await kv.list({ prefix: "topup:" });
  if (!tl.keys.length) return;
  const pre = typeof kv.__mget === "function" ? await kv.__mget(tl.keys.map(function (k) { return k.name; })) : null;
  let done = 0;
  for (const k of tl.keys) {
    const t = pre ? pj(pre[k.name], null) : await jget(kv, k.name, null);
    if (!t || t.status !== "pending" || !t.ts || t.ts > cutoff || t.ts < aa.on_since || t.dup) continue;
    if (!(t.amount_cents <= aa.max_cents)) continue;
    const bal = await getBal(kv, t.uid);
    if (bal + t.amount_cents > aa.max_cents) continue;
    if (!(await claimTopup(db, kv, k.name.slice(6)))) continue;
    t.status = "approved"; t.auto = true;
    const nb = bal + t.amount_cents;
    await kv.put("bal:" + t.uid, String(nb));
    if (t.amount_cents >= REF_TOP_MIN_CENTS) { try { await kv.put("reftop:" + t.uid, "1"); } catch (e) { } }
    await kv.put("topup:" + k.name.slice(6), JSON.stringify(t));
    await logEvent(kv, "Top-up #" + k.name.slice(6) + " auto-approved: " + usd(t.amount_cents) + (nlOf(t) ? " via " + nlOf(t) : "") + " for " + t.uid);
    await send(t.uid, tx("topup.confirmed", { amount: usd(t.amount_cents), balance: usd(nb), method: esc(nlOf(t) || "-") }), { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) });
    if (++done >= 10) break;
  }
}
async function maybeAutoApprove(kv) {
  try {
    const last = parseInt((await kv.get("aa:last")) || "0", 10);
    if (Date.now() - last < 30000) return;
    await kv.put("aa:last", String(Date.now()));
    await autoApproveTopups(kv, null);
  } catch (e) { }
}
// ---------- One-shot top-up campaign: per-language text plus a top-up button ----------
const CAMP_ARMED = true;
const CAMP_ID = "topup-double-20261209";
const CAMP_SKIP = ["1050592914"];
const CAMP_TEXTS = {"ar": "عرض خاص 🎁 اشحن رصيدك واحصل على الضعف\n\nأول شحن لك بقيمة 5$ أو أكثر نضاعفه لك، والمكافأة تصل إلى 25$.\n\nلماذا تشحن:\n• تشتري فورًا دون انتظار الموافقة\n• رصيد أكبر يعني عروضًا أكثر\n• التحقق من الشحن سريع\n\nوبعد أن تشتري بالمكافأة، يمكنك سحب الرصيد المتبقي لديك.\n\nكيف: من قائمة البوت اختر شحن الرصيد، وحوّل إلى المحفظة التي ستظهر لك، ثم أرسل الـ TxID.\n\nالعرض ساري لمدة 24 ساعة 💙", "en": "Special offer 🎁 Top up and get double\n\nYour first top-up of $5 or more gets doubled, and the bonus goes up to $25.\n\nWhy top up:\n• Buy instantly, no waiting for approval\n• A bigger balance means more offers\n• Top-up verification is fast\n\nAnd after you buy with the bonus, you can withdraw the balance you have left.\n\nHow: from the bot menu choose Top up, transfer to the wallet it shows you, and send the TxID.\n\nThe offer is valid for 24 hours 💙", "hi": "खास ऑफर 🎁 टॉप अप करें और दुगना पाएं\n\nआपका पहला 5$ या उससे ज़्यादा का टॉप अप दुगना हो जाएगा, और बोनस 25$ तक जाता है।\n\nक्यों टॉप अप करें:\n• सीधे खरीदें, मंज़ूरी का इंतज़ार नहीं\n• ज़्यादा बैलेंस यानी ज़्यादा ऑफर\n• टॉप अप की जाँच तेज़ है\n\nऔर बोनस से खरीदने के बाद, आप अपना बचा हुआ बैलेंस निकाल सकते हैं।\n\nकैसे: बॉट मेन्यू से टॉप अप चुनें, जो वॉलेट दिखे उस पर ट्रांसफर करें, और TxID भेजें।\n\nऑफर 24 घंटे तक मान्य है 💙", "ru": "Специальное предложение 🎁 Пополните баланс и получите вдвое\n\nВаше первое пополнение от 5$ удваивается, бонус — до 25$.\n\nЗачем пополнять:\n• Покупка сразу, без ожидания подтверждения\n• Больше баланс — больше предложений\n• Проверка пополнения проходит быстро\n\nА после покупки с бонусом вы можете вывести остаток баланса.\n\nКак: в меню бота выберите Пополнить, переведите на показанный кошелёк и отправьте TxID.\n\nПредложение действует 24 часа 💙", "fr": "Offre spéciale 🎁 Rechargez et recevez le double\n\nVotre premier rechargement de 5$ ou plus est doublé, et le bonus monte jusqu'à 25$.\n\nPourquoi recharger :\n• Achetez tout de suite, sans attendre l'approbation\n• Un solde plus élevé, plus d'offres\n• La vérification du rechargement est rapide\n\nEt après avoir acheté avec le bonus, vous pouvez retirer le solde qui vous reste.\n\nComment : depuis le menu du bot, choisissez Recharger, transférez vers le portefeuille affiché, puis envoyez le TxID.\n\nL'offre est valable 24 heures 💙"};
const CAMP_BTNS = {"ar": "➕ شحن الرصيد", "en": "➕ Top up", "hi": "➕ टॉप अप", "ru": "➕ Пополнить", "fr": "➕ Recharger"};
async function runCampaign(kv) {
  if (!CAMP_ARMED) return;
  let c = await jget(kv, "campaign", null);
  if (!c || c.id !== CAMP_ID) { c = { id: CAMP_ID, cursor: 0, sent: 0, failed: 0, skipped: 0, started: Date.now(), done: false }; await kv.put("campaign", JSON.stringify(c)); }
  if (c.done) return;
  const users = await getUsers(kv);
  const bset = await bannedSet(kv);
  const skip = {}; CAMP_SKIP.forEach(function (x) { skip[String(x)] = 1; });
  const chunk = users.slice(c.cursor, c.cursor + 40);
  if (!chunk.length) { c.done = true; await kv.put("campaign", JSON.stringify(c)); return; }
  try { await prefetchLangs(kv, chunk); } catch (e) { }
  for (const u of chunk) {
    if (bset.has(String(u)) || skip[String(u)]) { c.skipped++; continue; }
    try {
      const lg = await langOf(u);
      const txt = CAMP_TEXTS[lg] || CAMP_TEXTS.en;
      const lbl = CAMP_BTNS[lg] || CAMP_BTNS.en;
      const r = await send(u, txt, { _nt: 1, reply_markup: kb([[btn(lbl, "topup")]]) });
      if (r && r.ok) c.sent++; else c.failed++;
    } catch (e) { c.failed++; }
    await new Promise(function (res) { setTimeout(res, 40); });
  }
  c.cursor += chunk.length;
  if (c.cursor >= users.length) c.done = true;
  await kv.put("campaign", JSON.stringify(c));
  if (c.done) {
    await logEvent(kv, "Top-up campaign finished: " + c.sent + " sent, " + c.failed + " failed, " + c.skipped + " skipped of " + users.length + ".");
    const admin = await getAdmin(kv);
    if (admin) await send(admin, "\ud83d\udce3 <b>Top-up campaign finished</b>\n\nSent: <b>" + c.sent + "</b>\nFailed: " + c.failed + "\nSkipped (banned or excluded): " + c.skipped + "\nUsers in list: " + users.length);
  }
}
async function runAutoFollowup(kv) {
  try {
    const cfg = await getConfig(kv);
    const fu = cfg.fu || {};
    if (!fu.on) return;
    const waitMs = Math.max(1, Number(fu.hours) || 24) * 3600000;
    const pct = Math.max(0, Math.min(90, Number(fu.pct) || 10));
    const cutoff = Date.now() - waitMs;
    const users = await getUsers(kv);
    const bset = await bannedSet(kv);
    let sent = 0;
    const codeName = pct > 0 ? ("BACK" + pct) : "";
    if (codeName && !(await kv.get("cpn:" + codeName))) {
      await kv.put("cpn:" + codeName, JSON.stringify({ code: codeName, pct: pct, max: 0, used: 0, exp: 0, at: Date.now() }));
      const cl = await jget(kv, "cpns", []);
      if (cl.indexOf(codeName) < 0) { cl.push(codeName); await kv.put("cpns", JSON.stringify(cl)); }
    }
    const msgs = {
      ar: "👋 مرحباً! لاحظنا أنك لم تكمل أول طلب لك بعد." + (codeName ? "\n🎁 هدية خاصة لك: استخدم الكوبون <code>" + codeName + "</code> للحصول على خصم <b>" + pct + "%</b>!" : "") + "\n\nتصفح العروض الحصرية الآن 👇",
      en: "👋 Hey! We noticed you haven't tried your first order yet." + (codeName ? "\n🎁 Special gift for you: use coupon <code>" + codeName + "</code> for <b>" + pct + "% OFF</b>!" : "") + "\n\nBrowse our latest deals now 👇",
      fr: "👋 Bonjour ! Vous n'avez pas encore passé votre première commande." + (codeName ? "\n🎁 Cadeau spécial : utilisez le code <code>" + codeName + "</code> pour <b>-" + pct + "%</b> !" : "") + "\n\nDécouvrez nos offres maintenant 👇",
      ru: "👋 Привет! Вы еще не оформили первый заказ." + (codeName ? "\n🎁 Специальный подарок: купон <code>" + codeName + "</code> на скидку <b>" + pct + "%</b>!" : "") + "\n\nПосмотрите наши предложения 👇",
      hi: "👋 नमस्ते! आपने अभी तक अपना पहला ऑर्डर नहीं किया है।" + (codeName ? "\n🎁 खास तोहफा: कूपन <code>" + codeName + "</code> से <b>" + pct + "% छूट</b> पाएं!" : "") + "\n\nऑफर अभी देखें 👇"
    };
    for (let i = 0; i < users.length && sent < 5; i++) {
      const u = String(users[i]);
      if (bset.has(u)) continue;
      if (await kv.get("fudone:" + u)) continue;
      const ui = await jget(kv, "uinfo:" + u, null);
      if (!ui || !ui.first || ui.first > cutoff) continue;
      const bal = await getBal(kv, u);
      const ords = await jget(kv, "orders:" + u, []);
      if (bal > 0 || (Array.isArray(ords) && ords.length > 0)) {
        await kv.put("fudone:" + u, "skip");
        continue;
      }
      const ul = ui.l && msgs[ui.l] ? ui.l : "en";
      const customTxt = String(fu.msg || "").trim();
      const bodyTxt = customTxt ? esc(customTxt) : msgs[ul];
      const r = await send(u, bodyTxt, { _nt: 1, reply_markup: kb([[btn(ul === "ar" ? "🛍 تصفح المنتجات" : "🛍 Open Products", "catalog", "success")]]) });
      await kv.put("fudone:" + u, String(Date.now()));
      if (r && r.ok) sent++;
    }
    if (sent > 0) await logEvent(kv, "Auto-followup sent to " + sent + " inactive users");
  } catch (e) { }
}
async function handleScheduled(env) {
  const kv = env.STORE_KV;
  try { await autoApproveTopups(kv, env.STORE_DB); } catch (e) { }
  try { await runAutoFollowup(kv); } catch (e) { }
  if (!inSendWindow(new Date())) return;
  try { await runCampaign(kv); } catch (e) { }
  // a few chunks per cron run so a queue drains quickly, without ever running away
  for (let rounds = 0; rounds < 5; rounds++) {
    const r = await processBroadcasts(kv);
    if (r.waiting || r.done || !r.remaining) break;
  }
}

// Manual fulfillment: no local stock unit, the admin delivers by hand.
async function buyManual(kv, uid, chatId, pid, p, bal, cbId, from) {
  p.id = pid;
  const dpx = await discPrice(kv, uid, p);
  if (bal < dpx.cents) {
    await answerCb(cbId, "Insufficient balance");
    await send(chatId,
      tx("buy.insufficient", { price: usd(dpx.cents), balance: usd(bal) }),
      { reply_markup: kb([[btn(tx("menu.topup"), "topup")]]) });
    return;
  }
  const __gc = await gateBlocked(kv, uid, bal);
  if (__gc) {
    await answerCb(cbId, "Purchases unlock at $5");
    await send(chatId, await gateText(kv, uid, bal, __gc),
      { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.invite_friends"), "referrals")]]) });
    return;
  }
  const oid = await newId(kv, "manual:");
  const buyerName = from ? ((from.first_name || "") + " " + (from.last_name || "")).trim() : "";
  const buyerUser = from && from.username ? "@" + from.username : "no-username";
  const order = { oid: oid, pid: pid, name: p.name, price: dpx.cents, uid: String(uid),
    buyer_name: buyerName, buyer_username: buyerUser, ts: Date.now(), status: "pending" };
  await kv.put("manual:" + oid, JSON.stringify(order));
  await kv.put("bal:" + uid, String(bal - dpx.cents));
  p.supplier_stock = (p.supplier_stock || 1) - 1;
  delete p.id;
  await kv.put("prod:" + pid, JSON.stringify(p));
  const orders = await jget(kv, "orders:" + uid, []);
  orders.unshift({ oid: oid, pid: pid, name: p.name, price: dpx.cents, manual: true, status: "pending", ts: Date.now() });
  await kv.put("orders:" + uid, JSON.stringify(orders.slice(0, 20)));
  const sales = parseInt((await kv.get("sales")) || "0", 10) + 1;
  const revenue = parseInt((await kv.get("revenue")) || "0", 10) + dpx.cents;
  await kv.put("sales", String(sales));
  await kv.put("revenue", String(revenue));
  await logEvent(kv, "Manual order #" + oid + ": " + p.name + " - " + usd(dpx.cents) + " (buyer " + uid + ")");
  await creditReferral(kv, uid);
  await useDisc(kv, uid, dpx);
  await answerCb(cbId, "Order received ✅");
  await send(chatId,
    tx("buy.order_confirmed", { name: esc(p.name), oid: oid, balance: usd(bal - dpx.cents) }),
    { reply_markup: kb([[btn(tx("btn.back_product"), "prod:" + pid)], [btn(tx("menu.products"), "catalog")]]) });
  await confirmExtra(kv, chatId, p);
  if (dpx.pct) await send(chatId, "🏷 Discount applied: " + dpx.pct + "% off.");
  const admin = await getAdmin(kv);
  if (admin) {
    await sendAdmins(kv,
      "🛒 <b>New manual order #" + oid + "</b>\nProduct: " + esc(p.name) + "\nPrice: " + usd(dpx.cents) +
      "\nBuyer: " + esc(buyerName) + " " + esc(buyerUser) + " (" + uid + ")\nSupplier stock left: " + p.supplier_stock,
      { reply_markup: kb([[btn("✅ Mark as delivered", "delivered:" + oid)]]) });
  }
}
async function sendTopupInfo(kv, chatId, mid, rkm) {
  await loadPM(kv);
  const __tcNow = await getConfig(kv);
  const __tpBank = __tcNow.tp_bank_on === true;
  const __tpCard = __tcNow.tp_card_on === true;
  if (!PM.binance && !PM.bep20 && !PM.solana && !PM.btc && !PM.eth && !PM.trx && !(PM.cpm && PM.cpm.length) && !__tpBank && !__tpCard) {
    return editOrSend(chatId, mid, tx("topup.disabled"), { reply_markup: rkm || kb([[btn(tx("btn.main_menu"), "menu")]]) });
  }
  const parts = [];
  if (PM.binance) parts.push(tx("topup.info", { binance_id: esc(PM.binid) }));
  const cpmV = PM.cpm || [];
  const nets = (PM.bep20 ? 1 : 0) + (PM.solana ? 1 : 0) + (PM.btc ? 1 : 0) + (PM.eth ? 1 : 0) + (PM.trx ? 1 : 0) + cpmV.length;
  const rowsNet = [];
  if (nets >= 2) {
    parts.push(tx("topup.picknet"));
    const r1 = [];
    if (PM.bep20) r1.push(btn("\ud83d\udfe1 USDT BEP20", "topup_net_bep20"));
    if (PM.solana) r1.push(btn("\ud83d\udfe3 SOL Solana", "topup_net_solana"));
    if (r1.length) rowsNet.push(r1);
    if (PM.btc) rowsNet.push([btn("\ud83d\udfe0 BTC Bitcoin", "topup_net_btc")]);
    if (PM.eth) rowsNet.push([btn("\ud83d\udd37 ETH Ethereum", "topup_net_eth")]);
    if (PM.trx) rowsNet.push([btn("🔴 TRX Tron", "topup_net_trx")]);
    for (const cm of cpmV) rowsNet.push([btn("💠 " + esc(cm.name).slice(0, 30), "topup_net_c:" + cm.id)]);
  } else {
    if (PM.bep20) parts.push(tx(PM.binance ? "topup.bep20" : "topup.bep20only", { addr: esc(PM.addr) }));
    if (PM.solana) parts.push(tx(PM.binance ? "topup.solana" : "topup.solanaonly", { addr: esc(PM.saddr), rate: await solRateText(kv) }));
    if (PM.btc) parts.push(tx(PM.binance ? "topup.btc" : "topup.btconly", { addr: esc(PM.baddr), rate: await btcRateText(kv) }));
    if (PM.eth) parts.push(tx(PM.binance ? "topup.eth" : "topup.ethonly", { addr: esc(PM.eaddr), rate: await ethRateText(kv) }));
    if (PM.trx) parts.push(tx(PM.binance ? "topup.trx" : "topup.trxonly", { addr: esc(PM.taddr), rate: await trxRateText(kv) }));
    for (const cm of cpmV) parts.push("\n\n" + cpmInstr(cm));
  }
  // Bank Transfer & Card Payment appear cleanly BELOW Crypto methods when enabled
  if (__tpBank) rowsNet.push([btn(tx("tp.bank"), "tp_go_bank")]);
  if (__tpCard) rowsNet.push([btn(tx("tp.card"), "tp_go_card")]);
  const body = parts.length === 0 ? tx("tp.title") : ((parts.length === 1 && rowsNet.length) ? "\ud83d\udcb3 <b>Top up with Crypto</b>" + parts[0] : parts.join(""));
  const rowsT = parts.length > 0 ? rowsNet.concat([[btn(tx("btn.submit_topup"), "topup_start")]]) : rowsNet.slice();
  if (PM.guide && (PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx)) rowsT.push([btn(tx("btn.howtopay"), "howtopay")]);
  rowsT.push([btn(tx("btn.main_menu"), "menu")]);
  return editOrSend(chatId, mid, body, { reply_markup: rkm || kb(rowsT) });
}
async function sendOrders(kv, chatId, uid, mid) {
  const orders = await jget(kv, "orders:" + uid, []);
  if (!orders.length) return editOrSend(chatId, mid, tx("orders.empty"), { reply_markup: kb([[btn(tx("menu.products"), "catalog")], [btn(tx("btn.main_menu"), "menu")]]) });
  let txt = tx("orders.title");
  for (const o of orders.slice(0, 10)) {
    if (o.manual) {
      txt += "\n• " + esc(o.name) + " - " + (o.refs ? o.refs + " referrals" : usd(o.price)) + "\n🕐 " + (o.status === "pending" ? tx("orders.pending") : tx("orders.delivered")) + " (order #" + o.oid + ")\n";
    } else {
      txt += "\n• " + esc(o.name) + " - " + (o.refs ? o.refs + " referrals" : usd(o.price)) + "\n<code>" + esc(o.unit) + "</code>\n";
    }
  }
  const fto = await getFeat(kv);
  const orows = [];
  if (fto.orderhelp) orows.push([btn("❗ Problem with my order", "ordhelp")]);
  orows.push([btn(tx("btn.main_menu"), "menu")]);
  return editOrSend(chatId, mid, txt, { reply_markup: kb(orows) });
}

// ---------- Topup records ----------
async function newId(kv, prefix) {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  for (let tries = 0; tries < 12; tries++) {
    const b = new Uint8Array(7); crypto.getRandomValues(b);
    let id = "";
    for (let i = 0; i < b.length; i++) id += chars[b[i] % chars.length];
    if (!(await kv.get(prefix + id))) return id;
  }
  return "Z" + String(Date.now());
}
async function createTopup(kv, uid, amountCents, ref, photo, net, nl) {
  const tid = await newId(kv, "topup:");
  const rec = { uid: String(uid), amount_cents: amountCents, ref: ref, status: "pending", ts: Date.now() };
  if (photo) rec.photo = photo;
  if (nl) { rec.net = net || ""; rec.nl = String(nl).slice(0, 60); }
  const normRef = String(ref || "").trim().toLowerCase().replace(/\s+/g, "");
  if (normRef.length >= 12 && !photo && normRef.indexOf("screenshot") < 0) {
    const prev = await kv.get("usedtx:" + normRef);
    if (prev) rec.dup = true;
    else await kv.put("usedtx:" + normRef, tid + ":" + String(uid));
  }
  await kv.put("topup:" + tid, JSON.stringify(rec));
  return tid;
}


// Coin + network of a top-up request (chosen by the customer before the amount).
function topupNets() {
  const out = [];
  if (PM.binance) out.push({ id: "binance", label: "Binance Pay (USDT)", b: "\ud83d\udfe8 Binance Pay" });
  if (PM.bep20) out.push({ id: "bep20", label: "USDT (BEP20)", b: "\ud83d\udfe1 USDT BEP20" });
  if (PM.solana) out.push({ id: "solana", label: "SOL (Solana)", b: "\ud83d\udfe3 SOL Solana" });
  if (PM.btc) out.push({ id: "btc", label: "BTC (Bitcoin)", b: "\ud83d\udfe0 BTC Bitcoin" });
  if (PM.eth) out.push({ id: "eth", label: "ETH (Ethereum)", b: "\ud83d\udd37 ETH Ethereum" });
  if (PM.trx) out.push({ id: "trx", label: "TRX (Tron)", b: "\ud83d\udd34 TRX Tron" });
  for (const cm of (PM.cpm || [])) out.push({ id: "c:" + cm.id, label: String(cm.name).slice(0, 40), b: "\ud83d\udca0 " + String(cm.name).slice(0, 30) });
  return out;
}
async function beginTopup(kv, uid, chatId, mid, netId) {
  const list = topupNets();
  let n = netId ? (list.filter(function (x) { return x.id === netId; })[0] || null) : null;
  if (!n && list.length === 1) n = list[0];
  const out = function (text, opts) { return mid ? editOrSend(chatId, mid, text, opts) : send(chatId, text, opts); };
  if (!n) {
    const rows = list.map(function (x) { return [btn(x.b, "topup_start:" + x.id)]; });
    rows.push([btn(tx("btn.main_menu"), "menu")]);
    return out(tx("topup.picknet"), { reply_markup: kb(rows) });
  }
  await kv.put("state:" + uid, JSON.stringify({ step: "topup_amount", net: n.id, nl: n.label }));
  return out(tx("topup.ask_amount"), { reply_markup: kb([[btn(tx("btn.cancel"), "cancel")]]) });
}
function nlOf(t) { return t && t.nl ? t.nl : ""; }

// ---------- Admin ----------
const OWNER_HELP = "\n\n👑 <b>Owner only</b>\n/setadmin &lt;telegram_id&gt; - add an admin\n/removeadmin &lt;telegram_id&gt; - remove an admin\n/admins - list admins\n/deleteorders, /deletesupport, /deletetopups - delete ALL of them (shows the count, sends a backup file first, asks you to confirm)";
const OWNER_ONLY_RE = /^\/(setadmin|removeadmin|admins|deleteorders|deletesupport|deletetopups)(\s|$)/;
const ADMIN_HELP =
  "🛠 <b>Admin commands</b>\n\n" +
  "<b>Pause the bot</b>\n" +
  "/stop &lt;10min|2h|1d&gt; - pause the bot for customers (auto-resumes)\n" +
  "/resume or /start - resume now (admins keep full access while paused)\n\n" +
  "<b>Products and stock</b>\n" +
  "/products - list products and stock\n" +
  "/addproduct - add a new product (name, USD price, description)\n" +
  "/addstock - add stock to a product (/done when finished)\n" +
  "/stock 70 - set manual stock of ALL products to 70; /stock +70 - add 70 (backup + confirm)\n" +
  "/setprice p1 7.5 - change a price\n" +
  "/hide p1 or /show p1 - hide or show a product\n" +
  "/bundle - bundle discount status; /bundle on, /bundle off, /bundle 25 (percent)\n\n" +
  "<b>Top-ups and orders</b>\n" +
  "/pending - top-up requests waiting for confirmation\n" +
  "/stats - store statistics\n" +
  "/bankoff or /bankon - hide or show the Bank transfer button in the Top-up menu\n" +
  "/cardoff or /cardon - hide or show the Card button in the Top-up menu\n\n" +
  "<b>Wallets & payment methods</b> (/wallets: addresses, hide/show, add custom methods - the owner is notified of every change)\n" +
  "/wallets - wallet menu (tap a network, paste the new address, confirm, hide/show, custom payment methods)\n" +
  "/packs - ready-made packs (add, hide/show, change price, remove)\n" +
  "/setbep20 /setsolana /setbtc /seteth /settrx &lt;address&gt; or off - same by command\n" +
  "/setbinance 123456 - change the Binance ID\n\n" +
  "<b>Customers and promotions</b>\n" +
  "/broadcast - message all buyers\n" +
  "/promos - ready broadcast messages (pick, confirm, send)\n" +
  "<i>Bans, balances, referrals and maintenance timers are in /panel.</i>\n\n" +
  "<b>Panel and account</b>\n" +
  "/panel - open the web admin panel (everything in one place)\n" +
  "/applogin - login code for the admin app\n" +
  "/appreset - sign out all admin app sessions\n" +
  "/claimcode - one-time code to claim/move the admin account\n" +
  "/cancel - stop the current action";

async function adminProductsList(kv, chatId, forStock) {
  const ids = await jget(kv, "prods", []);
  if (!ids.length) return send(chatId, "No products yet. Use /addproduct to add one.");
  let txt = forStock ? "📦 Reply with the ID of the product you want to add stock to:\n\n" : "🛍 <b>Products:</b>\n\n";
  for (const pid of ids) {
    const p = await jget(kv, "prod:" + pid, null);
    if (!p) continue;
    const stock = await jget(kv, "stock:" + pid, []);
    txt += "<code>" + pid + "</code> - " + esc(p.name) + " | " + usd(p.price_cents) +
      " | stock: " + stock.length + (p.active ? "" : " | hidden") + "\n";
  }
  return send(chatId, txt);
}

// ---------- Update handling ----------
async function sendPromosPage(kv, chatId, page, mid) {
  const totalPages = Math.ceil(BROADCAST_TEMPLATES.length / BC_PAGE);
  page = Math.max(0, Math.min(page || 0, totalPages - 1));
  const start = page * BC_PAGE;
  const items = BROADCAST_TEMPLATES.slice(start, start + BC_PAGE);
  const q = await jget(kv, "bcqueue", []);
  const job = await jget(kv, "bcjob", null);
  let txt = "📢 <b>Broadcast templates</b> (page " + (page + 1) + "/" + totalPages + ")\n\n";
  items.forEach(function (tpl, i) { txt += "<b>" + (start + i + 1) + ".</b> " + esc(tpl.t) + "\n"; });
  txt += "\nTap a number to preview it:";
  const numRow = items.map(function (tpl, i) { return btn(String(start + i + 1), "bc:pick:" + (start + i)); });
  const nav = [];
  if (page > 0) nav.push(btn("⬅️ Prev", "bc:page:" + (page - 1)));
  if (page < totalPages - 1) nav.push(btn("Next ➡️", "bc:page:" + (page + 1)));
  const rows = [numRow];
  if (nav.length) rows.push(nav);
  const queued = (job ? 1 : 0) + q.length;
  if (queued) {
    txt += "\n\n⏳ " + queued + " broadcast" + (queued > 1 ? "s" : "") + " in the send queue.";
    rows.push([btn("❌ Cancel queued broadcasts", "bc:cancelq")]);
  }
  if (mid) return editOrSend(chatId, mid, txt, { reply_markup: kb(rows) });
  return send(chatId, txt, { reply_markup: kb(rows) });
}


// ---------------- Admin wallet menu (/wallets) - v88 ----------------
const WALLET_NETS = {
  bep20: { label: "BEP20 (USDT, BNB Smart Chain)", short: "BEP20", akey: "bep20_address", pkey: "bep20", re: /^0x[0-9a-fA-F]{40}$/, hint: "0x... (42 characters)" },
  eth: { label: "ETH (Ethereum)", short: "ETH", akey: "eth_address", pkey: "eth", re: /^0x[0-9a-fA-F]{40}$/, hint: "0x... (42 characters)" },
  btc: { label: "BTC (Bitcoin)", short: "BTC", akey: "btc_address", pkey: "btc", re: /^(bc1[a-zA-HJ-NP-Z0-9]{25,60}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/, hint: "bc1... or 1.../3..." },
  trx: { label: "TRX (Tron)", short: "TRX", akey: "trx_address", pkey: "trx", re: /^T[1-9A-HJ-NP-Za-km-z]{33}$/, hint: "T... (34 characters)" },
  sol: { label: "SOL (Solana)", short: "SOL", akey: "solana_address", pkey: "solana", re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, hint: "32-44 characters" },
};
function walletCur(c, net) {
  const n = WALLET_NETS[net];
  const a = c[n.akey] ? String(c[n.akey]).trim() : "";
  const addr = n.re.test(a) ? a : "";
  const pm = c.pm || {};
  const flag = pm[n.pkey] === undefined ? !!addr : !!pm[n.pkey];
  return { addr: addr, flag: flag, shown: flag && !!addr };
}
function walletsMenuView(c) {
  const rows = [];
  for (const net of Object.keys(WALLET_NETS)) {
    const w = walletCur(c, net);
    rows.push([btn((w.shown ? "\u2705" : (w.addr ? "\ud83d\ude48" : "\u26aa")) + " " + WALLET_NETS[net].short, "w:" + net)]);
  }
  for (const cm of cpmList(c)) {
    rows.push([btn((cm.on !== false && cm.addr ? "✅" : "🙈") + " 💠 " + String(cm.name).slice(0, 28), "c:" + cm.id)]);
  }
  rows.push([btn("➕ Add payment method", "c:add")]);
  rows.push([btn("⬅️ Close", "w:close")]);
  return { text: "💼 <b>Wallets</b>\n\nTap a network to see its address, change it, or hide/show it.\n✅ shown to customers - 🙈 hidden - ⚪ no address set\n\n💠 Custom payment methods: tap to edit, or add a new one (name, address/ID, your instruction text with &lt;id&gt; where the address goes).", markup: kb(rows) };
}
function cpmView(c, id) {
  const m = cpmList(c).filter(function (x) { return x.id === id; })[0];
  if (!m) return null;
  let t = "💠 <b>" + esc(m.name) + "</b>\n\nAddress / ID:\n<code>" + esc(m.addr || "(none)") + "</code>\n";
  t += "Details: " + (m.details ? esc(m.details) : "(none)") + "\n";
  t += "\nInstruction text for customers:\n" + esc(m.text || "(none)") + "\n\n";
  t += "Customers: " + (m.on !== false && m.addr ? "<b>can see it</b> ✅" : "<b>cannot see it</b> 🙈");
  return { text: t, markup: kb([
    [btn("✏️ Name", "c_en:" + id), btn("✏️ Address / ID", "c_ea:" + id)],
    [btn("✏️ Details", "c_ed:" + id), btn("✏️ Instruction text", "c_et:" + id)],
    [btn(m.on !== false ? "🙈 Hide from customers" : "👁 Show to customers", "c_tog:" + id)],
    [btn("🗑 Remove this method", "c_del:" + id, "danger")],
    [btn("⬅️ Wallets", "w:menu")]]) };
}
function walletNetView(c, net) {
  const n = WALLET_NETS[net], w = walletCur(c, net);
  let t = "\ud83d\udcbc <b>" + esc(n.label) + "</b>\n\n" + (w.addr ? "Current address:\n<code>" + esc(w.addr) + "</code>" : "No address set.") + "\n\n";
  t += "Customers: " + (w.shown ? "<b>can see it</b> \u2705" : "<b>cannot see it</b> \ud83d\ude48");
  return { text: t, markup: kb([[btn("\u270f\ufe0f Change address", "w_edit:" + net)], [btn(w.flag ? "\ud83d\ude48 Hide from customers" : "\ud83d\udc41 Show to customers", "w_tog:" + net)], [btn("\u2b05\ufe0f Wallets", "w:menu")]]) };
}
async function walletCallback(kv, chatId, mid, uid, cbid, data) {
  if (!(await isAdmin(kv, uid))) return answerCb(cbid, "Admin only");
  await answerCb(cbid);
  if (data === "w:close") { await kv.delete("state:" + uid); return editOrSend(chatId, mid, "\ud83d\udcbc Wallets closed. Send /wallets to open again.", {}); }
  const c = await getConfig(kv);
  if (data === "w:menu") { await kv.delete("state:" + uid); const v = walletsMenuView(c); return editOrSend(chatId, mid, v.text, { reply_markup: v.markup }); }
  if (data === "c_newok") return cpmCallback(kv, chatId, mid, uid, cbid, c, "c_newok", "");
  const i = data.indexOf(":");
  const kind = data.slice(0, i), net = data.slice(i + 1);
  if (kind === "c" || kind.indexOf("c_") === 0) return cpmCallback(kv, chatId, mid, uid, cbid, c, kind, net);
  const n = WALLET_NETS[net];
  if (!n) return;
  if (kind === "w") { await kv.delete("state:" + uid); const v = walletNetView(c, net); return editOrSend(chatId, mid, v.text, { reply_markup: v.markup }); }
  if (kind === "w_edit") {
    await kv.put("state:" + uid, JSON.stringify({ step: "wallet_addr", net: net }));
    return editOrSend(chatId, mid, "\u270f\ufe0f <b>" + esc(n.label) + "</b>\n\nSend the new address now - just paste it here.\nFormat: " + esc(n.hint) + "\n\n(or tap Cancel)", { reply_markup: kb([[btn("\u2716\ufe0f Cancel", "w:" + net)]]) });
  }
  if (kind === "w_tog") {
    const w = walletCur(c, net);
    if (!w.flag && !w.addr) return editOrSend(chatId, mid, "\u274c Set an address first, then you can show it.", { reply_markup: kb([[btn("\u270f\ufe0f Change address", "w_edit:" + net)], [btn("\u2b05\ufe0f Wallets", "w:menu")]]) });
    c.pm = c.pm || {};
    c.pm[n.pkey] = !w.flag;
    await kv.put("config", JSON.stringify(c));
    const v = walletNetView(c, net);
    return editOrSend(chatId, mid, (c.pm[n.pkey] ? "\u2705 Now visible to customers.\n\n" : "\u2705 Now hidden from customers.\n\n") + v.text, { reply_markup: v.markup });
  }
  if (kind === "w_ok") {
    const st = await jget(kv, "state:" + uid, null) || {};
    const a = String(st.addr || "");
    if (st.step !== "wallet_confirm" || st.net !== net || !n.re.test(a)) return editOrSend(chatId, mid, "\u274c Nothing to confirm (expired). Tap the network again.", { reply_markup: kb([[btn("\u2b05\ufe0f Wallets", "w:menu")]]) });
    c[n.akey] = a;
    c.pm = c.pm || {};
    c.pm[n.pkey] = true;
    await kv.put("config", JSON.stringify(c));
    await kv.delete("state:" + uid);
    return editOrSend(chatId, mid, "\u2705 <b>" + esc(n.label) + " address saved</b>\n<code>" + esc(a) + "</code>\nCustomers now see it in Top up.", { reply_markup: kb([[btn("\u2b05\ufe0f Wallets", "w:menu")]]) });
  }
}

async function sendPacksList(kv, chatId, mid) {
  await loadPM(kv);
  const rows = (PM.packs || []).map(function (k) { return [btn("💎 " + esc(k.name) + " · " + usd(k.price), "pack:" + k.id)]; });
  if (!rows.length) return editOrSend(chatId, mid, tx("packs.empty"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
  rows.push([btn(tx("btn.main_menu"), "menu")]);
  return editOrSend(chatId, mid, tx("packs.title"), { reply_markup: kb(rows) });
}
async function sendPackPage(kv, chatId, mid, kid) {
  await loadPM(kv);
  const k = (PM.packs || []).filter(function (x) { return x.id === kid; })[0];
  if (!k) return editOrSend(chatId, mid, tx("packs.gone"), { reply_markup: kb([[btn(tx("menu.packs"), "packs")], [btn(tx("btn.main_menu"), "menu")]]) });
  // Read the pack's own products fresh (never catcache): the catalog snapshot can be
  // stale up to its TTL after admin-panel stock edits, and a pack page must never
  // block or sell on stale stock data.
  const byId = {};
  for (const pid of k.items) { const p = await jget(kv, "prod:" + pid, null); if (p) { p.id = pid; byId[pid] = p; } }
  const lines = [];
  let ok = true;
  for (const pid of k.items) {
    const p = byId[pid];
    if (!p || p.active === false || (p.supplier_stock || 0) < 1) { ok = false; }
    lines.push("• " + esc(p ? p.name : pid) + (p && typeof p.price_cents === "number" ? " (" + usd(p.price_cents) + ")" : ""));
  }
  const orig = packOrig(k, byId);
  const showOrig = ok && orig >= 2000 && orig <= 3000;
  const items = lines.join("\n");
  let t;
  if (showOrig) t = tx("packs.page", { name: esc(k.name), items: items, orig: usd(orig), price: usd(k.price), save: usd(orig - k.price) });
  else t = tx("packs.page_noorig", { name: esc(k.name), items: items, price: usd(k.price) });
  if (!ok) t += "\n\n" + tx("packs.oos");
  const rows = [];
  if (ok) rows.push([btn(tx("btn.buypack", { price: usd(k.price) }), "packbuy:" + k.id, "success")]);
  rows.push([btn("⬅️ " + tx("menu.packs"), "packs")], [btn(tx("btn.main_menu"), "menu")]);
  return editOrSend(chatId, mid, t, { reply_markup: kb(rows) });
}
async function buyPack(kv, uid, chatId, kid, cbId, from) { return withLock("stock:pack", () => buyPackInner(kv, uid, chatId, kid, cbId, from)); }
async function buyPackInner(kv, uid, chatId, kid, cbId, from) {
  await loadPM(kv);
  const k = (PM.packs || []).filter(function (x) { return x.id === kid; })[0];
  if (!k) { await answerCb(cbId, tx("pack.gone")); return; }
  const bal = await getBal(kv, uid);
  if (bal < k.price) {
    await answerCb(cbId, "Insufficient balance");
    await send(chatId, tx("buy.insufficient", { price: usd(k.price), balance: usd(bal) }), { reply_markup: kb([[btn(tx("menu.topup"), "topup")]]) });
    return;
  }
  const __gc = await gateBlocked(kv, uid, bal);
  if (__gc) {
    await answerCb(cbId, "Purchases unlock at $5");
    await send(chatId, await gateText(kv, uid, bal, __gc), { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.invite_friends"), "referrals")]]) });
    return;
  }
  const ps = [];
  for (const pid of k.items) {
    const p = await jget(kv, "prod:" + pid, null);
    if (!p || p.active === false || (p.supplier_stock || 0) < 1) {
      await answerCb(cbId, "Out of stock");
      await send(chatId, tx("packs.oos"));
      return;
    }
    p.id = pid; ps.push(p);
  }
  const oid = await newId(kv, "manual:");
  const buyerName = from ? ((from.first_name || "") + " " + (from.last_name || "")).trim() : "";
  const buyerUser = from && from.username ? "@" + from.username : "no-username";
  const names = ps.map(function (p) { return p.name; });
  const order = { oid: oid, pack: true, pack_id: k.id, name: "💎 " + k.name, items: names, price: k.price, uid: String(uid),
    buyer_name: buyerName, buyer_username: buyerUser, ts: Date.now(), status: "pending" };
  await kv.put("manual:" + oid, JSON.stringify(order));
  await kv.put("bal:" + uid, String(bal - k.price));
  for (const p of ps) {
    p.supplier_stock = (p.supplier_stock || 1) - 1;
    const pid2 = p.id; delete p.id;
    await kv.put("prod:" + pid2, JSON.stringify(p));
  }
  const orders = await jget(kv, "orders:" + uid, []);
  orders.unshift({ oid: oid, pack: true, name: "💎 " + k.name + " (" + names.length + " items)", price: k.price, manual: true, status: "pending", ts: Date.now() });
  await kv.put("orders:" + uid, JSON.stringify(orders.slice(0, 20)));
  const sales = parseInt((await kv.get("sales")) || "0", 10) + 1;
  const revenue = parseInt((await kv.get("revenue")) || "0", 10) + k.price;
  await kv.put("sales", String(sales));
  await kv.put("revenue", String(revenue));
  await logEvent(kv, "Pack order #" + oid + ": " + k.name + " - " + usd(k.price) + " (buyer " + uid + ")");
  await creditReferral(kv, uid);
  await answerCb(cbId, "Order received ✅");
  await send(chatId, tx("buy.order_confirmed", { name: esc("💎 " + k.name), oid: oid, balance: usd(bal - k.price) }));
  const admin = await getAdmin(kv);
  if (admin) {
    await sendAdmins(kv,
      "🛒 <b>New pack order #" + oid + "</b>\nPack: " + esc(k.name) + "\nItems:\n• " + names.map(esc).join("\n• ") +
      "\nPrice: " + usd(k.price) + "\nBuyer: " + esc(buyerName) + " " + esc(buyerUser) + " (" + uid + ")");
  }
}
function packsAdminView(c) {
  const rows = packsList(c).map(function (k) {
    const st = k.on !== false ? "✅" : "🙈";
    return [btn(st + " 💎 " + k.name + " · " + usd(k.price), "pk:" + k.id)];
  });
  rows.push([btn("➕ Add pack", "pk:add")]);
  rows.push([btn("⬅️ Close", "pk:close")]);
  return { text: "💎 <b>Packs</b>\n\nReady-made packs customers buy for a fixed price. Tap one to hide/show, change the price, or remove it.\n✅ visible - 🙈 hidden", markup: kb(rows) };
}
async function packAdminView(kv, c, id) {
  const k = packsList(c).filter(function (x) { return x.id === id; })[0];
  if (!k) return null;
  // Fresh product reads (not catcache) so the admin always sees true stock/value.
  const byId = {};
  for (const pid of k.items) { const p = await jget(kv, "prod:" + pid, null); if (p) { p.id = pid; byId[pid] = p; } }
  const orig = packOrig(k, byId);
  let t = "💎 <b>" + esc(k.name) + "</b>\n\nPrice: <b>" + usd(k.price) + "</b>\n";
  t += "Live value: " + (orig >= 0 ? usd(orig) + (orig >= 2000 && orig <= 3000 ? " ✅ (in the $20-$30 range)" : " ⚠️ OUTSIDE the $20-$30 range - crossed-out line is hidden from customers") : "⚠️ a product is missing or inactive") + "\n\nItems (" + k.items.length + "):\n";
  for (const pid of k.items) { const p = byId[pid]; t += "• " + esc(p ? p.name : pid) + " <code>" + esc(pid) + "</code>" + (p ? " - " + usd(p.price_cents) + ((p.supplier_stock || 0) > 0 ? "" : " ⚠️ no stock") : " ⚠️ missing") + "\n"; }
  t += "\nCustomers: " + (k.on !== false ? "<b>can see it</b> ✅" : "<b>cannot see it</b> 🙈");
  return { text: t, markup: kb([
    [btn(k.on !== false ? "🙈 Hide from customers" : "👁 Show to customers", "pk_tog:" + id)],
    [btn("✏️ Change price", "pk_pr:" + id)],
    [btn("🗑 Remove this pack", "pk_del:" + id, "danger")],
    [btn("⬅️ Packs", "pk:menu")]]) };
}
async function packsCallback(kv, chatId, mid, uid, cbid, data) {
  if (!(await isAdmin(kv, uid))) return answerCb(cbid, "Admin only");
  await answerCb(cbid);
  if (data === "pk:close") { await kv.delete("state:" + uid); return editOrSend(chatId, mid, "💎 Packs closed. Send /packs to open again.", {}); }
  if (data === "pk:menu") { await kv.delete("state:" + uid); const v = packsAdminView(await getConfig(kv)); return editOrSend(chatId, mid, v.text, { reply_markup: v.markup }); }
  if (data === "pk:add") {
    const c0 = await getConfig(kv);
    if (packsList(c0).length >= 10) return editOrSend(chatId, mid, "❌ Maximum 10 packs.", { reply_markup: kb([[btn("⬅️ Packs", "pk:menu")]]) });
    await kv.put("state:" + uid, JSON.stringify({ step: "pk_name" }));
    return editOrSend(chatId, mid, "➕ <b>New pack - step 1 of 2: name</b>\n\nSend the pack name (e.g. <b>AI Pack</b>). Max 40 characters.", { reply_markup: kb([[btn("✖️ Cancel", "pk:menu")]]) });
  }
  if (data === "pk_newok") {
    const st = await jget(kv, "state:" + uid, null);
    const k0 = st && st.k;
    if (!st || st.step !== "pk_confirm" || !k0 || !k0.name || !Array.isArray(k0.items) || k0.items.length < 3) {
      await kv.delete("state:" + uid);
      const v0 = packsAdminView(await getConfig(kv));
      return editOrSend(chatId, mid, "❌ Nothing to confirm (expired).\n\n" + v0.text, { reply_markup: v0.markup });
    }
    const c0 = await getConfig(kv);
    const list = packsList(c0);
    if (list.length >= 10) { await kv.delete("state:" + uid); return editOrSend(chatId, mid, "❌ Maximum 10 packs.", { reply_markup: kb([[btn("⬅️ Packs", "pk:menu")]]) }); }
    list.push(k0);
    c0.packs = list;
    await kv.put("config", JSON.stringify(c0));
    await kv.delete("state:" + uid);
    await logEvent(kv, "Pack added: " + k0.name);
    const v = await packAdminView(kv, c0, k0.id);
    return editOrSend(chatId, mid, "✅ <b>" + esc(k0.name) + "</b> added. Customers see it in the Packs menu now.\n\n" + v.text, { reply_markup: v.markup });
  }
  const i = data.indexOf(":");
  const kind = data.slice(0, i), id = data.slice(i + 1);
  const c = await getConfig(kv);
  const list = packsList(c);
  const ix = list.map(function (x, i2) { return x.id === id ? i2 : -1; }).filter(function (i2) { return i2 >= 0; })[0];
  const k = ix !== undefined ? list[ix] : null;
  if (kind === "pk" && k) { await kv.delete("state:" + uid); const v = await packAdminView(kv, c, id); return editOrSend(chatId, mid, v.text, { reply_markup: v.markup }); }
  if (!k) { const v0 = packsAdminView(c); return editOrSend(chatId, mid, v0.text, { reply_markup: v0.markup }); }
  if (kind === "pk_tog") {
    list[ix].on = !(k.on !== false);
    c.packs = list;
    await kv.put("config", JSON.stringify(c));
    await logEvent(kv, "Pack " + (list[ix].on ? "shown" : "hidden") + ": " + k.name);
    const v = await packAdminView(kv, c, id);
    return editOrSend(chatId, mid, (list[ix].on ? "✅ Now visible to customers.\n\n" : "✅ Now hidden from customers.\n\n") + v.text, { reply_markup: v.markup });
  }
  if (kind === "pk_pr") {
    await kv.put("state:" + uid, JSON.stringify({ step: "pk_price", kid: id }));
    return editOrSend(chatId, mid, "✏️ <b>" + esc(k.name) + "</b>\n\nSend the new pack price in dollars (e.g. 9.99).\n\n(or /cancel)", { reply_markup: kb([[btn("✖️ Cancel", "pk:" + id)]]) });
  }
  if (kind === "pk_del") {
    return editOrSend(chatId, mid, "🗑 Remove <b>" + esc(k.name) + "</b>? Customers will no longer see it.", { reply_markup: kb([[btn("✅ Yes, remove", "pk_delok:" + id, "danger")], [btn("⬅️ Back", "pk:" + id)]]) });
  }
  if (kind === "pk_delok") {
    const nm = k.name;
    c.packs = list.filter(function (x) { return x.id !== id; });
    await kv.put("config", JSON.stringify(c));
    await logEvent(kv, "Pack removed: " + nm);
    const v = packsAdminView(c);
    return editOrSend(chatId, mid, "✅ <b>" + esc(nm) + "</b> removed.\n\n" + v.text, { reply_markup: v.markup });
  }
}
async function cpmCallback(kv, chatId, mid, uid, cbid, c, kind, id) {
  if (kind === "c_newok") {
    const st0 = await jget(kv, "state:" + uid, null);
    if (!st0 || st0.step !== "cpm_confirm" || !st0.m || !st0.m.name || !st0.m.addr || !st0.m.text) { await kv.delete("state:" + uid); const v9 = walletsMenuView(c); return editOrSend(chatId, mid, "❌ Nothing to confirm (expired).\n\n" + v9.text, { reply_markup: v9.markup }); }
    const list0 = cpmList(c);
    if (list0.length >= 10) { await kv.delete("state:" + uid); return editOrSend(chatId, mid, "❌ Maximum 10 custom payment methods.", { reply_markup: kb([[btn("⬅️ Wallets", "w:menu")]]) }); }
    list0.push(st0.m);
    c.cpm = list0;
    await kv.put("config", JSON.stringify(c));
    await kv.delete("state:" + uid);
    await logEvent(kv, "Custom payment method added: " + st0.m.name);
    const v8 = cpmView(c, st0.m.id);
    return editOrSend(chatId, mid, "✅ <b>" + esc(st0.m.name) + "</b> added. Customers see it in Top up now.\n\n" + v8.text, { reply_markup: v8.markup });
  }
  const list = cpmList(c);
  const midx = list.map(function (x, i2) { return x.id === id ? i2 : -1; }).filter(function (i2) { return i2 >= 0; })[0];
  const m = midx !== undefined ? list[midx] : null;
  if (kind === "c" && id === "add") {
    if (list.length >= 10) return editOrSend(chatId, mid, "❌ Maximum 10 custom payment methods. Remove one first.", { reply_markup: kb([[btn("⬅️ Wallets", "w:menu")]]) });
    await kv.put("state:" + uid, JSON.stringify({ step: "cpm_add_name" }));
    return editOrSend(chatId, mid, "➕ <b>New payment method - step 1 of 3: name</b>\n\nSend the name customers will see (e.g. <b>USDT TRC20</b> or <b>PayPal</b>). Max 40 characters.", { reply_markup: kb([[btn("✖️ Cancel", "w:menu")]]) });
  }
  if (kind === "c" && m) { await kv.delete("state:" + uid); const v = cpmView(c, id); return editOrSend(chatId, mid, v.text, { reply_markup: v.markup }); }
  if (!m) { const v0 = walletsMenuView(c); return editOrSend(chatId, mid, v0.text, { reply_markup: v0.markup }); }
  if (kind === "c_tog") {
    c.cpm = cpmList(c);
    c.cpm[midx].on = !(m.on !== false);
    await kv.put("config", JSON.stringify(c));
    const v = cpmView(c, id);
    return editOrSend(chatId, mid, (c.cpm[midx].on ? "✅ Now visible to customers.\n\n" : "✅ Now hidden from customers.\n\n") + v.text, { reply_markup: v.markup });
  }
  if (kind === "c_del") {
    return editOrSend(chatId, mid, "🗑 <b>Remove " + esc(m.name) + "?</b>\n\nCustomers will no longer see it in Top up. This cannot be undone.", { reply_markup: kb([[btn("🗑 Yes, remove it", "c_delok:" + id, "danger")], [btn("⬅️ Keep it", "c:" + id)]]) });
  }
  if (kind === "c_delok") {
    c.cpm = cpmList(c).filter(function (x) { return x.id !== id; });
    await kv.put("config", JSON.stringify(c));
    await kv.delete("state:" + uid);
    const v = walletsMenuView(c);
    return editOrSend(chatId, mid, "✅ <b>" + esc(m.name) + "</b> removed. Customers no longer see it.\n\n" + v.text, { reply_markup: v.markup });
  }
  const stepMap = { c_en: "cpm_name", c_ea: "cpm_addr", c_ed: "cpm_details", c_et: "cpm_text" };
  if (stepMap[kind]) {
    await kv.put("state:" + uid, JSON.stringify({ step: stepMap[kind], cid: id }));
    const prompts = {
      c_en: "✏️ Send the new <b>name</b> for " + esc(m.name) + " (max 40 characters):",
      c_ea: "✏️ Send the new <b>address / ID</b> for " + esc(m.name) + ":\n(3-120 characters: letters, numbers and _ @ . : -)",
      c_ed: "✏️ Send the new <b>details</b> line for " + esc(m.name) + " (max 200 characters, or - for none):",
      c_et: "✏️ Send the new <b>instruction text</b> for " + esc(m.name) + ".\n\nWrite it exactly as customers should read it. Put &lt;id&gt; where the address/ID goes - the bot replaces it with the copyable address. Max 1500 characters."
    };
    return editOrSend(chatId, mid, prompts[kind], { reply_markup: kb([[btn("✖️ Cancel", "c:" + id)]]) });
  }
}

async function handleCallback(update, kv) {
  const cb = update.callback_query;
  if (!cb || !cb.from || !cb.message || !cb.message.chat) { if (cb && cb.id) try { await answerCb(cb.id); } catch (e) { } return; }
  const uid = cb.from.id;
  const chatId = cb.message.chat.id;
  const mid = cb.message.message_id;
  const data = cb.data || "";
  await trackUser(kv, uid);
  await saveUinfo(kv, cb.from);
  const bannedCb = await jget(kv, "banned", []);
  if (bannedCb.indexOf(String(uid)) >= 0) {
    // banned: remove the bot UI he tapped, silent ack, process nothing
    try { await tg("deleteMessage", { chat_id: chatId, message_id: mid }); } catch (e) { }
    await answerCb(cb.id); return;
  }
  try { const __cl = await langOf(uid); if (CBL.size > 500) CBL.clear(); CBL.set(String(cb.id), __cl || "en"); } catch (e) { }
  if (data === "langmenu") { await answerCb(cb.id); return sendLangPicker(chatId); }
  if (data.indexOf("lang:") === 0) {
    const nl = data.slice(5);
    if (LANG_CODES.indexOf(nl) < 0) return answerCb(cb.id);
    const prevL = await setLang(kv, uid, nl);
    CBL.set(String(cb.id), nl);
    await answerCb(cb.id, nl === "en" ? LANG_SET_EN : I18N[nl].lset);
    try { await tg("deleteMessage", { chat_id: chatId, message_id: mid, _nt: 1 }); } catch (e) { }
    if (PM.kbm) await kbSendHome(kv, chatId, uid); else await send(chatId, await welcomeText(kv), { reply_markup: mainMenu() });
    if (prevL.nu && !(await isAdmin(kv, uid))) await sendOffer(kv, chatId, uid);
    return;
  }
  if (data.startsWith("w:") || data.startsWith("w_") || data.startsWith("c:") || data.startsWith("c_")) return walletCallback(kv, chatId, mid, uid, cb.id, data);
  if (data === "pk_newok" || data.startsWith("pk:") || data.startsWith("pk_")) return packsCallback(kv, chatId, mid, uid, cb.id, data);

  if (data === "cancel") { await answerCb(cb.id, "Cancelled"); try { await kv.delete("state:" + uid); } catch (e) { } return editOrSend(chatId, mid, await welcomeText(kv), { reply_markup: mainMenu() }); }
  if (data === "menu") { await answerCb(cb.id); if (PM.kbm) return kbSendHome(kv, chatId, uid); return editOrSend(chatId, mid, await welcomeText(kv), { reply_markup: mainMenu() }); }
  if (data.indexOf("catalog:") === 0) { await answerCb(cb.id); return sendCatalog(kv, chatId, mid, parseInt(data.slice(8), 10) || 1); } if (data === "catalog") { await answerCb(cb.id); if (PM.kbm) return kbSendOffers(kv, chatId); return sendCatalog(kv, chatId, mid); }
  if (data === "stats") {
    await answerCb(cb.id);
    if (!STC.on) return;
    const __live = await statLive(kv);
    const __rows = [];
    for (const [k, emo, label] of STATLINES) {
      const l = (STC.lines || {})[k] || {};
      if (l.show === 0) continue;
      __rows.push(emo + " " + label + ": <b>" + esc(statLineVal(STC, __live, k)) + "</b>");
    }
    return editOrSend(chatId, mid, "\ud83d\udcca <b>Store Stats</b>\n\n" + (__rows.length ? __rows.join("\n") : "No stats yet."), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
  }
  if (data === "balance") {
    await answerCb(cb.id);
    const bal = await getBal(kv, uid);
    return editOrSend(chatId, mid, tx("balance.text", { balance: usd(bal) }), { reply_markup: kb([[btn(tx("menu.topup"), "topup")], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  if (data === "topup") { await answerCb(cb.id); return sendTopupChoice(kv, chatId, mid); }
  if (data === "topup_crypto") { await answerCb(cb.id); return sendTopupInfo(kv, chatId, mid); }
  if (data === "tp_go_bank" || data === "tp_go_card") { const __w = data === "tp_go_bank" ? "bank" : "card"; await answerCb(cb.id); if (!(await tpAllowed(kv, __w))) return sendTopupChoice(kv, chatId, mid); return sendTopupBotLink(chatId, __w); }
  if (data === "withdraw") { await answerCb(cb.id); return sendWithdraw(kv, chatId, mid, uid); }
  if (data === "wd_start") {
    await answerCb(cb.id);
    if (!(await wdReady(kv))) return editOrSend(chatId, mid, tx("wd.off"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    if (await wdPending(kv, uid)) return editOrSend(chatId, mid, tx("wd.already"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    const cW = await wdCap(kv, uid);
    if (cW.cap < WD_MIN_CENTS) return editOrSend(chatId, mid, tx("wd.low", { min: usd(WD_MIN_CENTS) }), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    await kv.put("state:" + uid, JSON.stringify({ step: "wd_amount" }));
    return editOrSend(chatId, mid, tx("wd.ask_amount", { cap: usd(cW.cap), min: usd(WD_MIN_CENTS) }), { reply_markup: kb([[btn(tx("btn.cancel"), "cancel")]]) });
  }
  if (data === "wd_send") {
    await answerCb(cb.id);
    if (!(await wdReady(kv))) return editOrSend(chatId, mid, tx("wd.off"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    const stW = await jget(kv, "state:" + uid, null);
    if (!stW || stW.step !== "wd_confirm" || !(stW.amount_cents >= WD_MIN_CENTS) || !stW.addr) {
      return sendWithdraw(kv, chatId, mid, uid);
    }
    if (await wdPending(kv, uid)) { await kv.delete("state:" + uid); return editOrSend(chatId, mid, tx("wd.already"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) }); }
    const cW2 = await wdCap(kv, uid);
    if (stW.amount_cents > cW2.cap) { await kv.delete("state:" + uid); return editOrSend(chatId, mid, tx("wd.over", { cap: usd(cW2.cap) }), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) }); }
    await kv.put("state:" + uid, JSON.stringify({ step: "wd_submitting" }));
    try {
      const ins = await kv.__sql("INSERT INTO withdrawals(uid, amount_cents, address, status, ts, decided, note) VALUES(?1,?2,?3,'pending',?4,0,'')", String(uid), stW.amount_cents, String(stW.addr), Date.now());
      const widRow = await kv.__sqlAll("SELECT id FROM withdrawals WHERE uid=?1 AND status='pending' ORDER BY id DESC LIMIT 1", String(uid));
      const newWid = (widRow && widRow.results && widRow.results[0] && widRow.results[0].id) || (ins && ins.meta && ins.meta.last_row_id) || 0;
      await kv.delete("state:" + uid);
      await wdBump(kv);
      await logEvent(kv, "Withdrawal #" + newWid + " requested: " + usd(stW.amount_cents) + " by " + uid + " -> " + stW.addr);
      await editOrSend(chatId, mid, tx("wd.done", { id: String(newWid), amount: usd(stW.amount_cents), addr: esc(stW.addr) }), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
      await sendAdmins(kv, "💸 <b>New withdrawal request #" + newWid + "</b>\n\nBuyer: <code>" + uid + "</code>\nAmount: <b>" + usd(stW.amount_cents) + "</b>\nAddress:\n<code>" + esc(stW.addr) + "</code>", {
        reply_markup: kb([[btn("✅ Approve", "wd_ap:" + newWid, "success"), btn("❌ Reject", "wd_rj:" + newWid, "danger")]])
      });
    } catch (e) {
      await kv.delete("state:" + uid);
      return editOrSend(chatId, mid, tx("err.busy"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    }
    return;
  }
  if (data.indexOf("wd_ap:") === 0 || data.indexOf("wd_rj:") === 0) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "Admin only");
    await answerCb(cb.id);
    const wid2 = parseInt(data.slice(6), 10);
    const ok = data.indexOf("wd_ap:") === 0;
    const r = await wdDecide(kv, wid2, ok);
    if (!r.ok) return send(chatId, "\u26a0\ufe0f " + (r.error || "could not handle it"));
    return send(chatId, ok ? "\u2705 Withdrawal #" + wid2 + " approved. " + usd(r.deducted) + " deducted, balance now " + usd(r.balance) + ". Send the money to the address yourself now." : "\u274c Withdrawal #" + wid2 + " rejected. Balance untouched.");
  }
  if (data === "packs") { await answerCb(cb.id); return sendPacksList(kv, chatId, mid); }
  if (data.indexOf("pack:") === 0) { await answerCb(cb.id); return sendPackPage(kv, chatId, mid, data.slice(5)); }
  if (data.indexOf("packbuy:") === 0) return buyPack(kv, uid, chatId, data.slice(8), cb.id, cb.from);
  if (data === "okxguide") {
    await answerCb(cb.id);
    return editOrSend(chatId, mid, tx("topup.okx"), { reply_markup: kb([[btn(tx("btn.submit_topup"), "topup_start")], [btn("\u2b05\ufe0f Back", "topup")], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  if (data.indexOf("topup_net_c:") === 0) {
    await answerCb(cb.id);
    await loadPM(kv);
    const cid = data.slice(12);
    const cm = (PM.cpm || []).filter(function (x) { return x.id === cid; })[0];
    if (!cm) return sendTopupInfo(kv, chatId, mid);
    const nAll = (PM.bep20 ? 1 : 0) + (PM.solana ? 1 : 0) + (PM.btc ? 1 : 0) + (PM.eth ? 1 : 0) + (PM.trx ? 1 : 0) + (PM.cpm || []).length;
    const rowsC = [[btn(tx("btn.submit_topup"), "topup_start:c:" + cid)]];
    if (nAll >= 2) rowsC.push([btn("⬅️ Back", "topup")]);
    rowsC.push([btn(tx("btn.main_menu"), "menu")]);
    return editOrSend(chatId, mid, cpmInstr(cm), { reply_markup: kb(rowsC) });
  }
  if (data === "topup_net_bep20" || data === "topup_net_solana" || data === "topup_net_btc" || data === "topup_net_eth" || data === "topup_net_trx") {
    await answerCb(cb.id);
    await loadPM(kv);
    const isSol = data === "topup_net_solana";
    const isBtc = data === "topup_net_btc";
    const isEth = data === "topup_net_eth";
    const isTrx = data === "topup_net_trx";
    if ((isSol && !PM.solana) || (isBtc && !PM.btc) || (isEth && !PM.eth) || (isTrx && !PM.trx) || (!isSol && !isBtc && !isEth && !isTrx && !PM.bep20)) return sendTopupInfo(kv, chatId, mid);
    const rowsN = [[btn(tx("btn.submit_topup"), "topup_start:" + data.slice(10))]];
    if (PM.guide) rowsN.push([btn(tx("btn.howtopay"), "howtopay")]);
    if ((PM.bep20 ? 1 : 0) + (PM.solana ? 1 : 0) + (PM.btc ? 1 : 0) + (PM.eth ? 1 : 0) + (PM.trx ? 1 : 0) >= 2) rowsN.push([btn("\u2b05\ufe0f Back", "topup")]);
    rowsN.push([btn(tx("btn.main_menu"), "menu")]);
    const ph2 = { addr: esc(isSol ? PM.saddr : isBtc ? PM.baddr : isEth ? PM.eaddr : isTrx ? PM.taddr : PM.addr) };
    if (isSol) ph2.rate = await solRateText(kv);
    if (isBtc) ph2.rate = await btcRateText(kv);
    if (isEth) ph2.rate = await ethRateText(kv);
    if (isTrx) ph2.rate = await trxRateText(kv);
    return editOrSend(chatId, mid, tx(isSol ? "topup.solanaonly" : isBtc ? "topup.btconly" : isEth ? "topup.ethonly" : isTrx ? "topup.trxonly" : "topup.bep20only", ph2), { reply_markup: kb(rowsN) });
  }
  if (data === "howtopay") {
    await answerCb(cb.id);
    await loadPM(kv);
    if (!(PM.guide && (PM.bep20 || PM.solana || PM.btc || PM.eth || PM.trx))) return sendTopupInfo(kv, chatId, mid);
    const rowsG = [];
    if (PM.bep20) rowsG.push([btn("🟡 USDT BEP20", "gnet_bep20")]);
    if (PM.solana) rowsG.push([btn("🟣 SOL Solana", "gnet_solana")]);
    if (PM.btc) rowsG.push([btn("🟠 BTC Bitcoin", "gnet_btc")]);
    if (PM.eth) rowsG.push([btn("🔷 ETH Ethereum", "gnet_eth")]);
    if (PM.trx) rowsG.push([btn("🔴 TRX Tron", "gnet_trx")]);
    rowsG.push([btn("⬅️ Back", "topup")], [btn(tx("btn.main_menu"), "menu")]);
    return editOrSend(chatId, mid, tx("guide.net"), { reply_markup: kb(rowsG) });
  }
  if (data === "gnet_bep20" || data === "gnet_solana" || data === "gnet_btc" || data === "gnet_eth" || data === "gnet_trx") {
    await answerCb(cb.id);
    await loadPM(kv);
    const net = data.slice(5);
    if ((net === "solana" && !PM.solana) || (net === "btc" && !PM.btc) || (net === "eth" && !PM.eth) || (net === "trx" && !PM.trx) || (net === "bep20" && !PM.bep20)) return sendTopupInfo(kv, chatId, mid);
    const coin = net === "bep20" ? "USDT (BEP20)" : net === "solana" ? "SOL (Solana)" : net === "btc" ? "BTC (Bitcoin)" : net === "eth" ? "ETH (Ethereum)" : "TRX (Tron)";
    const rowsA = [[btn("🟨 Binance", "gapp_" + net + "_binance")], [btn("📘 OKX", "gapp_" + net + "_okx")], [btn("👛 Another wallet", "gapp_" + net + "_other")], [btn("⬅️ Back", "howtopay")], [btn(tx("btn.main_menu"), "menu")]];
    return editOrSend(chatId, mid, tx("guide.app", { coin: coin }), { reply_markup: kb(rowsA) });
  }
  if (data.indexOf("gapp_") === 0) {
    await answerCb(cb.id);
    await loadPM(kv);
    const parts2 = data.split("_");
    const net2 = parts2[1], app2 = parts2[2];
    if ((net2 === "solana" && !PM.solana) || (net2 === "btc" && !PM.btc) || (net2 === "eth" && !PM.eth) || (net2 === "trx" && !PM.trx) || (net2 === "bep20" && !PM.bep20)) return sendTopupInfo(kv, chatId, mid);
    const key2 = app2 === "okx" ? "topup.okx" : "guide." + (app2 === "binance" ? "bin" : "other") + "." + net2;
    return editOrSend(chatId, mid, tx(key2), { reply_markup: kb([[btn(tx("btn.submit_topup"), "topup_start:" + net2)], [btn("⬅️ Back", "gnet_" + net2)], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  if (data === "topup_start" || data.indexOf("topup_start:") === 0) {
    await answerCb(cb.id);
    await loadPM(kv);
    if (!PM.binance && !PM.bep20 && !PM.solana && !PM.btc && !PM.eth && !PM.trx && !(PM.cpm && PM.cpm.length)) return editOrSend(chatId, mid, tx("topup.disabled"), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    return beginTopup(kv, uid, chatId, mid, data.length > 12 ? data.slice(12) : "");
  }
  if (data === "orders") { await answerCb(cb.id); return sendOrders(kv, chatId, uid, mid); }
  if (data === "giftbox") { await answerCb(cb.id); return gbSendScreen(kv, chatId, uid, mid); }
  if (data === "giftbox_open") { return gbOpenBox(kv, chatId, uid, mid, cb.id); }
  if (data === "referrals") {
    await answerCb(cb.id);
    const st = await jget(kv, "ref:stats:" + uid, { count: 0, earned: 0 });
    const joinedN = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10);
    const ra = await refAvail(kv, uid);
    return editOrSend(chatId, mid,
      tx("ref.page", { bonus: usd(REF_JOIN_CENTS), link: refLink(uid), joined: Math.max(joinedN, st.count), rewarded: st.count, need: (await gateCfg(kv)).friends, joined_cap: Math.min(Math.max(joinedN, st.count), (await gateCfg(kv)).friends), earned: usd(st.earned) }) + tx("ref.balance", { ok: ra.ok, used: ra.used, avail: ra.avail }),
      { reply_markup: kb((await getFeat(kv)).top ? [[btn(tx("menu.balance"), "balance")], [btn("🏆 Top inviters", "top")], [btn(tx("btn.main_menu"), "menu")]] : [[btn(tx("menu.balance"), "balance")], [btn(tx("btn.main_menu"), "menu")]]) });
  }
  if (data.startsWith("nt:")) {
    const fN = await getFeat(kv); const pidN = data.slice(3);
    if (!fN.notify) return answerCb(cb.id);
    const subs = await jget(kv, "notify:" + pidN, []);
    if (subs.indexOf(String(uid)) < 0 && subs.length < 500) {
      subs.push(String(uid)); await kv.put("notify:" + pidN, JSON.stringify(subs));
      const idx = await jget(kv, "notify:idx", []); if (idx.indexOf(pidN) < 0) { idx.push(pidN); await kv.put("notify:idx", JSON.stringify(idx)); }
    }
    return answerCb(cb.id, "🔔 We'll message you when it's back.", true);
  }
  if (data === "cpn") {
    const fC = await getFeat(kv); if (!fC.coupon) return answerCb(cb.id);
    await answerCb(cb.id);
    await kv.put("state:" + uid, JSON.stringify({ step: "coupon" }));
    return send(chatId, "🏷 Type your coupon code (or /cancel).");
  }
  if (data === "ordhelp") {
    const fH = await getFeat(kv); if (!fH.orderhelp) return answerCb(cb.id);
    await answerCb(cb.id);
    await kv.put("state:" + uid, JSON.stringify({ step: "support", order: true }));
    return send(chatId, "❗ Tell us what is wrong with your order and send it. Our team will check it and reply here.");
  }
  if (data === "top") {
    const fT = await getFeat(kv); if (!fT.top) return answerCb(cb.id);
    await answerCb(cb.id);
    const rowsT = await topList(kv); const tc = (await jget(kv, "topcfg", {})) || {};
    let tt = "🏆 <b>Top inviters</b>\n";
    if (!rowsT.length) tt += "\nNo one yet. Be the first!";
    rowsT.forEach(function (r, i) { tt += "\n" + (i + 1) + ". User …" + String(r.uid).slice(-4) + " — " + r.n + " friends"; });
    if (tc.reward_cents > 0) tt += "\n\n🎁 The top " + (tc.n || 3) + " inviters of the month get " + usd(tc.reward_cents) + " store credit.";
    return editOrSend(chatId, mid, tt, { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
  }
  if (data === "support") {
    await answerCb(cb.id);
    return faqSendMenu(kv, chatId, uid, mid);
  }
  if (data.startsWith("faq:")) {
    await answerCb(cb.id);
    return faqSendAnswer(kv, chatId, uid, mid, data.slice(4));
  }
  if (data === "support_human") {
    await answerCb(cb.id);
    await kv.put("state:" + uid, JSON.stringify({ step: "support" }));
    return editOrSend(chatId, mid, tx("support.prompt"), { reply_markup: kb([[btn(tx("btn.cancel"), "cancel")]]) });
  }
  if (data.startsWith("bc:page:")) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "Admin only");
    await answerCb(cb.id);
    return sendPromosPage(kv, chatId, parseInt(data.slice(8), 10) || 0, mid);
  }
  if (data.startsWith("bc:pick:")) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "Admin only");
    const idx = parseInt(data.slice(8), 10);
    const tpl = BROADCAST_TEMPLATES[idx];
    if (!tpl) return answerCb(cb.id, "Unknown message");
    await answerCb(cb.id);
    return editOrSend(chatId, mid,
      "📢 <b>Preview: " + esc(tpl.t) + "</b>\n\n" + tpl.m + "\n\n⬆️ <i>This is exactly what users will receive.</i>",
      { reply_markup: kb([[btn("✅ Confirm send", "bc:confirm:" + idx)], [btn("⬅️ Back to list", "bc:page:" + Math.floor(idx / BC_PAGE))]]) });
  }
  if (data.startsWith("bc:confirm:")) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "Admin only");
    const idx = parseInt(data.slice(11), 10);
    const tpl = BROADCAST_TEMPLATES[idx];
    if (!tpl) return answerCb(cb.id, "Unknown message");
    const q2 = await jget(kv, "bcqueue", []);
    q2.push(tpl.m);
    await kv.put("bcqueue", JSON.stringify(q2));
    await logEvent(kv, "Broadcast confirmed by admin: " + tpl.t);
    await answerCb(cb.id, "Confirmed ✅");
    if (!inSendWindow(new Date())) {
      return editOrSend(chatId, mid,
        "🕐 <b>Queued:</b> " + esc(tpl.t) + "\n\nIt is outside the sending window now (Mon-Fri 02:00-23:00, Sat-Sun 14:00-23:00 GMT).\nIt will go out automatically at the next open time: <b>" + fmtWhen(nextWindowOpen(new Date())) + "</b>.",
        { reply_markup: kb([[btn("❌ Cancel queued broadcasts", "bc:cancelq")], [btn("📢 Back to templates", "bc:page:0")]]) });
    }
    const r = await processBroadcasts(kv);
    if (r && r.done) {
      return editOrSend(chatId, mid, "✅ <b>Sent:</b> " + esc(tpl.t) + "\n\nDelivered to " + r.total + " users.", { reply_markup: kb([[btn("📢 Back to templates", "bc:page:0")]]) });
    }
    return editOrSend(chatId, mid, "📤 <b>Sending:</b> " + esc(tpl.t) + "\n\nThe first batch is out; the rest follows automatically within a few minutes.", { reply_markup: kb([[btn("📢 Back to templates", "bc:page:0")]]) });
  }
  if (data === "bc:cancelq") {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "Admin only");
    await kv.delete("bcjob");
    await kv.put("bcqueue", "[]");
    await logEvent(kv, "Queued broadcasts cancelled by admin");
    await answerCb(cb.id, "Queue cleared");
    return sendPromosPage(kv, chatId, 0, mid);
  }
  if (data.startsWith("fold:")) { await answerCb(cb.id); if ((await catCfg(kv)).on) return sendCatalog(kv, chatId, mid); return sendFolder(kv, chatId, data.slice(5), mid); }
  if (data.startsWith("prod:")) { await answerCb(cb.id); return sendProduct(kv, chatId, data.slice(5), mid); }
  if (data.startsWith("buyref:")) return buyRef(kv, uid, chatId, data.slice(7), cb.id, cb.from);
  if (data.startsWith("stkall:")) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "Admin only");
    if (data === "stkall:cancel") { await answerCb(cb.id, "Cancelled"); return send(chatId, "✖ Cancelled. Nothing changed."); }
    const ps = data.split(":");
    return stockAllRun(kv, chatId, mid, uid, cb.id, ps[1], parseInt(ps[2], 10), parseInt(ps[3], 10), ps[4] || "");
  }
  if (data.startsWith("dall:")) {
    if (!(await isOwner(kv, uid))) return answerCb(cb.id, "Owner only");
    if (data === "dall:cancel") { await answerCb(cb.id, "Cancelled"); return send(chatId, "✖ Cancelled. Nothing deleted."); }
    const pp = data.split(":");
    return dallRun(kv, chatId, uid, cb.id, pp[1], parseInt(pp[2], 10), pp[3] || "");
  }
  if (data.startsWith("buy:")) return buy(kv, uid, chatId, data.slice(4), cb.id, cb.from);
  if (data.startsWith("bnd:add:")) return bundleAdd(kv, uid, chatId, data.slice(8), cb.id, mid);
  if (data === "bnd:pay") return bundlePay(kv, uid, chatId, cb.id, cb.from);
  if (data === "bnd:clear") { await kv.delete("bundle:" + uid); await answerCb(cb.id, "Bundle cleared"); return send(chatId, "🗑 Bundle cleared.", { reply_markup: kb([[btn("🛍 Products", "catalog")]]) }); }
  if (data.startsWith("delivered:")) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "You are not the admin");
    const oid = data.split(":")[1];
    const o = await jget(kv, "manual:" + oid, null);
    if (!o || o.status !== "pending") return answerCb(cb.id, "This order was already handled");
    o.status = "delivered";
    await kv.put("manual:" + oid, JSON.stringify(o));
    await answerCb(cb.id, "Marked delivered ✅");
    await logEvent(kv, "Order #" + oid + " marked delivered (" + o.name + ")");
    await send(chatId, "✅ Order #" + oid + " (" + esc(o.name) + ") marked as delivered.");
    await send(o.uid,
      tx("order.delivered", { oid: oid, name: esc(o.name) }),
      { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) });
    return;
  }

  if (data.startsWith("approve:") || data.startsWith("approved:") || data.startsWith("reject:")) {
    if (!(await isAdmin(kv, uid))) return answerCb(cb.id, "You are not the admin");
    const tid = data.split(":")[1];
    return withLock("tu:" + tid, async () => {
    const t = await jget(kv, "topup:" + tid, null);
    if (!t || t.status !== "pending") return answerCb(cb.id, "This request was already handled");
    if (data.startsWith("approve:") || data.startsWith("approved:")) {
      t.status = "approved";
      const fbn = data.startsWith("approved:") ? await fbBonusCents(kv, t, tid) : 0;
      if (fbn > 0) { t.bonus_cents = fbn; try { await kv.put("fbdone:" + t.uid, "1"); } catch (e) { } }
      const nb = (await getBal(kv, t.uid)) + t.amount_cents + fbn;
      await kv.put("bal:" + t.uid, String(nb));
      if (t.amount_cents >= REF_TOP_MIN_CENTS) { try { await kv.put("reftop:" + t.uid, "1"); } catch (e) { } }
      await kv.put("topup:" + tid, JSON.stringify(t));
      await logEvent(kv, "Top-up #" + tid + " approved: " + usd(t.amount_cents) + (nlOf(t) ? " via " + nlOf(t) : "") + " for " + t.uid);
      await answerCb(cb.id, "Approved ✅");
      await send(chatId, "✅ Approved request #" + tid + " - credited " + usd(t.amount_cents) + (fbn > 0 ? " + " + usd(fbn) + " first top-up bonus" : "") + (nlOf(t) ? " · " + esc(nlOf(t)) : "") + " to buyer " + t.uid);
      await send(t.uid,
        tx("topup.confirmed", { amount: usd(t.amount_cents + fbn), balance: usd(nb), method: esc(nlOf(t) || "-") }),
        { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) });
    } else {
      t.status = "rejected";
      await kv.put("topup:" + tid, JSON.stringify(t));
      await logEvent(kv, "Top-up #" + tid + " rejected" + (nlOf(t) ? " (" + nlOf(t) + ")" : "") + " (" + t.uid + ")");
      await answerCb(cb.id, "Rejected ❌");
      await send(chatId, "❌ Rejected request #" + tid + (nlOf(t) ? " · " + esc(nlOf(t)) : ""));
      await send(t.uid, tx("topup.rejected", { tid: tid, method: esc(nlOf(t) || "-") }));
    }
    });
  }
  return answerCb(cb.id);
}

async function handleMessage(update, kv) {
  const msg = update.message;
  const uid = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  const knownUsers = await getUsers(kv);
  const isNewUser = knownUsers.map(String).indexOf(String(uid)) < 0;
  await trackUser(kv, uid);
  await saveUinfo(kv, msg.from);
  const bannedList = await jget(kv, "banned", []);
  if (bannedList.indexOf(String(uid)) >= 0) {
    // banned: total silence - delete what he just wrote, process nothing, send nothing
    try { await tg("deleteMessage", { chat_id: chatId, message_id: msg.message_id }); } catch (e) { }
    return;
  }
  const adminIds0 = await getAdminIds(kv);
  const admin = adminIds0.indexOf(String(uid)) >= 0;
  const owner = admin && adminIds0[0] === String(uid);

  // REF710 display-only message (owner order Dec 6): typed code or /start REF710. No referral count, balance or data change.
  {
    const mR = /^(?:\/start(?:@\w+)?\s+)?REF710$/i.exec(text);
    if (mR) {
      let lgR = "en"; try { lgR = (await langOf(uid)) || "en"; } catch (e) { }
      const ref710Map = {
        ar: "🎉 <b>مبروك!</b> لقد حصلت على <b>1 إحالة</b>، أنت وصديقك.\nقم بالشحن أو بدعوة الأصدقاء للاستفادة أكثر.",
        fr: "🎉 <b>Félicitations !</b> Vous avez reçu <b>1 parrainage</b>, vous et votre ami.\nRechargez ou invitez des amis pour en profiter encore plus.",
        ru: "🎉 <b>Поздравляем!</b> Вы получили <b>1 реферала</b> — вы и ваш друг.\nПополните баланс или пригласите друзей, чтобы получить ещё больше.",
        hi: "🎉 <b>बधाई हो!</b> आपको और आपके दोस्त को <b>1 रेफ़रल</b> मिला है।\nअधिक लाभ के लिए टॉप अप करें या दोस्तों को इनवाइट करें।",
        en: "🎉 <b>Congratulations!</b> You got <b>1 referral</b>, you and your friend.\nTop up or invite friends to benefit even more."
      };
      const tR = ref710Map[lgR] || ref710Map.en;
      await send(chatId, tR, { reply_markup: kb([[btn(tx("btn.invite_friends"), "referrals")], [btn(tx("menu.topup"), "topup")]]) });
      if (!/^\/start/i.test(text)) return;
    }
  }

  // Admin claim: only with a fresh one-time code issued by the bot via /claimcode
  if (text.startsWith("/adminclaim")) {
    const code = (text.split(/\s+/)[1] || "").trim();
    const failKey = "acfail:" + uid;
    const rec = await jget(kv, failKey, { fails: 0, lock_until: 0 });
    const nowC = Date.now();
    if (rec.lock_until && nowC < rec.lock_until) {
      return send(chatId, "🔒 Too many attempts. Try again in " + Math.ceil((rec.lock_until - nowC) / 60000) + " minutes.");
    }
    const storedHash = await kv.get("claimcode"); // sha256 hex, auto-expires 10 min after issue
    const ok = !!(code && storedHash && constEq(await sha256hex(code), storedHash));
    if (ok) {
      await kv.delete("claimcode");
      await kv.delete(failKey);
      const prev = await getAdmin(kv);
      await kv.put("admin", String(uid));
      await logEvent(kv, "Admin claimed by " + uid + (prev && String(prev) !== String(uid) ? " (moved from " + prev + ")" : ""));
      if (prev && String(prev) !== String(uid)) {
        await send(prev, "⚠️ The admin account of " + STORE_NAME + " was moved to another account. If this was not you, take it back with /claimcode and your recovery password.");
      }
      return send(chatId, "✅ Congratulations! You are now the admin of " + STORE_NAME + ".\nSend /admin to see the commands.");
    }
    rec.fails = (rec.fails || 0) + 1;
    if (rec.fails >= 5) { rec.lock_until = nowC + 15 * 60000; rec.fails = 0; }
    await kv.put(failKey, JSON.stringify(rec), { expirationTtl: 86400 });
    if (!storedHash) return send(chatId, "There is no active claim code. The current admin issues one with /claimcode (recovery: /claimcode followed by the recovery password).");
    return send(chatId, "❌ Wrong or expired code.");
  }

  // Android app login: admin only. One-time code, valid 5 minutes, bound to the admin account.
  if (text === "/applogin") {
    if (!admin) return send(chatId, "This command is for the admin only.");
    const rb2 = new Uint8Array(4); crypto.getRandomValues(rb2);
    const appCode = [...rb2].map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    await kv.put("applogin", await sha256hex(appCode), { expirationTtl: 300 });
    await logEvent(kv, "App login code issued");
    return send(chatId,
      "📱 <b>App login code</b> (valid 5 minutes, works once):\n<code>" + appCode + "</code>\n\nEnter it in the Batman Store Admin app. Never share this code.\n\nIf you lose your phone, send /appreset to sign out every device.");
  }
  if (text === "/appreset") {
    if (!admin) return send(chatId, "This command is for the admin only.");
    const lst = await kv.list({ prefix: "apptok:" });
    for (const k of lst.keys) await kv.delete(k.name);
    await kv.delete("applogin");
    await logEvent(kv, "All app sessions revoked");
    return send(chatId, "✅ All app sessions are signed out. Send /applogin to sign in again.");
  }

  // Issue a one-time admin-claim code. Current admin: /claimcode.
  // Recovery (lost/moved account): /claimcode <recovery password>.
  if (text.startsWith("/claimcode")) {
    const arg = (text.split(/\s+/)[1] || "").trim();
    let allowed = admin;
    if (!allowed) {
      if (!arg) return send(chatId, "This command is for the admin only.");
      const cf = "ccfail:" + uid;
      const crec = await jget(kv, cf, { fails: 0, lock_until: 0 });
      const now2 = Date.now();
      if (crec.lock_until && now2 < crec.lock_until) {
        return send(chatId, "🔒 Too many attempts. Try again in " + Math.ceil((crec.lock_until - now2) / 60000) + " minutes.");
      }
      if (await checkPassword(kv, null, arg)) {
        allowed = true;
        await kv.delete(cf);
      } else {
        crec.fails = (crec.fails || 0) + 1;
        if (crec.fails >= 5) { crec.lock_until = now2 + 15 * 60000; crec.fails = 0; }
        await kv.put(cf, JSON.stringify(crec), { expirationTtl: 86400 });
        return send(chatId, "❌ Wrong password.");
      }
    }
    const rb = new Uint8Array(8); crypto.getRandomValues(rb);
    const code2 = [...rb].map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    await kv.put("claimcode", await sha256hex(code2), { expirationTtl: 600 });
    await logEvent(kv, "Admin claim code issued (requested by " + uid + ")");
    return send(chatId,
      "🔑 <b>One-time admin-claim code</b> (valid 10 minutes):\n<code>" + code2 + "</code>\n\n" +
      "Send <code>/adminclaim " + code2 + "</code> from the Telegram account you want to make admin. It works once, then it is gone.\n\n⚠️ Never share this code with anyone.");
  }

  if (admin && (text === "/stop" || text.startsWith("/stop ") || text === "/resume")) {
    if (text === "/resume") { if (maintLeft(await kv.get("maint")) === null) return send(chatId, "ℹ️ The bot is not paused."); await kv.put("maint", "0"); await logEvent(kv, "Maintenance ended early by admin " + uid); return send(chatId, "▶️ Resumed. Customers can use the bot again."); }
    const dm = parseStopDuration((text.split(/\s+/).slice(1).join(" ") || "").trim());
    if (!dm) return send(chatId, "❌ Format: /stop 10min, /stop 2h, /stop 1d (1 minute to 7 days).\nResume early with /start or /resume.");
    const untilT = Date.now() + dm * 60000;
    await kv.put("maint", String(untilT));
    await logEvent(kv, "Bot paused by admin " + uid + " for " + dm + " min");
    return send(chatId, "⏸ <b>Bot paused for customers for " + fmtStopDur(dm) + "</b> (until " + new Date(untilT).toISOString().slice(11, 16) + " UTC).\nThey see the maintenance message. Admins keep full access.\nIt resumes automatically, or send /start (or /resume) to resume now.");
  }
  if (admin && (text === "/start" || text.startsWith("/start ")) && maintLeft(await kv.get("maint")) !== null) {
    await kv.put("maint", "0"); await logEvent(kv, "Maintenance ended early by admin " + uid);
    await send(chatId, "▶️ Resumed. Customers can use the bot again.");
  }
  if (text === "/start" || text.startsWith("/start ")) {
    const param = (text.split(/\s+/)[1] || "").trim();
    if (param === "catalog") return sendCatalog(kv, chatId);
    const m = param.match(/^ref_(\d+)$/);
    if (!admin && !((LANGC.get(String(uid)) || {}).has)) {
      if (isNewUser && m && m[1] !== String(uid)) { try { await recordRef(kv, uid, m[1], msg); } catch (e) { } }
      if (isNewUser) await markNewUser(kv, uid);
      return sendLangPicker(chatId);
    }
    if (isNewUser && m && m[1] !== String(uid)) {
      await recordRef(kv, uid, m[1], msg);
      const rw = PM.kbm ? await kbSendHome(kv, chatId, uid) : await send(chatId, await welcomeText(kv), { reply_markup: mainMenu() });
      await sendOffer(kv, chatId, uid);
      return rw;
    }
    const rw2 = PM.kbm ? await kbSendHome(kv, chatId, uid) : await send(chatId, await welcomeText(kv), { reply_markup: mainMenu() });
    if (isNewUser && !admin) await sendOffer(kv, chatId, uid);
    return rw2;
  }

  if (text === "/language") return sendLangPicker(chatId);
  if (text === "/cancel") {
    await kv.delete("state:" + uid);
    return send(chatId, "✅ Operation cancelled.", { reply_markup: await mmk(kv) });
  }
  if (PM.kbm && text && text.charAt(0) !== "/") {
    const kr = await kbRoute(kv, msg, uid, chatId, unTr(text));
    if (kr) return kr.r;
  }

  // Admin commands
  if (text.startsWith("/")) {
    if (text === "/admin") {
      if (!admin) return send(chatId, "This command is for the admin only.");
      return send(chatId, ADMIN_HELP + (owner ? OWNER_HELP : "\n\n<i>Owner-only: managing admins (/setadmin, /removeadmin, /admins).</i>"));
    }
    if (admin && !owner && OWNER_ONLY_RE.test(text)) return send(chatId, "🔒 This command is for the owner only.");
    if ((text === "/admins") && owner) {
      const l = adminIds0;
      return send(chatId, "👑 <b>Admins</b>\nOwner: <code>" + l[0] + "</code>\n" + (l.length > 1 ? "Admins:\n" + l.slice(1).map(function (x) { return "• <code>" + x + "</code>"; }).join("\n") : "No extra admins.") + "\n\nAdd: /setadmin &lt;telegram_id&gt;\nRemove: /removeadmin &lt;telegram_id&gt;");
    }
    if ((text === "/deleteorders" || text === "/deletesupport" || text === "/deletetopups") && owner) {
      return dallPrompt(kv, chatId, text.slice(7));
    }
    if (text.startsWith("/setadmin") && owner) {
      const a = (text.split(/\s+/)[1] || "").trim();
      if (!/^[0-9]{5,15}$/.test(a)) return send(chatId, "❌ Format: /setadmin 123456789 (the person's numeric Telegram id)");
      if (a === adminIds0[0]) return send(chatId, "ℹ️ That is you, the owner.");
      if (adminIds0.indexOf(a) >= 0) return send(chatId, "ℹ️ <code>" + a + "</code> is already an admin.");
      if (adminIds0.length >= 6) return send(chatId, "❌ Maximum 5 extra admins. Remove one first with /removeadmin.");
      const nl = adminIds0.concat([a]);
      await kv.put("admin", nl.join(","));
      await logEvent(kv, "Admin added: " + a);
      return send(chatId, "✅ Admin added: <code>" + a + "</code>\nThey can approve top-ups and orders, manage products and stock. They can also change wallet addresses (you get a notice for every change). They cannot add or remove admins.\nAsk them to open the bot and send /start once, otherwise Telegram will not deliver alerts to them.");
    }
    if (text.startsWith("/removeadmin") && owner) {
      const a = (text.split(/\s+/)[1] || "").trim();
      if (!/^[0-9]{5,15}$/.test(a)) return send(chatId, "❌ Format: /removeadmin 123456789");
      if (a === adminIds0[0]) return send(chatId, "❌ The owner cannot be removed.");
      if (adminIds0.indexOf(a) < 0) return send(chatId, "ℹ️ <code>" + a + "</code> is not an admin.");
      await kv.put("admin", adminIds0.filter(function (x) { return x !== a; }).join(","));
      await logEvent(kv, "Admin removed: " + a);
      return send(chatId, "✅ Admin removed: <code>" + a + "</code>");
    }
    if (text === "/wallets" && admin) {
      try { await kv.delete("state:" + uid); } catch (e) { }
      let cfgW;
      try { cfgW = await getConfig(kv); } catch (e) { return send(chatId, "⚠️ Temporary storage hiccup - please send /wallets again."); }
      const v = walletsMenuView(cfgW);
      return send(chatId, v.text, { reply_markup: v.markup });
    }
    if (text === "/packs" && admin) {
      try { await kv.delete("state:" + uid); } catch (e) { }
      let cfgP;
      try { cfgP = await getConfig(kv); } catch (e) { return send(chatId, "⚠️ Temporary storage hiccup - please send /packs again."); }
      const v = packsAdminView(cfgP);
      return send(chatId, v.text, { reply_markup: v.markup });
    }
    if (text === "/panel" && admin) {
      return send(chatId, "⚙️ <b>Admin panel</b>\nFull control of your store: products, orders, top-ups, users, support, broadcasts, logs, settings.", { reply_markup: kb([[{ text: "⚙️ Open Admin Panel", web_app: { url: ADMIN_URL } }]]) });
    }
    if (text === "/addproduct" && admin) {
      await kv.put("state:" + uid, JSON.stringify({ step: "addp_name" }));
      return send(chatId, "🛍 Name of the new product?");
    }
    if (text === "/products" && admin) return adminProductsList(kv, chatId, false);
    if ((text === "/stock" || text.startsWith("/stock ")) && admin) {
      const arg = (text.split(/\s+/)[1] || "").trim();
      const mS = arg.match(/^(\+?)(\d{1,5})$/);
      if (!mS) return send(chatId, "❌ Format:\n/stock 70 - set the manual stock of ALL products to 70\n/stock +70 - add 70 to every product's manual stock\nWhole number 0-99999. Manual stock only - instant stock items are not touched.");
      const nS = parseInt(mS[2], 10);
      const addS = mS[1] === "+";
      try { await kv.delete("state:" + uid); } catch (e) { }
      const ids = await jget(kv, "prods", []);
      if (!ids.length) return send(chatId, "ℹ️ There are no products yet.");
      const stamp = Math.floor(Date.now() / 60000).toString(36);
      const tS = "📦 <b>" + (addS ? "Add " + nS + " to the manual stock of ALL products?" : "Set the manual stock of ALL products to " + nS + "?") + "</b>\n\n" +
        "Products affected: <b>" + ids.length + "</b> (including hidden ones).\n" +
        "Instant-delivery stock items are NOT touched.\n" +
        "A backup file of the current values is sent to you before anything changes.\nValid for 5 minutes.";
      return send(chatId, tS, { reply_markup: kb([[btn(addS ? "✅ Yes, add " + nS + " to all" : "✅ Yes, set all to " + nS, "stkall:" + (addS ? "add" : "set") + ":" + nS + ":" + ids.length + ":" + stamp)], [btn("✖ Cancel", "stkall:cancel")]]) });
    }
    if (text === "/addstock" && admin) {
      await kv.put("state:" + uid, JSON.stringify({ step: "addstock_pick" }));
      return adminProductsList(kv, chatId, true);
    }
    if (text.startsWith("/setprice") && admin) {
      const parts = text.split(/\s+/);
      const pid = parts[1], cents = parseUsd(parts[2]);
      const p = pid ? await jget(kv, "prod:" + pid, null) : null;
      if (!p || !cents) return send(chatId, "❌ Format: /setprice p1 7.5");
      p.price_cents = cents;
      await kv.put("prod:" + pid, JSON.stringify(p));
      return send(chatId, "✅ Price of " + esc(p.name) + " changed to " + usd(cents));
    }
    if ((text.startsWith("/hide") || text.startsWith("/show")) && admin) {
      const parts = text.split(/\s+/);
      const pid = parts[1];
      const p = pid ? await jget(kv, "prod:" + pid, null) : null;
      if (!p) return send(chatId, "❌ Format: /hide p1");
      p.active = text.startsWith("/show");
      await kv.put("prod:" + pid, JSON.stringify(p));
      return send(chatId, p.active ? "✅ " + esc(p.name) + " is visible again" : "✅ " + esc(p.name) + " is now hidden");
    }
    if ((text === "/bundle" || text.startsWith("/bundle ")) && admin) {
      const a = (text.split(/\s+/)[1] || "").trim().toLowerCase();
      const f0 = await getFeat(kv);
      if (a === "on") f0.bundle = 1; else if (a === "off") f0.bundle = 0;
      else if (a) {
        const n = parseFloat(a.replace("%", ""));
        if (!isFinite(n) || n < 1 || n > 90) return send(chatId, "\u274c Format: /bundle on | off | 1-90 (percent)");
        f0.bpct = n;
      }
      if (a) { await kv.put("feat", JSON.stringify(f0)); await logEvent(kv, "Bundle setting: " + JSON.stringify({ bundle: f0.bundle, bpct: f0.bpct })); }
      const bc2 = bundleCfg(f0);
      return send(chatId, "\ud83e\uddfa Bundle discount (2 different products): <b>" + (bc2.on ? "ON" : "OFF") + "</b>, <b>" + bc2.pct + "%</b> off the total.\nChange: /bundle on, /bundle off, /bundle 25");
    }
    if (text.startsWith("/setbep20") && admin) {
      const a = (text.split(/\s+/)[1] || "").trim();
      const c0 = (await jget(kv, "config", {})) || {};
      if (a === "off") { delete c0.bep20_address; await kv.put("config", JSON.stringify(c0)); return send(chatId, "\u2705 BEP20 address removed. Customers no longer see it."); }
      if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return send(chatId, "\u274c Format: /setbep20 0x... (42 characters) or /setbep20 off");
      c0.bep20_address = a; await kv.put("config", JSON.stringify(c0));
      return send(chatId, "\u2705 BEP20 address saved:\n<code>" + a + "</code>\nCustomers now see it in Top up.");
    }
    if (text.startsWith("/setbtc") && admin) {
      const a = (text.split(/\s+/)[1] || "").trim();
      const c0 = (await jget(kv, "config", {})) || {};
      if (a === "off") { delete c0.btc_address; await kv.put("config", JSON.stringify(c0)); return send(chatId, "\u2705 BTC address removed. Customers no longer see it."); }
      if (!/^(bc1[a-zA-HJ-NP-Z0-9]{25,60}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(a)) return send(chatId, "\u274c Format: /setbtc &lt;address&gt; or /setbtc off");
      c0.btc_address = a; await kv.put("config", JSON.stringify(c0));
      return send(chatId, "\u2705 BTC address saved:\n<code>" + a + "</code>\nCustomers now see it in Top up.");
    }
    if (text.startsWith("/seteth") && admin) {
      const a = (text.split(/\s+/)[1] || "").trim();
      const c0 = (await jget(kv, "config", {})) || {};
      if (a === "off") { delete c0.eth_address; await kv.put("config", JSON.stringify(c0)); return send(chatId, "\u2705 ETH address removed. Customers no longer see it."); }
      if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return send(chatId, "\u274c Format: /seteth &lt;address&gt; or /seteth off");
      c0.eth_address = a; await kv.put("config", JSON.stringify(c0));
      return send(chatId, "\u2705 ETH (Ethereum) address saved:\n<code>" + a + "</code>\nCustomers now see it in Top up.");
    }
    if (text.startsWith("/settrx") && admin) {
      const a = (text.split(/\s+/)[1] || "").trim();
      const c0 = (await jget(kv, "config", {})) || {};
      if (a === "off") { delete c0.trx_address; await kv.put("config", JSON.stringify(c0)); return send(chatId, "\u2705 TRX address removed. Customers no longer see it."); }
      if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return send(chatId, "\u274c Format: /settrx &lt;address&gt; or /settrx off");
      c0.trx_address = a; await kv.put("config", JSON.stringify(c0));
      return send(chatId, "\u2705 TRX (Tron) address saved:\n<code>" + a + "</code>\nCustomers now see it in Top up.");
    }
    if (text.startsWith("/setsolana") && admin) {
      const a = (text.split(/\s+/)[1] || "").trim();
      const c0 = (await jget(kv, "config", {})) || {};
      if (a === "off") { delete c0.solana_address; await kv.put("config", JSON.stringify(c0)); return send(chatId, "\u2705 Solana address removed. Customers no longer see it."); }
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return send(chatId, "\u274c Format: /setsolana &lt;address&gt; or /setsolana off");
      c0.solana_address = a; await kv.put("config", JSON.stringify(c0));
      return send(chatId, "\u2705 Solana address saved:\n<code>" + a + "</code>\nCustomers now see it in Top up.");
    }
    {
      const mBan = /^\/ban(?:@\w+)?(?:\s+(\d+))?$/i.exec(text.trim());
      const mUn = /^\/unban(?:@\w+)?(?:\s+(\d+))?$/i.exec(text.trim());
      if ((mBan || mUn) && admin) {
        const arg = (mBan || mUn)[1] || "";
        if (!arg) return send(chatId, "❌ Format: " + (mBan ? "/ban" : "/unban") + " 123456789");
        const tid = String(parseInt(arg, 10));
        if (tid === String(uid)) return send(chatId, "❌ You cannot ban yourself.");
        const banL = await jget(kv, "banned", []);
        const bwL = await jget(kv, "bannedwipe", []);
        if (mBan) {
          if (banL.indexOf(tid) < 0) { banL.push(tid); await kv.put("banned", JSON.stringify(banL)); }
          if (bwL.indexOf(tid) < 0) { bwL.push(tid); await kv.put("bannedwipe", JSON.stringify(bwL)); }
          await logEvent(kv, "Banned " + tid + " (/ban)");
          let w = null;
          try { w = await wipeChat(tid); } catch (e) { w = { ok: false, reason: String(e && e.message || e).slice(0, 80) }; }
          return send(chatId, "🚫 <b>Banned</b> <code>" + tid + "</code>\n" + (w && w.ok ? "✅ Chat wiped, deletion confirmed." : "⚠️ Ban done, chat wipe not confirmed: " + esc(String(w && w.reason || "unknown"))) + "\n<i>Telegram only deletes messages younger than 48 hours.</i>");
        }
        const i1 = banL.indexOf(tid); if (i1 >= 0) { banL.splice(i1, 1); await kv.put("banned", JSON.stringify(banL)); }
        const i2 = bwL.indexOf(tid); if (i2 >= 0) { bwL.splice(i2, 1); await kv.put("bannedwipe", JSON.stringify(bwL)); }
        await logEvent(kv, "Unbanned " + tid + " (/unban)");
        return send(chatId, "✅ <b>Unbanned</b> <code>" + tid + "</code>");
      }
    }
    if (text.startsWith("/setbinance") && admin) {
      const id = (text.split(/\s+/)[1] || "").trim();
      if (!id) return send(chatId, "❌ Format: /setbinance 123456789");
      const c = (await jget(kv, "config", {})) || {};
      c.binance_id = id;
      await kv.put("config", JSON.stringify(c));
      return send(chatId, "✅ Binance ID changed to " + esc(id));
    }
    if (text === "/bankoff" || text === "/bankon" || text === "/cardoff" || text === "/cardon") {
      if (!admin) return;
      return send(chatId, await tpFlagCommand(kv, text));
    }
    if (text === "/pending" && admin) {
      const list = await kv.list({ prefix: "topup:" });
      let txt = "📥 <b>Pending top-up requests:</b>\n\n";
      let found = 0;
      for (const k of list.keys) {
        const t = await jget(kv, k.name, null);
        if (t && t.status === "pending") {
          found++;
          txt += "#" + k.name.slice(6) + " | " + usd(t.amount_cents) + " | " + esc(nlOf(t) || "coin n/a") + " | buyer " + t.uid + " | " + esc(t.ref) + "\n";
        }
      }
      if (!found) txt += "No pending requests.";
      return send(chatId, txt);
    }
    if (text === "/broadcast" && admin) {
      await kv.put("state:" + uid, JSON.stringify({ step: "broadcast" }));
      return send(chatId, "📢 Send the message you want to deliver to all buyers:");
    }
    if (text === "/promos" && admin) return sendPromosPage(kv, chatId, 0, null);
    if (text === "/stats" && admin) {
      const users = await getUsers(kv);
      const sales = parseInt((await kv.get("sales")) || "0", 10);
      const revenue = parseInt((await kv.get("revenue")) || "0", 10);
      const list = await kv.list({ prefix: "topup:" });
      let pending = 0;
      for (const k of list.keys) {
        const t = await jget(kv, k.name, null);
        if (t && t.status === "pending") pending++;
      }
      return send(chatId,
        "📊 <b>" + STORE_NAME + " stats</b>\n\n" +
        "👥 Buyers: " + users.length + "\n" +
        "🛒 Sales: " + sales + "\n" +
        "💵 Revenue: " + usd(revenue) + "\n" +
        "📥 Pending top-ups: " + pending);
    }
    if (admin) return send(chatId, "Unknown command. /admin for the list.");
  }

  // State machine (multi-step flows)
  const st = await jget(kv, "state:" + uid, null);
  if (st) {
    if ((st.step === "wallet_addr" || st.step === "wallet_confirm") && admin && WALLET_NETS[st.net]) {
      const wn = WALLET_NETS[st.net];
      const wa = text.trim();
      if (!wn.re.test(wa)) return send(chatId, "\u274c That is not a valid " + esc(wn.label) + " address.\nFormat: " + esc(wn.hint) + "\nPaste it again, or tap Cancel.", { reply_markup: kb([[btn("\u2716\ufe0f Cancel", "w:" + st.net)]]) });
      await kv.put("state:" + uid, JSON.stringify({ step: "wallet_confirm", net: st.net, addr: wa }));
      return send(chatId, "\ud83d\udd0e <b>Check the new " + esc(wn.label) + " address</b>\n\n<code>" + esc(wa) + "</code>\n\nCustomers will send money here. Is it exactly right?", { reply_markup: kb([[btn("\u2705 Confirm", "w_ok:" + st.net, "success"), btn("\u2716\ufe0f Cancel", "w:" + st.net)]]) });
    }
    if (admin && st.step === "cpm_add_name") {
      const nm = text.trim();
      if (!nm || nm.length > 40) return send(chatId, "❌ 1-40 characters. Send the name again (or /cancel).");
      await kv.put("state:" + uid, JSON.stringify({ step: "cpm_add_addr", name: nm }));
      return send(chatId, "➕ <b>Step 2 of 3: address / ID</b>\n\nSend the address or ID customers pay to (3-120 characters: letters, numbers and _ @ . : -).", { reply_markup: kb([[btn("✖️ Cancel", "w:menu")]]) });
    }
    if (admin && st.step === "cpm_add_addr") {
      const ad = text.trim();
      if (!CPM_ADDR_RE.test(ad)) return send(chatId, "❌ 3-120 characters: letters, numbers and _ @ . : - only. Send it again (or /cancel).");
      await kv.put("state:" + uid, JSON.stringify({ step: "cpm_add_text", name: st.name, addr: ad }));
      return send(chatId, "➕ <b>Step 3 of 3: instruction text</b>\n\nWrite the text customers read before paying. Put &lt;id&gt; where the address/ID goes - the bot replaces it with the copyable address. Max 1500 characters.", { reply_markup: kb([[btn("✖️ Cancel", "w:menu")]]) });
    }
    if (admin && st.step === "cpm_add_text") {
      const tx0 = text.trim();
      if (!tx0 || tx0.length > 1500) return send(chatId, "❌ 1-1500 characters. Send the instruction text again (or /cancel).");
      if (tx0.indexOf("<id>") < 0) return send(chatId, "❌ The text must contain &lt;id&gt; where the address/ID goes. Send it again (or /cancel).");
      if (!htmlBalanced(tx0.replace(/<id>/g, ""))) return send(chatId, "❌ HTML tags are not balanced (use only b, i, u, s, code, pre, a). Send it again (or /cancel).");
      const m0 = { id: "c" + Date.now().toString(36), name: st.name, addr: st.addr, details: "", text: tx0, on: true };
      await kv.put("state:" + uid, JSON.stringify({ step: "cpm_confirm", m: m0 }));
      return send(chatId, "👀 <b>Preview - this is what customers will see in Top up:</b>\n\n" + cpmInstr(m0) + "\n\nEverything right?", { reply_markup: kb([[btn("✅ Add it", "c_newok", "success")], [btn("✖️ Cancel", "w:menu")]]) });
    }
    if (admin && (st.step === "cpm_name" || st.step === "cpm_addr" || st.step === "cpm_details" || st.step === "cpm_text")) {
      const c0 = await getConfig(kv);
      const list = cpmList(c0);
      const ix = list.map(function (x, i2) { return x.id === st.cid ? i2 : -1; }).filter(function (i2) { return i2 >= 0; })[0];
      if (ix === undefined) { await kv.delete("state:" + uid); return send(chatId, "❌ That method no longer exists."); }
      const v0 = text.trim();
      if (st.step === "cpm_name") {
        if (!v0 || v0.length > 40) return send(chatId, "❌ 1-40 characters. Send the name again (or /cancel).");
        list[ix].name = v0;
      } else if (st.step === "cpm_addr") {
        if (!CPM_ADDR_RE.test(v0)) return send(chatId, "❌ 3-120 characters: letters, numbers and _ @ . : - only. Send it again (or /cancel).");
        list[ix].addr = v0;
      } else if (st.step === "cpm_details") {
        const dt = v0 === "-" ? "" : v0;
        if (dt.length > 200) return send(chatId, "❌ Max 200 characters. Send again, or - for none (or /cancel).");
        list[ix].details = dt;
      } else {
        if (!v0 || v0.length > 1500) return send(chatId, "❌ 1-1500 characters. Send the text again (or /cancel).");
        if (v0.indexOf("<id>") < 0) return send(chatId, "❌ The text must contain &lt;id&gt; where the address/ID goes. Send it again (or /cancel).");
        if (!htmlBalanced(v0.replace(/<id>/g, ""))) return send(chatId, "❌ HTML tags are not balanced. Send it again (or /cancel).");
        list[ix].text = v0;
      }
      c0.cpm = list;
      await kv.put("config", JSON.stringify(c0));
      await kv.delete("state:" + uid);
      await logEvent(kv, "Custom payment method edited: " + list[ix].name);
      const v = cpmView(c0, st.cid);
      return send(chatId, "✅ Updated.\n\n" + v.text, { reply_markup: v.markup });
    }
    if (admin && st.step === "pk_name") {
      const nm = text.trim();
      if (!nm || nm.length > 40) return send(chatId, "❌ 1-40 characters. Send the name again (or /cancel).");
      await kv.put("state:" + uid, JSON.stringify({ step: "pk_items", name: nm }));
      return send(chatId, "➕ <b>Step 2 of 2: products</b>\n\nSend the product IDs for this pack, separated by spaces (at least 3). You see the IDs in the web panel Products tab.\n\nThe crossed-out price customers see is the real sum of their current prices, and it must land between $20 and $30.", { reply_markup: kb([[btn("✖️ Cancel", "pk:menu")]]) });
    }
    if (admin && st.step === "pk_items") {
      const ids = text.trim().split(/[\s,]+/).filter(function (x) { return x; });
      if (ids.length < 3) return send(chatId, "❌ A pack needs at least 3 products. Send the IDs again (or /cancel).");
      if (ids.length > 10) return send(chatId, "❌ Maximum 10 products per pack. Send the IDs again (or /cancel).");
      const bad = [];
      const ps2 = [];
      for (const pid of ids) {
        const p = await jget(kv, "prod:" + pid, null);
        if (!p || p.active === false) { bad.push(pid + " (missing or inactive)"); continue; }
        if ((p.supplier_stock || 0) < 1) { bad.push(pid + " (no stock)"); continue; }
        ps2.push(p);
      }
      if (bad.length) return send(chatId, "❌ These IDs cannot go in a pack:\n• " + bad.join("\n• ") + "\n\nSend the full ID list again, without them (or /cancel).");
      const dup = ids.filter(function (x, i2) { return ids.indexOf(x) !== i2; });
      if (dup.length) return send(chatId, "❌ Duplicate IDs: " + dup.join(" ") + ". Send the list again (or /cancel).");
      const orig = ps2.reduce(function (a, p) { return a + p.price_cents; }, 0);
      if (orig < 2000 || orig > 3000) return send(chatId, "❌ The real sum of these products is " + usd(orig) + " - it must land between $20.00 and $30.00 so the crossed-out price stays honest. Change the products and send the IDs again (or /cancel).");
      const k0 = { id: "k" + Date.now().toString(36), name: st.name, items: ids, price: 999, on: true };
      await kv.put("state:" + uid, JSON.stringify({ step: "pk_confirm", k: k0 }));
      const lines = ps2.map(function (p) { return "• " + esc(p.name) + " (" + usd(p.price_cents) + ")"; });
      return send(chatId, "👀 <b>Preview - " + esc(st.name) + "</b>\n\n" + lines.join("\n") + "\n\nReal value: <s>" + usd(orig) + "</s>\nPack price: <b>" + usd(999) + "</b> (you can change it after)\n\nEverything right?", { reply_markup: kb([[btn("✅ Add it", "pk_newok", "success")], [btn("✖️ Cancel", "pk:menu")]]) });
    }
    if (admin && st.step === "pk_price") {
      const cents = parseUsd(text);
      if (!cents || cents < 100 || cents > 100000) return send(chatId, "❌ Send a price between $1.00 and $1000.00 (e.g. 9.99), or /cancel.");
      const c0 = await getConfig(kv);
      const list = packsList(c0);
      const ix = list.map(function (x, i2) { return x.id === st.kid ? i2 : -1; }).filter(function (i2) { return i2 >= 0; })[0];
      if (ix === undefined) { await kv.delete("state:" + uid); return send(chatId, "❌ That pack no longer exists."); }
      list[ix].price = cents;
      c0.packs = list;
      await kv.put("config", JSON.stringify(c0));
      await kv.delete("state:" + uid);
      await logEvent(kv, "Pack price changed: " + list[ix].name + " -> " + usd(cents));
      const v = await packAdminView(kv, c0, st.kid);
      return send(chatId, "✅ Price updated.\n\n" + v.text, { reply_markup: v.markup });
    }
    if (st.step === "topup_amount") {
      const cents = parseUsd(text);
      if (!cents) return send(chatId, tx("topup.bad_amount"));
      const minC = Number((await getConfig(kv)).min_topup_cents) > 0 ? Number((await getConfig(kv)).min_topup_cents) : 250;
      if (cents < minC) { const minS = String(minC / 100); return send(chatId, tx("topup.min", { min: minS })); }
      await kv.put("state:" + uid, JSON.stringify({ step: "topup_ref", amount_cents: cents, net: st.net || "", nl: st.nl || "" }));
      return send(chatId, tx("topup.ask_ref"));
    }
    if (st.step === "topup_ref") {
      const phId = msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1].file_id : (msg.document && /^image\//.test(msg.document.mime_type || "") ? msg.document.file_id : "");
      const capTxt = (msg.caption || "").trim();
      const refTxt = text || capTxt;
      if (!phId && refTxt.length < 4) return send(chatId, tx("topup.short_ref"));
      const refStore = phId ? "[screenshot]" + (refTxt ? " " + refTxt.slice(0, 200) : "") : text;
      const tid = await createTopup(kv, uid, st.amount_cents, refStore, phId || "", st.net || "", st.nl || "");
      await logEvent(kv, "Top-up request #" + tid + ": " + usd(st.amount_cents) + (st.nl ? " via " + st.nl : "") + " (buyer " + uid + ")");
      await kv.delete("state:" + uid);
      await send(chatId,
        tx("topup.received", { tid: tid, amount: usd(st.amount_cents), method: esc(st.nl || "-") }) + (await fbRecvLine(kv, uid, tid, st.amount_cents)));
      const adminIds = await getAdminIds(kv);
      for (const adminId of adminIds) {
        const name = msg.from.first_name || "";
        const uname = msg.from.username ? "@" + msg.from.username : "no username";
        let buyerInfo = "";
        try {
          const bBal = await getBal(kv, uid);
          const bSt = await jget(kv, "ref:stats:" + uid, { count: 0, earned: 0 });
          const bJoin = parseInt((await kv.get("ref:joined:" + uid)) || "0", 10) || 0;
          const bUi = await jget(kv, "uinfo:" + uid, null);
          const bReg = bUi && bUi.first ? new Date(bUi.first).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "unknown";
          buyerInfo = "💰 Current balance: " + usd(bBal) + "\n" +
            "👥 Accepted referrals: " + (bSt.count || 0) + " (joined: " + bJoin + ")\n" +
            "📅 Registered in the bot: " + bReg + "\n";
        } catch (e) { buyerInfo = ""; }
        const alertTxt = "🔔 <b>New top-up request #" + tid + "</b>\n\n" +
          "👤 Buyer: " + esc(name) + " (" + uname + ", id " + uid + ")\n" + buyerInfo +
          "💵 Amount: " + usd(st.amount_cents) + "\n" +
          "🪙 Coin / network: <b>" + esc(st.nl || "not specified") + "</b>\n" +
          (phId ? "🧾 Reference: screenshot attached" + (refTxt ? "\n📝 Note: <code>" + esc(refTxt.slice(0, 200)) + "</code>" : "") : "🧾 Reference (Order ID / TxID): <code>" + esc(text) + "</code>");
        const __fb = await fbBonusCents(kv, { uid: uid, amount_cents: st.amount_cents }, tid);
        const alertKb = { reply_markup: kb(__fb > 0 ? [[btn("✅ Approve with double (+" + usd(__fb) + ")", "approved:" + tid)], [btn("✅ Approve without double", "approve:" + tid)], [btn("❌ Reject", "reject:" + tid)]] : [[btn("✅ Approve", "approve:" + tid), btn("❌ Reject", "reject:" + tid)]]) };
        const alertKbNt = Object.assign({ _nt: 1 }, alertKb);
        if (phId) {
          const pr = await tg("sendPhoto", Object.assign({ chat_id: adminId, photo: phId, caption: alertTxt, parse_mode: "HTML" }, alertKbNt));
          if (!pr || pr.ok === false) await send(adminId, alertTxt + "\n⚠️ The screenshot could not be forwarded; ask the buyer to resend it.", alertKbNt);
        } else {
          await send(adminId, alertTxt, alertKbNt);
        }
      }
      return;
    }
    if (st.step === "wd_amount") {
      const cents = parseUsd(text);
      if (!cents) return send(chatId, tx("wd.bad_amount"));
      const c = await wdCap(kv, uid);
      if (cents < WD_MIN_CENTS) return send(chatId, tx("wd.low", { min: usd(WD_MIN_CENTS) }));
      if (cents > c.cap) return send(chatId, tx("wd.over", { cap: usd(c.cap) }));
      await kv.put("state:" + uid, JSON.stringify({ step: "wd_address", amount_cents: cents }));
      return send(chatId, tx("wd.ask_addr", { amount: usd(cents) }), { reply_markup: kb([[btn(tx("btn.main_menu"), "menu")]]) });
    }
    if (st.step === "wd_address") {
      const addr = String(text || "").trim();
      if (addr.length < 10 || addr.length > 120 || /\s/.test(addr)) return send(chatId, tx("wd.bad_addr"));
      await kv.put("state:" + uid, JSON.stringify({ step: "wd_confirm", amount_cents: st.amount_cents, addr: addr }));
      return send(chatId, tx("wd.confirm", { amount: usd(st.amount_cents), addr: esc(addr) }), { reply_markup: kb([[btn(tx("btn.wd_send"), "wd_send", "success")], [btn(tx("btn.main_menu"), "menu")]]) });
    }
    if (st.step === "coupon") {
      await kv.delete("state:" + uid);
      const fK = await getFeat(kv);
      const code = String(text).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 24);
      const c = fK.coupon && code ? await jget(kv, "cpn:" + code, null) : null;
      const used = c ? await kv.get("cpnu:" + code + ":" + uid) : null;
      if (!c || c.off || (c.exp && c.exp < Date.now()) || (c.max && (c.used || 0) >= c.max) || used) {
        return send(chatId, "❌ This coupon is not valid.", { reply_markup: await mmk(kv) });
      }
      await kv.put("cpnact:" + uid, JSON.stringify({ code: code, pct: c.pct }));
      return send(chatId, "✅ Coupon applied: " + c.pct + "% off your next purchase.", { reply_markup: await mmk(kv) });
    }
    if (st.step === "support") {
      await kv.delete("state:" + uid);
      const sn = parseInt((await kv.get("supportcount")) || "0", 10) + 1;
      await kv.put("supportcount", String(sn));
      await kv.put("support:" + sn, JSON.stringify({ sid: "s" + sn, uid: String(uid), name: msg.from.first_name || "", username: msg.from.username ? "@" + msg.from.username : "", text: text.slice(0, 500), ts: Date.now(), answered: false }));
      const adminId = await getAdmin(kv);
      const name = msg.from.first_name || "";
      const uname = msg.from.username ? "@" + msg.from.username : "no username";
      for (const adminId2 of await getAdminIds(kv)) await send(adminId2, "🆘 <b>" + (st.order ? "ORDER PROBLEM" : "Support message") + "</b>\nFrom: " + esc(name) + " (" + uname + ", id " + uid + ")\n\n" + esc(text), { _nt: 1 });
      return send(chatId, tx("support.received"), { reply_markup: await mmk(kv) });
    }
    if (st.step === "addp_name" && admin) {
      await kv.put("state:" + uid, JSON.stringify({ step: "addp_price", name: text }));
      return send(chatId, "💵 Price in USD? (e.g. 5 or 12.5)");
    }
    if (st.step === "addp_price" && admin) {
      const cents = parseUsd(text);
      if (!cents) return send(chatId, "❌ Type a valid price, e.g. 5 (or /cancel)");
      await kv.put("state:" + uid, JSON.stringify({ step: "addp_desc", name: st.name, price_cents: cents }));
      return send(chatId, "📝 Product description? (duration, what is included, instructions...)");
    }
    if (st.step === "addp_desc" && admin) {
      const n = parseInt((await kv.get("prodcount")) || "0", 10) + 1;
      await kv.put("prodcount", String(n));
      const pid = "p" + n;
      await kv.put("prod:" + pid, JSON.stringify({ name: st.name, price_cents: st.price_cents, desc: text, active: true }));
      const ids = await jget(kv, "prods", []);
      ids.push(pid);
      await kv.put("prods", JSON.stringify(ids));
      await kv.delete("state:" + uid);
      return send(chatId,
        "✅ Product <code>" + pid + "</code> added: " + esc(st.name) + " - " + usd(st.price_cents) +
        "\n\nNow add stock with /addstock so it can be sold.");
    }
    if (st.step === "addstock_pick" && admin) {
      const pid = text.replace(/^\/done\s*/, "").trim();
      const p = await jget(kv, "prod:" + pid, null);
      if (!p) return send(chatId, "❌ ID not found. Reply with an ID from the list above (or /cancel)");
      await kv.put("state:" + uid, JSON.stringify({ step: "addstock_lines", pid: pid }));
      return send(chatId,
        "📥 Send the stock for <b>" + esc(p.name) + "</b>.\n\nEach line = one unit (a code or email:password...).\nSend /done when finished.");
    }
    if (st.step === "addstock_lines" && admin) {
      if (text === "/done") {
        await kv.delete("state:" + uid);
        const stock = await jget(kv, "stock:" + st.pid, []);
        return send(chatId, "✅ Done. Current stock: " + stock.length + " units.");
      }
      const lines = text.split("\n").map(function (l) { return l.trim(); }).filter(function (l) { return l.length > 0; });
      if (!lines.length) return send(chatId, "❌ Nothing received. Each line = one unit. (or /done)");
      const stock = await jget(kv, "stock:" + st.pid, []);
      const added = lines.length;
      const newStock = stock.concat(lines);
      await kv.put("stock:" + st.pid, JSON.stringify(newStock));
      let nSent = 0; if ((await getFeat(kv)).notify) nSent = await notifyBack(kv, st.pid, 25);
      return send(chatId, "➕ Added " + added + " units. Total: " + newStock.length + "." + (nSent ? "\n🔔 Notified " + nSent + " waiting customers." : "") + "\n(keep sending or /done)");
    }
    if (st.step === "broadcast" && admin) {
      await kv.delete("state:" + uid);
      const users = await getUsers(kv);
      let ok = 0;
      const bset2 = await bannedSet(kv);
      for (const u of users) {
        if (bset2.has(String(u))) continue;
        try {
          const r = await send(u, "📢 " + esc(text), {});
          if (r && r.ok) ok++;
        } catch (e) { /* blocked */ }
      }
      return send(chatId, "✅ Message sent to " + ok + " of " + users.length + " buyers.");
    }
  }

  // Fallback: a plain message outside any flow is ignored (no menu repeat)
  return;
}

const MAINT_TEXT = "🛠 The store is under maintenance. We'll be back soon.\n📦 Due to the huge demand on the bot, all products are sold out. Stock will be replenished soon.";
function parseStopDuration(t) {
  const m = /^(\d{1,4})\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?$/i.exec(String(t || "").trim());
  if (!m) return 0;
  const n = parseInt(m[1], 10); const u = (m[2] || "m").toLowerCase();
  const mins = u[0] === "h" ? n * 60 : u[0] === "d" ? n * 1440 : n;
  return mins >= 1 && mins <= 10080 ? mins : 0;
}
function fmtStopDur(mins) { return mins >= 1440 && mins % 1440 === 0 ? (mins / 1440) + " day(s)" : mins >= 60 && mins % 60 === 0 ? (mins / 60) + " h" : mins + " min"; }
function maintLeft(v) {
  // returns null when off or ended, -1 when on with no end time, else milliseconds left
  if (!v || v === "0") return null;
  if (v === "1") return -1;
  const u = parseInt(v, 10);
  if (!(u > 1e12)) return null;
  const l = u - Date.now();
  return l > 0 ? l : null;
}
function maintMsg(left) {
  if (left < 0) return MAINT_TEXT;
  const m = Math.max(1, Math.ceil(left / 60000));
  const t = m >= 60 ? Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : "") : m + (m === 1 ? " minute" : " minutes");
  return MAINT_TEXT + "\n⏳ Back in " + t + ".";
}
async function recordRef(kv, uid, rid, msg) {
      let __pay = false;
      try { __pay = !(await kv.get("ref:referred:" + uid)) && (await getUsers(kv)).indexOf(String(rid)) >= 0; } catch (e) { }
      await kv.put("ref:referred:" + uid, JSON.stringify({ referrer: rid, ts: Date.now(), credited: false, paid: __pay, rstatus: "pending", name: ((msg.from && msg.from.first_name) || "").slice(0, 40), username: (msg.from && msg.from.username) ? "@" + msg.from.username : "" }));
      try { const q = await jget(kv, "ref:queue", []); q.push(String(uid)); await kv.put("ref:queue", JSON.stringify(q.slice(-300))); } catch (e) { }
      await kv.put("ref:joined:" + rid, String(parseInt((await kv.get("ref:joined:" + rid)) || "0", 10) + 1));
      await logEvent(kv, "New user " + uid + " joined via referral link of " + rid);
      if (__pay) {
        try {
          const nbj = (await getBal(kv, rid)) + REF_JOIN_CENTS;
          await kv.put("bal:" + rid, String(nbj));
          await kv.put("refcr:" + rid, String(parseInt((await kv.get("refcr:" + rid)) || "0", 10) + REF_JOIN_CENTS));
          const stj = await jget(kv, "ref:stats:" + rid, { count: 0, earned: 0 });
          stj.earned = (stj.earned || 0) + REF_JOIN_CENTS;
          await kv.put("ref:stats:" + rid, JSON.stringify(stj));
          await logEvent(kv, "Referral join credit: " + usd(REF_JOIN_CENTS) + " to " + rid + " (referral " + uid + ")");
          await send(rid, tx("ref.joined", { bonus: usd(REF_JOIN_CENTS), balance: usd(nbj), collected: usd(parseInt((await kv.get("refcr:" + rid)) || "0", 10)), link: refLink(rid) }), { reply_markup: kb([[btn(tx("btn.my_referrals"), "referrals"), btn(tx("menu.topup"), "topup")]]) });
        } catch (e) { }
      }
      try { await kv.put("ref:np:" + rid, String(parseInt((await kv.get("ref:np:" + rid)) || "0", 10) + 1)); } catch (e) { }
      try {
        if ((await kv.get("ref:auto")) === "1") {
          const ar = await decideRef(kv, String(uid), true);
          if (ar) { const q2 = await jget(kv, "ref:queue", []); await kv.put("ref:queue", JSON.stringify(q2.filter(function (x) { return x !== String(uid); }))); }
        }
      } catch (e) { }
}
const MAINT_INVITE = [
  "💎✨ BATMAN STORE REOPENS SOON! ✨💎", "", "🎉 Free Gemini is coming!", "", "📦 What we are getting ready (about):",
  "💎 Gemini Ultra: about 48 - by referral", "⭐ Gemini Pro: about 70 - by referral", "🔥 Gemini Plus: about 107 - by referral", "",
  "🆓 100% FREE", "👥 Only through referrals: invite your friends to unlock yours", "", "👇 Tap the button below and start inviting! 🚀"].join("\n");
async function checkForceJoin(update, kv) {
  try {
    const cfg = await getConfig(kv);
    if (cfg.fj_on !== true) return false;
    const chs = Array.isArray(cfg.fj_channels) ? cfg.fj_channels.filter(function (c) { return c && c.chat_id; }) : [];
    if (!chs.length) return false;
    const from = update.callback_query ? update.callback_query.from : (update.message && update.message.from ? update.message.from : null);
    if (!from || !from.id) return false;
    if (await isAdmin(kv, from.id)) return false;
    const txt0 = update.message && update.message.text ? String(update.message.text).trim() : "";
    if (txt0.indexOf("/adminclaim") === 0 || txt0.indexOf("/applogin") === 0) return false;
    // Preserve referral tracking before blocking
    if (txt0.indexOf("/start ref_") === 0) {
      const mr = txt0.match(/^\/start\s+ref_(\d+)\s*$/);
      const isNew = (await getUsers(kv)).indexOf(String(from.id)) < 0;
      await trackUser(kv, from.id);
      await saveUinfo(kv, from);
      if (isNew && mr && mr[1] !== String(from.id)) { try { await recordRef(kv, from.id, mr[1], update.message); } catch (e) { } }
    }
    const missing = [];
    for (const ch of chs) {
      try {
        const res = await tg("getChatMember", { chat_id: ch.chat_id, user_id: from.id });
        const st = res && res.ok && res.result ? String(res.result.status || "") : "";
        if (["member", "administrator", "creator", "restricted"].indexOf(st) < 0) missing.push(ch);
      } catch (e) { missing.push(ch); }
    }
    const cb = update.callback_query;
    const chatId = (cb && cb.message && cb.message.chat) ? cb.message.chat.id : (update.message && update.message.chat ? update.message.chat.id : null);
    const ul = await langOf(from.id);
    const FJ_T = {
      ar: {
        ok: "✅ تم التحقق بنجاح!",
        msg: "📢 <b>للدخول إلى المتجر، يرجى الاشتراك في القنوات التالية أولاً:</b>\n\nبعد الاشتراك اضغط على زر <b>✅ تم الاشتراك</b> بالأسفل 👇",
        btn: "✅ تم الاشتراك — فتح المتجر",
        need: "اشترك في القنوات أولاً"
      },
      fr: {
        ok: "✅ Vérifié !",
        msg: "📢 <b>Veuillez rejoindre nos chaînes officielles pour accéder à la boutique :</b>\n\nAprès avoir rejoint, appuyez sur <b>✅ J'ai rejoint</b> ci-dessous 👇",
        btn: "✅ J'ai rejoint — Ouvrir la boutique",
        need: "Veuillez d'abord rejoindre les chaînes"
      },
      ru: {
        ok: "✅ Подтверждено!",
        msg: "📢 <b>Подпишитесь на официальные каналы, чтобы открыть магазин:</b>\n\nПосле подписки нажмите <b>✅ Я подписался</b> ниже 👇",
        btn: "✅ Я подписался — Открыть магазин",
        need: "Сначала подпишитесь на каналы"
      },
      hi: {
        ok: "✅ सत्यापित!",
        msg: "📢 <b>स्टोर खोलने के लिए कृपया हमारे आधिकारिक चैनल से जुड़ें:</b>\n\nजुड़ने के बाद नीचे <b>✅ जुड़ गया</b> बटन दबाएँ 👇",
        btn: "✅ जुड़ गया — स्टोर खोलें",
        need: "कृपया पहले चैनल से जुड़ें"
      },
      en: {
        ok: "✅ Verified!",
        msg: "📢 <b>Please join our official channel(s) to unlock the store:</b>\n\nAfter joining, tap <b>✅ I Joined</b> below 👇",
        btn: "✅ I Joined — Open Store",
        need: "Please join the channel(s) first"
      }
    }[ul] || {
      ok: "✅ Verified!",
      msg: "📢 <b>Please join our official channel(s) to unlock the store:</b>\n\nAfter joining, tap <b>✅ I Joined</b> below 👇",
      btn: "✅ I Joined — Open Store",
      need: "Please join the channel(s) first"
    };
    if (!missing.length) {
      if (cb && cb.data === "fj_check") {
        await answerCb(cb.id, FJ_T.ok);
        if (PM.kbm) await kbSendHome(kv, chatId, from.id);
        else await editOrSend(chatId, cb.message.message_id, await welcomeText(kv), { reply_markup: mainMenu() });
        return true;
      }
      return false;
    }
    const msg = FJ_T.msg;
    const rows = missing.map(function (ch) {
      const u = ch.url || (String(ch.chat_id).startsWith("@") ? ("https://t.me/" + String(ch.chat_id).slice(1)) : "");
      return [{ text: "📢 " + (ch.title || ch.chat_id), url: u || "https://t.me/" }];
    });
    rows.push([btn(FJ_T.btn, "fj_check", "success")]);
    if (cb) {
      await answerCb(cb.id, FJ_T.need);
      await editOrSend(chatId, cb.message.message_id, msg, { _nt: 1, reply_markup: kb(rows) });
    } else if (chatId) {
      await send(chatId, msg, { _nt: 1, reply_markup: kb(rows) });
    }
    return true;
  } catch (e) { return false; }
}
async function handleUpdate(update, kv) {
  try { ACTOR_UID = update.callback_query ? update.callback_query.from.id : (update.message && update.message.from ? update.message.from.id : null); } catch (e) { ACTOR_UID = null; }
  try { const __pk = ["maint", "admin", "banned", "users", "config", "statcfg", "catmode", "catcache", "texts", "texts_lang", "feat"]; if (ACTOR_UID) { __pk.push("bal:" + ACTOR_UID); __pk.push("uinfo:" + ACTOR_UID); } await kv.prefetch(__pk); } catch (e) { }
  if (ACTOR_UID) { try { await langOf(ACTOR_UID); } catch (e) { } }
  try { await loadPM(kv); } catch (e) { }
  if (await checkForceJoin(update, kv)) return;
  try {
    const mu = update.callback_query ? update.callback_query.from : (update.message && update.message.text ? update.message.from : null);
    const mleft = mu ? maintLeft(await kv.get("maint")) : null;
    if (mu && mleft !== null && !(update.callback_query && update.callback_query.data === "referrals") && !(await isAdmin(kv, mu.id)) && (await jget(kv, "banned", [])).indexOf(String(mu.id)) < 0) {
      const t0 = update.message ? String(update.message.text || "").trim() : "";
      if (t0.indexOf("/adminclaim") !== 0) {
        const isNew0 = (await getUsers(kv)).indexOf(String(mu.id)) < 0;
        await trackUser(kv, mu.id);
        const invKb = { reply_markup: kb([[btn("🎁 Invite friends", "referrals", "success")]]) };
        if (update.callback_query && update.callback_query.message && update.callback_query.message.chat) { const cc = update.callback_query.message.chat.id; try { CBL.set(String(update.callback_query.id), await langOf(mu.id)); } catch (e) { } await answerCb(update.callback_query.id, "The store is under maintenance. We'll be back soon."); await send(cc, maintMsg(mleft)); return send(cc, MAINT_INVITE, invKb); }
        const mr = t0.match(/^\/start\s+ref_(\d+)\s*$/);
        if (isNew0 && mr && mr[1] !== String(mu.id)) { try { await recordRef(kv, mu.id, mr[1], update.message); } catch (e) { } }
        await send(update.message.chat.id, maintMsg(mleft));
        return send(update.message.chat.id, MAINT_INVITE, invKb);
      }
    }
  } catch (e) { }
  if (update.callback_query) return handleCallback(update, kv);
  if (update.message && update.message.text) return handleMessage(update, kv);
  if (update.message && !update.message.text && update.message.from) {
    const blNt = await jget(kv, "banned", []);
    if (blNt.indexOf(String(update.message.from.id)) >= 0) { try { await tg("deleteMessage", { chat_id: update.message.chat.id, message_id: update.message.message_id }); } catch (e) { } return; }
    if (update.message.photo || update.message.document) {
      const st0 = await jget(kv, "state:" + update.message.from.id, null);
      if (st0 && st0.step === "topup_ref") return handleMessage(update, kv);
    }
  }
}

async function handleSeed(request, kv) {
  if (request.method === "GET") {
    const ids = await jget(kv, "prods", []);
    const out = [];
    for (const pid of ids) {
      const p = await jget(kv, "prod:" + pid, null);
      if (p) out.push({ id: pid, name: p.name, price_cents: p.price_cents, active: p.active, supplier_stock: p.supplier_stock || 0 });
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  }
  let body;
  try { body = await request.json(); } catch (e) { return new Response("bad json", { status: 400 }); }
  const del = (body && body["delete"]) || [];
  const deleted = [];
  if (del.length) {
    const ids0 = await jget(kv, "prods", []);
    for (const d of del) {
      const ix = ids0.indexOf(d);
      if (ix >= 0) { ids0.splice(ix, 1); await kv.delete("prod:" + d); deleted.push(d); }
    }
    await kv.put("prods", JSON.stringify(ids0));
  }
  const order = (body && body.order) || [];
  let reordered = 0;
  if (order.length) {
    const ids1 = await jget(kv, "prods", []);
    const known = {};
    ids1.forEach(function(x){ known[x] = 1; });
    const front = order.filter(function(x){ return known[x]; });
    const inset = {};
    front.forEach(function(x){ inset[x] = 1; });
    const rest = ids1.filter(function(x){ return !inset[x]; });
    await kv.put("prods", JSON.stringify(front.concat(rest)));
    reordered = front.length;
  }
  const products = (body && body.products) || [];
  const ids = await jget(kv, "prods", []);
  let n = parseInt((await kv.get("prodcount")) || "0", 10);
  const created = [];
  const updated = [];
  for (const p of products) {
    if (!p) continue;
    if (p.id) {
      const ex = await jget(kv, "prod:" + p.id, null);
      if (ex) {
        if (p.name) ex.name = String(p.name).slice(0, 120);
        if (p.price_cents) ex.price_cents = Math.round(p.price_cents);
        if (p.desc !== undefined) ex.desc = String(p.desc || "").slice(0, 800);
        if (p.image !== undefined) ex.image = String(p.image || "").slice(0, 300);
        if (p.cat !== undefined) ex.cat = String(p.cat || "").slice(0, 60);
        if (p.folder !== undefined) ex.folder = String(p.folder || "").slice(0, 60);
        if (p.supplier_stock !== undefined) ex.supplier_stock = Math.max(0, Math.round(p.supplier_stock));
        if (p.active !== undefined) ex.active = !!p.active;
        await kv.put("prod:" + p.id, JSON.stringify(ex));
        updated.push(p.id);
        continue;
      }
    }
    if (!p.name || !p.price_cents) continue;
    n += 1;
    const pid = "p" + n;
    await kv.put("prod:" + pid, JSON.stringify({ name: String(p.name).slice(0, 120), price_cents: Math.round(p.price_cents), desc: String(p.desc || "").slice(0, 800), image: String(p.image || "").slice(0, 300), cat: String(p.cat || "").slice(0, 60), folder: String(p.folder || "").slice(0, 60), supplier_stock: Math.max(0, Math.round(p.supplier_stock || 0)), active: true }));
    ids.push(pid);
    created.push(pid);
  }
  await kv.put("prodcount", String(n));
  await kv.put("prods", JSON.stringify(ids));
  return new Response(JSON.stringify({ ok: true, created: created, updated: updated, deleted: deleted, reordered: reordered }), { headers: { "content-type": "application/json" } });
}

function jsonRes(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
}

// Validate Telegram WebApp initData (HMAC chain with the bot token) and return the user object.
async function tgInitUser(request) {
  const init = request.headers.get("x-telegram-init-data") || "";
  if (!init) return null;
  const params = new URLSearchParams(init);
  const hash = params.get("hash") || "";
  if (!hash) return null;
  params.delete("hash");
  const enc = new TextEncoder();
  const k1 = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const k2raw = await crypto.subtle.sign("HMAC", k1, enc.encode(BOT_TOKEN));
  const k2 = await crypto.subtle.importKey("raw", k2raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  async function mac(skipSig) {
    const pairs = [];
    for (const [k, v] of params.entries()) { if (skipSig && k === "signature") continue; pairs.push(k + "=" + v); }
    pairs.sort();
    const sg = await crypto.subtle.sign("HMAC", k2, enc.encode(pairs.join("\n")));
    return [...new Uint8Array(sg)].map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
  }
  const okInc = (await mac(false)) === hash;
  const okExc = okInc ? true : (await mac(true)) === hash;
  if (!okExc) { try { await DBGX.put("dbg:authfail", "hash-mismatch@" + Date.now() + " keys=" + [...params.keys()].join(",")); } catch (e) {} return null; }
  const authDate = parseInt(params.get("auth_date") || "0", 10);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) { try { await DBGX.put("dbg:authfail", "stale-date@" + Date.now()); } catch (e) {} return null; }
  try { return JSON.parse(params.get("user") || "null"); } catch (e) { return null; }
}

async function buildCatalog(kv) {
  const ids = await jget(kv, "prods", []);
  const rows = [];
  for (let i = 0; i < ids.length; i += 10) {
    const part = await Promise.all(ids.slice(i, i + 10).map(function (pid) { return Promise.all([jget(kv, "prod:" + pid, null), jget(kv, "stock:" + pid, [])]); }));
    for (const r of part) rows.push(r);
  }
  const list = [], desc = {};
  ids.forEach(function (pid, i) {
    const p = rows[i][0]; if (!p || !p.active) return;
    const fo = folderOf(p), ci = catInfo(fo);
    list.push({ id: pid, name: p.name, price_cents: p.price_cents, image: p.image || "", folder: fo, fl: ci.label, ic: ci.icon, col: ci.col, instant: rows[i][1].length, sup: p.supplier_stock || 0 });
    if (p.desc) desc[pid] = p.desc;
  });
  return { v: Date.now().toString(36), list: list, desc: desc };
}
const MEAS = { since: 0, n: {} };
let MTAG = "other";
function mcount(kind, key) {
  if (!MEAS.since) MEAS.since = Date.now();
  const pre = String(key).split(":")[0].slice(0, 14);
  const id = MTAG + "|" + kind + "|" + pre;
  MEAS.n[id] = (MEAS.n[id] || 0) + 1;
}
const STATE_MEM = {};
const SAFE_SKIP = /^(state:|logs$|users$|ref:(joined|unlock|referred|stats|ok|used|queue|np):|supportcount$|apptok:|apfail|dl:|adminver|acfail:|dead:|bundle:)/;
const VER_SKIP = /^(aa:|dbg:|notify:|apptok:|apfail|acfail:|dl:|state:|adminver|catcache$|wscan|sess:|tmp:|probe|rate:|dead:|bundle:)/;
const PVER = /^(prod:|prods$|stock:|folders|cat:)/;
const UVER = /^(bal:|uinfo:|users$|orders:|topup:|ref:)/;
const BLOCKY = /limit|10048|429|exceed|quota|KV/i;
const AUDIT_LABELS = { bep20_address: "BEP20", eth_address: "ETH", solana_address: "SOL", btc_address: "BTC", trx_address: "TRX", binance_id: "Binance ID" };
async function auditCfg(ownerId, actor, oldC, newC) {
  const lines = [];
  for (const k of Object.keys(AUDIT_LABELS)) {
    const a = String(oldC[k] || ""), b = String((newC || {})[k] || "");
    if (a !== b) lines.push("• <b>" + AUDIT_LABELS[k] + "</b>\n  old: <code>" + esc(a || "(none)") + "</code>\n  new: <code>" + esc(b || "(removed)") + "</code>");
  }
  const op = oldC.pm || {}, np = (newC || {}).pm || {};
  for (const k of Object.keys(Object.assign({}, op, np))) { if (np[k] !== undefined && np[k] !== op[k]) lines.push("• <b>" + esc(k) + "</b> visibility: " + (np[k] ? "shown" : "hidden") + " to customers"); }
  const ol = cpmList(oldC), nl2 = cpmList(newC);
  for (const m of nl2) {
    const o = ol.filter(function (x) { return x.id === m.id; })[0];
    if (!o) lines.push("• <b>💠 " + esc(m.name) + "</b> added (" + esc(m.addr || "") + ")");
    else {
      if (o.addr !== m.addr) lines.push("• <b>💠 " + esc(m.name) + "</b> address: <code>" + esc(o.addr || "") + "</code> → <code>" + esc(m.addr || "") + "</code>");
      if (o.name !== m.name) lines.push("• 💠 renamed: " + esc(o.name) + " → <b>" + esc(m.name) + "</b>");
      if ((o.on !== false) !== (m.on !== false)) lines.push("• <b>💠 " + esc(m.name) + "</b>: " + (m.on !== false ? "shown" : "hidden") + " to customers");
      if ((o.text || "") !== (m.text || "") || (o.details || "") !== (m.details || "")) lines.push("• <b>💠 " + esc(m.name) + "</b>: text/details updated");
    }
  }
  for (const o of ol) { if (!nl2.filter(function (x) { return x.id === o.id; }).length) lines.push("• <b>💠 " + esc(o.name) + "</b> removed"); }
  const pl1 = packsList(oldC), pl2 = packsList(newC);
  for (const k of pl2) {
    const o = pl1.filter(function (x) { return x.id === k.id; })[0];
    if (!o) lines.push("• <b>💎 " + esc(k.name) + "</b> pack added (" + k.items.length + " items, " + usd(k.price) + ")");
    else {
      if (o.price !== k.price) lines.push("• <b>💎 " + esc(k.name) + "</b> price: " + usd(o.price) + " → " + usd(k.price));
      if ((o.on !== false) !== (k.on !== false)) lines.push("• <b>💎 " + esc(k.name) + "</b>: " + (k.on !== false ? "shown" : "hidden") + " to customers");
      if (String(o.items) !== String(k.items)) lines.push("• <b>💎 " + esc(k.name) + "</b>: contents changed");
    }
  }
  for (const o of pl1) { if (!pl2.filter(function (x) { return x.id === o.id; }).length) lines.push("• <b>💎 " + esc(o.name) + "</b> pack removed"); }
  if (!lines.length) return;
  await send(ownerId, "🔔 <b>Wallet change by admin</b> <code>" + actor + "</code>\n\n" + lines.join("\n"));
}
function bustKV(kv) {
  let dirty = false;
  return new Proxy(kv, { get: function (t, k) {
    if (k === "get") return async function (key) {
      mcount("read", key);
      const r = await t.get.apply(t, arguments);
      if ((r === null || r === undefined) && String(key).indexOf("state:") === 0) {
        const m = STATE_MEM[key];
        if (m && Date.now() - m.t < 1800000) return arguments[1] === "json" ? JSON.parse(m.v) : m.v;
      }
      return r;
    };
    if (k === "list") return function () { mcount("list", "(list)"); return t.list.apply(t, arguments); };
    if (k === "__flush") return async function () { if (dirty) { dirty = false; await t.delete("catcache"); } };
    const f = t[k]; if (typeof f !== "function") return f;
    if (k === "put" || k === "delete") return async function (key) {
      mcount(k === "put" ? "write" : "delete", key);
      const ks = String(key);
      let _audit = null;
      if (ks === "config" && k === "put" && ACTOR_UID) { try { const al = adminList(await t.get("admin")); if (al.indexOf(String(ACTOR_UID)) >= 0 && al[0] !== String(ACTOR_UID)) _audit = { owner: al[0], old: JSON.parse((await t.get("config")) || "{}") }; } catch (e5) { } }
      try {
        const r = await f.apply(t, arguments);
        if (_audit) { try { await auditCfg(_audit.owner, ACTOR_UID, _audit.old, JSON.parse(String(arguments[1]))); } catch (e6) { } }
        if (ks.indexOf("state:") === 0) { if (k === "put") STATE_MEM[ks] = { t: Date.now(), v: String(arguments[1]) }; else delete STATE_MEM[ks]; }
        if (/^(prod:|prods$|stock:)/.test(ks)) dirty = true;
        if (!VER_SKIP.test(ks)) { try { await t.put("adminver", String(Date.now())); } catch (e4) {} }
        if (PVER.test(ks)) { try { await t.put("adminver_p", String(Date.now())); } catch (e4) {} }
        if (UVER.test(ks)) { try { await t.put("adminver_u", String(Date.now())); } catch (e4) {} }
        return r;
      } catch (e) {
        if (SAFE_SKIP.test(ks) && BLOCKY.test(String(e && e.message || e))) {
          if (ks.indexOf("state:") === 0) { if (k === "put") STATE_MEM[ks] = { t: Date.now(), v: String(arguments[1]) }; else delete STATE_MEM[ks]; }
          return undefined;
        }
        throw e;
      }
    };
    return f.bind(t);
  } });
}
const ADMIN_HTML_OLD = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Batman Store — Admin</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{--acc:#4f46e5;--bg:#f4f5f7;--ink:#191c22;--mut:#6b7280;--line:#e6e8ec}
*{margin:0;box-sizing:border-box;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif}
body{background:var(--bg);color:var(--ink);min-height:100vh;padding-bottom:40px}
header{position:sticky;top:0;background:rgba(255,255,255,.94);border-bottom:1px solid var(--line);padding:12px 14px;z-index:5}
h1{font-size:16px;font-weight:800}
#tabs{display:flex;gap:6px;overflow-x:auto;padding:10px 14px 4px;scrollbar-width:none}
.chip{flex:0 0 auto;padding:7px 14px;border-radius:999px;border:1px solid #d6d9de;background:#fff;color:#555;font-size:13px;font-weight:600;cursor:pointer}.chip.on{background:#4f46e5;color:#fff;border-color:#4f46e5}
.tab{flex:0 0 auto;padding:7px 13px;border-radius:999px;border:1px solid var(--line);background:#fff;color:var(--mut);font-size:13px;font-weight:600;cursor:pointer}
.tab.on{background:var(--acc);color:#fff;border-color:var(--acc)}
#stats{display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px 14px}
.stat{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px}
.stat b{font-size:19px;display:block;color:var(--acc)}
.stat span{font-size:12px;color:var(--mut)}
.sec{padding:6px 14px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:10px}
.prow{display:flex;align-items:center;gap:8px}
.pinfo{flex:1;min-width:0}
.pinfo b{font-size:13px;display:block;line-height:1.25}
.pinfo span{font-size:12px;color:var(--mut);word-break:break-word}
.mini{flex:0 0 auto;padding:6px 10px;border-radius:9px;border:1px solid var(--line);background:#fff;font-size:12px;font-weight:700;color:var(--ink);cursor:pointer}
.mini.acc{background:var(--acc);color:#fff;border-color:var(--acc)}
.mini.danger{color:#b91c1c;border-color:#f3caca}
.mini.ok{background:#e7f6ec;color:#15803d;border-color:#bfe6cd}
.off{opacity:.5}
label{display:block;font-size:12px;font-weight:700;color:var(--mut);margin:8px 0 3px}
input,textarea{width:100%;padding:9px 11px;border-radius:10px;border:1px solid var(--line);background:#f6f7f9;font-size:14px;outline:none}
textarea{min-height:90px;resize:vertical}
.big{width:100%;padding:13px;border:none;border-radius:12px;background:var(--acc);color:#fff;font-size:15px;font-weight:800;cursor:pointer;margin-top:10px}
.msg{font-size:13px;font-weight:600;margin-top:8px;color:#15803d}
.msg.err{color:#b91c1c}
#deny{padding:60px 20px;text-align:center;color:var(--mut);font-size:15px}
.pill{display:inline-block;font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;margin-left:6px}
.pill.p{background:#fef4e2;color:#b45309}.pill.d{background:#e7f6ec;color:#15803d}.pill.r{background:#fee2e2;color:#b91c1c}.pill.h{background:#f1f2f4;color:#9ca3af}
h3{font-size:14px;margin:14px 0 8px}
.logline{font-size:12px;color:var(--mut);padding:7px 0;border-bottom:1px solid var(--line)}
.logline b{color:var(--ink);font-weight:600}
</style></head>
<body>
<style>
#sbtn{position:fixed;right:14px;bottom:84px;z-index:60;width:48px;height:48px;border-radius:50%;border:0;background:#f5c518;color:#111;font-size:22px;box-shadow:0 4px 14px rgba(0,0,0,.5);cursor:pointer}
#sov{position:fixed;left:0;right:0;top:0;bottom:0;z-index:70;background:#0b0d10;overflow:auto;padding:12px 12px 90px}
#sov[hidden]{display:none}
#sov .sh{display:flex;gap:8px;align-items:center;position:sticky;top:0;background:#0b0d10;padding-bottom:8px}
#sin{flex:1;padding:12px 14px;border-radius:12px;border:1px solid #f5c518;background:#14171c;color:#fff;font-size:16px}
#sov .sx{border:0;background:#262a31;color:#fff;border-radius:10px;padding:11px 14px;font-size:15px}
#sov .sg{margin:14px 2px 6px;color:#f5c518;font-weight:700;font-size:13px;letter-spacing:.5px}
#sov .sc{background:#14171c;border:1px solid #262a31;border-radius:12px;padding:10px 12px;margin-bottom:8px;font-size:13px;line-height:1.55;color:#e8e8e8}
#sov .sc b{color:#fff}#sov .sm{opacity:.7;font-size:12px}
#sov mark{background:#f5c518;color:#111;border-radius:3px;padding:0 2px}
</style>
<button id="sbtn" onclick="sOpen()" title="Search">🔍</button>
<div id="sov" hidden><div class="sh"><input id="sin" placeholder="Search user ID, name, @username, ref, item..." oninput="sRun()" autocomplete="off"><button class="sx" onclick="sClose()">✕</button></div><div id="sres"></div></div>
<script>
(function(){
 function q(id){return document.getElementById(id);}
 function nz(x){return String(x==null?'':x).toLowerCase();}
 function hit(h,t){for(var i=0;i<t.length;i++){if(h.indexOf(t[i])<0)return false;}return true;}
 function hl(txt,t){var s=esc(txt),l=s.toLowerCase();for(var i=0;i<t.length;i++){var k=t[i];if(!k)continue;var p=l.indexOf(esc(k).toLowerCase());if(p>=0){var kk=esc(k).length;s=s.slice(0,p)+'<mark>'+s.slice(p,p+kk)+'</mark>'+s.slice(p+kk);l=s.toLowerCase();break;}}return s;}
 function cust(){var m={};function g(u){u=String(u);if(!m[u])m[u]={uid:u,nm:'',un:'',bal:null,rj:0,rc:0,re:0};return m[u];}
  (S.balances||[]).forEach(function(b){var c=g(b.uid);c.nm=b.nm||c.nm;c.un=b.un||c.un;c.bal=b.balance;c.rj=b.ref_joined;c.rc=b.ref_count;c.re=b.ref_earned;});
  var ci=S.custinfo||{};for(var u in ci){var c=g(u);var n=((ci[u].fn||'')+' '+(ci[u].ln||'')).trim();if(n)c.nm=n;if(ci[u].un)c.un=ci[u].un;}
  (S.orders||[]).forEach(function(o){if(o.uid){var c=g(o.uid);if(!c.nm&&o.buyer_name)c.nm=o.buyer_name;if(!c.un&&o.buyer_username)c.un=String(o.buyer_username).replace('@','');}});
  (S.support||[]).forEach(function(x){if(x.uid){var c=g(x.uid);if(!c.nm&&x.name)c.nm=x.name;if(!c.un&&x.username)c.un=String(x.username).replace('@','');}});
  (S.topups||[]).forEach(function(x){g(x.uid);});
  return m;}
 function detail(c){var h='';var tp=(S.topups||[]).filter(function(x){return String(x.uid)===c.uid;});
  h+='<div class="sm">Top-ups ('+tp.length+'):</div>';tp.slice(0,6).forEach(function(x){h+='<div>'+usd(x.amount_cents)+' · '+esc(x.status)+' · '+esc(x.ref)+' · '+when(x.ts)+'</div>';});
  var od=(S.orders||[]).filter(function(x){return String(x.uid)===c.uid;});
  h+='<div class="sm" style="margin-top:6px">Manual orders ('+od.length+'):</div>';od.slice(0,6).forEach(function(x){h+='<div>'+esc(x.name)+' · '+(x.refs?x.refs+' refs':usd(x.price))+' · '+esc(x.status)+' · #'+esc(x.oid)+'</div>';});
  var ci=(S.custinfo||{})[c.uid];if(ci&&ci.orders&&ci.orders.length){h+='<div class="sm" style="margin-top:6px">Recent purchases ('+ci.n_orders+', spent '+usd(ci.spent||0)+'):</div>';ci.orders.forEach(function(x){h+='<div>'+esc(x.name)+' · '+(x.refs?x.refs+' refs':usd(x.price))+'</div>';});}
  var sp=(S.support||[]).filter(function(x){return String(x.uid)===c.uid;});if(sp.length){h+='<div class="sm" style="margin-top:6px">Support messages ('+sp.length+'):</div>';sp.slice(0,3).forEach(function(x){h+='<div>'+esc(String(x.text||'').slice(0,120))+'</div>';});}
  if((S.banned||[]).indexOf(c.uid)>=0)h+='<div style="margin-top:6px"><span class="pill r">banned</span></div>';
  var isB=(S.banned||[]).indexOf(c.uid)>=0;
  h+='<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap"><button class="mini" data-u="'+esc(c.uid)+'" onclick="cEdit(this.getAttribute(&quot;data-u&quot;))">✏️ Edit</button>'+(isB?'<button class="mini ok" data-u="'+esc(c.uid)+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),false);setTimeout(sRefresh,1500)">✅ Unban</button>':'<button class="mini danger" data-u="'+esc(c.uid)+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),true);setTimeout(sRefresh,1500)">🚫 Ban</button>')+'<button class="mini danger" data-u="'+esc(c.uid)+'" onclick="cDel(this.getAttribute(&quot;data-u&quot;))">🗑 Delete</button></div>';
  return h;}
 function grp(title,items,tab,more){if(!items.length)return '';var h='<div class="sg">'+title+' ('+items.length+')</div>';h+=items.slice(0,8).join('');if(items.length>8)h+='<div class="sm" style="margin:0 4px 6px">+'+(items.length-8)+' more, type more to narrow down</div>';if(tab)h+='<div style="margin-bottom:6px"><button class="mini" data-t="'+tab+'" onclick="sGo(this.getAttribute(&quot;data-t&quot;))">Open '+title+' tab</button></div>';return h;}
 window.sOpen=function(){q('sov').hidden=false;window.sRun();setTimeout(function(){q('sin').focus();},60);};
 window.sClose=function(){q('sov').hidden=true;};
 window.sTog=function(i){var e=q('sd'+i);if(e)e.hidden=!e.hidden;};
 window.sGo=function(t){window.sClose();var bs=document.querySelectorAll('.tab');for(var i=0;i<bs.length;i++){var o=bs[i].getAttribute('onclick')||'';if(bs[i].getAttribute('data-t')===t||o.indexOf("'"+t+"'")>=0){showTab(t,bs[i]);window.scrollTo(0,0);return;}}};
 window.sRun=function(){var v=q('sin').value||'';var out=q('sres');if(!S){out.innerHTML='<div class="sm">Loading...</div>';return;}
  var t=nz(v).split(' ').filter(function(x){return x;}).map(function(x){return x.replace('@','');}).filter(function(x){return x;});
  if(!t.length){out.innerHTML='<div class="sm" style="padding:10px">Type a user ID, a name, a @username, a top-up reference, an item name or any text. It searches customers, top-ups, orders, support messages, products and the activity log.</div>';return;}
  var cm=cust(),C=[],uid;for(uid in cm){var c=cm[uid];if(hit(nz(c.uid+' '+c.nm+' '+c.un),t))C.push(c);}
  var chtml=C.map(function(c,i){return '<div class="sc"><b>'+hl(c.nm||'name not available',t)+'</b>'+(c.un?' · @'+hl(c.un,t):'')+' · ID <b>'+hl(c.uid,t)+'</b><div class="sm">'+(c.bal===null?'':'💰 '+usd(c.bal)+' · ')+'🎁 '+(c.rj||0)+' joined, '+(c.rc||0)+' bought</div><div style="margin-top:8px;border-top:1px solid #262a31;padding-top:8px">'+detail(c)+'</div></div>';});
  var T=[];(S.topups||[]).forEach(function(x){var c=cm[String(x.uid)]||{};if(hit(nz(x.tid+' '+x.uid+' '+x.ref+' '+x.status+' '+usd(x.amount_cents)+' '+(x.amount_cents/100)+' '+c.nm+' '+c.un),t))T.push('<div class="sc"><b>'+usd(x.amount_cents)+'</b> · '+esc(x.status)+' · #'+esc(x.tid)+'<div>ref: '+hl(x.ref,t)+'</div><div class="sm">'+hl((c.nm||'')+' '+(c.un?'@'+c.un:''),t)+' · ID '+hl(x.uid,t)+' · '+when(x.ts)+'</div></div>');});
  var O=[];(S.orders||[]).forEach(function(x){var c=cm[String(x.uid)]||{};if(hit(nz(x.name+' '+x.oid+' '+x.uid+' '+x.status+' '+x.buyer_name+' '+x.buyer_username+' '+c.nm+' '+c.un),t))O.push('<div class="sc"><b>'+hl(x.name,t)+'</b> · '+(x.refs?x.refs+' refs':usd(x.price))+' · '+esc(x.status)+' · #'+esc(x.oid)+'<div class="sm">'+hl((x.buyer_name||c.nm||'')+' '+(x.buyer_username||''),t)+' · ID '+hl(x.uid||'',t)+'</div></div>');});
  var P=[];(S.support||[]).forEach(function(x){if(hit(nz(x.text+' '+x.uid+' '+x.name+' '+x.username),t))P.push('<div class="sc">'+hl(String(x.text||'').slice(0,200),t)+'<div class="sm">'+hl((x.name||'')+' '+(x.username||''),t)+' · ID '+hl(x.uid,t)+' · '+when(x.ts)+'</div></div>');});
  var R=[];(S.products||[]).forEach(function(x){if(hit(nz(x.name+' '+x.id+' '+(x.folder||'')),t))R.push('<div class="sc"><b>'+hl(x.name,t)+'</b> · '+usd(x.price_cents)+'<div class="sm">'+esc(x.id)+'</div></div>');});
  var L=[];(S.logs||[]).forEach(function(x){if(hit(nz(x.text),t))L.push('<div class="sc"><span class="sm">'+when(x.ts)+'</span> '+hl(x.text,t)+'</div>');});
  var h=grp('Customers',chtml,'')+grp('Top-ups',T,'topups')+grp('Orders',O,'orders')+grp('Support',P,'support')+grp('Products',R,'products')+grp('Activity log',L,'logs');
  out.innerHTML=h||'<div class="sm" style="padding:10px">Nothing found.</div>';};
})();
</script>
<header><h1>⚙️ Batman Store — Admin</h1></header>
<div id="aplogin" hidden style="padding:50px 20px;text-align:center"><b style="font-size:18px">🔒 Batman Store Admin</b><br><br>Send <b>/applogin</b> to the bot in Telegram, then enter the code here.<br><br><input id="apcode" autocomplete="off" autocapitalize="off" placeholder="Login code" style="padding:12px;font-size:18px;width:70%;border:1px solid #ccc;border-radius:10px;text-align:center"><br><br><button class="chip on" onclick="appLogin()" style="padding:12px 28px;font-size:16px">Sign in</button><div id="apmsg" style="margin-top:14px;color:#b91c1c;font-size:14px"></div></div>
<div id="aplogout" hidden style="text-align:center;padding:18px"><a href="#" onclick="appLogout();return false" style="color:#6b7280;font-size:13px">Sign out of this app</a></div>
<div id="deny" hidden><b>🔒 Admin only.</b><br>This panel opens only from the bot: send <b>/panel</b> in the bot chat and tap the button.<br><span style="color:#6b7280;font-size:13px">If you opened a saved link, it will not work outside Telegram.</span></div>
<div id="app" hidden>
<div id="stats"></div>
<div id="maintbar"></div>
<div id="catbar"></div>
<div id="bpbar"></div>
<div id="ftbar"></div><div id="stbar"></div>
<div id="tabs">
<button class="tab on" onclick="showTab('products',this)">🛍 Products</button>
<button class="tab" onclick="showTab('orders',this)">📦 Orders</button>
<button class="tab" onclick="showTab('topups',this)">💳 Top-ups</button>
<button class="tab" onclick="showTab('wd',this)">💸 Withdrawals</button>
<button class="tab" onclick="showTab('users',this)">👥 Users</button>
<button class="tab" onclick="showTab('refs',this)">🎁 Referrals</button>
<button class="tab" onclick="showTab('support',this)">🆘 Support</button>
<button class="tab" onclick="showTab('broadcast',this)">📢 Broadcast</button>
<button class="tab" onclick="showTab('logs',this)">🧾 Logs</button>
<button class="tab" onclick="showTab('texts',this)">📝 Texts</button>
<button class="tab" onclick="showTab('cloudflare',this)">☁️ Cloudflare</button>
<button class="tab" onclick="showTab('wallet',this)">💼 Wallet</button>
<button class="tab" onclick="showTab('ordmsg',this)">💬 Order messages</button>
<button class="tab" onclick="showTab('settings',this)">⚙️ Settings</button>
</div>
<div class="sec" id="sec-products"></div>
<div class="sec" id="sec-orders" hidden></div>
<div class="sec" id="sec-topups" hidden></div>
<div class="sec" id="sec-wd" hidden></div>
<div class="sec" id="sec-users" hidden></div>
<div class="sec" id="sec-refs" hidden></div>
<div class="sec" id="sec-support" hidden></div>
<div class="sec" id="sec-broadcast" hidden>
<div class="card">
<label>Message to all buyers (plain text)</label>
<textarea id="btext" placeholder="Write your announcement…"></textarea>
<div style="margin:8px 0"><button class="mini" onclick="bcTemplate()">✅ Use the "store is back" text</button> <button class="mini" onclick="bcTemplate2()">🎁 Use the "free Gemini via referrals" text</button></div>
<label style="display:block;margin:8px 0"><input type="checkbox" id="binv"> Add a 🎁 Invite friends button under the message</label>
<label style="display:block;margin:8px 0"><input type="checkbox" id="bstart"> Add a ▶️ Start button under the message</label>
<button class="big" onclick="sendBroadcast()">📢 Send to all buyers</button>
<div class="msg" id="bmsg"></div>
</div>
</div>
<div class="sec" id="sec-logs" hidden></div>
<div class="sec" id="sec-texts" hidden></div>
<div class="sec" id="sec-cloudflare" hidden></div>
<div class="sec" id="sec-wallet" hidden></div>
<div class="sec" id="sec-ordmsg" hidden></div>
<div class="sec" id="sec-settings" hidden></div>
</div>
<script>
var tg=(window.Telegram&&window.Telegram.WebApp)?window.Telegram.WebApp:null;
var INIT=(tg&&tg.initData)?tg.initData:'';
if(tg){tg.ready();tg.expand();}
var S=null,EDIT=null,LASTLOAD=0;
function esc(s){var d=document.createElement('div');d.textContent=(s==null?'':String(s));return d.innerHTML;}
function usd(c){return '$'+(c/100).toFixed(2);}
function when(ts){if(!ts)return '';var d=new Date(ts);return d.toLocaleDateString()+' '+d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}
function api(path,method,body){var _u='/admin/api/'+path;if(!method||method==='GET'){_u+=(_u.indexOf('?')>=0?'&':'?')+'_='+Date.now();}return fetch(_u,{method:method||'GET',headers:{'content-type':'application/json','x-telegram-init-data':INIT,'x-app-token':(localStorage.getItem('atok')||'')},body:body?JSON.stringify(body):undefined}).then(function(r){return r.json();});}
var ISAPP=(navigator.userAgent.indexOf('GeminiStoreApp')>=0)||!INIT;
function appLogin(){var m=document.getElementById('apmsg');m.textContent='...';fetch('/admin/api/applogin',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:document.getElementById('apcode').value})}).then(function(r){return r.json();}).then(function(d){if(d.ok){localStorage.setItem('atok',d.token);location.reload();}else{m.textContent=(d.error==='locked')?'Too many attempts. Try again in 15 minutes.':'Wrong or expired code. Send /applogin in the bot for a new one.';}});}
function appLogout(){localStorage.removeItem('atok');location.reload();}
function load(force){return api(force?'state?force=1':'state').then(function(d){if(!d.ok){if(ISAPP){document.getElementById('aplogin').hidden=false;}else{document.getElementById('deny').hidden=false;}return;}document.getElementById('aplogin').hidden=true;if(ISAPP){document.getElementById('aplogout').hidden=false;}document.getElementById('deny').hidden=true;document.getElementById('app').hidden=false;S=d;LASTLOAD=Date.now();renderStats();renderProducts();renderOrders();renderTopups();renderWd();renderUsers();renderSupport();renderLogs();renderSettings();loadMaint();loadCat();loadBP();loadFT();loadPay();});}
function changePw(){
 var msg=document.getElementById('pwch');msg.className='msg';msg.textContent='...';
 api('password','POST',{current:document.getElementById('pwc').value,next:document.getElementById('pwn').value}).then(function(d){
  if(d.ok){msg.className='msg ok';msg.textContent='Password changed \\u2705';document.getElementById('pwc').value='';document.getElementById('pwn').value='';}
  else{msg.className='msg err';msg.textContent=(d.error==='weak')?'New password too short (min 4).':'Current password is wrong.';}
 });
}

var TX=[];
function loadTexts(){document.getElementById('sec-texts').innerHTML='<div class="card">Loading texts...</div>';api('texts').then(function(d){if(d&&d.ok){TX=d.texts;renderTexts();}else{document.getElementById('sec-texts').innerHTML='<div class="card">Could not load texts: '+esc(d&&d.error||'error')+'</div>';}}).catch(function(e){document.getElementById('sec-texts').innerHTML='<div class="card">Could not load texts: '+esc(e)+'</div>';});}
function renderTexts(){
 var q=(document.getElementById('txq')||{value:''}).value.toLowerCase();var h='<div class="card"><b style="font-size:14px">📝 Bot texts</b><div style="font-size:12px;opacity:.7;margin:4px 0">Edit any text the bot shows. Empty or Reset = default. Placeholders like {balance} are filled in automatically.</div><input id="txq" placeholder="Search texts" value="'+esc(q)+'" oninput="renderTexts()" style="width:100%;margin:6px 0"></div>';
 var g='';
 TX.forEach(function(t,i){
  if(q&&(t.label+' '+t.key+' '+t.default+' '+t.value).toLowerCase().indexOf(q)<0)return;
  if(t.group!==g){g=t.group;h+='<h3>'+esc(g)+'</h3>';}
  var cur=t.value||t.default;
  h+='<div class="card"><b>'+esc(t.label)+'</b>'+(t.value?' <span style="color:#2a7">edited</span>':'')+'<div style="font-size:11px;opacity:.6">'+esc(t.placeholders.map(function(p){return '{'+p+'}';}).join(' '))+'</div><textarea id="tx'+i+'" rows="'+(t.kind==='button'?1:5)+'" style="width:100%;margin:6px 0">'+esc(cur)+'</textarea><button onclick="saveText('+i+')">Save</button> <button onclick="resetText('+i+')">Reset to default</button></div>';
 });
 var qq=document.getElementById('txq');var had=qq&&document.activeElement===qq;
 document.getElementById('sec-texts').innerHTML=h;
 if(had){var n=document.getElementById('txq');n.focus();n.setSelectionRange(n.value.length,n.value.length);}
}
function saveText(i){var t=TX[i];var v=document.getElementById('tx'+i).value;if(v===t.default)v='';api('texts','POST',{key:t.key,value:v}).then(function(d){if(d.ok){alert('Saved');loadTexts();}else alert(d.error||'Error');});}
function resetText(i){api('texts','POST',{key:TX[i].key,value:''}).then(function(d){if(d.ok){loadTexts();}else alert(d.error||'Error');});}

var CFD=null,CFT=null,CFA=null;
function stopCf(){if(CFT){clearInterval(CFT);CFT=null;}if(CFA){clearInterval(CFA);CFA=null;}}
var WLT=null,WLT_T=null,WSC_B=false,WSC_S=false,WSC_BTC=false,WSC_ETH=false,WSC_TRX=false,SOL_PRICE=null,BTC_PRICE=null,ETH_PRICE=null,TRX_PRICE=null;
var BSC_RPC=['https://bsc.publicnode.com','https://bsc-dataseed.binance.org','https://bsc-mainnet.public.blastapi.io'];
var SOL_RPC=['https://api.mainnet-beta.solana.com','https://solana-rpc.publicnode.com','https://solana.drpc.org'];
var BTC_API='https://blockstream.info/api';
var ETH_RPC=['https://ethereum-rpc.publicnode.com','https://eth.drpc.org'];
var ETH_BS='https://eth.blockscout.com';
var TRX_API='https://api.trongrid.io';
var USDT_BSC_C='0x55d398326f99059fF775485246999027B3197955';
var TT_C='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
function stopWallet(){if(WLT_T){clearInterval(WLT_T);WLT_T=null;}}
function rpcC(url,m,p){return fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p})}).then(function(r){return r.json();}).then(function(j){if(j.error)throw new Error(j.error.message||'rpc');return j.result;});}
function rpcB(m,p){var i=0;function go(){return rpcC(BSC_RPC[i],m,p).catch(function(e){i++;if(i<BSC_RPC.length)return go();throw e;});}return go();}
function rpcS(m,p){var i=0;function go(){return rpcC(SOL_RPC[i],m,p).catch(function(e){i++;if(i<SOL_RPC.length)return go();throw e;});}return go();}
function rpcE(m,p){var i=0;function go(){return rpcC(ETH_RPC[i],m,p).catch(function(e){i++;if(i<ETH_RPC.length)return go();throw e;});}return go();}
function usdtFromHex(hex){var bi=(hex&&hex!=='0x')?BigInt(hex):0n;var iv=bi/1000000000000000000n;var rr=(bi%1000000000000000000n).toString().padStart(18,'0').replace(/0+$/,'');return iv.toString()+(rr?'.'+rr:'');}
function loadWallet(force){
 var box=document.getElementById('sec-wallet');if(!WLT)box.innerHTML='<div class="card">Loading wallet data...</div>';
 api('wallet').then(function(d){if(d&&d.ok){WLT=d;renderWallet();walletScanBsc();walletScanSol();walletScanBtc();walletScanEth();walletScanTrx();}else{box.innerHTML='<div class="card">Could not load wallet data.</div><button onclick="loadWallet(true)">Try again</button>';}}).catch(function(e){box.innerHTML='<div class="card">Could not load wallet data: '+esc(e)+'</div><button onclick="loadWallet(true)">Try again</button>';});
 stopWallet();WLT_T=setInterval(function(){loadWallet(false);},60000);
}
function wTxRows(txs,scanUrl,coin){
 var h='';
 txs.forEach(function(t){
  var tms=t.ts?(t.ts<1000000000000?t.ts*1000:t.ts):0;var when=tms?new Date(tms).toUTCString().slice(5,25)+' UTC':'';
  var usdNote=(t.usd&&coin!=='USDT')?' <span style="opacity:.7">(about $'+esc(t.usd)+' at the time)</span>':'';
  h+='<div style="display:flex;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid #8882;font-size:13px;flex-wrap:wrap"><div><b style="color:#059669">+'+esc(t.amount)+' '+coin+'</b>'+usdNote+'<div style="font-size:11px;opacity:.65">'+esc(when)+'</div></div><div style="text-align:right">'+(t.from?'<div style="font-size:12px">from '+esc(t.from.slice(0,6))+'...'+esc(t.from.slice(-4))+'</div>':'')+'<a style="font-size:11px" href="'+scanUrl+esc(t.tx)+'" target="_blank" rel="noopener">'+esc(t.tx.slice(0,10))+'...</a></div></div>';
 });
 return h;
}
function renderWallet(){
 var d=WLT,b=d.bsc,s=d.sol,c=d.btc,e=d.eth,x=d.trx;
 var h='<div style="font-size:12px;opacity:.7;margin:2px 4px 8px">Read-only from public blockchain data. History syncs from this device and is saved in the panel.</div>';
 h+='<div class="card"><b style="font-size:14px">\ud83d\udfe1 USDT on BEP20 (BNB Smart Chain)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(b.balance==null?'unavailable right now':esc(b.balance)+' USDT')+'</div><div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_bsc)+'</div></div>';
 h+='<div id="wsync-bsc"></div>';
 h+='<h3>Incoming (BEP20)</h3>';
 h+=(b.txs&&b.txs.length)?('<div class="card" style="padding:0">'+wTxRows(b.txs,'https://bscscan.com/tx/','USDT')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming USDT transfers found yet.</div>';
 var solUsd=(SOL_PRICE!=null&&s.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(s.balance)*SOL_PRICE).toFixed(2)+' (1 SOL = $'+SOL_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udfe3 SOL (Solana)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(s.balance==null?'unavailable right now':esc(s.balance)+' SOL')+'</div>'+solUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_sol)+'</div></div>';
 h+='<div id="wsync-sol"></div>';
 h+='<h3>Incoming (Solana)</h3>';
 h+=(s.txs&&s.txs.length)?('<div class="card" style="padding:0">'+wTxRows(s.txs,'https://solscan.io/tx/','SOL')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming SOL transfers found yet.</div>';
 var btcUsd=(BTC_PRICE!=null&&c.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(c.balance)*BTC_PRICE).toFixed(2)+' (1 BTC = $'+BTC_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udfe0 BTC (Bitcoin)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(c.balance==null?'unavailable right now':esc(c.balance)+' BTC')+'</div>'+btcUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_btc)+'</div></div>';
 h+='<div id="wsync-btc"></div>';
 h+='<h3>Incoming (Bitcoin)</h3>';
 h+=(c.txs&&c.txs.length)?('<div class="card" style="padding:0">'+wTxRows(c.txs,'https://mempool.space/tx/','BTC')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming BTC transfers found yet.</div>';
 var ethUsd=(ETH_PRICE!=null&&e&&e.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(e.balance)*ETH_PRICE).toFixed(2)+' (1 ETH = $'+ETH_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udd37 ETH (Ethereum)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(e&&e.balance!=null?esc(e.balance)+' ETH':'unavailable right now')+'</div>'+ethUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_eth)+'</div></div>';
 h+='<div id="wsync-eth"></div>';
 h+='<h3>Incoming (Ethereum)</h3>';
 h+=(e&&e.txs&&e.txs.length)?('<div class="card" style="padding:0">'+wTxRows(e.txs,'https://etherscan.io/tx/','ETH')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming ETH transfers found yet.</div>';
 var trxUsd=(TRX_PRICE!=null&&x&&x.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(x.balance)*TRX_PRICE).toFixed(2)+' (1 TRX = $'+TRX_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udd34 TRX (Tron)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(x&&x.balance!=null?esc(x.balance)+' TRX':'unavailable right now')+'</div>'+trxUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_trx)+'</div></div>';
 h+='<div id="wsync-trx"></div>';
 h+='<h3>Incoming (Tron)</h3>';
 h+=(x&&x.txs&&x.txs.length)?('<div class="card" style="padding:0">'+wTxRows(x.txs,'https://tronscan.org/#/transaction/','TRX')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming TRX transfers found yet.</div>';
 document.getElementById('sec-wallet').innerHTML=h;
}
function wNote(id,msg){var el=document.getElementById(id);if(el)el.innerHTML=msg?'<div class="card" style="border:1px solid #d9a400;font-size:12px">'+esc(msg)+'</div>':'';}
function walletScanBsc(){
 if(WSC_B||!WLT)return;WSC_B=true;
 var addr=WLT.addr_bsc;
 rpcB('eth_call',[{to:USDT_BSC_C,data:'0x70a08231000000000000000000000000'+addr.slice(2).toLowerCase()},'latest']).then(function(hx){var am=usdtFromHex(hx);if(WLT){WLT.bsc.balance=am;renderWallet();}api('wallet','POST',{chain:'bsc',balance:am}).catch(function(){});}).catch(function(){});
 rpcB('eth_blockNumber',[]).then(function(bn){
  var latest=parseInt(bn,16);var scan=WLT.bsc.scan||0;if(!scan||scan>latest)scan=Math.max(0,latest-3000000);
  var todo=latest-scan;
  if(todo<3){wNote('wsync-bsc','');WSC_B=false;return;}
  var pct=Math.max(1,Math.min(99,Math.round(scan/latest*100)));
  wNote('wsync-bsc','Scanning BEP20 history from this device: about '+pct+'% done ('+todo.toLocaleString('en-US')+' blocks left). New transfers already appear below.');
  var from=scan+1,to=Math.min(latest,from+49999);
  var q=[{address:USDT_BSC_C,topics:[TT_C,null,'0x000000000000000000000000'+addr.slice(2).toLowerCase()],fromBlock:'0x'+from.toString(16),toBlock:'0x'+to.toString(16)}];
  rpcB('eth_getLogs',q).catch(function(){to=Math.min(latest,from+4999);q[0].toBlock='0x'+to.toString(16);return rpcB('eth_getLogs',q);}).then(function(logs){
   var news=[];
   (logs||[]).forEach(function(lg){news.push({tx:String(lg.transactionHash),li:parseInt(lg.logIndex,16),from:'0x'+String(lg.topics[1]).slice(26),amount:usdtFromHex(lg.data),blk:parseInt(lg.blockNumber,16),ts:0});});
   var fills=news.slice(0,4).map(function(t){return rpcB('eth_getBlockByNumber',['0x'+t.blk.toString(16),false]).then(function(b){t.ts=parseInt(b.timestamp,16)*1000;}).catch(function(){});});
   Promise.all(fills).then(function(){
    api('wallet','POST',{chain:'bsc',scan:to,txs:news}).then(function(d){WSC_B=false;if(d&&d.ok){WLT.bsc=d.bsc;renderWallet();walletScanBsc();}}).catch(function(){WSC_B=false;});
   });
  }).catch(function(){WSC_B=false;wNote('wsync-bsc','History scan paused (network limit). It continues on the next visit.');});
 }).catch(function(){WSC_B=false;});
}
function walletScanSol(){
 if(WSC_S||!WLT)return;WSC_S=true;
 var addr=WLT.addr_sol;
 fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){SOL_PRICE=Math.round(v*100)/100;renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.solana&&j.solana.usd){SOL_PRICE=j.solana.usd;renderWallet();}}).catch(function(){});});
 rpcS('getBalance',[addr]).then(function(v){if(v&&typeof v.value==='number'){var am=String(Math.round(v.value)/1e9);if(WLT){WLT.sol.balance=am;renderWallet();}api('wallet','POST',{chain:'sol',balance:am}).catch(function(){});}}).catch(function(){});
 if(WLT.sol.done){WSC_S=false;return;}
 wNote('wsync-sol','Scanning Solana history from this device... New transfers already appear below.');
 var pars={limit:10};if(WLT.sol.sig)pars.before=WLT.sol.sig;
 rpcS('getSignaturesForAddress',[addr,pars]).then(function(sigs){
  if(!sigs||!sigs.length){api('wallet','POST',{chain:'sol',done:true}).then(function(d){WSC_S=false;if(d&&d.ok){WLT.sol=d.sol;renderWallet();wNote('wsync-sol','');}}).catch(function(){WSC_S=false;});return;}
  var news=[];var chain=Promise.resolve();
  sigs.forEach(function(sg){chain=chain.then(function(){
   return rpcS('getTransaction',[sg.signature,{encoding:'jsonParsed',maxSupportedTransactionVersion:0}]).then(function(tx){
    if(!tx||!tx.meta)return;
    var keys=(tx.transaction&&tx.transaction.message&&tx.transaction.message.accountKeys)||[];
    var idx=-1,from='';
    for(var i2=0;i2<keys.length;i2++){var pk=(typeof keys[i2]==='string')?keys[i2]:keys[i2].pubkey;if(pk===addr)idx=i2;else if(!from&&keys[i2].signer)from=pk;}
    if(idx<0)return;
    var delta=((tx.meta.postBalances[idx]||0)-(tx.meta.preBalances[idx]||0))/1e9;
    if(delta>0.000000001)news.push({tx:String(sg.signature),li:0,from:from,amount:String(Math.round(delta*1e9)/1e9),usd:'',blk:tx.slot|0,ts:(tx.blockTime||0)*1000});
   }).catch(function(){});
  });});
  chain.then(function(){
   var donePost=function(){
    var last=sigs[sigs.length-1].signature;
    api('wallet','POST',{chain:'sol',txs:news,sig:last,done:sigs.length<10}).then(function(d){WSC_S=false;if(d&&d.ok){WLT.sol=d.sol;renderWallet();walletScanSol();}}).catch(function(){WSC_S=false;});
   };
   if(!news.length){donePost();return;}
   var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
   var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
   fetch('https://api.coingecko.com/api/v3/coins/solana/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(j){
    var ps=(j&&j.prices)||[];
    news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
    donePost();
   }).catch(function(){donePost();});
  });
 }).catch(function(){WSC_S=false;wNote('wsync-sol','History scan paused (network limit). It continues on the next visit.');});
}
function walletScanBtc(){
 if(WSC_BTC||!WLT)return;WSC_BTC=true;
 var addr=WLT.addr_btc;
 fetch('https://api.coinbase.com/v2/prices/BTC-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){BTC_PRICE=Math.round(v);renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.bitcoin&&j.bitcoin.usd){BTC_PRICE=j.bitcoin.usd;renderWallet();}}).catch(function(){});});
 fetch(BTC_API+'/address/'+addr).then(function(r){if(!r.ok)throw new Error('btc');return r.json();}).then(function(a){
  var sat=((a.chain_stats?a.chain_stats.funded_txo_sum-a.chain_stats.spent_txo_sum:0)+(a.mempool_stats?a.mempool_stats.funded_txo_sum-a.mempool_stats.spent_txo_sum:0));
  var am=String(sat/1e8);if(WLT){WLT.btc.balance=am;renderWallet();}api('wallet','POST',{chain:'btc',balance:am}).catch(function(){});
 }).catch(function(){});
 if(WLT.btc.done){WSC_BTC=false;return;}
 wNote('wsync-btc','Scanning Bitcoin history from this device... New transfers already appear below.');
 var news=[];var lastSeen='';var pages=0;
 function page(){
  var u=BTC_API+'/address/'+addr+'/txs'+(lastSeen?'/chain/'+lastSeen:'');
  return fetch(u).then(function(r){if(!r.ok)throw new Error('btc');return r.json();}).then(function(txs){
   pages++;
   (txs||[]).forEach(function(t){
    var got=0;(t.vout||[]).forEach(function(o){if(o.scriptpubkey_address===addr)got+=o.value;});
    if(got>0){var inp='';try{inp=t.vin[0].prevout.scriptpubkey_address||'';}catch(e){}
     news.push({tx:String(t.txid),li:0,from:inp,amount:String(got/1e8),usd:'',blk:(t.status&&t.status.block_height)||0,ts:((t.status&&t.status.block_time)||0)*1000});}
   });
   if(txs&&txs.length===50&&pages<5){lastSeen=txs[txs.length-1].txid;return page();}
   var donePost=function(){
    api('wallet','POST',{chain:'btc',txs:news,done:true}).then(function(d){WSC_BTC=false;if(d&&d.ok){WLT.btc=d.btc;renderWallet();wNote('wsync-btc','');}}).catch(function(){WSC_BTC=false;});
   };
   if(!news.length){donePost();return;}
   var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
   var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
   fetch('https://api.coingecko.com/api/v3/coins/bitcoin/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(j){
    var ps=(j&&j.prices)||[];
    news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
    donePost();
   }).catch(function(){donePost();});
  }).catch(function(){WSC_BTC=false;wNote('wsync-btc','History scan paused (network limit). It continues on the next visit.');});
 }
 page();
}
function walletScanEth(){
 if(WSC_ETH||!WLT||!WLT.eth)return;WSC_ETH=true;
 var addr=WLT.addr_eth;
 fetch('https://api.coinbase.com/v2/prices/ETH-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){ETH_PRICE=Math.round(v);renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.ethereum&&j.ethereum.usd){ETH_PRICE=j.ethereum.usd;renderWallet();}}).catch(function(){});});
 rpcE('eth_getBalance',[addr,'latest']).then(function(v){if(typeof v==='string'){var am=String(Math.round(parseInt(v,16)/1e14)/1e4);if(WLT&&WLT.eth){WLT.eth.balance=am;renderWallet();}api('wallet','POST',{chain:'eth',balance:am}).catch(function(){});}}).catch(function(){});
 if(WLT.eth.done){WSC_ETH=false;return;}
 wNote('wsync-eth','Scanning Ethereum history from this device... New transfers already appear below.');
 fetch(ETH_BS+'/api/v2/addresses/'+addr+'/transactions?filter=to').then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(j){
  var items=(j&&j.items)||[];var news=[];
  items.forEach(function(t){var val=0;try{val=Number(t.value||'0');}catch(e){}
   if(val>0&&t.to&&t.to.hash&&String(t.to.hash).toLowerCase()===addr.toLowerCase()&&(!t.method||t.method==='')){news.push({tx:String(t.hash||''),li:0,from:(t.from&&t.from.hash)||'',amount:String(Math.round(val/1e14)/1e4),usd:'',blk:Number(t.block||t.block_number||0),ts:t.timestamp?new Date(t.timestamp).getTime():0});}});
  var donePost=function(){api('wallet','POST',{chain:'eth',txs:news,done:!j.next_page_params}).then(function(d){WSC_ETH=false;if(d&&d.ok){WLT.eth=d.eth;renderWallet();wNote('wsync-eth','');}}).catch(function(){WSC_ETH=false;});};
  if(!news.length){donePost();return;}
  var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
  var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
  fetch('https://api.coingecko.com/api/v3/coins/ethereum/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(jj){
   var ps=(jj&&jj.prices)||[];
   news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
   donePost();
  }).catch(function(){donePost();});
 }).catch(function(){WSC_ETH=false;wNote('wsync-eth','History scan paused (network limit). It continues on the next visit.');});
}
function walletScanTrx(){
 if(WSC_TRX||!WLT||!WLT.trx)return;WSC_TRX=true;
 var addr=WLT.addr_trx;
 fetch('https://api.coinbase.com/v2/prices/TRX-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){TRX_PRICE=Math.round(v*1000)/1000;renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=tron&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.tron&&j.tron.usd){TRX_PRICE=j.tron.usd;renderWallet();}}).catch(function(){});});
 fetch(TRX_API+'/v1/accounts/'+addr).then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(j){var d0=(j&&j.data&&j.data[0])||null;var bal=d0&&typeof d0.balance==='number'?d0.balance:0;var am=String(Math.round(bal)/1e6);if(WLT&&WLT.trx){WLT.trx.balance=am;renderWallet();}api('wallet','POST',{chain:'trx',balance:am}).catch(function(){});}).catch(function(){});
 if(WLT.trx.done){WSC_TRX=false;return;}
 wNote('wsync-trx','Scanning Tron history from this device... New transfers already appear below.');
 fetch(TRX_API+'/v1/accounts/'+addr+'/transactions?only_to=true&limit=50').then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(j){
  var data=(j&&j.data)||[];var news=[];
  data.forEach(function(t){try{var cs=(t.raw_data&&t.raw_data.contract)||[];var c=cs[0]||{};if(c.type!=='TransferContract')return;var v=(c.parameter&&c.parameter.value)||{};var amt=Number(v.amount||0);if(amt<=0)return;var frm=String(v.owner_address||'');news.push({tx:String(t.txID||''),li:0,from:frm,amount:String(Math.round(amt)/1e6),usd:'',blk:0,ts:Number(t.block_timestamp||0)});}catch(e){}});
  var donePost=function(){api('wallet','POST',{chain:'trx',txs:news,done:true}).then(function(d){WSC_TRX=false;if(d&&d.ok){WLT.trx=d.trx;renderWallet();wNote('wsync-trx','');}}).catch(function(){WSC_TRX=false;});};
  if(!news.length){donePost();return;}
  var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
  var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
  fetch('https://api.coingecko.com/api/v3/coins/tron/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(jj){
   var ps=(jj&&jj.prices)||[];
   news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
   donePost();
  }).catch(function(){donePost();});
 }).catch(function(){WSC_TRX=false;wNote('wsync-trx','History scan paused (network limit). It continues on the next visit.');});
}

function cfFmt(n){return (n==null?'-':Number(n).toLocaleString('en-US'));}
function cfBytes(b){if(b>=1048576)return (b/1048576).toFixed(1)+' MB';if(b>=1024)return (b/1024).toFixed(1)+' KB';return b+' B';}
function cfColor(p){return p>=90?'#d33':p>=75?'#e8780a':p>=50?'#d9a400':'#2a9d4a';}
function cfBar(label,used,limit,note,bytes){
 var p=limit?Math.min(100,used/limit*100):0;var c=cfColor(p);
 var u=bytes?cfBytes(used):cfFmt(used),l=bytes?cfBytes(limit):cfFmt(limit);
 return '<div class="card"><div style="display:flex;justify-content:space-between"><b>'+esc(label)+'</b><b style="color:'+c+'">'+p.toFixed(p<10?2:1)+'%</b></div><div style="background:#8883;border-radius:6px;height:12px;margin:8px 0;overflow:hidden"><div style="width:'+Math.max(p,p>0?1:0)+'%;height:100%;background:'+c+'"></div></div><div style="font-size:13px">'+u+' of '+l+' used'+(limit-used>=0?' &middot; '+(bytes?cfBytes(limit-used):cfFmt(limit-used))+' left':' &middot; over the limit')+'</div>'+(note?'<div style="font-size:11px;opacity:.65;margin-top:3px">'+esc(note)+'</div>':'')+'</div>';
}
function cfCountdown(){var el=document.getElementById('cfcd');if(!el||!CFD)return;var ms=CFD.reset_at-Date.now();if(ms<0){ms=0;}var h=Math.floor(ms/3600000),m=Math.floor(ms%3600000/60000),s=Math.floor(ms%60000/1000);el.textContent=(h<10?'0':'')+h+':'+(m<10?'0':'')+m+':'+(s<10?'0':'')+s;if(ms===0&&!CFD._r){CFD._r=1;setTimeout(function(){loadCf(true);},3000);}}
function loadCf(force){
 var box=document.getElementById('sec-cloudflare');if(!CFD)box.innerHTML='<div class="card">Loading Cloudflare data...</div>';
 api('cloudflare'+(force?'?force=1':'')).then(function(d){
  if(d&&d.ok){CFD=d;renderCf();}else{box.innerHTML='<div class="card">Could not load Cloudflare data: '+esc(d&&d.error||'error')+'</div><button onclick="loadCf(true)">Try again</button>';}
 }).catch(function(e){box.innerHTML='<div class="card">Could not load Cloudflare data: '+esc(e)+'</div><button onclick="loadCf(true)">Try again</button>';});
 stopCf();CFT=setInterval(cfCountdown,1000);CFA=setInterval(function(){loadCf(false);},60000);
}
function renderCf(){
 var d=CFD,h='<div class="card"><b style="font-size:14px">☁️ Cloudflare usage (free plan)</b><div style="font-size:12px;opacity:.7;margin:4px 0">Day (UTC): '+esc(d.day_utc)+'. Refreshed '+(d.cached_age_s||0)+'s ago, auto-refresh every 60s.</div><div style="font-size:13px">Resets in <b id="cfcd" style="font-size:20px;color:#6c63ff">--:--:--</b> (at 00:00 UTC, which is 01:00 in Morocco, except during Ramadan)</div><button onclick="loadCf(true)" style="margin-top:8px">Refresh now</button></div>';
 if(d.usage){var u=d.usage,L=d.limits;
  h+='<h3>Usage today</h3><div style="font-size:11px;opacity:.65;margin:0 0 4px 4px">Source: Cloudflare analytics (official). Cloudflare may lag by a few minutes.</div>';
  h+=cfBar('Workers requests (all workers in the account)',u.workers,L.workers,'Includes the 5-minute cron runs. Errors today: '+u.workers_errors);
  h+=cfBar('KV reads',u.kv_reads,L.kv_reads,'');
  h+=cfBar('KV writes',u.kv_writes,L.kv_writes,'Most important: when this fills up, saving orders and balances fails');
  h+=cfBar('KV deletes',u.kv_deletes,L.kv_deletes,'');
  h+=cfBar('KV list operations',u.kv_lists,L.kv_lists,'');
  h+=cfBar('KV storage',u.kv_storage,L.kv_storage,u.kv_keys+' keys stored (total across namespaces, daily peak)',true);
  if(d.hourly_reads&&d.hourly_reads.length){var mx=1;d.hourly_reads.forEach(function(r){if(r.n>mx)mx=r.n;});
   h+='<div class="card"><b>KV reads per hour today (UTC)</b><div style="font-size:11px;opacity:.65">Source: Cloudflare analytics. Tall bars = busy hours.</div>';
   d.hourly_reads.forEach(function(r){h+='<div style="display:flex;align-items:center;gap:6px;font-size:12px;margin:3px 0"><span style="width:22px">'+esc(r.h)+'h</span><div style="flex:1;background:#8883;border-radius:4px;height:9px"><div style="width:'+(r.n/mx*100)+'%;height:100%;background:#6c63ff;border-radius:4px"></div></div><span style="width:56px;text-align:right">'+cfFmt(r.n)+'</span></div>';});
   h+='</div>';}
  if(d.workers_breakdown&&d.workers_breakdown.length){h+='<div class="card"><b>Workers requests by script</b><div style="font-size:11px;opacity:.65">Source: Cloudflare analytics</div>';d.workers_breakdown.forEach(function(r){h+='<div style="font-size:13px;margin-top:3px">'+esc(r.script)+' ('+esc(r.event)+'): <b>'+cfFmt(r.n)+'</b></div>';});h+='</div>';}
 }else{h+='<div class="card" style="border:1px solid #d33"><b>Official usage numbers are not available</b><div style="font-size:12px">'+esc(d.analytics_error||'unknown')+'. The sections below are measured by the bot.</div></div>';}
 var hl=d.health&&d.health.webhook;
 h+='<h3>Bot health</h3><div class="card"><div style="font-size:11px;opacity:.65">Source: Telegram and this worker, live</div>';
 if(hl&&!hl.error){h+='<div>Webhook: <b style="color:'+(hl.set&&hl.points_here?'#2a9d4a':'#d33')+'">'+(hl.set?(hl.points_here?'connected to this worker':'points to ANOTHER address'):'not set')+'</b></div><div>Pending updates: <b>'+hl.pending+'</b></div><div>Last Telegram error: '+(hl.last_error?esc(hl.last_error)+' ('+Math.round(hl.last_error_age_s/60)+' min ago)':'none')+'</div>';}else{h+='<div style="color:#d33">Could not reach Telegram</div>';}
 h+='<div>Last cron run: <b>'+(d.cron_last?esc(d.cron_last.replace('T',' ').replace('Z',' UTC')):'not seen yet today')+'</b> <span style="font-size:11px;opacity:.65">(every 5 min, from analytics)</span></div></div>';
 if(d.counts){var c=d.counts;h+='<h3>Store data</h3><div class="card"><div style="font-size:11px;opacity:.65">Source: store data (counts of orders and top-ups refresh every 30 min)</div><div>Products: <b>'+c.products+'</b> &middot; Users: <b>'+c.users+'</b></div><div>Instant sales: <b>'+c.instant_sales+'</b> &middot; Manual orders: <b>'+(c.manual_orders==null?'-':c.manual_orders)+'</b></div><div>Top-up requests: <b>'+(c.topup_requests==null?'-':c.topup_requests)+'</b> &middot; Support messages: <b>'+c.support_messages+'</b></div><div>Log entries: <b>'+c.log_entries+'</b></div>';
  var cc=d.catalog_cache;if(cc)h+='<div>Catalog cache: <b style="color:'+(cc.present?'#2a9d4a':'#d9a400')+'">'+(cc.present?'ready ('+cc.products+' products, '+(cc.age_s==null?'?':Math.round(cc.age_s/60)+' min old')+')':'empty (rebuilds on next use)')+'</b></div>';h+='</div>';}
 var m=d.measured;
 if(m){h+='<h3>Measured by the bot (approximate)</h3><div class="card"><div style="font-size:11px;opacity:.65">Source: counted inside the worker since this instance started ('+new Date(m.since).toUTCString().slice(5,25)+' UTC). Only this instance, so it is lower than the official numbers. Use it to see WHO uses reads.</div>';
  h+='<div style="margin-top:6px">Reads: <b>'+cfFmt(m.totals.read)+'</b> &middot; Writes: <b>'+cfFmt(m.totals.write)+'</b> &middot; Deletes: <b>'+cfFmt(m.totals.delete)+'</b> &middot; Lists: <b>'+cfFmt(m.totals.list)+'</b></div>';
  var nm={webhook:'Buyers using the bot','admin-state':'Admin panel / app refresh','admin-other':'Other admin actions',cron:'Cron (every 5 min)',other:'Other'};
  if(m.reads_by_source.length){h+='<div style="margin-top:6px"><b>Reads by source</b></div>';m.reads_by_source.forEach(function(r){h+='<div style="font-size:13px">'+esc(nm[r.src]||r.src)+': <b>'+cfFmt(r.n)+'</b></div>';});}
  if(m.top.length){h+='<div style="margin-top:6px"><b>Top key groups</b></div>';m.top.forEach(function(r){h+='<div style="font-size:12px">'+esc(nm[r.src]||r.src)+' &middot; '+esc(r.kind)+' &middot; '+esc(r.key)+': <b>'+cfFmt(r.n)+'</b></div>';});}
  h+='</div>';}
 h+='<h3>Plan and renewal</h3><div class="card"><div><b>'+esc(d.plan.name)+'</b></div><div style="font-size:13px;margin-top:4px">'+esc(d.plan.note)+'</div><div style="font-size:11px;opacity:.65;margin-top:4px">Limits shown: Workers 100,000 requests/day; KV 100,000 reads, 1,000 writes, 1,000 deletes, 1,000 lists per day, 1 GB storage (Cloudflare KV pricing page).</div></div>';
 h+='<h3>What costs what</h3><div class="card">'+d.cost_hints.map(function(x){return '<div style="font-size:13px;margin:4px 0">&bull; '+esc(x)+'</div>';}).join('')+'</div>';
 document.getElementById('sec-cloudflare').innerHTML=h;cfCountdown();
}
function showTab(name,el){
 if(name==='texts')loadTexts();
 if(name==='refs')loadRefs();
 if(name==='ordmsg')loadOrdMsg();
 if(name==='cloudflare')loadCf(false);else stopCf();
 if(name==='wallet')loadWallet(false);else stopWallet();
 var tabs=document.querySelectorAll('.tab');for(var i=0;i<tabs.length;i++)tabs[i].className='tab';
 el.className='tab on';
 ['products','orders','topups','wd','users','refs','support','broadcast','logs','texts','cloudflare','ordmsg','wallet','settings'].forEach(function(t){document.getElementById('sec-'+t).hidden=(t!==name);});
}
function renderStats(){
 var s=S.stats;
 document.getElementById('stats').innerHTML=
 '<div class="stat"><b>'+s.users+'</b><span>Buyers</span></div>'+
 '<div class="stat"><b>'+s.sales+'</b><span>Sales</span></div>'+
 '<div class="stat"><b>'+usd(s.revenue)+'</b><span>Revenue</span></div>'+
 '<div class="stat"><b>'+s.pending_topups+' / '+s.pending_orders+'</b><span>Pending top-ups / orders</span></div>'+
 '<div class="card" style="grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:12px">'+
 '<div style="flex:1;min-width:210px"><b style="font-size:22px;color:#059669">'+usd(s.revenue)+'</b>'+
 '<div style="font-size:13px;font-weight:700;color:#111827">\\ud83d\\udcb8 Gross recorded sales since last reset</div>'+
 '<div style="font-size:12px;color:#6b7280">Counts recorded sales only; Reset clears the counter and moves no funds. Every reset is saved in Logs with its amount.</div></div>'+
 '<button class="big" style="background:#dc2626;flex:0 0 auto" onclick="resetProfits()">\\ud83d\\udd04 Reset profits</button>'+
 '</div>';
}
function resetProfits(){
 if(!confirm('Reset profits to $0.00?\\n\\nThe current amount stays saved in Logs.'))return;
 api('reset-revenue','POST',{}).then(function(d){if(d.ok){load();}else{alert('Error - try again.');}});
}
function renderProducts(){
 var h='<div class="card"><b style="font-size:14px">'+(EDIT?'✏️ Edit '+EDIT:'➕ Add product')+'</b>'+
 '<label>Name</label><input id="f-name">'+
 '<label>Price (USD)</label><input id="f-price" inputmode="decimal" placeholder="3.50">'+
 '<label>Stock (units you deliver manually)</label><input id="f-stock" inputmode="numeric" placeholder="0">'+
 '<label>Folder (brand group, e.g. ChatGPT — empty = auto from name)</label><input id="f-folder" placeholder="auto">'+
 '<label>Category chip label (optional)</label><input id="f-cat" placeholder="Other">'+
 '<label>Image URL (optional)</label><input id="f-image" placeholder="https://…">'+
 '<label>Referrals needed to buy with referrals (7-10, empty = auto by price)</label><input id="f-refcost" inputmode="numeric" placeholder="auto">'+
 '<label>Description (use {price} to show the current price)</label><textarea id="f-desc"></textarea>'+
 '<label>Message sent to the customer after ordering this product (optional, overrides the type message)</label><textarea id="f-cmsg" placeholder="Empty = use the message of its type, or send nothing"></textarea>'+
 '<label style="margin-top:10px"><input type="checkbox" id="f-active" checked style="width:auto"> Visible in store</label>'+
 '<button class="big" onclick="saveProduct()">'+(EDIT?'💾 Save changes':'➕ Add product')+'</button>'+
 (EDIT?'<button class="big" style="background:#6b7280" onclick="resetForm()">Cancel edit</button>':'')+
 '<div class="msg" id="pmsg"></div></div>';
 h+='<h3>Folders order</h3>'+folderHtml()+'<h3>Products order</h3>';
 S.products.forEach(function(p){
  h+='<div class="card'+(p.active?'':' off')+'"><div class="prow"><div class="pinfo"><b>'+esc(p.name)+(p.active?'':'<span class="pill h">hidden</span>')+'</b>'+
  '<span>'+usd(p.price_cents)+' · 🎁 '+p.ref_cost+' · stock '+p.supplier_stock+(p.instant?' + '+p.instant+' instant':'')+' · folder '+(p.folder?esc(p.folder):'auto')+' · '+p.id+'</span></div>'+
  '<button class="mini" onclick="moveUp(\\''+p.id+'\\')">↑</button>'+
  '<button class="mini" onclick="moveDown(\\''+p.id+'\\')">↓</button>'+
  '<button class="mini" onclick="editP(\\''+p.id+'\\')">Edit</button>'+
  '<button class="mini" onclick="toggleP(\\''+p.id+'\\','+(!p.active)+')">'+(p.active?'Hide':'Show')+'</button>'+
  '<button class="mini danger" onclick="delP(\\''+p.id+'\\')">✕</button></div></div>';
 });
 document.getElementById('sec-products').innerHTML=h;
 if(EDIT){var p=null;S.products.forEach(function(x){if(x.id===EDIT)p=x;});
  if(p){document.getElementById('f-name').value=p.name;document.getElementById('f-price').value=(p.price_cents/100).toFixed(2);
  document.getElementById('f-stock').value=p.supplier_stock;document.getElementById('f-folder').value=p.folder||'';
  document.getElementById('f-cat').value=p.cat||'';document.getElementById('f-image').value=p.image||'';
  document.getElementById('f-desc').value=p.desc||'';document.getElementById('f-cmsg').value=p.confirm_msg||'';document.getElementById('f-refcost').value=p.ref_custom?p.ref_cost:'';document.getElementById('f-active').checked=p.active;}}
}
var RD=null;
function loadRefs(){
 var el=document.getElementById('sec-refs');if(!RD)el.innerHTML='<div class="card">Loading…</div>';
 api('refs','POST',{}).catch(function(){return null;}).then(function(d){
  if(!d||!d.ok){el.innerHTML='<div class="card">Could not load. Close and reopen the panel, then try again.</div>';return;}
  RD=d;drawRefs();
 });
}
function drawRefs(){
 var el=document.getElementById('sec-refs');var y=window.scrollY;var d=RD;
 var h='<div class="card"><button class="mini '+(d.auto?'ok':'danger')+'" style="font-size:14px;padding:10px 14px" onclick="refAuto()">'+(d.auto?'🟢 Auto-accept: ON (tap to turn OFF)':'🔴 Auto-accept: OFF (tap to turn ON)')+'</button><div style="font-size:12px;margin-top:6px">'+(d.auto?'New referrals are accepted automatically and the referrer is notified.':'New referrals wait here for you to accept or reject.')+'</div></div><h3>Pending referrals ('+d.pending.length+')</h3>'+(d.pending.length?'<div class="card"><button class="mini ok" onclick="refBulk(\\'accept\\')">✅ Accept all ('+d.pending.length+')</button> <button class="mini danger" onclick="refBulk(\\'reject\\')">❌ Reject all ('+d.pending.length+')</button><div id="rbmsg" style="font-size:12px;margin-top:6px"></div></div>':'')+'<div class="card" style="font-size:12px">Only accepted referrals count. Accept = the referrer gets +1 approved referral and a notice. Reject = nothing is sent.</div>';
 d.pending.forEach(function(x){var r=x.referrer_info||{};
  h+='<div class="card"><div class="pinfo"><b>New user '+esc(x.kid)+' '+esc(x.name)+' '+esc(x.username)+'</b><span>joined '+when(x.ts)+'</span></div>'+
  '<div style="font-size:12px;margin-top:4px">Referrer: <b>'+esc(x.referrer)+'</b> · joined via link '+(r.joined||0)+' · approved '+(r.ok||0)+' · used '+(r.used||0)+' · balance '+usd(r.balance||0)+'</div>'+
  '<div style="margin-top:8px"><button class="mini ok" onclick="refDecide(\\''+x.kid+'\\',\\'accept\\')">✅ Accept</button> <button class="mini danger" onclick="refDecide(\\''+x.kid+'\\',\\'reject\\')">❌ Reject</button></div></div>';
 });
 if(!d.pending.length)h+='<div class="card">No pending referrals.</div>';
 h+='<h3>Referrers: edit counts manually</h3>';
 d.rows.forEach(function(r){
  h+='<div class="card"><div class="pinfo"><b>User '+esc(r.uid)+'</b><span>joined '+r.joined+' · approved '+r.ok+' · used '+r.used+' · available '+Math.max(0,r.ok-r.used)+' · balance '+usd(r.balance)+'</span></div>'+
  '<div style="margin-top:8px"><button class="mini" onclick="refSet(\\''+r.uid+'\\',null,-1)">−1</button> <input id="rf-'+r.uid+'" inputmode="numeric" value="'+r.ok+'" style="width:60px"> <button class="mini ok" onclick="refSet(\\''+r.uid+'\\',document.getElementById(\\'rf-'+r.uid+'\\').value,0)">Save</button> <button class="mini" onclick="refSet(\\''+r.uid+'\\',null,1)">+1</button></div></div>';
 });
 el.innerHTML=h;window.scrollTo(0,y);
}
function refApply(uid,okc){
 if(!RD)return;var f=false;
 RD.rows.forEach(function(r){if(r.uid===uid){r.ok=okc;f=true;}});
 if(!f)RD.rows.unshift({uid:uid,joined:0,ok:okc,used:0,balance:0});
 RD.pending.forEach(function(x){if(x.referrer===uid&&x.referrer_info)x.referrer_info.ok=okc;});
}
var FT=null,FTmsg='';
function loadFT(){ftCall({});stCall({});}
function ftCall(b){api('feat','POST',b).then(function(d){if(d&&d.ok){FT=d;FTmsg=d.msg||'';drawFT();}else{FTmsg='Error: '+((d&&d.error)||'');drawFT();}}).catch(function(){FTmsg='Error.';drawFT();});}
function ftSw(k){if(!FT)return;var o={};o[k]=FT.feat[k]?0:1;ftCall({set:o});}
function ftLine(k,label){var on=FT.feat[k];return '<div style="margin:4px 0">'+label+' <button class="mini '+(on?'ok':'')+'" onclick="ftSw(String.fromCharCode('+k.split('').map(function(c){return c.charCodeAt(0);}).join(',')+'))">'+(on?'ON (tap to switch off)':'OFF (tap to switch on)')+'</button></div>';}
var ST=null,STmsg='';
function stCall(b){return api('stats','POST',b||{}).then(function(d){if(d&&d.ok){ST=d;drawStats();}else{STmsg='Error: '+((d&&d.error)||'');drawStats();}}).catch(function(){STmsg='Error.';drawStats();});}
function stSave(){if(!ST)return;var L={};ST.defs.forEach(function(d){var k=d[0];L[k]={show:document.getElementById('stShow'+k).checked?1:0,mode:document.getElementById('stMode'+k).value,val:document.getElementById('stVal'+k).value};});api('stats','POST',{save:1,on:document.getElementById('stOn').checked?1:0,lines:L,tp:{bank:(document.getElementById('tpBank')&&document.getElementById('tpBank').checked)?1:0,card:(document.getElementById('tpCard')&&document.getElementById('tpCard').checked)?1:0}}).then(function(d){STmsg=d&&d.ok?'Saved.':'Error: '+((d&&d.error)||'');stCall({});});}
function drawStats(){
 var el=document.getElementById('stbar');if(!el)return;
 if(!ST){el.innerHTML=STmsg?'<div class="card" style="margin-top:14px">'+STmsg+'</div>':'';return;}
 var h='<div class="card" style="margin-top:14px"><b>\ud83d\udcca Store Stats screen (public)</b> <span style="font-size:12px">'+STmsg+'</span><p style="font-size:12px;color:#9aa">Customers open this screen from a button in the bot main menu. For each line choose to show the live number from the store, or a value you type yourself (for example your real totals including sales outside Telegram). While it is OFF, customers see nothing.</p>'+
 '<div style="margin:6px 0"><label><input type="checkbox" id="stOn"'+(ST.cfg.on?' checked':'')+'> Show the Store Stats button and screen to customers</label></div>'+
 '<div style="margin-top:12px;padding-top:10px;border-top:1px solid #e5e7eb"><b>💳 Top-up menu buttons</b><div style="font-size:12px;opacity:.7">Crypto always stays visible. Unchecked hides that button for customers.</div></div>'+
 '<div style="margin:6px 0"><label><input type="checkbox" id="tpBank"'+(ST.tp&&ST.tp.bank!==false?' checked':'')+'> Show "Bank transfer" in the Top-up menu</label></div>'+
 '<div style="margin:6px 0"><label><input type="checkbox" id="tpCard"'+(ST.tp&&ST.tp.card!==false?' checked':'')+'> Show "Card" in the Top-up menu</label></div>'+
 '<table style="width:100%;font-size:13px"><tr><th style="text-align:left">Line</th><th>Show</th><th>Source</th><th>Typed value</th><th>Live now</th></tr>';
 ST.defs.forEach(function(d){var k=d[0],l=(ST.cfg.lines||{})[k]||{};
  h+='<tr><td>'+d[1]+' '+d[2]+'</td>'+
  '<td><input type="checkbox" id="stShow'+k+'"'+(l.show===0?'':' checked')+'></td>'+
  '<td><select id="stMode'+k+'"><option value="live"'+(l.mode==='typed'?'':' selected')+'>Live number</option><option value="typed"'+(l.mode==='typed'?' selected':'')+'>Typed value</option></select></td>'+
  '<td><input id="stVal'+k+'" value="'+String(l.val||'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" placeholder="type a value" style="width:90px"></td>'+
  '<td>'+String(ST.live[k]).replace(/</g,'&lt;')+'</td></tr>';});
 h+='</table><div style="margin-top:8px"><button class="mini ok" onclick="stSave()">Save</button></div></div>';
 el.innerHTML=h;
}
function drawFT(){
 var el=document.getElementById('ftbar');if(!el||!FT)return;
 var s=FT.stats,h='<div class="card"><b>⭐ Extra features</b> <span style="font-size:12px">(all OFF until you switch them on)</span>';
 h+='<div style="font-size:12px;margin:6px 0">📊 Users: '+s.users+' · Sales: '+s.sales+' · Revenue: $'+(s.revenue_cents/100).toFixed(2)+' · Support messages: '+s.support+' · Waiting for restock: '+s.notify_waiting+' ('+s.notify_products+' products)</div>';
 h+=ftLine('notify','🔔 Notify me when back in stock')+'<div style="margin-left:12px"><button class="mini" onclick="ftNotify()">Send alerts now for restocked products</button></div>';
 h+=ftLine('coupon','🏷 Discount coupons');
 h+='<div style="margin-left:12px;font-size:12px">';
 FT.coupons.forEach(function(c,i){h+='<div>'+esc(c.code)+': '+c.pct+'% off, used '+c.used+(c.max?' of '+c.max:'')+(c.exp?' · until '+new Date(c.exp).toISOString().slice(0,10):'')+' <button class="mini" onclick="ftDelC('+i+')">Delete</button></div>';});
 h+='<button class="mini" onclick="ftNewC()">+ New coupon</button></div>';
 h+=ftLine('deal','🔥 Deal of the day');
 h+='<div style="margin-left:12px;font-size:12px">'+(FT.deal&&FT.deal.until>Date.now()?esc(FT.deal.name)+': '+FT.deal.pct+'% off until '+new Date(FT.deal.until).toISOString().slice(0,16).replace('T',' ')+' UTC <button class="mini" onclick="ftClearDeal()">End deal</button>':'No active deal. ')+' <button class="mini" onclick="ftNewDeal()">Set deal</button></div>';
 h+=ftLine('orderhelp','❗ Problem with my order button');
 h+=ftLine('top','🏆 Top inviters ranking');
 h+='<div style="margin-left:12px;font-size:12px">Reward: '+(FT.topcfg.reward_cents?'$'+(FT.topcfg.reward_cents/100).toFixed(2)+' store credit to the top '+(FT.topcfg.n||3)+' each month':'none set')+' <button class="mini" onclick="ftTopCfg()">Set reward</button> <button class="mini danger" onclick="ftPay()">Pay this month reward</button></div>';
 h+='<div style="font-size:13px;margin-top:8px"><b>🔒 Buying rules</b> <span style="font-size:12px">(a customer who meets either rule can buy)</span></div>';
 h+=ftLine('gate_bal','💳 Rule 1: minimum wallet balance');
 h+='<div style="margin-left:12px;font-size:12px">Customers need at least <b>$'+((FT.feat.gate_min_cents===undefined?500:FT.feat.gate_min_cents)/100).toFixed(2)+'</b> in their wallet to buy. <button class="mini" onclick="ftGateMin()">Change amount</button></div>';
 h+=ftLine('gate_ref','🎁 Rule 2: invited friends');
 h+='<div style="margin-left:12px;font-size:12px">Inviting <b>'+(FT.feat.gate_friends===undefined?10:FT.feat.gate_friends)+'</b> friends unlocks buying. <button class="mini" onclick="ftGateFriends()">Change number</button></div>';
 if(FTmsg)h+='<div style="font-size:12px;margin-top:6px">'+esc(FTmsg)+'</div>';
 el.innerHTML=h+'</div>';
}
function ftNotify(){if(confirm('Send back-in-stock alerts to customers who tapped Notify me?'))ftCall({notifysend:true});}
function ftNewC(){var c=prompt('Coupon code (letters and numbers)','');if(!c)return;var p=prompt('Percent off (1-90)','10');if(!p)return;var m=prompt('Max total uses (0 = unlimited)','0');var d=prompt('Valid for how many days (0 = no end)','0');ftCall({coupon:{code:c,pct:p,max:m,days:d}});}
function ftDelC(i){var c=FT.coupons[i];if(c&&confirm('Delete coupon '+c.code+'?'))ftCall({delcoupon:c.code});}
function ftNewDeal(){var pid=prompt('Product id for the deal (example p12). Find it in the Products tab.','');if(!pid)return;var p=prompt('Percent off (1-90)','20');if(!p)return;var hh=prompt('Hours the deal lasts','24');ftCall({deal:{pid:pid,pct:p,hours:hh}});}
function ftClearDeal(){ftCall({deal:null});}
function ftTopCfg(){var r=prompt('Reward in USD per winner (0 = none)','0.5');if(r===null)return;var n=prompt('How many winners (1-10)','3');ftCall({topcfg:{reward_usd:r,n:n}});}
function ftPay(){if(confirm('Pay the reward now to this month top inviters? It can only be done once per month.'))ftCall({payout:true});}
function ftGateMin(){if(!FT)return;var v=prompt('Minimum wallet balance in USD that unlocks buying (rule 1). Example: 5',((FT.feat.gate_min_cents===undefined?500:FT.feat.gate_min_cents)/100).toFixed(2));if(v===null)return;ftCall({gatecfg:{min_usd:v}});}
function ftGateFriends(){if(!FT)return;var v=prompt('How many invited friends unlock buying (rule 2)?',String(FT.feat.gate_friends===undefined?10:FT.feat.gate_friends));if(v===null)return;ftCall({gatecfg:{friends:v}});}
var BP={undo:null,prev:null,busy:false,msg:''};
function loadBP(){api('bulkprice','POST',{}).then(function(d){if(d&&d.ok){BP.undo=d.undo;drawBP();}}).catch(function(){});}
function bpMoney(c){return '$'+(c/100).toFixed(2);}
function drawBP(){
 var el=document.getElementById('bpbar');if(!el)return;
 var h='<div class="card"><b>💲 Bulk price change</b>';
 if(BP.prev){
  var p=BP.prev;h+='<div style="font-size:12px;margin:6px 0">'+(p.pct>0?'+':'')+p.pct+'% on ALL '+p.rows.length+' products. Check old and new prices, then apply.</div><div style="max-height:260px;overflow:auto;font-size:12px;border:1px solid #444;padding:6px;border-radius:8px">';
  p.rows.forEach(function(r){h+='<div>'+esc(r.name)+': '+bpMoney(r.old)+' → <b>'+bpMoney(r.now)+'</b>'+(r.active?'':' (hidden)')+'</div>';});
  h+='</div><div style="margin-top:8px"><button class="mini ok" onclick="bpApply()">Apply to all</button> <button class="mini" onclick="bpCancel()">Cancel</button></div>';
 }else{
  h+='<div style="font-size:12px;margin:6px 0">Raise or lower every product price by a percentage. You see the old and new prices first, and you can undo.</div><button class="mini danger" onclick="bpStart()"'+(BP.busy?' disabled':'')+'>Change all prices by %</button>';
  if(BP.undo)h+=' <button class="mini" onclick="bpUndo()"'+(BP.busy?' disabled':'')+'>↩ Undo last change ('+(BP.undo.pct>0?'+':'')+BP.undo.pct+'%, '+BP.undo.count+' products)</button>';
 }
 if(BP.msg)h+='<div style="font-size:12px;margin-top:6px">'+esc(BP.msg)+'</div>';
 el.innerHTML=h+'</div>';
}
function bpStart(){
 var v=prompt('Percent change for ALL products. Example: 20 = +20%, -10 = -10%','20');if(v===null)return;
 var pct=parseFloat(v);if(!isFinite(pct)||pct===0||pct<-90||pct>500){alert('Enter a number between -90 and 500 (not 0).');return;}
 BP.msg='Loading preview…';drawBP();
 api('bulkprice','POST',{pct:pct}).then(function(d){if(d&&d.ok){BP.prev=d;BP.msg='';}else BP.msg='Error.';drawBP();}).catch(function(){BP.msg='Error.';drawBP();});
}
function bpCancel(){BP.prev=null;BP.msg='';drawBP();}
function bpApply(){
 if(BP.busy||!BP.prev)return;var p=BP.prev;
 if(!confirm('Apply '+(p.pct>0?'+':'')+p.pct+'% to all '+p.rows.length+' products now?'))return;
 BP.busy=true;var ids=p.rows.map(function(r){return r.id;});var i=0;
 function step(){
  if(i>=ids.length){BP.busy=false;BP.prev=null;BP.msg='Done ✅ '+ids.length+' prices changed.';load();return;}
  var part=ids.slice(i,i+25);
  api('bulkprice','POST',{apply:true,pct:p.pct,ids:part,first:i===0,final:i+25>=ids.length}).then(function(d){
   if(d&&d.ok){i+=25;BP.msg='Working… '+Math.min(i,ids.length)+' of '+ids.length;drawBP();step();}
   else{BP.busy=false;BP.msg='Stopped. Some prices may be changed. Tap Undo to restore all.';loadBP();}
  }).catch(function(){BP.busy=false;BP.msg='Stopped. Some prices may be changed. Tap Undo to restore all.';loadBP();});
 }
 step();
}
function bpUndo(){
 if(BP.busy||!BP.undo)return;
 if(!confirm('Restore the previous prices of '+BP.undo.count+' products?'))return;
 BP.busy=true;var ids=BP.undo.ids.slice();var i=0;
 function step(){
  if(i>=ids.length){api('bulkprice','POST',{undo_done:true}).then(function(){BP.busy=false;BP.undo=null;BP.msg='Prices restored ✅';load();});return;}
  api('bulkprice','POST',{undo:true,ids:ids.slice(i,i+25)}).then(function(d){
   if(d&&d.ok){i+=25;BP.msg='Restoring… '+Math.min(i,ids.length)+' of '+ids.length;drawBP();step();}
   else{BP.busy=false;BP.msg='Stopped. Tap Undo again.';loadBP();}
  }).catch(function(){BP.busy=false;BP.msg='Stopped. Tap Undo again.';loadBP();});
 }
 step();
}
var OM=null,OMF=[];
function loadOrdMsg(){api('confmsg','POST',{}).then(function(d){if(d&&d.ok){OM=d.map||{};drawOrdMsg();}else{document.getElementById('sec-ordmsg').innerHTML='<div class="card">Could not load.</div>';}}).catch(function(){});}
function drawOrdMsg(){
 var el=document.getElementById('sec-ordmsg');var seen={};OMF=[];
 ((S&&S.products)||[]).forEach(function(p){var f=p.folder_eff||'Other';if(!seen[f]){seen[f]=1;OMF.push(f);}});
 OMF.sort();
 var h='<div class="card" style="font-size:12px">Write the message customers get right after they order a product of that type (a folder). It is sent after the normal order confirmation. Leave empty to send nothing. You can also set a message on a single product (edit the product); that one wins over the type message. You may use {name} and {price}.</div>';
 OMF.forEach(function(f,i){
  h+='<div class="card"><b>'+esc(f)+'</b><textarea id="om-'+i+'" style="width:100%;min-height:70px;margin-top:6px">'+esc(OM[f]||'')+'</textarea><div style="margin-top:6px"><button class="mini ok" onclick="omSave('+i+')">Save</button> <span id="oms-'+i+'" style="font-size:12px"></span></div></div>';
 });
 el.innerHTML=h;
}
function omSave(i){
 var t=document.getElementById('om-'+i).value;var st=document.getElementById('oms-'+i);st.textContent='Saving…';
 api('confmsg','POST',{folder:OMF[i],text:t}).then(function(d){if(d&&d.ok){OM=d.map||{};st.textContent=t.trim()?'Saved ✅':'Cleared ✅';}else st.textContent='Error';}).catch(function(){st.textContent='Error';});
}
var CM=null;
function loadCat(){api('catmode','POST',{}).then(function(d){if(d&&d.ok){CM=d;drawCat();}}).catch(function(){});}
function drawCat(){
 var el=document.getElementById('catbar');if(!el||!CM)return;
 var h='<div class="card"><b>'+(CM.on?'🛍 Catalog: only "'+esc(CM.kw)+'" products, no folders':'🛍 Catalog: all products with folders')+'</b>';
 h+='<div style="font-size:12px;margin:6px 0">'+(CM.on?'Customers see '+CM.shown+' of '+CM.total+' products as one list: '+esc((CM.names||[]).join(', '))+'. Nothing is deleted.':'Customers see all '+CM.total+' active products in folders.')+'</div>';
 h+=CM.on?'<button class="mini ok" onclick="catToggle()">Show all products again (folders back)</button>':'<button class="mini danger" onclick="catToggle()">Show only Gemini products, no folders</button>';
 el.innerHTML=h+'</div>';
}
var PAY=null,PAYG=false,PAYK=false;
function loadPay(){api('pm','POST',{}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}}).catch(function(){});}
function drawPay(){
 var el=document.getElementById('pmbar');if(!el||!PAY)return;
 var h='<div class="card"><b>💳 Payment methods (what customers can use to top up)</b><div style="font-size:12px;margin:6px 0;opacity:.8">Turn a method OFF to hide it from customers. All customer texts follow the methods that are ON. Settings stay saved.</div>';
 var n=0;
 for(var i=0;i<PAY.length;i++){var m=PAY[i];if(m.on)n++;
  h+='<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #262a31"><div style="min-width:0"><b>'+esc(m.label)+'</b><div style="font-size:11px;opacity:.7;word-break:break-all">'+esc(m.detail)+'</div></div>'
  +'<button class="mini '+(m.on?'ok':'danger')+'" onclick="paySw('+i+')">'+(m.on?'ON (tap to turn OFF)':'OFF (tap to turn ON)')+'</button></div>';}
 h+='<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #262a31"><div style="min-width:0"><b>📖 How to pay button</b><div style="font-size:11px;opacity:.7">Shows the How-to-pay guides on the Top up screen (step 1: network, step 2: app). Texts editable in Texts.</div></div><button class="mini '+(PAYG?'ok':'danger')+'" onclick="payGuide()">'+(PAYG?'ON (tap to turn OFF)':'OFF (tap to turn ON)')+'</button></div>';
 h+='<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #262a31"><div style="min-width:0"><b>⌨️ Keyboard menu style</b><div style="font-size:11px;opacity:.7">ON: the main menu is a keyboard at the bottom of the chat, one wide button per row with the price on it. OFF: the old buttons under the message.</div></div><button class="mini '+(PAYK?'ok':'danger')+'" onclick="payKbm()">'+(PAYK?'ON (tap to turn OFF)':'OFF (tap to turn ON)')+'</button></div>';
 if(!n)h+='<div style="color:#ef4444;font-size:12px;margin-top:6px">No method is ON: customers see that top-ups are unavailable.</div>';
 el.innerHTML=h+'</div>';
}
function payKbm(){api('pm','POST',{set:{kbm:PAYK?0:1}}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}else{alert('Error');}}).catch(function(){alert('Error');});}
function payGuide(){api('pm','POST',{set:{guide:PAYG?0:1}}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}else{alert('Error');}}).catch(function(){alert('Error');});}
function paySw(i){var m=PAY[i];var o={};o[m.id]=m.on?0:1;
 api('pm','POST',{set:o}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}else{alert(d&&d.error==='no_address'?'Set the address in Settings first.':'Error');}}).catch(function(){alert('Error');});}
function catToggle(){
 if(!CM)return;var on=!CM.on;
 if(!confirm(on?'Hide all products except Gemini and remove folders for customers? Nothing is deleted and you can undo it here.':'Show all products with folders again?'))return;
 api('catmode','POST',{on:on,kw:'gemini'}).then(function(d){if(d&&d.ok){CM=d;drawCat();}else{loadCat();}}).catch(function(){loadCat();});
}
var MT=null,MTAT=0;
function loadMaint(){api('maint','POST',{}).then(function(d){if(d&&d.ok){MT=d;MTAT=Date.now();drawMaint();}}).catch(function(){});}
function maintTxt(){
 if(!MT.maint)return 'Store open';
 if(!MT.timed)return 'Maintenance ON (no end time)';
 var l=MT.left_ms-(Date.now()-MTAT);if(l<=0)return 'Maintenance ending...';
 var m=Math.ceil(l/60000);return 'Maintenance ON, ends in '+(m>=60?Math.floor(m/60)+' h '+(m%60)+' min':m+' min');
}
function drawMaint(){
 var el=document.getElementById('maintbar');if(!el||!MT)return;
 var h='<div class="card"><b>'+(MT.maint?'🛠 ':'🟢 ')+maintTxt()+'</b>';
 if(MT.maint){
  h+='<div style="font-size:12px;margin:6px 0">Customers only see the maintenance message with the time left. You can still use the admin panel.</div>'+
  '<button class="mini" onclick="maintExt(30)">+30 min</button> <button class="mini" onclick="maintExt(60)">+1 h</button> <button class="mini" onclick="maintCustom()">+ custom</button> <button class="mini ok" onclick="maintOff()">Turn OFF now</button>';
 }else{
  h+='<div style="font-size:12px;margin:6px 0">Customers can use the store normally.</div><button class="mini danger" onclick="maintOn()">Turn maintenance ON</button>';
 }
 el.innerHTML=h+'</div>';
}
function maintCall(b){api('maint','POST',b).then(function(d){if(d&&d.ok){MT=d;MTAT=Date.now();drawMaint();}else{loadMaint();}}).catch(function(){loadMaint();});}
function maintExt(n){maintCall({extend:n});}
function maintCustom(){var v=prompt('Add how many minutes?','45');if(v===null)return;var n=parseInt(v,10);if(!(n>0))return;maintCall({extend:n});}
function maintOff(){if(!confirm('Turn maintenance OFF now? The store opens for customers immediately.'))return;maintCall({on:false});}
function maintOn(){var v=prompt('Maintenance for how many minutes? (leave empty = until you turn it off)','60');if(v===null)return;var n=parseInt(v,10)||0;if(!confirm('Turn ON maintenance'+(n?' for '+n+' minutes':' with no end time')+'? Customers will only see the maintenance message and cannot buy, top up or use referrals.'))return;maintCall({on:true,minutes:n});}
setInterval(function(){if(MT&&MT.maint&&MT.timed){if(MT.left_ms-(Date.now()-MTAT)<=0)loadMaint();else drawMaint();}},30000);
function refAuto(){
 if(!RD)return;var on=!RD.auto;
 if(on&&!confirm('Turn ON auto-accept? New referrals will be accepted automatically and referrers notified.'))return;
 api('refauto','POST',{on:on}).then(function(d){if(d&&d.ok){RD.auto=d.auto;drawRefs();}else{loadRefs();}}).catch(function(){loadRefs();});
}
var RBUSY=false;
function refBulk(action){
 if(RBUSY||!RD||!RD.pending.length)return;
 var n=RD.pending.length;
 if(!confirm((action==='accept'?'Accept':'Reject')+' ALL '+n+' pending referrals?'+(action==='accept'?' Each referrer will be notified.':' Nobody will be notified.')))return;
 RBUSY=true;var done=0;
 function step(){
  var m=document.getElementById('rbmsg');if(m)m.textContent='Working… '+done+' of '+n;
  api('refbulk','POST',{action:action}).then(function(d){
   if(!d||!d.ok){RBUSY=false;loadRefs();return;}
   d.results.forEach(function(r){RD.pending=RD.pending.filter(function(x){return x.kid!==r.kid;});if(r.referrer!==undefined&&r.ok_count!==undefined)refApply(String(r.referrer),r.ok_count);});
   done+=d.done;drawRefs();
   if(d.remaining>0&&d.done>0){var m2=document.getElementById('rbmsg');if(m2)m2.textContent='Working… '+done+' of '+n;step();}else{RBUSY=false;loadRefs();}
  }).catch(function(){RBUSY=false;loadRefs();});
 }
 step();
}
function refDecide(kid,action){api('refdecide','POST',{kid:kid,action:action}).then(function(d){
 if(!RD){loadRefs();return;}
 RD.pending=RD.pending.filter(function(x){return x.kid!==kid;});
 if(d&&d.ok&&d.referrer!==undefined&&d.ok_count!==undefined)refApply(String(d.referrer),d.ok_count);
 drawRefs();
}).catch(function(){loadRefs();});}
function refSet(uid,val,delta){var b={uid:uid};if(val!==null)b.ok=parseInt(val||'0',10);else b.delta=delta;api('refset','POST',b).then(function(d){if(d&&d.ok){refApply(uid,d.ok_count);drawRefs();}});}
function resetForm(){EDIT=null;renderProducts();}
function editP(id){EDIT=id;renderProducts();window.scrollTo(0,0);}
function saveProduct(){
 var msg=document.getElementById('pmsg');msg.className='msg';msg.textContent='Saving…';
 var body={name:document.getElementById('f-name').value.trim(),
  price_cents:Math.round(parseFloat(document.getElementById('f-price').value||'0')*100),
  supplier_stock:parseInt(document.getElementById('f-stock').value||'0',10),
  folder:document.getElementById('f-folder').value.trim(),
  cat:document.getElementById('f-cat').value.trim(),
  image:document.getElementById('f-image').value.trim(),
  desc:document.getElementById('f-desc').value,
  confirm_msg:document.getElementById('f-cmsg').value,
  ref_cost:parseInt(document.getElementById('f-refcost').value||'0',10)||0,
  active:document.getElementById('f-active').checked};
 if(EDIT)body.id=EDIT;
 api('product','POST',body).then(function(d){
  if(d.ok){msg.textContent='Saved ✅';EDIT=null;load();}
  else{msg.className='msg err';msg.textContent='Error saving.';}
 });
}
function toggleP(id,on){api('product','POST',{id:id,active:on}).then(load);}
function delP(id){if(!confirm('Delete '+id+' permanently?'))return;api('delete','POST',{id:id}).then(load);}
function folderList(){var o=[],seen={};S.products.forEach(function(p){var f=p.folder_eff||p.folder||'Other';if(!seen[f]){seen[f]=1;o.push(f);}});return o;}
function folderHtml(){var f=folderList(),h='';f.forEach(function(n,i){var c=0;S.products.forEach(function(p){if((p.folder_eff||p.folder||'Other')===n)c++;});h+='<div class="card"><div class="prow"><div class="pinfo"><b>'+esc(n)+'</b><span>'+c+' products</span></div><button class="mini" onclick="moveFolder('+i+',-1)">↑</button><button class="mini" onclick="moveFolder('+i+',1)">↓</button></div></div>';});return h;}
function moveFolder(i,d){var f=folderList();var j=i+d;if(j<0||j>=f.length)return;var t=f[i];f[i]=f[j];f[j]=t;api('folders-order','POST',{folders:f}).then(load);}
function moveDown(id){var order=S.products.map(function(p){return p.id;});var i=order.indexOf(id);if(i<0||i>=order.length-1)return;var t=order[i+1];order[i+1]=order[i];order[i]=t;api('order','POST',{order:order}).then(load);}
function custBox(t,hint){var c=(S.custinfo||{})[t.uid]||{};var b=null;(S.balances||[]).forEach(function(x){if(String(x.uid)===String(t.uid))b=x;});
 var nm=((c.fn||'')+' '+(c.ln||'')).trim();if(!nm&&b&&b.nm)nm=b.nm;if(!nm&&hint&&hint.nm)nm=hint.nm;
 var un0=(c.un||(b&&b.un)||'');if(!un0&&hint&&hint.un)un0=hint.un;
 var tp=0,ta=0,tsum=0;(S.topups||[]).forEach(function(x){if(String(x.uid)===String(t.uid)){tp++;if(x.status==='approved'){ta++;tsum+=x.amount_cents;}}});
 var h='<div style="margin-top:8px;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,.05);font-size:12px;line-height:1.6">';
 h+='<div>👤 <b>'+(nm?esc(nm):'name not available')+'</b>'+(un0?' · @'+esc(un0):'')+' · ID <b>'+esc(t.uid)+'</b>'+(c.lg?' · 🌐 '+esc(c.lg):'')+((S.banned||[]).indexOf(String(t.uid))>=0?' <span class="pill r">banned</span>':'')+'</div>';
 if(b)h+='<div>💰 Balance <b>'+usd(b.balance)+'</b> · 🎁 invited <b>'+b.ref_joined+'</b> joined, <b>'+b.ref_count+'</b> bought ('+usd(b.ref_earned)+' earned)</div>';
 h+='<div>💳 Top-ups: <b>'+tp+'</b> total, <b>'+ta+'</b> approved ('+usd(tsum)+')</div>';
 var o=c.orders||[];h+='<div>🛒 Orders: <b>'+(c.n_orders||0)+'</b>'+(c.n_orders?' · spent <b>'+usd(c.spent||0)+'</b>':'')+(o.length?' · last: '+o.map(function(x){return esc(x.name)+' ('+(x.refs?x.refs+' refs':usd(x.price))+')';}).join(', '):'')+'</div>';
 if(c.referred_by)h+='<div>🔗 Joined with the invite link of user <b>'+esc(c.referred_by)+'</b></div>';
 if(c.first)h+='<div>🕐 First seen '+when(c.first)+'</div>';
 var isB=(S.banned||[]).indexOf(String(t.uid))>=0;
 h+='<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap"><button class="mini" data-u="'+esc(String(t.uid))+'" onclick="cEdit(this.getAttribute(&quot;data-u&quot;))">✏️ Edit</button>'+(isB?'<button class="mini ok" data-u="'+esc(String(t.uid))+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),false)">✅ Unban</button>':'<button class="mini danger" data-u="'+esc(String(t.uid))+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),true)">🚫 Ban</button>')+'<button class="mini danger" data-u="'+esc(String(t.uid))+'" onclick="cDel(this.getAttribute(&quot;data-u&quot;))">🗑 Delete</button></div>';
 return h+'</div>';}
function delTopup(tid){if(!confirm('Delete this pending top-up request? Balances are not changed.'))return;api('topup-delete','POST',{tid:tid}).then(function(d){if(d.ok)load();else alert('Could not delete (already handled?)');});}
function moveUp(id){
 var order=S.products.map(function(p){return p.id;});
 var i=order.indexOf(id);if(i<=0)return;
 var t=order[i-1];order[i-1]=order[i];order[i]=t;
 api('order','POST',{order:order}).then(load);
}
function renderOrders(){
 var h='';
 S.orders.forEach(function(o){
  h+='<div class="card"><div class="pinfo"><b>'+esc(o.name)+'</b><span>'+(o.refs?'🎁 '+o.refs+' referrals':usd(o.price))+' · '+esc(o.buyer_name||'')+' '+esc(o.buyer_username||'')+' · #'+o.oid+(o.status==='pending'?'<span class="pill p">pending</span>':'<span class="pill d">delivered</span>')+'</span></div>'+(o.uid?custBox({uid:o.uid},{nm:o.buyer_name,un:String(o.buyer_username||'').replace('@','')}):'')+
  (o.status==='pending'?'<div style="margin-top:8px"><button class="mini ok" onclick="deliver(\\''+o.oid+'\\')">✅ Mark as delivered</button></div>':'')+'</div>';
 });
 document.getElementById('sec-orders').innerHTML='<h3>Manual orders</h3>'+(h||'<div class="card">No manual orders yet.</div>');
}
function deliver(oid){api('deliver','POST',{oid:oid}).then(function(d){if(d.ok)load();});}
function renderTopups(){
 var h='';
 var aa=S.aa||{on:true,max_cents:499,delay_sec:60};
 h+='<div class="card"><div class="pinfo"><b>\u26a1 Auto-approve: '+(aa.on?'<span class="pill d">ON</span>':'<span class="pill r">OFF</span>')+'</b><span>Small top-ups approve themselves after the delay. Everything else waits for you.</span></div>'+
 '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">'+
 '<button class="mini '+(aa.on?'danger':'ok')+'" onclick="aaSet({on:'+(!aa.on)+'})">'+(aa.on?'Tap to switch OFF':'Tap to switch ON')+'</button>'+
 '<span class="sm">max $</span><input id="aaMax" type="number" step="0.01" min="0" style="width:74px" value="'+((aa.max_cents||0)/100)+'">'+
 '<span class="sm">after</span><input id="aaDelay" type="number" step="1" min="10" style="width:64px" value="'+(aa.delay_sec||60)+'"><span class="sm">sec</span>'+
 '<button class="mini ok" onclick="aaSave()">Save</button></div>'+
 '<div class="sm" style="margin-top:6px">'+(aa.on?('ON: requests of '+usd(aa.max_cents)+' or less auto-approve about '+(aa.delay_sec||60)+' sec after submission, only if the top-up plus the buyer balance stays within the limit. Only requests submitted after you switched ON count; older pending ones still wait for you.'):'OFF: every top-up request waits for your manual approval.')+'</div></div>';
 S.topups.forEach(function(t){
  h+='<div class="card"><div class="pinfo"><b>'+usd(t.amount_cents)+(t.nl?' · '+esc(t.nl):'')+' — buyer '+esc(t.uid)+'</b><span>ref: '+esc(t.ref)+' · #'+t.tid+' · '+when(t.ts)+
  (t.status==='pending'?'<span class="pill p">pending</span>':(t.status==='approved'?'<span class="pill d">approved</span>':'<span class="pill r">rejected</span>'))+'</span></div>'+custBox(t)+
  (t.status==='pending'?'<div style="margin-top:8px"><button class="mini ok" onclick="topup(\\''+t.tid+'\\',\\'approve\\')">✅ Approve</button> '+(t.fbn>0?'<button class="mini ok" onclick="topup(\\''+t.tid+'\\',\\'approve2\\')">✅ Approve ×2 (+$'+(t.fbn/100).toFixed(2)+')</button> ':'')+'<button class="mini danger" onclick="topup(\\''+t.tid+'\\',\\'reject\\')">❌ Reject</button> <button class="mini" onclick="delTopup(\\''+t.tid+'\\')">🗑 Delete</button></div>':'')+'</div>';
 });
 document.getElementById('sec-topups').innerHTML='<h3>Top-up requests</h3>'+(h||'<div class="card">No top-up requests yet.</div>');
}
function topup(tid,action){api('topup','POST',{tid:tid,action:action}).then(function(d){if(d.ok)load();});}
function aaSet(o){api('autoapprove','POST',o).then(function(d){if(d.ok)load();});}
function aaSave(){var m=Math.round((parseFloat(document.getElementById('aaMax').value)||0)*100);var d=parseInt(document.getElementById('aaDelay').value,10)||60;aaSet({max_cents:m,delay_sec:d});}
var UF='new';
function setUF(f){UF=f;renderUsers();}
function renderUsers(){
 var banned={};(S.banned||[]).forEach(function(u){banned[u]=1;});
 var h='';
 var list=S.balances.slice();
 if(UF==='bal')list=list.filter(function(u){return u.balance>0;});
 if(UF==='nobal')list=list.filter(function(u){return !(u.balance>0);});
 if(UF==='ref')list.sort(function(a,b){return (b.ref_count||0)-(a.ref_count||0)||(b.ref_earned||0)-(a.ref_earned||0);});
 if(UF==='new')list.sort(function(a,b){var o=(S.uord||{});var oa=o[a.uid];var ob=o[b.uid];if(oa===undefined)oa=-1;if(ob===undefined)ob=-1;return ob-oa;});
 var bar='<div style="display:flex;gap:8px;overflow-x:auto;margin:6px 0 10px">'+[['new','Newest joined'],['all','All'],['bal','With balance'],['nobal','No balance'],['ref','Top referrers']].map(function(c){return '<button class="chip'+(UF===c[0]?' on':'')+'" onclick="setUF(\\''+c[0]+'\\')">'+c[1]+'</button>';}).join('')+'</div>';
 var rank=0;
 list.forEach(function(u){
  rank++;
  var isB=banned[u.uid];var cj=((S.custinfo||{})[u.uid]||{}).first||0;var clg=u.lg||((S.custinfo||{})[u.uid]||{}).lg||'';
  h+='<div class="card'+(isB?' off':'')+'"><div class="prow"><div class="pinfo"><b>'+(UF==='ref'?'#'+rank+' · ':'')+esc(u.uid)+(UF==='new'&&cj?' <span style="font-weight:400;opacity:.7">· joined '+when(cj)+'</span>':'')+(isB?'<span class="pill r">banned</span>':'')+'</b><span>balance <b style="color:'+(u.balance>0?'#15803d':'#b91c1c')+'">'+usd(u.balance)+'</b>'+(clg?' · 🌐 '+esc(clg):'')+' · referrals: '+(u.ref_joined||0)+' joined, '+(u.ref_count||0)+' purchased ('+usd(u.ref_earned||0)+')</span></div>'+
  '<button class="mini acc" onclick="credit(\\''+u.uid+'\\')">💰 Credit</button>'+
  '<button class="mini '+(isB?'ok':'danger')+'" onclick="ban(\\''+u.uid+'\\','+(!isB)+')">'+(isB?'Unban':'Ban')+'</button>'+
  '<button class="mini" data-u="'+u.uid+'" onclick="cEdit(this.getAttribute(&quot;data-u&quot;))">✏️</button><button class="mini danger" data-u="'+u.uid+'" onclick="cDel(this.getAttribute(&quot;data-u&quot;))">🗑</button></div></div>';
 });
 document.getElementById('sec-users').innerHTML='<h3>Buyers ('+list.length+(UF==='all'?'':' of '+S.balances.length)+')</h3>'+bar+(h||'<div class="card">No buyers in this view.</div>');
}
function credit(uid){
 var v=prompt('Amount in USD to ADD to '+uid+' (negative to subtract):','10');
 if(v===null)return;
 var cents=Math.round(parseFloat(v)*100);
 if(!cents)return;
 api('balance','POST',{uid:uid,amount_cents:cents,mode:'add'}).then(function(d){if(d.ok)load();});
}
function ban(uid,on){var w=false;if(on){if(!confirm('Ban '+uid+'?'))return;w=confirm('Also delete their chat with the bot?\\n(Only messages from the last 48 hours can be deleted.)\\n\\nOK = ban and delete chat\\nCancel = ban only');}api('ban','POST',{uid:uid,banned:on,wipe:w}).then(function(d){if(d.ok){if(w)alert(d.wiped&&d.wiped.ok?'Banned. Chat cleanup done (last 48 hours).':'Banned. Chat cleanup failed: '+((d.wiped&&d.wiped.reason)||'unknown'));load();}});}
function sRefresh(){try{var o=document.getElementById('sov');if(o&&!o.hidden&&window.sRun)window.sRun();}catch(e){}}
function cEdit(uid){
 uid=String(uid);
 var c=(S.custinfo||{})[uid]||{};var b=null;(S.balances||[]).forEach(function(x){if(String(x.uid)===uid)b=x;});
 var v=prompt('Balance for '+uid+' (current '+usd(b?b.balance:0)+').\\nType a NEW balance (e.g. 12.50), or an adjustment with sign (e.g. +5 or -2.5).\\nThe customer is NOT notified.\\nCancel = keep the balance.','');
 if(v!==null&&v.trim()){
  v=v.trim();var cents=Math.round(parseFloat(v)*100);
  if(isNaN(cents)){alert('Not a number. Balance unchanged.');}
  else{var mode=(v.charAt(0)==='+'||v.charAt(0)==='-')?'add':'set';
   api('balance','POST',{uid:uid,amount_cents:cents,mode:mode}).then(function(d){if(d.ok){load();setTimeout(sRefresh,1500);}else alert('Balance change failed.');});}
 }
 var nm0=((c.fn||'')+' '+(c.ln||'')).trim()||(b&&b.nm)||'';
 var un0=(c.un||(b&&b.un)||'');
 var n2=prompt('Name for '+uid+' (current: '+(nm0||'not available')+').\\nCancel = keep.','');
 var n3=prompt('@username for '+uid+' (current: '+(un0?'@'+un0:'not available')+').\\nCancel = keep.','');
 var chg={uid:uid},go=false;
 if(n2!==null&&n2.trim()!==nm0){var parts=n2.trim().split(' ');chg.fn=parts.shift()||'';chg.ln=parts.join(' ');go=true;}
 if(n3!==null&&n3.trim().replace('@','')!==un0){chg.un=n3.trim().replace('@','');go=true;}
 if(go)api('custedit','POST',chg).then(function(d){if(d.ok){load();setTimeout(sRefresh,1500);}else alert('Save failed.');});
}
function cDel(uid){
 uid=String(uid);
 if(!confirm('DELETE customer '+uid+'?\\n\\nRemoves: profile, balance, order history, referral data, their support messages and their PENDING top-ups and PENDING manual orders.\\nApproved top-ups and delivered orders are kept.\\nThe customer is NOT notified.\\n\\nThis cannot be undone.'))return;
 if(!confirm('Really delete '+uid+'? Last chance.'))return;
 api('custdel','POST',{uid:uid}).then(function(d){if(d.ok){alert('Deleted '+uid+' ('+(d.removed||0)+' records removed).');load();setTimeout(sRefresh,1500);}else alert('Delete failed: '+(d.error||''));});
}
function renderSupport(){
 var h='';
 (S.support||[]).forEach(function(m){
  h+='<div class="card"><div class="pinfo"><b>'+esc(m.name||'')+' '+esc(m.username||'')+(m.answered?'<span class="pill d">answered</span>':'<span class="pill p">new</span>')+'</b>'+
  '<span>'+esc(m.text)+'</span><br><span>id '+esc(m.uid)+' · '+when(m.ts)+'</span></div>'+custBox({uid:m.uid},{nm:m.name,un:String(m.username||'').replace('@','')})+
  '<div style="margin-top:8px"><button class="mini acc" onclick="replyTo(\\''+m.sid+'\\',\\''+m.uid+'\\')">↩️ Reply</button></div></div>';
 });
 document.getElementById('sec-support').innerHTML='<h3>Support messages</h3>'+(h||'<div class="card">No support messages yet.</div>');
}
function replyTo(sid,uid){
 var v=prompt('Reply to '+uid+':');
 if(!v)return;
 api('reply','POST',{uid:uid,sid:sid,text:v}).then(function(d){if(d.ok)load();});
}
function bcTemplate2(){
 var N=String.fromCharCode(10);
 document.getElementById('btext').value=['💎✨ BATMAN STORE REOPENS SOON! ✨💎','','🎉 Free Gemini is coming!','','📦 What we are getting ready (about):','💎 Gemini Ultra: about 48 - by referral','⭐ Gemini Pro: about 70 - by referral','🔥 Gemini Plus: about 107 - by referral','','🆓 100% FREE','👥 Only through referrals: invite your friends to unlock yours','','👇 Tap the button below and start inviting! 🚀'].join(N);
 document.getElementById('binv').checked=true;document.getElementById('bstart').checked=false;
}
function bcTemplate(){
 var N=String.fromCharCode(10);
 document.getElementById('btext').value='✅ The store is back and working!'+N+N+'Restocked and ready. Tap Start to browse the new products.';
 document.getElementById('bstart').checked=true;
}
var BCBUSY=false;
function sendBroadcast(){
 if(BCBUSY)return;
 var t=document.getElementById('btext').value.trim();
 if(!t)return;
 var sb=document.getElementById('bstart').checked;var ib=!!(document.getElementById('binv')&&document.getElementById('binv').checked);
 var ban={};(S.banned||[]).forEach(function(u){ban[String(u)]=1;});
 var ids=(S.balances||[]).map(function(u){return String(u.uid);}).filter(function(u){return !ban[u];});
 if(!ids.length)return;
 if(!confirm('Send this message to ALL '+ids.length+' buyers'+(sb?' with a Start button':'')+'?'))return;
 var msg=document.getElementById('bmsg');msg.className='msg';msg.textContent='Sending…';
 BCBUSY=true;var sent=0,i=0;
 function step(){
  if(i>=ids.length){BCBUSY=false;msg.textContent='Sent to '+sent+' buyers ✅';document.getElementById('btext').value='';document.getElementById('bstart').checked=false;return;}
  var part=ids.slice(i,i+30);var last=i+30>=ids.length;
  api('broadcast','POST',{text:t,uids:part,final:last,total_sent:sent,label:'panel',start_btn:sb,invite_btn:ib}).then(function(d){
   if(d&&d.ok){sent+=d.sent;i+=30;msg.textContent='Sending… '+Math.min(i,ids.length)+' of '+ids.length;step();}
   else{BCBUSY=false;msg.className='msg err';msg.textContent='Stopped after '+sent+' of '+ids.length+'. Error.';}
  }).catch(function(){BCBUSY=false;msg.className='msg err';msg.textContent='Stopped after '+sent+' of '+ids.length+'. Error.';});
 }
 step();
}
function renderWd(){
 var w=(S.wds||[]);
 var h='<div class="card"><b>Withdrawals</b><div class="sm" style="margin-top:6px">Approve only after you have sent the money yourself. Approving deducts the amount from the buyer balance right away. Rejecting leaves the balance untouched.</div></div>';
 w.forEach(function(x){
  var nm=(S.balances||[]).filter(function(b){return String(b.uid)===String(x.uid);})[0]||{};
  h+='<div class="card"><div class="pinfo"><b>'+usd(x.amount_cents)+' \u2014 buyer <code>'+esc(String(x.uid))+'</code></b><span>#'+x.id+' \u00b7 '+when(x.ts)+(x.status==='pending'?'<span class="pill p">pending</span>':(x.status==='approved'?'<span class="pill d">approved</span>':'<span class="pill r">rejected</span>'))+'</span></div>'+
   '<div class="sm" style="word-break:break-all;margin-top:4px">Address: <code>'+esc(String(x.address||''))+'</code></div>'+
   (nm.bal!==undefined?'<div class="sm">Balance now: '+usd(nm.bal)+'</div>':'')+
   (x.status==='pending'?'<div style="margin-top:8px"><button class="mini ok" onclick="wdAct('+x.id+',1)">\u2705 Approve and deduct</button> <button class="mini danger" onclick="wdAct('+x.id+',0)">\u274c Reject</button></div>':'')+'</div>';
 });
 document.getElementById('sec-wd').innerHTML='<h3>Withdrawal requests</h3>'+(h||'<div class="card">No withdrawal requests yet.</div>');
}
function wdAct(id,ok){if(!confirm((ok?'APPROVE':'REJECT')+' withdrawal #'+id+(ok?'? The balance is deducted now.':'')))return;api('wd','POST',{id:id,action:ok?'approve':'reject'}).then(function(d){if(d.ok)load();else alert(d.error||'Could not handle it');});}
function renderLogs(){
 var h='';
 (S.logs||[]).forEach(function(l){h+='<div class="logline">'+when(l.ts)+' — <b>'+esc(l.text)+'</b></div>';});
 document.getElementById('sec-logs').innerHTML='<h3>Recent activity</h3><div class="card">'+(h||'No activity yet.')+'</div>';
}
function renderSettings(){
 var c=S.config||{};
 document.getElementById('sec-settings').innerHTML='<div class="card"><b style="font-size:14px">⚙️ Store settings</b>'+
 '<label>Binance Pay ID (where buyers send USDT)</label><input id="s-binance" value="'+esc(c.binance_id||'')+'">'+
 '<label>USDT BEP20 address (Trust Wallet, 0x... 42 characters). Empty = BEP20 hidden from customers</label><input id="s-bep20" value="'+esc(c.bep20_address||'')+'" placeholder="0x...">'+
 '<label>USDT Solana address. Empty = Solana hidden from customers</label><input id="s-solana" value="'+esc(c.solana_address||'')+'" placeholder="Solana address">'+
'<label>ETH (Ethereum) address. Empty = ETH hidden from customers</label><input id="s-eth" value="'+esc(c.eth_address||'')+'" placeholder="0x...">'+
'<label>TRX (Tron) address. Empty = TRX hidden from customers</label><input id="s-trx" value="'+esc(c.trx_address||'')+'" placeholder="T...">'+
 '<label>BTC address (Bitcoin network). Empty = BTC hidden from customers</label><input id="s-btc" value="'+esc(c.btc_address||'')+'" placeholder="bc1...">'+
 '<label>Minimum top-up amount in USDT (empty = default 2.5). Customers typing less get the minimum message</label><input id="s-mintopup" inputmode="decimal" value="'+esc(c.min_topup||'')+'" placeholder="2.5">'+
 '<label>Welcome message (shown on /start — empty = default). HTML tags like &lt;b&gt; allowed</label><textarea id="s-welcome">'+esc(c.welcome||'')+'</textarea>'+
 '<button class="big" onclick="saveSettings()">💾 Save settings</button>'+
 '<div class="msg" id="smsg"></div></div>'+
 '<div class="card"><b style="font-size:14px">🔑 Change recovery password</b>'+
 '<div style="font-size:12px;color:#6b7280;margin-top:2px">Used only to get an admin-claim code from the bot (/claimcode) if you lose or move the admin account.</div>'+
 '<label>Current password</label><input id="pwc" type="password" autocomplete="current-password">'+
 '<label>New password</label><input id="pwn" type="password" autocomplete="new-password">'+
 '<button class="big" onclick="changePw()">Change recovery password</button>'+
 '<div class="msg" id="pwch"></div></div>';
}
function saveSettings(){
 var msg=document.getElementById('smsg');msg.className='msg';msg.textContent='Saving…';
 api('settings','POST',{bep20_address:document.getElementById('s-bep20').value.trim(),solana_address:document.getElementById('s-solana').value.trim(),btc_address:document.getElementById('s-btc').value.trim(),eth_address:document.getElementById('s-eth').value.trim(),trx_address:document.getElementById('s-trx').value.trim(),binance_id:document.getElementById('s-binance').value.trim(),welcome:document.getElementById('s-welcome').value,min_topup:document.getElementById('s-mintopup').value.trim()})
 .then(function(d){if(d.ok){msg.textContent='Saved ✅';load();}else{msg.className='msg err';msg.textContent=(d.error==='bad_address'?'BEP20 address must be 0x + 40 hex characters.':(d.error==='bad_min_topup'?'Minimum top-up must be a number between 0.01 and 1000.':'Error.'));}});
}
load(true);
</script>
</body></html>
`;
const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Batman Store — Admin</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{--acc:#4f46e5;--bg:#f4f5f7;--ink:#191c22;--mut:#6b7280;--line:#e6e8ec}
*{margin:0;box-sizing:border-box;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif}
body{background:var(--bg);color:var(--ink);min-height:100vh;padding-bottom:40px}
header{position:sticky;top:0;background:rgba(255,255,255,.94);border-bottom:1px solid var(--line);padding:12px 14px;z-index:5}
h1{font-size:16px;font-weight:800}
#tabs{display:flex;gap:6px;overflow-x:auto;padding:10px 14px 4px;scrollbar-width:none}
.chip{flex:0 0 auto;padding:7px 14px;border-radius:999px;border:1px solid #d6d9de;background:#fff;color:#555;font-size:13px;font-weight:600;cursor:pointer}.chip.on{background:#4f46e5;color:#fff;border-color:#4f46e5}
.tab{flex:0 0 auto;padding:7px 13px;border-radius:999px;border:1px solid var(--line);background:#fff;color:var(--mut);font-size:13px;font-weight:600;cursor:pointer}
.tab.on{background:var(--acc);color:#fff;border-color:var(--acc)}
#stats{display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px 14px}
.stat{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px}
.stat b{font-size:19px;display:block;color:var(--acc)}
.stat span{font-size:12px;color:var(--mut)}
.sec{padding:6px 14px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:10px}
.prow{display:flex;align-items:center;gap:8px}
.pinfo{flex:1;min-width:0}
.pinfo b{font-size:13px;display:block;line-height:1.25}
.pinfo span{font-size:12px;color:var(--mut);word-break:break-word}
.mini{flex:0 0 auto;padding:6px 10px;border-radius:9px;border:1px solid var(--line);background:#fff;font-size:12px;font-weight:700;color:var(--ink);cursor:pointer}
.mini.acc{background:var(--acc);color:#fff;border-color:var(--acc)}
.mini.danger{color:#b91c1c;border-color:#f3caca}
.mini.ok{background:#e7f6ec;color:#15803d;border-color:#bfe6cd}
.off{opacity:.5}
label{display:block;font-size:12px;font-weight:700;color:var(--mut);margin:8px 0 3px}
input,textarea{width:100%;padding:9px 11px;border-radius:10px;border:1px solid var(--line);background:#f6f7f9;font-size:14px;outline:none}
textarea{min-height:90px;resize:vertical}
.big{width:100%;padding:13px;border:none;border-radius:12px;background:var(--acc);color:#fff;font-size:15px;font-weight:800;cursor:pointer;margin-top:10px}
.msg{font-size:13px;font-weight:600;margin-top:8px;color:#15803d}
.msg.err{color:#b91c1c}
#deny{padding:60px 20px;text-align:center;color:var(--mut);font-size:15px}
.pill{display:inline-block;font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;margin-left:6px}
.pill.p{background:#fef4e2;color:#b45309}.pill.d{background:#e7f6ec;color:#15803d}.pill.r{background:#fee2e2;color:#b91c1c}.pill.h{background:#f1f2f4;color:#9ca3af}
h3{font-size:14px;margin:14px 0 8px}
.logline{font-size:12px;color:var(--mut);padding:7px 0;border-bottom:1px solid var(--line)}
.logline b{color:var(--ink);font-weight:600}

/* ===== Gemini theme ===== */
#mbar,#msheet,#mback{display:none}
@media(max-width:820px){
 #tabs{display:none !important}
 body.ready #mbar{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:20;background:#0c0d10;border-top:1px solid #262a31;padding:0 4px calc(env(safe-area-inset-bottom) + 2px);height:calc(62px + env(safe-area-inset-bottom))}
 #mbar .mi{flex:1;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;color:#8c93a0;font-size:11px;font-weight:600;cursor:pointer}
 #mbar .mi i{font-style:normal;font-size:20px;line-height:1}
 #mbar .mi.on{color:#f5c518}#mbar .mi.on:before{content:"";position:absolute;top:0;left:30%;right:30%;height:3px;border-radius:0 0 3px 3px;background:#f5c518}
 #mbar .bd{position:absolute;top:5px;left:calc(50% + 7px);min-width:17px;height:17px;border-radius:9px;background:#ef4444;color:#fff;font-size:10px;font-weight:800;display:flex;align-items:center;justify-content:center;padding:0 4px;border:2px solid #0c0d10;box-sizing:content-box}
 #app{padding-bottom:96px !important}
 body.msopen #mback{display:block;position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:21}
 body.msopen #msheet{display:block;position:fixed;left:0;right:0;bottom:0;z-index:22;background:#13151a;border-top:2px solid #f5c518;border-radius:18px 18px 0 0;padding:16px 14px calc(env(safe-area-inset-bottom) + 76px);max-height:75vh;overflow:auto}
 #msheet .gt{font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:#8c93a0;margin:10px 4px 6px}
 #msheet .gr{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
 #msheet .it{background:#1d2026;border:1px solid #2c313a;border-radius:12px;padding:12px 4px;text-align:center;font-size:12px;font-weight:600;color:#eceff3;cursor:pointer}
 #msheet .it i{display:block;font-style:normal;font-size:22px;margin-bottom:4px}
}
#pin{margin:12px 14px 4px;padding:18px 20px;border-radius:22px;border:1px solid #6b5410;background:linear-gradient(135deg,#1d1807,#13151a 70%);box-shadow:0 0 24px rgba(245,197,24,.08)}
#pin .l{color:#f5c518;font-weight:800;font-size:13px;text-transform:uppercase;letter-spacing:.02em}
#pin .a{color:#f5c518;font-weight:800;font-size:44px;line-height:1.15;margin:6px 0 4px}
#pin .s{color:#eceff3;font-size:16px}
:root{--acc:#f5c518;--bg:#07080a;--ink:#eceff3;--mut:#8c93a0;--line:#262a31;--card:#13151a}
body{background:radial-gradient(ellipse 600px 380px at 85% -90px,rgba(245,197,24,.16),transparent 70%),#07080a !important;color:var(--ink) !important}
header{background:rgba(7,8,10,.94) !important;border-bottom:1px solid #262a31 !important;display:flex;align-items:center;gap:10px;height:54px;padding:0 14px !important}
header h1{color:#eceff3;letter-spacing:.14em;text-transform:uppercase;font-size:14px;flex:1}
.logo{width:32px;height:32px;border-radius:50%;background:radial-gradient(circle,#ffe566,#f5c518 60%,#b8900a);display:flex;align-items:center;justify-content:center;box-shadow:0 0 16px rgba(245,197,24,.55);flex:none}
.oldlink{font-size:12px;color:#8c93a0;border:1px solid #262a31;border-radius:8px;padding:5px 9px;text-decoration:none}
.card,.stat{background:#13151a !important;border:1px solid #262a31 !important;color:#eceff3 !important}
.stat{border-top:2px solid #f5c518 !important}.stat b{color:#f5c518 !important}
h3{color:#f5c518;letter-spacing:.02em}
.tab,.mini,.chip{background:#1d2026 !important;color:#eceff3 !important;border:1px solid #2c313a !important}
.tab.on,.mini.acc,.chip.on{background:#f5c518 !important;color:#111 !important;border-color:#f5c518 !important;font-weight:800}
.mini.ok{background:#14301f !important;color:#86efac !important;border-color:#1f5a35 !important}
.mini.danger{background:#3a1d22 !important;color:#fca5a5 !important;border-color:#5b2630 !important}
.big{background:#f5c518 !important;color:#111 !important}
input,textarea,select{background:#0e1014 !important;color:#eceff3 !important;border:1px solid #2c313a !important}
label{color:#8c93a0 !important}
.pill.p{background:#3a2e10;color:#fcd34d}.pill.d{background:#14301f;color:#86efac}.pill.r{background:#3a1d22;color:#fca5a5}.pill.h{background:#1d2026;color:#8c93a0}
.logline{border-bottom:1px solid #262a31 !important}.logline b{color:#eceff3 !important}
.msg{color:#86efac}.msg.err{color:#fca5a5}
#stats{grid-template-columns:repeat(2,1fr)}
.grp{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#8c93a0;padding:12px 8px 2px;flex:none}
.todo{display:flex;align-items:center;gap:10px;padding:9px 0;border-top:1px solid #262a31}.todo:first-of-type{border-top:0}
.todo .g{flex:1;font-size:13px}.todo .s{font-size:12px;color:#8c93a0}
#tabs{position:fixed;left:0;right:0;bottom:0;z-index:9;background:#0c0d10;border-top:1px solid #262a31;padding:8px 8px calc(8px + env(safe-area-inset-bottom));gap:6px;overflow-x:auto}
#tabs .grp{display:none}#tabs .tab{border-radius:10px;font-size:12px;padding:8px 11px}
#app{padding-bottom:70px}
#tabs .tab{flex:none}#stats{padding:0 0 10px !important}
[style*="color:#111827"],[style*="color:#111"],[style*="color:#191c22"]{color:#eceff3 !important}
[style*="background:#fff"],[style*="background:#f"]{background:#13151a !important}
@media(min-width:821px){
 #tabs{top:54px;right:auto;bottom:0;width:216px;flex-direction:column;overflow-y:auto;border-top:0;border-right:1px solid #262a31;padding:8px;gap:3px}
 #tabs .grp{display:block}#tabs .tab{text-align:left;width:100%;border-radius:8px;font-size:14px;padding:9px 11px;border-color:transparent !important;background:transparent !important}
 #tabs .tab.on{background:#f5c518 !important}
 #app{padding-left:226px;padding-bottom:30px;max-width:1280px}
 #stats{grid-template-columns:repeat(4,1fr)}
}
</style></head>
<body>
<header><div class="logo"><svg viewBox="0 0 64 32" width="20" height="10"><path fill="#111" d="M32 4c-2 0-3 3-4 5-3-2-7-3-12-2 3 2 4 4 4 7-4 0-9 2-12 7 5-2 10 0 12 3 1 2 4 3 6 2 1 2 2 4 6 4s5-2 6-4c2 1 5 0 6-2 2-3 7-5 12-3-3-5-8-7-12-7 0-3 1-5 4-7-5-1-9 0-12 2-1-2-2-5-4-5z"/></svg></div><h1>Batman Store</h1><a class="oldlink" href="/admin/old">Old panel</a></header>
<div id="aplogin" hidden style="padding:50px 20px;text-align:center"><b style="font-size:18px">🔒 Batman Store Admin</b><br><br>Send <b>/applogin</b> to the bot in Telegram, then enter the code here.<br><br><input id="apcode" autocomplete="off" autocapitalize="off" placeholder="Login code" style="padding:12px;font-size:18px;width:70%;border:1px solid #ccc;border-radius:10px;text-align:center"><br><br><button class="chip on" onclick="appLogin()" style="padding:12px 28px;font-size:16px">Sign in</button><div id="apmsg" style="margin-top:14px;color:#b91c1c;font-size:14px"></div></div>
<div id="aplogout" hidden style="text-align:center;padding:18px"><a href="#" onclick="appLogout();return false" style="color:#6b7280;font-size:13px">Sign out of this app</a></div>
<div id="deny" hidden><b>🔒 Admin only.</b><br>This panel opens only from the bot: send <b>/panel</b> in the bot chat and tap the button.<br><span style="color:#6b7280;font-size:13px">If you opened a saved link, it will not work outside Telegram.</span></div>
<div id="app" hidden>
<div id="pin"></div>
<div id="tabs">
<div class="grp">Overview</div>
<button class="tab on" data-t="dash" onclick="showTab('dash',this)">📊 Dashboard</button>
<div class="grp">Sell</div>
<button class="tab" data-t="products" onclick="showTab('products',this)">🛍 Products</button>
<button class="tab" data-t="orders" onclick="showTab('orders',this)">📦 Orders</button>
<button class="tab" data-t="topups" onclick="showTab('topups',this)">💳 Top-ups</button>
<button class="tab" data-t="wd" onclick="showTab('wd',this)">💸 Withdrawals</button>
<div class="grp">Customers</div>
<button class="tab" data-t="users" onclick="showTab('users',this)">👥 Users</button>
<button class="tab" data-t="support" onclick="showTab('support',this)">🆘 Support</button>
<button class="tab" data-t="refs" onclick="showTab('refs',this)">🎁 Referrals</button>
<button class="tab" data-t="broadcast" onclick="showTab('broadcast',this)">📢 Broadcast</button>
<div class="grp">Grow</div>
<button class="tab" data-t="grow" onclick="showTab('grow',this)">🚀 Offers and growth</button>
<div class="grp">Store</div>
<button class="tab" data-t="control" onclick="showTab('control',this)">🎛 Store control</button>
<button class="tab" data-t="ordmsg" onclick="showTab('ordmsg',this)">💬 Order messages</button>
<button class="tab" data-t="texts" onclick="showTab('texts',this)">📝 Texts</button>
<button class="tab" data-t="wallet" onclick="showTab('wallet',this)">💼 Wallet</button>
<div class="grp">System</div>
<button class="tab" data-t="logs" onclick="showTab('logs',this)">🧾 Logs</button>
<button class="tab" data-t="cloudflare" onclick="showTab('cloudflare',this)">☁️ Cloudflare</button>
<button class="tab" data-t="settings" onclick="showTab('settings',this)">⚙️ Settings</button>
</div>
<div class="sec" id="sec-dash"><div id="stats"></div><div id="dashx"></div></div>
<div class="sec" id="sec-grow" hidden><div id="bpbar"></div><div id="ftbar"></div><div id="stbar"></div></div>
<div class="sec" id="sec-control" hidden><div id="maintbar"></div><div id="pmbar"></div><div id="catbar"></div></div>
<div class="sec" id="sec-products" hidden></div>
<div class="sec" id="sec-orders" hidden></div>
<div class="sec" id="sec-topups" hidden></div>
<div class="sec" id="sec-wd" hidden></div>
<div class="sec" id="sec-users" hidden></div>
<div class="sec" id="sec-refs" hidden></div>
<div class="sec" id="sec-support" hidden></div>
<div class="sec" id="sec-broadcast" hidden>
<div class="card">
<label>Message to all buyers (plain text)</label>
<textarea id="btext" placeholder="Write your announcement…"></textarea>
<div style="margin:8px 0"><button class="mini" onclick="bcTemplate()">✅ Use the "store is back" text</button> <button class="mini" onclick="bcTemplate2()">🎁 Use the "free Gemini via referrals" text</button></div>
<label style="display:block;margin:8px 0"><input type="checkbox" id="binv"> Add a 🎁 Invite friends button under the message</label>
<label style="display:block;margin:8px 0"><input type="checkbox" id="bstart"> Add a ▶️ Start button under the message</label>
<button class="big" onclick="sendBroadcast()">📢 Send to all buyers</button>
<div class="msg" id="bmsg"></div>
</div>
</div>
<div class="sec" id="sec-logs" hidden></div>
<div class="sec" id="sec-texts" hidden></div>
<div class="sec" id="sec-cloudflare" hidden></div>
<div class="sec" id="sec-wallet" hidden></div>
<div class="sec" id="sec-ordmsg" hidden></div>
<div class="sec" id="sec-settings" hidden></div>
</div>
<div id="mback" data-go="more"></div>
<div id="msheet"><div class="gt">Sell and customers</div><div class="gr"><div class="it" data-go="products"><i>🛍</i>Products</div><div class="it" data-go="users"><i>👥</i>Users</div><div class="it" data-go="refs"><i>🎁</i>Referrals</div><div class="it" data-go="broadcast"><i>📢</i>Broadcast</div></div>
<div class="gt">Grow and store</div><div class="gr"><div class="it" data-go="grow"><i>🚀</i>Offers</div><div class="it" data-go="control"><i>🎛</i>Store control</div><div class="it" data-go="ordmsg"><i>💬</i>Order messages</div><div class="it" data-go="texts"><i>📝</i>Texts</div><div class="it" data-go="wallet"><i>💼</i>Wallet</div></div>
<div class="gt">System</div><div class="gr"><div class="it" data-go="logs"><i>🧾</i>Logs</div><div class="it" data-go="cloudflare"><i>☁️</i>Cloudflare</div><div class="it" data-go="settings"><i>⚙️</i>Settings</div></div></div>
<style>
#sbtn{position:fixed;right:14px;bottom:84px;z-index:60;width:48px;height:48px;border-radius:50%;border:0;background:#f5c518;color:#111;font-size:22px;box-shadow:0 4px 14px rgba(0,0,0,.5);cursor:pointer}
#sov{position:fixed;left:0;right:0;top:0;bottom:0;z-index:70;background:#0b0d10;overflow:auto;padding:12px 12px 90px}
#sov[hidden]{display:none}
#sov .sh{display:flex;gap:8px;align-items:center;position:sticky;top:0;background:#0b0d10;padding-bottom:8px}
#sin{flex:1;padding:12px 14px;border-radius:12px;border:1px solid #f5c518;background:#14171c;color:#fff;font-size:16px}
#sov .sx{border:0;background:#262a31;color:#fff;border-radius:10px;padding:11px 14px;font-size:15px}
#sov .sg{margin:14px 2px 6px;color:#f5c518;font-weight:700;font-size:13px;letter-spacing:.5px}
#sov .sc{background:#14171c;border:1px solid #262a31;border-radius:12px;padding:10px 12px;margin-bottom:8px;font-size:13px;line-height:1.55;color:#e8e8e8}
#sov .sc b{color:#fff}#sov .sm{opacity:.7;font-size:12px}
#sov mark{background:#f5c518;color:#111;border-radius:3px;padding:0 2px}
</style>
<button id="sbtn" onclick="sOpen()" title="Search">🔍</button>
<div id="sov" hidden><div class="sh"><input id="sin" placeholder="Search user ID, name, @username, ref, item..." oninput="sRun()" autocomplete="off"><button class="sx" onclick="sClose()">✕</button></div><div id="sres"></div></div>
<script>
(function(){
 function q(id){return document.getElementById(id);}
 function nz(x){return String(x==null?'':x).toLowerCase();}
 function hit(h,t){for(var i=0;i<t.length;i++){if(h.indexOf(t[i])<0)return false;}return true;}
 function hl(txt,t){var s=esc(txt),l=s.toLowerCase();for(var i=0;i<t.length;i++){var k=t[i];if(!k)continue;var p=l.indexOf(esc(k).toLowerCase());if(p>=0){var kk=esc(k).length;s=s.slice(0,p)+'<mark>'+s.slice(p,p+kk)+'</mark>'+s.slice(p+kk);l=s.toLowerCase();break;}}return s;}
 function cust(){var m={};function g(u){u=String(u);if(!m[u])m[u]={uid:u,nm:'',un:'',bal:null,rj:0,rc:0,re:0};return m[u];}
  (S.balances||[]).forEach(function(b){var c=g(b.uid);c.nm=b.nm||c.nm;c.un=b.un||c.un;c.bal=b.balance;c.rj=b.ref_joined;c.rc=b.ref_count;c.re=b.ref_earned;});
  var ci=S.custinfo||{};for(var u in ci){var c=g(u);var n=((ci[u].fn||'')+' '+(ci[u].ln||'')).trim();if(n)c.nm=n;if(ci[u].un)c.un=ci[u].un;}
  (S.orders||[]).forEach(function(o){if(o.uid){var c=g(o.uid);if(!c.nm&&o.buyer_name)c.nm=o.buyer_name;if(!c.un&&o.buyer_username)c.un=String(o.buyer_username).replace('@','');}});
  (S.support||[]).forEach(function(x){if(x.uid){var c=g(x.uid);if(!c.nm&&x.name)c.nm=x.name;if(!c.un&&x.username)c.un=String(x.username).replace('@','');}});
  (S.topups||[]).forEach(function(x){g(x.uid);});
  return m;}
 function detail(c){var h='';var tp=(S.topups||[]).filter(function(x){return String(x.uid)===c.uid;});
  h+='<div class="sm">Top-ups ('+tp.length+'):</div>';tp.slice(0,6).forEach(function(x){h+='<div>'+usd(x.amount_cents)+' · '+esc(x.status)+' · '+esc(x.ref)+' · '+when(x.ts)+'</div>';});
  var od=(S.orders||[]).filter(function(x){return String(x.uid)===c.uid;});
  h+='<div class="sm" style="margin-top:6px">Manual orders ('+od.length+'):</div>';od.slice(0,6).forEach(function(x){h+='<div>'+esc(x.name)+' · '+(x.refs?x.refs+' refs':usd(x.price))+' · '+esc(x.status)+' · #'+esc(x.oid)+'</div>';});
  var ci=(S.custinfo||{})[c.uid];if(ci&&ci.orders&&ci.orders.length){h+='<div class="sm" style="margin-top:6px">Recent purchases ('+ci.n_orders+', spent '+usd(ci.spent||0)+'):</div>';ci.orders.forEach(function(x){h+='<div>'+esc(x.name)+' · '+(x.refs?x.refs+' refs':usd(x.price))+'</div>';});}
  var sp=(S.support||[]).filter(function(x){return String(x.uid)===c.uid;});if(sp.length){h+='<div class="sm" style="margin-top:6px">Support messages ('+sp.length+'):</div>';sp.slice(0,3).forEach(function(x){h+='<div>'+esc(String(x.text||'').slice(0,120))+'</div>';});}
  if((S.banned||[]).indexOf(c.uid)>=0)h+='<div style="margin-top:6px"><span class="pill r">banned</span></div>';
  var isB=(S.banned||[]).indexOf(c.uid)>=0;
  h+='<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap"><button class="mini" data-u="'+esc(c.uid)+'" onclick="cEdit(this.getAttribute(&quot;data-u&quot;))">✏️ Edit</button>'+(isB?'<button class="mini ok" data-u="'+esc(c.uid)+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),false);setTimeout(sRefresh,1500)">✅ Unban</button>':'<button class="mini danger" data-u="'+esc(c.uid)+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),true);setTimeout(sRefresh,1500)">🚫 Ban</button>')+'<button class="mini danger" data-u="'+esc(c.uid)+'" onclick="cDel(this.getAttribute(&quot;data-u&quot;))">🗑 Delete</button></div>';
  return h;}
 function grp(title,items,tab,more){if(!items.length)return '';var h='<div class="sg">'+title+' ('+items.length+')</div>';h+=items.slice(0,8).join('');if(items.length>8)h+='<div class="sm" style="margin:0 4px 6px">+'+(items.length-8)+' more, type more to narrow down</div>';if(tab)h+='<div style="margin-bottom:6px"><button class="mini" data-t="'+tab+'" onclick="sGo(this.getAttribute(&quot;data-t&quot;))">Open '+title+' tab</button></div>';return h;}
 window.sOpen=function(){q('sov').hidden=false;window.sRun();setTimeout(function(){q('sin').focus();},60);};
 window.sClose=function(){q('sov').hidden=true;};
 window.sTog=function(i){var e=q('sd'+i);if(e)e.hidden=!e.hidden;};
 window.sGo=function(t){window.sClose();var bs=document.querySelectorAll('.tab');for(var i=0;i<bs.length;i++){var o=bs[i].getAttribute('onclick')||'';if(bs[i].getAttribute('data-t')===t||o.indexOf("'"+t+"'")>=0){showTab(t,bs[i]);window.scrollTo(0,0);return;}}};
 window.sRun=function(){var v=q('sin').value||'';var out=q('sres');if(!S){out.innerHTML='<div class="sm">Loading...</div>';return;}
  var t=nz(v).split(' ').filter(function(x){return x;}).map(function(x){return x.replace('@','');}).filter(function(x){return x;});
  if(!t.length){out.innerHTML='<div class="sm" style="padding:10px">Type a user ID, a name, a @username, a top-up reference, an item name or any text. It searches customers, top-ups, orders, support messages, products and the activity log.</div>';return;}
  var cm=cust(),C=[],uid;for(uid in cm){var c=cm[uid];if(hit(nz(c.uid+' '+c.nm+' '+c.un),t))C.push(c);}
  var chtml=C.map(function(c,i){return '<div class="sc"><b>'+hl(c.nm||'name not available',t)+'</b>'+(c.un?' · @'+hl(c.un,t):'')+' · ID <b>'+hl(c.uid,t)+'</b><div class="sm">'+(c.bal===null?'':'💰 '+usd(c.bal)+' · ')+'🎁 '+(c.rj||0)+' joined, '+(c.rc||0)+' bought</div><div style="margin-top:8px;border-top:1px solid #262a31;padding-top:8px">'+detail(c)+'</div></div>';});
  var T=[];(S.topups||[]).forEach(function(x){var c=cm[String(x.uid)]||{};if(hit(nz(x.tid+' '+x.uid+' '+x.ref+' '+x.status+' '+usd(x.amount_cents)+' '+(x.amount_cents/100)+' '+c.nm+' '+c.un),t))T.push('<div class="sc"><b>'+usd(x.amount_cents)+'</b> · '+esc(x.status)+' · #'+esc(x.tid)+'<div>ref: '+hl(x.ref,t)+'</div><div class="sm">'+hl((c.nm||'')+' '+(c.un?'@'+c.un:''),t)+' · ID '+hl(x.uid,t)+' · '+when(x.ts)+'</div></div>');});
  var O=[];(S.orders||[]).forEach(function(x){var c=cm[String(x.uid)]||{};if(hit(nz(x.name+' '+x.oid+' '+x.uid+' '+x.status+' '+x.buyer_name+' '+x.buyer_username+' '+c.nm+' '+c.un),t))O.push('<div class="sc"><b>'+hl(x.name,t)+'</b> · '+(x.refs?x.refs+' refs':usd(x.price))+' · '+esc(x.status)+' · #'+esc(x.oid)+'<div class="sm">'+hl((x.buyer_name||c.nm||'')+' '+(x.buyer_username||''),t)+' · ID '+hl(x.uid||'',t)+'</div></div>');});
  var P=[];(S.support||[]).forEach(function(x){if(hit(nz(x.text+' '+x.uid+' '+x.name+' '+x.username),t))P.push('<div class="sc">'+hl(String(x.text||'').slice(0,200),t)+'<div class="sm">'+hl((x.name||'')+' '+(x.username||''),t)+' · ID '+hl(x.uid,t)+' · '+when(x.ts)+'</div></div>');});
  var R=[];(S.products||[]).forEach(function(x){if(hit(nz(x.name+' '+x.id+' '+(x.folder||'')),t))R.push('<div class="sc"><b>'+hl(x.name,t)+'</b> · '+usd(x.price_cents)+'<div class="sm">'+esc(x.id)+'</div></div>');});
  var L=[];(S.logs||[]).forEach(function(x){if(hit(nz(x.text),t))L.push('<div class="sc"><span class="sm">'+when(x.ts)+'</span> '+hl(x.text,t)+'</div>');});
  var h=grp('Customers',chtml,'')+grp('Top-ups',T,'topups')+grp('Orders',O,'orders')+grp('Support',P,'support')+grp('Products',R,'products')+grp('Activity log',L,'logs');
  out.innerHTML=h||'<div class="sm" style="padding:10px">Nothing found.</div>';};
})();
</script>
<div id="mbar"><div class="mi on" data-go="dash" data-m="dash"><i>📊</i>Home</div><div class="mi" data-go="topups" data-m="topups"><i>💳</i>Top-up<span class="bd" id="bd-topups" hidden></span></div><div class="mi" data-go="orders" data-m="orders"><i>📦</i>Orders<span class="bd" id="bd-orders" hidden></span></div><div class="mi" data-go="support" data-m="support"><i>🆘</i>Support<span class="bd" id="bd-support" hidden></span></div><div class="mi" data-go="more" data-m="more"><i>☰</i>More</div></div>
<script>
var tg=(window.Telegram&&window.Telegram.WebApp)?window.Telegram.WebApp:null;
var INIT=(tg&&tg.initData)?tg.initData:'';
if(tg){tg.ready();tg.expand();}
var S=null,EDIT=null,LASTLOAD=0;
function esc(s){var d=document.createElement('div');d.textContent=(s==null?'':String(s));return d.innerHTML;}
function usd(c){return '$'+(c/100).toFixed(2);}
function when(ts){if(!ts)return '';var d=new Date(ts);return d.toLocaleDateString()+' '+d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}
function api(path,method,body){var _u='/admin/api/'+path;if(!method||method==='GET'){_u+=(_u.indexOf('?')>=0?'&':'?')+'_='+Date.now();}return fetch(_u,{method:method||'GET',headers:{'content-type':'application/json','x-telegram-init-data':INIT,'x-app-token':(localStorage.getItem('atok')||'')},body:body?JSON.stringify(body):undefined}).then(function(r){return r.json();});}
var ISAPP=(navigator.userAgent.indexOf('GeminiStoreApp')>=0)||!INIT;
function appLogin(){var m=document.getElementById('apmsg');m.textContent='...';fetch('/admin/api/applogin',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:document.getElementById('apcode').value})}).then(function(r){return r.json();}).then(function(d){if(d.ok){localStorage.setItem('atok',d.token);location.reload();}else{m.textContent=(d.error==='locked')?'Too many attempts. Try again in 15 minutes.':'Wrong or expired code. Send /applogin in the bot for a new one.';}});}
function appLogout(){localStorage.removeItem('atok');location.reload();}
function load(force){return api(force?'state?force=1':'state').then(function(d){if(!d.ok){if(ISAPP){document.getElementById('aplogin').hidden=false;}else{document.getElementById('deny').hidden=false;}return;}document.getElementById('aplogin').hidden=true;if(ISAPP){document.getElementById('aplogout').hidden=false;}document.getElementById('deny').hidden=true;document.getElementById('app').hidden=false;S=d;LASTLOAD=Date.now();renderStats();renderDash();renderProducts();renderOrders();renderTopups();renderWd();renderUsers();renderSupport();renderLogs();renderSettings();loadMaint();loadCat();loadBP();loadFT();loadPay();});}
function changePw(){
 var msg=document.getElementById('pwch');msg.className='msg';msg.textContent='...';
 api('password','POST',{current:document.getElementById('pwc').value,next:document.getElementById('pwn').value}).then(function(d){
  if(d.ok){msg.className='msg ok';msg.textContent='Password changed \\u2705';document.getElementById('pwc').value='';document.getElementById('pwn').value='';}
  else{msg.className='msg err';msg.textContent=(d.error==='weak')?'New password too short (min 4).':'Current password is wrong.';}
 });
}

var TX=[];
function loadTexts(){document.getElementById('sec-texts').innerHTML='<div class="card">Loading texts...</div>';api('texts').then(function(d){if(d&&d.ok){TX=d.texts;renderTexts();}else{document.getElementById('sec-texts').innerHTML='<div class="card">Could not load texts: '+esc(d&&d.error||'error')+'</div>';}}).catch(function(e){document.getElementById('sec-texts').innerHTML='<div class="card">Could not load texts: '+esc(e)+'</div>';});}
function renderTexts(){
 var q=(document.getElementById('txq')||{value:''}).value.toLowerCase();var h='<div class="card"><b style="font-size:14px">📝 Bot texts</b><div style="font-size:12px;opacity:.7;margin:4px 0">Edit any text the bot shows. Empty or Reset = default. Placeholders like {balance} are filled in automatically.</div><input id="txq" placeholder="Search texts" value="'+esc(q)+'" oninput="renderTexts()" style="width:100%;margin:6px 0"></div>';
 var g='';
 TX.forEach(function(t,i){
  if(q&&(t.label+' '+t.key+' '+t.default+' '+t.value).toLowerCase().indexOf(q)<0)return;
  if(t.group!==g){g=t.group;h+='<h3>'+esc(g)+'</h3>';}
  var cur=t.value||t.default;
  h+='<div class="card"><b>'+esc(t.label)+'</b>'+(t.value?' <span style="color:#2a7">edited</span>':'')+'<div style="font-size:11px;opacity:.6">'+esc(t.placeholders.map(function(p){return '{'+p+'}';}).join(' '))+'</div><textarea id="tx'+i+'" rows="'+(t.kind==='button'?1:5)+'" style="width:100%;margin:6px 0">'+esc(cur)+'</textarea><button onclick="saveText('+i+')">Save</button> <button onclick="resetText('+i+')">Reset to default</button></div>';
 });
 var qq=document.getElementById('txq');var had=qq&&document.activeElement===qq;
 document.getElementById('sec-texts').innerHTML=h;
 if(had){var n=document.getElementById('txq');n.focus();n.setSelectionRange(n.value.length,n.value.length);}
}
function saveText(i){var t=TX[i];var v=document.getElementById('tx'+i).value;if(v===t.default)v='';api('texts','POST',{key:t.key,value:v}).then(function(d){if(d.ok){alert('Saved');loadTexts();}else alert(d.error||'Error');});}
function resetText(i){api('texts','POST',{key:TX[i].key,value:''}).then(function(d){if(d.ok){loadTexts();}else alert(d.error||'Error');});}

var CFD=null,CFT=null,CFA=null;
function stopCf(){if(CFT){clearInterval(CFT);CFT=null;}if(CFA){clearInterval(CFA);CFA=null;}}
var WLT=null,WLT_T=null,WSC_B=false,WSC_S=false,WSC_BTC=false,WSC_ETH=false,WSC_TRX=false,SOL_PRICE=null,BTC_PRICE=null,ETH_PRICE=null,TRX_PRICE=null;
var BSC_RPC=['https://bsc.publicnode.com','https://bsc-dataseed.binance.org','https://bsc-mainnet.public.blastapi.io'];
var SOL_RPC=['https://api.mainnet-beta.solana.com','https://solana-rpc.publicnode.com','https://solana.drpc.org'];
var BTC_API='https://blockstream.info/api';
var ETH_RPC=['https://ethereum-rpc.publicnode.com','https://eth.drpc.org'];
var ETH_BS='https://eth.blockscout.com';
var TRX_API='https://api.trongrid.io';
var USDT_BSC_C='0x55d398326f99059fF775485246999027B3197955';
var TT_C='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
function stopWallet(){if(WLT_T){clearInterval(WLT_T);WLT_T=null;}}
function rpcC(url,m,p){return fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p})}).then(function(r){return r.json();}).then(function(j){if(j.error)throw new Error(j.error.message||'rpc');return j.result;});}
function rpcB(m,p){var i=0;function go(){return rpcC(BSC_RPC[i],m,p).catch(function(e){i++;if(i<BSC_RPC.length)return go();throw e;});}return go();}
function rpcS(m,p){var i=0;function go(){return rpcC(SOL_RPC[i],m,p).catch(function(e){i++;if(i<SOL_RPC.length)return go();throw e;});}return go();}
function rpcE(m,p){var i=0;function go(){return rpcC(ETH_RPC[i],m,p).catch(function(e){i++;if(i<ETH_RPC.length)return go();throw e;});}return go();}
function usdtFromHex(hex){var bi=(hex&&hex!=='0x')?BigInt(hex):0n;var iv=bi/1000000000000000000n;var rr=(bi%1000000000000000000n).toString().padStart(18,'0').replace(/0+$/,'');return iv.toString()+(rr?'.'+rr:'');}
function loadWallet(force){
 var box=document.getElementById('sec-wallet');if(!WLT)box.innerHTML='<div class="card">Loading wallet data...</div>';
 api('wallet').then(function(d){if(d&&d.ok){WLT=d;renderWallet();walletScanBsc();walletScanSol();walletScanBtc();walletScanEth();walletScanTrx();}else{box.innerHTML='<div class="card">Could not load wallet data.</div><button onclick="loadWallet(true)">Try again</button>';}}).catch(function(e){box.innerHTML='<div class="card">Could not load wallet data: '+esc(e)+'</div><button onclick="loadWallet(true)">Try again</button>';});
 stopWallet();WLT_T=setInterval(function(){loadWallet(false);},60000);
}
function wTxRows(txs,scanUrl,coin){
 var h='';
 txs.forEach(function(t){
  var tms=t.ts?(t.ts<1000000000000?t.ts*1000:t.ts):0;var when=tms?new Date(tms).toUTCString().slice(5,25)+' UTC':'';
  var usdNote=(t.usd&&coin!=='USDT')?' <span style="opacity:.7">(about $'+esc(t.usd)+' at the time)</span>':'';
  h+='<div style="display:flex;justify-content:space-between;gap:8px;padding:10px 14px;border-bottom:1px solid #8882;font-size:13px;flex-wrap:wrap"><div><b style="color:#059669">+'+esc(t.amount)+' '+coin+'</b>'+usdNote+'<div style="font-size:11px;opacity:.65">'+esc(when)+'</div></div><div style="text-align:right">'+(t.from?'<div style="font-size:12px">from '+esc(t.from.slice(0,6))+'...'+esc(t.from.slice(-4))+'</div>':'')+'<a style="font-size:11px" href="'+scanUrl+esc(t.tx)+'" target="_blank" rel="noopener">'+esc(t.tx.slice(0,10))+'...</a></div></div>';
 });
 return h;
}
function renderWallet(){
 var d=WLT,b=d.bsc,s=d.sol,c=d.btc,e=d.eth,x=d.trx;
 var h='<div style="font-size:12px;opacity:.7;margin:2px 4px 8px">Read-only from public blockchain data. History syncs from this device and is saved in the panel.</div>';
 h+='<div class="card"><b style="font-size:14px">\ud83d\udfe1 USDT on BEP20 (BNB Smart Chain)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(b.balance==null?'unavailable right now':esc(b.balance)+' USDT')+'</div><div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_bsc)+'</div></div>';
 h+='<div id="wsync-bsc"></div>';
 h+='<h3>Incoming (BEP20)</h3>';
 h+=(b.txs&&b.txs.length)?('<div class="card" style="padding:0">'+wTxRows(b.txs,'https://bscscan.com/tx/','USDT')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming USDT transfers found yet.</div>';
 var solUsd=(SOL_PRICE!=null&&s.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(s.balance)*SOL_PRICE).toFixed(2)+' (1 SOL = $'+SOL_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udfe3 SOL (Solana)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(s.balance==null?'unavailable right now':esc(s.balance)+' SOL')+'</div>'+solUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_sol)+'</div></div>';
 h+='<div id="wsync-sol"></div>';
 h+='<h3>Incoming (Solana)</h3>';
 h+=(s.txs&&s.txs.length)?('<div class="card" style="padding:0">'+wTxRows(s.txs,'https://solscan.io/tx/','SOL')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming SOL transfers found yet.</div>';
 var btcUsd=(BTC_PRICE!=null&&c.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(c.balance)*BTC_PRICE).toFixed(2)+' (1 BTC = $'+BTC_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udfe0 BTC (Bitcoin)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(c.balance==null?'unavailable right now':esc(c.balance)+' BTC')+'</div>'+btcUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_btc)+'</div></div>';
 h+='<div id="wsync-btc"></div>';
 h+='<h3>Incoming (Bitcoin)</h3>';
 h+=(c.txs&&c.txs.length)?('<div class="card" style="padding:0">'+wTxRows(c.txs,'https://mempool.space/tx/','BTC')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming BTC transfers found yet.</div>';
 var ethUsd=(ETH_PRICE!=null&&e&&e.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(e.balance)*ETH_PRICE).toFixed(2)+' (1 ETH = $'+ETH_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udd37 ETH (Ethereum)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(e&&e.balance!=null?esc(e.balance)+' ETH':'unavailable right now')+'</div>'+ethUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_eth)+'</div></div>';
 h+='<div id="wsync-eth"></div>';
 h+='<h3>Incoming (Ethereum)</h3>';
 h+=(e&&e.txs&&e.txs.length)?('<div class="card" style="padding:0">'+wTxRows(e.txs,'https://etherscan.io/tx/','ETH')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming ETH transfers found yet.</div>';
 var trxUsd=(TRX_PRICE!=null&&x&&x.balance!=null)?'<div style="font-size:13px;opacity:.7">= about $'+(Number(x.balance)*TRX_PRICE).toFixed(2)+' (1 TRX = $'+TRX_PRICE+')</div>':'';
 h+='<div class="card" style="margin-top:14px"><b style="font-size:14px">\ud83d\udd34 TRX (Tron)</b><div style="font-size:30px;font-weight:800;color:#059669;margin:6px 0">'+(x&&x.balance!=null?esc(x.balance)+' TRX':'unavailable right now')+'</div>'+trxUsd+'<div style="font-size:12px;word-break:break-all;opacity:.75">'+esc(d.addr_trx)+'</div></div>';
 h+='<div id="wsync-trx"></div>';
 h+='<h3>Incoming (Tron)</h3>';
 h+=(x&&x.txs&&x.txs.length)?('<div class="card" style="padding:0">'+wTxRows(x.txs,'https://tronscan.org/#/transaction/','TRX')+'</div>'):'<div class="card" style="font-size:13px;color:#8c93a0">No incoming TRX transfers found yet.</div>';
 document.getElementById('sec-wallet').innerHTML=h;
}
function wNote(id,msg){var el=document.getElementById(id);if(el)el.innerHTML=msg?'<div class="card" style="border:1px solid #d9a400;font-size:12px">'+esc(msg)+'</div>':'';}
function walletScanBsc(){
 if(WSC_B||!WLT)return;WSC_B=true;
 var addr=WLT.addr_bsc;
 rpcB('eth_call',[{to:USDT_BSC_C,data:'0x70a08231000000000000000000000000'+addr.slice(2).toLowerCase()},'latest']).then(function(hx){var am=usdtFromHex(hx);if(WLT){WLT.bsc.balance=am;renderWallet();}api('wallet','POST',{chain:'bsc',balance:am}).catch(function(){});}).catch(function(){});
 rpcB('eth_blockNumber',[]).then(function(bn){
  var latest=parseInt(bn,16);var scan=WLT.bsc.scan||0;if(!scan||scan>latest)scan=Math.max(0,latest-3000000);
  var todo=latest-scan;
  if(todo<3){wNote('wsync-bsc','');WSC_B=false;return;}
  var pct=Math.max(1,Math.min(99,Math.round(scan/latest*100)));
  wNote('wsync-bsc','Scanning BEP20 history from this device: about '+pct+'% done ('+todo.toLocaleString('en-US')+' blocks left). New transfers already appear below.');
  var from=scan+1,to=Math.min(latest,from+49999);
  var q=[{address:USDT_BSC_C,topics:[TT_C,null,'0x000000000000000000000000'+addr.slice(2).toLowerCase()],fromBlock:'0x'+from.toString(16),toBlock:'0x'+to.toString(16)}];
  rpcB('eth_getLogs',q).catch(function(){to=Math.min(latest,from+4999);q[0].toBlock='0x'+to.toString(16);return rpcB('eth_getLogs',q);}).then(function(logs){
   var news=[];
   (logs||[]).forEach(function(lg){news.push({tx:String(lg.transactionHash),li:parseInt(lg.logIndex,16),from:'0x'+String(lg.topics[1]).slice(26),amount:usdtFromHex(lg.data),blk:parseInt(lg.blockNumber,16),ts:0});});
   var fills=news.slice(0,4).map(function(t){return rpcB('eth_getBlockByNumber',['0x'+t.blk.toString(16),false]).then(function(b){t.ts=parseInt(b.timestamp,16)*1000;}).catch(function(){});});
   Promise.all(fills).then(function(){
    api('wallet','POST',{chain:'bsc',scan:to,txs:news}).then(function(d){WSC_B=false;if(d&&d.ok){WLT.bsc=d.bsc;renderWallet();walletScanBsc();}}).catch(function(){WSC_B=false;});
   });
  }).catch(function(){WSC_B=false;wNote('wsync-bsc','History scan paused (network limit). It continues on the next visit.');});
 }).catch(function(){WSC_B=false;});
}
function walletScanSol(){
 if(WSC_S||!WLT)return;WSC_S=true;
 var addr=WLT.addr_sol;
 fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){SOL_PRICE=Math.round(v*100)/100;renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.solana&&j.solana.usd){SOL_PRICE=j.solana.usd;renderWallet();}}).catch(function(){});});
 rpcS('getBalance',[addr]).then(function(v){if(v&&typeof v.value==='number'){var am=String(Math.round(v.value)/1e9);if(WLT){WLT.sol.balance=am;renderWallet();}api('wallet','POST',{chain:'sol',balance:am}).catch(function(){});}}).catch(function(){});
 if(WLT.sol.done){WSC_S=false;return;}
 wNote('wsync-sol','Scanning Solana history from this device... New transfers already appear below.');
 var pars={limit:10};if(WLT.sol.sig)pars.before=WLT.sol.sig;
 rpcS('getSignaturesForAddress',[addr,pars]).then(function(sigs){
  if(!sigs||!sigs.length){api('wallet','POST',{chain:'sol',done:true}).then(function(d){WSC_S=false;if(d&&d.ok){WLT.sol=d.sol;renderWallet();wNote('wsync-sol','');}}).catch(function(){WSC_S=false;});return;}
  var news=[];var chain=Promise.resolve();
  sigs.forEach(function(sg){chain=chain.then(function(){
   return rpcS('getTransaction',[sg.signature,{encoding:'jsonParsed',maxSupportedTransactionVersion:0}]).then(function(tx){
    if(!tx||!tx.meta)return;
    var keys=(tx.transaction&&tx.transaction.message&&tx.transaction.message.accountKeys)||[];
    var idx=-1,from='';
    for(var i2=0;i2<keys.length;i2++){var pk=(typeof keys[i2]==='string')?keys[i2]:keys[i2].pubkey;if(pk===addr)idx=i2;else if(!from&&keys[i2].signer)from=pk;}
    if(idx<0)return;
    var delta=((tx.meta.postBalances[idx]||0)-(tx.meta.preBalances[idx]||0))/1e9;
    if(delta>0.000000001)news.push({tx:String(sg.signature),li:0,from:from,amount:String(Math.round(delta*1e9)/1e9),usd:'',blk:tx.slot|0,ts:(tx.blockTime||0)*1000});
   }).catch(function(){});
  });});
  chain.then(function(){
   var donePost=function(){
    var last=sigs[sigs.length-1].signature;
    api('wallet','POST',{chain:'sol',txs:news,sig:last,done:sigs.length<10}).then(function(d){WSC_S=false;if(d&&d.ok){WLT.sol=d.sol;renderWallet();walletScanSol();}}).catch(function(){WSC_S=false;});
   };
   if(!news.length){donePost();return;}
   var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
   var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
   fetch('https://api.coingecko.com/api/v3/coins/solana/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(j){
    var ps=(j&&j.prices)||[];
    news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
    donePost();
   }).catch(function(){donePost();});
  });
 }).catch(function(){WSC_S=false;wNote('wsync-sol','History scan paused (network limit). It continues on the next visit.');});
}
function walletScanBtc(){
 if(WSC_BTC||!WLT)return;WSC_BTC=true;
 var addr=WLT.addr_btc;
 fetch('https://api.coinbase.com/v2/prices/BTC-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){BTC_PRICE=Math.round(v);renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.bitcoin&&j.bitcoin.usd){BTC_PRICE=j.bitcoin.usd;renderWallet();}}).catch(function(){});});
 fetch(BTC_API+'/address/'+addr).then(function(r){if(!r.ok)throw new Error('btc');return r.json();}).then(function(a){
  var sat=((a.chain_stats?a.chain_stats.funded_txo_sum-a.chain_stats.spent_txo_sum:0)+(a.mempool_stats?a.mempool_stats.funded_txo_sum-a.mempool_stats.spent_txo_sum:0));
  var am=String(sat/1e8);if(WLT){WLT.btc.balance=am;renderWallet();}api('wallet','POST',{chain:'btc',balance:am}).catch(function(){});
 }).catch(function(){});
 if(WLT.btc.done){WSC_BTC=false;return;}
 wNote('wsync-btc','Scanning Bitcoin history from this device... New transfers already appear below.');
 var news=[];var lastSeen='';var pages=0;
 function page(){
  var u=BTC_API+'/address/'+addr+'/txs'+(lastSeen?'/chain/'+lastSeen:'');
  return fetch(u).then(function(r){if(!r.ok)throw new Error('btc');return r.json();}).then(function(txs){
   pages++;
   (txs||[]).forEach(function(t){
    var got=0;(t.vout||[]).forEach(function(o){if(o.scriptpubkey_address===addr)got+=o.value;});
    if(got>0){var inp='';try{inp=t.vin[0].prevout.scriptpubkey_address||'';}catch(e){}
     news.push({tx:String(t.txid),li:0,from:inp,amount:String(got/1e8),usd:'',blk:(t.status&&t.status.block_height)||0,ts:((t.status&&t.status.block_time)||0)*1000});}
   });
   if(txs&&txs.length===50&&pages<5){lastSeen=txs[txs.length-1].txid;return page();}
   var donePost=function(){
    api('wallet','POST',{chain:'btc',txs:news,done:true}).then(function(d){WSC_BTC=false;if(d&&d.ok){WLT.btc=d.btc;renderWallet();wNote('wsync-btc','');}}).catch(function(){WSC_BTC=false;});
   };
   if(!news.length){donePost();return;}
   var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
   var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
   fetch('https://api.coingecko.com/api/v3/coins/bitcoin/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(j){
    var ps=(j&&j.prices)||[];
    news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
    donePost();
   }).catch(function(){donePost();});
  }).catch(function(){WSC_BTC=false;wNote('wsync-btc','History scan paused (network limit). It continues on the next visit.');});
 }
 page();
}
function walletScanEth(){
 if(WSC_ETH||!WLT||!WLT.eth)return;WSC_ETH=true;
 var addr=WLT.addr_eth;
 fetch('https://api.coinbase.com/v2/prices/ETH-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){ETH_PRICE=Math.round(v);renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.ethereum&&j.ethereum.usd){ETH_PRICE=j.ethereum.usd;renderWallet();}}).catch(function(){});});
 rpcE('eth_getBalance',[addr,'latest']).then(function(v){if(typeof v==='string'){var am=String(Math.round(parseInt(v,16)/1e14)/1e4);if(WLT&&WLT.eth){WLT.eth.balance=am;renderWallet();}api('wallet','POST',{chain:'eth',balance:am}).catch(function(){});}}).catch(function(){});
 if(WLT.eth.done){WSC_ETH=false;return;}
 wNote('wsync-eth','Scanning Ethereum history from this device... New transfers already appear below.');
 fetch(ETH_BS+'/api/v2/addresses/'+addr+'/transactions?filter=to').then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(j){
  var items=(j&&j.items)||[];var news=[];
  items.forEach(function(t){var val=0;try{val=Number(t.value||'0');}catch(e){}
   if(val>0&&t.to&&t.to.hash&&String(t.to.hash).toLowerCase()===addr.toLowerCase()&&(!t.method||t.method==='')){news.push({tx:String(t.hash||''),li:0,from:(t.from&&t.from.hash)||'',amount:String(Math.round(val/1e14)/1e4),usd:'',blk:Number(t.block||t.block_number||0),ts:t.timestamp?new Date(t.timestamp).getTime():0});}});
  var donePost=function(){api('wallet','POST',{chain:'eth',txs:news,done:!j.next_page_params}).then(function(d){WSC_ETH=false;if(d&&d.ok){WLT.eth=d.eth;renderWallet();wNote('wsync-eth','');}}).catch(function(){WSC_ETH=false;});};
  if(!news.length){donePost();return;}
  var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
  var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
  fetch('https://api.coingecko.com/api/v3/coins/ethereum/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(jj){
   var ps=(jj&&jj.prices)||[];
   news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
   donePost();
  }).catch(function(){donePost();});
 }).catch(function(){WSC_ETH=false;wNote('wsync-eth','History scan paused (network limit). It continues on the next visit.');});
}
function walletScanTrx(){
 if(WSC_TRX||!WLT||!WLT.trx)return;WSC_TRX=true;
 var addr=WLT.addr_trx;
 fetch('https://api.coinbase.com/v2/prices/TRX-USD/spot').then(function(r){return r.json();}).then(function(j){var v=j&&j.data&&Number(j.data.amount);if(v>0){TRX_PRICE=Math.round(v*1000)/1000;renderWallet();}else throw 0;}).catch(function(){fetch('https://api.coingecko.com/api/v3/simple/price?ids=tron&vs_currencies=usd').then(function(r){return r.json();}).then(function(j){if(j&&j.tron&&j.tron.usd){TRX_PRICE=j.tron.usd;renderWallet();}}).catch(function(){});});
 fetch(TRX_API+'/v1/accounts/'+addr).then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(j){var d0=(j&&j.data&&j.data[0])||null;var bal=d0&&typeof d0.balance==='number'?d0.balance:0;var am=String(Math.round(bal)/1e6);if(WLT&&WLT.trx){WLT.trx.balance=am;renderWallet();}api('wallet','POST',{chain:'trx',balance:am}).catch(function(){});}).catch(function(){});
 if(WLT.trx.done){WSC_TRX=false;return;}
 wNote('wsync-trx','Scanning Tron history from this device... New transfers already appear below.');
 fetch(TRX_API+'/v1/accounts/'+addr+'/transactions?only_to=true&limit=50').then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(j){
  var data=(j&&j.data)||[];var news=[];
  data.forEach(function(t){try{var cs=(t.raw_data&&t.raw_data.contract)||[];var c=cs[0]||{};if(c.type!=='TransferContract')return;var v=(c.parameter&&c.parameter.value)||{};var amt=Number(v.amount||0);if(amt<=0)return;var frm=String(v.owner_address||'');news.push({tx:String(t.txID||''),li:0,from:frm,amount:String(Math.round(amt)/1e6),usd:'',blk:0,ts:Number(t.block_timestamp||0)});}catch(e){}});
  var donePost=function(){api('wallet','POST',{chain:'trx',txs:news,done:true}).then(function(d){WSC_TRX=false;if(d&&d.ok){WLT.trx=d.trx;renderWallet();wNote('wsync-trx','');}}).catch(function(){WSC_TRX=false;});};
  if(!news.length){donePost();return;}
  var t0=Math.floor(Math.min.apply(null,news.map(function(t){return t.ts;}))/1000)-3600;
  var t1=Math.ceil(Math.max.apply(null,news.map(function(t){return t.ts;}))/1000)+3600;
  fetch('https://api.coingecko.com/api/v3/coins/tron/market_chart/range?vs_currency=usd&from='+t0+'&to='+t1).then(function(r){return r.json();}).then(function(jj){
   var ps=(jj&&jj.prices)||[];
   news.forEach(function(t){var best=null,bd=1e15;ps.forEach(function(p2){var dd=Math.abs(p2[0]-t.ts);if(dd<bd){bd=dd;best=p2[1];}});if(best)t.usd=(Number(t.amount)*best).toFixed(2);});
   donePost();
  }).catch(function(){donePost();});
 }).catch(function(){WSC_TRX=false;wNote('wsync-trx','History scan paused (network limit). It continues on the next visit.');});
}

function cfFmt(n){return (n==null?'-':Number(n).toLocaleString('en-US'));}
function cfBytes(b){if(b>=1048576)return (b/1048576).toFixed(1)+' MB';if(b>=1024)return (b/1024).toFixed(1)+' KB';return b+' B';}
function cfColor(p){return p>=90?'#d33':p>=75?'#e8780a':p>=50?'#d9a400':'#2a9d4a';}
function cfBar(label,used,limit,note,bytes){
 var p=limit?Math.min(100,used/limit*100):0;var c=cfColor(p);
 var u=bytes?cfBytes(used):cfFmt(used),l=bytes?cfBytes(limit):cfFmt(limit);
 return '<div class="card"><div style="display:flex;justify-content:space-between"><b>'+esc(label)+'</b><b style="color:'+c+'">'+p.toFixed(p<10?2:1)+'%</b></div><div style="background:#8883;border-radius:6px;height:12px;margin:8px 0;overflow:hidden"><div style="width:'+Math.max(p,p>0?1:0)+'%;height:100%;background:'+c+'"></div></div><div style="font-size:13px">'+u+' of '+l+' used'+(limit-used>=0?' &middot; '+(bytes?cfBytes(limit-used):cfFmt(limit-used))+' left':' &middot; over the limit')+'</div>'+(note?'<div style="font-size:11px;opacity:.65;margin-top:3px">'+esc(note)+'</div>':'')+'</div>';
}
function cfCountdown(){var el=document.getElementById('cfcd');if(!el||!CFD)return;var ms=CFD.reset_at-Date.now();if(ms<0){ms=0;}var h=Math.floor(ms/3600000),m=Math.floor(ms%3600000/60000),s=Math.floor(ms%60000/1000);el.textContent=(h<10?'0':'')+h+':'+(m<10?'0':'')+m+':'+(s<10?'0':'')+s;if(ms===0&&!CFD._r){CFD._r=1;setTimeout(function(){loadCf(true);},3000);}}
function loadCf(force){
 var box=document.getElementById('sec-cloudflare');if(!CFD)box.innerHTML='<div class="card">Loading Cloudflare data...</div>';
 api('cloudflare'+(force?'?force=1':'')).then(function(d){
  if(d&&d.ok){CFD=d;renderCf();}else{box.innerHTML='<div class="card">Could not load Cloudflare data: '+esc(d&&d.error||'error')+'</div><button onclick="loadCf(true)">Try again</button>';}
 }).catch(function(e){box.innerHTML='<div class="card">Could not load Cloudflare data: '+esc(e)+'</div><button onclick="loadCf(true)">Try again</button>';});
 stopCf();CFT=setInterval(cfCountdown,1000);CFA=setInterval(function(){loadCf(false);},60000);
}
function renderCf(){
 var d=CFD,h='<div class="card"><b style="font-size:14px">☁️ Cloudflare usage (free plan)</b><div style="font-size:12px;opacity:.7;margin:4px 0">Day (UTC): '+esc(d.day_utc)+'. Refreshed '+(d.cached_age_s||0)+'s ago, auto-refresh every 60s.</div><div style="font-size:13px">Resets in <b id="cfcd" style="font-size:20px;color:#6c63ff">--:--:--</b> (at 00:00 UTC, which is 01:00 in Morocco, except during Ramadan)</div><button onclick="loadCf(true)" style="margin-top:8px">Refresh now</button></div>';
 if(d.usage){var u=d.usage,L=d.limits;
  h+='<h3>Usage today</h3><div style="font-size:11px;opacity:.65;margin:0 0 4px 4px">Source: Cloudflare analytics (official). Cloudflare may lag by a few minutes.</div>';
  h+=cfBar('Workers requests (all workers in the account)',u.workers,L.workers,'Includes the 5-minute cron runs. Errors today: '+u.workers_errors);
  h+=cfBar('KV reads',u.kv_reads,L.kv_reads,'');
  h+=cfBar('KV writes',u.kv_writes,L.kv_writes,'Most important: when this fills up, saving orders and balances fails');
  h+=cfBar('KV deletes',u.kv_deletes,L.kv_deletes,'');
  h+=cfBar('KV list operations',u.kv_lists,L.kv_lists,'');
  h+=cfBar('KV storage',u.kv_storage,L.kv_storage,u.kv_keys+' keys stored (total across namespaces, daily peak)',true);
  if(d.hourly_reads&&d.hourly_reads.length){var mx=1;d.hourly_reads.forEach(function(r){if(r.n>mx)mx=r.n;});
   h+='<div class="card"><b>KV reads per hour today (UTC)</b><div style="font-size:11px;opacity:.65">Source: Cloudflare analytics. Tall bars = busy hours.</div>';
   d.hourly_reads.forEach(function(r){h+='<div style="display:flex;align-items:center;gap:6px;font-size:12px;margin:3px 0"><span style="width:22px">'+esc(r.h)+'h</span><div style="flex:1;background:#8883;border-radius:4px;height:9px"><div style="width:'+(r.n/mx*100)+'%;height:100%;background:#6c63ff;border-radius:4px"></div></div><span style="width:56px;text-align:right">'+cfFmt(r.n)+'</span></div>';});
   h+='</div>';}
  if(d.workers_breakdown&&d.workers_breakdown.length){h+='<div class="card"><b>Workers requests by script</b><div style="font-size:11px;opacity:.65">Source: Cloudflare analytics</div>';d.workers_breakdown.forEach(function(r){h+='<div style="font-size:13px;margin-top:3px">'+esc(r.script)+' ('+esc(r.event)+'): <b>'+cfFmt(r.n)+'</b></div>';});h+='</div>';}
 }else{h+='<div class="card" style="border:1px solid #d33"><b>Official usage numbers are not available</b><div style="font-size:12px">'+esc(d.analytics_error||'unknown')+'. The sections below are measured by the bot.</div></div>';}
 var hl=d.health&&d.health.webhook;
 h+='<h3>Bot health</h3><div class="card"><div style="font-size:11px;opacity:.65">Source: Telegram and this worker, live</div>';
 if(hl&&!hl.error){h+='<div>Webhook: <b style="color:'+(hl.set&&hl.points_here?'#2a9d4a':'#d33')+'">'+(hl.set?(hl.points_here?'connected to this worker':'points to ANOTHER address'):'not set')+'</b></div><div>Pending updates: <b>'+hl.pending+'</b></div><div>Last Telegram error: '+(hl.last_error?esc(hl.last_error)+' ('+Math.round(hl.last_error_age_s/60)+' min ago)':'none')+'</div>';}else{h+='<div style="color:#d33">Could not reach Telegram</div>';}
 h+='<div>Last cron run: <b>'+(d.cron_last?esc(d.cron_last.replace('T',' ').replace('Z',' UTC')):'not seen yet today')+'</b> <span style="font-size:11px;opacity:.65">(every 5 min, from analytics)</span></div></div>';
 if(d.counts){var c=d.counts;h+='<h3>Store data</h3><div class="card"><div style="font-size:11px;opacity:.65">Source: store data (counts of orders and top-ups refresh every 30 min)</div><div>Products: <b>'+c.products+'</b> &middot; Users: <b>'+c.users+'</b></div><div>Instant sales: <b>'+c.instant_sales+'</b> &middot; Manual orders: <b>'+(c.manual_orders==null?'-':c.manual_orders)+'</b></div><div>Top-up requests: <b>'+(c.topup_requests==null?'-':c.topup_requests)+'</b> &middot; Support messages: <b>'+c.support_messages+'</b></div><div>Log entries: <b>'+c.log_entries+'</b></div>';
  var cc=d.catalog_cache;if(cc)h+='<div>Catalog cache: <b style="color:'+(cc.present?'#2a9d4a':'#d9a400')+'">'+(cc.present?'ready ('+cc.products+' products, '+(cc.age_s==null?'?':Math.round(cc.age_s/60)+' min old')+')':'empty (rebuilds on next use)')+'</b></div>';h+='</div>';}
 var m=d.measured;
 if(m){h+='<h3>Measured by the bot (approximate)</h3><div class="card"><div style="font-size:11px;opacity:.65">Source: counted inside the worker since this instance started ('+new Date(m.since).toUTCString().slice(5,25)+' UTC). Only this instance, so it is lower than the official numbers. Use it to see WHO uses reads.</div>';
  h+='<div style="margin-top:6px">Reads: <b>'+cfFmt(m.totals.read)+'</b> &middot; Writes: <b>'+cfFmt(m.totals.write)+'</b> &middot; Deletes: <b>'+cfFmt(m.totals.delete)+'</b> &middot; Lists: <b>'+cfFmt(m.totals.list)+'</b></div>';
  var nm={webhook:'Buyers using the bot','admin-state':'Admin panel / app refresh','admin-other':'Other admin actions',cron:'Cron (every 5 min)',other:'Other'};
  if(m.reads_by_source.length){h+='<div style="margin-top:6px"><b>Reads by source</b></div>';m.reads_by_source.forEach(function(r){h+='<div style="font-size:13px">'+esc(nm[r.src]||r.src)+': <b>'+cfFmt(r.n)+'</b></div>';});}
  if(m.top.length){h+='<div style="margin-top:6px"><b>Top key groups</b></div>';m.top.forEach(function(r){h+='<div style="font-size:12px">'+esc(nm[r.src]||r.src)+' &middot; '+esc(r.kind)+' &middot; '+esc(r.key)+': <b>'+cfFmt(r.n)+'</b></div>';});}
  h+='</div>';}
 h+='<h3>Plan and renewal</h3><div class="card"><div><b>'+esc(d.plan.name)+'</b></div><div style="font-size:13px;margin-top:4px">'+esc(d.plan.note)+'</div><div style="font-size:11px;opacity:.65;margin-top:4px">Limits shown: Workers 100,000 requests/day; KV 100,000 reads, 1,000 writes, 1,000 deletes, 1,000 lists per day, 1 GB storage (Cloudflare KV pricing page).</div></div>';
 h+='<h3>What costs what</h3><div class="card">'+d.cost_hints.map(function(x){return '<div style="font-size:13px;margin:4px 0">&bull; '+esc(x)+'</div>';}).join('')+'</div>';
 document.getElementById('sec-cloudflare').innerHTML=h;cfCountdown();
}
function goTab(t){var b=document.querySelector('.tab[data-t="'+t+'"]');if(b)showTab(t,b);window.scrollTo(0,0);}
function renderDash(){
 var pn=document.getElementById(String.fromCharCode(112,105,110));if(pn)pn.innerHTML='<div class="l">Recorded sales since last reset</div><div class="a">'+usd(S.stats.revenue)+'</div><div class="s">'+S.stats.sales+' sales &nbsp;|&nbsp; '+S.stats.users+' users</div>';
 var s=S.stats,sup=(S.support||[]).filter(function(m){return !m.answered;}).length,h='';
 document.body.classList.add('ready');
 var bo=document.getElementById('bd-orders'),bs=document.getElementById('bd-support'),bt=document.getElementById('bd-topups');
 if(bo){bo.hidden=!(s.pending_orders>0);bo.textContent=s.pending_orders>99?'99+':s.pending_orders;}
 if(bs){bs.hidden=!(sup>0);bs.textContent=sup>99?'99+':sup;}
 if(bt){bt.hidden=!(s.pending_topups>0);bt.textContent=s.pending_topups>99?'99+':s.pending_topups;}
 h+='<div class="card"><h3 style="margin-top:0">To do now</h3>';
 var any=false;
 if(s.pending_orders>0){any=true;h+='<div class="todo"><div class="g"><b>'+s.pending_orders+' order'+(s.pending_orders>1?'s':'')+' to deliver</b></div><button class="mini acc" onclick="goTab(String.fromCharCode(111,114,100,101,114,115))">Open</button></div>';}
 if(s.pending_topups>0){any=true;h+='<div class="todo"><div class="g"><b>'+s.pending_topups+' top-up'+(s.pending_topups>1?'s':'')+' to review</b></div><button class="mini acc" onclick="goTab(String.fromCharCode(116,111,112,117,112,115))">Open</button></div>';}
 if(sup>0){any=true;h+='<div class="todo"><div class="g"><b>'+sup+' support message'+(sup>1?'s':'')+' to answer</b></div><button class="mini acc" onclick="goTab(String.fromCharCode(115,117,112,112,111,114,116))">Open</button></div>';}
 if(!any)h+='<div class="s" style="font-size:13px;color:#8c93a0">Nothing waiting. All clear ✅</div>';
 h+='</div>';
 h+='<div class="card"><h3 style="margin-top:0">Quick actions</h3><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="mini" onclick="goTab(String.fromCharCode(112,114,111,100,117,99,116,115))">🛍 Products</button><button class="mini" onclick="goTab(String.fromCharCode(98,114,111,97,100,99,97,115,116))">📢 Broadcast</button><button class="mini" onclick="goTab(String.fromCharCode(103,114,111,119))">🚀 Offers</button><button class="mini" onclick="goTab(String.fromCharCode(99,111,110,116,114,111,108))">🎛 Store control</button></div></div>';
 h+='<div class="card"><h3 style="margin-top:0">Recent activity</h3>';
 var lg=(S.logs||[]).slice(0,8);
 lg.forEach(function(l){h+='<div class="logline">'+when(l.ts)+' — <b>'+esc(l.text)+'</b></div>';});
 if(!lg.length)h+='<div style="font-size:13px;color:#8c93a0">No activity yet.</div>';
 h+='</div>';
 document.getElementById('dashx').innerHTML=h;
}
function mbarSet(n){var main=['dash','topups','orders','support'];var m=main.indexOf(n)>=0?n:'more';var els=document.querySelectorAll('#mbar .mi');for(var i=0;i<els.length;i++){els[i].className='mi'+(els[i].getAttribute('data-m')===m?' on':'');}}
document.addEventListener('click',function(e){var x=e.target.closest?e.target.closest('[data-go]'):null;if(!x)return;var g=x.getAttribute('data-go');if(g==='more'){document.body.classList.toggle('msopen');return;}document.body.classList.remove('msopen');goTab(g);});
function showTab(name,el){
 if(S&&LASTLOAD&&Date.now()-LASTLOAD>60000)load(true);
 mbarSet(name);
 if(name==='texts')loadTexts();
 if(name==='refs')loadRefs();
 if(name==='ordmsg')loadOrdMsg();
 if(name==='cloudflare')loadCf(false);else stopCf();
 if(name==='wallet')loadWallet(false);else stopWallet();
 var tabs=document.querySelectorAll('.tab');for(var i=0;i<tabs.length;i++)tabs[i].className='tab';
 el.className='tab on';
 ['dash','grow','control','products','orders','topups','wd','users','refs','support','broadcast','logs','texts','cloudflare','ordmsg','wallet','settings'].forEach(function(t){document.getElementById('sec-'+t).hidden=(t!==name);});
}
function renderStats(){
 var s=S.stats;
 document.getElementById('stats').innerHTML=
 '<div class="stat"><b>'+s.users+'</b><span>Buyers</span></div>'+
 '<div class="stat"><b>'+s.sales+'</b><span>Sales</span></div>'+
 '<div class="stat"><b>'+usd(s.revenue)+'</b><span>Revenue</span></div>'+
 '<div class="stat"><b>'+s.pending_topups+' / '+s.pending_orders+'</b><span>Pending top-ups / orders</span></div>'+
 '<div class="card" style="grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:12px">'+
 '<div style="flex:1;min-width:210px"><b style="font-size:22px;color:#059669">'+usd(s.revenue)+'</b>'+
 '<div style="font-size:13px;font-weight:700;color:#111827">\\ud83d\\udcb8 Gross recorded sales since last reset</div>'+
 '<div style="font-size:12px;color:#6b7280">Counts recorded sales only; Reset clears the counter and moves no funds. Every reset is saved in Logs with its amount.</div></div>'+
 '<button class="big" style="background:#dc2626;flex:0 0 auto" onclick="resetProfits()">\\ud83d\\udd04 Reset profits</button>'+
 '</div>';
}
function resetProfits(){
 if(!confirm('Reset profits to $0.00?\\n\\nThe current amount stays saved in Logs.'))return;
 api('reset-revenue','POST',{}).then(function(d){if(d.ok){load();}else{alert('Error - try again.');}});
}
function renderProducts(){
 var h='<div class="card"><b style="font-size:14px">'+(EDIT?'✏️ Edit '+EDIT:'➕ Add product')+'</b>'+
 '<label>Name</label><input id="f-name">'+
 '<label>Price (USD)</label><input id="f-price" inputmode="decimal" placeholder="3.50">'+
 '<label>Stock (units you deliver manually)</label><input id="f-stock" inputmode="numeric" placeholder="0">'+
 '<label>Folder (brand group, e.g. ChatGPT — empty = auto from name)</label><input id="f-folder" placeholder="auto">'+
 '<label>Category chip label (optional)</label><input id="f-cat" placeholder="Other">'+
 '<label>Image URL (optional)</label><input id="f-image" placeholder="https://…">'+
 '<label>Referrals needed to buy with referrals (7-10, empty = auto by price)</label><input id="f-refcost" inputmode="numeric" placeholder="auto">'+
 '<label>Description (use {price} to show the current price)</label><textarea id="f-desc"></textarea>'+
 '<label>Message sent to the customer after ordering this product (optional, overrides the type message)</label><textarea id="f-cmsg" placeholder="Empty = use the message of its type, or send nothing"></textarea>'+
 '<label style="margin-top:10px"><input type="checkbox" id="f-active" checked style="width:auto"> Visible in store</label>'+
 '<button class="big" onclick="saveProduct()">'+(EDIT?'💾 Save changes':'➕ Add product')+'</button>'+
 (EDIT?'<button class="big" style="background:#6b7280" onclick="resetForm()">Cancel edit</button>':'')+
 '<div class="msg" id="pmsg"></div></div>';
 h+='<h3>Folders order</h3>'+folderHtml()+'<h3>Products order</h3>';
 S.products.forEach(function(p){
  h+='<div class="card'+(p.active?'':' off')+'"><div class="prow"><div class="pinfo"><b>'+esc(p.name)+(p.active?'':'<span class="pill h">hidden</span>')+'</b>'+
  '<span>'+usd(p.price_cents)+' · 🎁 '+p.ref_cost+' · stock '+p.supplier_stock+(p.instant?' + '+p.instant+' instant':'')+' · folder '+(p.folder?esc(p.folder):'auto')+' · '+p.id+'</span></div>'+
  '<button class="mini" onclick="moveUp(\\''+p.id+'\\')">↑</button>'+
  '<button class="mini" onclick="moveDown(\\''+p.id+'\\')">↓</button>'+
  '<button class="mini" onclick="editP(\\''+p.id+'\\')">Edit</button>'+
  '<button class="mini" onclick="toggleP(\\''+p.id+'\\','+(!p.active)+')">'+(p.active?'Hide':'Show')+'</button>'+
  '<button class="mini danger" onclick="delP(\\''+p.id+'\\')">✕</button></div></div>';
 });
 document.getElementById('sec-products').innerHTML=h;
 if(EDIT){var p=null;S.products.forEach(function(x){if(x.id===EDIT)p=x;});
  if(p){document.getElementById('f-name').value=p.name;document.getElementById('f-price').value=(p.price_cents/100).toFixed(2);
  document.getElementById('f-stock').value=p.supplier_stock;document.getElementById('f-folder').value=p.folder||'';
  document.getElementById('f-cat').value=p.cat||'';document.getElementById('f-image').value=p.image||'';
  document.getElementById('f-desc').value=p.desc||'';document.getElementById('f-cmsg').value=p.confirm_msg||'';document.getElementById('f-refcost').value=p.ref_custom?p.ref_cost:'';document.getElementById('f-active').checked=p.active;}}
}
var RD=null;
function loadRefs(){
 var el=document.getElementById('sec-refs');if(!RD)el.innerHTML='<div class="card">Loading…</div>';
 api('refs','POST',{}).catch(function(){return null;}).then(function(d){
  if(!d||!d.ok){el.innerHTML='<div class="card">Could not load. Close and reopen the panel, then try again.</div>';return;}
  RD=d;drawRefs();
 });
}
function drawRefs(){
 var el=document.getElementById('sec-refs');var y=window.scrollY;var d=RD;
 var h='<div class="card"><button class="mini '+(d.auto?'ok':'danger')+'" style="font-size:14px;padding:10px 14px" onclick="refAuto()">'+(d.auto?'🟢 Auto-accept: ON (tap to turn OFF)':'🔴 Auto-accept: OFF (tap to turn ON)')+'</button><div style="font-size:12px;margin-top:6px">'+(d.auto?'New referrals are accepted automatically and the referrer is notified.':'New referrals wait here for you to accept or reject.')+'</div></div><h3>Pending referrals ('+d.pending.length+')</h3>'+(d.pending.length?'<div class="card"><button class="mini ok" onclick="refBulk(\\'accept\\')">✅ Accept all ('+d.pending.length+')</button> <button class="mini danger" onclick="refBulk(\\'reject\\')">❌ Reject all ('+d.pending.length+')</button><div id="rbmsg" style="font-size:12px;margin-top:6px"></div></div>':'')+'<div class="card" style="font-size:12px">Only accepted referrals count. Accept = the referrer gets +1 approved referral and a notice. Reject = nothing is sent.</div>';
 d.pending.forEach(function(x){var r=x.referrer_info||{};
  h+='<div class="card"><div class="pinfo"><b>New user '+esc(x.kid)+' '+esc(x.name)+' '+esc(x.username)+'</b><span>joined '+when(x.ts)+'</span></div>'+
  '<div style="font-size:12px;margin-top:4px">Referrer: <b>'+esc(x.referrer)+'</b> · joined via link '+(r.joined||0)+' · approved '+(r.ok||0)+' · used '+(r.used||0)+' · balance '+usd(r.balance||0)+'</div>'+
  '<div style="margin-top:8px"><button class="mini ok" onclick="refDecide(\\''+x.kid+'\\',\\'accept\\')">✅ Accept</button> <button class="mini danger" onclick="refDecide(\\''+x.kid+'\\',\\'reject\\')">❌ Reject</button></div></div>';
 });
 if(!d.pending.length)h+='<div class="card">No pending referrals.</div>';
 h+='<h3>Referrers: edit counts manually</h3>';
 d.rows.forEach(function(r){
  h+='<div class="card"><div class="pinfo"><b>User '+esc(r.uid)+'</b><span>joined '+r.joined+' · approved '+r.ok+' · used '+r.used+' · available '+Math.max(0,r.ok-r.used)+' · balance '+usd(r.balance)+'</span></div>'+
  '<div style="margin-top:8px"><button class="mini" onclick="refSet(\\''+r.uid+'\\',null,-1)">−1</button> <input id="rf-'+r.uid+'" inputmode="numeric" value="'+r.ok+'" style="width:60px"> <button class="mini ok" onclick="refSet(\\''+r.uid+'\\',document.getElementById(\\'rf-'+r.uid+'\\').value,0)">Save</button> <button class="mini" onclick="refSet(\\''+r.uid+'\\',null,1)">+1</button></div></div>';
 });
 el.innerHTML=h;window.scrollTo(0,y);
}
function refApply(uid,okc){
 if(!RD)return;var f=false;
 RD.rows.forEach(function(r){if(r.uid===uid){r.ok=okc;f=true;}});
 if(!f)RD.rows.unshift({uid:uid,joined:0,ok:okc,used:0,balance:0});
 RD.pending.forEach(function(x){if(x.referrer===uid&&x.referrer_info)x.referrer_info.ok=okc;});
}
var FT=null,FTmsg='';
function loadFT(){ftCall({});stCall({});}
function ftCall(b){api('feat','POST',b).then(function(d){if(d&&d.ok){FT=d;FTmsg=d.msg||'';drawFT();}else{FTmsg='Error: '+((d&&d.error)||'');drawFT();}}).catch(function(){FTmsg='Error.';drawFT();});}
function ftSw(k){if(!FT)return;var o={};o[k]=FT.feat[k]?0:1;ftCall({set:o});}
function ftLine(k,label){var on=FT.feat[k];return '<div style="margin:4px 0">'+label+' <button class="mini '+(on?'ok':'')+'" onclick="ftSw(String.fromCharCode('+k.split('').map(function(c){return c.charCodeAt(0);}).join(',')+'))">'+(on?'ON (tap to switch off)':'OFF (tap to switch on)')+'</button></div>';}
var ST=null,STmsg='';
function stCall(b){return api('stats','POST',b||{}).then(function(d){if(d&&d.ok){ST=d;drawStats();}else{STmsg='Error: '+((d&&d.error)||'');drawStats();}}).catch(function(){STmsg='Error.';drawStats();});}
function stSave(){if(!ST)return;var L={};ST.defs.forEach(function(d){var k=d[0];L[k]={show:document.getElementById('stShow'+k).checked?1:0,mode:document.getElementById('stMode'+k).value,val:document.getElementById('stVal'+k).value};});api('stats','POST',{save:1,on:document.getElementById('stOn').checked?1:0,lines:L,tp:{bank:(document.getElementById('tpBank')&&document.getElementById('tpBank').checked)?1:0,card:(document.getElementById('tpCard')&&document.getElementById('tpCard').checked)?1:0}}).then(function(d){STmsg=d&&d.ok?'Saved.':'Error: '+((d&&d.error)||'');stCall({});});}
function drawStats(){
 var el=document.getElementById('stbar');if(!el)return;
 if(!ST){el.innerHTML=STmsg?'<div class="card" style="margin-top:14px">'+STmsg+'</div>':'';return;}
 var h='<div class="card" style="margin-top:14px"><b>\ud83d\udcca Store Stats screen (public)</b> <span style="font-size:12px">'+STmsg+'</span><p style="font-size:12px;color:#9aa">Customers open this screen from a button in the bot main menu. For each line choose to show the live number from the store, or a value you type yourself (for example your real totals including sales outside Telegram). While it is OFF, customers see nothing.</p>'+
 '<div style="margin:6px 0"><label><input type="checkbox" id="stOn"'+(ST.cfg.on?' checked':'')+'> Show the Store Stats button and screen to customers</label></div>'+
 '<div style="margin-top:12px;padding-top:10px;border-top:1px solid #e5e7eb"><b>💳 Top-up menu buttons</b><div style="font-size:12px;opacity:.7">Crypto always stays visible. Unchecked hides that button for customers.</div></div>'+
 '<div style="margin:6px 0"><label><input type="checkbox" id="tpBank"'+(ST.tp&&ST.tp.bank!==false?' checked':'')+'> Show "Bank transfer" in the Top-up menu</label></div>'+
 '<div style="margin:6px 0"><label><input type="checkbox" id="tpCard"'+(ST.tp&&ST.tp.card!==false?' checked':'')+'> Show "Card" in the Top-up menu</label></div>'+
 '<table style="width:100%;font-size:13px"><tr><th style="text-align:left">Line</th><th>Show</th><th>Source</th><th>Typed value</th><th>Live now</th></tr>';
 ST.defs.forEach(function(d){var k=d[0],l=(ST.cfg.lines||{})[k]||{};
  h+='<tr><td>'+d[1]+' '+d[2]+'</td>'+
  '<td><input type="checkbox" id="stShow'+k+'"'+(l.show===0?'':' checked')+'></td>'+
  '<td><select id="stMode'+k+'"><option value="live"'+(l.mode==='typed'?'':' selected')+'>Live number</option><option value="typed"'+(l.mode==='typed'?' selected':'')+'>Typed value</option></select></td>'+
  '<td><input id="stVal'+k+'" value="'+String(l.val||'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;')+'" placeholder="type a value" style="width:90px"></td>'+
  '<td>'+String(ST.live[k]).replace(/</g,'&lt;')+'</td></tr>';});
 h+='</table><div style="margin-top:8px"><button class="mini ok" onclick="stSave()">Save</button></div></div>';
 el.innerHTML=h;
}
function drawFT(){
 var el=document.getElementById('ftbar');if(!el||!FT)return;
 var s=FT.stats,h='<div class="card"><b>⭐ Extra features</b> <span style="font-size:12px">(all OFF until you switch them on)</span>';
 h+='<div style="font-size:12px;margin:6px 0">📊 Users: '+s.users+' · Sales: '+s.sales+' · Revenue: $'+(s.revenue_cents/100).toFixed(2)+' · Support messages: '+s.support+' · Waiting for restock: '+s.notify_waiting+' ('+s.notify_products+' products)</div>';
 h+=ftLine('notify','🔔 Notify me when back in stock')+'<div style="margin-left:12px"><button class="mini" onclick="ftNotify()">Send alerts now for restocked products</button></div>';
 h+=ftLine('coupon','🏷 Discount coupons');
 h+='<div style="margin-left:12px;font-size:12px">';
 FT.coupons.forEach(function(c,i){h+='<div>'+esc(c.code)+': '+c.pct+'% off, used '+c.used+(c.max?' of '+c.max:'')+(c.exp?' · until '+new Date(c.exp).toISOString().slice(0,10):'')+' <button class="mini" onclick="ftDelC('+i+')">Delete</button></div>';});
 h+='<button class="mini" onclick="ftNewC()">+ New coupon</button></div>';
 h+=ftLine('deal','🔥 Deal of the day');
 h+='<div style="margin-left:12px;font-size:12px">'+(FT.deal&&FT.deal.until>Date.now()?esc(FT.deal.name)+': '+FT.deal.pct+'% off until '+new Date(FT.deal.until).toISOString().slice(0,16).replace('T',' ')+' UTC <button class="mini" onclick="ftClearDeal()">End deal</button>':'No active deal. ')+' <button class="mini" onclick="ftNewDeal()">Set deal</button></div>';
 h+=ftLine('orderhelp','❗ Problem with my order button');
 h+=ftLine('top','🏆 Top inviters ranking');
 h+='<div style="margin-left:12px;font-size:12px">Reward: '+(FT.topcfg.reward_cents?'$'+(FT.topcfg.reward_cents/100).toFixed(2)+' store credit to the top '+(FT.topcfg.n||3)+' each month':'none set')+' <button class="mini" onclick="ftTopCfg()">Set reward</button> <button class="mini danger" onclick="ftPay()">Pay this month reward</button></div>';
 h+='<div style="font-size:13px;margin-top:8px"><b>🔒 Buying rules</b> <span style="font-size:12px">(a customer who meets either rule can buy)</span></div>';
 h+=ftLine('gate_bal','💳 Rule 1: minimum wallet balance');
 h+='<div style="margin-left:12px;font-size:12px">Customers need at least <b>$'+((FT.feat.gate_min_cents===undefined?500:FT.feat.gate_min_cents)/100).toFixed(2)+'</b> in their wallet to buy. <button class="mini" onclick="ftGateMin()">Change amount</button></div>';
 h+=ftLine('gate_ref','🎁 Rule 2: invited friends');
 h+='<div style="margin-left:12px;font-size:12px">Inviting <b>'+(FT.feat.gate_friends===undefined?10:FT.feat.gate_friends)+'</b> friends unlocks buying. <button class="mini" onclick="ftGateFriends()">Change number</button></div>';
 if(FTmsg)h+='<div style="font-size:12px;margin-top:6px">'+esc(FTmsg)+'</div>';
 el.innerHTML=h+'</div>';
}
function ftNotify(){if(confirm('Send back-in-stock alerts to customers who tapped Notify me?'))ftCall({notifysend:true});}
function ftNewC(){var c=prompt('Coupon code (letters and numbers)','');if(!c)return;var p=prompt('Percent off (1-90)','10');if(!p)return;var m=prompt('Max total uses (0 = unlimited)','0');var d=prompt('Valid for how many days (0 = no end)','0');ftCall({coupon:{code:c,pct:p,max:m,days:d}});}
function ftDelC(i){var c=FT.coupons[i];if(c&&confirm('Delete coupon '+c.code+'?'))ftCall({delcoupon:c.code});}
function ftNewDeal(){var pid=prompt('Product id for the deal (example p12). Find it in the Products tab.','');if(!pid)return;var p=prompt('Percent off (1-90)','20');if(!p)return;var hh=prompt('Hours the deal lasts','24');ftCall({deal:{pid:pid,pct:p,hours:hh}});}
function ftClearDeal(){ftCall({deal:null});}
function ftTopCfg(){var r=prompt('Reward in USD per winner (0 = none)','0.5');if(r===null)return;var n=prompt('How many winners (1-10)','3');ftCall({topcfg:{reward_usd:r,n:n}});}
function ftPay(){if(confirm('Pay the reward now to this month top inviters? It can only be done once per month.'))ftCall({payout:true});}
function ftGateMin(){if(!FT)return;var v=prompt('Minimum wallet balance in USD that unlocks buying (rule 1). Example: 5',((FT.feat.gate_min_cents===undefined?500:FT.feat.gate_min_cents)/100).toFixed(2));if(v===null)return;ftCall({gatecfg:{min_usd:v}});}
function ftGateFriends(){if(!FT)return;var v=prompt('How many invited friends unlock buying (rule 2)?',String(FT.feat.gate_friends===undefined?10:FT.feat.gate_friends));if(v===null)return;ftCall({gatecfg:{friends:v}});}
var BP={undo:null,prev:null,busy:false,msg:''};
function loadBP(){api('bulkprice','POST',{}).then(function(d){if(d&&d.ok){BP.undo=d.undo;drawBP();}}).catch(function(){});}
function bpMoney(c){return '$'+(c/100).toFixed(2);}
function drawBP(){
 var el=document.getElementById('bpbar');if(!el)return;
 var h='<div class="card"><b>💲 Bulk price change</b>';
 if(BP.prev){
  var p=BP.prev;h+='<div style="font-size:12px;margin:6px 0">'+(p.pct>0?'+':'')+p.pct+'% on ALL '+p.rows.length+' products. Check old and new prices, then apply.</div><div style="max-height:260px;overflow:auto;font-size:12px;border:1px solid #444;padding:6px;border-radius:8px">';
  p.rows.forEach(function(r){h+='<div>'+esc(r.name)+': '+bpMoney(r.old)+' → <b>'+bpMoney(r.now)+'</b>'+(r.active?'':' (hidden)')+'</div>';});
  h+='</div><div style="margin-top:8px"><button class="mini ok" onclick="bpApply()">Apply to all</button> <button class="mini" onclick="bpCancel()">Cancel</button></div>';
 }else{
  h+='<div style="font-size:12px;margin:6px 0">Raise or lower every product price by a percentage. You see the old and new prices first, and you can undo.</div><button class="mini danger" onclick="bpStart()"'+(BP.busy?' disabled':'')+'>Change all prices by %</button>';
  if(BP.undo)h+=' <button class="mini" onclick="bpUndo()"'+(BP.busy?' disabled':'')+'>↩ Undo last change ('+(BP.undo.pct>0?'+':'')+BP.undo.pct+'%, '+BP.undo.count+' products)</button>';
 }
 if(BP.msg)h+='<div style="font-size:12px;margin-top:6px">'+esc(BP.msg)+'</div>';
 el.innerHTML=h+'</div>';
}
function bpStart(){
 var v=prompt('Percent change for ALL products. Example: 20 = +20%, -10 = -10%','20');if(v===null)return;
 var pct=parseFloat(v);if(!isFinite(pct)||pct===0||pct<-90||pct>500){alert('Enter a number between -90 and 500 (not 0).');return;}
 BP.msg='Loading preview…';drawBP();
 api('bulkprice','POST',{pct:pct}).then(function(d){if(d&&d.ok){BP.prev=d;BP.msg='';}else BP.msg='Error.';drawBP();}).catch(function(){BP.msg='Error.';drawBP();});
}
function bpCancel(){BP.prev=null;BP.msg='';drawBP();}
function bpApply(){
 if(BP.busy||!BP.prev)return;var p=BP.prev;
 if(!confirm('Apply '+(p.pct>0?'+':'')+p.pct+'% to all '+p.rows.length+' products now?'))return;
 BP.busy=true;var ids=p.rows.map(function(r){return r.id;});var i=0;
 function step(){
  if(i>=ids.length){BP.busy=false;BP.prev=null;BP.msg='Done ✅ '+ids.length+' prices changed.';load();return;}
  var part=ids.slice(i,i+25);
  api('bulkprice','POST',{apply:true,pct:p.pct,ids:part,first:i===0,final:i+25>=ids.length}).then(function(d){
   if(d&&d.ok){i+=25;BP.msg='Working… '+Math.min(i,ids.length)+' of '+ids.length;drawBP();step();}
   else{BP.busy=false;BP.msg='Stopped. Some prices may be changed. Tap Undo to restore all.';loadBP();}
  }).catch(function(){BP.busy=false;BP.msg='Stopped. Some prices may be changed. Tap Undo to restore all.';loadBP();});
 }
 step();
}
function bpUndo(){
 if(BP.busy||!BP.undo)return;
 if(!confirm('Restore the previous prices of '+BP.undo.count+' products?'))return;
 BP.busy=true;var ids=BP.undo.ids.slice();var i=0;
 function step(){
  if(i>=ids.length){api('bulkprice','POST',{undo_done:true}).then(function(){BP.busy=false;BP.undo=null;BP.msg='Prices restored ✅';load();});return;}
  api('bulkprice','POST',{undo:true,ids:ids.slice(i,i+25)}).then(function(d){
   if(d&&d.ok){i+=25;BP.msg='Restoring… '+Math.min(i,ids.length)+' of '+ids.length;drawBP();step();}
   else{BP.busy=false;BP.msg='Stopped. Tap Undo again.';loadBP();}
  }).catch(function(){BP.busy=false;BP.msg='Stopped. Tap Undo again.';loadBP();});
 }
 step();
}
var OM=null,OMF=[];
function loadOrdMsg(){api('confmsg','POST',{}).then(function(d){if(d&&d.ok){OM=d.map||{};drawOrdMsg();}else{document.getElementById('sec-ordmsg').innerHTML='<div class="card">Could not load.</div>';}}).catch(function(){});}
function drawOrdMsg(){
 var el=document.getElementById('sec-ordmsg');var seen={};OMF=[];
 ((S&&S.products)||[]).forEach(function(p){var f=p.folder_eff||'Other';if(!seen[f]){seen[f]=1;OMF.push(f);}});
 OMF.sort();
 var h='<div class="card" style="font-size:12px">Write the message customers get right after they order a product of that type (a folder). It is sent after the normal order confirmation. Leave empty to send nothing. You can also set a message on a single product (edit the product); that one wins over the type message. You may use {name} and {price}.</div>';
 OMF.forEach(function(f,i){
  h+='<div class="card"><b>'+esc(f)+'</b><textarea id="om-'+i+'" style="width:100%;min-height:70px;margin-top:6px">'+esc(OM[f]||'')+'</textarea><div style="margin-top:6px"><button class="mini ok" onclick="omSave('+i+')">Save</button> <span id="oms-'+i+'" style="font-size:12px"></span></div></div>';
 });
 el.innerHTML=h;
}
function omSave(i){
 var t=document.getElementById('om-'+i).value;var st=document.getElementById('oms-'+i);st.textContent='Saving…';
 api('confmsg','POST',{folder:OMF[i],text:t}).then(function(d){if(d&&d.ok){OM=d.map||{};st.textContent=t.trim()?'Saved ✅':'Cleared ✅';}else st.textContent='Error';}).catch(function(){st.textContent='Error';});
}
var CM=null;
function loadCat(){api('catmode','POST',{}).then(function(d){if(d&&d.ok){CM=d;drawCat();}}).catch(function(){});}
function drawCat(){
 var el=document.getElementById('catbar');if(!el||!CM)return;
 var h='<div class="card"><b>'+(CM.on?'🛍 Catalog: only "'+esc(CM.kw)+'" products, no folders':'🛍 Catalog: all products with folders')+'</b>';
 h+='<div style="font-size:12px;margin:6px 0">'+(CM.on?'Customers see '+CM.shown+' of '+CM.total+' products as one list: '+esc((CM.names||[]).join(', '))+'. Nothing is deleted.':'Customers see all '+CM.total+' active products in folders.')+'</div>';
 h+=CM.on?'<button class="mini ok" onclick="catToggle()">Show all products again (folders back)</button>':'<button class="mini danger" onclick="catToggle()">Show only Gemini products, no folders</button>';
 el.innerHTML=h+'</div>';
}
var PAY=null,PAYG=false,PAYK=false;
function loadPay(){api('pm','POST',{}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}}).catch(function(){});}
function drawPay(){
 var el=document.getElementById('pmbar');if(!el||!PAY)return;
 var h='<div class="card"><b>💳 Payment methods (what customers can use to top up)</b><div style="font-size:12px;margin:6px 0;opacity:.8">Turn a method OFF to hide it from customers. All customer texts follow the methods that are ON. Settings stay saved.</div>';
 var n=0;
 for(var i=0;i<PAY.length;i++){var m=PAY[i];if(m.on)n++;
  h+='<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #262a31"><div style="min-width:0"><b>'+esc(m.label)+'</b><div style="font-size:11px;opacity:.7;word-break:break-all">'+esc(m.detail)+'</div></div>'
  +'<button class="mini '+(m.on?'ok':'danger')+'" onclick="paySw('+i+')">'+(m.on?'ON (tap to turn OFF)':'OFF (tap to turn ON)')+'</button></div>';}
 h+='<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #262a31"><div style="min-width:0"><b>📖 How to pay button</b><div style="font-size:11px;opacity:.7">Shows the How-to-pay guides on the Top up screen (step 1: network, step 2: app). Texts editable in Texts.</div></div><button class="mini '+(PAYG?'ok':'danger')+'" onclick="payGuide()">'+(PAYG?'ON (tap to turn OFF)':'OFF (tap to turn ON)')+'</button></div>';
 h+='<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #262a31"><div style="min-width:0"><b>⌨️ Keyboard menu style</b><div style="font-size:11px;opacity:.7">ON: the main menu is a keyboard at the bottom of the chat, one wide button per row with the price on it. OFF: the old buttons under the message.</div></div><button class="mini '+(PAYK?'ok':'danger')+'" onclick="payKbm()">'+(PAYK?'ON (tap to turn OFF)':'OFF (tap to turn ON)')+'</button></div>';
 if(!n)h+='<div style="color:#ef4444;font-size:12px;margin-top:6px">No method is ON: customers see that top-ups are unavailable.</div>';
 el.innerHTML=h+'</div>';
}
function payKbm(){api('pm','POST',{set:{kbm:PAYK?0:1}}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}else{alert('Error');}}).catch(function(){alert('Error');});}
function payGuide(){api('pm','POST',{set:{guide:PAYG?0:1}}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}else{alert('Error');}}).catch(function(){alert('Error');});}
function paySw(i){var m=PAY[i];var o={};o[m.id]=m.on?0:1;
 api('pm','POST',{set:o}).then(function(d){if(d&&d.ok){PAY=d.methods;PAYG=d.guide;PAYK=d.kbm;drawPay();}else{alert(d&&d.error==='no_address'?'Set the address in Settings first.':'Error');}}).catch(function(){alert('Error');});}
function catToggle(){
 if(!CM)return;var on=!CM.on;
 if(!confirm(on?'Hide all products except Gemini and remove folders for customers? Nothing is deleted and you can undo it here.':'Show all products with folders again?'))return;
 api('catmode','POST',{on:on,kw:'gemini'}).then(function(d){if(d&&d.ok){CM=d;drawCat();}else{loadCat();}}).catch(function(){loadCat();});
}
var MT=null,MTAT=0;
function loadMaint(){api('maint','POST',{}).then(function(d){if(d&&d.ok){MT=d;MTAT=Date.now();drawMaint();}}).catch(function(){});}
function maintTxt(){
 if(!MT.maint)return 'Store open';
 if(!MT.timed)return 'Maintenance ON (no end time)';
 var l=MT.left_ms-(Date.now()-MTAT);if(l<=0)return 'Maintenance ending...';
 var m=Math.ceil(l/60000);return 'Maintenance ON, ends in '+(m>=60?Math.floor(m/60)+' h '+(m%60)+' min':m+' min');
}
function drawMaint(){
 var el=document.getElementById('maintbar');if(!el||!MT)return;
 var h='<div class="card"><b>'+(MT.maint?'🛠 ':'🟢 ')+maintTxt()+'</b>';
 if(MT.maint){
  h+='<div style="font-size:12px;margin:6px 0">Customers only see the maintenance message with the time left. You can still use the admin panel.</div>'+
  '<button class="mini" onclick="maintExt(30)">+30 min</button> <button class="mini" onclick="maintExt(60)">+1 h</button> <button class="mini" onclick="maintCustom()">+ custom</button> <button class="mini ok" onclick="maintOff()">Turn OFF now</button>';
 }else{
  h+='<div style="font-size:12px;margin:6px 0">Customers can use the store normally.</div><button class="mini danger" onclick="maintOn()">Turn maintenance ON</button>';
 }
 el.innerHTML=h+'</div>';
}
function maintCall(b){api('maint','POST',b).then(function(d){if(d&&d.ok){MT=d;MTAT=Date.now();drawMaint();}else{loadMaint();}}).catch(function(){loadMaint();});}
function maintExt(n){maintCall({extend:n});}
function maintCustom(){var v=prompt('Add how many minutes?','45');if(v===null)return;var n=parseInt(v,10);if(!(n>0))return;maintCall({extend:n});}
function maintOff(){if(!confirm('Turn maintenance OFF now? The store opens for customers immediately.'))return;maintCall({on:false});}
function maintOn(){var v=prompt('Maintenance for how many minutes? (leave empty = until you turn it off)','60');if(v===null)return;var n=parseInt(v,10)||0;if(!confirm('Turn ON maintenance'+(n?' for '+n+' minutes':' with no end time')+'? Customers will only see the maintenance message and cannot buy, top up or use referrals.'))return;maintCall({on:true,minutes:n});}
setInterval(function(){if(MT&&MT.maint&&MT.timed){if(MT.left_ms-(Date.now()-MTAT)<=0)loadMaint();else drawMaint();}},30000);
function refAuto(){
 if(!RD)return;var on=!RD.auto;
 if(on&&!confirm('Turn ON auto-accept? New referrals will be accepted automatically and referrers notified.'))return;
 api('refauto','POST',{on:on}).then(function(d){if(d&&d.ok){RD.auto=d.auto;drawRefs();}else{loadRefs();}}).catch(function(){loadRefs();});
}
var RBUSY=false;
function refBulk(action){
 if(RBUSY||!RD||!RD.pending.length)return;
 var n=RD.pending.length;
 if(!confirm((action==='accept'?'Accept':'Reject')+' ALL '+n+' pending referrals?'+(action==='accept'?' Each referrer will be notified.':' Nobody will be notified.')))return;
 RBUSY=true;var done=0;
 function step(){
  var m=document.getElementById('rbmsg');if(m)m.textContent='Working… '+done+' of '+n;
  api('refbulk','POST',{action:action}).then(function(d){
   if(!d||!d.ok){RBUSY=false;loadRefs();return;}
   d.results.forEach(function(r){RD.pending=RD.pending.filter(function(x){return x.kid!==r.kid;});if(r.referrer!==undefined&&r.ok_count!==undefined)refApply(String(r.referrer),r.ok_count);});
   done+=d.done;drawRefs();
   if(d.remaining>0&&d.done>0){var m2=document.getElementById('rbmsg');if(m2)m2.textContent='Working… '+done+' of '+n;step();}else{RBUSY=false;loadRefs();}
  }).catch(function(){RBUSY=false;loadRefs();});
 }
 step();
}
function refDecide(kid,action){api('refdecide','POST',{kid:kid,action:action}).then(function(d){
 if(!RD){loadRefs();return;}
 RD.pending=RD.pending.filter(function(x){return x.kid!==kid;});
 if(d&&d.ok&&d.referrer!==undefined&&d.ok_count!==undefined)refApply(String(d.referrer),d.ok_count);
 drawRefs();
}).catch(function(){loadRefs();});}
function refSet(uid,val,delta){var b={uid:uid};if(val!==null)b.ok=parseInt(val||'0',10);else b.delta=delta;api('refset','POST',b).then(function(d){if(d&&d.ok){refApply(uid,d.ok_count);drawRefs();}});}
function resetForm(){EDIT=null;renderProducts();}
function editP(id){EDIT=id;renderProducts();window.scrollTo(0,0);}
function saveProduct(){
 var msg=document.getElementById('pmsg');msg.className='msg';msg.textContent='Saving…';
 var body={name:document.getElementById('f-name').value.trim(),
  price_cents:Math.round(parseFloat(document.getElementById('f-price').value||'0')*100),
  supplier_stock:parseInt(document.getElementById('f-stock').value||'0',10),
  folder:document.getElementById('f-folder').value.trim(),
  cat:document.getElementById('f-cat').value.trim(),
  image:document.getElementById('f-image').value.trim(),
  desc:document.getElementById('f-desc').value,
  confirm_msg:document.getElementById('f-cmsg').value,
  ref_cost:parseInt(document.getElementById('f-refcost').value||'0',10)||0,
  active:document.getElementById('f-active').checked};
 if(EDIT)body.id=EDIT;
 api('product','POST',body).then(function(d){
  if(d.ok){msg.textContent='Saved ✅';EDIT=null;load();}
  else{msg.className='msg err';msg.textContent='Error saving.';}
 });
}
function toggleP(id,on){api('product','POST',{id:id,active:on}).then(load);}
function delP(id){if(!confirm('Delete '+id+' permanently?'))return;api('delete','POST',{id:id}).then(load);}
function folderList(){var o=[],seen={};S.products.forEach(function(p){var f=p.folder_eff||p.folder||'Other';if(!seen[f]){seen[f]=1;o.push(f);}});return o;}
function folderHtml(){var f=folderList(),h='';f.forEach(function(n,i){var c=0;S.products.forEach(function(p){if((p.folder_eff||p.folder||'Other')===n)c++;});h+='<div class="card"><div class="prow"><div class="pinfo"><b>'+esc(n)+'</b><span>'+c+' products</span></div><button class="mini" onclick="moveFolder('+i+',-1)">↑</button><button class="mini" onclick="moveFolder('+i+',1)">↓</button></div></div>';});return h;}
function moveFolder(i,d){var f=folderList();var j=i+d;if(j<0||j>=f.length)return;var t=f[i];f[i]=f[j];f[j]=t;api('folders-order','POST',{folders:f}).then(load);}
function moveDown(id){var order=S.products.map(function(p){return p.id;});var i=order.indexOf(id);if(i<0||i>=order.length-1)return;var t=order[i+1];order[i+1]=order[i];order[i]=t;api('order','POST',{order:order}).then(load);}
function custBox(t,hint){var c=(S.custinfo||{})[t.uid]||{};var b=null;(S.balances||[]).forEach(function(x){if(String(x.uid)===String(t.uid))b=x;});
 var nm=((c.fn||'')+' '+(c.ln||'')).trim();if(!nm&&b&&b.nm)nm=b.nm;if(!nm&&hint&&hint.nm)nm=hint.nm;
 var un0=(c.un||(b&&b.un)||'');if(!un0&&hint&&hint.un)un0=hint.un;
 var tp=0,ta=0,tsum=0;(S.topups||[]).forEach(function(x){if(String(x.uid)===String(t.uid)){tp++;if(x.status==='approved'){ta++;tsum+=x.amount_cents;}}});
 var h='<div style="margin-top:8px;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,.05);font-size:12px;line-height:1.6">';
 h+='<div>👤 <b>'+(nm?esc(nm):'name not available')+'</b>'+(un0?' · @'+esc(un0):'')+' · ID <b>'+esc(t.uid)+'</b>'+(c.lg?' · 🌐 '+esc(c.lg):'')+((S.banned||[]).indexOf(String(t.uid))>=0?' <span class="pill r">banned</span>':'')+'</div>';
 if(b)h+='<div>💰 Balance <b>'+usd(b.balance)+'</b> · 🎁 invited <b>'+b.ref_joined+'</b> joined, <b>'+b.ref_count+'</b> bought ('+usd(b.ref_earned)+' earned)</div>';
 h+='<div>💳 Top-ups: <b>'+tp+'</b> total, <b>'+ta+'</b> approved ('+usd(tsum)+')</div>';
 var o=c.orders||[];h+='<div>🛒 Orders: <b>'+(c.n_orders||0)+'</b>'+(c.n_orders?' · spent <b>'+usd(c.spent||0)+'</b>':'')+(o.length?' · last: '+o.map(function(x){return esc(x.name)+' ('+(x.refs?x.refs+' refs':usd(x.price))+')';}).join(', '):'')+'</div>';
 if(c.referred_by)h+='<div>🔗 Joined with the invite link of user <b>'+esc(c.referred_by)+'</b></div>';
 if(c.first)h+='<div>🕐 First seen '+when(c.first)+'</div>';
 var isB=(S.banned||[]).indexOf(String(t.uid))>=0;
 h+='<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap"><button class="mini" data-u="'+esc(String(t.uid))+'" onclick="cEdit(this.getAttribute(&quot;data-u&quot;))">✏️ Edit</button>'+(isB?'<button class="mini ok" data-u="'+esc(String(t.uid))+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),false)">✅ Unban</button>':'<button class="mini danger" data-u="'+esc(String(t.uid))+'" onclick="ban(this.getAttribute(&quot;data-u&quot;),true)">🚫 Ban</button>')+'<button class="mini danger" data-u="'+esc(String(t.uid))+'" onclick="cDel(this.getAttribute(&quot;data-u&quot;))">🗑 Delete</button></div>';
 return h+'</div>';}
function delTopup(tid){if(!confirm('Delete this pending top-up request? Balances are not changed.'))return;api('topup-delete','POST',{tid:tid}).then(function(d){if(d.ok)load();else alert('Could not delete (already handled?)');});}
function moveUp(id){
 var order=S.products.map(function(p){return p.id;});
 var i=order.indexOf(id);if(i<=0)return;
 var t=order[i-1];order[i-1]=order[i];order[i]=t;
 api('order','POST',{order:order}).then(load);
}
function renderOrders(){
 var h='';
 S.orders.forEach(function(o){
  h+='<div class="card"><div class="pinfo"><b>'+esc(o.name)+'</b><span>'+(o.refs?'🎁 '+o.refs+' referrals':usd(o.price))+' · '+esc(o.buyer_name||'')+' '+esc(o.buyer_username||'')+' · #'+o.oid+(o.status==='pending'?'<span class="pill p">pending</span>':'<span class="pill d">delivered</span>')+'</span></div>'+(o.uid?custBox({uid:o.uid},{nm:o.buyer_name,un:String(o.buyer_username||'').replace('@','')}):'')+
  (o.status==='pending'?'<div style="margin-top:8px"><button class="mini ok" onclick="deliver(\\''+o.oid+'\\')">✅ Mark as delivered</button></div>':'')+'</div>';
 });
 document.getElementById('sec-orders').innerHTML='<h3>Manual orders</h3>'+(h||'<div class="card">No manual orders yet.</div>');
}
function deliver(oid){api('deliver','POST',{oid:oid}).then(function(d){if(d.ok)load();});}
function renderTopups(){
 var h='';
 var aa=S.aa||{on:true,max_cents:499,delay_sec:60};
 h+='<div class="card"><div class="pinfo"><b>\u26a1 Auto-approve: '+(aa.on?'<span class="pill d">ON</span>':'<span class="pill r">OFF</span>')+'</b><span>Small top-ups approve themselves after the delay. Everything else waits for you.</span></div>'+
 '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">'+
 '<button class="mini '+(aa.on?'danger':'ok')+'" onclick="aaSet({on:'+(!aa.on)+'})">'+(aa.on?'Tap to switch OFF':'Tap to switch ON')+'</button>'+
 '<span class="sm">max $</span><input id="aaMax" type="number" step="0.01" min="0" style="width:74px" value="'+((aa.max_cents||0)/100)+'">'+
 '<span class="sm">after</span><input id="aaDelay" type="number" step="1" min="10" style="width:64px" value="'+(aa.delay_sec||60)+'"><span class="sm">sec</span>'+
 '<button class="mini ok" onclick="aaSave()">Save</button></div>'+
 '<div class="sm" style="margin-top:6px">'+(aa.on?('ON: requests of '+usd(aa.max_cents)+' or less auto-approve about '+(aa.delay_sec||60)+' sec after submission, only if the top-up plus the buyer balance stays within the limit. Only requests submitted after you switched ON count; older pending ones still wait for you.'):'OFF: every top-up request waits for your manual approval.')+'</div></div>';
 S.topups.forEach(function(t){
  h+='<div class="card"><div class="pinfo"><b>'+usd(t.amount_cents)+(t.nl?' · '+esc(t.nl):'')+' — buyer '+esc(t.uid)+'</b><span>ref: '+esc(t.ref)+' · #'+t.tid+' · '+when(t.ts)+
  (t.status==='pending'?'<span class="pill p">pending</span>':(t.status==='approved'?'<span class="pill d">approved</span>':'<span class="pill r">rejected</span>'))+'</span></div>'+custBox(t)+
  (t.status==='pending'?'<div style="margin-top:8px"><button class="mini ok" onclick="topup(\\''+t.tid+'\\',\\'approve\\')">✅ Approve</button> '+(t.fbn>0?'<button class="mini ok" onclick="topup(\\''+t.tid+'\\',\\'approve2\\')">✅ Approve ×2 (+$'+(t.fbn/100).toFixed(2)+')</button> ':'')+'<button class="mini danger" onclick="topup(\\''+t.tid+'\\',\\'reject\\')">❌ Reject</button> <button class="mini" onclick="delTopup(\\''+t.tid+'\\')">🗑 Delete</button></div>':'')+'</div>';
 });
 document.getElementById('sec-topups').innerHTML='<h3>Top-up requests</h3>'+(h||'<div class="card">No top-up requests yet.</div>');
}
function topup(tid,action){api('topup','POST',{tid:tid,action:action}).then(function(d){if(d.ok)load();});}
function aaSet(o){api('autoapprove','POST',o).then(function(d){if(d.ok)load();});}
function aaSave(){var m=Math.round((parseFloat(document.getElementById('aaMax').value)||0)*100);var d=parseInt(document.getElementById('aaDelay').value,10)||60;aaSet({max_cents:m,delay_sec:d});}
var UF='new';
function setUF(f){UF=f;renderUsers();}
function renderUsers(){
 var banned={};(S.banned||[]).forEach(function(u){banned[u]=1;});
 var h='';
 var list=S.balances.slice();
 if(UF==='bal')list=list.filter(function(u){return u.balance>0;});
 if(UF==='nobal')list=list.filter(function(u){return !(u.balance>0);});
 if(UF==='ref')list.sort(function(a,b){return (b.ref_count||0)-(a.ref_count||0)||(b.ref_earned||0)-(a.ref_earned||0);});
 if(UF==='new')list.sort(function(a,b){var o=(S.uord||{});var oa=o[a.uid];var ob=o[b.uid];if(oa===undefined)oa=-1;if(ob===undefined)ob=-1;return ob-oa;});
 var bar='<div style="display:flex;gap:8px;overflow-x:auto;margin:6px 0 10px">'+[['new','Newest joined'],['all','All'],['bal','With balance'],['nobal','No balance'],['ref','Top referrers']].map(function(c){return '<button class="chip'+(UF===c[0]?' on':'')+'" onclick="setUF(\\''+c[0]+'\\')">'+c[1]+'</button>';}).join('')+'</div>';
 var rank=0;
 list.forEach(function(u){
  rank++;
  var isB=banned[u.uid];var cj=((S.custinfo||{})[u.uid]||{}).first||0;var clg=u.lg||((S.custinfo||{})[u.uid]||{}).lg||'';
  h+='<div class="card'+(isB?' off':'')+'"><div class="prow"><div class="pinfo"><b>'+(UF==='ref'?'#'+rank+' · ':'')+esc(u.uid)+(UF==='new'&&cj?' <span style="font-weight:400;opacity:.7">· joined '+when(cj)+'</span>':'')+(isB?'<span class="pill r">banned</span>':'')+'</b><span>balance <b style="color:'+(u.balance>0?'#15803d':'#b91c1c')+'">'+usd(u.balance)+'</b>'+(clg?' · 🌐 '+esc(clg):'')+' · referrals: '+(u.ref_joined||0)+' joined, '+(u.ref_count||0)+' purchased ('+usd(u.ref_earned||0)+')</span></div>'+
  '<button class="mini acc" onclick="credit(\\''+u.uid+'\\')">💰 Credit</button>'+
  '<button class="mini '+(isB?'ok':'danger')+'" onclick="ban(\\''+u.uid+'\\','+(!isB)+')">'+(isB?'Unban':'Ban')+'</button>'+
  '<button class="mini" data-u="'+u.uid+'" onclick="cEdit(this.getAttribute(&quot;data-u&quot;))">✏️</button><button class="mini danger" data-u="'+u.uid+'" onclick="cDel(this.getAttribute(&quot;data-u&quot;))">🗑</button></div></div>';
 });
 document.getElementById('sec-users').innerHTML='<h3>Buyers ('+list.length+(UF==='all'?'':' of '+S.balances.length)+')</h3>'+bar+(h||'<div class="card">No buyers in this view.</div>');
}
function credit(uid){
 var v=prompt('Amount in USD to ADD to '+uid+' (negative to subtract):','10');
 if(v===null)return;
 var cents=Math.round(parseFloat(v)*100);
 if(!cents)return;
 api('balance','POST',{uid:uid,amount_cents:cents,mode:'add'}).then(function(d){if(d.ok)load();});
}
function ban(uid,on){var w=false;if(on){if(!confirm('Ban '+uid+'?'))return;w=confirm('Also delete their chat with the bot?\\n(Only messages from the last 48 hours can be deleted.)\\n\\nOK = ban and delete chat\\nCancel = ban only');}api('ban','POST',{uid:uid,banned:on,wipe:w}).then(function(d){if(d.ok){if(w)alert(d.wiped&&d.wiped.ok?'Banned. Chat cleanup done (last 48 hours).':'Banned. Chat cleanup failed: '+((d.wiped&&d.wiped.reason)||'unknown'));load();}});}
function sRefresh(){try{var o=document.getElementById('sov');if(o&&!o.hidden&&window.sRun)window.sRun();}catch(e){}}
function cEdit(uid){
 uid=String(uid);
 var c=(S.custinfo||{})[uid]||{};var b=null;(S.balances||[]).forEach(function(x){if(String(x.uid)===uid)b=x;});
 var v=prompt('Balance for '+uid+' (current '+usd(b?b.balance:0)+').\\nType a NEW balance (e.g. 12.50), or an adjustment with sign (e.g. +5 or -2.5).\\nThe customer is NOT notified.\\nCancel = keep the balance.','');
 if(v!==null&&v.trim()){
  v=v.trim();var cents=Math.round(parseFloat(v)*100);
  if(isNaN(cents)){alert('Not a number. Balance unchanged.');}
  else{var mode=(v.charAt(0)==='+'||v.charAt(0)==='-')?'add':'set';
   api('balance','POST',{uid:uid,amount_cents:cents,mode:mode}).then(function(d){if(d.ok){load();setTimeout(sRefresh,1500);}else alert('Balance change failed.');});}
 }
 var nm0=((c.fn||'')+' '+(c.ln||'')).trim()||(b&&b.nm)||'';
 var un0=(c.un||(b&&b.un)||'');
 var n2=prompt('Name for '+uid+' (current: '+(nm0||'not available')+').\\nCancel = keep.','');
 var n3=prompt('@username for '+uid+' (current: '+(un0?'@'+un0:'not available')+').\\nCancel = keep.','');
 var chg={uid:uid},go=false;
 if(n2!==null&&n2.trim()!==nm0){var parts=n2.trim().split(' ');chg.fn=parts.shift()||'';chg.ln=parts.join(' ');go=true;}
 if(n3!==null&&n3.trim().replace('@','')!==un0){chg.un=n3.trim().replace('@','');go=true;}
 if(go)api('custedit','POST',chg).then(function(d){if(d.ok){load();setTimeout(sRefresh,1500);}else alert('Save failed.');});
}
function cDel(uid){
 uid=String(uid);
 if(!confirm('DELETE customer '+uid+'?\\n\\nRemoves: profile, balance, order history, referral data, their support messages and their PENDING top-ups and PENDING manual orders.\\nApproved top-ups and delivered orders are kept.\\nThe customer is NOT notified.\\n\\nThis cannot be undone.'))return;
 if(!confirm('Really delete '+uid+'? Last chance.'))return;
 api('custdel','POST',{uid:uid}).then(function(d){if(d.ok){alert('Deleted '+uid+' ('+(d.removed||0)+' records removed).');load();setTimeout(sRefresh,1500);}else alert('Delete failed: '+(d.error||''));});
}
function renderSupport(){
 var h='';
 (S.support||[]).forEach(function(m){
  h+='<div class="card"><div class="pinfo"><b>'+esc(m.name||'')+' '+esc(m.username||'')+(m.answered?'<span class="pill d">answered</span>':'<span class="pill p">new</span>')+'</b>'+
  '<span>'+esc(m.text)+'</span><br><span>id '+esc(m.uid)+' · '+when(m.ts)+'</span></div>'+custBox({uid:m.uid},{nm:m.name,un:String(m.username||'').replace('@','')})+
  '<div style="margin-top:8px"><button class="mini acc" onclick="replyTo(\\''+m.sid+'\\',\\''+m.uid+'\\')">↩️ Reply</button></div></div>';
 });
 document.getElementById('sec-support').innerHTML='<h3>Support messages</h3>'+(h||'<div class="card">No support messages yet.</div>');
}
function replyTo(sid,uid){
 var v=prompt('Reply to '+uid+':');
 if(!v)return;
 api('reply','POST',{uid:uid,sid:sid,text:v}).then(function(d){if(d.ok)load();});
}
function bcTemplate2(){
 var N=String.fromCharCode(10);
 document.getElementById('btext').value=['💎✨ BATMAN STORE REOPENS SOON! ✨💎','','🎉 Free Gemini is coming!','','📦 What we are getting ready (about):','💎 Gemini Ultra: about 48 - by referral','⭐ Gemini Pro: about 70 - by referral','🔥 Gemini Plus: about 107 - by referral','','🆓 100% FREE','👥 Only through referrals: invite your friends to unlock yours','','👇 Tap the button below and start inviting! 🚀'].join(N);
 document.getElementById('binv').checked=true;document.getElementById('bstart').checked=false;
}
function bcTemplate(){
 var N=String.fromCharCode(10);
 document.getElementById('btext').value='✅ The store is back and working!'+N+N+'Restocked and ready. Tap Start to browse the new products.';
 document.getElementById('bstart').checked=true;
}
var BCBUSY=false;
function sendBroadcast(){
 if(BCBUSY)return;
 var t=document.getElementById('btext').value.trim();
 if(!t)return;
 var sb=document.getElementById('bstart').checked;var ib=!!(document.getElementById('binv')&&document.getElementById('binv').checked);
 var ban={};(S.banned||[]).forEach(function(u){ban[String(u)]=1;});
 var ids=(S.balances||[]).map(function(u){return String(u.uid);}).filter(function(u){return !ban[u];});
 if(!ids.length)return;
 if(!confirm('Send this message to ALL '+ids.length+' buyers'+(sb?' with a Start button':'')+'?'))return;
 var msg=document.getElementById('bmsg');msg.className='msg';msg.textContent='Sending…';
 BCBUSY=true;var sent=0,i=0;
 function step(){
  if(i>=ids.length){BCBUSY=false;msg.textContent='Sent to '+sent+' buyers ✅';document.getElementById('btext').value='';document.getElementById('bstart').checked=false;return;}
  var part=ids.slice(i,i+30);var last=i+30>=ids.length;
  api('broadcast','POST',{text:t,uids:part,final:last,total_sent:sent,label:'panel',start_btn:sb,invite_btn:ib}).then(function(d){
   if(d&&d.ok){sent+=d.sent;i+=30;msg.textContent='Sending… '+Math.min(i,ids.length)+' of '+ids.length;step();}
   else{BCBUSY=false;msg.className='msg err';msg.textContent='Stopped after '+sent+' of '+ids.length+'. Error.';}
  }).catch(function(){BCBUSY=false;msg.className='msg err';msg.textContent='Stopped after '+sent+' of '+ids.length+'. Error.';});
 }
 step();
}
function renderWd(){
 var w=(S.wds||[]);
 var h='<div class="card"><b>Withdrawals</b><div class="sm" style="margin-top:6px">Approve only after you have sent the money yourself. Approving deducts the amount from the buyer balance right away. Rejecting leaves the balance untouched.</div></div>';
 w.forEach(function(x){
  var nm=(S.balances||[]).filter(function(b){return String(b.uid)===String(x.uid);})[0]||{};
  h+='<div class="card"><div class="pinfo"><b>'+usd(x.amount_cents)+' \u2014 buyer <code>'+esc(String(x.uid))+'</code></b><span>#'+x.id+' \u00b7 '+when(x.ts)+(x.status==='pending'?'<span class="pill p">pending</span>':(x.status==='approved'?'<span class="pill d">approved</span>':'<span class="pill r">rejected</span>'))+'</span></div>'+
   '<div class="sm" style="word-break:break-all;margin-top:4px">Address: <code>'+esc(String(x.address||''))+'</code></div>'+
   (nm.bal!==undefined?'<div class="sm">Balance now: '+usd(nm.bal)+'</div>':'')+
   (x.status==='pending'?'<div style="margin-top:8px"><button class="mini ok" onclick="wdAct('+x.id+',1)">\u2705 Approve and deduct</button> <button class="mini danger" onclick="wdAct('+x.id+',0)">\u274c Reject</button></div>':'')+'</div>';
 });
 document.getElementById('sec-wd').innerHTML='<h3>Withdrawal requests</h3>'+(h||'<div class="card">No withdrawal requests yet.</div>');
}
function wdAct(id,ok){if(!confirm((ok?'APPROVE':'REJECT')+' withdrawal #'+id+(ok?'? The balance is deducted now.':'')))return;api('wd','POST',{id:id,action:ok?'approve':'reject'}).then(function(d){if(d.ok)load();else alert(d.error||'Could not handle it');});}
function renderLogs(){
 var h='';
 (S.logs||[]).forEach(function(l){h+='<div class="logline">'+when(l.ts)+' — <b>'+esc(l.text)+'</b></div>';});
 document.getElementById('sec-logs').innerHTML='<h3>Recent activity</h3><div class="card">'+(h||'No activity yet.')+'</div>';
}
function renderSettings(){
 var c=S.config||{};
 document.getElementById('sec-settings').innerHTML='<div class="card"><b style="font-size:14px">⚙️ Store settings</b>'+
 '<label>Binance Pay ID (where buyers send USDT)</label><input id="s-binance" value="'+esc(c.binance_id||'')+'">'+
 '<label>USDT BEP20 address (Trust Wallet, 0x... 42 characters). Empty = BEP20 hidden from customers</label><input id="s-bep20" value="'+esc(c.bep20_address||'')+'" placeholder="0x...">'+
 '<label>USDT Solana address. Empty = Solana hidden from customers</label><input id="s-solana" value="'+esc(c.solana_address||'')+'" placeholder="Solana address">'+
'<label>ETH (Ethereum) address. Empty = ETH hidden from customers</label><input id="s-eth" value="'+esc(c.eth_address||'')+'" placeholder="0x...">'+
'<label>TRX (Tron) address. Empty = TRX hidden from customers</label><input id="s-trx" value="'+esc(c.trx_address||'')+'" placeholder="T...">'+
 '<label>BTC address (Bitcoin network). Empty = BTC hidden from customers</label><input id="s-btc" value="'+esc(c.btc_address||'')+'" placeholder="bc1...">'+
 '<label>Minimum top-up amount in USDT (empty = default 2.5). Customers typing less get the minimum message</label><input id="s-mintopup" inputmode="decimal" value="'+esc(c.min_topup||'')+'" placeholder="2.5">'+
 '<label>Welcome message (shown on /start — empty = default). HTML tags like &lt;b&gt; allowed</label><textarea id="s-welcome">'+esc(c.welcome||'')+'</textarea>'+
 '<button class="big" onclick="saveSettings()">💾 Save settings</button>'+
 '<div class="msg" id="smsg"></div></div>'+
 '<div class="card"><b style="font-size:14px">🔑 Change recovery password</b>'+
 '<div style="font-size:12px;color:#6b7280;margin-top:2px">Used only to get an admin-claim code from the bot (/claimcode) if you lose or move the admin account.</div>'+
 '<label>Current password</label><input id="pwc" type="password" autocomplete="current-password">'+
 '<label>New password</label><input id="pwn" type="password" autocomplete="new-password">'+
 '<button class="big" onclick="changePw()">Change recovery password</button>'+
 '<div class="msg" id="pwch"></div></div>';
}
function saveSettings(){
 var msg=document.getElementById('smsg');msg.className='msg';msg.textContent='Saving…';
 api('settings','POST',{bep20_address:document.getElementById('s-bep20').value.trim(),solana_address:document.getElementById('s-solana').value.trim(),btc_address:document.getElementById('s-btc').value.trim(),eth_address:document.getElementById('s-eth').value.trim(),trx_address:document.getElementById('s-trx').value.trim(),binance_id:document.getElementById('s-binance').value.trim(),welcome:document.getElementById('s-welcome').value,min_topup:document.getElementById('s-mintopup').value.trim()})
 .then(function(d){if(d.ok){msg.textContent='Saved ✅';load();}else{msg.className='msg err';msg.textContent=(d.error==='bad_address'?'BEP20 address must be 0x + 40 hex characters.':(d.error==='bad_min_topup'?'Minimum top-up must be a number between 0.01 and 1000.':'Error.'));}});
}
load(true);
</script>
</body></html>
`;



async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}
function constEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function checkPassword(kv, env, pw) {
  const stored = (await kv.get("pwhash")) || (env && env.ADMIN_PASSWORD_HASH) || "";
  const parts = stored.split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const h = await sha256hex(parts[0] + ":" + String(pw));
  return constEq(h, parts[1]);
}


// ---------- Cloudflare usage dashboard ----------
const CF_ACCOUNT = "9dceba13bff19fc46b943455b50333e9";
const CF_LIMITS = { workers: 100000, kv_reads: 100000, kv_writes: 1000, kv_deletes: 1000, kv_lists: 1000, kv_storage: 1073741824 };
let CFC = { at: 0, data: null };
let CFN = { at: 0, orders: null, topups: null };
async function cfGraphql(token, query, vars) {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { "authorization": "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ query: query, variables: vars }) });
  const j = await r.json();
  if (j.errors && j.errors.length) throw new Error(String(j.errors[0].message || "graphql error").slice(0, 160));
  return j.data;
}
async function cfStats(kv, env, url) {
  const now = Date.now();
  const force = url.searchParams.get("force") === "1";
  if (CFC.data && (now - CFC.at < (force ? 15000 : 60000))) return jsonRes(Object.assign({}, CFC.data, { cached_age_s: Math.round((now - CFC.at) / 1000) }));
  const d = new Date(now);
  const day = d.toISOString().slice(0, 10);
  const startIso = day + "T00:00:00Z";
  const nextReset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  const out = { ok: true, now: now, day_utc: day, reset_at: nextReset, limits: CF_LIMITS,
    plan: { name: "Workers Free (no paid subscription found on this account when checked)", note: "The free plan has no monthly renewal date. Its limits reset every day at 00:00 UTC. Nothing is billed." },
    sources: { usage: "Cloudflare analytics (official numbers)", measured: "Counted by the bot itself, approximate", health: "Telegram and this worker, live", counts: "Store data (cached)" } };
  // 1) Cloudflare analytics
  let usage = null, gqlErr = "";
  if (!env.CF_TOKEN) gqlErr = "Analytics token is not set on the worker";
  else {
    try {
      const q = "query($a:String!,$d:Date!,$s:Time!){viewer{accounts(filter:{accountTag:$a}){" +
        "k:kvOperationsAdaptiveGroups(limit:20,filter:{date:$d}){sum{requests} dimensions{actionType}}" +
        "kh:kvOperationsAdaptiveGroups(limit:200,orderBy:[datetimeHour_ASC],filter:{datetime_geq:$s}){sum{requests} dimensions{actionType datetimeHour}}" +
        "s:kvStorageAdaptiveGroups(limit:20,filter:{date:$d}){max{byteCount keyCount}}" +
        "w:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$s}){sum{requests errors subrequests} dimensions{scriptName eventType status}}" +
        "c:workersInvocationsAdaptive(limit:1,orderBy:[datetimeMinute_DESC],filter:{datetime_geq:$s,scriptName:\"batman-store\",eventType:\"cron\"}){dimensions{datetimeMinute}}" +
        "}}}";
      const data = await cfGraphql(env.CF_TOKEN, q, { a: CF_ACCOUNT, d: day, s: startIso });
      const a = data.viewer.accounts[0] || {};
      const ops = { read: 0, write: 0, delete: 0, list: 0 };
      (a.k || []).forEach(function (r) { ops[r.dimensions.actionType] = (ops[r.dimensions.actionType] || 0) + r.sum.requests; });
      let bytes = 0, keys = 0; (a.s || []).forEach(function (r) { bytes += r.max.byteCount || 0; keys += r.max.keyCount || 0; });
      let wreq = 0, werr = 0; const wb = {};
      (a.w || []).forEach(function (r) { wreq += r.sum.requests; werr += r.sum.errors; const k = r.dimensions.scriptName + "|" + r.dimensions.eventType; wb[k] = (wb[k] || 0) + r.sum.requests; });
      usage = { workers: wreq, workers_errors: werr, kv_reads: ops.read || 0, kv_writes: ops.write || 0, kv_deletes: ops.delete || 0, kv_lists: ops.list || 0, kv_storage: bytes, kv_keys: keys };
      out.workers_breakdown = Object.keys(wb).map(function (k) { return { script: k.split("|")[0], event: k.split("|")[1], n: wb[k] }; }).sort(function (x, y) { return y.n - x.n; });
      const hr = {}; (a.kh || []).forEach(function (r) { if (r.dimensions.actionType === "read") hr[r.dimensions.datetimeHour] = (hr[r.dimensions.datetimeHour] || 0) + r.sum.requests; });
      out.hourly_reads = Object.keys(hr).sort().map(function (h) { return { h: h.slice(11, 13), n: hr[h] }; });
      out.cron_last = a.c && a.c[0] ? a.c[0].dimensions.datetimeMinute : null;
    } catch (e) { gqlErr = String(e && e.message || e); }
  }
  out.usage = usage; out.analytics_error = gqlErr;
  // 2) Health
  const h = { webhook: null };
  try {
    const r = await fetch(API + "/getWebhookInfo"); const j = await r.json(); const w = j.result || {};
    let host = ""; try { host = new URL(w.url).host; } catch (e) { }
    h.webhook = { set: !!w.url, points_here: host === url.host, pending: w.pending_update_count || 0, last_error: w.last_error_message || "", last_error_age_s: w.last_error_date ? Math.max(0, Math.round(now / 1000 - w.last_error_date)) : null };
  } catch (e) { h.webhook = { error: "Telegram not reachable" }; }
  out.health = h;
  // 3) Store counts and catalog cache (a few cached reads)
  try {
    const prods = await jget(kv, "prods", []);
    const users = await getUsers(kv);
    const logs = await jget(kv, "logs", []);
    const snap = await kv.get("catcache", "json");
    const sales = parseInt((await kv.get("sales")) || "0", 10);
    const sup = parseInt((await kv.get("supportcount")) || "0", 10);
    if (now - CFN.at > 1800000) {
      try { CFN.orders = (await kv.list({ prefix: "manual:", limit: 1000 })).keys.length; CFN.topups = (await kv.list({ prefix: "topup:", limit: 1000 })).keys.length; } catch (e) { }
      CFN.at = now;
    }
    let ageS = null; if (snap && snap.v) { const t = parseInt(snap.v, 36); if (t) ageS = Math.round((now - t) / 1000); }
    out.counts = { products: prods.length, users: users.length, instant_sales: sales, manual_orders: CFN.orders, topup_requests: CFN.topups, support_messages: sup, log_entries: logs.length };
    out.catalog_cache = { present: !!(snap && snap.list), products: snap && snap.list ? snap.list.length : 0, age_s: ageS };
  } catch (e) { out.counts = null; }
  // 4) Measured by the bot (this worker instance only)
  const rows = Object.keys(MEAS.n).map(function (k) { const p = k.split("|"); return { src: p[0], kind: p[1], key: p[2], n: MEAS.n[k] }; }).sort(function (a, b) { return b.n - a.n; });
  const tot = { read: 0, write: 0, delete: 0, list: 0 }; rows.forEach(function (r) { tot[r.kind] = (tot[r.kind] || 0) + r.n; });
  const bySrc = {}; rows.forEach(function (r) { if (r.kind === "read") bySrc[r.src] = (bySrc[r.src] || 0) + r.n; });
  out.measured = { since: MEAS.since, totals: tot, reads_by_source: Object.keys(bySrc).map(function (k) { return { src: k, n: bySrc[k] }; }).sort(function (a, b) { return b.n - a.n; }), top: rows.slice(0, 12) };
  out.cost_hints = [
    "Every KV read, write, delete and list counts once. You get 100 times more reads than writes per day (100,000 vs 1,000).",
    "Instant purchase: about 6 writes. Manual order: about 5 writes. Top-up request: about 3 writes. Each new user: 1 to 2 writes.",
    "Each product edit or stock change: 1 to 3 writes, and the catalog cache is rebuilt after it (1 delete, then reads).",
    "The admin panel and the Android app read the whole catalog on each refresh (about 2 reads per product), so frequent refreshing uses reads.",
    "A broadcast costs about 1 read and 1 write per batch of buyers, not per buyer.",
    "If a limit is reached, that type of KV operation fails until 00:00 UTC and the bot can stop working. Keep writes under 1,000."
  ];
  CFC = { at: now, data: out };
  return jsonRes(out);
}
let SC = { at: 0, ver: "", obj: null };
let PCACHE = {};
function cacheState(ver, obj) { SC = { at: Date.now(), ver: ver, obj: obj }; return jsonRes(obj); }
// Delete the bot/user chat history: find the newest message id with a silent probe, then delete the id range below it.
async function wipeChat(chatId) {
  const probe = await tg("sendMessage", { chat_id: chatId, text: ".", disable_notification: true });
  if (!probe || !probe.ok) return { ok: false, reason: String(probe && probe.description || "bot cannot reach this user").slice(0, 120) };
  const top = probe.result.message_id; let okc = 0, tried = 0, errd = "";
  const range = function (hi) { const ids = []; for (let m = hi; m > Math.max(0, hi - 100); m--) ids.push(m); return ids; };
  // newest 100 ids first and alone (the probe and the latest messages), then older ranges in small parallel groups
  const del = async function (hi) { const r = await tg("deleteMessages", { chat_id: chatId, message_ids: range(hi) }); tried++; if (r && r.ok) okc++; else if (!errd) errd = String(r && r.description || "error").slice(0, 80); return r; };
  const gone = async function (id) { const e = await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: id }); return !!(e && !e.ok && /not found/i.test(String(e.description || ""))); };
  let verified = false, attempts = 0;
  while (attempts < 4 && !verified) {
    attempts++;
    await del(top);
    verified = await gone(top);
  }
  for (let g = 0; g < 8 && top - (g * 3 + 1) * 100 >= 1; g++) {
    const jobs = [];
    for (let j = 1; j <= 3; j++) { const hi = top - (g * 3 + j) * 100; if (hi < 1) break; jobs.push(del(hi)); }
    if (!jobs.length) break;
    await Promise.all(jobs);
  }
  verified = verified && await gone(top);
  return { ok: verified, verified: verified, attempts: attempts, calls_ok: okc, calls: tried, scanned_ids: Math.min(top, 2500), reason: verified ? "" : (errd || "Telegram did not confirm the deletion"), top: top };
}
async function decideRef(kv, kid, accept) {
    const rec = await jget(kv, "ref:referred:" + kid, null);
    if (!rec || rec.rstatus !== "pending") return null;
    rec.rstatus = accept ? "accepted" : "rejected";
    await kv.put("ref:referred:" + kid, JSON.stringify(rec));
    if (accept) {
      const cur = parseInt((await kv.get("ref:ok:" + rec.referrer)) || "0", 10) + 1;
      await kv.put("ref:ok:" + rec.referrer, String(cur));
      try {
        const np0 = parseInt((await kv.get("ref:np:" + rec.referrer)) || "0", 10);
        if (np0 > 0) await kv.put("ref:np:" + rec.referrer, String(np0 - 1));
        const ej = await effJoined(kv, rec.referrer);
        if ((await gateCfg(kv)).refOn && ej === (await gateCfg(kv)).friends && !(await kv.get("ref:unlock:" + rec.referrer))) {
          await kv.put("ref:unlock:" + rec.referrer, "1");
          await send(rec.referrer, tx("ref.unlocked"), { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) });
        }
      } catch (e) { }
      await logEvent(kv, "Referral " + kid + " accepted for " + rec.referrer + " (approved now " + cur + ")");
      try { const ra = await refAvail(kv, rec.referrer); await send(rec.referrer, tx("ref.accepted", { ok: ra.ok, avail: ra.avail })); } catch (e) { }
    } else {
      await logEvent(kv, "Referral " + kid + " rejected for " + rec.referrer);
    }
    return { referrer: rec.referrer, ok_count: parseInt((await kv.get("ref:ok:" + rec.referrer)) || "0", 10) };
}

// ---------- Store wallets (read-only public chain data; history scanning runs in the admin's own browser) ----------
const WALLET_ADDR = "0x6cd68D3E6D6Aa5b0da9fcE7F7878a7064Df4C364";
const SOL_ADDR = "5e4A29cTFjKsxBCB5Z3RJj7bkjZ2GQJ2ibwKgcwvD8Lz";
const BTC_ADDR = "bc1qzh9p362fkvwkkwn06gxvy6jcpl7kx76wc9z8k3";
const ETH_ADDR = "0x6cd68D3E6D6Aa5b0da9fcE7F7878a7064Df4C364";
const TRX_ADDR = "TKsBNwkFNc9oPjQtiqVm2WU1cvkX8vSdx6";
async function solRateText(kv) {
  const c = await jget(kv, "sol:rate", null);
  if (c && Date.now() - c.at < 600000) return c.txt;
  let p = null;
  try { const r2 = await fetch("https://api.coinbase.com/v2/prices/SOL-USD/spot", { signal: AbortSignal.timeout(5000) }); const j2 = await r2.json(); p = j2 && j2.data && j2.data.amount ? Number(j2.data.amount) : null; } catch (e) { }
  if (!p) { try { const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", { headers: { "user-agent": "GeminiStore/1.0 (admin panel price check)", "accept": "application/json" }, signal: AbortSignal.timeout(5000) }); const j = await r.json(); p = j && j.solana && j.solana.usd ? Number(j.solana.usd) : null; } catch (e) { } }
  const txt = p ? ("1 SOL = about $" + Number(p).toFixed(2)) : "check the current SOL/USD rate in your wallet first";
  if (p) await kv.put("sol:rate", JSON.stringify({ at: Date.now(), txt: txt }));
  return txt;
}
async function btcRateText(kv) {
  const c = await jget(kv, "btc:rate", null);
  if (c && Date.now() - c.at < 600000) return c.txt;
  let p = null;
  try { const r2 = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", { signal: AbortSignal.timeout(5000) }); const j2 = await r2.json(); p = j2 && j2.data && j2.data.amount ? Number(j2.data.amount) : null; } catch (e) { }
  if (!p) { try { const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", { headers: { "user-agent": "GeminiStore/1.0 (admin panel price check)", "accept": "application/json" }, signal: AbortSignal.timeout(5000) }); const j = await r.json(); p = j && j.bitcoin && j.bitcoin.usd ? Number(j.bitcoin.usd) : null; } catch (e) { } }
  const txt = p ? ("1 BTC = about $" + Math.round(p).toLocaleString("en-US")) : "check the current BTC/USD rate in your wallet first";
  if (p) await kv.put("btc:rate", JSON.stringify({ at: Date.now(), txt: txt }));
  return txt;
}
async function ethRateText(kv) {
  const c = await jget(kv, "eth:rate", null);
  if (c && Date.now() - c.at < 600000) return c.txt;
  let p = null;
  try { const r2 = await fetch("https://api.coinbase.com/v2/prices/ETH-USD/spot", { signal: AbortSignal.timeout(5000) }); const j2 = await r2.json(); p = j2 && j2.data && j2.data.amount ? Number(j2.data.amount) : null; } catch (e) { }
  if (!p) { try { const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd", { headers: { "user-agent": "GeminiStore/1.0 (admin panel price check)", "accept": "application/json" }, signal: AbortSignal.timeout(5000) }); const j = await r.json(); p = j && j.ethereum && j.ethereum.usd ? Number(j.ethereum.usd) : null; } catch (e) { } }
  const txt = p ? ("1 ETH = about $" + Math.round(p).toLocaleString("en-US")) : "check the current ETH/USD rate in your wallet first";
  if (p) await kv.put("eth:rate", JSON.stringify({ at: Date.now(), txt: txt }));
  return txt;
}
async function trxRateText(kv) {
  const c = await jget(kv, "trx:rate", null);
  if (c && Date.now() - c.at < 600000) return c.txt;
  let p = null;
  try { const r2 = await fetch("https://api.coinbase.com/v2/prices/TRX-USD/spot", { signal: AbortSignal.timeout(5000) }); const j2 = await r2.json(); p = j2 && j2.data && j2.data.amount ? Number(j2.data.amount) : null; } catch (e) { }
  if (!p) { try { const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=tron&vs_currencies=usd", { headers: { "user-agent": "GeminiStore/1.0 (admin panel price check)", "accept": "application/json" }, signal: AbortSignal.timeout(5000) }); const j = await r.json(); p = j && j.tron && j.tron.usd ? Number(j.tron.usd) : null; } catch (e) { } }
  const txt = p ? ("1 TRX = about $" + (Math.round(p * 1000) / 1000).toLocaleString("en-US")) : "check the current TRX/USD rate in your wallet first";
  if (p) await kv.put("trx:rate", JSON.stringify({ at: Date.now(), txt: txt }));
  return txt;
}
async function walletGet(kv) {
  const bscState = await jget(kv, "wallet:state", { scan: 0 });
  const bscTxs = await jget(kv, "wallet:txs", []);
  const bscBal = await jget(kv, "wallet:bal", null);
  const solState = await jget(kv, "wallet:sol:state", { sig: "", done: false });
  const solTxs = await jget(kv, "wallet:sol:txs", []);
  const solBal = await jget(kv, "wallet:sol:bal", null);
  const btcState = await jget(kv, "wallet:btc:state", { sig: "", done: false });
  const btcTxs = await jget(kv, "wallet:btc:txs", []);
  const btcBal = await jget(kv, "wallet:btc:bal", null);
  const ethState = await jget(kv, "wallet:eth:state", { sig: "", done: false });
  const ethTxs = await jget(kv, "wallet:eth:txs", []);
  const ethBal = await jget(kv, "wallet:eth:bal", null);
  const trxState = await jget(kv, "wallet:trx:state", { sig: "", done: false });
  const trxTxs = await jget(kv, "wallet:trx:txs", []);
  const trxBal = await jget(kv, "wallet:trx:bal", null);
  return { ok: true, at: Date.now(), addr_bsc: WALLET_ADDR, addr_sol: SOL_ADDR, addr_btc: BTC_ADDR, addr_eth: ETH_ADDR, addr_trx: TRX_ADDR,
    bsc: { balance: bscBal ? bscBal.amount : null, scan: bscState.scan || 0, txs: bscTxs.slice(0, 50), total_txs: bscTxs.length },
    sol: { balance: solBal ? solBal.amount : null, sig: solState.sig || "", done: !!solState.done, txs: solTxs.slice(0, 50), total_txs: solTxs.length },
    btc: { balance: btcBal ? btcBal.amount : null, done: !!btcState.done, txs: btcTxs.slice(0, 50), total_txs: btcTxs.length },
    eth: { balance: ethBal ? ethBal.amount : null, done: !!ethState.done, txs: ethTxs.slice(0, 50), total_txs: ethTxs.length },
    trx: { balance: trxBal ? trxBal.amount : null, done: !!trxState.done, txs: trxTxs.slice(0, 50), total_txs: trxTxs.length } };
}
async function walletPost(kv, body) {
  const chain = String(body.chain || "");
  if (chain !== "bsc" && chain !== "sol" && chain !== "btc" && chain !== "eth" && chain !== "trx") return jsonRes({ ok: false, error: "bad_chain" }, 400);
  const kState = chain === "bsc" ? "wallet:state" : "wallet:" + chain + ":state";
  const kTxs = chain === "bsc" ? "wallet:txs" : "wallet:" + chain + ":txs";
  const kBal = chain === "bsc" ? "wallet:bal" : "wallet:" + chain + ":bal";
  const state = await jget(kv, kState, chain === "bsc" ? { scan: 0 } : { sig: "", done: false });
  const txs = await jget(kv, kTxs, []);
  if (typeof body.balance === "string" && /^[0-9]+(\.[0-9]{0,9})?$/.test(body.balance)) await kv.put(kBal, JSON.stringify({ amount: body.balance, at: Date.now() }));
  const seen = {}; for (const t of txs) seen[t.tx + ":" + t.li] = 1;
  let added = 0;
  if (Array.isArray(body.txs)) {
    for (const t of body.txs.slice(0, 200)) {
      if (!t || typeof t.tx !== "string" || t.tx.length < 20 || t.tx.length > 100) continue;
      const key = t.tx + ":" + (t.li | 0);
      if (seen[key]) continue;
      seen[key] = 1;
      txs.push({ tx: t.tx, li: t.li | 0, from: String(t.from || "").slice(0, 60), amount: String(t.amount || "0").slice(0, 40), usd: String(t.usd || "").slice(0, 20), blk: t.blk | 0, ts: Math.round(Math.min(Math.max(Number(t.ts) || 0, 0), 9000000000000)) });
      added++;
    }
  }
  if (chain === "bsc") { const sn = body.scan | 0; if (sn > 0 && sn < 1000000000 && (body.scan_reset === true || sn > (state.scan || 0))) state.scan = sn; }
  else { if (typeof body.sig === "string" && body.sig.length > 10) state.sig = body.sig; if (body.done === true) state.done = true; }
  txs.sort((a, b) => (b.ts - a.ts) || (b.blk - a.blk) || (b.li - a.li));
  while (txs.length > 500) txs.shift();
  await kv.put(kTxs, JSON.stringify(txs));
  await kv.put(kState, JSON.stringify(state));
  const r = await walletGet(kv); r.added = added;
  return jsonRes(r);
}

async function handleAdmin(request, env, url) {
  const kv = env.STORE_KV;
  if (url.pathname === "/admin/old") {
    return new Response(ADMIN_HTML_OLD, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (url.pathname === "/admin" || url.pathname === "/admin/") {
    return new Response(ADMIN_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  const path0 = url.pathname;
  // Admin API: Telegram initData from the bot's /panel button ONLY. No password or cookie login.
  // App login: accepts APP_PASSCODE env / cfg.app_pass (hashed) OR one-time /applogin code (30 days session).
  if (url.pathname === "/admin/api/applogin" && request.method === "POST") {
    let b0; try { b0 = await request.json(); } catch (e) { b0 = {}; }
    const code0 = String((b0 && b0.code) || "").trim().toLowerCase();
    const rec0 = await jget(kv, "apfail", { fails: 0, lock_until: 0 });
    if (rec0.lock_until && Date.now() < rec0.lock_until) return jsonRes({ ok: false, error: "locked" }, 429);
    const cfg0 = await getConfig(kv);
    const envPass = String((typeof process !== "undefined" && process.env && process.env.APP_PASSCODE) || "").trim().toLowerCase();
    const cfgPass = String((cfg0 && cfg0.app_pass) || "").trim().toLowerCase();
    const expectedHash = envPass ? await sha256hex(envPass) : (cfgPass ? await sha256hex(cfgPass) : "2ab5f3e7b2fc07fd3ea3be3f295446ecfb90ab9e1f920cdf62124a1736f215b6");
    const stored0 = await kv.get("applogin");
    const adm0 = await getAdmin(kv);
    const codeHash = code0 ? await sha256hex(code0) : "";
    const matchFixed = !!(codeHash && expectedHash && constEq(codeHash, expectedHash));
    const matchTemp = !!(codeHash && stored0 && constEq(codeHash, stored0));
    if (!adm0 || (!matchFixed && !matchTemp)) {
      rec0.fails = (rec0.fails || 0) + 1;
      const lockedNow = rec0.fails >= 5;
      if (lockedNow) { rec0.fails = 0; rec0.lock_until = Date.now() + 15 * 60000; }
      await kv.put("apfail", JSON.stringify(rec0));
      if (adm0 && (lockedNow || rec0.fails === 3)) {
        const ip0 = request.headers.get("x-forwarded-for") || "unknown";
        try { await sendAdmins(kv, "🚨 <b>Security Alert (" + esc(STORE_NAME) + ")</b>\nFailed admin app login attempt" + (lockedNow ? " (LOCKED 15 min)" : " (#3)") + "\nIP: <code>" + esc(String(ip0).slice(0, 60)) + "</code>"); } catch (e) { }
      }
      return jsonRes({ ok: false, error: "bad_code" }, 401);
    }
    if (matchTemp) await kv.delete("applogin");
    await kv.put("apfail", JSON.stringify({ fails: 0, lock_until: 0 }));
    const tb = new Uint8Array(32); crypto.getRandomValues(tb);
    const tok = [...tb].map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
    await kv.put("apptok:" + (await sha256hex(tok)), JSON.stringify({ admin: String(adm0), exp: Date.now() + 30 * 86400000 }), { expirationTtl: 30 * 86400 });
    await logEvent(kv, "App signed in (new session)");
    try {
      const ip1 = request.headers.get("x-forwarded-for") || "unknown";
      await sendAdmins(kv, "🔐 <b>New Admin Login (" + esc(STORE_NAME) + ")</b>\nIP: <code>" + esc(String(ip1).slice(0, 60)) + "</code>\nIf this wasn't you, send /applogout immediately!");
    } catch (e) { }
    return jsonRes({ ok: true, token: tok });
  }
  let authed = false;
  const adminId = await getAdmin(kv);
  const u = await tgInitUser(request);
  if (u && u.id && adminId && String(u.id) !== String(adminId)) { try { await kv.put("dbg:authfail", "not-admin:" + String(u.id) + "@" + Date.now()); } catch (e) {} }
  if (u && u.id && adminId && String(u.id) === String(adminId)) { authed = true; try { await kv.put("dbg:authok", "initdata-admin@" + Date.now()); } catch (e) {} }
  if (!authed) {
    const at = (request.headers.get("x-app-token") || "").trim();
    if (at && /^[0-9a-f]{64}$/.test(at) && adminId) {
      const rec1 = await jget(kv, "apptok:" + (await sha256hex(at)), null);
      if (rec1 && rec1.exp > Date.now() && String(rec1.admin) === String(adminId)) authed = true;
    }
  }
  if (!authed) return jsonRes({ ok: false, error: "auth" }, 401);
  const path = url.pathname;
  if (path === "/admin/api/state" && request.method === "GET") {
    // one cheap read decides whether the cached snapshot is still valid (admin writes bump "adminver")
    const ver0 = String((await kv.get("adminver")) || "0");
    if (SC.obj && SC.ver === ver0 && Date.now() - SC.at < 600000) return jsonRes(SC.obj);
    let products; const pv = String((await kv.get("adminver_p")) || "0"); const uvv = String((await kv.get("adminver_u")) || "0"); const nowp = Date.now();
    let users = null; let balances;
    if (PCACHE.p && PCACHE.pv === pv && nowp - PCACHE.pat < 1800000) products = PCACHE.p; else {
    const ids = await jget(kv, "prods", []);
    products = [];
    let preP = null;
    if (typeof kv.__mget === "function") { const ks = []; for (const pid0 of ids) { ks.push("prod:" + pid0); ks.push("stock:" + pid0); } preP = await kv.__mget(ks); }
    for (const pid of ids) {
      const p = preP ? pj(preP["prod:" + pid], null) : await jget(kv, "prod:" + pid, null);
      if (!p) continue;
      const stk = preP ? (pj(preP["stock:" + pid], []) || []) : await jget(kv, "stock:" + pid, []);
      products.push({ id: pid, name: p.name, price_cents: p.price_cents, desc: p.desc || "", image: p.image || "", cat: p.cat || "", folder: p.folder || "", folder_eff: folderOf(p), supplier_stock: p.supplier_stock || 0, active: !!p.active, instant: stk.length, ref_cost: refCostOf(p), ref_custom: !!p.ref_cost, confirm_msg: p.confirm_msg || "" });
    }
    PCACHE.p = products; PCACHE.pv = pv; PCACHE.pat = nowp; }
    users = await getUsers(kv);
    if (PCACHE.b && PCACHE.uv === uvv && PCACHE.bn === users.length && nowp - PCACHE.uat < 1800000) balances = PCACHE.b; else {
    balances = [];
    let preB = null;
    if (typeof kv.__mget === "function") { const ks = []; for (const u0 of users) { ks.push("bal:" + u0); ks.push("ref:joined:" + u0); ks.push("ref:stats:" + u0); ks.push("ref:ok:" + u0); ks.push("ref:referred:" + u0); ks.push("orders:" + u0); ks.push("uinfo:" + u0); } preB = await kv.__mget(ks); }
    for (const uid2 of users) {
      const rst = preB ? pj(preB["ref:stats:" + uid2], null) : await jget(kv, "ref:stats:" + uid2, null);
      const bv = preB ? preB["bal:" + uid2] : await kv.get("bal:" + uid2);
      const bn = parseInt(bv || "0", 10);
      const rj = preB ? preB["ref:joined:" + uid2] : await kv.get("ref:joined:" + uid2);
      const rok = preB ? preB["ref:ok:" + uid2] : await kv.get("ref:ok:" + uid2);
      const rby = preB ? pj(preB["ref:referred:" + uid2], null) : await jget(kv, "ref:referred:" + uid2, null);
      const uod = preB ? (pj(preB["orders:" + uid2], []) || []) : (await jget(kv, "orders:" + uid2, []) || []);
      let uSpent = 0; if (Array.isArray(uod)) uod.forEach(function (x) { uSpent += (x && x.price ? Number(x.price) : 0); });
      const uiB = preB ? pj(preB["uinfo:" + uid2], null) : null;
      balances.push({
        nm: uiB ? (String(uiB.fn || "") + " " + String(uiB.ln || "")).trim() : "",
        un: uiB ? String(uiB.un || "") : "",
        lg: uiB ? String(uiB.l || uiB.lg || "") : "",
        uid: uid2,
        balance: isNaN(bn) ? 0 : bn,
        ref_joined: parseInt(rj || "0", 10) || 0,
        ref_ok: parseInt(rok || "0", 10) || 0,
        ref_count: rst ? (rst.count || 0) : 0,
        ref_earned: rst ? (rst.earned || 0) : 0,
        referred_by: rby && rby.referrer ? String(rby.referrer) : "",
        n_orders: Array.isArray(uod) ? uod.length : 0,
        spent: uSpent,
        first: uiB && uiB.first ? Number(uiB.first) : 0,
        bot_id: uiB && uiB.bot_id ? String(uiB.bot_id) : "",
        dep_cents: 0
      });
    }
    PCACHE.b = balances; PCACHE.uv = uvv; PCACHE.bn = users.length; PCACHE.uat = nowp; }
    const tlist = await kv.list({ prefix: "topup:" });
    const topups = [];
    const preT = typeof kv.__mget === "function" ? await kv.__mget(tlist.keys.map(function (k) { return k.name; })) : null;
    const depByUid = {};
    for (const k of tlist.keys) { const t = preT ? pj(preT[k.name], null) : await jget(kv, k.name, null); if (t) { if (t.status === "approved") depByUid[String(t.uid)] = (depByUid[String(t.uid)] || 0) + (Number(t.amount_cents) || 0); topups.push({ tid: k.name.slice(6), uid: t.uid, amount_cents: t.amount_cents, ref: t.ref, nl: t.nl || "", net: t.net || "", photo: t.photo || "", dup: !!t.dup, status: t.status, ts: t.ts || 0 }); } }
    balances.forEach(function (b) { if (b) b.dep_cents = depByUid[String(b.uid)] || 0; });
    topups.sort(function (a, b) { return b.ts - a.ts; });
    { const __ap = new Set(topups.filter(function (x) { return x.status === "approved"; }).map(function (x) { return String(x.uid); })); const __done = new Set();
      for (const x of topups) { x.fbn = 0; if (x.status === "pending" && !__ap.has(String(x.uid)) && (x.amount_cents || 0) >= FB_MIN_CENTS && !__done.has(String(x.uid) + ":" + x.tid)) x.fbn = Math.min(x.amount_cents, FB_CAP_CENTS); } }
    const custinfo = {};
    try {
      const seen = []; const pendSet = new Set();
      for (const t of topups) { if (t.status === "pending") pendSet.add(String(t.uid)); }
      for (const t of topups.filter(function (x) { return x.status === "pending"; }).concat(topups.filter(function (x) { return x.status !== "pending"; }))) { const u = String(t.uid); if (seen.indexOf(u) < 0) seen.push(u); if (seen.length >= 40) break; }
      if (seen.length) {
        const keys = []; seen.forEach(function (u) { keys.push("uinfo:" + u); keys.push("orders:" + u); keys.push("ref:referred:" + u); });
        const mm = typeof kv.__mget === "function" ? await kv.__mget(keys) : {};
        let fetched = 0;
        for (const u of seen) {
          let ui = pj(mm["uinfo:" + u], null);
          if (!ui && fetched < 6 && pendSet.has(u)) {
            fetched++;
            let got = { fn: "", ln: "", un: "", first: 0, miss: 1 };
            try { const r = await tg("getChat", { chat_id: Number(u) }); if (r && r.ok && r.result) got = { fn: r.result.first_name || "", ln: r.result.last_name || "", un: r.result.username || "", first: 0 }; } catch (e) { }
            ui = got; try { await kv.put("uinfo:" + u, JSON.stringify(got)); } catch (e) { }
          }
          const od = pj(mm["orders:" + u], []) || []; const rb = pj(mm["ref:referred:" + u], null);
          let spent = 0; od.forEach(function (x) { spent += (x.price || 0); });
          custinfo[u] = { fn: ui ? ui.fn : "", ln: ui ? ui.ln : "", un: ui ? ui.un : "", lg: ui ? (ui.lg || "") : "", first: ui ? ui.first : 0, n_orders: od.length, spent: spent, orders: od.slice(0, 3).map(function (x) { return { name: x.name, price: x.price || 0, refs: x.refs || 0, status: x.status || "", ts: x.ts || 0 }; }), referred_by: rb && rb.referrer ? String(rb.referrer) : "" };
        }
      }
    } catch (e) { }
    const olist = await kv.list({ prefix: "manual:" });
    const orders = [];
    const preO = typeof kv.__mget === "function" ? await kv.__mget(olist.keys.map(function (k) { return k.name; })) : null;
    for (const k of olist.keys) { const o = preO ? pj(preO[k.name], null) : await jget(kv, k.name, null); if (o) orders.push(o); }
    orders.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    const slist = await kv.list({ prefix: "support:" });
    const support = [];
    const preS = typeof kv.__mget === "function" ? await kv.__mget(slist.keys.map(function (k) { return k.name; })) : null;
    for (const k of slist.keys) { const m = preS ? pj(preS[k.name], null) : await jget(kv, k.name, null); if (m) support.push(m); }
    support.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    const logs = await jget(kv, "logs", []);
    const banned = await jget(kv, "banned", []);
    const cfg = await getConfig(kv);
    const sales = parseInt((await kv.get("sales")) || "0", 10);
    const revenue = parseInt((await kv.get("revenue")) || "0", 10);
    let pendingTop = 0; for (const t of topups) if (t.status === "pending") pendingTop++;
    let pendingOrd = 0; for (const o of orders) if (o.status === "pending") pendingOrd++;
    const uord = {}; users.forEach(function (u, i) { uord[String(u)] = i; });
    let wds = [];
    try { await wdReady(kv); const wr = await kv.__sqlAll("SELECT w.id, w.uid, w.amount_cents, w.address, w.status, w.ts, w.decided FROM withdrawals w ORDER BY w.id DESC LIMIT 200"); wds = (wr && wr.results) || []; } catch (e) { wds = []; }
    return cacheState(ver0, { ok: true, wds: wds, custinfo: custinfo, uord: uord, aa: aaCfg(cfg), stats: { users: users.length, sales: sales, revenue: revenue, pending_topups: pendingTop, pending_orders: pendingOrd }, products: products, topups: topups.slice(0, 300), orders: orders.slice(0, 300), support: support.slice(0, 150), logs: logs, banned: banned, balances: balances, config: { min_topup: cfg.min_topup_cents ? String(cfg.min_topup_cents / 100) : "", binance_id: cfg.binance_id || "", bep20_address: cfg.bep20_address || "", solana_address: cfg.solana_address || "", btc_address: cfg.btc_address || "", eth_address: cfg.eth_address || "", trx_address: cfg.trx_address || "", welcome: cfg.welcome || "" }, app: { vc: APP_VERSION_CODE, name: APP_VERSION_NAME } });
  }
  if (path === "/admin/api/texts" && request.method === "GET") {
    await loadTexts(kv, true);
    const cfg = await getConfig(kv);
    const items = Object.keys(TEXT_DEFS).map(function (k) {
      const d = TEXT_DEFS[k]; let v = typeof TXO[k] === "string" ? TXO[k] : "";
      if (k === "welcome") v = cfg.welcome || "";
      const lv = {};
      for (const lg of ["ar", "fr", "ru", "hi"]) {
        if (TXO_L && TXO_L[lg] && typeof TXO_L[lg][k] === "string") lv[lg] = TXO_L[lg][k];
        else if (I18N[lg] && I18N[lg].S && typeof I18N[lg].S[k] === "string") lv[lg] = I18N[lg].S[k];
      }
      return { key: k, group: d[0], label: d[1], kind: d[2], default: d[3], value: v, lang_values: lv, placeholders: d[4] };
    });
    return jsonRes({ ok: true, texts: items });
  }
  if (path === "/admin/api/cloudflare" && request.method === "GET") {
    return cfStats(kv, env, url);
  }
  if (path === "/admin/api/wallet" && request.method === "GET") {
    return jsonRes(await walletGet(kv));
  }
  if (path === "/admin/api/tgfile" && request.method === "GET") {
    const fid = String(url.searchParams.get("fid") || "").trim();
    if (!fid || fid.length > 200) return new Response("bad fid", { status: 400 });
    try {
      const gf = await tg("getFile", { file_id: fid });
      const fpath = gf && gf.ok && gf.result ? gf.result.file_path : "";
      if (!fpath) return new Response("not found", { status: 404 });
      const dl = await fetch("https://api.telegram.org/file/bot" + BOT_TOKEN + "/" + fpath);
      if (!dl.ok) return new Response("fetch error", { status: 502 });
      const buf = await dl.arrayBuffer();
      const ct = dl.headers.get("content-type") || "image/jpeg";
      return new Response(buf, { headers: { "content-type": ct, "cache-control": "private, max-age=3600" } });
    } catch (e) { return new Response("error", { status: 500 }); }
  }
  if (path === "/admin/api/analytics" && request.method === "GET") {
    const users = await getUsers(kv);
    const tl = await kv.list({ prefix: "topup:" });
    const ol = await kv.list({ prefix: "manual:" });
    const preT = tl.keys.length && kv.__mget ? await kv.__mget(tl.keys.map(function (k) { return k.name; })) : {};
    const preO = ol.keys.length && kv.__mget ? await kv.__mget(ol.keys.map(function (k) { return k.name; })) : {};
    const now = Date.now();
    const dayMs = 86400000;
    const dayStart = function (ago) { const d = new Date(now - ago * dayMs); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
    const today0 = dayStart(0), d7 = dayStart(6), d30 = dayStart(29);
    let revToday = 0, rev7 = 0, rev30 = 0, topToday = 0, top7 = 0, top30 = 0;
    const daily = [];
    for (let i = 6; i >= 0; i--) {
      const s = dayStart(i);
      const dt = new Date(s);
      daily.push({ label: String(dt.getUTCDate()).padStart(2, "0") + "/" + String(dt.getUTCMonth() + 1).padStart(2, "0"), start: s, end: s + dayMs, cents: 0 });
    }
    const toppedUsers = new Set();
    for (const k of tl.keys) {
      const t = pj(preT[k.name], null);
      if (!t || t.status !== "approved") continue;
      toppedUsers.add(String(t.uid));
      const c = t.amount_cents || 0;
      const ts = t.ts || 0;
      if (ts >= today0) topToday += c;
      if (ts >= d7) top7 += c;
      if (ts >= d30) top30 += c;
      for (const b of daily) if (ts >= b.start && ts < b.end) b.cents += c;
    }
    const buyers = new Set();
    const prodCounts = {};
    for (const k of ol.keys) {
      const o = pj(preO[k.name], null);
      if (!o || o.status === "refunded") continue;
      buyers.add(String(o.uid));
      const c = o.price || 0;
      const ts = o.ts || 0;
      if (ts >= today0) revToday += c;
      if (ts >= d7) rev7 += c;
      if (ts >= d30) rev30 += c;
      const nm = String(o.name || o.pid || "Product");
      prodCounts[nm] = (prodCounts[nm] || 0) + 1;
    }
    const topProds = Object.keys(prodCounts).map(function (n) { return { name: n, count: prodCounts[n] }; }).sort(function (a, b) { return b.count - a.count; }).slice(0, 5);
    const langs = { ar: 0, en: 0, fr: 0, ru: 0, hi: 0 };
    const sampleU = users.slice(0, 500);
    const preU = sampleU.length && kv.__mget ? await kv.__mget(sampleU.map(function (u) { return "uinfo:" + u; })) : {};
    for (const u of sampleU) {
      const ui = pj(preU["uinfo:" + u], null);
      const lg = (ui && ui.l && langs[ui.l] !== undefined) ? ui.l : "en";
      langs[lg]++;
    }
    return jsonRes({
      ok: true,
      today_cents: Math.max(revToday, topToday),
      d7_cents: Math.max(rev7, top7),
      d30_cents: Math.max(rev30, top30),
      daily: daily.map(function (x) { return { label: x.label, cents: x.cents }; }),
      top_products: topProds,
      funnel: { users: users.length, topped_up: toppedUsers.size, buyers: buyers.size },
      langs: langs
    });
  }
  if (path === "/admin/api/backup" && request.method === "GET") {
    const rs = await kv.__sqlAll("SELECT key, value, exp FROM kv WHERE key NOT LIKE 'apptok:%' AND key != 'applogin' AND key != 'catcache'");
    const rows = (rs && rs.results) || [];
    return jsonRes({ ok: true, exported_at: Date.now(), count: rows.length, rows: rows });
  }
  if (path === "/admin/api/wallet" && request.method === "POST") {
    let wb = {}; try { wb = await request.json(); } catch (e) { }
    return walletPost(kv, wb);
  }
  if (request.method !== "POST") return jsonRes({ ok: false, error: "method" }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return jsonRes({ ok: false, error: "bad" }, 400); }
  if (path === "/admin/api/app-link" && request.method === "POST") {
    const rb = new Uint8Array(16); crypto.getRandomValues(rb);
    const rk = [...rb].map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
    await kv.put("dl:" + rk, "1", { expirationTtl: 600 });
    return jsonRes({ ok: true, url: "https://" + url.host + "/app/dl/" + rk + ".apk", version: APP_VERSION_NAME });
  }
  if (path === "/admin/api/product") {
    const ids = await jget(kv, "prods", []);
    if (body.id) {
      const p = await jget(kv, "prod:" + body.id, null);
      if (!p) return jsonRes({ ok: false, error: "notfound" }, 404);
      if (body.name !== undefined) p.name = String(body.name).slice(0, 120);
      if (body.price_cents !== undefined) p.price_cents = Math.max(0, Math.round(body.price_cents));
      if (body.desc !== undefined) p.desc = String(body.desc).slice(0, 800);
      if (body.confirm_msg !== undefined) p.confirm_msg = String(body.confirm_msg).slice(0, 800);
      if (body.image !== undefined) p.image = String(body.image).slice(0, 300);
      if (body.cat !== undefined) p.cat = String(body.cat).slice(0, 60);
      if (body.folder !== undefined) p.folder = String(body.folder || "").slice(0, 60);
      if (body.supplier_stock !== undefined) p.supplier_stock = Math.max(0, Math.round(body.supplier_stock));
      if (body.active !== undefined) p.active = !!body.active;
      if (body.ref_cost !== undefined) { const rc = parseInt(body.ref_cost, 10); p.ref_cost = (rc >= 7 && rc <= 20) ? rc : 0; }
      await kv.put("prod:" + body.id, JSON.stringify(p));
      await logEvent(kv, "Product " + body.id + " edited (" + p.name + ")");
      return jsonRes({ ok: true, id: body.id });
    }
    if (!body.name || body.price_cents === undefined) return jsonRes({ ok: false, error: "missing" }, 400);
    const n = parseInt((await kv.get("prodcount")) || "0", 10) + 1;
    await kv.put("prodcount", String(n));
    const pid = "p" + n;
    await kv.put("prod:" + pid, JSON.stringify({ name: String(body.name).slice(0, 120), price_cents: Math.max(0, Math.round(body.price_cents)), desc: String(body.desc || "").slice(0, 800), image: String(body.image || "").slice(0, 300), cat: String(body.cat || "").slice(0, 60), folder: String(body.folder || "").slice(0, 60), supplier_stock: Math.max(0, Math.round(body.supplier_stock || 0)), active: body.active !== false }));
    ids.push(pid);
    await kv.put("prods", JSON.stringify(ids));
    await logEvent(kv, "Product added: " + pid + " (" + String(body.name).slice(0, 60) + ")");
    return jsonRes({ ok: true, id: pid });
  }
  if (path === "/admin/api/delete") {
    const ids = await jget(kv, "prods", []);
    const ix = ids.indexOf(body.id);
    if (ix >= 0) { ids.splice(ix, 1); await kv.put("prods", JSON.stringify(ids)); }
    const p = await jget(kv, "prod:" + body.id, null);
    await kv.delete("prod:" + body.id);
    await logEvent(kv, "Product deleted: " + body.id + (p ? " (" + p.name + ")" : ""));
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/refs") {
    const set0 = {};
    for (const pre0 of ["ref:joined:", "ref:ok:", "ref:used:"]) { const l0 = await kv.list({ prefix: pre0 }); for (const k0 of l0.keys) set0[k0.name.slice(pre0.length)] = 1; }
    const q0 = await jget(kv, "ref:queue", []);
    const qk0 = q0.map(function (k) { return "ref:referred:" + k; });
    const qre = typeof kv.__mget === "function" && qk0.length ? await kv.__mget(qk0) : {};
    for (const kid of q0) { const rr = pj(qre["ref:referred:" + kid], null); if (rr && rr.referrer) set0[String(rr.referrer)] = 1; }
    const us = Object.keys(set0);
    const ks = []; for (const u1 of us) { ks.push("bal:" + u1); ks.push("ref:joined:" + u1); ks.push("ref:ok:" + u1); ks.push("ref:used:" + u1); }
    const pre = typeof kv.__mget === "function" ? await kv.__mget(ks) : {};
    const ni = function (k) { return parseInt(pre[k] || "0", 10) || 0; };
    const infoOf = function (u1) { return { uid: u1, joined: ni("ref:joined:" + u1), ok: ni("ref:ok:" + u1), used: ni("ref:used:" + u1), balance: ni("bal:" + u1) }; };
    const q = q0;
    const pending = [];
    for (const kid of q) {
      const rec = pj(qre["ref:referred:" + kid], null);
      if (!rec || rec.rstatus !== "pending") continue;
      pending.push({ kid: kid, referrer: rec.referrer, ts: rec.ts || 0, name: rec.name || "", username: rec.username || "", referrer_info: infoOf(String(rec.referrer)) });
    }
    pending.sort(function (a, b) { return b.ts - a.ts; });
    const rows = [];
    for (const u1 of us) { const i = infoOf(u1); if (i.joined || i.ok || i.used) rows.push(i); }
    rows.sort(function (a, b) { return (b.joined + b.ok) - (a.joined + a.ok); });
    return jsonRes({ ok: true, auto: (await kv.get("ref:auto")) === "1", pending: pending.slice(0, 100), rows: rows.slice(0, 200) });
  }
  if (path === "/admin/api/confmsg" && request.method === "POST") {
    const mp = (await jget(kv, "confmsg", {})) || {};
    if (body.folder !== undefined) {
      const fk = String(body.folder).slice(0, 80); const tv = String(body.text || "").slice(0, 800);
      if (tv.trim()) mp[fk] = tv; else delete mp[fk];
      await kv.put("confmsg", JSON.stringify(mp));
      await logEvent(kv, "Order confirmation message for type " + fk + (tv.trim() ? " saved" : " cleared"));
    }
    return jsonRes({ ok: true, map: mp });
  }
  if (path === "/admin/api/stats" && request.method === "POST") {
    const cfg = await getStatCfg(kv);
    if (body.save) {
      const lines = {};
      const src = (body.lines && typeof body.lines === "object") ? body.lines : {};
      for (const [k] of STATLINES) {
        const l = src[k] || {};
        lines[k] = { show: l.show ? 1 : 0, mode: l.mode === "typed" ? "typed" : "live", val: String(l.val === undefined ? "" : l.val).slice(0, 60) };
      }
      const nc = { on: body.on ? 1 : 0, lines: lines };
      await kv.put("statcfg", JSON.stringify(nc));
      await logEvent(kv, "Store Stats screen settings saved (screen " + (nc.on ? "ON" : "OFF") + ")");
      STC = nc;
      if (body.tp && typeof body.tp === "object") {
        const __tc3 = await getConfig(kv);
        __tc3.tp_bank_on = body.tp.bank ? true : false;
        __tc3.tp_card_on = body.tp.card ? true : false;
        await kv.put("config", JSON.stringify(__tc3));
        await logEvent(kv, "Top-up menu switches: bank " + (__tc3.tp_bank_on ? "ON" : "OFF") + ", card " + (__tc3.tp_card_on ? "ON" : "OFF"));
      }
      return jsonRes({ ok: true });
    }
    const __tc2 = await getConfig(kv);
    return jsonRes({ ok: true, cfg: cfg, live: await statLive(kv), defs: STATLINES, tp: { bank: __tc2.tp_bank_on !== false, card: __tc2.tp_card_on !== false } });
  }
  if (path === "/admin/api/feat" && request.method === "POST") {
    const f = await getFeat(kv);
    const KEYS = ["notify", "coupon", "deal", "orderhelp", "top", "bundle", "gate_bal", "gate_ref"];
    let msgF = "";
    if (body.set && typeof body.set === "object") {
      for (const k of KEYS) if (k in body.set) f[k] = body.set[k] ? 1 : 0;
      if ("bpct" in body.set) { const bp = parseFloat(body.set.bpct); if (isFinite(bp) && bp >= 1 && bp <= 90) f.bpct = bp; }
      await kv.put("feat", JSON.stringify(f)); await logEvent(kv, "Extra features switches: " + JSON.stringify(f));
    }
    let cl = await jget(kv, "cpns", []);
    if (body.coupon) {
      const code = String(body.coupon.code || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 24);
      const pct = parseFloat(body.coupon.pct); const max = parseInt(body.coupon.max || "0", 10) || 0;
      const days = parseFloat(body.coupon.days || "0") || 0;
      if (!code || !isFinite(pct) || pct <= 0 || pct > 90) return jsonRes({ ok: false, error: "bad_coupon" }, 400);
      await kv.put("cpn:" + code, JSON.stringify({ code: code, pct: pct, max: max, used: 0, exp: days > 0 ? Date.now() + days * 86400000 : 0, at: Date.now() }));
      if (cl.indexOf(code) < 0) { cl.push(code); await kv.put("cpns", JSON.stringify(cl)); }
    }
    if (body.delcoupon) {
      const code = String(body.delcoupon); await kv.delete("cpn:" + code);
      cl = cl.filter(function (x) { return x !== code; }); await kv.put("cpns", JSON.stringify(cl));
    }
    if (body.deal === null) await kv.delete("deal");
    else if (body.deal) {
      const pct = parseFloat(body.deal.pct); const hours = parseFloat(body.deal.hours || "24");
      const pp = await jget(kv, "prod:" + String(body.deal.pid), null);
      if (!pp || !isFinite(pct) || pct <= 0 || pct > 90 || !isFinite(hours) || hours <= 0 || hours > 720) return jsonRes({ ok: false, error: "bad_deal" }, 400);
      await kv.put("deal", JSON.stringify({ pid: String(body.deal.pid), name: pp.name, pct: pct, until: Date.now() + hours * 3600000 }));
    }
    if (body.topcfg) {
      const rc = Math.round(parseFloat(body.topcfg.reward_usd) * 100); const n = parseInt(body.topcfg.n || "3", 10) || 3;
      await kv.put("topcfg", JSON.stringify({ reward_cents: isFinite(rc) && rc > 0 ? Math.min(rc, 5000) : 0, n: Math.min(Math.max(n, 1), 10) }));
    }
    if (body.payout) {
      const tc = (await jget(kv, "topcfg", {})) || {};
      const per = new Date().toISOString().slice(0, 7);
      if (!(tc.reward_cents > 0)) return jsonRes({ ok: false, error: "no_reward_set" }, 400);
      if (await kv.get("toppay:" + per)) return jsonRes({ ok: false, error: "already_paid_this_month" }, 400);
      await kv.delete("topcache");
      const rowsP = (await topList(kv)).slice(0, tc.n || 3);
      for (const r of rowsP) { const b0 = await getBal(kv, r.uid); await kv.put("bal:" + r.uid, String(b0 + tc.reward_cents)); }
      await kv.put("toppay:" + per, JSON.stringify({ at: Date.now(), uids: rowsP.map(function (r) { return r.uid; }), cents: tc.reward_cents }));
      await logEvent(kv, "Top inviters reward paid: " + rowsP.length + " users x " + usd(tc.reward_cents));
      msgF = "paid " + rowsP.length;
    }
    if (body.notifysend) {
      const idx = await jget(kv, "notify:idx", []); let tot = 0;
      for (const pid of idx.slice(0, 6)) { tot += await notifyBack(kv, pid, 8); if (tot >= 30) break; }
      msgF = "sent " + tot;
    }
    if (body.gatecfg && typeof body.gatecfg === "object") {
      const gmn = parseFloat(body.gatecfg.min_usd), gfr = parseInt(body.gatecfg.friends || "", 10);
      if (isFinite(gmn) && gmn >= 0 && gmn <= 1000) f.gate_min_cents = Math.round(gmn * 100);
      if (isFinite(gfr) && gfr >= 1 && gfr <= 1000) f.gate_friends = gfr;
      await kv.put("feat", JSON.stringify(f));
      await logEvent(kv, "Buy rules updated: min_balance=" + usd(f.gate_min_cents === undefined ? 500 : f.gate_min_cents) + " friends=" + (f.gate_friends === undefined ? REF_UNLOCK_JOINS : f.gate_friends) + " rule1=" + (f.gate_bal === undefined ? 1 : f.gate_bal) + " rule2=" + (f.gate_ref === undefined ? 1 : f.gate_ref));
    }
    if (f.gate_bal === undefined) f.gate_bal = 1;
    if (f.gate_ref === undefined) f.gate_ref = 1;
    const coupons = [];
    for (const code of cl.slice(0, 40)) { const c = await jget(kv, "cpn:" + code, null); if (c) coupons.push(c); }
    const idx2 = await jget(kv, "notify:idx", []); let subs = 0;
    if (idx2.length) { const mm = await kv.__mget(idx2.slice(0, 80).map(function (i) { return "notify:" + i; })); for (const i of idx2.slice(0, 80)) subs += (pj(mm["notify:" + i], []) || []).length; }
    const users = await getUsers(kv);
    return jsonRes({ ok: true, msg: msgF, feat: f, coupons: coupons, deal: await jget(kv, "deal", null), topcfg: (await jget(kv, "topcfg", {})) || {},
      stats: { users: users.length, sales: parseInt((await kv.get("sales")) || "0", 10), revenue_cents: parseInt((await kv.get("revenue")) || "0", 10), support: parseInt((await kv.get("supportcount")) || "0", 10), notify_waiting: subs, notify_products: idx2.length } });
  }
  if (path === "/admin/api/bulkprice" && request.method === "POST") {
    const idsB = await jget(kv, "prods", []);
    const snapR = await jget(kv, "price_undo", null);
    const mkp = function (old, pc) { return old > 0 ? Math.max(1, Math.round(old * (1 + pc / 100))) : 0; };
    const pctB = parseFloat(body.pct);
    const pctOk = isFinite(pctB) && pctB !== 0 && pctB >= -90 && pctB <= 500;
    const batchB = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(function (x) { return idsB.indexOf(x) >= 0; }).slice(0, 25);
    if (body.undo_done) { await kv.delete("price_undo"); await logEvent(kv, "Bulk price change undone (prices restored)"); return jsonRes({ ok: true }); }
    if (body.undo) {
      if (!snapR || !snapR.prices) return jsonRes({ ok: false, error: "nothing_to_undo" }, 400);
      let nU = 0;
      for (const id of batchB) { if (!(id in snapR.prices)) continue; const p = await jget(kv, "prod:" + id, null); if (!p) continue; p.price_cents = snapR.prices[id]; await kv.put("prod:" + id, JSON.stringify(p)); nU++; }
      return jsonRes({ ok: true, done: nU });
    }
    if (body.apply) {
      if (!pctOk) return jsonRes({ ok: false, error: "badpct" }, 400);
      let snap = snapR;
      if (body.first || !snap || snap.pct !== pctB) {
        if (!body.first) return jsonRes({ ok: false, error: "nosnap" }, 400);
        const preS = await kv.__mget(idsB.map(function (i) { return "prod:" + i; }));
        const prices = {};
        for (const i of idsB) { const pp = pj(preS["prod:" + i], null); if (pp) prices[i] = pp.price_cents; }
        snap = { at: Date.now(), pct: pctB, prices: prices };
        await kv.put("price_undo", JSON.stringify(snap));
      }
      let nA = 0;
      for (const id of batchB) { if (!(id in snap.prices)) continue; const p = await jget(kv, "prod:" + id, null); if (!p) continue; p.price_cents = mkp(snap.prices[id], pctB); await kv.put("prod:" + id, JSON.stringify(p)); nA++; }
      if (body.final) await logEvent(kv, "Bulk price change " + (pctB > 0 ? "+" : "") + pctB + "% applied to " + Object.keys(snap.prices).length + " products");
      return jsonRes({ ok: true, done: nA });
    }
    if (body.pct !== undefined) {
      if (!pctOk) return jsonRes({ ok: false, error: "badpct" }, 400);
      const preP2 = await kv.__mget(idsB.map(function (i) { return "prod:" + i; }));
      const rowsP = [];
      for (const i of idsB) { const pp = pj(preP2["prod:" + i], null); if (pp) rowsP.push({ id: i, name: pp.name, old: pp.price_cents, now: mkp(pp.price_cents, pctB), active: !!pp.active }); }
      return jsonRes({ ok: true, pct: pctB, rows: rowsP });
    }
    return jsonRes({ ok: true, undo: snapR && snapR.prices ? { at: snapR.at, pct: snapR.pct, count: Object.keys(snapR.prices).length, ids: Object.keys(snapR.prices) } : null });
  }
  if (path === "/admin/api/pm" && request.method === "POST") {
    const cfgp = await getConfig(kv);
    await loadPM(kv);
    const set = body.set || {};
    let changed = false;
    for (const m of PAY_METHODS) {
      if (set[m.id] === undefined) continue;
      const want = set[m.id] === true || set[m.id] === 1 || set[m.id] === "1";
      if (want && m.id === "bep20" && !PM.addr) return jsonRes({ ok: false, error: "no_address" });
      if (want && m.id === "solana" && !PM.saddr) return jsonRes({ ok: false, error: "no_address" });
      if (want && m.id === "btc" && !PM.baddr) return jsonRes({ ok: false, error: "no_address" });
      if (want && m.id === "eth" && !PM.eaddr) return jsonRes({ ok: false, error: "no_address" });
      if (want && m.id === "trx" && !PM.taddr) return jsonRes({ ok: false, error: "no_address" });
      cfgp.pm = cfgp.pm || {};
      cfgp.pm[m.id] = want; changed = true;
      await logEvent(kv, "Payment method " + m.label + " turned " + (want ? "ON" : "OFF"));
    }
    if (set.guide !== undefined) { cfgp.guide_on = (set.guide === true || set.guide === 1 || set.guide === "1"); changed = true; await logEvent(kv, "How-to-pay guide button turned " + (cfgp.guide_on ? "ON" : "OFF")); }
    if (set.kbm !== undefined) { cfgp.kbm = (set.kbm === true || set.kbm === 1 || set.kbm === "1"); changed = true; await logEvent(kv, "Keyboard menu style turned " + (cfgp.kbm ? "ON" : "OFF")); }
    if (set.tp_bank !== undefined) { cfgp.tp_bank_on = (set.tp_bank === true || set.tp_bank === 1 || set.tp_bank === "1"); changed = true; await logEvent(kv, "Bank transfer turned " + (cfgp.tp_bank_on ? "ON" : "OFF")); }
    if (set.tp_card !== undefined) { cfgp.tp_card_on = (set.tp_card === true || set.tp_card === 1 || set.tp_card === "1"); changed = true; await logEvent(kv, "Card payment turned " + (cfgp.tp_card_on ? "ON" : "OFF")); }
    if (changed) { await kv.put("config", JSON.stringify(cfgp)); TXO_AT = 0; await loadTexts(kv, true); }
    await loadPM(kv);
    return jsonRes({ ok: true, methods: [
      { id: "binance", label: "Binance Pay", on: PM.binance, detail: PM.binid },
      { id: "bep20", label: "USDT BEP20 (Trust Wallet)", on: PM.bep20, detail: PM.addr || "no address set" },
      { id: "solana", label: "SOL (Solana)", on: PM.solana, detail: PM.saddr || "no address set" },
      { id: "btc", label: "BTC (Bitcoin)", on: PM.btc, detail: PM.baddr || "no address set" },
      { id: "eth", label: "ETH (Ethereum)", on: PM.eth, detail: PM.eaddr || "no address set" },
      { id: "trx", label: "TRX (Tron)", on: PM.trx, detail: PM.taddr || "no address set" }], guide: PM.guide, kbm: PM.kbm, tp_bank: cfgp.tp_bank_on === true, tp_card: cfgp.tp_card_on === true });
  }
  if (path === "/admin/api/catmode" && request.method === "POST") {
    if (body.on !== undefined) {
      const con = body.on === true || body.on === "1" || body.on === 1;
      await kv.put("catmode", JSON.stringify({ on: con, kw: String(body.kw || "gemini").slice(0, 80) }));
      await logEvent(kv, "Catalog mode (only matching products, no folders) turned " + (con ? "ON" : "OFF"));
    }
    const cfg2 = await catCfg(kv);
    const sn = await getSnap(kv);
    const shown = sn.list.filter(function (p) { return catShows(cfg2, p.name, p.folder); }).map(function (p) { return p.name; });
    return jsonRes({ ok: true, on: cfg2.on, kw: cfg2.kw.join(", "), shown: shown.length, total: sn.list.length, names: cfg2.on ? shown.slice(0, 20) : [] });
  }
  if (path === "/admin/api/maint" && request.method === "POST") {
    const nowM = Date.now();
    const curL = maintLeft(await kv.get("maint"));
    const mins = Math.max(0, Math.min(60 * 24 * 30, parseInt(body.minutes, 10) || 0));
    if (body.extend !== undefined) {
      const ex = Math.max(1, Math.min(60 * 24 * 30, parseInt(body.extend, 10) || 0));
      if (curL === null) return jsonRes({ ok: false, error: "not_on" }, 400);
      const base = curL < 0 ? nowM : nowM + curL;
      await kv.put("maint", String(base + ex * 60000));
      await logEvent(kv, "Maintenance extended by " + ex + " min");
    } else if (body.on !== undefined) {
      const mon = body.on === true || body.on === "1" || body.on === 1;
      await kv.put("maint", mon ? (mins ? String(nowM + mins * 60000) : "1") : "0");
      await logEvent(kv, "Maintenance mode turned " + (mon ? "ON" + (mins ? " for " + mins + " min" : " (no end time)") : "OFF"));
    }
    const lf = maintLeft(await kv.get("maint"));
    return jsonRes({ ok: true, maint: lf !== null, left_ms: lf === null ? 0 : lf, timed: lf !== null && lf >= 0 });
  }
  if (path === "/admin/api/refauto" && request.method === "POST") {
    const on = body.on === true || body.on === "1" || body.on === 1;
    await kv.put("ref:auto", on ? "1" : "0");
    await logEvent(kv, "Referral auto-accept turned " + (on ? "ON" : "OFF"));
    return jsonRes({ ok: true, auto: on });
  }
  if (path === "/admin/api/refdecide" && request.method === "POST") {
    const kid = String(body.kid || "").replace(/\D/g, "");
    const res = await decideRef(kv, kid, body.action === "accept");
    if (!res) return jsonRes({ ok: false, error: "notpending" }, 400);
    const q = await jget(kv, "ref:queue", []);
    await kv.put("ref:queue", JSON.stringify(q.filter(function (x) { return x !== kid; })));
    return jsonRes({ ok: true, referrer: res.referrer, ok_count: res.ok_count });
  }
  if (path === "/admin/api/refbulk" && request.method === "POST") {
    const accept = body.action === "accept";
    const lim = accept ? 3 : 8;
    const q = await jget(kv, "ref:queue", []);
    const batch = q.slice(0, lim);
    const results = [];
    for (const kid of batch) { const res = await decideRef(kv, kid, accept); if (res) results.push({ kid: kid, referrer: res.referrer, ok_count: res.ok_count }); else results.push({ kid: kid }); }
    const rest = q.slice(lim);
    await kv.put("ref:queue", JSON.stringify(rest));
    return jsonRes({ ok: true, done: batch.length, remaining: rest.length, results: results });
  }
  if (path === "/admin/api/refset" && request.method === "POST") {
    const t = String(body.uid || "").replace(/\D/g, "");
    if (!t) return jsonRes({ ok: false, error: "uid" }, 400);
    const cur = parseInt((await kv.get("ref:ok:" + t)) || "0", 10);
    let nv = body.ok !== undefined ? parseInt(body.ok, 10) : cur + parseInt(body.delta || 0, 10);
    if (isNaN(nv)) return jsonRes({ ok: false, error: "bad" }, 400);
    nv = Math.max(0, Math.min(1000, nv));
    await kv.put("ref:ok:" + t, String(nv));
    await logEvent(kv, "Approved referrals of " + t + " set to " + nv + " (was " + cur + ")");
    if (nv > cur) { try { await send(t, "🎁 <b>Referrals approved</b>\nYour approved referrals: <b>" + nv + "</b>. Use them with the \"Buy with referrals\" button on any product page."); } catch (e) { } }
    return jsonRes({ ok: true, ok_count: nv });
  }
  if (path === "/admin/api/order") {
    const ids = await jget(kv, "prods", []);
    const known = {};
    ids.forEach(function (x) { known[x] = 1; });
    const front = (body.order || []).filter(function (x) { return known[x]; });
    const inset = {};
    front.forEach(function (x) { inset[x] = 1; });
    const rest = ids.filter(function (x) { return !inset[x]; });
    await kv.put("prods", JSON.stringify(front.concat(rest)));
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/folders-order") {
    const ids = await jget(kv, "prods", []);
    const want = Array.isArray(body.folders) ? body.folders.map(String) : [];
    const fmap = {};
    for (const pid of ids) { const p = await jget(kv, "prod:" + pid, null); fmap[pid] = p ? folderOf(p) : "__none__"; }
    const placed = {};
    const out = [];
    for (const f of want) { for (const pid of ids) { if (!placed[pid] && fmap[pid] === f) { placed[pid] = 1; out.push(pid); } } }
    for (const pid of ids) { if (!placed[pid]) out.push(pid); }
    if (out.length !== ids.length) return jsonRes({ ok: false, error: "bad" }, 400);
    await kv.put("prods", JSON.stringify(out));
    await logEvent(kv, "Folder order changed via panel");
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/topup-delete") {
    const tid = String(body.tid || "");
    if (!/^[A-Za-z0-9]{1,16}$/.test(tid)) return jsonRes({ ok: false, error: "bad" }, 400);
    const t = await jget(kv, "topup:" + tid, null);
    if (!t || t.status !== "pending") return jsonRes({ ok: false, error: "handled" }, 400);
    await kv.delete("topup:" + tid);
    await logEvent(kv, "Pending top-up #" + tid + " deleted via panel (" + usd(t.amount_cents) + ", buyer " + t.uid + "). Balance unchanged.");
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/deliver") {
    const o = await jget(kv, "manual:" + String(body.oid || ""), null);
    if (!o || o.status !== "pending") return jsonRes({ ok: false, error: "handled" }, 400);
    o.status = "delivered";
    await kv.put("manual:" + o.oid, JSON.stringify(o));
    await logEvent(kv, "Order #" + o.oid + " marked delivered via panel (" + o.name + ")");
    await withUserBot(kv, o.uid, function () { return send(o.uid, "✅ <b>Your order #" + o.oid + " has been delivered:</b> " + esc(o.name) + "\n\nIf anything is missing, tap 🆘 Support and we will help you.", { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) }); });
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/topup") {
    return withLock("tu:" + String(body.tid || ""), async () => {
    if ((body.action === "approve" || body.action === "approve2") && !(await claimTopup(env.STORE_DB, kv, String(body.tid || "")))) return jsonRes({ ok: false, error: "handled" }, 400);
    const t = await jget(kv, "topup:" + String(body.tid || ""), null);
    if (!t || (t.status !== "pending" && t.status !== "processing")) return jsonRes({ ok: false, error: "handled" }, 400);
    if (body.action === "approve" || body.action === "approve2") {
      t.status = "approved";
      const fbn = body.action === "approve2" ? await fbBonusCents(kv, t, String(body.tid || "")) : 0;
      if (fbn > 0) { t.bonus_cents = fbn; try { await kv.put("fbdone:" + t.uid, "1"); } catch (e) { } }
      const nb = (await getBal(kv, t.uid)) + t.amount_cents + fbn;
      await kv.put("bal:" + t.uid, String(nb));
      if (t.amount_cents >= REF_TOP_MIN_CENTS) { try { await kv.put("reftop:" + t.uid, "1"); } catch (e) { } }
      await kv.put("topup:" + String(body.tid), JSON.stringify(t));
      await logEvent(kv, "Top-up #" + String(body.tid) + " approved via panel: " + usd(t.amount_cents) + (nlOf(t) ? " via " + nlOf(t) : "") + " for " + t.uid);
      await withUserBot(kv, t.uid, function () { return send(t.uid, tx("topup.confirmed", { amount: usd(t.amount_cents + fbn), balance: usd(nb), method: esc(nlOf(t) || "-") }), { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) }); });
    } else {
      t.status = "rejected";
      await kv.put("topup:" + String(body.tid), JSON.stringify(t));
      await logEvent(kv, "Top-up #" + String(body.tid) + " rejected via panel" + (nlOf(t) ? " (" + nlOf(t) + ")" : "") + " (" + t.uid + ")");
      await withUserBot(kv, t.uid, function () { return send(t.uid, tx("topup.rejected", { tid: String(body.tid), method: esc(nlOf(t) || "-") })); });
    }
    return jsonRes({ ok: true });
    });
  }
  if (path === "/admin/api/wd") {
    const wid = parseInt(body.id, 10);
    if (!(wid > 0)) return jsonRes({ ok: false, error: "bad" }, 400);
    const r = await wdDecide(kv, wid, body.action !== "reject");
    return jsonRes(r);
  }
  if (path === "/admin/api/autoapprove") {
    const cfg = await getConfig(kv);
    const cur = aaCfg(cfg);
    const next = {
      on: body.on === undefined ? cur.on : !!body.on,
      max_cents: body.max_cents === undefined ? cur.max_cents : Math.max(0, Math.min(10000, Math.round(Number(body.max_cents) || 0))),
      delay_sec: body.delay_sec === undefined ? cur.delay_sec : Math.max(10, Math.min(3600, Math.round(Number(body.delay_sec) || 60)))
    };
    next.on_since = next.on ? (cur.on && cur.on_since ? cur.on_since : Date.now()) : 0;
    cfg.aa = next;
    await kv.put("config", JSON.stringify(cfg));
    await logEvent(kv, "Auto-approve " + (next.on ? "ON" : "OFF") + " - max " + usd(next.max_cents) + ", delay " + next.delay_sec + " sec (via panel)");
    return jsonRes({ ok: true, aa: next });
  }
  if (path === "/admin/api/balance") {
    const uid2 = String(body.uid || "");
    if (!uid2) return jsonRes({ ok: false, error: "missing" }, 400);
    const delta = Math.round(body.amount_cents || 0);
    let nb;
    if (body.mode === "set") nb = Math.max(0, delta);
    else nb = (await getBal(kv, uid2)) + delta;
    if (nb < 0) nb = 0;
    await kv.put("bal:" + uid2, String(nb));
    await logEvent(kv, "Balance " + (body.mode === "set" ? "set" : (delta >= 0 ? "+" : "-") + usd(Math.abs(delta))) + " for " + uid2 + " -> " + usd(nb));
    return jsonRes({ ok: true, balance: nb });
  }
  if (path === "/admin/api/ban") {
    const uid2 = String(body.uid || "");
    if (!uid2 || uid2 === String(adminId)) return jsonRes({ ok: false, error: "bad" }, 400);
    const banned = await jget(kv, "banned", []);
    const ix = banned.indexOf(uid2);
    if (body.banned && ix < 0) banned.push(uid2);
    if (!body.banned && ix >= 0) banned.splice(ix, 1);
    await kv.put("banned", JSON.stringify(banned));
    { const bw = await jget(kv, "bannedwipe", []); const iw = bw.indexOf(uid2);
      if (body.banned && body.wipe && iw < 0) { bw.push(uid2); await kv.put("bannedwipe", JSON.stringify(bw)); }
      else if ((!body.banned || !body.wipe) && iw >= 0) { bw.splice(iw, 1); await kv.put("bannedwipe", JSON.stringify(bw)); } }
    await logEvent(kv, (body.banned ? "Banned " : "Unbanned ") + uid2);
    let wiped = null;
    if (body.banned && body.wipe) { try { wiped = await wipeChat(uid2); await logEvent(kv, "Chat wipe for " + uid2 + ": " + (wiped.ok ? "done" : "failed")); } catch (e) { wiped = { ok: false, reason: "error" }; } }
    return jsonRes({ ok: true, wiped: wiped });
  }
  if (path === "/admin/api/custedit") {
    const uid2 = String(body.uid || "");
    if (!uid2) return jsonRes({ ok: false, error: "missing" }, 400);
    const ui = (await jget(kv, "uinfo:" + uid2, null)) || { fn: "", ln: "", un: "", first: 0 };
    if (typeof body.fn === "string") ui.fn = body.fn.slice(0, 60);
    if (typeof body.ln === "string") ui.ln = body.ln.slice(0, 60);
    if (typeof body.un === "string") ui.un = body.un.replace(/^@/, "").slice(0, 40);
    await kv.put("uinfo:" + uid2, JSON.stringify(ui));
    await logEvent(kv, "Customer info edited for " + uid2 + " (" + ((ui.fn + " " + ui.ln).trim() || "no name") + (ui.un ? " @" + ui.un : "") + ")");
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/prune") {
    // Pruning + dead-user cleanup. Never touches bal:* (balances), counters (sales/revenue), products, config.
    const mode = String(body.mode || "");
    const KEEP_SUP = 10;
    const mg = async function (names) { const out = {}; for (let i = 0; i < names.length; i += 40) { const part = names.slice(i, i + 40); const m = typeof kv.__mget === "function" ? await kv.__mget(part) : null; for (const n of part) out[n] = m ? m[n] : await kv.get(n); } return out; };
    const names = async function (prefix) { return (await kv.list({ prefix: prefix })).keys.map(function (k) { return k.name; }); };
    const supOld = function (all) { const nums = all.map(function (n) { return parseInt(n.slice(8), 10); }).filter(function (x) { return x > 0; }).sort(function (a, b) { return b - a; }); const cut = nums.length > KEEP_SUP ? nums[KEEP_SUP - 1] : 0; return all.filter(function (n) { return parseInt(n.slice(8), 10) < cut; }); };
    if (mode === "plan") {
      const tl = await names("topup:"), ol = await names("manual:"), sl = await names("support:");
      const tm = await mg(tl), om = await mg(ol);
      const plan = { topups_accepted: [], topups_pending: 0, topups_rejected: 0, topups_other: 0, orders_delivered: [], orders_open: 0, support_total: sl.length, support_delete: supOld(sl), dead_marked: [] };
      for (const n of tl) { const t = pj(tm[n], null); if (!t) continue; if (t.status === "approved") plan.topups_accepted.push(n); else if (t.status === "pending") plan.topups_pending++; else if (t.status === "rejected") plan.topups_rejected++; else plan.topups_other++; }
      for (const n of ol) { const o = pj(om[n], null); if (!o) continue; if (o.status === "delivered") plan.orders_delivered.push(n); else plan.orders_open++; }
      plan.dead_marked = (await names("dead:")).map(function (n) { return n.slice(5); });
      return jsonRes({ ok: true, plan: plan });
    }
    if (mode === "export") {
      const ks = (Array.isArray(body.keys) ? body.keys : []).map(String).filter(function (k) { return /^(topup:|manual:|support:|uinfo:|orders:|bal:|dead:)/.test(k); }).slice(0, 120);
      const m = await mg(ks); const rec = {}; for (const k of ks) rec[k] = m[k] === undefined ? null : m[k];
      return jsonRes({ ok: true, records: rec });
    }
    if (mode === "delete") {
      const ks = (Array.isArray(body.keys) ? body.keys : []).map(String).slice(0, 40);
      const m = await mg(ks.filter(function (k) { return /^(topup:|manual:)/.test(k); }));
      const sl = ks.some(function (k) { return k.indexOf("support:") === 0; }) ? await names("support:") : [];
      const supDel = supOld(sl);
      let deleted = 0, skipped = 0; const delOids = [];
      for (const k of ks) {
        let ok = false;
        if (k.indexOf("topup:") === 0) { const t = pj(m[k], null); ok = !!t && t.status === "approved"; }
        else if (k.indexOf("manual:") === 0) { const o = pj(m[k], null); ok = !!o && o.status === "delivered"; if (ok) delOids.push({ oid: k.slice(7), uid: String(o.uid || "") }); }
        else if (k.indexOf("support:") === 0) { ok = supDel.indexOf(k) >= 0; }
        if (ok) { await kv.delete(k); deleted++; } else skipped++;
      }
      // keep the customer's own order list consistent: drop the pruned (delivered) entries
      const byUid = {}; for (const d of delOids) { if (d.uid) (byUid[d.uid] = byUid[d.uid] || []).push(d.oid); }
      for (const u of Object.keys(byUid)) { const lst = await jget(kv, "orders:" + u, null); if (Array.isArray(lst)) { const nl = lst.filter(function (e) { return byUid[u].indexOf(String(e && e.oid)) < 0; }); if (nl.length !== lst.length) await kv.put("orders:" + u, JSON.stringify(nl)); } }
      await logEvent(kv, "Prune: " + deleted + " records removed, " + skipped + " skipped (archive kept off-site)");
      return jsonRes({ ok: true, deleted: deleted, skipped: skipped });
    }
    if (mode === "dead_delete") {
      const uids = (Array.isArray(body.uids) ? body.uids : []).map(String).filter(function (u) { return /^\d{3,15}$/.test(u); }).slice(0, 25);
      const adm = String(adminId);
      const openU = {}; { const tl = await names("topup:"), ol = await names("manual:"); const tm = await mg(tl), om = await mg(ol);
        for (const n of tl) { const t = pj(tm[n], null); if (t && t.status === "pending") openU[String(t.uid)] = 1; }
        for (const n of ol) { const o = pj(om[n], null); if (o && o.status !== "delivered") openU[String(o.uid)] = 1; } }
      let removedN = 0; const kept = [];
      let usersL = await jget(kv, "users", []); const rm = {};
      for (const u of uids) {
        const bal = parseInt((await kv.get("bal:" + u)) || "0", 10) || 0;
        const ol2 = await jget(kv, "orders:" + u, []);
        const openList = Array.isArray(ol2) && ol2.some(function (e) { return e && e.status !== "delivered"; });
        if (u === adm || bal > 0 || openU[u] || openList) { kept.push(u); continue; }
        rm[u] = 1;
        for (const p of ["uinfo:", "orders:", "state:", "bal:", "dead:"]) { try { await kv.delete(p + u); } catch (e) { } }
        removedN++;
      }
      if (removedN) { const nu = usersL.filter(function (x) { return !rm[String(x)]; }); await kv.put("users", JSON.stringify(nu)); }
      await logEvent(kv, "Dead-user cleanup: " + removedN + " removed, " + kept.length + " kept (balance/open order)");
      return jsonRes({ ok: true, removed: removedN, kept: kept });
    }
    return jsonRes({ ok: false, error: "mode" }, 400);
  }
  if (path === "/admin/api/custdel") {
    const uid2 = String(body.uid || "");
    if (!uid2 || uid2 === String(adminId)) return jsonRes({ ok: false, error: "bad" }, 400);
    let removed = 0;
    { const usersL = await jget(kv, "users", []); const nu = usersL.filter(function (u) { return String(u) !== uid2; });
      if (nu.length !== usersL.length) { await kv.put("users", JSON.stringify(nu)); removed++; } }
    const dk = ["bal:", "uinfo:", "orders:", "state:", "ref:stats:", "ref:joined:", "ref:referred:"];
    for (const p of dk) { try { await kv.delete(p + uid2); } catch (e) { } }
    { const bl = await jget(kv, "banned", []); const i2 = bl.indexOf(uid2); if (i2 >= 0) { bl.splice(i2, 1); await kv.put("banned", JSON.stringify(bl)); }
      const bw = await jget(kv, "bannedwipe", []); const j2 = bw.indexOf(uid2); if (j2 >= 0) { bw.splice(j2, 1); await kv.put("bannedwipe", JSON.stringify(bw)); } }
    { const sl2 = await kv.list({ prefix: "support:" });
      const preS2 = typeof kv.__mget === "function" ? await kv.__mget(sl2.keys.map(function (k) { return k.name; })) : null;
      for (const k of sl2.keys) { const m = preS2 ? pj(preS2[k.name], null) : await jget(kv, k.name, null); if (m && String(m.uid) === uid2) { await kv.delete(k.name); removed++; } } }
    { const tl2 = await kv.list({ prefix: "topup:" });
      const preT2 = typeof kv.__mget === "function" ? await kv.__mget(tl2.keys.map(function (k) { return k.name; })) : null;
      for (const k of tl2.keys) { const t = preT2 ? pj(preT2[k.name], null) : await jget(kv, k.name, null); if (t && String(t.uid) === uid2 && t.status === "pending") { await kv.delete(k.name); removed++; } } }
    { const ol2 = await kv.list({ prefix: "manual:" });
      const preO2 = typeof kv.__mget === "function" ? await kv.__mget(ol2.keys.map(function (k) { return k.name; })) : null;
      for (const k of ol2.keys) { const o = preO2 ? pj(preO2[k.name], null) : await jget(kv, k.name, null); if (o && String(o.uid) === uid2 && o.status === "pending") { await kv.delete(k.name); removed++; } } }
    await logEvent(kv, "Customer " + uid2 + " deleted via panel (" + removed + " records removed; approved top-ups and delivered orders kept)");
    return jsonRes({ ok: true, removed: removed });
  }
  if (path === "/admin/api/reply") {
    const uid2 = String(body.uid || "").replace(/\D/g, "");
    const txt = String(body.text || "").slice(0, 1000);
    if (!uid2 || !txt) return jsonRes({ ok: false, error: "missing" }, 400);
    const sentRes = await withUserBot(kv, uid2, function () { return send(uid2, tx("support.reply", { text: esc(txt) }), { reply_markup: kb([[btn(tx("menu.products"), "catalog")]]) }); });
    if (!sentRes || sentRes.ok === false) {
      return jsonRes({ ok: false, error: (sentRes && sentRes.description) ? String(sentRes.description) : "telegram_send_failed" }, 400);
    }
    if (body.sid) {
      const cleanSid = String(body.sid).replace(/^s/i, "");
      const m = await jget(kv, "support:" + cleanSid, null);
      if (m) { m.answered = true; await kv.put("support:" + cleanSid, JSON.stringify(m)); }
    }
    await logEvent(kv, "Support reply to " + uid2);
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/texts" && request.method === "POST") {
    const key = String(body.key || ""); const d = TEXT_DEFS[key];
    if (!d) return jsonRes({ ok: false, error: "Unknown text key" }, 400);
    const val = body.value === undefined || body.value === null ? "" : String(body.value);
    const lang = String(body.lang || "").trim().toLowerCase();
    if (val.trim()) { const er = validateText(key, val); if (er) return jsonRes({ ok: false, error: er }, 400); }
    await loadTexts(kv, true);
    if (lang && ["ar", "fr", "ru", "hi"].indexOf(lang) >= 0) {
      TXO_L[lang] = TXO_L[lang] || {};
      if (val.trim()) TXO_L[lang][key] = val; else delete TXO_L[lang][key];
      await kv.put("texts_lang", JSON.stringify(TXO_L));
      await logEvent(kv, "Text [" + lang + "] " + (val.trim() ? "edited" : "reset") + ": " + key);
      return jsonRes({ ok: true });
    }
    if (key === "welcome") {
      const cfg = await getConfig(kv); if (val.trim()) cfg.welcome = val; else delete cfg.welcome;
      await kv.put("config", JSON.stringify(cfg));
    } else {
      if (val.trim()) TXO[key] = val; else delete TXO[key];
      await kv.put("texts", JSON.stringify(TXO));
      applyBcOverrides();
    }
    await logEvent(kv, "Text " + (val.trim() ? "edited" : "reset") + ": " + key);
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/settings") {
    const cfg = await getConfig(kv);
    if (body.binance_id !== undefined) cfg.binance_id = String(body.binance_id).trim();
    if (body.bep20_address !== undefined) {
      const ba = String(body.bep20_address).trim();
      if (!ba) delete cfg.bep20_address;
      else if (/^0x[0-9a-fA-F]{40}$/.test(ba)) cfg.bep20_address = ba;
      else return jsonRes({ ok: false, error: "bad_address" });
    }
    if (body.solana_address !== undefined) {
      const sa2 = String(body.solana_address).trim();
      if (!sa2) delete cfg.solana_address;
      else if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sa2)) cfg.solana_address = sa2;
      else return jsonRes({ ok: false, error: "bad_address" });
    }
    if (body.btc_address !== undefined) {
      const bt = String(body.btc_address).trim();
      if (!bt) delete cfg.btc_address;
      else if (/^(bc1[a-zA-HJ-NP-Z0-9]{25,60}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(bt)) cfg.btc_address = bt;
      else return jsonRes({ ok: false, error: "bad_address" });
    }
    if (body.eth_address !== undefined) {
      const et = String(body.eth_address).trim();
      if (!et) delete cfg.eth_address;
      else if (/^0x[0-9a-fA-F]{40}$/.test(et)) cfg.eth_address = et;
      else return jsonRes({ ok: false, error: "bad_address" });
    }
    if (body.trx_address !== undefined) {
      const tr = String(body.trx_address).trim();
      if (!tr) delete cfg.trx_address;
      else if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(tr)) cfg.trx_address = tr;
      else return jsonRes({ ok: false, error: "bad_address" });
    }
    if (body.min_topup !== undefined) {
      const mt = String(body.min_topup).trim().replace(",", ".");
      if (!mt) delete cfg.min_topup_cents;
      else { const mv = parseFloat(mt); if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(mt) || !isFinite(mv) || mv < 0.01 || mv > 1000) return jsonRes({ ok: false, error: "bad_min_topup" }); cfg.min_topup_cents = Math.round(mv * 100); }
    }
    if (body.welcome !== undefined) { const w = String(body.welcome).slice(0, 1500); if (w.trim()) cfg.welcome = w; else delete cfg.welcome; }
    await kv.put("config", JSON.stringify(cfg));
    await logEvent(kv, "Settings updated");
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/password") {
    const cur = String(body.current || "");
    const next = String(body.next || "");
    if (!(await checkPassword(kv, env, cur))) return jsonRes({ ok: false, error: "wrong" }, 401);
    if (next.length < 4 || next.length > 64) return jsonRes({ ok: false, error: "weak" }, 400);
    const sb = new Uint8Array(16); crypto.getRandomValues(sb);
    const salt = [...sb].map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    const h = await sha256hex(salt + ":" + next);
    await kv.put("pwhash", salt + ":" + h);
    await logEvent(kv, "Admin password changed");
    return jsonRes({ ok: true });
  }
  if (path === "/admin/api/reset-revenue") {
    const cur = parseInt((await kv.get("revenue")) || "0", 10);
    await kv.put("revenue", "0");
    await logEvent(kv, "Profits reset: " + usd(cur) + " collected since last reset (counter zeroed)");
    return jsonRes({ ok: true, amount_cents: cur });
  }
  if (path === "/admin/api/broadcast") {
    const img = String(body.image || "").trim();
    const txt = String(body.text || "").slice(0, img ? 900 : 1500);
    const langTexts = (body.lang_texts && typeof body.lang_texts === "object") ? body.lang_texts : {};
    const langBtns = (body.lang_btns && typeof body.lang_btns === "object") ? body.lang_btns : {};
    const autoTr = !!body.auto_translate;
    const customBtnText = String(body.btn_text || "").trim().slice(0, 64);
    const customBtnAction = String(body.btn_action || "").trim().slice(0, 200);
    const customBtnStyle = String(body.btn_style || "").trim();
    if (!txt.trim() && !img && !Object.keys(langTexts).length) return jsonRes({ ok: false, error: "missing" }, 400);
    if (img && !/^https:\/\/\S+$/.test(img)) return jsonRes({ ok: false, error: "badimage" }, 400);
    const users = await getUsers(kv);
    let targets = users;
    const batch = Array.isArray(body.uids);
    if (batch) { const set = new Set(users); targets = body.uids.map(String).filter(function (x) { return set.has(x); }).slice(0, 30); }
    let sent = 0;
    const bset3 = await bannedSet(kv);
    targets = targets.filter(function (x) { return !bset3.has(String(x)); });
    await prefetchLangs(kv, targets);

    const trCache = globalThis.__BCTR || (globalThis.__BCTR = new Map()); if (trCache.size > 500) trCache.clear();
    async function trAuto(src, tl) {
      if (!src || !tl) return src;
      const ck = tl + "|" + src;
      if (trCache.has(ck)) return trCache.get(ck);
      try {
        const u = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" + encodeURIComponent(tl) + "&dt=t&q=" + encodeURIComponent(src);
        const rr = await fetch(u, { signal: AbortSignal.timeout(8000) });
        if (rr.ok) {
          const jj = await rr.json();
          const out = Array.isArray(jj && jj[0]) ? jj[0].map(function (s) { return s && s[0] ? s[0] : ""; }).join("") : "";
          if (out.trim()) {
            if (trCache.size > 400) trCache.clear();
            trCache.set(ck, out.trim());
            return out.trim();
          }
        }
      } catch (e) { }
      return src;
    }

    function buildBtnMarkup(bLabel) {
      if (bLabel && customBtnAction) {
        if (/^https?:\/\//i.test(customBtnAction)) {
          return { reply_markup: kb([[{ text: bLabel, url: customBtnAction }]]) };
        }
        return { reply_markup: kb([[btn(bLabel, customBtnAction, customBtnStyle)]]) };
      }
      if (body.invite_btn) return { reply_markup: kb([[btn("🎁 Invite friends", "referrals", "success")]]) };
      if (body.start_btn) return { reply_markup: kb([[btn("▶️ Start", "menu")]]) };
      return undefined;
    }

    for (const uid2 of targets) {
      try {
        const ul = await langOf(uid2);
        let msgText = (langTexts[ul] && String(langTexts[ul]).trim()) ? String(langTexts[ul]).trim() : txt;
        if (autoTr && msgText === txt && txt.trim()) msgText = await trAuto(txt, ul);
        let bLabel = (langBtns[ul] && String(langBtns[ul]).trim()) ? String(langBtns[ul]).trim() : customBtnText;
        if (autoTr && bLabel && bLabel === customBtnText) bLabel = await trAuto(customBtnText, ul);
        const bmk = buildBtnMarkup(bLabel);
        const extra = Object.assign({ _nt: (autoTr || !!langTexts[ul] || !!customBtnText) ? 1 : 0 }, bmk || {});
        if (!extra._nt) delete extra._nt;
        const r = img
          ? await tg("sendPhoto", Object.assign({ chat_id: uid2, photo: img, caption: msgText.trim() ? "📢 " + esc(msgText) : undefined, parse_mode: "HTML" }, extra))
          : await send(uid2, "📢 " + esc(msgText), extra);
        if (r && r.ok) sent++;
      } catch (e) { }
    }
    if (!batch) await logEvent(kv, "Broadcast sent to " + sent + " buyers" + (autoTr ? " (auto-translated)" : ""));
    else if (body.final) await logEvent(kv, "Broadcast (" + String(body.label || "selected").slice(0, 30) + ") sent to " + ((parseInt(body.total_sent, 10) || 0) + sent) + " buyers" + (img ? " with image" : "") + (autoTr ? " [multi-lang]" : ""));
    return jsonRes({ ok: true, sent: sent, tried: targets.length });
  }
  if (path === "/admin/api/stock") {
    const pid = String(body.pid || "").replace(/[^A-Za-z0-9_-]/g, "");
    if (!pid) return jsonRes({ ok: false, error: "missing_pid" }, 400);
    let items = await jget(kv, "stock:" + pid, []);
    if (!Array.isArray(items)) items = [];
    const mode = String(body.mode || "get");
    if (mode === "add") {
      const lines = Array.isArray(body.lines)
        ? body.lines.map(function (x) { return String(x || "").trim(); }).filter(Boolean)
        : String(body.text || "").split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (lines.length) {
        items = items.concat(lines.slice(0, 500));
        await kv.put("stock:" + pid, JSON.stringify(items));
        await kv.delete("catcache");
        await logEvent(kv, "Instant stock +" + lines.length + " added for " + pid + " (total " + items.length + ")");
      }
    } else if (mode === "remove") {
      const idx = parseInt(body.index, 10);
      if (idx >= 0 && idx < items.length) {
        items.splice(idx, 1);
        await kv.put("stock:" + pid, JSON.stringify(items));
        await kv.delete("catcache");
        await logEvent(kv, "Instant stock item removed from " + pid + " (left " + items.length + ")");
      }
    } else if (mode === "clear") {
      items = [];
      await kv.put("stock:" + pid, "[]");
      await kv.delete("catcache");
      await logEvent(kv, "Instant stock cleared for " + pid);
    }
    return jsonRes({ ok: true, pid: pid, count: items.length, items: items.slice(0, 200) });
  }
  if (path === "/admin/api/packs") {
    const cfgK = await getConfig(kv);
    let list = packsList(cfgK);
    const mode = String(body.mode || "list");
    if (mode === "toggle" && body.id) {
      list = list.map(function (k) { return k.id === String(body.id) ? Object.assign({}, k, { on: body.on !== false }) : k; });
      cfgK.packs = list;
      await kv.put("config", JSON.stringify(cfgK));
      await logEvent(kv, "Pack " + body.id + " turned " + (body.on !== false ? "ON" : "OFF"));
    } else if (mode === "save" && body.pack) {
      const pk = body.pack;
      const id = String(pk.id || ("k" + Date.now())).slice(0, 24);
      const name = String(pk.name || "").trim().slice(0, 60);
      const price = Math.max(1, Math.round(Number(pk.price) || 0));
      const items = Array.isArray(pk.items) ? pk.items.map(String).filter(Boolean).slice(0, 20) : [];
      if (!name || items.length < 1) return jsonRes({ ok: false, error: "bad_pack" }, 400);
      const next = { id: id, name: name, price: price, items: items, on: pk.on !== false };
      const ix = list.findIndex(function (x) { return x.id === id; });
      if (ix >= 0) list[ix] = next; else list.push(next);
      cfgK.packs = list;
      await kv.put("config", JSON.stringify(cfgK));
      await logEvent(kv, "Pack saved: " + name + " (" + usd(price) + ")");
    } else if (mode === "delete" && body.id) {
      list = list.filter(function (k) { return k.id !== String(body.id); });
      cfgK.packs = list;
      await kv.put("config", JSON.stringify(cfgK));
      await logEvent(kv, "Pack deleted: " + body.id);
    }
    return jsonRes({ ok: true, packs: list });
  }
  if (path === "/admin/api/cpm") {
    const cfgM = await getConfig(kv);
    let list = cpmList(cfgM);
    const mode = String(body.mode || "list");
    if (mode === "toggle" && body.id) {
      list = list.map(function (m) { return m.id === String(body.id) ? Object.assign({}, m, { on: body.on !== false }) : m; });
      cfgM.cpm = list;
      await kv.put("config", JSON.stringify(cfgM));
      await logEvent(kv, "Custom payment " + body.id + " turned " + (body.on !== false ? "ON" : "OFF"));
    } else if (mode === "save" && body.method) {
      const m = body.method;
      const id = String(m.id || ("c" + Date.now())).slice(0, 24);
      const name = String(m.name || "").trim().slice(0, 40);
      const addr = String(m.addr || "").trim().slice(0, 120);
      const text = String(m.text || "Send to <id>").slice(0, 500);
      const details = String(m.details || "").slice(0, 300);
      if (!name || !addr) return jsonRes({ ok: false, error: "bad_cpm" }, 400);
      const next = { id: id, name: name, addr: addr, text: text, details: details, on: m.on !== false };
      const ix = list.findIndex(function (x) { return x.id === id; });
      if (ix >= 0) list[ix] = next; else list.push(next);
      cfgM.cpm = list;
      await kv.put("config", JSON.stringify(cfgM));
      await logEvent(kv, "Custom payment saved: " + name);
    } else if (mode === "delete" && body.id) {
      list = list.filter(function (m) { return m.id !== String(body.id); });
      cfgM.cpm = list;
      await kv.put("config", JSON.stringify(cfgM));
      await logEvent(kv, "Custom payment deleted: " + body.id);
    }
    return jsonRes({ ok: true, methods: list });
  }
  if (path === "/admin/api/botconfig") {
    const mode = String(body.mode || "get");
    if (mode === "save_bot") {
      const cur = (await jget(kv, "bot_runtime_cfg", {})) || {};
      const newTok = String(body.bot_token || "").trim();
      const newStore = String(body.store_name || "").trim().slice(0, 60);
      let newUser = String(body.bot_username || "").replace(/^@/, "").trim().slice(0, 64);
      let webhookOk = null;

      if (newTok) {
        if (!/^\d{6,15}:[A-Za-z0-9_-]{20,}$/.test(newTok)) {
          return jsonRes({ ok: false, error: "invalid_bot_token_format" }, 400);
        }
        try {
          const meRes = await fetch("https://api.telegram.org/bot" + newTok + "/getMe");
          const meJson = await meRes.json();
          if (!meJson || !meJson.ok || !meJson.result) {
            return jsonRes({ ok: false, error: "telegram_rejected_token" }, 400);
          }
          if (!newUser && meJson.result.username) newUser = String(meJson.result.username);
          if (!newStore && meJson.result.first_name) newStore = String(meJson.result.first_name).trim().slice(0, 64);
        } catch (e) {
          return jsonRes({ ok: false, error: "telegram_unreachable" }, 500);
        }
        cur.bot_token = newTok;
        BOT_TOKEN = newTok;
        API = "https://api.telegram.org/bot" + BOT_TOKEN;

        // Auto-register webhook for the new bot token immediately!
        try {
          const whUrl = "https://" + url.host + "/webhook/" + WEBHOOK_SECRET;
          const whRes = await fetch(API + "/setWebhook", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: whUrl, secret_token: WEBHOOK_SECRET, max_connections: 100 }),
          });
          const whJson = await whRes.json();
          webhookOk = !!(whJson && whJson.ok);
        } catch (e) { webhookOk = false; }
      }
      if (newStore) {
        cur.store_name = newStore;
        STORE_NAME = newStore;
        // Also update the actual Telegram Bot Display Name via setMyName!
        try {
          await fetch(API + "/setMyName", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: newStore.slice(0, 64) }),
          });
        } catch (e) { }
      }
      if (newUser) { cur.bot_username = newUser; BOT_USERNAME = newUser; }
      await kv.put("bot_runtime_cfg", JSON.stringify(cur));
      await logEvent(kv, "Bot runtime config updated (@" + BOT_USERNAME + ", store=" + STORE_NAME + (newTok ? ", token swapped!" : "") + ")");
      return jsonRes({
        ok: true,
        store_name: STORE_NAME,
        bot_username: BOT_USERNAME,
        token_masked: BOT_TOKEN.slice(0, 10) + "..." + BOT_TOKEN.slice(-6),
        webhook_ok: webhookOk
      });
    }
    if (mode === "save_admins") {
      const rawList = Array.isArray(body.admins)
        ? body.admins.map(String)
        : String(body.admins_csv || "").split(/[\s,]+/);
      const clean = [];
      for (const x of rawList) {
        const id = String(x || "").replace(/\D/g, "");
        if (id.length >= 5 && clean.indexOf(id) < 0) clean.push(id);
      }
      if (!clean.length) return jsonRes({ ok: false, error: "need_at_least_one_admin" }, 400);
      await kv.put("admin", clean.join(","));
      try { ADMC.clear(); } catch (e) { }
      await logEvent(kv, "Admin IDs updated: " + clean.join(", "));
      return jsonRes({ ok: true, admins: clean });
    }
    const adminsNow = await getAdminIds(kv);
    return jsonRes({
      ok: true,
      store_name: STORE_NAME,
      bot_username: BOT_USERNAME,
      token_masked: BOT_TOKEN.length > 16 ? (BOT_TOKEN.slice(0, 10) + "..." + BOT_TOKEN.slice(-6)) : "set",
      admins: adminsNow,
      public_url: "https://" + url.host
    });
  }
  if (path === "/admin/api/wipe") {
    const target = String(body.target || "").trim().toLowerCase();
    const delPref = async function (p) { if (typeof kv.__delprefix === "function") await kv.__delprefix(p); };
    if (target === "users") {
      await kv.put("users", "[]");
      await kv.put("banned", "[]");
      await kv.put("bannedwipe", "[]");
      for (const p of ["bal:", "uinfo:", "orders:", "state:", "dead:", "reftop:", "reftopchk:", "fbdone:", "refcr:"]) await delPref(p);
      await logEvent(kv, "WIPE: All users & balances cleared");
      return jsonRes({ ok: true, wiped: "users" });
    }
    if (target === "products") {
      await kv.put("prods", "[]");
      await kv.put("prodcount", "0");
      await kv.delete("catcache");
      await delPref("prod:");
      await delPref("stock:");
      await logEvent(kv, "WIPE: All products & stock cleared");
      return jsonRes({ ok: true, wiped: "products" });
    }
    if (target === "support") {
      await delPref("support:");
      await kv.put("supportcount", "0");
      await logEvent(kv, "WIPE: All support tickets cleared");
      return jsonRes({ ok: true, wiped: "support" });
    }
    if (target === "topups") {
      await delPref("topup:");
      await logEvent(kv, "WIPE: All top-up records cleared");
      return jsonRes({ ok: true, wiped: "topups" });
    }
    if (target === "orders") {
      await delPref("manual:");
      await delPref("orders:");
      await kv.put("sales", "0");
      await kv.put("revenue", "0");
      await logEvent(kv, "WIPE: All orders & counters cleared");
      return jsonRes({ ok: true, wiped: "orders" });
    }
    if (target === "refs") {
      await delPref("ref:");
      await delPref("refcr:");
      await logEvent(kv, "WIPE: All referral records cleared");
      return jsonRes({ ok: true, wiped: "refs" });
    }
    if (target === "logs") {
      await kv.put("logs", "[]");
      return jsonRes({ ok: true, wiped: "logs" });
    }
    if (target === "all") {
      await kv.put("users", "[]"); await kv.put("banned", "[]"); await kv.put("bannedwipe", "[]");
      await kv.put("prods", "[]"); await kv.put("prodcount", "0"); await kv.delete("catcache");
      await kv.put("sales", "0"); await kv.put("revenue", "0"); await kv.put("supportcount", "0"); await kv.put("logs", "[]");
      for (const p of ["prod:", "stock:", "bal:", "uinfo:", "orders:", "state:", "dead:", "topup:", "manual:", "support:", "ref:", "refcr:", "reftop:", "reftopchk:", "fbdone:"]) await delPref(p);
      try { await kv.__sql("DELETE FROM withdrawals"); } catch (e) { }
      await logEvent(kv, "WIPE: Full store data reset (admin, token & settings preserved)");
      return jsonRes({ ok: true, wiped: "all" });
    }
    return jsonRes({ ok: false, error: "bad_target" }, 400);
  }
  if (path === "/admin/api/restore") {
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!rows.length) return jsonRes({ ok: false, error: "empty_backup" }, 400);
    const safePairs = [];
    for (const r of rows) {
      const k = String((r && r.key) || "");
      if (!k || k.indexOf("apptok:") === 0 || k === "applogin" || k === "admin") continue;
      safePairs.push([k, String(r.value == null ? "" : r.value)]);
    }
    if (safePairs.length && typeof kv.__mbatch === "function") await kv.__mbatch(safePairs);
    await kv.delete("catcache");
    await logEvent(kv, "Backup restored: " + safePairs.length + " records");
    return jsonRes({ ok: true, restored: safePairs.length });
  }
  if (path === "/admin/api/forcejoin") {
    const cfg = await getConfig(kv);
    if (String(body.mode || "get") === "save") {
      cfg.fj_on = body.on === true || body.on === 1 || body.on === "1";
      const chs = Array.isArray(body.channels) ? body.channels : [];
      cfg.fj_channels = chs.map(function (c) {
        const cid = String((c && c.chat_id) || "").trim();
        const title = String((c && c.title) || cid).trim().slice(0, 60);
        const u = String((c && c.url) || "").trim().slice(0, 200);
        return { chat_id: cid, title: title, url: u };
      }).filter(function (c) { return !!c.chat_id; }).slice(0, 10);
      await kv.put("config", JSON.stringify(cfg));
      await logEvent(kv, "Force Join " + (cfg.fj_on ? "ON" : "OFF") + " (" + cfg.fj_channels.length + " channels)");
    }
    return jsonRes({ ok: true, on: cfg.fj_on === true, channels: Array.isArray(cfg.fj_channels) ? cfg.fj_channels : [] });
  }
  if (path === "/admin/api/followup") {
    const cfg = await getConfig(kv);
    if (String(body.mode || "get") === "save") {
      cfg.fu = {
        on: body.on === true || body.on === 1 || body.on === "1",
        hours: Math.max(1, Math.min(720, parseInt(body.hours, 10) || 24)),
        pct: Math.max(0, Math.min(90, parseInt(body.pct, 10) || 10)),
        msg: String(body.msg || "").trim().slice(0, 800)
      };
      await kv.put("config", JSON.stringify(cfg));
      await logEvent(kv, "Auto-followup " + (cfg.fu.on ? "ON" : "OFF") + " (" + cfg.fu.hours + "h, -" + cfg.fu.pct + "%)");
    }
    const fu = cfg.fu || { on: false, hours: 24, pct: 10, msg: "" };
    return jsonRes({ ok: true, on: !!fu.on, hours: fu.hours || 24, pct: fu.pct != null ? fu.pct : 10, msg: fu.msg || "" });
  }
  if (path === "/admin/api/verifytx") {
    const txid = String(body.txid || "").trim();
    const net = String(body.net || "").toLowerCase();
    if (txid.length < 16) return jsonRes({ ok: false, error: "short_txid" }, 400);
    try {
      if (net.indexOf("bep") >= 0 || net.indexOf("bsc") >= 0 || (/^0x[0-9a-fA-F]{64}$/.test(txid) && net.indexOf("eth") < 0)) {
        const r = await fetch("https://bsc-dataseed.binance.org", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txid] }),
          signal: AbortSignal.timeout(8000)
        });
        const j = await r.json();
        const rc = j && j.result;
        if (!rc) return jsonRes({ ok: true, confirmed: false, summary: "❌ المعاملة غير موجودة على شبكة BSC (BEP20)" });
        const okSt = rc.status === "0x1";
        let usdtInfo = "";
        for (const lg of (rc.logs || [])) {
          if (String(lg.address || "").toLowerCase() === "0x55d398326f99059ff775485246999027b3197955" && lg.topics && lg.topics.length >= 3) {
            const toAddr = "0x" + String(lg.topics[2]).slice(-40);
            const val = parseInt(lg.data || "0x0", 16) / 1e18;
            usdtInfo = " | USDT: $" + val.toFixed(2) + " -> " + toAddr.slice(0, 10) + "...";
          }
        }
        return jsonRes({ ok: true, confirmed: okSt, summary: (okSt ? "✅ مؤكدة على BSC (BEP20)" : "❌ فشلت المعاملة على BSC") + usdtInfo });
      }
      if (net.indexOf("trx") >= 0 || net.indexOf("tron") >= 0) {
        const r = await fetch("https://api.trongrid.io/wallet/gettransactioninfobyid", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ value: txid }),
          signal: AbortSignal.timeout(8000)
        });
        const j = await r.json();
        if (!j || !j.id) return jsonRes({ ok: true, confirmed: false, summary: "❌ المعاملة غير موجودة على شبكة Tron" });
        const okSt = !j.receipt || j.receipt.result === "SUCCESS" || !j.receipt.result;
        return jsonRes({ ok: true, confirmed: okSt, summary: okSt ? "✅ مؤكدة على شبكة Tron (Block #" + (j.blockNumber || "-") + ")" : "❌ فشلت المعاملة على Tron" });
      }
      if (net.indexOf("sol") >= 0) {
        const r = await fetch("https://api.mainnet-beta.solana.com", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [[txid], { searchTransactionHistory: true }] }),
          signal: AbortSignal.timeout(8000)
        });
        const j = await r.json();
        const st = j && j.result && j.result.value && j.result.value[0];
        if (!st) return jsonRes({ ok: true, confirmed: false, summary: "❌ المعاملة غير موجودة على شبكة Solana" });
        const okSt = !st.err && (st.confirmationStatus === "finalized" || st.confirmationStatus === "confirmed");
        return jsonRes({ ok: true, confirmed: okSt, summary: okSt ? "✅ مؤكدة على Solana (" + st.confirmationStatus + ")" : "❌ خطأ أو غير مؤكدة على Solana" });
      }
      if (net.indexOf("btc") >= 0 || net.indexOf("bit") >= 0) {
        const r = await fetch("https://blockstream.info/api/tx/" + encodeURIComponent(txid), { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return jsonRes({ ok: true, confirmed: false, summary: "❌ المعاملة غير موجودة على شبكة Bitcoin" });
        const j = await r.json();
        const okSt = !!(j.status && j.status.confirmed);
        return jsonRes({ ok: true, confirmed: okSt, summary: okSt ? "✅ مؤكدة على Bitcoin (Block #" + j.status.block_height + ")" : "⏳ موجودة في Mempool وبانتظار التأكيد" });
      }
      return jsonRes({ ok: true, confirmed: false, summary: "ℹ فحص الشبكة غير محدد — تأكد من نوع الشبكة أو افحصها يدوياً" });
    } catch (e) {
      return jsonRes({ ok: true, confirmed: false, summary: "⚠ تعذر الاتصال بالبلوكشين مؤقتاً: " + String(e && e.message || "").slice(0, 60) });
    }
  }
  // Trust Wallet 12-word BIP39/BIP44/BIP84/SLIP-0010 Generator + Persistent Vault + 1-Click Bot Address Installer
  if (path === "/admin/api/walletvault") {
    const mode = String(body.mode || "list");
    let vault = await jget(kv, "wallets:vault", []);
    if (!Array.isArray(vault)) vault = [];
    const cfg = await getConfig(kv);

    if (mode === "generate") {
      try {
        const gen = generateTrustWallet();
        return jsonRes({
          ok: true,
          preview: {
            mnemonic: gen.mnemonic,
            words: gen.mnemonic.split(" "),
            addresses: gen.addresses
          }
        });
      } catch (e) {
        return jsonRes({ ok: false, error: "gen_failed: " + String(e && e.message || e).slice(0, 80) }, 500);
      }
    }

    if (mode === "apply") {
      try {
        const targetId = String(body.id || "").trim();
        let entry = null;
        if (targetId) {
          entry = vault.find(function (w) { return w && w.id === targetId; }) || null;
          if (!entry) return jsonRes({ ok: false, error: "wallet_not_found" }, 404);
          if (entry.mnemonic) entry.addresses = deriveTrustWalletAddresses(entry.mnemonic);
        } else {
          const phrase = String(body.mnemonic || "").trim().replace(/\s+/g, " ");
          const wArr = phrase.split(" ").filter(Boolean);
          if (wArr.length !== 12 && wArr.length !== 24) return jsonRes({ ok: false, error: "invalid_mnemonic" }, 400);
          const derived = deriveTrustWalletAddresses(phrase);
          const existing = vault.find(function (w) { return w && w.mnemonic === phrase; });
          if (existing) {
            entry = existing;
            if (body.label) entry.label = String(body.label).trim().slice(0, 40);
          } else {
            entry = {
              id: "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
              label: String(body.label || ("محفظة #" + (vault.length + 1))).trim().slice(0, 40),
              mnemonic: phrase,
              addresses: derived,
              created_at: Date.now(),
              active: false
            };
            vault.unshift(entry);
          }
        }
        const applyToBot = body.apply_to_bot !== false;
        if (applyToBot) {
          const oldCfg = Object.assign({}, cfg);
          const a = entry.addresses || {};
          cfg.bep20_address = a.bep20_address;
          cfg.eth_address = a.eth_address;
          cfg.trx_address = a.trx_address;
          cfg.solana_address = a.solana_address;
          cfg.btc_address = a.btc_address;
          vault.forEach(function (w) { if (w) w.active = (w.id === entry.id); });
          await kv.put("config", JSON.stringify(cfg));
          await auditCfg(adminId, "Trust Wallet Vault", oldCfg, cfg);
          await logEvent(kv, "Trust Wallet applied to bot (" + entry.label + "): BEP20=" + String(a.bep20_address || "").slice(0, 10) + "...");
        }
        await kv.put("wallets:vault", JSON.stringify(vault));
        return jsonRes({ ok: true, wallet: entry, wallets: vault, applied: applyToBot });
      } catch (e) {
        return jsonRes({ ok: false, error: "apply_failed: " + String(e && e.message || e).slice(0, 80) }, 500);
      }
    }

    if (mode === "delete") {
      const delId = String(body.id || "").trim();
      vault = vault.filter(function (w) { return w && w.id !== delId; });
      await kv.put("wallets:vault", JSON.stringify(vault));
      await logEvent(kv, "Removed wallet entry from vault (" + delId + ")");
      return jsonRes({ ok: true, wallets: vault });
    }

    const enrichedVault = vault.map(function (w) {
      if (!w || !w.mnemonic) return w;
      try {
        const freshAddrs = deriveTrustWalletAddresses(w.mnemonic);
        const leg = deriveSolanaLegacyRecovery(w.mnemonic);
        return Object.assign({}, w, { addresses: freshAddrs, legacy_sol: leg });
      } catch (e) { return w; }
    });
    return jsonRes({
      ok: true,
      wallets: enrichedVault,
      current: {
        bep20_address: cfg.bep20_address || "",
        eth_address: cfg.eth_address || "",
        trx_address: cfg.trx_address || "",
        solana_address: cfg.solana_address || "",
        btc_address: cfg.btc_address || ""
      }
    });
  }

  // Multi-Bot Manager: run unlimited Telegram bots simultaneously on the same store & server
  if (path === "/admin/api/bots") {
    const mode = String(body.mode || "list");
    const cfg = await getConfig(kv);
    if (!Array.isArray(cfg.bots)) cfg.bots = [];
    const maskTok = function (t) {
      const s = String(t || "");
      return s.length > 16 ? (s.slice(0, 10) + "..." + s.slice(-6)) : "set";
    };
    const safeList = function () {
      return {
        primary: {
          id: "primary",
          username: BOT_USERNAME,
          name: STORE_NAME,
          active: true,
          token_masked: maskTok(BOT_TOKEN)
        },
        bots: cfg.bots.map(function (b) {
          return {
            id: b.id,
            username: b.username || "",
            name: b.name || "",
            active: b.active !== false,
            added_at: b.added_at || 0,
            token_masked: maskTok(b.token)
          };
        })
      };
    };

    if (mode === "add") {
      const tok = String(body.token || "").trim();
      if (!/^\d{5,15}:[A-Za-z0-9_-]{20,}$/.test(tok)) return jsonRes({ ok: false, error: "bad_token_format" }, 400);
      if (tok === BOT_TOKEN || cfg.bots.some(function (b) { return b && b.token === tok; })) {
        return jsonRes({ ok: false, error: "bot_already_exists" }, 400);
      }
      try {
        const gmR = await fetch("https://api.telegram.org/bot" + tok + "/getMe");
        const gm = await gmR.json();
        if (!gm || !gm.ok || !gm.result) return jsonRes({ ok: false, error: "invalid_telegram_token" }, 400);
        const bid = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 4);
        const whUrl = "https://" + url.host + "/webhook/" + WEBHOOK_SECRET + "/" + bid;
        const whR = await fetch("https://api.telegram.org/bot" + tok + "/setWebhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: whUrl, secret_token: WEBHOOK_SECRET, max_connections: 100 })
        });
        const whJ = await whR.json();
        if (!whJ || !whJ.ok) return jsonRes({ ok: false, error: "webhook_failed: " + String((whJ && whJ.description) || "") }, 400);
        const customName = String(body.name || "").trim().slice(0, 64);
        if (customName) {
          try {
            await fetch("https://api.telegram.org/bot" + tok + "/setMyName", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: customName })
            });
          } catch (e) { }
        }
        const newBot = {
          id: bid,
          token: tok,
          username: String(gm.result.username || ""),
          name: customName || String(gm.result.first_name || gm.result.username || "Bot"),
          active: true,
          added_at: Date.now()
        };
        cfg.bots.push(newBot);
        await kv.put("config", JSON.stringify(cfg));
        await logEvent(kv, "Multi-Bot added: @" + newBot.username + " (" + bid + ")");
        return jsonRes(Object.assign({ ok: true, added: { id: newBot.id, username: newBot.username, name: newBot.name } }, safeList()));
      } catch (e) {
        return jsonRes({ ok: false, error: String(e && e.message || e).slice(0, 80) }, 500);
      }
    }

    if (mode === "toggle") {
      const bid = String(body.id || "").trim();
      const b = cfg.bots.find(function (x) { return x && x.id === bid; });
      if (!b) return jsonRes({ ok: false, error: "not_found" }, 404);
      const nextActive = body.active !== undefined ? !!body.active : (b.active === false);
      try {
        if (nextActive) {
          const whUrl = "https://" + url.host + "/webhook/" + WEBHOOK_SECRET + "/" + bid;
          await fetch("https://api.telegram.org/bot" + b.token + "/setWebhook", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: whUrl, secret_token: WEBHOOK_SECRET, max_connections: 100 })
          });
        } else {
          await fetch("https://api.telegram.org/bot" + b.token + "/deleteWebhook", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ drop_pending_updates: false })
          });
        }
        b.active = nextActive;
        await kv.put("config", JSON.stringify(cfg));
        await logEvent(kv, "Multi-Bot @" + b.username + " " + (nextActive ? "STARTED" : "STOPPED"));
        return jsonRes(Object.assign({ ok: true }, safeList()));
      } catch (e) {
        return jsonRes({ ok: false, error: String(e && e.message || e).slice(0, 80) }, 500);
      }
    }

    if (mode === "rename") {
      const bid = String(body.id || "").trim();
      const newName = String(body.name || "").trim().slice(0, 64);
      const b = cfg.bots.find(function (x) { return x && x.id === bid; });
      if (!b || !newName) return jsonRes({ ok: false, error: "bad" }, 400);
      try {
        await fetch("https://api.telegram.org/bot" + b.token + "/setMyName", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: newName })
        });
        b.name = newName;
        await kv.put("config", JSON.stringify(cfg));
        return jsonRes(Object.assign({ ok: true }, safeList()));
      } catch (e) {
        return jsonRes({ ok: false, error: String(e && e.message || e).slice(0, 80) }, 500);
      }
    }

    if (mode === "delete") {
      const bid = String(body.id || "").trim();
      const b = cfg.bots.find(function (x) { return x && x.id === bid; });
      if (!b) return jsonRes({ ok: false, error: "not_found" }, 404);
      try {
        await fetch("https://api.telegram.org/bot" + b.token + "/deleteWebhook", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ drop_pending_updates: false })
        });
      } catch (e) { }
      cfg.bots = cfg.bots.filter(function (x) { return x && x.id !== bid; });
      await kv.put("config", JSON.stringify(cfg));
      await logEvent(kv, "Multi-Bot deleted: @" + (b.username || bid));
      return jsonRes(Object.assign({ ok: true }, safeList()));
    }

    return jsonRes(Object.assign({ ok: true }, safeList()));
  }

  // Customizable Gift Box Admin API (prizes + exact drop-rate %)
  if (path === "/admin/api/giftbox") {
    const mode = String(body.mode || "get");
    const cfg = await getConfig(kv);
    if (mode === "save") {
      const rawPrizes = Array.isArray(body.prizes) ? body.prizes : [];
      const cleanPrizes = rawPrizes.map(function (p) {
        return {
          cents: Math.max(0, Math.min(100000, Math.round(Number(p && p.cents) || 0))),
          weight: Math.max(0, Math.min(100000, Number(p && p.weight) || 0))
        };
      }).filter(function (p) { return p.weight > 0; }).slice(0, 20);
      if (!cleanPrizes.length) return jsonRes({ ok: false, error: "need_at_least_one_prize" }, 400);
      cfg.giftbox = {
        on: body.on === true || body.on === 1 || body.on === "1",
        cooldown_hours: Math.max(1, Math.min(720, parseInt(body.cooldown_hours, 10) || 24)),
        min_refs: Math.max(0, Math.min(100, parseInt(body.min_refs, 10) || 0)),
        prizes: cleanPrizes
      };
      await kv.put("config", JSON.stringify(cfg));
      globalThis.__PM_AT = 0;
      await logEvent(kv, "Gift Box updated: " + (cfg.giftbox.on ? "ON" : "OFF") + " (" + cleanPrizes.length + " prizes, " + cfg.giftbox.cooldown_hours + "h)");
    } else if (mode === "reset_user") {
      const ruid = String(body.uid || "").replace(/\D/g, "");
      if (ruid) await kv.delete("gb:last:" + ruid);
    }
    const g = gbCfg(cfg);
    const stats = await jget(kv, "gb:stats", { opens: 0, total_given_cents: 0 });
    return jsonRes({ ok: true, giftbox: g, stats: stats });
  }

  // Smart FAQ Auto-Responder Admin API (ON/OFF + 5-language Q&A items)
  if (path === "/admin/api/faq") {
    const mode = String(body.mode || "get");
    const cfg = await getConfig(kv);
    if (mode === "save") {
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const cleanItems = rawItems.map(function (it, idx) {
        const cleanMap = function (m) {
          const out = {};
          for (const l of ["ar", "en", "fr", "ru", "hi"]) {
            const v = m && typeof m === "object" ? String(m[l] || "").trim().slice(0, 1200) : (l === "ar" ? String(m || "").trim().slice(0, 1200) : "");
            if (v) out[l] = v;
          }
          return out;
        };
        return {
          id: String((it && it.id) || ("f" + (idx + 1))).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || ("f" + (idx + 1)),
          q: cleanMap(it && it.q),
          a: cleanMap(it && it.a)
        };
      }).filter(function (it) { return Object.keys(it.q).length > 0 && Object.keys(it.a).length > 0; }).slice(0, 15);
      cfg.faq = {
        on: body.on === true || body.on === 1 || body.on === "1",
        items: cleanItems
      };
      await kv.put("config", JSON.stringify(cfg));
      await logEvent(kv, "Smart FAQ updated: " + (cfg.faq.on ? "ON" : "OFF") + " (" + cleanItems.length + " items)");
    }
    return jsonRes({ ok: true, faq: faqCfg(cfg) });
  }

  return jsonRes({ ok: false, error: "notfound" }, 404);
}

const APP_VERSION_CODE = 28;
const APP_VERSION_NAME = "12.5";

// ---------- D1-backed KV-compatible store (STORE_DB) ----------
// Same get/put/delete/list surface as Workers KV, so the whole bot keeps working unchanged.
// Values are stored as TEXT; binary values (the APK) are base64 (marker prefix "b64:").
// expirationTtl is honored via the exp column (checked on read).
const __KVC = new Map();
const __SEEN_UPDATES = new Set();
const __KVTTLS = { texts: 60000, config: 10000, statcfg: 30000, prods: 10000, catcache: 30000, feat: 30000 };
function __KVTTL(k) { k = String(k); if (__KVTTLS[k]) return __KVTTLS[k]; if (/^(prod|prc|hide):/.test(k)) return 10000; return 0; }
function __kvcSet(k, row) { if (__KVC.size > 1500) __KVC.clear(); __KVC.set(k, { ts: Date.now(), row: row }); }
function d1kv(db) {
  const __KVONCE = new Map();
  const B64 = "b64:";
  function b64enc(buf) {
    const b = new Uint8Array(buf); let s = "";
    for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
    return btoa(s);
  }
  function b64dec(s) {
    const bin = atob(s); const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return b.buffer;
  }
  let ready = null;
  function init() {
    if (globalThis.__KVREADY) return;
    if (!ready) ready = db.prepare("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, exp INTEGER)").run().then(function () { globalThis.__KVREADY = true; }).catch(function (e) { ready = null; throw e; });
    return ready;
  }
  return {
    async prefetch(keys) {
      const want = []; const seen = {};
      for (const k0 of (keys || [])) {
        const k = String(k0); if (seen[k]) continue; seen[k] = 1;
        const t = __KVTTL(k);
        if (t) { const e = __KVC.get(k); if (e && (Date.now() - e.ts) < t) continue; }
        if (__KVONCE.has(k)) continue;
        want.push(k);
      }
      if (!want.length) return;
      await init();
      const ph = want.map(function (_, i) { return "?" + (i + 1); }).join(",");
      let rows = [];
      try { const st = db.prepare("SELECT key, value, exp FROM kv WHERE key IN (" + ph + ")"); const rs = await st.bind.apply(st, want).all(); rows = (rs && rs.results) || []; } catch (e) { return; }
      const got = {}; for (const row of rows) got[String(row.key)] = row;
      for (const k of want) { const row = got[k] || null; const t = __KVTTL(k); if (t && row) __kvcSet(k, row); else __KVONCE.set(k, row); }
    },
    async __row(key) {
      await init();
      return await db.prepare("SELECT value, exp FROM kv WHERE key = ?1").bind(String(key)).first();
    },
    async get(key, type) {
      const __t = __KVTTL(key), __k = String(key);
      if (__KVONCE.has(__k)) { const __r = __KVONCE.get(__k); __KVONCE.delete(__k); if (!__r) return null; if (__r.exp && __r.exp < Date.now()) return null; return this.__dec(__r, type); }
      let row = null;
      if (__t) { const __e = __KVC.get(__k); if (__e && (Date.now() - __e.ts) < __t) row = __e.row; else { row = await this.__row(key); if (row) __kvcSet(__k, row); } }
      else row = await this.__row(key);
      if (!row) return null;
      if (row.exp && row.exp < Date.now()) return null;
      return this.__dec(row, type);
    },
    __dec(row, type) {
      const v = row.value;
      if (type === "json") { if (typeof v !== "string" || v.slice(0, 4) === B64) return null; try { return JSON.parse(v); } catch (e) { return null; } }
      if (type === "arrayBuffer") { if (typeof v === "string" && v.slice(0, 4) === B64) return b64dec(v.slice(4)); return new TextEncoder().encode(v).buffer; }
      if (type === "text" || !type) { if (typeof v === "string" && v.slice(0, 4) === B64) return null; return v; }
      if (type === "stream") { const buf = typeof v === "string" && v.slice(0, 4) === B64 ? b64dec(v.slice(4)) : new TextEncoder().encode(v).buffer; return new Response(buf).body; }
      return v;
    },
    async put(key, value, opts) {
      __KVC.delete(String(key));
      __KVONCE.delete(String(key));
      globalThis.__PM_AT = 0; globalThis.__KBS_AT = 0;
      await init();
      let v, exp = null;
      if (typeof value === "string") v = value;
      else if (value instanceof ArrayBuffer) v = B64 + b64enc(value);
      else if (value instanceof Uint8Array) v = B64 + b64enc(value.buffer);
      else if (value && typeof value.getReader === "function") v = B64 + b64enc(await new Response(value).arrayBuffer());
      else v = String(value);
      if (opts && opts.expirationTtl) exp = Date.now() + opts.expirationTtl * 1000;
      else if (opts && opts.expiration) exp = opts.expiration * 1000;
      await db.prepare("INSERT INTO kv (key, value, exp) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, exp=excluded.exp").bind(String(key), v, exp).run();
    },
    async delete(key) {
      __KVC.delete(String(key));
      __KVONCE.delete(String(key));
      globalThis.__PM_AT = 0; globalThis.__KBS_AT = 0;
      await init();
      await db.prepare("DELETE FROM kv WHERE key = ?1").bind(String(key)).run();
    },
    async list(opts) {
      await init();
      const prefix = (opts && opts.prefix) || "";
      const limit = Math.min((opts && opts.limit) || 1000, 1000);
      const rs = await db.prepare("SELECT key FROM kv WHERE key >= ?1 AND key < ?2 ORDER BY key LIMIT ?3").bind(prefix, prefix + "\u{10FFFF}", limit).all();
      return { keys: (rs.results || []).map(function (r) { return { name: r.key }; }), list_complete: true, cursor: "" };
    },
    async __sql(sql) {
      await init();
      const st = db.prepare(sql);
      const p = Array.prototype.slice.call(arguments, 1);
      return p.length ? await st.bind.apply(st, p).run() : await st.run();
    },
    async __sqlAll(sql) {
      await init();
      const st = db.prepare(sql);
      const p = Array.prototype.slice.call(arguments, 1);
      return p.length ? await st.bind.apply(st, p).all() : await st.all();
    },
    async __delprefix(prefix) {
      await init();
      await db.prepare("DELETE FROM kv WHERE key >= ?1 AND key < ?2").bind(String(prefix), String(prefix) + "\u{10FFFF}").run();
    },
    async __mget(keys) {
      await init();
      const out = {}; const now = Date.now();
      for (let i = 0; i < keys.length; i += 90) {
        const chunk = keys.slice(i, i + 90).map(String);
        if (!chunk.length) continue;
        const ph = chunk.map(function (_, j) { return "?" + (j + 1); }).join(",");
        const stmt = db.prepare("SELECT key, value, exp FROM kv WHERE key IN (" + ph + ")");
        const rs = await stmt.bind.apply(stmt, chunk).all();
        const rows = rs.results || [];
        for (let j = 0; j < rows.length; j++) { const r = rows[j]; if (!r.exp || r.exp >= now) out[r.key] = r.value; }
      }
      return out;
    },
    async __mbatch(pairs) {
      await init();
      const stmts = pairs.map(function (pr) {
        return db.prepare("INSERT INTO kv (key, value, exp) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, exp=excluded.exp").bind(String(pr[0]), String(pr[1]), null);
      });
      for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
    }
  };
}

export default {
  async fetch(request, env0, ctx) {
    ACTOR_UID = null;
    const kvp = bustKV(d1kv(env0.STORE_DB));
    DBGX = kvp; DEADKV = kvp;
    const env = Object.assign({}, env0, { STORE_KV: kvp });
    await loadTexts(kvp);
    { const pp = new URL(request.url).pathname; MTAG = pp.indexOf("/webhook/") === 0 ? "webhook" : pp === "/admin/api/state" ? "admin-state" : pp.indexOf("/admin") === 0 ? "admin-other" : "other"; }
    const res = await this.fetchInner(request, env);
    try { await kvp.__flush(); } catch (e) { }
    return res;
  },
  async fetchInner(request, env) {
    const url = new URL(request.url);
    if (url.pathname.indexOf("/art/") === 0 && request.method === "GET") {
      const akey = "art:" + url.pathname.slice(5).replace(/[^a-z0-9-]/g, "").slice(0, 40);
      const ab64 = akey.length > 4 ? await env.STORE_KV.get(akey) : null;
      if (!ab64) return new Response("not found", { status: 404 });
      const abin = Uint8Array.from(atob(ab64), function (ch) { return ch.charCodeAt(0); });
      return new Response(abin, { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" } });
    }
    const __secValid = !!(WEBHOOK_SECRET && WEBHOOK_SECRET !== "[REDACTED]" && WEBHOOK_SECRET.length >= 16);
    if (__secValid && url.pathname === "/seed/" + WEBHOOK_SECRET) {
      try {
        return await handleSeed(request, env.STORE_KV);
      } catch (e) {
        return new Response("seed error", { status: 500 });
      }
    }
    if (url.pathname === "/admin" || url.pathname === "/admin/" || url.pathname === "/admin/old" || url.pathname.startsWith("/admin/api/")) {
      try {
        const resA = await handleAdmin(request, env, url);
        if (request.method === "POST" && !/\/(applogin|cloudflare|app-link)$/.test(url.pathname)) { try { await env.STORE_KV.put("adminver", String(Date.now())); const pp2 = url.pathname; if (/\/(product|bulkprice|delete|order|folders-order)$/.test(pp2)) await env.STORE_KV.put("adminver_p", String(Date.now())); if (/\/(balance|topup)$/.test(pp2)) await env.STORE_KV.put("adminver_u", String(Date.now())); } catch (e2) { } }
        return resA;
      } catch (e) {
        return new Response("admin error", { status: 500 });
      }
    }
    if (url.pathname.indexOf("/app/dl/") === 0 && request.method === "GET") {
      try {
        const dk = url.pathname.slice(8).replace(/\.apk$/, "");
        if (!/^[0-9a-f]{32}$/.test(dk)) return new Response("not found", { status: 404 });
        const got = await env.STORE_KV.get("dl:" + dk);
        if (!got) return new Response("not found", { status: 404 });
        try { await env.STORE_KV.delete("dl:" + dk); } catch (e) { }
        const bytes = await env.STORE_KV.get("apk:latest", "arrayBuffer");
        if (!bytes) return new Response("no build uploaded yet", { status: 404 });
        return new Response(bytes, { headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": 'attachment; filename="GeminiStoreAdmin-v' + APP_VERSION_NAME + '.apk"', "cache-control": "no-store" } });
      } catch (e) { return new Response("download error", { status: 500 }); }
    }
    // Telegram keeps an old "Shop" web-app menu button that only BotFather can remove. Until it is removed, tapping it just opens the Products list in the chat.
    if (url.pathname === "/app" || url.pathname === "/app/") {
      return new Response('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="https://telegram.org/js/telegram-web-app.js"></script><body style="font-family:sans-serif;text-align:center;padding:40px;color:#555">Opening Products...<script>var t=window.Telegram&&window.Telegram.WebApp;if(t){t.openTelegramLink("https://t.me/" + ' + JSON.stringify(BOT_USERNAME) + ' + "?start=catalog");setTimeout(function(){t.close();},300);}</script>', { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (request.method === "POST" && __secValid && url.pathname === "/import-d1/" + WEBHOOK_SECRET) {
      const hdrI = String(request.headers.get("x-telegram-bot-api-secret-token") || "");
      if (!constEq(hdrI, WEBHOOK_SECRET)) return new Response("forbidden", { status: 403 });
      try {
        const payload = await request.json();
        const items = payload.items || [];
        let n = 0;
        for (let i = 0; i < items.length; i += 20) {
          await Promise.all(items.slice(i, i + 20).map(function (it) {
            return env.STORE_KV.put(String(it[0]), String(it[1]), it[2] ? { expirationTtl: it[2] } : undefined);
          }));
          n += Math.min(20, items.length - i);
        }
        return jsonRes({ ok: true, imported: n });
      } catch (e) { return new Response("import error: " + String(e && e.message || e).slice(0, 120), { status: 500 }); }
    }
    if (request.method === "POST" && __secValid && (url.pathname === "/webhook/" + WEBHOOK_SECRET || url.pathname.startsWith("/webhook/" + WEBHOOK_SECRET + "/"))) {
      const hdr = String(request.headers.get("x-telegram-bot-api-secret-token") || "");
      if (!constEq(hdr, WEBHOOK_SECRET)) return new Response("forbidden", { status: 403 });
      const extraBotId = url.pathname === "/webhook/" + WEBHOOK_SECRET ? "" : url.pathname.slice(("/webhook/" + WEBHOOK_SECRET + "/").length).replace(/[^A-Za-z0-9_-]/g, "");
      let botStore = null;
      if (extraBotId) {
        const cfgWh = await getConfig(env.STORE_KV);
        const foundBot = (Array.isArray(cfgWh.bots) ? cfgWh.bots : []).find(function (b) { return b && b.id === extraBotId && b.active !== false && b.token; });
        if (!foundBot) return new Response("ok");
        botStore = { token: foundBot.token, botId: foundBot.id, botName: foundBot.name || STORE_NAME };
      }
      let update;
      try { update = await request.json(); } catch (e) { return new Response("bad json", { status: 400 }); }
      if (!update || typeof update !== "object") return new Response("ok");
      if (update.update_id !== undefined) {
        const uk = (extraBotId || "p") + ":" + String(update.update_id);
        if (__SEEN_UPDATES.has(uk)) return new Response("ok");
        if (__SEEN_UPDATES.size > 2000) __SEEN_UPDATES.clear();
        __SEEN_UPDATES.add(uk);
      }
      const updUid = (update.callback_query && update.callback_query.from && update.callback_query.from.id) || (update.message && update.message.from && update.message.from.id) || null;
      if (updUid && isRateLimited(updUid)) {
        const admNow = await getAdminIds(env.STORE_KV).catch(() => []);
        if (admNow.indexOf(String(updUid)) < 0) return new Response("ok");
      }
      const runUpdate = async function () {
        const execCore = async function () {
        try {
          await handleUpdate(update, env.STORE_KV);
          await maybeAutoApprove(env.STORE_KV);
        } catch (e) {
          console.error("[Webhook Error]", e && e.stack ? e.stack : e);
          try { await env.STORE_KV.put("dbg:last_err", JSON.stringify({ at: Date.now(), msg: String(e && e.message || e).slice(0, 240) })); } catch (e2) { }
          if (/KV|limit|429|exceed|quota/i.test(String(e && e.message || e))) try {
            const cid = update.message ? update.message.chat.id : update.callback_query ? update.callback_query.message.chat.id : null;
            if (update.callback_query) await tg("answerCallbackQuery", { callback_query_id: update.callback_query.id, text: tx("err.busy"), show_alert: true });
            else if (cid) await send(cid, tx("err.busy"));
          } catch (e3) { }
          // swallow: always ack Telegram so it does not retry-storm
        }
        };
        const runScoped = () => reqCtx.run({ uid: updUid }, execCore);
        if (updUid) return withLock("u:" + String(updUid), runScoped);
        return runScoped();
      };
      if (botStore) await botTokenCtx.run(botStore, runUpdate);
      else await runUpdate();
      return new Response("ok");
    }
    if (url.pathname === "/health") {
      try {
        const ids = await jget(env.STORE_KV, "prods", []);
        let sampleStock = -1;
        if (ids.length) { const st0 = await jget(env.STORE_KV, "stock:" + ids[0], []); sampleStock = st0.length; }
        const adm = await env.STORE_KV.get("admin");
        const cc = await env.STORE_KV.get("catcache");
        const le = await jget(env.STORE_KV, "dbg:last_err", null);
        const memMb = typeof process !== "undefined" && process.memoryUsage ? Math.round(process.memoryUsage().rss / 1048576) : 0;
        const upSec = typeof process !== "undefined" && process.uptime ? Math.round(process.uptime()) : 0;
        return jsonRes({ ok: true, products: ids.length, sample_stock: sampleStock, admin_set: !!adm, catcache: !!cc, app_vc: APP_VERSION_CODE, uptime_s: upSec, mem_mb: memMb, last_err: le ? le.msg : null, ts: Date.now() });
      } catch (e) { return jsonRes({ ok: false, error: String(e && e.message || e).slice(0, 80) }, 500); }
    }
    if (url.pathname === "/") return new Response(STORE_NAME + " bot is running");
    return new Response("not found", { status: 404 });
  },
  async scheduled(event, env, ctx) {
    try {
      const kvc = d1kv(env.STORE_DB);
      let busy = false;
      const cfgS = (await getConfig(kvc)) || {};
      const aa = aaCfg(cfgS);
      if (aa.on && aa.on_since) busy = true;
      if (!busy && cfgS.fu && cfgS.fu.on) busy = true;
      if (!busy && CAMP_ARMED) { const c = await jget(kvc, "campaign", null); if (!c || !c.done) busy = true; }
      if (!busy) { const job = await jget(kvc, "bcjob", null); if (job) busy = true; }
      if (!busy) { const q = await jget(kvc, "bcqueue", []); if (q && q.length) busy = true; }
      if (!busy) return;
    } catch (e) { }
    const kvp = bustKV(d1kv(env.STORE_DB)); DEADKV = kvp; const env2 = Object.assign({}, env, { STORE_KV: kvp });
    ctx.waitUntil((async function () { MTAG = "cron"; await loadTexts(kvp, true); await handleScheduled(env2); try { await kvp.__flush(); } catch (e) { } })());
  },
};
