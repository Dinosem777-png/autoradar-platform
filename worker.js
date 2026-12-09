// Auto-deploy verification: managed from GitHub Actions.
const ORIGIN = "https://dinosem777-png.github.io";
const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Telegram-Bot-Api-Secret-Token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers });
const enc = new TextEncoder();
const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
async function verifyInitData(raw, token) {
  if (!raw) return { user: null, reason: "Telegram не передал initData" };
  if (!token) return { user: null, reason: "На сервере не настроен BOT_TOKEN" };
  const p = new URLSearchParams(raw), hash = p.get("hash");
  if (!hash) return { user: null, reason: "В initData отсутствует подпись Telegram" };
  p.delete("hash");
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), enc.encode(token));
  if (toHex(await hmac(secret, enc.encode(check))) !== hash) return { user: null, reason: "Подпись не совпадает. Возможно, в Cloudflare указан старый BOT_TOKEN от другого токена бота." };
  const authDate = Number(p.get("auth_date"));
  if (!authDate) return { user: null, reason: "В initData отсутствует время авторизации" };
  if (Date.now() / 1000 - authDate > 86400) return { user: null, reason: "Данные Telegram устарели. Полностью закройте и заново откройте приложение." };
  if (authDate > Date.now() / 1000 + 60) return { user: null, reason: "Некорректное время авторизации Telegram" };
  try {
    const user = JSON.parse(p.get("user") || "null");
    return user ? { user, reason: null } : { user: null, reason: "В initData отсутствуют данные пользователя" };
  } catch { return { user: null, reason: "Не удалось прочитать данные пользователя Telegram" }; }
}
async function telegram(env, method, body) {
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const d = await r.json();
  if (!d.ok) throw new Error(d.description || "Telegram API error");
  return d.result;
}
async function ensureUser(env, u) {
  await env.DB.prepare(
    "INSERT INTO users(telegram_id,first_name,username) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET first_name=excluded.first_name,username=excluded.username"
  ).bind(String(u.id), u.first_name || "", u.username || "").run();
  return env.DB.prepare("SELECT * FROM users WHERE telegram_id=?").bind(String(u.id)).first();
}
function isVip(user) { return !!user.vip_until && Date.parse(user.vip_until) > Date.now(); }
async function handle(req, env) {
  const url = new URL(req.url), path = url.pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (path === "/" || path === "/health") return reply({ ok: true, service: "autoradar-api", status: "online" });

  if (path === "/telegram/webhook" && req.method === "POST") {
    if (env.WEBHOOK_SECRET && req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return reply({ error: "forbidden" }, 403);
    const update = await req.json();
    if (update.message?.from && update.message?.text === "/start") {
      const u = update.message.from;
      await ensureUser(env, u);
      await telegram(env, "sendMessage", { chat_id: u.id, text: "AutoRadar подключён. Откройте приложение через кнопку меню бота." }).catch(() => {});
    }
    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;
      const payment = await env.DB.prepare("SELECT * FROM payments WHERE payload=? AND telegram_id=? AND status='pending'")
        .bind(q.invoice_payload, String(q.from.id)).first();
      const ok = !!payment && Number(payment.stars) === Number(q.total_amount);
      await telegram(env, "answerPreCheckoutQuery", { pre_checkout_query_id: q.id, ok, ...(ok ? {} : { error_message: "Счёт не найден или сумма не совпадает" }) });
    }
    if (update.message?.successful_payment) {
      const p = update.message.successful_payment, u = update.message.from;
      const payment = await env.DB.prepare("SELECT * FROM payments WHERE payload=? AND telegram_id=? AND status='pending'")
        .bind(p.invoice_payload, String(u.id)).first();
      if (payment && Number(payment.stars) === Number(p.total_amount)) {
        const until = new Date(Date.now() + 30 * 86400000).toISOString();
        await env.DB.batch([
          env.DB.prepare("UPDATE payments SET status='paid',telegram_charge_id=? WHERE payload=? AND status='pending'").bind(p.telegram_payment_charge_id, p.invoice_payload),
          env.DB.prepare("UPDATE users SET is_vip=1,vip_until=? WHERE telegram_id=?").bind(until, String(u.id))
        ]);
        await telegram(env, "sendMessage", { chat_id: u.id, text: "VIP активирован на 30 дней! ⭐" }).catch(() => {});
      }
    }
    return reply({ ok: true });
  }

  const raw = (req.headers.get("Authorization") || "").replace(/^tma\s+/i, "");
  const verification = await verifyInitData(raw, env.BOT_TOKEN);
  const tgUser = verification.user;
  if (!tgUser) return reply({ error: verification.reason || "Не удалось проверить авторизацию Telegram" }, 401);
  const user = await ensureUser(env, tgUser), vip = isVip(user);
  const uid = String(tgUser.id);
  const adminIds = (env.ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
  const isAdmin = adminIds.includes(uid);
  const limit = isAdmin ? null : (vip ? Number(env.VIP_DAILY_LIMIT || 50) : Number(env.FREE_DAILY_LIMIT || 3));
  const today = new Date().toISOString().slice(0, 10);

  if (path === "/api/me") {
    const usage = await env.DB.prepare("SELECT count FROM daily_usage WHERE telegram_id=? AND day=?").bind(uid, today).first();
    return reply({ user: { id: tgUser.id, first_name: tgUser.first_name || "", is_vip: vip, is_admin: isAdmin, vip_until: user.vip_until }, usage: { used: usage?.count || 0, limit, unlimited: isAdmin } });
  }

  if (path === "/api/search" && req.method === "POST") {
    const body = await req.json();
    if (!isAdmin) {
      await env.DB.prepare("INSERT INTO daily_usage(telegram_id,day,count) VALUES(?,?,0) ON CONFLICT(telegram_id,day) DO NOTHING").bind(uid, today).run();
      const inc = await env.DB.prepare("UPDATE daily_usage SET count=count+1 WHERE telegram_id=? AND day=? AND count<?").bind(uid, today, limit).run();
      if (!inc.meta?.changes) return reply({ error: "Дневной лимит исчерпан. Подключите VIP для 50 поисков в день." }, 429);
    }
    let sql = "SELECT id,source,title,price,year,region,url,image_url,created_at FROM listings WHERE 1=1", args = [];
    const phrase = [body.make, body.model].filter(Boolean).join(" ");
    if (phrase) { sql += " AND title LIKE ?"; args.push("%" + phrase + "%"); }
    if (body.region) { sql += " AND region LIKE ?"; args.push("%" + body.region + "%"); }
    if (body.priceMin !== undefined && body.priceMin !== "") { sql += " AND price>=?"; args.push(Number(body.priceMin)); }
    if (body.priceMax !== undefined && body.priceMax !== "") { sql += " AND price<=?"; args.push(Number(body.priceMax)); }
    if (body.yearMin !== undefined && body.yearMin !== "") { sql += " AND year>=?"; args.push(Number(body.yearMin)); }
    sql += " ORDER BY created_at DESC LIMIT 50";
    const result = await env.DB.prepare(sql).bind(...args).all();
    return reply({ items: result.results || [] });
  }

  if (path === "/api/saved-searches" && req.method === "GET") {
    const result = await env.DB.prepare("SELECT id,name,filters_json,enabled,created_at FROM saved_searches WHERE telegram_id=? ORDER BY id DESC").bind(uid).all();
    return reply({ items: result.results || [] });
  }
  if (path === "/api/saved-searches" && req.method === "POST") {
    const b = await req.json();
    if (!b.filters || typeof b.filters !== "object") return reply({ error: "Укажите фильтры" }, 400);
    const r = await env.DB.prepare("INSERT INTO saved_searches(telegram_id,name,filters_json,enabled) VALUES(?,?,?,1)")
      .bind(uid, b.name || "Мой поиск", JSON.stringify(b.filters)).run();
    return reply({ ok: true, id: r.meta.last_row_id });
  }
  if (path.startsWith("/api/saved-searches/") && req.method === "POST") {
    const id = Number(path.split("/").pop());
    await env.DB.prepare("DELETE FROM saved_searches WHERE id=? AND telegram_id=?").bind(id, uid).run();
    return reply({ ok: true });
  }
  if (path === "/api/vip/invoice" && req.method === "POST") {
    const price = Number(env.VIP_PRICE_STARS || 500);
    const payload = "autoradar-vip:" + uid + ":" + crypto.randomUUID();
    await env.DB.prepare("INSERT INTO payments(telegram_id,payload,stars,status) VALUES(?,?,?,'pending')").bind(uid, payload, price).run();
    const invoice = await telegram(env, "createInvoiceLink", {
      title: "AutoRadar VIP на 30 дней", description: "50 поисков в день и сохранённые запросы.",
      payload, currency: "XTR", prices: [{ label: "VIP 30 дней", amount: price }]
    });
    return reply({ url: invoice });
  }

  if (path.startsWith("/api/admin/")) {
    if (!(env.ADMIN_IDS || "").split(",").map(x => x.trim()).includes(uid)) return reply({ error: "Доступ запрещён" }, 403);
    if (path === "/api/admin/stats") {
      const [a, b, c] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) n FROM users").first(),
        env.DB.prepare("SELECT COUNT(*) n FROM listings").first(),
        env.DB.prepare("SELECT COUNT(*) n FROM payments WHERE status='paid'").first()
      ]);
      return reply({ users: a.n, listings: b.n, paid: c.n });
    }
    if (path === "/api/admin/import" && req.method === "POST") {
      const b = await req.json();
      if (!Array.isArray(b.items) || b.items.length > 200) return reply({ error: "Передайте до 200 объявлений" }, 400);
      let imported = 0;
      for (const x of b.items) {
        if (!x.source || !x.external_id || !x.title || !x.url) continue;
        await env.DB.prepare("INSERT INTO listings(source,external_id,title,price,year,region,url,image_url) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,external_id) DO UPDATE SET title=excluded.title,price=excluded.price,year=excluded.year,region=excluded.region,url=excluded.url,image_url=excluded.image_url")
          .bind(x.source, String(x.external_id), x.title, Number(x.price) || null, Number(x.year) || null, x.region || "", x.url, x.image_url || null).run();
        imported++;
      }
      return reply({ imported });
    }
  }
  return reply({ error: "Not found" }, 404);
}
export default { async fetch(request, env) { try { return await handle(request, env); } catch (e) { return reply({ error: e?.message || "Internal error" }, 500); } } };
