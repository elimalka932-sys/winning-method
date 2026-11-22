// Play365 – שרת ביניים עם מטמון ל-API-Football
// כל הגולשים מקבלים נתונים מהמטמון; ל-API יוצאת לכל היותר בקשה אחת לכל סוג נתון בפרק הזמן שנקבע.
// אם ה-API חוסם/נופל – מחזירים את הנתונים האחרונים שנשמרו (לא מסך ריק).
//
// הגדרות ב-Cloudflare (Settings → Variables):
//   API_KEY   – המפתח של API-Football (Secret)
//   API_HOST  – לא חובה. ברירת מחדל: v3.football.api-sports.io
//               (אם המנוי דרך RapidAPI: api-football-v1.p.rapidapi.com)
//   LIVE_TTL  – לא חובה. כל כמה שניות לרענן משחקים חיים (ברירת מחדל 60)
//
// שימוש מהאתר:  /api/fixtures?live=all   או   /api/fixtures?date=2026-11-22

const DEFAULT_HOST = "v3.football.api-sports.io";
const STALE_KEEP = 60 * 60 * 24 * 3; // שמירת "נתונים אחרונים" עד 3 ימים

function ttlFor(path, params, env) {
  const live = Number(env.LIVE_TTL || 60);
  if (params.get("live")) return live;                       // משחקים חיים
  if (path.startsWith("/odds")) return 60 * 60;              // יחסים – פעם בשעה
  if (path.startsWith("/fixtures/lineups")) return 5 * 60;   // הרכבים
  if (path.startsWith("/fixtures")) {
    const date = params.get("date");
    const today = new Date().toISOString().slice(0, 10);
    if (date && date < today) return 6 * 60 * 60;           // אתמול – כמעט לא משתנה
    if (date && date > today) return 30 * 60;                // מחר
    return 2 * 60;                                           // היום
  }
  if (path.startsWith("/standings") || path.startsWith("/teams")) return 12 * 60 * 60;
  return 10 * 60;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

async function handle(request, env, ctx) {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, "") || "/";
  const params = new URLSearchParams([...url.searchParams].sort());
  const qs = params.toString();
  const ttl = ttlFor(path, params, env);

  const cache = caches.default;
  const freshKey = new Request(`https://play365-cache/fresh${path}?${qs}`);
  const staleKey = new Request(`https://play365-cache/stale${path}?${qs}`);

  // 1) יש נתון טרי במטמון? מחזירים מיד בלי לפנות ל-API
  const fresh = await cache.match(freshKey);
  if (fresh) return fresh;

  // 2) פונים ל-API
  const host = env.API_HOST || DEFAULT_HOST;
  const headers = host.includes("rapidapi")
    ? { "x-rapidapi-key": (env.API_KEY || env.AF_KEY), "x-rapidapi-host": host }
    : { "x-apisports-key": (env.API_KEY || env.AF_KEY) };

  let data = null;
  let problem = null;
  try {
    const r = await fetch(`https://${host}${path}${qs ? "?" + qs : ""}`, { headers });
    data = await r.json();
    const errs = data && data.errors;
    const hasErr = errs && (Array.isArray(errs) ? errs.length : Object.keys(errs).length);
    if (!r.ok || hasErr) problem = hasErr ? Object.values(errs).join(" ") : `HTTP ${r.status}`;
  } catch (e) {
    problem = String(e);
  }

  // 3) הצלחה – שומרים טרי + "אחרון ידוע"
  if (!problem) {
    data._updated = new Date().toISOString();
    const body = JSON.stringify(data);
    const base = { "Content-Type": "application/json; charset=utf-8", ...CORS };
    const out = new Response(body, { headers: { ...base, "Cache-Control": `public, max-age=${ttl}` } });
    ctx.waitUntil(Promise.all([
      cache.put(freshKey, out.clone()),
      cache.put(staleKey, new Response(body, { headers: { ...base, "Cache-Control": `public, max-age=${STALE_KEEP}` } })),
    ]));
    return out;
  }

  // 4) כישלון – מחזירים את הנתונים האחרונים שנשמרו
  const stale = await cache.match(staleKey);
  if (stale) {
    const old = await stale.json();
    old._stale = true;
    old._problem = problem;
    // לא לנסות שוב את ה-API ב-30 השניות הקרובות
    const out = json(old, 200, { "Cache-Control": "public, max-age=30" });
    ctx.waitUntil(cache.put(freshKey, out.clone()));
    return out;
  }

  // אין שום נתון שמור – מחזירים תשובה ריקה ומסודרת (לא שגיאה גולמית)
  return json({ response: [], _stale: true, _problem: problem }, 200, { "Cache-Control": "public, max-age=30" });
}

// עובד גם כ-Worker רגיל וגם כ-Pages Function (functions/api/[[path]].js)
export default { fetch: handle };
export const onRequest = (ctx) => handle(ctx.request, ctx.env, ctx);
