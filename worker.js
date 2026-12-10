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

async function ensureTelegramWebhook(env) {
  const url = "https://autoradar-api.dinosem777.workers.dev/telegram/webhook";
  const info = await telegram(env, "getWebhookInfo", {});
  if (info.url !== url) {
    const body = { url, allowed_updates: ["message", "channel_post", "pre_checkout_query"], drop_pending_updates: false };
    if (env.WEBHOOK_SECRET) body.secret_token = env.WEBHOOK_SECRET;
    await telegram(env, "setWebhook", body);
  }
}
async function ensureUser(env, u) {
  await env.DB.prepare(
    "INSERT INTO users(telegram_id,first_name,username,bot_started) VALUES(?,?,?,1) ON CONFLICT(telegram_id) DO UPDATE SET first_name=excluded.first_name,username=excluded.username,bot_started=1"
  ).bind(String(u.id), u.first_name || "", u.username || "").run();
  return env.DB.prepare("SELECT * FROM users WHERE telegram_id=?").bind(String(u.id)).first();
}
function isVip(user) { return !!user.vip_until && Date.parse(user.vip_until) > Date.now(); }

async function ensurePaymentsSchema(env) {
  // Миграция старой таблицы payments: добавляем сумму в Telegram Stars.
  try {
    await env.DB.prepare("ALTER TABLE payments ADD COLUMN stars INTEGER NOT NULL DEFAULT 0").run();
  } catch (e) {
    if (!String(e.message || e).toLowerCase().includes("duplicate column")) throw e;
  }
}

async function ensureReferralTables(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS referrals (id INTEGER PRIMARY KEY AUTOINCREMENT, referrer_id TEXT NOT NULL, referred_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS referral_rewards (referrer_id TEXT PRIMARY KEY, rewarded_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
}
async function ensureNotificationTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS vip_notification_settings (telegram_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
}
async function notifyVipUsers(env, item) {
  await ensureNotificationTable(env);
  const users = await env.DB.prepare("SELECT u.telegram_id FROM users u LEFT JOIN vip_notification_settings s ON s.telegram_id=u.telegram_id WHERE datetime(u.vip_until)>datetime('now') AND u.bot_started=1 AND COALESCE(s.enabled,1)=1").all();
  const price = item.price ? new Intl.NumberFormat("ru-RU").format(item.price) + " ₽" : "Цена не указана";
  const message = "🚗 Новое объявление в AutoRadar!\n" + String(item.title || "Автомобиль").slice(0, 500) + "\n💰 " + price + (item.year ? "\n📅 " + item.year : "") + (item.region ? "\n📍 " + item.region : "") + "\n\nОткрыть объявление: " + item.url;
  for (const user of (users.results || [])) {
    try { await telegram(env, "sendMessage", { chat_id: user.telegram_id, text: message, disable_web_page_preview: true }); } catch (e) {}
  }
}
async function ensureRouletteTables(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS roulette_wallets (telegram_id TEXT PRIMARY KEY, spins INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
}
async function addRouletteSpin(env, telegramId) {
  await ensureRouletteTables(env);
  await env.DB.prepare("INSERT INTO roulette_wallets(telegram_id,spins) VALUES(?,1) ON CONFLICT(telegram_id) DO UPDATE SET spins=spins+1,updated_at=datetime('now')").bind(String(telegramId)).run();
}
async function registerReferral(env, referredId, startPayload) {
  const match = String(startPayload || "").match(/^ref_(\d+)$/);
  if (!match || match[1] === String(referredId)) return;
  await ensureReferralTables(env);
  const referrerId = match[1];
  const referrer = await env.DB.prepare("SELECT telegram_id FROM users WHERE telegram_id=?").bind(referrerId).first();
  if (!referrer) return;
  const referralInsert = await env.DB.prepare("INSERT OR IGNORE INTO referrals(referrer_id,referred_id) VALUES(?,?)").bind(referrerId, String(referredId)).run();
  if (referralInsert.meta?.changes) {
    await addRouletteSpin(env, referrerId);
    await telegram(env, "sendMessage", { chat_id: referrerId, text: "🎡 Вам начислена 1 прокрутка рулетки за нового приглашённого друга!" }).catch(() => {});
  }
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE referrer_id=?").bind(referrerId).first();
  if (Number(count?.n || 0) >= 3) {
    const reward = await env.DB.prepare("INSERT OR IGNORE INTO referral_rewards(referrer_id) VALUES(?)").bind(referrerId).run();
    if (reward.meta?.changes) {
      const current = await env.DB.prepare("SELECT vip_until FROM users WHERE telegram_id=?").bind(referrerId).first();
      const base = current?.vip_until && Date.parse(current.vip_until) > Date.now() ? Date.parse(current.vip_until) : Date.now();
      const until = new Date(base + 86400000).toISOString();
      await env.DB.prepare("UPDATE users SET vip_until=? WHERE telegram_id=?").bind(until, referrerId).run();
      await telegram(env, "sendMessage", { chat_id: referrerId, text: "🎉 Вы пригласили 3 друзей! Вам начислен 1 день AutoRadar VIP бесплатно." }).catch(() => {});
    }
  }
}

function htmlText(value) {
  return String(value || "").replace(/<br\s*\/?\s*>/gi, "\n").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ").trim();
}

const CAR_BRANDS = [
  ["Mercedes-Benz", /\b(mercedes(?:[- ]?benz)?|мерседес(?:[- ]?бенц)?|мерс)\b/i],
  ["Volkswagen", /\b(volkswagen|vw|фольксваген|фольцваген|фольц)\b/i],
  ["BMW", /\bbmw\b|бмв|б\.м\.в/i], ["Audi", /\baudi\b|ауди/i],
  ["Toyota", /\btoyota\b|тойота|таёта/i], ["Lexus", /\blexus\b|лексус/i],
  ["Hyundai", /\bhyundai\b|хендай|хундай|хёндэ/i], ["Kia", /\bkia\b|киа/i],
  ["Nissan", /\bnissan\b|ниссан/i], ["Renault", /\brenault\b|рено/i],
  ["Skoda", /\bskoda\b|шкода/i], ["Ford", /\bford\b|форд/i],
  ["Chevrolet", /\bchevrolet\b|шевроле|шевролет/i], ["Opel", /\bopel\b|опель|опелька/i],
  ["Mazda", /\bmazda\b|мазда/i], ["Honda", /\bhonda\b|хонда/i],
  ["Mitsubishi", /\bmitsubishi\b|митсубиси|мицубиси/i], ["Subaru", /\bsubaru\b|субару/i],
  ["Peugeot", /\bpeugeot\b|пежо/i], ["Citroen", /\bcitroen\b|ситроен|ситруен/i],
  ["Volvo", /\bvolvo\b|вольво/i], ["Land Rover", /\bland[\s-]?rover\b|ленд[\s-]?ровер|лендровер/i],
  ["Porsche", /\bporsche\b|порше/i], ["Jeep", /\bjeep\b|джип/i],
  ["Suzuki", /\bsuzuki\b|сузуки/i], ["Daewoo", /\bdaewoo\b|дэу|деу/i],
  ["Lada", /\blada\b|лада|ваз(?:-?\d{2,5})?|жигули|жигуль/i],
  ["ГАЗ", /\bгаз(?:ель|он|3110|24|21)?\b/i], ["УАЗ", /\bуаз\b|\buaz\b/i],
  ["ЗАЗ", /\bзаз\b|\bzaz\b|запорожец/i], ["ИЖ", /\bиж\b|\bizh\b|иж[ -]?(?:2126|2715|одa|ода)/i],
  ["Москвич", /москвич/i], ["Волга", /\bволга\b/i],
  ["Chery", /\bchery\b|чери/i], ["Geely", /\bgeely\b|джили|джили\b|гили/i],
  ["Haval", /\bhaval\b|хавал|хавейл/i], ["Changan", /\bchangan\b|чанган/i],
  ["Great Wall", /\bgreat[\s-]?wall\b|грей[тд]\s*волл|грейтволл/i],
  ["Lifan", /\blifan\b|лифан/i], ["BYD", /\bbyd\b|бид\b/i],
  ["Exeed", /\bexeed\b|эксид|эксид/i], ["Omoda", /\bomoda\b|омода/i],
  ["Jaecoo", /\bjaecoo\b|джейку/i], ["Jetour", /\bjetour\b|джетур/i],
  ["Tank", /\btank\b|танк\b/i], ["Belgee", /\bbelgee\b|белджи|белджи/i],
  ["Kaiyi", /\bkaiyi\b|кайи/i], ["JAC", /\bjac\b|джак/i],
  ["GAC", /\bgac\b|гак\b/i], ["FAW", /\bfaw\b|фав\b/i],
  ["Dongfeng", /\bdongfeng\b|дунфэн|донгфенг/i], ["Hozon", /\bhozon\b|нетта/i],
  ["Li Auto", /\bli[\s-]?auto\b|лисян|ли\s*сян/i], ["Zeekr", /\bzeekr\b|зикр/i],
  ["Voyah", /\bvoyah\b|воя\b/i], ["Hongqi", /\bhongqi\b|хончи/i],
  ["Livan", /\blivan\b|ливан/i], ["Moskvich", /москвич/i],
  ["Daewoo", /\bdaewoo\b|дэу|деу/i], ["Datsun", /\bdatsun\b|датсун/i],
  ["Ravon", /\bravon\b|равон/i], ["ЗИЛ", /\bзил\b|\bzil\b/i],
  ["КАМАЗ", /\bкамаз\b|\bkamaz\b/i], ["МАЗ", /\bмаз\b|\bmaz\b/i],
  ["ПАЗ", /\bпаз\b|\bpaz\b/i], ["ЛуАЗ", /\bлуаз\b|\bluaz\b/i],
  ["ЗАЗ", /\bзаз\b|\bzaz\b|запорожец/i], ["Tesla", /\btesla\b|тесла/i],
  ["Mini", /\bmini\b|миникупер|мини купер/i], ["Fiat", /\bfiat\b|фиат/i],
  ["Dodge", /\bdodge\b|додж/i], ["Chrysler", /\bchrysler\b|крайслер/i],
  ["Cadillac", /\bcadillac\b|кадиллак/i], ["Infiniti", /\binfiniti\b|инфинити/i],
  ["Acura", /\bacura\b|акура/i], ["Isuzu", /\bisuzu\b|исузу/i],
  ["SsangYong", /\bssang[\s-]?yong\b|сангйонг|санг ёнг/i],
  ["Great Wall", /\bgreat[\s-]?wall\b|грейт волл/i],
  ["Alfa Romeo", /\balfa[\s-]?romeo\b|альфа[\s-]?ромео/i],
  ["Jaguar", /\bjaguar\b|ягуар/i], ["Land Rover", /\bland[\s-]?rover\b|лендровер/i],
  ["Mitsubishi", /\bmitsubishi\b|митсубиси|мицубиси/i],
  ["Volga", /\bволга\b/i], ["Москвич", /москвич/i]
];

// Некоторые продавцы указывают только модель или народное название без марки.
const CAR_MODEL_ALIASES = [
  ["Lada", /\b(приора|гранта|калина|нива|нива\s*шевроле|шеви\s*нива|веста|ларгус|иксрей|x[\s-]?ray|самара|спутник|копейка|двойка|тройка|четверка|четвёрка|пятерка|пятёрка|шестерка|шестёрка|семерка|семёрка|восьмерка|восьмёрка|девятка|десятка|одиннадцатая|двенадцатая|2110|2111|2112|2101|2105|2106|2107|2108|2109|2113|2114|2115)\b/i],
  ["Toyota", /\b(камри|королла|рав4|рав\s*4|авенсис|карина|калдина|прадо|крузак|ланд\s*крузер|ярис|аурис|хайлендер|венза)\b/i],
  ["BMW", /\b(бумер|копейка\s*бмв|трешка|трёшка|пятерка\s*бмв|пятёрка\s*бмв|семерка\s*бмв|х[1-7])\b/i],
  ["Mercedes-Benz", /\b(гелик|ешка|е[\s-]?класс|цешка|с[\s-]?класс|эс[\s-]?класс|млка|глк|гле|глс)\b/i],
  ["Volkswagen", /\b(пассат|поло|гольф|туарег|тигуан|джетта|транспортер|кадди|шара(н|нн))\b/i],
  ["Hyundai", /\b(солярис|акцент|соната|элантра|туссан|санта[\s-]?фе|крета|гетц|ай[\s-]?30|ай[\s-]?40)\b/i],
  ["Kia", /\b(рио|сид|ceed|церато|оптима|к5|спортаж|соренто|пиканто|мохаве)\b/i],
  ["Opel", /\b(астра|вектра|корса|инсигния|зафира|фронтера|мерива|омега|кадет)\b/i],
  ["Ford", /\b(фокус|мондео|фиеста|фьюжн|эксплорер|куга|эскейп|транзит|форд\s*ка|с[\s-]?макс)\b/i],
  ["Chevrolet", /\b(ланос|лачетти|круз|авео|нива\s*шевроле|каптива|эпика|тахо|орландо)\b/i],
  ["Nissan", /\b(альмера|кашкай|х[\s-]?трейл|икстрейл|теана|тида|жук|патфайндер|мурано|примера|ноут|жук)\b/i],
  ["Renault", /\b(логан|сандеро|дастер|меган|лагуна|сценик|каптур|арканa|колеос|клио)\b/i],
  ["Mazda", /\b(мазда\s*[236]|матрешка|матрешка|сх[\s-]?[3579]|cx[\s-]?[3579]|трибьют)\b/i],
  ["Mitsubishi", /\b(лансер|лансер\s*9|лансер\s*10|аутлендер|паджеро|галант|кольт|асх)\b/i],
  ["Honda", /\b(цивик|аккорд|cr[\s-]?v|срв|джаз|пилот|фит|стрим)\b/i],
  ["Audi", /\b(а[3-8]|ку[3578]|q[3578]|ауди\s*[aA][3-8])\b/i],
  ["Skoda", /\b(октавия|рапид|суперб|фабия|йети|кодиак|карок)\b/i],
  ["Peugeot", /\b(партнер|партнёр|308|408|407|307|3008|5008)\b/i],
  ["Citroen", /\b(с4|с5|берлинго|джампер|джампи)\b/i],
  ["Chery", /\b(тигго|tiggo|амулет|фора|аризо|exeed)\b/i],
  ["Geely", /\b(атлас|эмгранд|кулрей|coolray|тугелла|монжаро|окавango|белджи)\b/i],
  ["Haval", /\b(джолион|ф7|ф[57]|h[2679]|дарго)\b/i],
  ["Daewoo", /\b(нексия|матиз|матис|дамас|джентра)\b/i],
  ["UAZ", /\b(буханка|патриот|хантер|козлик|469)\b/i],
  ["ГАЗ", /\b(газель|соболь|волга\s*3110|газ\s*3110)\b/i],
  ["Datsun", /\b(он[\s-]?до|ми[\s-]?до)\b/i],
  ["Lexus", /\b(rx[\s-]?\d{3}|lx[\s-]?\d{3}|es[\s-]?\d{3}|gx[\s-]?\d{3})\b/i],
  ["Subaru", /\b(форестер|аутбек|импреза|легаси)\b/i],
  ["Volvo", /\b(xc[\s-]?(?:60|90|70)|s[\s-]?(?:60|80)|v[\s-]?40)\b/i]
];
function extractCarListing(value) {
  const text = String(value || "").replace(/\\s+/g, " ").trim();
  // Ищем сумму с валютой/обозначением или явным словом «цена».
  // Форматы: 5000, 5 000, 5.000, 5000₽, 5 000 рублей, 5тыс, 5к,
  // 5.000тыс, 50.000к, 5.000р и аналогичные.
  const number = "(\\\\d{1,3}(?:[\\\\s.,]\\\\d{3})+|\\\\d{4,12}|\\\\d{1,3})";
  const patterns = [
    new RegExp("(?:цена|стоимость|за|от)\\\\s*[:\\\\-]?\\\\s*(" + number + ")\\\\s*(тыс(?:яч(?:а|и)?)?\\\\.?|к\\\\.?|₽|р(?:уб(?:лей|ля)?)?\\\\.?)?", "i"),
    new RegExp("(" + number + ")\\\\s*(тыс(?:яч(?:а|и)?)?\\\\.?|к\\\\.?|₽|р(?:уб(?:лей|ля)?)?\\\\.?)", "i"),
    new RegExp("\\\\b(" + number + ")\\\\b")
  ];
  let price = 0;
  for (let i = 0; i < patterns.length; i++) {
    const match = text.match(patterns[i]);
    if (!match) continue;
    const raw = match[1];
    const suffix = String(match[2] || "");
    const digits = raw.replace(/[^\\\\d]/g, "");
    if (!digits) continue;
    // 2012, 2020 и другие годы сами по себе не считаем ценой.
    if (!suffix && /^(?:19\\\\d{2}|20[0-3]\\\\d)$/.test(digits)) continue;
    const multiplier = /(?:тыс|к)/i.test(suffix) ? 1000 : 1;
    const amount = Number(digits) * multiplier;
    if (Number.isSafeInteger(amount) && amount >= 1000 && amount <= 10000000000) {
      price = amount;
      break;
    }
  }
  if (!price) return null;
  const brand = CAR_BRANDS.find(([, re]) => re.test(text));
  const model = brand ? null : CAR_MODEL_ALIASES.find(([, re]) => re.test(text));
  const make = brand?.[0] || model?.[0] || null;
  const year = text.match(/\\b(19[89]\\d|20[0-3]\\d)\\b/);
  return { make, price, year: year ? Number(year[1]) : null };
}
function isValidCarListing(value) { return !!extractCarListing(value); }

function parseTelegramPreview(html, username) {
  const source = String(html || "");
  const markers = [...source.matchAll(/data-post=["']([^"']+)["']/gi)];
  const found = [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    const chunk = source.slice(marker.index || 0, i + 1 < markers.length ? markers[i + 1].index : source.length);
    const postPath = String(marker[1] || "");
    const id = postPath.split("/").pop();
    if (!id) continue;

    const textMatch = chunk.match(/<div[^>]*class=["'][^"']*tgme_widget_message_text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const captionMatch = chunk.match(/<div[^>]*class=["'][^"']*tgme_widget_message_caption[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const text = htmlText((textMatch || captionMatch || [, ""])[1]);
    const parsed = extractCarListing(text);
    const price = parsed?.price ?? null;
    const yearMatch = parsed?.year ? [String(parsed.year)] : null;

    // Telegram preview photos are usually stored as CSS background-image;
    // some post layouts expose the image through src/data-src instead.
    const backgroundMatch = chunk.match(/background-image\s*:\s*url\(\s*(['"]?)(.*?)\1\s*\)/i);
    const sourceMatch = chunk.match(/(?:src|data-src)=["'](https?:\/\/[^"']+)["']/i);
    let imageUrl = backgroundMatch?.[2] || sourceMatch?.[1] || null;
    if (imageUrl) imageUrl = imageUrl.replace(/&amp;/g, "&").replace(/&#38;/g, "&");

    found.push({
      source: "telegram:@" + username,
      external_id: username + "_" + id,
      title: text.slice(0, 500),
      price,
      year: yearMatch ? Number(yearMatch[0]) : null,
      region: "",
      url: "https://t.me/" + username + "/" + id,
      image_url: imageUrl
    });
  }
  return found.slice(-40);
}
async function ensureVipFeedTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS vip_new_listings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id INTEGER NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL DEFAULT (datetime('now','+7 days'))
  )`).run();
}

function normalizeListingTitle(value) {
  return String(value || "").toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\+?\d[\d()\s-]{7,}\d/g, " ")
    .replace(/[^a-zа-яё0-9]+/gi, " ")
    .replace(/\b(продам|продается|продаётся|срочно|торг|обмен|цена|руб|рублей|собственник|владелец|звонить|писать|whatsapp|telegram|телефон|авто|автомобиль)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
}
function listingSimilarity(a, b) {
  const aa = new Set(normalizeListingTitle(a).split(" ").filter(x => x.length > 1));
  const bb = new Set(normalizeListingTitle(b).split(" ").filter(x => x.length > 1));
  if (!aa.size || !bb.size) return 0;
  let common = 0;
  for (const word of aa) if (bb.has(word)) common++;
  return common / (aa.size + bb.size - common);
}
async function ensureListingDedupe(env) {
  try { await env.DB.prepare("ALTER TABLE listings ADD COLUMN dedupe_key TEXT").run(); } catch (e) {
    if (!String(e.message || e).toLowerCase().includes("duplicate column")) throw e;
  }
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_listings_dedupe_key ON listings(dedupe_key)").run();
}
async function findDuplicateListing(env, item) {
  const key = normalizeListingTitle(item.title);
  if (!key) return null;
  const exact = await env.DB.prepare("SELECT id,url FROM listings WHERE dedupe_key=? LIMIT 1").bind(key).first();
  if (exact) return exact;
  const price = Number(item.price);
  const minPrice = Math.floor(price * 0.97);
  const maxPrice = Math.ceil(price * 1.03);
  const candidates = await env.DB.prepare(
    "SELECT id,url,title,price,year FROM listings WHERE created_at>=datetime('now','-120 days') AND price BETWEEN ? AND ? AND (year IS NULL OR ? IS NULL OR year=?) ORDER BY id DESC LIMIT 150"
  ).bind(minPrice, maxPrice, item.year ?? null, item.year ?? null).all();
  for (const candidate of candidates.results || []) {
    const similarity = listingSimilarity(item.title, candidate.title);
    if (similarity < (item.price && candidate.price ? 0.78 : 0.91)) continue;
    if (item.price && candidate.price) {
      const delta = Math.abs(Number(item.price) - Number(candidate.price)) / Math.max(Number(item.price), Number(candidate.price), 1);
      if (delta > 0.03) continue;
    }
    if (item.year && candidate.year && Number(item.year) !== Number(candidate.year)) continue;
    return candidate;
  }
  return null;
}
async function ensureVipReadTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS vip_feed_reads (telegram_id TEXT PRIMARY KEY, last_seen TEXT NOT NULL DEFAULT (datetime('now')))").run();
}

async function saveTelegramListing(env, item) {
  const parsed = extractCarListing(item.title);
  if (!parsed) return { rejected: true };
  item.price = parsed.price;
  item.year = parsed.year ?? item.year ?? null;
  const existing = await env.DB.prepare("SELECT id FROM listings WHERE source=? AND external_id=?").bind(item.source, String(item.external_id)).first();
  if (!existing) {
    const duplicate = await findDuplicateListing(env, item);
    if (duplicate) return { duplicate: true, existing_id: duplicate.id };
  }
  const dedupeKey = normalizeListingTitle(item.title);
  await env.DB.prepare("INSERT INTO listings(source,external_id,title,price,year,region,url,image_url,dedupe_key) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source,external_id) DO UPDATE SET title=excluded.title,price=COALESCE(excluded.price,listings.price),year=COALESCE(excluded.year,listings.year),url=excluded.url,image_url=COALESCE(excluded.image_url,listings.image_url),dedupe_key=excluded.dedupe_key")
    .bind(item.source, String(item.external_id), item.title, item.price, item.year || null, item.region || "", item.url, item.image_url || null, dedupeKey).run();
  if (!existing) {
    const saved = await env.DB.prepare("SELECT id FROM listings WHERE source=? AND external_id=?").bind(item.source, String(item.external_id)).first();
    if (saved?.id) await env.DB.prepare("INSERT OR IGNORE INTO vip_new_listings(listing_id) VALUES(?)").bind(saved.id).run();
    await notifyVipUsers(env, item);
  }
  return { created: !existing, duplicate: false };
}
async function ensureSourcesTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    last_run TEXT,
    last_error TEXT,
    last_checked_count INTEGER NOT NULL DEFAULT 0,
    last_imported_count INTEGER NOT NULL DEFAULT 0,
    last_rejected_count INTEGER NOT NULL DEFAULT 0,
    total_imported INTEGER NOT NULL DEFAULT 0,
    total_rejected INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS source_schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  const migration = await env.DB.prepare("SELECT name FROM source_schema_migrations WHERE name='source_diagnostics_v1'").first();
  if (!migration) {
    const columns = [
      "last_checked_count INTEGER NOT NULL DEFAULT 0",
      "last_imported_count INTEGER NOT NULL DEFAULT 0",
      "last_rejected_count INTEGER NOT NULL DEFAULT 0",
      "total_imported INTEGER NOT NULL DEFAULT 0",
      "total_rejected INTEGER NOT NULL DEFAULT 0"
    ];
    for (const column of columns) {
      try { await env.DB.prepare("ALTER TABLE sources ADD COLUMN " + column).run(); }
      catch (e) { if (!String(e.message || e).toLowerCase().includes("duplicate column")) throw e; }
    }
    await env.DB.prepare("INSERT OR IGNORE INTO source_schema_migrations(name) VALUES('source_diagnostics_v1')").run();
  }
}
async function ingestTelegramMessage(env, message, kind) {
  await ensureSourcesTable(env);
  const chat = message?.chat;
  if (!chat) return;
  const username = String(chat.username || "").toLowerCase();
  const sources = await env.DB.prepare("SELECT id,name,config_json FROM sources WHERE kind=? AND enabled=1").bind(kind).all();
  const source = (sources.results || []).find(s => {
    try { const c = JSON.parse(s.config_json || "{}"); return (username && String(c.username || "").toLowerCase() === username) || (c.chat_id && String(c.chat_id) === String(chat.id)); } catch { return false; }
  });
  if (!source) return;
  const raw = message.text || message.caption || "";
  const text = String(raw).replace(/\s+/g, " ").trim();
  const parsed = extractCarListing(text);
  if (!parsed) {
    await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_checked_count=1,last_imported_count=0,last_rejected_count=1,total_rejected=total_rejected+1 WHERE id=?").bind(source.id).run();
    return;
  }
  await ensureVipFeedTable(env);
  await ensureListingDedupe(env);
  const photo = message.photo?.slice(-1)[0];
  const link = username ? "https://t.me/" + username + "/" + message.message_id : "https://t.me/c/" + String(chat.id).replace(/^-100/, "") + "/" + message.message_id;
  const result = await saveTelegramListing(env, {
    source: source.name, external_id: String(chat.id) + "_" + message.message_id,
    title: text.slice(0, 500), price: parsed.price, year: parsed.year ?? null,
    region: "", url: link, image_url: photo?.file_id ? null : null
  });
  await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_checked_count=1,last_imported_count=?,last_rejected_count=0,total_imported=total_imported+? WHERE id=?")
    .bind(result?.created ? 1 : 0,result?.created ? 1 : 0,source.id).run();
}
async function collectTelegramChannels(env) {
  await ensureSourcesTable(env);
  await ensureVipFeedTable(env);
  await ensureListingDedupe(env);
  // Публичные каналы И публичные группы/чаты проверяем одинаково через открытый
  // Telegram preview. Вступление и добавление бота для этого не требуются.
  const rows = await env.DB.prepare("SELECT id,name,kind,config_json FROM sources WHERE kind IN ('telegram_channel','telegram_group') AND enabled=1 ORDER BY id LIMIT 20").all();
  const sources = rows.results || [];
  for (let offset = 0; offset < sources.length; offset += 4) {
    const batch = sources.slice(offset, offset + 4);
    await Promise.all(batch.map(async row => {
      let username = "";
      try { username = String(JSON.parse(row.config_json || "{}").username || "").replace(/^@/, "").replace(/\\/$/, ""); } catch {}
      if (!username) {
        await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_error='Не указано публичное имя Telegram. Для приватного чата нужен доступ бота.' WHERE id=?").bind(row.id).run();
        return;
      }
      try {
        const response = await fetch("https://t.me/s/" + encodeURIComponent(username), {
          headers: { "User-Agent": "Mozilla/5.0 AutoRadarBot/1.0" },
          signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) throw new Error("Telegram вернул HTTP " + response.status + ". Возможно, источник закрытый или недоступен.");
        const html = await response.text();
        const items = parseTelegramPreview(html, username);
        const validItems = items.filter(item => !!extractCarListing(item.title));
        const rejected = items.length - validItems.length;
        const results = await Promise.all(validItems.map(item => saveTelegramListing(env, item)));
        const imported = results.filter(result => result?.created).length;
        await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_error=NULL,last_checked_count=?,last_imported_count=?,last_rejected_count=?,total_imported=total_imported+?,total_rejected=total_rejected+? WHERE id=?")
          .bind(items.length,imported,rejected,imported,rejected,row.id).run();
      } catch (e) {
        await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_error=?,last_checked_count=0,last_imported_count=0,last_rejected_count=0 WHERE id=?")
          .bind(String(e.message || e).slice(0, 300), row.id).run();
      }
    }));
  }
}
async function collectVkGroups(env) {
  await ensureSourcesTable(env);
  const rows = await env.DB.prepare("SELECT id,name,config_json FROM sources WHERE kind='vk_group' AND enabled=1 ORDER BY id LIMIT 30").all();
  for (const row of rows.results || []) {
    let checked = 0, rejected = 0, imported = 0;
    try {
      if (!env.VK_ACCESS_TOKEN) throw new Error("Не задан VK_ACCESS_TOKEN в Cloudflare Worker → Settings → Variables and Secrets.");
      const cfg = JSON.parse(row.config_json || "{}"), domain = String(cfg.domain || "").trim();
      if (!domain) throw new Error("Не указан адрес сообщества ВКонтакте.");
      const params = new URLSearchParams({ domain, count: "30", filter: "owner", access_token: env.VK_ACCESS_TOKEN, v: "5.199" });
      const response = await fetch("https://api.vk.com/method/wall.get?" + params.toString());
      const data = await response.json();
      if (data.error) throw new Error("VK API: " + (data.error.error_msg || "ошибка доступа") + " (код " + data.error.error_code + ")");
      for (const post of (data.response?.items || [])) {
        const body = String(post.text || "").replace(/\s+/g, " ").trim();
        checked++;
        const parsed = extractCarListing(body);
        if (!parsed) { rejected++; continue; }
        let photo = null;
        for (const attachment of (post.attachments || [])) if (attachment.type === "photo") {
          const sizes = attachment.photo?.sizes || [];
          photo = sizes.sort((a,b) => (b.width||0)*(b.height||0) - (a.width||0)*(a.height||0))[0]?.url || null;
          if (photo) break;
        }
        const result = await saveTelegramListing(env, { source: row.name, external_id: String(post.owner_id)+"_"+String(post.id), title: body.slice(0,500),
          price: parsed.price, year: parsed.year ?? null, region:"", url:"https://vk.com/wall"+post.owner_id+"_"+post.id, image_url:photo });
        if (result?.created) imported++;
      }
      await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_error=NULL,last_checked_count=?,last_imported_count=?,last_rejected_count=?,total_imported=total_imported+?,total_rejected=total_rejected+? WHERE id=?")
        .bind(checked,imported,rejected,imported,rejected,row.id).run();
    } catch(e) {
      await env.DB.prepare("UPDATE sources SET last_run=datetime('now'),last_error=?,last_checked_count=?,last_imported_count=?,last_rejected_count=? WHERE id=?")
        .bind(String(e.message||e).slice(0,300),checked,imported,rejected,row.id).run();
    }
  }
}
async function handle(req, env) {
  const url = new URL(req.url), path = url.pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (path === "/" || path === "/health") return reply({ ok: true, service: "autoradar-api", status: "online" });

  // Public aggregate only: total listing count, no personal or listing-level data.
  if (path === "/api/public/stats" && req.method === "GET") {
    const total = await env.DB.prepare("SELECT COUNT(*) AS total FROM listings").first();
    return reply({ listings: Number(total?.total || 0), updated_at: new Date().toISOString() });
  }

  if (path === "/telegram/webhook" && req.method === "POST") {
    await ensurePaymentsSchema(env);
    if (env.WEBHOOK_SECRET && req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return reply({ error: "forbidden" }, 403);
    const update = await req.json();
    if (update.channel_post) await ingestTelegramMessage(env, update.channel_post, "telegram_channel");
    if (update.message?.chat && ["group", "supergroup"].includes(update.message.chat.type)) await ingestTelegramMessage(env, update.message, "telegram_group");
    if (update.message?.from && /^\/start(?:\s|$)/.test(update.message?.text || "")) {
      const u = update.message.from;
      const before = await env.DB.prepare("SELECT telegram_id FROM users WHERE telegram_id=?").bind(String(u.id)).first();
      await ensureUser(env, u);
      await env.DB.prepare("UPDATE users SET bot_started=1 WHERE telegram_id=?").bind(String(u.id)).run();
      await ensureNotificationTable(env);
      await env.DB.prepare("INSERT OR IGNORE INTO vip_notification_settings(telegram_id,enabled) VALUES(?,1)").bind(String(u.id)).run();
      if (!before) await registerReferral(env, u.id, (update.message.text || "").split(/\s+/)[1] || "");
      await telegram(env, "sendMessage", { chat_id: u.id, text: "AutoRadar подключён! Откройте приложение через кнопку меню бота.\n\nVIP: 50 поисков в день, лента новых авто и уведомления. Пригласите 3 друзей по своей ссылке — получите 1 день VIP бесплатно." }).catch(() => {});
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
        const payload = String(p.invoice_payload || "");
        if (payload.startsWith("autoradar-listing:") && Number(payment.stars) === 100) {
          const draft = await env.DB.prepare("SELECT * FROM pending_user_listings WHERE payload=? AND telegram_id=? AND status='pending'").bind(payload, String(u.id)).first();
          if (draft) {
            const externalId = "user_" + String(u.id) + "_" + crypto.randomUUID();
            await env.DB.batch([
              env.DB.prepare("UPDATE pending_user_listings SET status='moderation' WHERE payload=? AND status='pending'").bind(payload),
              env.DB.prepare("UPDATE payments SET status='paid',telegram_charge_id=? WHERE payload=? AND status='pending'").bind(p.telegram_payment_charge_id, payload)
            ]);
            await telegram(env, "sendMessage", { chat_id: u.id, text: "⭐ Оплата получена! Ваше объявление отправлено на модерацию. После проверки администратором вы получите уведомление о решении." }).catch(() => {});
          }
        } else {
          const days = Number(payload.split(":")[1]);
          const expected = days === 7 ? 300 : (days === 30 ? 600 : 0);
          if (expected && expected === Number(payment.stars)) {
            const current = await env.DB.prepare("SELECT vip_until FROM users WHERE telegram_id=?").bind(String(u.id)).first();
            const base = current?.vip_until && Date.parse(current.vip_until) > Date.now() ? Date.parse(current.vip_until) : Date.now();
            const until = new Date(base + days * 86400000).toISOString();
            await env.DB.batch([
              env.DB.prepare("UPDATE payments SET status='paid',telegram_charge_id=? WHERE payload=? AND status='pending'").bind(p.telegram_payment_charge_id, payload),
              env.DB.prepare("UPDATE users SET vip_until=? WHERE telegram_id=?").bind(until, String(u.id))
            ]);
            await telegram(env, "sendMessage", { chat_id: u.id, text: "⭐ AutoRadar VIP активирован на " + days + " дней! Уведомления о новых авто включены." }).catch(() => {});
          }
        }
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
    await ensureReferralTables(env);
    await ensureNotificationTable(env);
    const referrals = await env.DB.prepare("SELECT COUNT(*) AS n FROM referrals WHERE referrer_id=?").bind(uid).first();
    const reward = await env.DB.prepare("SELECT referrer_id FROM referral_rewards WHERE referrer_id=?").bind(uid).first();
    const notification = await env.DB.prepare("SELECT enabled FROM vip_notification_settings WHERE telegram_id=?").bind(uid).first();
    await ensureRouletteTables(env);
    const roulette = await env.DB.prepare("SELECT spins FROM roulette_wallets WHERE telegram_id=?").bind(uid).first();
    return reply({
      user: { id: tgUser.id, first_name: tgUser.first_name || "", is_vip: vip, is_admin: isAdmin, vip_until: user.vip_until, bot_started: !!user.bot_started },
      usage: { used: usage?.count || 0, limit, unlimited: isAdmin },
      referral: { count: Number(referrals?.n || 0), rewarded: !!reward, link: "https://t.me/AutoRadarSearch_Bot?start=ref_" + uid },
      roulette: { spins: Number(roulette?.spins || 0) },
      notifications_enabled: notification ? !!notification.enabled : true
    });
  }

  if (path === "/api/roulette/spin" && req.method === "POST") {
    await ensureRouletteTables(env);
    const spent = await env.DB.prepare("UPDATE roulette_wallets SET spins=spins-1,updated_at=datetime('now') WHERE telegram_id=? AND spins>0").bind(uid).run();
    if (!spent.meta?.changes) return reply({ error: "Нет доступных прокруток. Пригласите друга, чтобы получить попытку." }, 409);
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    const roll = bytes[0] % 10000;
    let prize = "empty", hours = 0;
    if (roll >= 9700 && roll < 9900) { prize = "hour"; hours = 1; }
    else if (roll >= 9900 && roll < 9980) { prize = "day"; hours = 24; }
    else if (roll >= 9980) { prize = "three_days"; hours = 72; }
    if (hours) {
      const current = await env.DB.prepare("SELECT vip_until FROM users WHERE telegram_id=?").bind(uid).first();
      const base = current?.vip_until && Date.parse(current.vip_until) > Date.now() ? Date.parse(current.vip_until) : Date.now();
      const until = new Date(base + hours * 3600000).toISOString();
      await env.DB.prepare("UPDATE users SET vip_until=? WHERE telegram_id=?").bind(until, uid).run();
    }
    const balance = await env.DB.prepare("SELECT spins FROM roulette_wallets WHERE telegram_id=?").bind(uid).first();
    const labels = { empty: "Пусто 😕", hour: "🎉 Premium на 1 час!", day: "🎉 Premium на 1 день!", three_days: "🏆 Premium на 3 дня!" };
    return reply({ ok: true, prize, label: labels[prize], spins: Number(balance?.spins || 0), vip_until: hours ? (await env.DB.prepare("SELECT vip_until FROM users WHERE telegram_id=?").bind(uid).first())?.vip_until : user.vip_until });
  }

  if (path === "/api/notifications" && req.method === "POST") {
    if (!vip && !isAdmin) return reply({ error: "Уведомления доступны пользователям VIP." }, 403);
    await ensureNotificationTable(env);
    const body = await req.json();
    const enabled = body.enabled ? 1 : 0;
    await env.DB.prepare("INSERT INTO vip_notification_settings(telegram_id,enabled,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(telegram_id) DO UPDATE SET enabled=excluded.enabled,updated_at=datetime('now')").bind(uid, enabled).run();
    return reply({ ok: true, enabled: !!enabled });
  }

  if (path === "/api/vip/new-listings/read" && req.method === "POST") {
    if (!vip && !isAdmin) return reply({ error: "Лента новых объявлений доступна только пользователям VIP." }, 403);
    await ensureVipReadTable(env);
    await env.DB.prepare("INSERT INTO vip_feed_reads(telegram_id,last_seen) VALUES(?,datetime('now')) ON CONFLICT(telegram_id) DO UPDATE SET last_seen=datetime('now')").bind(uid).run();
    return reply({ ok: true });
  }

  if (path === "/api/vip/new-listings" && req.method === "GET") {
    if (!vip && !isAdmin) return reply({ error: "Лента новых объявлений доступна только пользователям VIP." }, 403);
    await ensureVipFeedTable(env);
    await ensureVipReadTable(env);
    const result = await env.DB.prepare("SELECT l.id,l.source,l.title,l.price,l.year,l.region,l.url,l.image_url,n.created_at AS detected_at FROM vip_new_listings n JOIN listings l ON l.id=n.listing_id WHERE n.expires_at>datetime('now') ORDER BY n.id DESC LIMIT 100").all();
    const read = await env.DB.prepare("SELECT last_seen FROM vip_feed_reads WHERE telegram_id=?").bind(uid).first();
    const unread = await env.DB.prepare("SELECT COUNT(*) AS n FROM vip_new_listings WHERE expires_at>datetime('now') AND created_at>COALESCE(?, '1970-01-01')").bind(read?.last_seen || null).first();
    const items = result.results || [];
    return reply({ items, unread_count: Number(unread?.n || 0) });
  }

  if (path === "/api/search" && req.method === "POST") {
    const body = await req.json();
    if (!isAdmin) {
      await env.DB.prepare("INSERT INTO daily_usage(telegram_id,day,count) VALUES(?,?,0) ON CONFLICT(telegram_id,day) DO NOTHING").bind(uid, today).run();
      const inc = await env.DB.prepare("UPDATE daily_usage SET count=count+1 WHERE telegram_id=? AND day=? AND count<?").bind(uid, today, limit).run();
      if (!inc.meta?.changes) return reply({ error: "Дневной лимит исчерпан. Подключите VIP для 50 поисков в день." }, 429);
    }
    let sql = "SELECT id,source,title,price,year,region,url,image_url,created_at FROM listings WHERE 1=1", args = [];
    if (!vip && !isAdmin) sql += " AND source NOT LIKE 'telegram:%'";
    if (body.make) { sql += " AND title LIKE ?"; args.push("%" + String(body.make).trim() + "%"); }
    if (body.priceMin !== undefined && body.priceMin !== "") { sql += " AND price>=?"; args.push(Number(body.priceMin)); }
    if (body.priceMax !== undefined && body.priceMax !== "") { sql += " AND price<=?"; args.push(Number(body.priceMax)); }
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
  if (path === "/api/listings/invoice" && req.method === "POST") {
    await ensurePaymentsSchema(env);
    const body = await req.json().catch(() => ({}));
    const make = String(body.make || "").trim().slice(0,60);
    const model = String(body.model || "").trim().slice(0,80);
    const price = Number(body.price);
    const year = body.year ? Number(body.year) : null;
    const region = String(body.region || "").trim().slice(0,100);
    const contactUrl = String(body.contact_url || "").trim().slice(0,300);
    const imageUrl = String(body.image_url || "").trim().slice(0,500);
    if (!make || !model || !Number.isSafeInteger(price) || price < 1 || price > 1000000000 || !contactUrl || contactUrl.length > 300 || !/^https:\/\//i.test(contactUrl)) return reply({ error: "Обязательно укажите марку, модель, цену и контактную ссылку https:// (например, Telegram)." }, 400);
    if (year && (year < 1950 || year > 2027)) return reply({ error: "Проверьте год выпуска." }, 400);
    if (imageUrl && !/^https:\/\//i.test(imageUrl)) return reply({ error: "Ссылка на фото должна начинаться с https://." }, 400);
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS pending_user_listings (payload TEXT PRIMARY KEY,telegram_id TEXT NOT NULL,title TEXT NOT NULL,price INTEGER NOT NULL,year INTEGER,region TEXT,contact_url TEXT NOT NULL,image_url TEXT,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    const title = make + " " + model;
    const payload = "autoradar-listing:" + uid + ":" + crypto.randomUUID();
    await env.DB.prepare("INSERT INTO pending_user_listings(payload,telegram_id,title,price,year,region,contact_url,image_url) VALUES(?,?,?,?,?,?,?,?)")
      .bind(payload, uid, title, price, year, region, contactUrl, imageUrl || null).run();
    await env.DB.prepare("INSERT INTO payments(telegram_id,payload,amount,stars,status) VALUES(?,?,100,100,'pending')").bind(uid, payload).run();
    const invoice = await telegram(env, "createInvoiceLink", {
      title: "Публикация объявления AutoRadar",
      description: "Размещение объявления автомобиля в базе AutoRadar без срока удаления.",
      payload, currency: "XTR", prices: [{ label: "Публикация навсегда", amount: 100 }]
    });
    return reply({ url: invoice });
  }

  if (path === "/api/vip/invoice" && req.method === "POST") {
    await ensurePaymentsSchema(env);
    const body = await req.json().catch(() => ({}));
    const days = Number(body.days);
    const price = days === 7 ? 300 : (days === 30 ? 600 : 0);
    if (!price) return reply({ error: "Выберите тариф на 7 или 30 дней." }, 400);
    const payload = "autoradar-vip:" + days + ":" + uid + ":" + crypto.randomUUID();
    await env.DB.prepare("INSERT INTO payments(telegram_id,payload,amount,stars,status) VALUES(?,?,?,?,'pending')").bind(uid, payload, price, price).run();
    const invoice = await telegram(env, "createInvoiceLink", {
      title: "AutoRadar VIP на " + days + " дней",
      description: "50 поисков в день, новые объявления и уведомления в Telegram.",
      payload, currency: "XTR", prices: [{ label: "VIP " + days + " дней", amount: price }]
    });
    return reply({ url: invoice });
  }

  if (path.startsWith("/api/admin/")) {
    await ensureSourcesTable(env);
    if (!(env.ADMIN_IDS || "").split(",").map(x => x.trim()).includes(uid)) return reply({ error: "Доступ запрещён" }, 403);

    if (path === "/api/admin/sources" && req.method === "GET") {
      const result = await env.DB.prepare("SELECT id,name,kind,enabled,last_run,last_error,last_checked_count,last_imported_count,last_rejected_count,total_imported,total_rejected,config_json FROM sources WHERE kind LIKE 'telegram_%' OR kind='vk_group' ORDER BY id DESC").all();
      return reply({ items: (result.results || []).map(x => { let c={}; try{c=JSON.parse(x.config_json||"{}")}catch{} return {id:x.id,name:x.name,kind:x.kind,username:c.username||"",enabled:!!x.enabled,last_run:x.last_run,last_error:x.last_error,last_checked_count:Number(x.last_checked_count||0),last_imported_count:Number(x.last_imported_count||0),last_rejected_count:Number(x.last_rejected_count||0),total_imported:Number(x.total_imported||0),total_rejected:Number(x.total_rejected||0)}; }) });
    }
    if (path === "/api/admin/sources" && req.method === "POST") {
      const b = await req.json();
      if (b.kind === "vk") {
        const raw = String(b.username || "").trim();
        const domain = raw.replace(/^https?:\/\/(m\.|www\.)?vk\.com\//i,"").replace(/^@/,"").replace(/[?#].*$/,"").replace(/\/$/,"").toLowerCase();
        if (!/^[a-z0-9_.-]{2,64}$/.test(domain) || /^(club|public|event)\d+$/.test(domain)) return reply({error:"Укажите короткую ссылку сообщества, например vk.com/auto_lugansk."},400);
        const name = "vk:" + domain;
        try { await env.DB.prepare("INSERT INTO sources(name,kind,enabled,config_json) VALUES(?,?,1,?)").bind(name,"vk_group",JSON.stringify({domain})).run(); }
        catch(e) {
          if (!String(e.message||e).includes("UNIQUE")) throw e;
          await env.DB.prepare("UPDATE sources SET kind=?,enabled=1,config_json=?,last_error=NULL WHERE name=?").bind("vk_group",JSON.stringify({domain}),name).run();
        }
        return reply({ok:true,name,kind:"vk_group",notice:"Сообщество добавлено. Для автоматического сбора нужно подключить VK_ACCESS_TOKEN с доступом к стене."});
      }
      const kind = b.kind === "group" ? "telegram_group" : "telegram_channel";
      const username = String(b.username || "").trim().replace(/^https?:\/\/(www\.)?t\.me\//i,"").replace(/^@/,"").replace(/\/$/,"").toLowerCase();
      if (!/^[a-z0-9_]{5,32}$/.test(username)) return reply({error:"Укажите публичный @username или ссылку t.me/username"},400);
      const name = "telegram:@" + username;
      try { await env.DB.prepare("INSERT INTO sources(name,kind,enabled,config_json) VALUES(?,?,1,?)").bind(name,kind,JSON.stringify({username})).run(); }
      catch(e) {
        if (!String(e.message||e).includes("UNIQUE")) throw e;
        await env.DB.prepare("UPDATE sources SET kind=?,enabled=1,config_json=?,last_error=NULL WHERE name=?").bind(kind,JSON.stringify({username}),name).run();
      }
      return reply({ok:true,name,kind,notice:kind==="telegram_group"?"Добавьте бота в эту группу и разрешите ему видеть сообщения.":"Канал добавлен в очередь автоматического сбора."});
    }
    if (path.startsWith("/api/admin/sources/") && req.method === "POST") {
      const parts=path.split("/"), id=Number(parts[4]), action=parts[5];
      if (!Number.isInteger(id) || id<1) return reply({error:"Некорректный ID источника"},400);
      if (action==="toggle") {
        await env.DB.prepare("UPDATE sources SET enabled=CASE WHEN enabled=1 THEN 0 ELSE 1 END WHERE id=?").bind(id).run();
        return reply({ok:true});
      }
      if (action==="delete") {
        await env.DB.prepare("DELETE FROM sources WHERE id=?").bind(id).run();
        return reply({ok:true});
      }
    }
    if (path === "/api/admin/telegram-webhook" && req.method === "POST") {
      await ensureTelegramWebhook(env);
      return reply({ok:true});
    }
    if (path === "/api/admin/user-listings" && req.method === "GET") {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS pending_user_listings (payload TEXT PRIMARY KEY,telegram_id TEXT NOT NULL,title TEXT NOT NULL,price INTEGER NOT NULL,year INTEGER,region TEXT,contact_url TEXT NOT NULL,image_url TEXT,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
      const result = await env.DB.prepare("SELECT p.*,u.first_name FROM pending_user_listings p LEFT JOIN users u ON u.telegram_id=p.telegram_id WHERE p.status='moderation' ORDER BY p.created_at ASC LIMIT 100").all();
      return reply({ items: result.results || [] });
    }
    if (path.startsWith("/api/admin/user-listings/") && req.method === "POST") {
      const payload = decodeURIComponent(path.split("/").pop());
      const body = await req.json().catch(() => ({}));
      const action = body.action;
      if (!["approve","reject"].includes(action)) return reply({error:"Неизвестное действие."},400);
      const draft = await env.DB.prepare("SELECT * FROM pending_user_listings WHERE payload=? AND status='moderation'").bind(payload).first();
      if (!draft) return reply({error:"Объявление уже обработано или не найдено."},404);
      if (action === "approve") {
        const externalId = "user_" + draft.telegram_id + "_" + crypto.randomUUID();
        await env.DB.prepare("INSERT INTO listings(source,external_id,title,price,year,region,url,image_url,dedupe_key) VALUES('user',?,?,?,?,?,?,?,?)")
          .bind(externalId,draft.title,draft.price,draft.year,draft.region,draft.contact_url,draft.image_url,normalizeListingTitle(draft.title)).run();
        await env.DB.prepare("UPDATE pending_user_listings SET status='approved' WHERE payload=? AND status='moderation'").bind(payload).run();
        await ensureVipFeedTable(env);
        const saved = await env.DB.prepare("SELECT id FROM listings WHERE source='user' AND external_id=?").bind(externalId).first();
        if (saved?.id) await env.DB.prepare("INSERT OR IGNORE INTO vip_new_listings(listing_id) VALUES(?)").bind(saved.id).run();
        await telegram(env,"sendMessage",{chat_id:draft.telegram_id,text:"✅ Ваше объявление прошло модерацию и опубликовано в AutoRadar! Оно останется в базе без срока удаления."}).catch(()=>{});
      } else {
        await env.DB.prepare("UPDATE pending_user_listings SET status='rejected' WHERE payload=? AND status='moderation'").bind(payload).run();
        await telegram(env,"sendMessage",{chat_id:draft.telegram_id,text:"❌ Ваше объявление не прошло модерацию и не опубликовано в AutoRadar. Оплата за публикацию не возвращается автоматически. Если считаете это ошибкой, свяжитесь с администратором."}).catch(()=>{});
      }
      return reply({ok:true,status:action==="approve"?"approved":"rejected"});
    }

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
      let imported = 0, duplicates = 0;
      for (const x of b.items) {
        if (!x.source || !x.external_id || !x.title || !x.url) continue;
        const parsed = extractCarListing(x.title);
        if (!parsed) continue;
        x.price = parsed.price;
        x.year = parsed.year ?? x.year ?? null;
        await ensureListingDedupe(env);
        const existing = await env.DB.prepare("SELECT id FROM listings WHERE source=? AND external_id=?").bind(x.source, String(x.external_id)).first();
        if (!existing && await findDuplicateListing(env, x)) { duplicates++; continue; }
        const dedupeKey = normalizeListingTitle(x.title);
        await env.DB.prepare("INSERT INTO listings(source,external_id,title,price,year,region,url,image_url,dedupe_key) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source,external_id) DO UPDATE SET title=excluded.title,price=excluded.price,year=excluded.year,region=excluded.region,url=excluded.url,image_url=excluded.image_url,dedupe_key=excluded.dedupe_key")
          .bind(x.source, String(x.external_id), x.title, Number(x.price) || null, Number(x.year) || null, x.region || "", x.url, x.image_url || null, dedupeKey).run();
        if (!existing) {
          const saved = await env.DB.prepare("SELECT id FROM listings WHERE source=? AND external_id=?").bind(x.source, String(x.external_id)).first();
          if (saved?.id) { await ensureVipFeedTable(env); await env.DB.prepare("INSERT OR IGNORE INTO vip_new_listings(listing_id) VALUES(?)").bind(saved.id).run(); }
          await notifyVipUsers(env, x);
        }
        imported++;
      }
      return reply({ imported, duplicates });
    }
  }
  return reply({ error: "Not found" }, 404);
}
export default {
  async fetch(request, env) { try { return await handle(request, env); } catch (e) { return reply({ error: e?.message || "Internal error" }, 500); } },
  async scheduled(controller, env, ctx) {
    // Автоматически восстанавливаем Telegram webhook без ручного нажатия кнопки.
    try { await ensureTelegramWebhook(env); } catch (e) {}
    await collectTelegramChannels(env);
    await collectVkGroups(env);
  }
};
