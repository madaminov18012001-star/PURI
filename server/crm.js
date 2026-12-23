// PURI CRM: mijozlar bazasi va oylik hisobot (kassa paneli uchun).
// server.js dan ulanadi: require("./crm")({ db, BRANCHES, CFG }) -> (req, res, P, M, u, send) => true|false
"use strict";

const TZ = 5 * 3600 * 1000; // Toshkent vaqti (UTC+5)
const DONE = ["delivered", "done"];
const PAY = { click: "Click", payme: "Payme", cash: "Naqd" };
const MODE = { del: "Yetkaziş", pick: "Olib ketiş" };

const phoneKey = p => { let d = String(p || "").replace(/\D/g, ""); if (d.length === 9) d = "998" + d; return d; };
const showPhone = d => d.length === 12 ? `+${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8, 10)} ${d.slice(10)}` : "+" + d;
const local = ms => new Date(ms + TZ); // getUTC* = Toshkent vaqti
const ymd = ms => local(ms).toISOString().slice(0, 10);
const ym = ms => ymd(ms).slice(0, 7);
const paid = o => Math.max(0, o.sum - (o.cb_used || 0));
function monthRange(m) { // "2026-12" -> [boshi, oxiri) ms, Toshkent vaqti bo'yicha
  const [y, mo] = m.split("-").map(Number);
  return [Date.UTC(y, mo - 1, 1) - TZ, Date.UTC(y, mo, 1) - TZ];
}
const prevMonth = m => { const [y, mo] = m.split("-").map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`; };

module.exports = function crm({ db, BRANCHES, CFG }) {
  const all = () => db.prepare("SELECT id,created,phone,name,mode,branch,address,items,sum,pay,pay_status,status,times,gems,cb_used,courier_id,courier_name FROM orders ORDER BY id").all()
    .map(r => ({ ...r, items: JSON.parse(r.items || "[]"), times: JSON.parse(r.times || "{}"), key: phoneKey(r.phone) }));

  // ---- mijozlar ----
  function customers() {
    const now = Date.now(), map = new Map();
    for (const o of all()) {
      let c = map.get(o.key);
      if (!c) map.set(o.key, c = { key: o.key, phone: showPhone(o.key), name: "", orders: 0, cancelled: 0, spent: 0, first: 0, last: 0, earned: 0, used: 0, dishes: {}, branches: {}, modes: {}, address: "" });
      if (o.name) c.name = o.name;
      if (o.mode === "del" && o.address) c.address = o.address;
      if (o.status === "cancelled") { c.cancelled++; continue; }
      c.used += o.cb_used || 0;
      if (!DONE.includes(o.status)) continue;
      c.orders++; c.spent += paid(o); c.earned += o.gems || 0;
      c.first = c.first || o.created; c.last = o.created;
      c.branches[o.branch] = (c.branches[o.branch] || 0) + 1;
      c.modes[o.mode] = (c.modes[o.mode] || 0) + 1;
      for (const i of o.items) c.dishes[i.name] = (c.dishes[i.name] || 0) + i.n;
    }
    return [...map.values()].map(c => {
      const top = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
      const br = top(c.branches);
      return {
        key: c.key, phone: c.phone, name: c.name, orders: c.orders, cancelled: c.cancelled, spent: c.spent,
        avg: c.orders ? Math.round(c.spent / c.orders) : 0, first: c.first, last: c.last,
        days: c.last ? Math.floor((now - c.last) / 864e5) : null,
        cashback: Math.max(0, c.earned - c.used), fav: top(c.dishes), branch: br ? (BRANCHES[br]?.name || br) : "",
        mode: MODE[top(c.modes)] || "", address: c.address,
      };
    });
  }
  function customer(key) {
    const c = customers().find(x => x.key === key); if (!c) return null;
    const orders = all().filter(o => o.key === key).reverse().map(o => ({
      id: o.id, created: o.created, status: o.status, mode: o.mode, branch: BRANCHES[o.branch]?.name || o.branch,
      pay: PAY[o.pay] || o.pay, sum: o.sum, cb_used: o.cb_used || 0, paid: paid(o), cashback: o.gems || 0,
      items: o.items.map(i => ({ name: i.name, n: i.n, price: i.price })),
    }));
    return { ...c, list: orders };
  }

  // ---- oylik hisobot ----
  function report(month, mode) { // mode: "del" = faqat yetkaziş, "pick" = faqat olib ketiş, boşqa = barçasi
    const [a, b] = monthRange(month), [pa, pb] = monthRange(prevMonth(month));
    const rows = all().filter(o => !MODE[mode] || o.mode === mode);
    const firstOrder = new Map(); // mijozning birinchi yakunlangan buyurtmasi vaqti
    for (const o of rows) if (DONE.includes(o.status) && !firstOrder.has(o.key)) firstOrder.set(o.key, o.created);
    function calc(from, to, full) {
      const inM = rows.filter(o => o.created >= from && o.created < to);
      const ok = inM.filter(o => DONE.includes(o.status));
      const R = {
        orders: ok.length, cancelled: inM.filter(o => o.status === "cancelled").length,
        gross: ok.reduce((s, o) => s + o.sum, 0), revenue: ok.reduce((s, o) => s + paid(o), 0),
        cbUsed: ok.reduce((s, o) => s + (o.cb_used || 0), 0), cbIssued: ok.reduce((s, o) => s + (o.gems || 0), 0),
      };
      R.avg = R.orders ? Math.round(R.revenue / R.orders) : 0;
      const keys = new Set(ok.map(o => o.key));
      R.customers = keys.size;
      R.newCustomers = [...keys].filter(k => firstOrder.get(k) >= from).length;
      R.returning = R.customers - R.newCustomers;
      if (!full) return R;
      // yetkaziş vaqti (daqiqa): buyurtma berilgandan yetkazilgunça va kuryer olgandan yetkazilgunça
      const mins = (o, x, y) => o.times && o.times[x] && o.times[y] ? (o.times[y] - o.times[x]) / 60000 : null;
      const avgMin = arr => { const v = arr.filter(x => x != null && x > 0 && x < 600); return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null; };
      const dl = ok.filter(o => o.mode === "del");
      R.delivery = { orders: dl.length, revenue: dl.reduce((s, o) => s + paid(o), 0), total: avgMin(dl.map(o => mins(o, "new", "delivered"))),
        road: avgMin(dl.map(o => mins(o, "picked", "delivered"))), late60: dl.filter(o => (mins(o, "new", "delivered") || 0) > 60).length };
      const group = (fn, names) => {
        const g = {};
        for (const o of ok) { const k = fn(o); (g[k] ||= { name: names ? (names[k] || k) : k, orders: 0, revenue: 0 }); g[k].orders++; g[k].revenue += paid(o); }
        return Object.values(g).sort((x, y) => y.revenue - x.revenue);
      };
      R.byBranch = group(o => o.branch, Object.fromEntries(Object.entries(BRANCHES).map(([k, v]) => [k, v.name])));
      R.byMode = group(o => o.mode, MODE);
      R.byPay = group(o => o.pay, PAY);
      const days = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
      R.byDay = Array.from({ length: days }, (_, i) => ({ day: i + 1, orders: 0, revenue: 0 }));
      for (const o of ok) { const d = R.byDay[local(o.created).getUTCDate() - 1]; d.orders++; d.revenue += paid(o); }
      const WD = ["Yakşanba", "Duşanba", "Seşanba", "Çorşanba", "Payşanba", "Juma", "Şanba"];
      R.byWeekday = [1, 2, 3, 4, 5, 6, 0].map(w => ({ name: WD[w], orders: 0, revenue: 0, w }));
      for (const o of ok) { const x = R.byWeekday.find(d => d.w === local(o.created).getUTCDay()); x.orders++; x.revenue += paid(o); }
      R.byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0 }));
      for (const o of ok) R.byHour[local(o.created).getUTCHours()].orders++;
      R.byHour = R.byHour.filter(h => h.orders || (h.hour >= 10 && h.hour < 22));
      const dish = {};
      for (const o of ok) for (const i of o.items) { (dish[i.name] ||= { name: i.name, qty: 0, revenue: 0 }); dish[i.name].qty += i.n; dish[i.name].revenue += i.price * i.n; }
      R.dishes = Object.values(dish).sort((x, y) => y.revenue - x.revenue);
      const cour = {};
      for (const o of ok) if (o.mode === "del" && o.courier_name) { (cour[o.courier_name] ||= { name: o.courier_name, orders: 0, revenue: 0 }); cour[o.courier_name].orders++; cour[o.courier_name].revenue += paid(o); }
      R.couriers = Object.values(cour).sort((x, y) => y.orders - x.orders);
      const cust = {};
      for (const o of ok) { (cust[o.key] ||= { phone: showPhone(o.key), name: "", orders: 0, revenue: 0 }); const c = cust[o.key]; if (o.name) c.name = o.name; c.orders++; c.revenue += paid(o); }
      R.topCustomers = Object.values(cust).sort((x, y) => y.revenue - x.revenue).slice(0, 10);
      return R;
    }
    const months = [...new Set(rows.map(o => ym(o.created)))].sort().reverse();
    const now = Date.now(), partial = now >= a && now < b; // joriy oy: õtgan oyniñ xuddi şu kunlari bilan solişiriladi
    const before = calc(pa, partial ? Math.min(pb, pa + (now - a)) : pb, false);
    return { month, mode: MODE[mode] ? mode : "all", prev: prevMonth(month), partial, cur: calc(a, b, true), before, months, cashbackPct: CFG.cashbackPct };
  }

  // ---- CSV (Excel uchun: UTF-8 BOM, ";" ajratuvchi) ----
  const cell = v => { const s = String(v ?? ""); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = rows => "\uFEFF" + rows.map(r => r.map(cell).join(";")).join("\r\n");
  const dt = ms => ms ? local(ms).toISOString().slice(0, 16).replace("T", " ") : "";
  function customersCsv() {
    return csv([["Telefon", "Ism", "Buyurtmalar", "Jami tõlagan (sõm)", "Õrtaça çek", "Birinçi buyurtma", "Oxirgi buyurtma", "Necha kun oldin", "Keşbek balansi", "Sevimli taom", "Filial", "Usul", "Manzil", "Bekor qilingan"],
      ...customers().sort((x, y) => y.spent - x.spent).map(c => [c.phone, c.name, c.orders, c.spent, c.avg, dt(c.first), dt(c.last), c.days ?? "", c.cashback, c.fav, c.branch, c.mode, c.address, c.cancelled])]);
  }
  function reportCsv(month, mode) {
    const r = report(month, mode), c = r.cur, out = [[`PURI oylik hisobot${MODE[mode] ? " · " + MODE[mode] : ""}`, month], [],
      ["Kõrsatkiç", "Qiymat"], ["Yakunlangan buyurtmalar", c.orders], ["Bekor qilingan", c.cancelled], ["Savdo (menyu narxida)", c.gross],
      ["Tuşum (pul bilan tõlangan)", c.revenue], ["Keşbek bilan tõlangan", c.cbUsed], ["Berilgan keşbek", c.cbIssued], ["Õrtaça çek", c.avg], ...(c.delivery.orders ? [["Yetkaziş: õrtaça vaqt (daqiqa)", c.delivery.total ?? ""], ["Kuryer yõlda (daqiqa)", c.delivery.road ?? ""], ["60 daqiqadan oşgan", c.delivery.late60]] : []),
      ["Mijozlar", c.customers], ["Yañi mijozlar", c.newCustomers], ["Qaytgan mijozlar", c.returning], []];
    const sect = (title, head, list, f) => { out.push([title], head, ...list.map(f), []); };
    sect("Filiallar", ["Filial", "Buyurtma", "Tuşum"], c.byBranch, x => [x.name, x.orders, x.revenue]);
    sect("Usul", ["Usul", "Buyurtma", "Tuşum"], c.byMode, x => [x.name, x.orders, x.revenue]);
    sect("Tõlov", ["Tõlov", "Buyurtma", "Tuşum"], c.byPay, x => [x.name, x.orders, x.revenue]);
    sect("Kunlar", ["Sana", "Buyurtma", "Tuşum"], c.byDay, x => [`${month}-${String(x.day).padStart(2, "0")}`, x.orders, x.revenue]);
    sect("Taomlar", ["Taom", "Soni", "Summa"], c.dishes, x => [x.name, x.qty, x.revenue]);
    sect("Kuryerlar", ["Kuryer", "Yetkazgan", "Summa"], c.couriers, x => [x.name, x.orders, x.revenue]);
    sect("Eñ faol mijozlar", ["Telefon", "Ism", "Buyurtma", "Tuşum"], c.topCustomers, x => [x.phone, x.name, x.orders, x.revenue]);
    return csv(out);
  }

  return function handle(req, res, P, M, u, send) {
    if (M !== "GET") return false;
    const mode = u.searchParams.get("mode") || "";
    const month = /^\d{4}-\d{2}$/.test(u.searchParams.get("month") || "") ? u.searchParams.get("month") : ym(Date.now());
    if (P === "/api/staff/customers") return send(res, 200, { customers: customers() }), true;
    let m;
    if ((m = P.match(/^\/api\/staff\/customers\/(\d{9,15})$/))) { const c = customer(m[1]); return send(res, c ? 200 : 404, c || { error: "Topilmadi" }), true; }
    if (P === "/api/staff/report") return send(res, 200, report(month, mode)), true;
    const file = (name, body) => { res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` }); res.end(body); return true; };
    if (P === "/api/staff/customers.csv") return file(`puri_mijozlar_${ymd(Date.now())}.csv`, customersCsv());
    if (P === "/api/staff/report.csv") return file(`puri_hisobot_${MODE[mode] ? (mode === "del" ? "yetkazish_" : "olib_ketish_") : ""}${month}.csv`, reportCsv(month, mode));
    return false;
  };
};
