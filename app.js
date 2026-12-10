const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const API = window.AUTORADAR_API || "https://autoradar-api.dinosem777.workers.dev";
let me = null;
let initError = "";
let lastFilters = {};

const $ = s => document.querySelector(s);
const money = n => n == null || Number(n) <= 0 ? "Цена не указана" : new Intl.NumberFormat("ru-RU").format(n) + " ₽";

async function api(path, body) {
  const response = await fetch(API + path, {
    method: body !== undefined ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "tma " + (tg?.initData || "")
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => ({ error: "Некорректный ответ сервера" }));
  if (!response.ok) throw new Error(data.error || "Ошибка сервера");
  return data;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : "#";
  } catch {
    return "#";
  }
}

function show(title, html) {
  $("#modalTitle").textContent = title;
  $("#modalBody").innerHTML = html;
  $("#modal").classList.remove("hidden");
}

function closeModal() {
  $("#modal").classList.add("hidden");
}

function renderListings(items) {
  $("#count").textContent = items.length + " найдено";
  $("#listings").innerHTML = items.length
    ? items.map(item => `
      <article class="car">
        <div class="photo">${item.image_url ? '<img src="' + esc(safeUrl(item.image_url)) + '" alt="Фото объявления" loading="lazy" onerror="this.parentElement.textContent=\'🚘\'">' : '🚘'}</div>
        <div class="car-info">
          <h3>${esc(item.title)}</h3>
          <div class="price">${money(item.price)}</div>
          <p>${esc(item.year || "Год не указан")} · ${esc(item.region || "Регион не указан")}</p>
          <p>${esc(item.source || "Источник")} · <a target="_blank" rel="noopener" href="${safeUrl(item.url)}">Открыть объявление</a></p>
        </div>
      </article>`).join("")
    : '<div class="empty">Ничего не найдено. Попробуйте изменить фильтры.</div>';
}

async function runSearch(filters) {
  lastFilters = { ...filters };
  const data = await api("/api/search", filters);
  renderListings(data.items || []);
}

async function updateDatabaseCount() {
  const target = $("#databaseCount");
  if (!target) return;
  try {
    const response = await fetch(API + "/api/public/stats", { cache: "no-store" });
    if (!response.ok) throw new Error("stats unavailable");
    const data = await response.json();
    target.textContent = new Intl.NumberFormat("ru-RU").format(Number(data.listings || 0));
    target.title = data.updated_at ? "Обновлено: " + new Date(data.updated_at).toLocaleTimeString("ru-RU") : "";
  } catch (error) {
    target.textContent = "Временно недоступно";
  }
}

async function updateNewListingsCount() {
  if (!me?.user?.is_vip && !me?.user?.is_admin) return;
  try {
    const data = await api("/api/vip/new-listings");
    const count = Number(data.unread_count ?? (data.items || []).length);
    const badge = $("#newCount");
    if (badge) {
      badge.textContent = count > 99 ? "99+" : String(count);
      badge.hidden = count === 0;
      badge.setAttribute("aria-label", count + " новых объявлений");
    }
  } catch (error) {
    console.warn("AutoRadar new listings count:", error);
  }
}

async function loadVipNewListings() {
  try {
    await api("/api/vip/new-listings/read", {});
    const data = await api("/api/vip/new-listings");
    const items = data.items || [];
    const badge = $("#newCount");
    if (badge) {
      badge.textContent = "0";
      badge.hidden = true;
    }
    if (!items.length) {
      show("🚨 Новые объявления", '<p class="empty">Пока новых объявлений нет. Как только в подключённых каналах появится подходящая машина, она отобразится здесь.</p>');
      return;
    }
    show("🚨 Внимание! Новые объявления", items.map(item => `
      <article class="car">
        <div class="photo">${item.image_url ? '<img src="' + esc(safeUrl(item.image_url)) + '" alt="Фото автомобиля">' : '🚘'}</div>
        <div>
          <h3>${esc(item.title)}</h3>
          <div class="price">${money(item.price)}</div>
          <p>${esc(item.year || "")} · ${esc(item.region || "")}</p>
          <p>${esc(item.source || "Telegram")} · ${esc(item.detected_at || "")}</p>
          <p><a target="_blank" rel="noopener" href="${safeUrl(item.url)}">Открыть объявление</a></p>
        </div>
      </article>`).join(""));
  } catch (error) {
    show("Новые объявления", "<p>" + esc(error.message) + "</p>");
  }
}

async function loadSavedSearches() {
  const data = await api("/api/saved-searches");
  const items = data.items || [];
  if (!items.length) {
    show("Сохранённые поиски", '<p class="empty">Пока нет сохранённых запросов. Выполните поиск и нажмите «Сохранить поиск».</p>');
    return;
  }
  show("Сохранённые поиски", items.map(item => {
    let filters = {};
    try { filters = JSON.parse(item.filters_json || "{}"); } catch {}
    return `
      <article class="car">
        <div>
          <h3>${esc(item.name || "Мой поиск")}</h3>
          <p>${esc([filters.make, filters.model, filters.region].filter(Boolean).join(" · ") || "Фильтры сохранены")}</p>
          <button class="primary saved-run" data-filters="${esc(JSON.stringify(filters))}">Запустить</button>
          <button class="ghost saved-delete" data-id="${Number(item.id)}">Удалить</button>
        </div>
      </article>`;
  }).join(""));
  document.querySelectorAll(".saved-run").forEach(button => {
    button.onclick = async () => {
      try {
        const filters = JSON.parse(button.dataset.filters);
        closeModal();
        await runSearch(filters);
        $("#searchForm").scrollIntoView({ behavior: "smooth", block: "start" });
      } catch (error) {
        show("Ошибка поиска", "<p>" + esc(error.message) + "</p>");
      }
    };
  });
  document.querySelectorAll(".saved-delete").forEach(button => {
    button.onclick = async () => {
      try {
        await api("/api/saved-searches/" + Number(button.dataset.id), {});
        await loadSavedSearches();
      } catch (error) {
        show("Не удалось удалить", "<p>" + esc(error.message) + "</p>");
      }
    };
  });
}

async function showAdminPanel() {
  try {
    const stats = await api("/api/admin/stats");
    show("Админ-панель", `
      <div class="admin-stats compact-stats">
        <div><b>${Number(stats.users || 0)}</b><small>Пользователей</small></div>
        <div><b>${Number(stats.listings || 0)}</b><small>Объявлений</small></div>
        <div><b>${Number(stats.paid || 0)}</b><small>VIP</small></div>
      </div>
      <details class="admin-section" open>
        <summary>🛡️ Модерация объявлений <span>Проверка платных публикаций</span></summary>
        <div class="admin-section-body">
          <p class="muted compact-note">После оплаты объявления попадают сюда и не видны в поиске, пока ты их не одобришь.</p>
          <div id="userListingsModeration" class="cards compact-cards"><div class="empty">Загрузка объявлений…</div></div>
        </div>
      </details>
      <details class="admin-section" open>
        <summary>📡 Telegram-источники <span>Добавить каналы и группы</span></summary>
        <div class="admin-section-body">
          <p class="muted compact-note">Открытые каналы проверяются автоматически каждую минуту. Для групп добавьте бота и разрешите ему читать сообщения. В базу попадают только объявления с распознанной маркой автомобиля и ценой.</p>
          <button id="refreshSourceStatus" class="ghost compact-webhook" type="button">↻ Обновить статус источников</button>
          <form id="telegramSourceForm" class="compact-form">
            <select name="kind" aria-label="Тип источника"><option value="channel">Открытый канал</option><option value="group">Группа</option></select>
            <input name="username" required placeholder="@имя_канала или ссылка">
            <button class="primary" type="submit">＋ Добавить источник</button>
          </form>
          <div id="telegramSources" class="cards compact-cards"></div>
          <button id="setupTelegramWebhook" class="ghost compact-webhook" type="button">Подключить приём сообщений</button>
        </div>
      </details>
      <details class="admin-section" open>
        <summary>🔵 Сообщества ВКонтакте <span>Автоматический сбор объявлений</span></summary>
        <div class="admin-section-body">
          <p class="muted compact-note">Добавляй открытые сообщества по короткой ссылке, например vk.com/auto_lugansk. Проверка новых публикаций выполняется вместе с плановым сбором источников.</p>
          <form id="vkSourceForm" class="compact-form">
            <input name="username" required placeholder="https://vk.com/название_сообщества">
            <button class="primary" type="submit">＋ Добавить группу VK</button>
          </form>
          <div id="vkSources" class="cards compact-cards"></div>
        </div>
      </details>
      <details class="admin-section">
        <summary>➕ Добавить объявление вручную <span>Форма добавления</span></summary>
        <div class="admin-section-body">
          <form id="adminListingForm" class="compact-form">
            <input name="source" required placeholder="Источник: VK, Avito">
            <input name="external_id" required placeholder="ID объявления">
            <input name="title" required placeholder="Марка и модель, например BMW X5 2018">
            <input name="url" type="url" required placeholder="Ссылка на объявление">
            <div class="compact-pair">
              <input name="price" type="number" min="0" placeholder="Цена, ₽">
              <input name="year" type="number" min="1950" max="2027" placeholder="Год">
            </div>
            <input name="region" placeholder="Регион">
            <input name="image_url" type="url" placeholder="Ссылка на фото (необязательно)">
            <button class="primary" type="submit">Добавить в базу</button>
          </form>
          <p class="muted compact-note">Объявление сразу появится в поиске.</p>
        </div>
      </details>
    `);;
    async function refreshUserModeration() {
      const box = $("#userListingsModeration");
      try {
        const data = await api("/api/admin/user-listings");
        const items = data.items || [];
        box.innerHTML = items.length ? items.map(item => `
          <article class="car"><div style="width:100%">
            <h3>${esc(item.title)} <span class="badge">На модерации</span></h3>
            <p class="price">${money(item.price)}</p>
            <p>Год: ${esc(item.year || "не указан")} · Регион: ${esc(item.region || "не указан")}</p>
            <p>Контакт: <a target="_blank" rel="noopener" href="${safeUrl(item.contact_url)}">${esc(item.contact_url)}</a></p>
            ${item.image_url ? '<p><a target="_blank" rel="noopener" href="' + safeUrl(item.image_url) + '">Открыть фото</a></p>' : ''}
            <p>Пользователь: ${esc(item.first_name || item.telegram_id)} · ${esc(item.created_at)}</p>
            <button class="primary moderation-approve" data-payload="${esc(item.payload)}" type="button">✓ Одобрить</button>
            <button class="ghost moderation-reject" data-payload="${esc(item.payload)}" type="button">✕ Отклонить</button>
          </div></article>`).join("") : '<div class="empty">Нет объявлений на модерации.</div>';
        box.querySelectorAll(".moderation-approve").forEach(button => button.onclick = async () => {
          button.disabled = true;
          try {
            await api("/api/admin/user-listings/" + encodeURIComponent(button.dataset.payload), {action:"approve"});
            await refreshUserModeration();
            await updateDatabaseCount();
          } catch(error) { show("Не удалось одобрить", "<p>" + esc(error.message) + "</p>"); }
        });
        box.querySelectorAll(".moderation-reject").forEach(button => button.onclick = async () => {
          if (!confirm("Отклонить объявление? Оно не появится в поиске.")) return;
          button.disabled = true;
          try {
            await api("/api/admin/user-listings/" + encodeURIComponent(button.dataset.payload), {action:"reject"});
            await refreshUserModeration();
          } catch(error) { show("Не удалось отклонить", "<p>" + esc(error.message) + "</p>"); }
        });
      } catch(error) { box.innerHTML = '<div class="empty">' + esc(error.message) + '</div>'; }
    }
    async function refreshTelegramSources() {
      const box = $("#telegramSources");
      try {
        const data = await api("/api/admin/sources");
        const items = (data.items || []).filter(item => item.kind.startsWith("telegram_"));
        box.innerHTML = items.length ? items.map(item => `
          <article class="car"><div style="width:100%">
            <h3>${esc(item.name)} <span class="badge">${item.kind === "telegram_group" ? "Группа" : "Канал"}</span></h3>
            <p>${item.enabled ? "Включён" : "Отключён"} · ${item.kind === "telegram_channel" ? "Автопроверка раз в минуту" : "Приём новых сообщений через бота"}</p>
            <p class="muted">Последняя активность: ${item.last_run ? esc(item.last_run) : "пока не было"}</p>
            <p class="muted">Проверено: ${Number(item.last_checked_count||0)} · новых авто: ${Number(item.last_imported_count||0)} · отсеяно: ${Number(item.last_rejected_count||0)}</p>
            <p class="muted">Всего добавлено: ${Number(item.total_imported||0)} · всего отсеяно: ${Number(item.total_rejected||0)}</p>
            ${item.last_error ? '<p style="color:#ff9b9b">Ошибка: ' + esc(item.last_error) + '</p>' : '<p style="color:#8bd5a8">Ошибок при последней проверке нет.</p>'}
            <button class="ghost source-toggle" data-id="${Number(item.id)}" type="button">${item.enabled ? "Отключить" : "Включить"}</button>
            <button class="ghost source-delete" data-id="${Number(item.id)}" type="button">Удалить</button>
          </div></article>`).join("") : '<div class="empty">Telegram-источники пока не добавлены.</div>';
        box.querySelectorAll(".source-toggle").forEach(button => button.onclick = async () => {
          await api("/api/admin/sources/" + Number(button.dataset.id) + "/toggle", {});
          await refreshTelegramSources();
        });
        box.querySelectorAll(".source-delete").forEach(button => button.onclick = async () => {
          if (!confirm("Удалить этот источник?")) return;
          await api("/api/admin/sources/" + Number(button.dataset.id) + "/delete", {});
          await refreshTelegramSources();
        });
      } catch (error) {
        box.innerHTML = '<div class="empty">' + esc(error.message) + '</div>';
      }
    }
    async function refreshVkSources() {
      const box = $("#vkSources");
      try {
        const data = await api("/api/admin/sources");
        const items = (data.items || []).filter(item => item.kind === "vk_group");
        box.innerHTML = items.length ? items.map(item => `
          <article class="car"><div style="width:100%">
            <h3>${esc(item.name)} <span class="badge">ВКонтакте</span></h3>
            <p>${item.enabled ? "Включено" : "Отключено"} · ${item.last_run ? "Проверка: " + esc(item.last_run) : "Ещё не проверялось"}</p>
            <p class="muted">Проверено: ${Number(item.last_checked_count||0)} · новых авто: ${Number(item.last_imported_count||0)} · отсеяно: ${Number(item.last_rejected_count||0)}</p>
            <p class="muted">Всего добавлено: ${Number(item.total_imported||0)} · всего отсеяно: ${Number(item.total_rejected||0)}</p>
            ${item.last_error ? '<p style="color:#ff9b9b">Ошибка: ' + esc(item.last_error) + '</p>' : ''}
            <button class="ghost vk-toggle" data-id="${Number(item.id)}" type="button">${item.enabled ? "Отключить" : "Включить"}</button>
            <button class="ghost vk-delete" data-id="${Number(item.id)}" type="button">Удалить</button>
          </div></article>`).join("") : '<div class="empty">Группы ВКонтакте пока не добавлены.</div>';
        box.querySelectorAll(".vk-toggle").forEach(button => button.onclick = async () => {
          await api("/api/admin/sources/" + Number(button.dataset.id) + "/toggle", {});
          await refreshVkSources();
        });
        box.querySelectorAll(".vk-delete").forEach(button => button.onclick = async () => {
          if (!confirm("Удалить это сообщество?")) return;
          await api("/api/admin/sources/" + Number(button.dataset.id) + "/delete", {});
          await refreshVkSources();
        });
      } catch(error) { box.innerHTML = '<div class="empty">' + esc(error.message) + '</div>'; }
    }
    $("#vkSourceForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.currentTarget));
      try {
        const result = await api("/api/admin/sources", { kind:"vk", username:form.username });
        await refreshVkSources();
        show("Сообщество добавлено", "<p>" + esc(result.notice || "Источник сохранён.") + "</p>");
      } catch(error) { show("Не удалось добавить VK", "<p>" + esc(error.message) + "</p>"); }
    });
    $("#telegramSourceForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.currentTarget));
      try {
        const result = await api("/api/admin/sources", form);
        await refreshTelegramSources();
        show("Источник добавлен", "<p>" + esc(result.notice || "Источник сохранён.") + "</p>");
      } catch (error) {
        show("Не удалось добавить источник", "<p>" + esc(error.message) + "</p>");
      }
    });
    $("#setupTelegramWebhook").onclick = async () => {
      try {
        await api("/api/admin/telegram-webhook", {});
        show("Telegram подключён", "<p>Webhook настроен для приёма новых сообщений и публикаций.</p>");
      } catch (error) {
        show("Не удалось подключить Telegram", "<p>" + esc(error.message) + "</p>");
      }
    };
    await refreshUserModeration();
    await refreshTelegramSources();
    await refreshVkSources();
    $("#refreshSourceStatus").onclick = async () => {
      await refreshTelegramSources();
      await refreshVkSources();
    };
    $("#adminListingForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.currentTarget));
      const item = {
        source: form.source.trim(),
        external_id: form.external_id.trim(),
        title: form.title.trim(),
        url: form.url.trim(),
        price: form.price ? Number(form.price) : null,
        year: form.year ? Number(form.year) : null,
        region: form.region.trim(),
        image_url: form.image_url.trim() || null
      };
      try {
        const result = await api("/api/admin/import", { items: [item] });
        show("Объявление добавлено", "<p>Добавлено или обновлено: " + Number(result.imported || 0) + "</p>");
      } catch (error) {
        show("Не удалось добавить объявление", "<p>" + esc(error.message) + "</p>");
      }
    });
  } catch (error) {
    show("Панель администратора", "<p>" + esc(error.message) + "</p>");
  }
}

async function init() {
  try {
    if (!tg) throw new Error("Telegram WebApp SDK не найден. Откройте приложение кнопкой меню бота.");
    if (!tg.initData) throw new Error("Telegram не передал данные авторизации. Откройте приложение через кнопку меню бота.");
    me = await api("/api/me");
    initError = "";
    $("#usage").textContent = me.usage.unlimited
      ? "Безлимит"
      : me.usage.used + "/" + me.usage.limit + " сегодня";
    await updateDatabaseCount();
    window.setInterval(updateDatabaseCount, 60000);
    if (me.user.is_vip || me.user.is_admin) {
      const newTab = document.querySelector('[data-tab="new"]');
      if (newTab) newTab.style.display = "inline-flex";
      await updateNewListingsCount();
      window.setInterval(updateNewListingsCount, 60000);
    }
    if (me.user.is_admin) document.querySelector(".vip-prices")?.classList.add("admin-hidden");
  } catch (error) {
    initError = error.message || "Неизвестная ошибка";
    $("#usage").textContent = "Ошибка подключения";
    console.warn("AutoRadar init:", error);
  }
}

$("#searchForm").addEventListener("submit", async event => {
  event.preventDefault();
  const raw = Object.fromEntries(new FormData(event.currentTarget));
  const filters = { make: raw.make, priceMax: raw.priceMax };
  try {
    await runSearch(filters);
  } catch (error) {
    show("Не удалось выполнить поиск", "<p>" + esc(error.message) + "</p>");
  }
});

const saveButton = document.createElement("button");
saveButton.type = "button";
saveButton.className = "ghost";
saveButton.textContent = "☆ Сохранить поиск";
saveButton.style.marginTop = "10px";
$("#searchForm").appendChild(saveButton);
saveButton.onclick = async () => {
  const raw = Object.fromEntries(new FormData($("#searchForm")));
  const filters = { make: raw.make, priceMax: raw.priceMax };
  if (!Object.values(filters).some(value => String(value).trim())) {
    show("Сохранение поиска", "<p>Сначала укажите хотя бы один параметр поиска.</p>");
    return;
  }
  try {
    await api("/api/saved-searches", { name: [filters.make].filter(Boolean).join(" ") || "Мой поиск", filters });
    show("Готово", "<p>Поиск сохранён. Его можно открыть во вкладке «Сохранённое».</p>");
  } catch (error) {
    show("Не удалось сохранить", "<p>" + esc(error.message) + "</p>");
  }
};

async function buyVip(days) {
  try {
    const data = await api("/api/vip/invoice", { days });
    if (data.url) tg?.openInvoice(data.url, async status => {
      if (status === "paid") { await init(); showProfile(); }
    });
    else show("Premium", "<p>Счёт создан, откройте его в Telegram.</p>");
  } catch (error) { show("Покупка Premium", "<p>" + esc(error.message) + "</p>"); }
}
$("#userListingForm")?.addEventListener("submit", async event => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = Object.fromEntries(new FormData(formElement));
  const listing = {
    make: form.make.trim(), model: form.model.trim(), price: Number(form.price),
    year: form.year ? Number(form.year) : null, region: form.region.trim(),
    contact_url: form.contact_url.trim(), image_url: form.image_url.trim()
  };
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  button.textContent = "Создаём счёт…";
  try {
    const data = await api("/api/listings/invoice", listing);
    if (!data.url) throw new Error("Не удалось создать счёт Telegram Stars.");
    tg?.openInvoice(data.url, async status => {
      if (status === "paid") {
        formElement.reset();
        show("Объявление отправлено на модерацию", "<p>Оплата получена. Администратор проверит объявление и сообщит вам о решении.</p>");
        await updateDatabaseCount();
      }
    });
  } catch (error) {
    show("Не удалось разместить объявление", "<p>" + esc(error.message) + "</p>");
  } finally {
    button.disabled = false;
    button.textContent = "Оплатить 100 ⭐ и разместить";
  }
});

$("#vip7Btn").onclick = () => buyVip(7);
$("#vip30Btn").onclick = () => buyVip(30);

function showRoulette() {
  const referral = me?.referral || {};
  const spins = Number(me?.roulette?.spins || 0);
  show("🎡 Рулетка AutoRadar", "<div class='roulette-box'><p>Пригласи одного нового пользователя — получи 1 прокрутку. Друг должен впервые запустить бота по твоей ссылке.</p><div class='roulette-stage'><div class='roulette-pointer'></div><div class='roulette-wheel' id='rouletteWheel' aria-label='Колесо рулетки'><div class='roulette-labels'><span>ПУСТО</span><span>PREMIUM</span><span>ПУСТО</span><span>ПУСТО</span><span>ПУСТО</span><span>ПУСТО</span><span>ПУСТО</span><span>ПУСТО</span></div><div class='roulette-hub'>AR</div></div></div><b class='roulette-spins'>Доступно прокруток: <span id='rouletteSpins'>" + spins + "</span></b><button id='spinRoulette' class='gold' type='button' " + (spins < 1 ? "disabled" : "") + ">🎡 Крутить рулетку</button><p id='rouletteResult' class='roulette-result' aria-live='polite'>Награда начисляется автоматически после прокрутки.</p><button id='shareReferral' class='primary' type='button'>Пригласить друга</button><button id='copyReferral' class='ghost' type='button'>Скопировать ссылку</button><button id='watchAd' class='ghost' type='button' disabled>📺 Получить прокрутку за рекламу — скоро</button><small class='muted'>Просмотр рекламы появится после подключения рекламной сети.</small></div><div class='referral-box'><h3>🎁 Приглашай друзей</h3><p>Каждый новый пользователь, впервые запустивший бота по твоей ссылке, даёт одну прокрутку рулетки.</p><b>Приглашено: " + Number(referral.count || 0) + "</b></div>");
  const spin = $("#spinRoulette");
  if (spin) spin.onclick = async () => {
    spin.disabled = true;
    const resultBox = $("#rouletteResult");
    const wheel = $("#rouletteWheel");
    resultBox.textContent = "Запускаем рулетку…";
    try {
      const result = await api("/api/roulette/spin", {});
      me.roulette = { spins: result.spins };
      if (result.vip_until) me.user.vip_until = result.vip_until;
      if (wheel) {
        wheel.classList.remove("spinning");
        wheel.style.transition = "none";
        wheel.style.transform = "rotate(0deg)";
        void wheel.offsetWidth;
        const stopAngle = 360 * (7 + Math.floor(Math.random() * 4)) + (result.prize !== "empty" ? 45 : 135 + Math.floor(Math.random() * 90));
        wheel.style.transition = "transform 5.8s cubic-bezier(.08,.78,.12,1)";
        wheel.style.transform = "rotate(" + stopAngle + "deg)";
        resultBox.textContent = "Колесо вращается…";
        await new Promise(resolve => window.setTimeout(resolve, 6000));
      }
      resultBox.textContent = result.prize !== "empty" ? "🎉 " + result.label + " — Premium начислен!" : "В этот раз пусто. Попробуй ещё раз!";
      $("#rouletteSpins").textContent = String(result.spins);
      spin.disabled = result.spins < 1;
      if (result.prize !== "empty") await init();
    } catch (error) {
      resultBox.textContent = error.message;
      spin.disabled = false;
    }
  };
  const share = $("#shareReferral");
  if (share) share.onclick = () => {
    const link = referral.link || "";
    const shareUrl = "https://t.me/share/url?url=" + encodeURIComponent(link) + "&text=" + encodeURIComponent("Присоединяйся к AutoRadar — ищи автомобили вместе со мной!");
    if (tg?.openTelegramLink) tg.openTelegramLink(shareUrl); else window.open(shareUrl, "_blank");
  };
  const copy = $("#copyReferral");
  if (copy) copy.onclick = async () => {
    try { await navigator.clipboard.writeText(referral.link || ""); copy.textContent = "Ссылка скопирована ✓"; }
    catch { copy.textContent = referral.link || "Не удалось скопировать"; }
  };
}

function showProfile() {
  const referral = me?.referral || {};
  const isPremium = !!(me?.user?.is_vip || me?.user?.is_admin);
  let html = "";
  if (me) {
    html += "<p>Пользователь: " + esc(me.user.first_name || "Telegram") + "</p>";
    html += "<p>Статус: <b>" + (me.user.is_admin ? "Администратор" : (me.user.is_vip ? "Premium" : "Бесплатный")) + "</b></p>";
    html += "<p>Поиски сегодня: " + (me.usage.unlimited ? "Без ограничений" : me.usage.used + "/" + me.usage.limit) + "</p>";
    if (me.user.vip_until && isPremium) html += "<p>Premium до: " + esc(new Date(me.user.vip_until).toLocaleString("ru-RU")) + "</p>";
    if (isPremium) html += "<div class='notification-box'><b>Уведомления о новых авто</b><p class='muted'>Получайте сообщения от бота, когда появляется новое объявление. Бот должен быть запущен в личном чате.</p><button id='toggleNotifications' class='ghost' type='button'>" + (me.notifications_enabled ? "🔔 Уведомления включены" : "🔕 Уведомления выключены") + "</button></div>";
    if (me.user.is_admin) html += "<button id='openAdminPanel' class='primary' type='button'>⚙️ Админ-панель</button>";
    if (!isPremium) html += "<p class='muted'>Premium открывает VIP-ленту и уведомления о новых автомобилях.</p>";
  } else {
    html = "<p>" + esc(initError || "Данные профиля пока не загружены.") + "</p><p>Telegram WebApp: " + (tg ? "найден" : "не найден") + "</p><p>initData: " + (tg?.initData ? "получен" : "пустой") + "</p>";
  }
  show("Профиль", html);
  const spin = $("#spinRoulette");
  if (spin) spin.onclick = async () => {
    spin.disabled = true;
    const resultBox = $("#rouletteResult");
    resultBox.textContent = "Рулетка крутится…";
    try {
      const result = await api("/api/roulette/spin", {});
      const wheel = $("#rouletteWheel");
      if (wheel) {
        wheel.classList.remove("spinning");
        void wheel.offsetWidth;
        wheel.classList.add("spinning");
      }
      me.roulette = { spins: result.spins };
      if (result.vip_until) me.user.vip_until = result.vip_until;
      resultBox.textContent = result.label;
      $("#rouletteSpins").textContent = String(result.spins);
      spin.disabled = result.spins < 1;
      if (result.prize !== "empty") {
        await init();
        $("#rouletteResult").textContent = result.label + " Premium начислен!";
      }
    } catch (error) {
      resultBox.textContent = error.message;
      spin.disabled = false;
    }
  };
  const share = $("#shareReferral");
  if (share) share.onclick = () => {
    const link = referral.link || "";
    const shareUrl = "https://t.me/share/url?url=" + encodeURIComponent(link) + "&text=" + encodeURIComponent("Присоединяйся к AutoRadar — ищи автомобили вместе со мной!");
    if (tg?.openTelegramLink) tg.openTelegramLink(shareUrl); else window.open(shareUrl, "_blank");
  };
  const copy = $("#copyReferral");
  if (copy) copy.onclick = async () => {
    try { await navigator.clipboard.writeText(referral.link || ""); copy.textContent = "Ссылка скопирована ✓"; }
    catch { copy.textContent = referral.link || "Не удалось скопировать"; }
  };
  const toggle = $("#toggleNotifications");
  if (toggle) toggle.onclick = async () => {
    try {
      const result = await api("/api/notifications", { enabled: !me.notifications_enabled });
      me.notifications_enabled = result.enabled;
      showProfile();
    } catch (error) { show("Уведомления", "<p>" + esc(error.message) + "</p>"); }
  };
  const admin = $("#openAdminPanel");
  if (admin) admin.onclick = showAdminPanel;
}

$("#closeModal").onclick = closeModal;
document.querySelectorAll("nav button").forEach(button => {
  button.onclick = () => {
    document.querySelectorAll("nav button").forEach(item => item.classList.remove("active"));
    button.classList.add("active");
    if (button.dataset.tab === "roulette") showRoulette();
    if (button.dataset.tab === "new") loadVipNewListings();
    if (button.dataset.tab === "profile") showProfile();
  };
});

init();
