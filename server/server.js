// PURI buyurtma serveri: mijoz ilovasi, kassa paneli, kuryer sahifasi, Click va Payme.
// Faqat Node.js 22+ kerak (tashqi kutubxonasiz). Ishga tushirish: node server.js
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

// ---------- sozlamalar (.env yoki muhit o'zgaruvchilari) ----------
function loadEnv(f) {
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv(path.join(__dirname, ".env"));
const E = process.env;
const CFG = {
  port: +(E.PORT || 8080),
  publicUrl: (E.PUBLIC_URL || "").replace(/\/$/, ""), // masalan https://puri.uz
  staffKey: E.STAFF_KEY || "",
  db: E.DB_FILE || path.join(__dirname, "data", "puri.db"),
  prepMin: +(E.PREP_MIN || 20),
  speedKmh: +(E.COURIER_SPEED_KMH || 25),
  defaultDelMin: +(E.DEFAULT_DELIVERY_MIN || 25),
  cashbackPct: +(E.CASHBACK_PCT ?? 5), // mijozga qaytadigan keshbek foizi
  click: { serviceId: E.CLICK_SERVICE_ID || "", merchantId: E.CLICK_MERCHANT_ID || "", secret: E.CLICK_SECRET_KEY || "" },
  payme: { merchantId: E.PAYME_MERCHANT_ID || "", key: E.PAYME_KEY || "", test: E.PAYME_TEST === "1" },
  telegram: { token: E.BOT_TOKEN || "", chat: E.ORDERS_CHAT_ID || "" },
};
// Filiallar (koordinatalar taxminiy: aniq nuqtani Google/Yandex xaritadan olib .env ga yozing)
const BRANCHES = {
  yun: { name: "Yunusobod Gallery savdo markazi", phone: "+998 99 899 69 88", lat: +(E.BR_YUN_LAT || 41.3646), lng: +(E.BR_YUN_LNG || 69.2869) },
  chim: { name: "Çimgan savdo markazi", phone: "+998 99 437 95 29", lat: +(E.BR_CHIM_LAT || 41.3268), lng: +(E.BR_CHIM_LNG || 69.3352) },
};
if (!CFG.staffKey) console.warn("DIQQAT: STAFF_KEY berilmagan. Kassa va kuryer bo'limi ishlamaydi.");

// ---------- menyu va narxlar (narxni faqat server hisoblaydi) ----------
const APP_DIR = path.resolve(E.APP_DIR || path.join(__dirname, "..", "app"));
function loadMenu() {
  const src = fs.readFileSync(path.join(APP_DIR, "data.js"), "utf8").replace(/^const MENU_DATA\s*=/m, "MENU_DATA=");
  const ctx = {}; vm.createContext(ctx); vm.runInContext(src.split(/\n(?:const|let|var) /)[0], ctx);
  const items = {};
  for (const i of ctx.MENU_DATA.items) items[i.id] = { id: i.id, name: i.name, ru: i.ru, price: i.price };
  // Setlar ilovada qo'shiladi (index.html), narxlari menyudagi kabi
  items.set1 = { id: "set1", name: "Set №1", ru: "Сет №1", price: 55000 };
  items.set2 = { id: "set2", name: "Set №2", ru: "Сет №2", price: 50000 };
  return items;
}
const MENU = loadMenu();

// ---------- baza ----------
fs.mkdirSync(path.dirname(CFG.db), { recursive: true });
const db = new DatabaseSync(CFG.db);
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, tok TEXT, created INTEGER, phone TEXT, name TEXT, lang TEXT,
  mode TEXT, branch TEXT, address TEXT, lat REAL, lng REAL, comment TEXT,
  items TEXT, sum INTEGER, pay TEXT, pay_status TEXT, status TEXT, times TEXT,
  courier_name TEXT, courier_phone TEXT, courier_tok TEXT, c_lat REAL, c_lng REAL, c_at INTEGER, gems INTEGER);
CREATE TABLE IF NOT EXISTS click_tx(id INTEGER PRIMARY KEY AUTOINCREMENT, click_trans_id TEXT UNIQUE, order_id INTEGER, amount INTEGER, state TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS payme_tx(id TEXT PRIMARY KEY, order_id INTEGER, amount INTEGER, state INTEGER, time INTEGER, create_time INTEGER, perform_time INTEGER, cancel_time INTEGER, reason INTEGER);
INSERT OR IGNORE INTO sqlite_sequence(name,seq) SELECT 'orders',1000 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='orders');`);

const FLOW = { del: ["new", "accepted", "cooking", "ready", "picked", "onway", "delivered"], pick: ["new", "accepted", "cooking", "ready", "done"] };
const FINAL = ["delivered", "done", "cancelled"];
const rowToOrder = r => r && ({ ...r, items: JSON.parse(r.items || "[]"), times: JSON.parse(r.times || "{}") });
const getOrder = id => rowToOrder(db.prepare("SELECT * FROM orders WHERE id=?").get(+id));
function saveOrder(o) {
  db.prepare(`UPDATE orders SET status=?,pay_status=?,times=?,courier_name=?,courier_phone=?,courier_tok=?,c_lat=?,c_lng=?,c_at=? WHERE id=?`)
    .run(o.status, o.pay_status, JSON.stringify(o.times), o.courier_name, o.courier_phone, o.courier_tok, o.c_lat, o.c_lng, o.c_at, o.id);
  bump();
}
function setStatus(o, st) {
  o.status = st; o.times[st] = o.times[st] || Date.now(); saveOrder(o);
}

// ---------- vaqt hisoblash ----------
function km(a, b, c, d) {
  const R = 6371, r = x => x * Math.PI / 180, dl = r(c - a), dg = r(d - b);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(dg / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const travelMs = (a, b, c, d) => (km(a, b, c, d) * 1.35 / CFG.speedKmh) * 3600000 + 3 * 60000; // yo'l egriligi + topshirish
function estimate(o) {
  const T = o.times, m = 60000, br = BRANCHES[o.branch] || BRANCHES.yun;
  const acc = T.accepted || T.new || o.created;
  const ready = T.ready || Math.max(Date.now(), (T.cooking || acc) + CFG.prepMin * m);
  let arrive = null, distKm = null;
  if (o.mode === "del") {
    let base = T.picked ? Date.now() : ready + 3 * m, from = [br.lat, br.lng];
    if (o.c_lat && (o.status === "picked" || o.status === "onway")) { from = [o.c_lat, o.c_lng]; base = Date.now(); }
    if (o.lat) { distKm = km(from[0], from[1], o.lat, o.lng); arrive = base + travelMs(from[0], from[1], o.lat, o.lng); }
    else arrive = base + CFG.defaultDelMin * m;
    if (T.delivered) arrive = T.delivered;
  }
  return { ready, arrive, distKm };
}
function publicOrder(o) {
  const est = estimate(o), br = BRANCHES[o.branch] || BRANCHES.yun;
  return {
    id: o.id, no: o.id, status: o.status, flow: FLOW[o.mode], mode: o.mode, created: o.created, items: o.items, sum: o.sum, cb_used: o.cb_used || 0, pay_sum: payable(o),
    pay: o.pay, pay_status: o.pay_status, times: o.times, est, gems: o.gems, cashback: o.gems,
    branch: { id: o.branch, name: br.name, phone: br.phone, lat: br.lat, lng: br.lng },
    dest: o.lat ? { lat: o.lat, lng: o.lng } : null, address: o.address,
    courier: o.courier_name ? { name: o.courier_name, phone: o.courier_phone, lat: o.c_lat, lng: o.c_lng, at: o.c_at } : null,
  };
}

// ---------- jonli yangilanish (SSE) ----------
let ver = 0; const waiters = new Set();
function bump() { ver++; for (const w of waiters) w(); }

// ---------- yordamchilar ----------
const send = (res, code, obj, h = {}) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h }); res.end(JSON.stringify(obj)); };
const tok = () => crypto.randomBytes(12).toString("hex");
function body(req) {
  return new Promise((ok, no) => {
    let s = ""; req.on("data", c => { s += c; if (s.length > 1e6) { no(new Error("big")); req.destroy(); } });
    req.on("end", () => ok(s));
  });
}
function parseBody(s, type) {
  if ((type || "").includes("json")) { try { return JSON.parse(s || "{}"); } catch { return {}; } }
  return Object.fromEntries(new URLSearchParams(s));
}
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const isStaff = req => CFG.staffKey && safeEq(req.headers["x-staff-key"] || "", CFG.staffKey);
const base = req => CFG.publicUrl || `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;

function payUrl(o, req) {
  const ret = `${base(req)}/app/?track=${o.id}&tok=${o.tok}`;
  if (payable(o) === 0) return null;
  if (o.pay === "click" && CFG.click.serviceId)
    return `https://my.click.uz/services/pay?service_id=${CFG.click.serviceId}&merchant_id=${CFG.click.merchantId}&amount=${payable(o)}&transaction_param=${o.id}&return_url=${encodeURIComponent(ret)}`;
  if (o.pay === "payme" && CFG.payme.merchantId) {
    const p = Buffer.from(`m=${CFG.payme.merchantId};ac.order_id=${o.id};a=${payable(o) * 100};c=${ret}`).toString("base64");
    return `${CFG.payme.test ? "https://test.paycom.uz" : "https://checkout.paycom.uz"}/${p}`;
  }
  return null;
}
async function tgNotify(o) {
  if (!CFG.telegram.token || !CFG.telegram.chat) return;
  const lines = o.items.map(i => `• ${i.name} × ${i.n} = ${(i.price * i.n).toLocaleString("ru-RU")}`).join("\n");
  const text = `🆕 Buyurtma №${o.id} (${o.mode === "del" ? "yetkazish" : "olib ketish"})\n${lines}\nJami: ${o.sum.toLocaleString("ru-RU")} so'm${o.cb_used ? ` (keshbek −${o.cb_used.toLocaleString("ru-RU")}, to'lash: ${payable(o).toLocaleString("ru-RU")})` : ""} · ${o.pay}\n📞 ${o.phone}\n📍 ${o.address || BRANCHES[o.branch].name}`;
  try { await fetch(`https://api.telegram.org/bot${CFG.telegram.token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CFG.telegram.chat, text }) }); } catch (e) { console.warn("telegram:", e.message); }
}

// ---------- buyurtma yaratish ----------
// ---------- keshbek ----------
// Balans = yetkazilgan buyurtmalardan tushgan keshbek − bekor qilinmagan buyurtmalarda ishlatilgan keshbek
function cbBalance(phone) {
  const r = db.prepare(`SELECT COALESCE(SUM(CASE WHEN status IN ('delivered','done') THEN gems ELSE 0 END),0) AS earned,
    COALESCE(SUM(CASE WHEN status<>'cancelled' THEN COALESCE(cb_used,0) ELSE 0 END),0) AS used FROM orders WHERE phone=?`).get(phone);
  return Math.max(0, r.earned - r.used);
}
const payable = o => Math.max(0, o.sum - (o.cb_used || 0));
const cbPhone = p => String(p || "").replace(/[^\d+]/g, "").slice(0, 16);

function createOrder(b) {
  const mode = b.mode === "pick" ? "pick" : "del";
  const items = [];
  for (const [id, n] of Object.entries(b.items || {})) {
    const it = MENU[id], k = Math.min(99, Math.max(0, parseInt(n) || 0));
    if (it && k) items.push({ id, name: it.name, ru: it.ru, price: it.price, n: k });
  }
  if (!items.length) throw new Error("Savat bo'sh");
  const phone = String(b.phone || "").replace(/[^\d+]/g, "").slice(0, 16);
  if (phone.replace(/\D/g, "").length < 9) throw new Error("Telefon raqam noto'g'ri");
  const address = String(b.address || "").slice(0, 300).trim();
  if (mode === "del" && !address) throw new Error("Manzil kiritilmagan");
  const pay = ["click", "payme", "cash"].includes(b.pay) ? b.pay : "cash";
  const branch = BRANCHES[b.branch] ? b.branch : "yun";
  const lat = Number.isFinite(+b.lat) && b.lat !== null && b.lat !== "" ? +b.lat : null, lng = lat == null ? null : +b.lng;
  const sum = items.reduce((s, i) => s + i.price * i.n, 0);
  const cbUsed = Math.min(Math.max(0, parseInt(b.cb_use) || 0), cbBalance(phone), sum);
  const toPay = sum - cbUsed;
  const now = Date.now();
  const r = db.prepare(`INSERT INTO orders(tok,created,phone,name,lang,mode,branch,address,lat,lng,comment,items,sum,pay,pay_status,status,times,gems,cb_used)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(tok(), now, phone, String(b.name || "").slice(0, 60), b.lang === "ru" ? "ru" : "uz",
    mode, branch, address, lat, lng, String(b.comment || "").slice(0, 300), JSON.stringify(items), sum, pay,
    toPay === 0 ? "paid" : pay === "cash" ? "cash" : "pending", "new", JSON.stringify({ new: now }), Math.round(toPay * CFG.cashbackPct / 100), cbUsed);
  bump();
  return getOrder(r.lastInsertRowid);
}

const crmApi = require("./crm")({ db, BRANCHES, CFG }); // mijozlar bazasi va oylik hisobot

// ---------- Click (Shop API: Prepare / Complete) ----------
const md5 = s => crypto.createHash("md5").update(s).digest("hex");
function clickHandler(p, action) {
  const C = CFG.click, out = (error, error_note, extra = {}) => ({ click_trans_id: p.click_trans_id, merchant_trans_id: p.merchant_trans_id, error, error_note, ...extra });
  if (!C.secret) return out(-8, "Click sozlanmagan");
  const sig = md5(`${p.click_trans_id}${p.service_id}${C.secret}${p.merchant_trans_id}${action === 1 ? p.merchant_prepare_id : ""}${p.amount}${p.action}${p.sign_time}`);
  if (!p.sign_string || !safeEq(sig, p.sign_string)) return out(-1, "SIGN CHECK FAILED!");
  if (+p.action !== action) return out(-3, "Action not found");
  const o = getOrder(p.merchant_trans_id);
  if (!o) return out(-5, "Order not found");
  if (Math.abs(+p.amount - payable(o)) > 0.01) return out(-2, "Incorrect parameter amount");
  if (o.pay_status === "paid") return out(-4, "Already paid");
  if (o.status === "cancelled") return out(-9, "Transaction cancelled");
  if (action === 0) {
    db.prepare("INSERT OR IGNORE INTO click_tx(click_trans_id,order_id,amount,state,created) VALUES(?,?,?,?,?)").run(String(p.click_trans_id), o.id, payable(o), "prepared", Date.now());
    const tx = db.prepare("SELECT * FROM click_tx WHERE click_trans_id=?").get(String(p.click_trans_id));
    return out(0, "Success", { merchant_prepare_id: tx.id });
  }
  const tx = db.prepare("SELECT * FROM click_tx WHERE id=? AND click_trans_id=?").get(+p.merchant_prepare_id, String(p.click_trans_id));
  if (!tx) return out(-6, "Transaction does not exist");
  if (tx.state === "cancelled") return out(-9, "Transaction cancelled");
  if (+p.error < 0) { db.prepare("UPDATE click_tx SET state='cancelled' WHERE id=?").run(tx.id); return out(-9, "Transaction cancelled"); }
  db.prepare("UPDATE click_tx SET state='paid' WHERE id=?").run(tx.id);
  o.pay_status = "paid"; o.times.paid = Date.now(); saveOrder(o); tgNotify(o);
  return out(0, "Success", { merchant_confirm_id: tx.id });
}

// ---------- Payme (Merchant API, JSON-RPC) ----------
const PE = {
  auth: { code: -32504, message: "Insufficient privilege" },
  method: { code: -32601, message: "Method not found" },
  amount: { code: -31001, message: { uz: "Noto'g'ri summa", ru: "Неверная сумма", en: "Wrong amount" } },
  order: { code: -31050, message: { uz: "Buyurtma topilmadi", ru: "Заказ не найден", en: "Order not found" }, data: "order_id" },
  busy: { code: -31051, message: { uz: "Buyurtma uchun boshqa to'lov kutilmoqda", ru: "Заказ ожидает другую оплату", en: "Order has a pending transaction" }, data: "order_id" },
  paid: { code: -31052, message: { uz: "Buyurtma to'langan", ru: "Заказ уже оплачен", en: "Order already paid" }, data: "order_id" },
  notx: { code: -31003, message: { uz: "Tranzaksiya topilmadi", ru: "Транзакция не найдена", en: "Transaction not found" } },
  cant: { code: -31008, message: { uz: "Amalni bajarib bo'lmaydi", ru: "Невозможно выполнить операцию", en: "Unable to perform operation" } },
  cancelDone: { code: -31007, message: { uz: "Buyurtma yetkazilgan, bekor qilib bo'lmaydi", ru: "Заказ выполнен, отмена невозможна", en: "Order completed" } },
};
const TIMEOUT = 12 * 3600 * 1000;
function txOut(t) { return { create_time: t.create_time, perform_time: t.perform_time || 0, cancel_time: t.cancel_time || 0, transaction: t.id, state: t.state, reason: t.reason ?? null }; }
function paymeRpc(req, m) {
  const auth = req.headers.authorization || "", want = "Basic " + Buffer.from("Paycom:" + CFG.payme.key).toString("base64");
  if (!CFG.payme.key || !safeEq(auth, want)) return { error: PE.auth };
  const p = m.params || {};
  const checkOrder = () => {
    const o = getOrder(p.account && p.account.order_id);
    if (!o || o.status === "cancelled") return { error: PE.order };
    if (+p.amount !== payable(o) * 100) return { error: PE.amount };
    if (o.pay_status === "paid") return { error: PE.paid };
    return { o };
  };
  switch (m.method) {
    case "CheckPerformTransaction": { const c = checkOrder(); return c.error ? c : { result: { allow: true } }; }
    case "CreateTransaction": {
      let t = db.prepare("SELECT * FROM payme_tx WHERE id=?").get(p.id);
      if (t) {
        if (t.state !== 1) return { error: PE.cant };
        if (Date.now() - t.create_time > TIMEOUT) { db.prepare("UPDATE payme_tx SET state=-1,reason=4,cancel_time=? WHERE id=?").run(Date.now(), t.id); return { error: PE.cant }; }
        return { result: { create_time: t.create_time, transaction: t.id, state: 1 } };
      }
      const c = checkOrder(); if (c.error) return c;
      const other = db.prepare("SELECT * FROM payme_tx WHERE order_id=? AND state=1").get(c.o.id);
      if (other) return { error: PE.busy };
      const now = Date.now();
      db.prepare("INSERT INTO payme_tx(id,order_id,amount,state,time,create_time) VALUES(?,?,?,?,?,?)").run(p.id, c.o.id, +p.amount, 1, +p.time, now);
      return { result: { create_time: now, transaction: p.id, state: 1 } };
    }
    case "PerformTransaction": {
      const t = db.prepare("SELECT * FROM payme_tx WHERE id=?").get(p.id);
      if (!t) return { error: PE.notx };
      if (t.state === 2) return { result: { transaction: t.id, perform_time: t.perform_time, state: 2 } };
      if (t.state !== 1) return { error: PE.cant };
      if (Date.now() - t.create_time > TIMEOUT) { db.prepare("UPDATE payme_tx SET state=-1,reason=4,cancel_time=? WHERE id=?").run(Date.now(), t.id); return { error: PE.cant }; }
      const now = Date.now();
      db.prepare("UPDATE payme_tx SET state=2,perform_time=? WHERE id=?").run(now, t.id);
      const o = getOrder(t.order_id); o.pay_status = "paid"; o.times.paid = now; saveOrder(o); tgNotify(o);
      return { result: { transaction: t.id, perform_time: now, state: 2 } };
    }
    case "CancelTransaction": {
      const t = db.prepare("SELECT * FROM payme_tx WHERE id=?").get(p.id);
      if (!t) return { error: PE.notx };
      if (t.state < 0) return { result: { transaction: t.id, cancel_time: t.cancel_time, state: t.state } };
      const o = getOrder(t.order_id);
      if (t.state === 2 && o && FINAL.slice(0, 2).includes(o.status)) return { error: PE.cancelDone };
      const now = Date.now(), st = t.state === 1 ? -1 : -2;
      db.prepare("UPDATE payme_tx SET state=?,cancel_time=?,reason=? WHERE id=?").run(st, now, p.reason ?? null, t.id);
      if (o) { o.pay_status = st === -2 ? "refunded" : "pending"; if (st === -2) { o.status = "cancelled"; o.times.cancelled = now; } saveOrder(o); }
      return { result: { transaction: t.id, cancel_time: now, state: st } };
    }
    case "CheckTransaction": {
      const t = db.prepare("SELECT * FROM payme_tx WHERE id=?").get(p.id);
      return t ? { result: txOut(t) } : { error: PE.notx };
    }
    case "GetStatement": {
      const rows = db.prepare("SELECT * FROM payme_tx WHERE time BETWEEN ? AND ? ORDER BY time").all(+p.from, +p.to);
      return { result: { transactions: rows.map(t => ({ id: t.id, time: t.time, amount: t.amount, account: { order_id: String(t.order_id) }, ...txOut(t) })) } };
    }
  }
  return { error: PE.method };
}

// ---------- kuryerlar (ilova: /kuryer/) ----------
db.exec(`CREATE TABLE IF NOT EXISTS couriers(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT UNIQUE, pin TEXT,
  tok TEXT, active INTEGER DEFAULT 1, online INTEGER DEFAULT 0, lat REAL, lng REAL, at INTEGER, created INTEGER);`);
try { db.exec("ALTER TABLE orders ADD COLUMN courier_id INTEGER"); } catch { /* ustun bor */ }
try { db.exec("ALTER TABLE orders ADD COLUMN cb_used INTEGER DEFAULT 0"); } catch { /* ustun bor */ }
const normPhone = p => { const d = String(p || "").replace(/\D/g, ""); return d.length === 9 ? "998" + d : d; };
const hashPin = (pin, salt = crypto.randomBytes(8).toString("hex")) => salt + ":" + crypto.scryptSync(String(pin), salt, 32).toString("hex");
const pinOk = (pin, stored) => { const [s] = String(stored || "").split(":"); return !!s && safeEq(hashPin(pin, s), stored); };
const courierOut = c => c && ({ id: c.id, name: c.name, phone: c.phone, active: !!c.active, online: !!c.online, lat: c.lat, lng: c.lng, at: c.at });
const courierByTok = t => t && /^[a-f0-9]{48}$/.test(t) ? db.prepare("SELECT * FROM couriers WHERE tok=? AND active=1").get(t) : null;
const POOL_ST = ["accepted", "cooking", "ready"], LIVE_ST = ["accepted", "cooking", "ready", "picked", "onway"];
const dayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
function courierView(o, mine) {
  const p = publicOrder(o);
  if (!mine) { delete p.courier; return p; } // bo'sh buyurtmada mijoz telefoni ko'rinmaydi
  return { ...p, phone: o.phone, name: o.name, comment: o.comment };
}
function courierState(c) {
  const live = db.prepare(`SELECT * FROM orders WHERE courier_id=? AND status IN (${LIVE_ST.map(() => "?").join()}) ORDER BY id`).all(c.id, ...LIVE_ST).map(rowToOrder);
  const pool = c.online ? db.prepare(`SELECT * FROM orders WHERE mode='del' AND courier_id IS NULL AND IFNULL(courier_name,'')='' AND status IN (${POOL_ST.map(() => "?").join()}) ORDER BY id`).all(...POOL_ST).map(rowToOrder) : [];
  const hist = db.prepare("SELECT * FROM orders WHERE courier_id=? AND status='delivered' AND created>? ORDER BY id DESC").all(c.id, dayStart()).map(rowToOrder);
  const cash = db.prepare("SELECT IFNULL(SUM(sum-IFNULL(cb_used,0)),0) s FROM orders WHERE courier_id=? AND pay='cash' AND pay_status='courier'").get(c.id).s;
  return {
    ver, me: courierOut(c), active: live.map(o => courierView(o, true)), pool: pool.map(o => courierView(o, false)),
    history: hist.map(o => ({ id: o.id, sum: o.sum, pay: o.pay, pay_status: o.pay_status, address: o.address, delivered: o.times.delivered })),
    stats: { delivered: hist.length, sum: hist.reduce((s, o) => s + o.sum, 0), cashOnHand: cash },
  };
}
const loginFails = new Map();
async function courierApi(req, res, P, M, u) {
  if (P === "/api/c/login" && M === "POST") {
    const b = parseBody(await body(req), "json"), ph = normPhone(b.phone), f = loginFails.get(ph) || { n: 0, t: 0 };
    if (f.n >= 5 && Date.now() - f.t < 10 * 60000) return send(res, 429, { error: "Kõp urinişlar. 10 daqiqadan keyin qayta urinib kõriñ" });
    const c = db.prepare("SELECT * FROM couriers WHERE phone=? AND active=1").get(ph);
    if (!c || !pinOk(b.pin, c.pin)) { loginFails.set(ph, { n: f.n + 1, t: Date.now() }); return send(res, 401, { error: "Telefon yoki PIN notõğri" }); }
    loginFails.delete(ph);
    const t = crypto.randomBytes(24).toString("hex");
    db.prepare("UPDATE couriers SET tok=? WHERE id=?").run(t, c.id);
    return send(res, 200, { tok: t, me: courierOut(c) });
  }
  const c = courierByTok(req.headers["x-courier"] || u.searchParams.get("tok"));
  if (!c) return send(res, 401, { error: "Qaytadan kiriñ" });
  if (P === "/api/c/state" && M === "GET") return send(res, 200, courierState(c));
  if (P === "/api/c/stream" && M === "GET") { // yangi buyurtma yoki o'zgarishni kutadi
    const v = +u.searchParams.get("v");
    if (v !== ver) return send(res, 200, { ver });
    const done = () => { waiters.delete(done); clearTimeout(tm); if (!res.writableEnded) send(res, 200, { ver }); };
    const tm = setTimeout(done, 25000); waiters.add(done); req.on("close", () => { waiters.delete(done); clearTimeout(tm); });
    return;
  }
  if (P === "/api/c/online" && M === "POST") {
    const b = parseBody(await body(req), "json");
    if (!b.online && db.prepare(`SELECT 1 FROM orders WHERE courier_id=? AND status IN ('picked','onway')`).get(c.id)) return send(res, 400, { error: "Avval qõliñizdagi buyurtmani yetkaziñ" });
    db.prepare("UPDATE couriers SET online=? WHERE id=?").run(b.online ? 1 : 0, c.id); bump();
    return send(res, 200, courierState(db.prepare("SELECT * FROM couriers WHERE id=?").get(c.id)));
  }
  if (P === "/api/c/loc" && M === "POST") {
    const b = parseBody(await body(req), "json");
    if (!Number.isFinite(+b.lat) || !Number.isFinite(+b.lng) || b.lat === null) return send(res, 400, { error: "Joylaşuv yõq" });
    const now = Date.now();
    db.prepare("UPDATE couriers SET lat=?,lng=?,at=? WHERE id=?").run(+b.lat, +b.lng, now, c.id);
    // mijoz xaritasi uchun: kuryerdagi buyurtmalar (bump shart emas, mijoz o'zi so'rab turadi)
    db.prepare("UPDATE orders SET c_lat=?,c_lng=?,c_at=? WHERE courier_id=? AND status IN ('accepted','cooking','ready','picked','onway')").run(+b.lat, +b.lng, now, c.id);
    return send(res, 200, { ok: true });
  }
  let m;
  if ((m = P.match(/^\/api\/c\/orders\/(\d+)\/(take|release|picked|delivered)$/)) && M === "POST") {
    const o = getOrder(m[1]), act = m[2], b = parseBody(await body(req), "json");
    if (!o || o.mode !== "del") return send(res, 404, { error: "Buyurtma topilmadi" });
    if (act === "take") {
      if (!c.online) return send(res, 400, { error: "Avval «Işdaman» tugmasini yoqiñ" });
      const r = db.prepare(`UPDATE orders SET courier_id=?,courier_name=?,courier_phone=? WHERE id=? AND courier_id IS NULL AND IFNULL(courier_name,'')='' AND status IN ('accepted','cooking','ready')`)
        .run(c.id, c.name, "+" + c.phone, o.id);
      if (!r.changes) return send(res, 409, { error: "Bu buyurtmani boşqa kuryer oldi" });
      bump(); return send(res, 200, courierState(c));
    }
    if (o.courier_id !== c.id) return send(res, 403, { error: "Bu buyurtma sizga biriktirilmagan" });
    if (act === "release") {
      if (!POOL_ST.includes(o.status)) return send(res, 400, { error: "Buyurtma allaqaçon olingan" });
      db.prepare("UPDATE orders SET courier_id=NULL,courier_name=NULL,courier_phone=NULL,courier_tok=NULL,c_lat=NULL,c_lng=NULL,c_at=NULL WHERE id=?").run(o.id);
      bump(); return send(res, 200, courierState(c));
    }
    if (Number.isFinite(+b.lat) && b.lat !== null && b.lat !== undefined) { o.c_lat = +b.lat; o.c_lng = +b.lng; o.c_at = Date.now(); }
    if (act === "picked") {
      if (!POOL_ST.includes(o.status)) return send(res, 400, { error: "Holat notõğri" });
      o.times.ready = o.times.ready || Date.now(); setStatus(o, "picked");
    } else {
      if (!["picked", "onway"].includes(o.status)) return send(res, 400, { error: "Avval «Buyurtmani oldim» ni bosiñ" });
      if (o.pay === "cash" && o.pay_status !== "paid") o.pay_status = "courier"; // naqd pul kuryer qo'lida, kassaga topshiradi
      setStatus(o, "delivered");
    }
    return send(res, 200, courierState(c));
  }
  return send(res, 404, { error: "Topilmadi" });
}
// kassa: kuryerlar ro'yxati va boshqaruvi
async function staffCouriers(req, res, P, M) {
  if (P === "/api/staff/couriers" && M === "GET") {
    const rows = db.prepare("SELECT * FROM couriers ORDER BY active DESC, online DESC, name").all();
    return send(res, 200, { couriers: rows.map(c => ({
      ...courierOut(c),
      busy: db.prepare("SELECT COUNT(*) n FROM orders WHERE courier_id=? AND status IN ('accepted','cooking','ready','picked','onway')").get(c.id).n,
      today: db.prepare("SELECT COUNT(*) n FROM orders WHERE courier_id=? AND status='delivered' AND created>?").get(c.id, dayStart()).n,
      cashOnHand: db.prepare("SELECT IFNULL(SUM(sum-IFNULL(cb_used,0)),0) s FROM orders WHERE courier_id=? AND pay='cash' AND pay_status='courier'").get(c.id).s,
    })) });
  }
  if (P === "/api/staff/couriers" && M === "POST") {
    const b = parseBody(await body(req), "json"), ph = normPhone(b.phone), name = String(b.name || "").trim().slice(0, 60);
    if (!name || ph.length < 12) return send(res, 400, { error: "Ism va telefonni toʻliq yoziñ" });
    if (!/^\d{4,6}$/.test(String(b.pin || ""))) return send(res, 400, { error: "PIN 4–6 ta raqam bõlsin" });
    try { db.prepare("INSERT INTO couriers(name,phone,pin,created) VALUES(?,?,?,?)").run(name, ph, hashPin(b.pin), Date.now()); }
    catch { return send(res, 400, { error: "Bu telefon bilan kuryer bor" }); }
    bump(); return send(res, 200, { ok: true });
  }
  let m;
  if ((m = P.match(/^\/api\/staff\/couriers\/(\d+)$/)) && M === "POST") {
    const c = db.prepare("SELECT * FROM couriers WHERE id=?").get(+m[1]); if (!c) return send(res, 404, { error: "Topilmadi" });
    const b = parseBody(await body(req), "json");
    if (b.name) db.prepare("UPDATE couriers SET name=? WHERE id=?").run(String(b.name).slice(0, 60), c.id);
    if (b.pin !== undefined) { if (!/^\d{4,6}$/.test(String(b.pin))) return send(res, 400, { error: "PIN 4–6 ta raqam bõlsin" }); db.prepare("UPDATE couriers SET pin=?,tok=NULL WHERE id=?").run(hashPin(b.pin), c.id); }
    if (b.active !== undefined) db.prepare("UPDATE couriers SET active=?,online=0,tok=CASE WHEN ? THEN tok ELSE NULL END WHERE id=?").run(b.active ? 1 : 0, b.active ? 1 : 0, c.id);
    if (b.cash_received) db.prepare("UPDATE orders SET pay_status='paid' WHERE courier_id=? AND pay='cash' AND pay_status='courier'").run(c.id);
    bump(); return send(res, 200, { ok: true });
  }
  return null;
}

// ---------- statik fayllar ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".json": "application/json", ".webmanifest": "application/manifest+json" };
function serveFile(req, res, root, rel) {
  const f = path.resolve(root, "." + decodeURIComponent(rel));
  if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  let st; try { st = fs.statSync(f); } catch { res.writeHead(404); return res.end("Topilmadi"); }
  if (st.isDirectory()) return serveFile(req, res, root, rel.replace(/\/?$/, "/") + "index.html");
  const type = MIME[path.extname(f)] || "application/octet-stream", range = req.headers.range;
  if (range && type === "video/mp4") { // video uchun Range (Safari talab qiladi)
    const [a, b] = range.replace("bytes=", "").split("-"), s = +a, e = b ? +b : st.size - 1;
    res.writeHead(206, { "content-type": type, "content-range": `bytes ${s}-${e}/${st.size}`, "accept-ranges": "bytes", "content-length": e - s + 1 });
    return fs.createReadStream(f, { start: s, end: e }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": st.size, "cache-control": type.startsWith("text/html") ? "no-cache" : "public, max-age=3600" });
  fs.createReadStream(f).pipe(res);
}

// ---------- marshrutlar ----------
const PUB = path.join(__dirname, "public");
const COURIER_DIR = path.resolve(E.COURIER_DIR || path.join(__dirname, "..", "kuryer"));
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x"), P = u.pathname, M = req.method;
    if (P === "/") { res.writeHead(302, { location: "/app/" }); return res.end(); }
    if (P === "/app/config.js") { res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }); return res.end(`window.PURI_API=location.origin;`); }
    if (P.startsWith("/app/")) return serveFile(req, res, APP_DIR, P.slice(4));
    if (P === "/kuryer/config.js") { res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }); return res.end(`window.PURI_API=location.origin;`); }
    if (P === "/kuryer") { res.writeHead(302, { location: "/kuryer/" }); return res.end(); }
    if (P.startsWith("/kuryer/")) return serveFile(req, res, COURIER_DIR, P.slice(7));
    if (P.startsWith("/kassa")) return serveFile(req, res, PUB, P);
    if (P.startsWith("/api/c/")) return courierApi(req, res, P, M, u);
    if (P === "/api/cashback" && M === "GET") return send(res, 200, { balance: cbBalance(cbPhone(u.searchParams.get("phone"))), pct: CFG.cashbackPct });
    if (P === "/api/health") return send(res, 200, { ok: true, click: !!CFG.click.secret, payme: !!CFG.payme.key });

    // mijoz
    if (P === "/api/orders" && M === "POST") {
      const b = parseBody(await body(req), "json");
      let o; try { o = createOrder(b); } catch (e) { return send(res, 400, { error: e.message }); }
      if (o.pay === "cash") tgNotify(o);
      return send(res, 200, { id: o.id, tok: o.tok, payUrl: payUrl(o, req), order: publicOrder(o) });
    }
    let m;
    if ((m = P.match(/^\/api\/orders\/(\d+)$/)) && M === "GET") {
      const o = getOrder(m[1]);
      if (!o || !safeEq(u.searchParams.get("tok") || "", o.tok)) return send(res, 404, { error: "Topilmadi" });
      return send(res, 200, publicOrder(o));
    }
    if ((m = P.match(/^\/api\/orders\/(\d+)\/pay$/)) && M === "GET") {
      const o = getOrder(m[1]);
      if (!o || !safeEq(u.searchParams.get("tok") || "", o.tok)) return send(res, 404, { error: "Topilmadi" });
      return send(res, 200, { payUrl: payUrl(o, req) });
    }

    // kassa (xodimlar)
    if (P.startsWith("/api/staff/")) {
      if (!isStaff(req)) return send(res, 401, { error: "Kalit noto'g'ri" });
      if (crmApi(req, res, P, M, u, send)) return;
      if (P.startsWith("/api/staff/couriers")) { const r = await staffCouriers(req, res, P, M); if (r !== null) return; }
      if (P === "/api/staff/orders" && M === "GET") {
        const since = Date.now() - 24 * 3600 * 1000;
        const rows = db.prepare("SELECT * FROM orders WHERE created>? OR status NOT IN ('delivered','done','cancelled') ORDER BY id DESC LIMIT 300").all(since);
        return send(res, 200, { ver, orders: rows.map(r => { const o = rowToOrder(r); return { ...publicOrder(o), phone: o.phone, name: o.name, comment: o.comment, courier_tok: o.courier_tok, courier_id: o.courier_id }; }) });
      }
      if ((m = P.match(/^\/api\/staff\/orders\/(\d+)$/)) && M === "POST") {
        const o = getOrder(m[1]); if (!o) return send(res, 404, { error: "Topilmadi" });
        const b = parseBody(await body(req), "json");
        if (b.courier_id !== undefined) {
          const c = +b.courier_id ? db.prepare("SELECT * FROM couriers WHERE id=? AND active=1").get(+b.courier_id) : null;
          if (+b.courier_id && !c) return send(res, 400, { error: "Kuryer topilmadi" });
          db.prepare("UPDATE orders SET courier_id=?,courier_name=?,courier_phone=? WHERE id=?").run(c ? c.id : null, c ? c.name : null, c ? "+" + c.phone : null, o.id);
          Object.assign(o, getOrder(o.id)); bump();
        }
        if (b.courier_name !== undefined) { o.courier_name = String(b.courier_name).slice(0, 60); o.courier_phone = String(b.courier_phone || "").slice(0, 20); o.courier_tok = o.courier_tok || tok(); saveOrder(o); }
        if (b.status) {
          if (b.status !== "cancelled" && !FLOW[o.mode].includes(b.status)) return send(res, 400, { error: "Holat noto'g'ri" });
          setStatus(o, b.status);
        }
        if (b.pay_status === "paid" && o.pay === "cash") { o.pay_status = "paid"; saveOrder(o); }
        return send(res, 200, { ok: true, courier_link: o.courier_tok ? `${base(req)}/kuryer/?t=${o.courier_tok}` : null });
      }
    }
    if (P === "/api/staff-stream" && M === "GET") { // kassa uchun uzun so'rov: yangilanishni kutadi
      if (!CFG.staffKey || !safeEq(u.searchParams.get("key") || "", CFG.staffKey)) return send(res, 401, { error: "Kalit noto'g'ri" });
      const v = +u.searchParams.get("v");
      if (v !== ver) return send(res, 200, { ver });
      const done = () => { waiters.delete(done); clearTimeout(tm); if (!res.writableEnded) send(res, 200, { ver }); };
      const tm = setTimeout(done, 25000); waiters.add(done); req.on("close", () => { waiters.delete(done); clearTimeout(tm); });
      return;
    }

    // kuryer
    if ((m = P.match(/^\/api\/courier\/([a-f0-9]{24})$/))) {
      const r = db.prepare("SELECT * FROM orders WHERE courier_tok=?").get(m[1]);
      if (!r) return send(res, 404, { error: "Havola eskirgan" });
      const o = rowToOrder(r);
      if (M === "POST") {
        const b = parseBody(await body(req), "json");
        if (Number.isFinite(+b.lat) && Number.isFinite(+b.lng) && b.lat !== null) { o.c_lat = +b.lat; o.c_lng = +b.lng; o.c_at = Date.now(); }
        if (["picked", "onway", "delivered"].includes(b.status) && o.mode === "del") { o.status = b.status; o.times[b.status] = o.times[b.status] || Date.now(); }
        saveOrder(o);
      }
      return send(res, 200, { ...publicOrder(o), phone: o.phone, comment: o.comment });
    }

    // to'lov tizimlari
    if (P === "/pay/click/prepare" && M === "POST") return send(res, 200, clickHandler(parseBody(await body(req), req.headers["content-type"]), 0));
    if (P === "/pay/click/complete" && M === "POST") return send(res, 200, clickHandler(parseBody(await body(req), req.headers["content-type"]), 1));
    if (P === "/pay/payme" && M === "POST") {
      const msg = parseBody(await body(req), "json"), r = paymeRpc(req, msg);
      return send(res, 200, { jsonrpc: "2.0", id: msg.id ?? null, ...r });
    }
    send(res, 404, { error: "Topilmadi" });
  } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, { error: "Server xatosi" }); }
});
server.listen(CFG.port, () => console.log(`PURI server: http://localhost:${CFG.port}  (ilova /app/, kassa /kassa/, kuryer /kuryer/)`));
module.exports = { server, CFG };
