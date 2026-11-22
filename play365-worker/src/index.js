// Play365 Live – Cloudflare Worker (play365-live)
// "/"            -> live scores page
// "/api/live"    -> the day's matches in our leagues (?date=YYYY-MM-DD), cached
// "/api/<path>"  -> cached proxy to any API-Football endpoint
// Key: secret/variable AF_KEY (or API_KEY). Optional: LIVE_TTL (seconds, default 60).
//
// Protection against the API rate limit:
//  * one API call per date per cache window, shared by all visitors
//  * when the API refuses, the last good data is served (marked stale)
//  * after a refusal the API is left alone for 60 seconds

const LEAGUES = { 39: "פרמייר ליג", 140: "לה ליגה", 78: "בונדסליגה", 135: "סרייה A", 61: "ליג 1", 383: "ליגת העל", 2: "ליגת האלופות" };
const ORDER = [383, 2, 39, 140, 135, 78, 61];
const BOARD = "https://claude.ai/artifact/82j4f6kCnFsm6giFJ2N5CG";
const HOST = "v3.football.api-sports.io";
const STALE_KEEP = 60 * 60 * 24 * 3;
const BACKOFF = 60;
const LIVE_SET = new Set(["1H", "HT", "2H", "ET", "BT", "P", "LIVE", "INT", "SUSP"]);

const key = (env) => env.AF_KEY || env.API_KEY;

function ilDate(offsetDays = 0) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date(Date.now() + offsetDays * 864e5));
}

function json(obj, status = 200, maxAge = 0) {
  const h = { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" };
  if (maxAge) h["Cache-Control"] = `public, max-age=${maxAge}`;
  return new Response(JSON.stringify(obj), { status, headers: h });
}

async function callApi(path, env) {
  if (!key(env)) return { problem: "חסר המפתח AF_KEY בהגדרות ה-Worker" };
  try {
    const r = await fetch(`https://${HOST}${path}`, { headers: { "x-apisports-key": key(env) } });
    const data = await r.json();
    const e = data && data.errors;
    const n = e && (Array.isArray(e) ? e.length : Object.keys(e).length);
    if (!r.ok || n) return { problem: n ? Object.values(e).join(" ") : `HTTP ${r.status}` };
    return { data };
  } catch (err) {
    return { problem: String(err) };
  }
}

// Generic cached fetch: fresh copy for `ttl` seconds, last good copy kept for days.
async function cached(id, ttl, build, ctx) {
  const cache = caches.default;
  const freshKey = new Request(`https://play365-cache/fresh/${id}`);
  const staleKey = new Request(`https://play365-cache/stale/${id}`);

  const hit = await cache.match(freshKey);
  if (hit) return hit;

  const { body, problem, ttl: ttlOverride } = await build();
  if (!problem) {
    const t = ttlOverride || ttl;
    const text = JSON.stringify(body);
    const res = new Response(text, { headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": `public, max-age=${t}` } });
    ctx.waitUntil(Promise.all([
      cache.put(freshKey, res.clone()),
      cache.put(staleKey, new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${STALE_KEEP}` } })),
    ]));
    return res;
  }

  const old = await cache.match(staleKey);
  const out = old ? { ...(await old.json()), stale: true, problem } : { stale: true, problem, matches: [], response: [] };
  const res = json(out, 200, BACKOFF);
  ctx.waitUntil(cache.put(freshKey, res.clone()));
  return res;
}

function liveTtl(date, matches, env) {
  const today = ilDate();
  if (date < today) return 6 * 60 * 60;
  if (date > today) return 30 * 60;
  const live = Number(env.LIVE_TTL || 60);
  if (matches.some((m) => LIVE_SET.has(m.status))) return live;
  const soon = matches.some((m) => m.status === "NS" && Math.abs(Date.parse(m.ko) - Date.now()) < 20 * 60 * 1000);
  return soon ? live : 10 * 60;
}

async function live(request, env, ctx) {
  const url = new URL(request.url);
  const q = url.searchParams.get("date") || "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : ilDate();
  return cached(`live/${date}`, 60, async () => {
    const { data, problem } = await callApi(`/fixtures?date=${date}&timezone=Asia/Jerusalem`, env);
    if (problem) return { problem };
    const matches = (data.response || [])
      .filter((f) => LEAGUES[f.league.id])
      .map((f) => ({
        id: f.fixture.id, league: f.league.id, leagueName: LEAGUES[f.league.id], ko: f.fixture.date,
        status: f.fixture.status.short, elapsed: f.fixture.status.elapsed, extra: f.fixture.status.extra || null,
        home: f.teams.home.name, away: f.teams.away.name, hLogo: f.teams.home.logo, aLogo: f.teams.away.logo,
        gh: f.goals.home, ga: f.goals.away, ht: f.score.halftime,
      }));
    return { body: { date, updatedAt: new Date().toISOString(), matches }, ttl: liveTtl(date, matches, env) };
  }, ctx);
}

function proxyTtl(path, params, env) {
  if (params.get("live")) return Number(env.LIVE_TTL || 60);
  if (path.startsWith("/odds")) return 60 * 60;
  if (path.startsWith("/fixtures/lineups")) return 5 * 60;
  if (path.startsWith("/fixtures")) return 2 * 60;
  if (path.startsWith("/standings") || path.startsWith("/teams")) return 12 * 60 * 60;
  return 10 * 60;
}

async function proxy(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, "") || "/";
  const params = new URLSearchParams([...url.searchParams].sort());
  const qs = params.toString();
  const full = `${path}${qs ? "?" + qs : ""}`;
  return cached(`proxy${full}`, proxyTtl(path, params, env), async () => {
    const { data, problem } = await callApi(full, env);
    if (problem) return { problem };
    data.updatedAt = new Date().toISOString();
    return { body: data };
  }, ctx);
}

const PAGE = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Play365 לייב</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Rubik:wght@500;600;700&family=Heebo:wght@400;500;600&display=swap">
<style>
:root{--bg:#070707;--card:#121212;--sunk:#1b1b1b;--fg:#f3f3ee;--muted:#9b9b93;--line:#262622;--accent:#a3ed00;--live:#e5484d;--gold:#e2b848;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 Heebo,system-ui,sans-serif}
header{position:sticky;top:0;z-index:5;background:#000;border-bottom:1px solid #6b5420;padding:calc(12px + env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) 12px max(16px,env(safe-area-inset-left));display:flex;align-items:center;gap:10px}
h1{margin:0;font:700 21px Rubik,sans-serif;background:linear-gradient(180deg,#fbe9a0,#e2b848 45%,#a87a1e);-webkit-background-clip:text;background-clip:text;color:transparent}
.dot{width:10px;height:10px;border-radius:50%;background:var(--live);animation:p 1.4s infinite}@keyframes p{50%{opacity:.3}}
.upd{margin-inline-start:auto;font-size:12px;color:var(--muted)}
main{max-width:620px;margin:0 auto;padding:12px max(16px,env(safe-area-inset-right)) 40px max(16px,env(safe-area-inset-left));display:flex;flex-direction:column;gap:14px}
.days{display:flex;gap:6px}.days button{all:unset;cursor:pointer;flex:1;text-align:center;padding:8px 0;border-radius:999px;background:var(--sunk);border:1px solid var(--line);color:var(--muted);font:600 14px Rubik,sans-serif}
.days button[aria-pressed=true]{background:var(--accent);color:#0b0b0b;border-color:var(--accent)}
h2{margin:6px 0 0;font:700 14px Rubik,sans-serif;color:var(--accent)}
.m{display:grid;grid-template-columns:52px 1fr auto;gap:10px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px;text-decoration:none;color:inherit}
.m.live{border-color:#5a1d1f}
.t{font:600 14px Rubik,sans-serif;color:var(--muted);text-align:center;font-variant-numeric:tabular-nums}.m.live .t{color:var(--live)}
.teams{display:flex;flex-direction:column;gap:4px;min-width:0;direction:ltr;text-align:right}
.team{display:flex;align-items:center;justify-content:flex-end;gap:8px;font-weight:500}.team span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.team img{width:18px;height:18px;object-fit:contain}
.sc{display:flex;flex-direction:column;gap:4px;font:700 18px Rubik,sans-serif;text-align:center;min-width:28px;font-variant-numeric:tabular-nums}.m.live .sc{color:var(--live)}
.ht{grid-column:2/4;font-size:12px;color:var(--muted)}
.empty{background:var(--card);border:1px dashed var(--line);border-radius:14px;padding:22px;text-align:center;color:var(--muted)}
.note{font-size:12px;color:var(--gold);text-align:center}
footer{text-align:center;font-size:12px;color:var(--muted)}footer a{color:var(--gold)}
</style></head><body>
<header><span class="dot"></span><h1>Play365 לייב</h1><span class="upd" id="upd"></span></header>
<main><div class="days" id="days"></div><div class="note" id="note" hidden></div><div id="list"><div class="empty">טוען…</div></div>
<footer>מתעדכן לבד · <a href="${BOARD}">ללוח המשחקים המלא</a><br>מידע, לא המלצה. בישראל רק Winner חוקי.</footer></main>
<script>
const LIVE=new Set(["1H","HT","2H","ET","BT","P","LIVE","INT","SUSP"]),FIN=new Set(["FT","AET","PEN"]);
const ORDER=${JSON.stringify(ORDER)};
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[c]);
const day=o=>new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Jerusalem"}).format(new Date(Date.now()+o*864e5));
const hm=iso=>new Date(iso).toLocaleTimeString("he-IL",{timeZone:"Asia/Jerusalem",hour:"2-digit",minute:"2-digit"});
let off=0,last=0,timer=0;
const $=id=>document.getElementById(id);
function days(){$("days").innerHTML=[[-1,"אתמול"],[0,"היום"],[1,"מחר"]].map(([o,l])=>'<button aria-pressed="'+(o===off)+'" data-o="'+o+'">'+l+'</button>').join("")}
$("days").onclick=e=>{const b=e.target.closest("button");if(!b)return;off=+b.dataset.o;days();load()};
function tcell(m){if(m.status==="HT")return"מחצית";if(LIVE.has(m.status))return(m.elapsed||"")+(m.extra?"+"+m.extra:"")+"'";if(FIN.has(m.status))return"סיום";if(m.status==="PST")return"נדחה";if(m.status==="CANC"||m.status==="ABD")return"בוטל";return hm(m.ko)}
function row(m){const lv=LIVE.has(m.status),sc=m.gh!=null;
return '<a class="m'+(lv?" live":"")+'" href="${BOARD}#m'+m.id+'"><div class="t">'+tcell(m)+'</div><div class="teams"><div class="team"><span>'+esc(m.home)+'</span><img src="'+esc(m.hLogo)+'" alt="" loading="lazy"></div><div class="team"><span>'+esc(m.away)+'</span><img src="'+esc(m.aLogo)+'" alt="" loading="lazy"></div></div><div class="sc">'+(sc?'<b>'+m.gh+'</b><b>'+m.ga+'</b>':'')+'</div>'+(m.ht&&m.ht.home!=null&&(FIN.has(m.status)||m.status==="2H")?'<div class="ht">מחצית '+m.ht.home+'-'+m.ht.away+'</div>':'')+'</a>'}
function schedule(ms){clearTimeout(timer);const anyLive=off===0&&ms.some(m=>LIVE.has(m.status));timer=setTimeout(load,anyLive?60000:300000)}
async function load(){try{const r=await fetch("/api/live?date="+day(off)),d=await r.json();
$("note").hidden=!d.stale;if(d.stale)$("note").textContent="הנתונים החיים מתעכבים רגע – מוצג העדכון האחרון.";
const ms=d.matches||[];last=d.updatedAt?Date.parse(d.updatedAt):0;schedule(ms);
if(!ms.length){$("list").innerHTML='<div class="empty">'+(d.stale&&!last?"הנתונים יחזרו בעוד רגע…":"אין משחקים ביום הזה בליגות של Play365.")+'</div>';return}
const liveN=ms.filter(m=>LIVE.has(m.status));let h="";
if(liveN.length)h+='<h2>● חי עכשיו ('+liveN.length+')</h2>'+liveN.map(row).join("");
for(const lg of ORDER){const g=ms.filter(m=>m.league===lg&&!LIVE.has(m.status)).sort((a,b)=>a.ko.localeCompare(b.ko));if(g.length)h+='<h2>'+esc(g[0].leagueName)+'</h2>'+g.map(row).join("")}
$("list").innerHTML=h}catch(e){clearTimeout(timer);timer=setTimeout(load,60000);if(!last)$("list").innerHTML='<div class="empty">אין חיבור כרגע – מנסה שוב…</div>'}}
setInterval(()=>{if(!last){$("upd").textContent="";return}const s=Math.round((Date.now()-last)/1000);$("upd").textContent="עודכן לפני "+(s<60?s+" שנ'":Math.round(s/60)+" דק'")},1000);
days();load();
</script></body></html>`;

async function handle(request, env, ctx) {
  const { pathname } = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" } });
  if (pathname === "/api/live") return live(request, env, ctx);
  if (pathname.startsWith("/api/")) return proxy(request, env, ctx);
  return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export default { fetch: handle };
