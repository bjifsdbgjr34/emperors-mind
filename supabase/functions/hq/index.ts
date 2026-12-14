// Emperor's Mind — server function: push reminders, live quotes, economic calendar, headlines, Sentinel price alerts, Colosseum reminders, home-screen widget data.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
function serviceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"); if (legacy) return legacy;
  try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return k.default || Object.values(k)[0]; } catch (_) { return ""; }
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey() as string, { auth: { persistSession: false } });
const APP = "https://bjifsdbgjr34.github.io/emperors-mind/";

async function secret(name: string) { const { data } = await admin.from("hq_secrets").select("value").eq("name", name).maybeSingle(); return data?.value ?? null; }
let VAPID_PUB: string | null = null;
async function vapid() {
  if (VAPID_PUB) return VAPID_PUB;
  let pub = await secret("vapid_public"), priv = await secret("vapid_private");
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    await admin.from("hq_secrets").upsert([{ name: "vapid_public", value: k.publicKey }, { name: "vapid_private", value: k.privateKey }], { onConflict: "name", ignoreDuplicates: true });
    pub = await secret("vapid_public"); priv = await secret("vapid_private");
  }
  webpush.setVapidDetails(APP, pub!, priv!);
  VAPID_PUB = pub; return pub;
}

/* ---------- time in the user's time zone (misc/clock, set by the app) ---------- */
const HOME_TZ = "Europe/Zurich"; // used until the app has saved a zone
function validZone(z: unknown) {
  if (typeof z !== "string" || !z) return HOME_TZ;
  try { new Intl.DateTimeFormat("en-CA", { timeZone: z }); return z; } catch (_) { return HOME_TZ; }
}
function zoned(timeZone: string, d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short" }).formatToParts(d).map((x) => [x.type, x.value]));
  const hour = +p.hour % 24;
  return { tz: timeZone, day: `${p.year}-${p.month}-${p.day}`, mins: hour * 60 + +p.minute, wd: p.weekday as string, dom: +p.day };
}
const addDays = (s: string, n: number) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const hm = (s: string) => { const [h, m] = (s || "").split(":").map(Number); return isFinite(h) ? h * 60 + (m || 0) : -1; };

/* ---------- quotes (Yahoo chart endpoint) ---------- */
async function quotes(symbols: string[]) {
  const out: Record<string, unknown> = {};
  await Promise.all([...new Set(symbols)].slice(0, 60).map(async (s) => {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?range=1d&interval=1d`, { headers: { "User-Agent": "Mozilla/5.0" } });
      const j = await r.json(); const m = j?.chart?.result?.[0]?.meta;
      if (m && m.regularMarketPrice != null) out[s] = { price: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose ?? null, cur: m.currency, name: m.shortName || m.longName || null, t: m.regularMarketTime };
    } catch (_) { /* skip */ }
  }));
  return out;
}

/* ---------- economic calendar (ForexFactory weekly feed), cached 1h ---------- */
async function calendar() {
  const { data } = await admin.from("hq_secrets").select("value").eq("name", "ff_cache").maybeSingle();
  if (data?.value) { try { const c = JSON.parse(data.value); if (Date.now() - c.t < 3600e3) return c.events; } catch (_) { /* refetch */ } }
  const r = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json", { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) { if (data?.value) return JSON.parse(data.value).events; throw new Error("calendar " + r.status); }
  const ev = (await r.json()).map((e: Record<string, string>) => ({ title: e.title, country: e.country, date: e.date, impact: e.impact, forecast: e.forecast, previous: e.previous }));
  await admin.from("hq_secrets").upsert({ name: "ff_cache", value: JSON.stringify({ t: Date.now(), events: ev }) });
  return ev;
}

/* ---------- headlines (Yahoo Finance RSS), cached 15 min per symbol set ---------- */
const NEWS_CACHE = new Map<string, { t: number; items: unknown[] }>();
const unent = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
async function news(symbols: string[]) {
  const syms = [...new Set(symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean))].slice(0, 15).sort();
  if (!syms.length) return [];
  const key = syms.join(","), hit = NEWS_CACHE.get(key);
  if (hit && Date.now() - hit.t < 15 * 60e3) return hit.items;
  const r = await fetch(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${syms.map(encodeURIComponent).join(",")}&region=US&lang=en-US`, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) throw new Error("news " + r.status);
  const x = await r.text();
  const items = [...x.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const g = (tag: string) => { const mm = m[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return mm ? unent(mm[1]) : ""; };
    const link = g("link"); let src = ""; try { src = new URL(link).hostname.replace(/^www\./, ""); } catch (_) { /* no link */ }
    return { title: g("title"), link, pub: g("pubDate"), src };
  }).filter((i) => i.title && i.link.startsWith("http")).slice(0, 25);
  NEWS_CACHE.set(key, { t: Date.now(), items });
  return items;
}

/* ---------- push ---------- */
async function sendTo(userId: string, payload: Record<string, unknown>) {
  await vapid();
  const { data: subs } = await admin.from("push_subs").select("endpoint,sub").eq("user_id", userId);
  let sent = 0;
  for (const s of subs || []) {
    try { await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 3600 }); sent++; }
    catch (e) { const code = (e as { statusCode?: number }).statusCode; if (code === 404 || code === 410) await admin.from("push_subs").delete().eq("endpoint", s.endpoint); else console.error("push", code, (e as Error).message); }
  }
  return sent;
}
const dowOf = (s: string) => new Date(s + "T12:00:00Z").getUTCDay();
async function streakOf(userId: string, today: string) {
  const { data } = await admin.from("docs").select("id,data").eq("user_id", userId).eq("col", "days").gte("id", addDays(today, -800));
  const active = new Set((data || []).filter((r) => Object.values((r.data as { done?: Record<string, boolean> })?.done || {}).some(Boolean)).map((r) => r.id));
  const prof = (await doc(userId, "misc", "profile")) || {};
  const rest: number[] = Array.isArray(prof.restDays) ? prof.restDays as number[] : [0];
  const isRest = (d: string) => rest.includes(dowOf(d));
  // Imperial Pardon: pardoned days protect the streak like rest days. Days missed right before today
  // will be pardoned when the app next opens, if enough pardons are held.
  const pd = (await doc(userId, "misc", "pardon")) || {};
  const used = (pd.used || {}) as Record<string, unknown>;
  let spare = Math.max(0, Math.min(3, Number(pd.held) || 0)), started = false;
  let d = active.has(today) ? today : addDays(today, -1), n = 0, g = 0;
  while (g++ < 900) {
    if (active.has(d)) { n++; started = true; }
    else if (!isRest(d) && !used[d]) { if (!started && spare > 0) spare--; else break; }
    d = addDays(d, -1);
  }
  return { cur: started ? n : 0, todayActive: active.has(today), restToday: isRest(today), pardons: spare };
}
async function doc(userId: string, col: string, id: string) { const { data } = await admin.from("docs").select("data").eq("user_id", userId).eq("col", col).eq("id", id).maybeSingle(); return (data?.data || null) as Record<string, unknown> | null; }

/* ---------- Sentinels: a watchlist target price is hit ---------- */
const wSym = (w: Record<string, unknown>) => String(w.dsym || "").trim().toUpperCase() || String(w.sym || "").trim().toUpperCase();
const fmtP = (v: number) => Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Math.abs(v) >= 10 ? v.toFixed(2) : v.toFixed(4);
async function patchDoc(uid: string, col: string, id: string, patch: Record<string, unknown>) {
  const cur = await doc(uid, col, id); if (!cur) return;
  await admin.from("docs").update({ data: { ...cur, ...patch }, updated_at: new Date().toISOString() }).eq("user_id", uid).eq("col", col).eq("id", id);
}
async function sentinels(uid: string, day: string) {
  const { data } = await admin.from("docs").select("id,data").eq("user_id", uid).eq("col", "watch");
  const armed = (data || []).filter((r) => { const w = (r.data || {}) as Record<string, unknown>; const t = Number(w.target); return w.target !== "" && w.target != null && isFinite(t) && t > 0 && !w.hitAt && !!wSym(w); });
  if (!armed.length) return 0;
  const q = await quotes(armed.map((r) => wSym(r.data as Record<string, unknown>))) as Record<string, { price: number }>;
  let sent = 0;
  for (const r of armed) {
    const w = r.data as Record<string, unknown>, t = Number(w.target), p = q[wSym(w)]?.price;
    if (p == null || !isFinite(p)) continue;
    // first look: remember which side of the target the price is on
    if (w.dir !== "up" && w.dir !== "down") { await patchDoc(uid, "watch", r.id, { dir: t >= p ? "up" : "down", ref: p }); continue; }
    if (!(w.dir === "up" ? p >= t : p <= t)) continue;
    const { error } = await admin.from("push_log").insert({ user_id: uid, key: `alert-${r.id}-${w.armedAt || t}`, day });
    if (error) continue; // already sent
    await patchDoc(uid, "watch", r.id, { hitAt: Date.now(), hitPrice: p });
    sent += await sendTo(uid, { title: `🎯 ${w.sym} hit your target`, body: `Now ${fmtP(p)}. Your target was ${fmtP(t)}.${w.why ? " " + String(w.why).slice(0, 90) : ""}`, url: "#watch", tag: "alert-" + r.id });
  }
  return sent;
}
/* ---------- Sealed Orders: a letter to yourself whose day has come ---------- */
const longDate = (s: string) => new Date(s + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
async function sealedOrders(uid: string, z: { day: string; mins: number }, morning: string) {
  const at = hm(morning || "08:00");
  if (z.mins < (at < 0 ? 8 * 60 : at)) return 0;
  const { data } = await admin.from("docs").select("id,data").eq("user_id", uid).eq("col", "letters");
  let sent = 0;
  for (const r of data || []) {
    const l = (r.data || {}) as Record<string, unknown>;
    if (typeof l.opens !== "string" || (l.opens as string) > z.day || l.openedAt) continue;
    const { error } = await admin.from("push_log").insert({ user_id: uid, key: "letter-" + r.id, day: l.opens as string });
    if (error) continue;
    sent += await sendTo(uid, { title: "A sealed order has arrived", body: `Written by you on ${longDate(String(l.written || l.opens))}. Break the seal.`, url: "#sealed", tag: "letter-" + r.id });
  }
  return sent;
}
/* ---------- the Colosseum: an evening reminder when today's trial day isn't marked ---------- */
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5);
async function arena(uid: string, z: { day: string; mins: number }, st: Record<string, unknown>) {
  const at = st.trialsTime === "" ? -1 : hm((st.trialsTime as string) || "20:30");
  if (at < 0 || z.mins < at || z.mins - at > 30) return 0;
  const { data } = await admin.from("docs").select("id,data").eq("user_id", uid).eq("col", "trials");
  const open = (data || []).map((r) => (r.data || {}) as Record<string, unknown>).filter((x) => x.status === "active" && typeof x.start === "string" && (x.start as string) <= z.day && dayDiff(x.start as string, z.day) < Number(x.days || 30) && !((x.checks || {}) as Record<string, unknown>)[z.day]);
  if (!open.length) return 0;
  const { error } = await admin.from("push_log").insert({ user_id: uid, key: "arena", day: z.day });
  if (error) return 0;
  const x = open[0];
  return await sendTo(uid, { title: "⚔ The arena awaits", body: `${x.name} · day ${dayDiff(x.start as string, z.day) + 1} of ${x.days}${open.length > 1 ? ` (+${open.length - 1} more)` : ""}. Mark it survived before midnight.`, url: "#colosseum", tag: "arena" });
}

async function notifyAll() {
  const { data: subs } = await admin.from("push_subs").select("user_id");
  const users = [...new Set((subs || []).map((s) => s.user_id))];
  let total = 0;
  for (const uid of users) {
    const z = zoned(validZone((await doc(uid, "misc", "clock"))?.zone));
    const st = { enabled: true, morning: "07:00", streak: "21:00", aar: "21:30", weekly: true, weeklyTime: "18:00", monthly: true, ...(await doc(uid, "misc", "notify") || {}) } as Record<string, unknown>;
    if (st.enabled === false) continue;
    const due: { key: string; time: number; build: () => Promise<Record<string, unknown> | null> }[] = [];
    if (st.morning) due.push({ key: "morning", time: hm(st.morning as string), build: async () => {
      const s = await streakOf(uid, z.day);
      let redToday = 0;
      try { const ev = await calendar(); redToday = ev.filter((e: { impact: string; country: string; date: string }) => e.impact === "High" && e.country === "USD" && zoned(z.tz, new Date(e.date)).day === z.day).length; } catch (_) { /* no calendar */ }
      return { title: "Good morning, Emperor Blanco", body: `Day ${s.cur} 🔥 — win the morning.${redToday ? ` ${redToday} red-folder event${redToday > 1 ? "s" : ""} today.` : ""} Tap to begin your briefing.`, url: "#morning" };
    } });
    if (st.streak) due.push({ key: "streak", time: hm(st.streak as string), build: async () => {
      const s = await streakOf(uid, z.day); if (s.todayActive || s.restToday) return null;
      return { title: s.cur ? `🔥 Your ${s.cur}-day streak is in danger` : "No task done today", body: s.cur && s.pardons ? `Complete one task before midnight, or one of your ${s.pardons} pardon${s.pardons === 1 ? "" : "s"} will be spent.` : "Complete one task before midnight to keep it alive.", url: "#home" };
    } });
    if (st.aar) due.push({ key: "aar", time: hm(st.aar as string), build: async () => {
      const a = await doc(uid, "aar", z.day); if (a && (a.happened || a.change)) return null;
      return { title: "Close the day 🔒", body: "Night shutdown: debrief, then plan tomorrow's attack.", url: "#shutdown" };
    } });
    if (st.weekly && z.wd === "Sun") due.push({ key: "weekly", time: hm((st.weeklyTime as string) || "18:00"), build: async () => ({ title: "Weekly review", body: "Sunday debrief — review the week and set next week's focus.", url: "#review" }) });
    if (st.monthly && z.dom === 1) due.push({ key: "monthly", time: 9 * 60, build: async () => ({ title: "Your monthly report is ready", body: "See how last month went — and plan the next one.", url: "#monthly" }) });
    // focus timer alarm: fires once, as soon as a session's end time has passed
    const f = await doc(uid, "misc", "focus");
    const fEnd = Number(f?.endAt || 0);
    if (fEnd && Date.now() >= fEnd && Date.now() - fEnd < 15 * 60e3) {
      const { error } = await admin.from("push_log").insert({ user_id: uid, key: "focus-" + fEnd, day: z.day });
      if (!error) total += await sendTo(uid, { title: "Focus session complete 👑", body: `${f?.label || "Deep work"} — ${f?.dur || ""} min done. Open the app to log it.`, url: "#focus", tag: "focus" });
    }
    if (st.alerts !== false) { try { total += await sentinels(uid, z.day); } catch (e) { console.error("sentinels", (e as Error).message); } }
    try { total += await sealedOrders(uid, z, st.morning as string); } catch (e) { console.error("sealed", (e as Error).message); }
    try { total += await arena(uid, z, st); } catch (e) { console.error("arena", (e as Error).message); }
    for (const r of due) {
      if (r.time < 0 || z.mins < r.time || z.mins - r.time > 30) continue;
      const { error } = await admin.from("push_log").insert({ user_id: uid, key: r.key, day: z.day });
      if (error) continue; // already sent today
      const p = await r.build(); if (!p) continue;
      total += await sendTo(uid, p);
    }
  }
  return { users: users.length, sent: total, at: new Date().toISOString() };
}

/* ---------- the Signet: home-screen widget (Scriptable) reads the snapshot the app keeps in misc/widgetdata ---------- */
async function widgetData(token: string) {
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(token)) return null;
  const { data } = await admin.from("docs").select("user_id,data").eq("col", "misc").eq("id", "widget").eq("data->>token", token).limit(2);
  if (!data || data.length !== 1) return null;
  const uid = data[0].user_id as string, cfg = (data[0].data || {}) as Record<string, unknown>;
  const snap = await doc(uid, "misc", "widgetdata");
  return { cfg: { items: Array.isArray(cfg.items) ? cfg.items : [], hide: !!cfg.hide }, snap };
}

async function userFrom(req: Request) {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data } = await admin.auth.getUser(jwt);
  return data?.user || null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const url = new URL(req.url);
    let body: Record<string, unknown> = {};
    if (req.method === "POST") { try { body = await req.json(); } catch (_) { /* empty */ } }
    const action = (body.action as string) || url.searchParams.get("action") || "";
    if (action === "vapid") return json({ key: await vapid() });
    if (action === "quotes") return json({ quotes: await quotes(((body.symbols as string[]) || (url.searchParams.get("symbols") || "").split(",")).map((s) => String(s).trim()).filter(Boolean)) });
    if (action === "calendar") return json({ events: await calendar() });
    if (action === "news") return json({ items: await news(((body.symbols as string[]) || []).map(String)) });
    if (action === "notify") return json(await notifyAll());
    if (action === "widget") { const w = await widgetData(String(body.token || url.searchParams.get("token") || "")); return w ? json(w) : json({ error: "This widget key is not valid", code: "key" }, 401); }
    if (action === "test") {
      const u = await userFrom(req); if (!u) return json({ error: "Not signed in" }, 401);
      const n = await sendTo(u.id, { title: "Emperor's Mind", body: "Notifications are working. 👑", url: "#home" });
      return json({ sent: n });
    }
    return json({ ok: true, actions: ["vapid", "quotes", "calendar", "news", "notify", "test", "widget"] });
  } catch (e) {
    console.error(e); return json({ error: (e as Error).message }, 500);
  }
});
