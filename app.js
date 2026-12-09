const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const API = window.AUTORADAR_API || "https://autoradar-api.dinosem777.workers.dev";
let me = null;
let initError = "";
let lastFilters = {};

const $ = s => document.querySelector(s);
const money = n => n == null ? "Цена не указана" : new Intl.NumberFormat("ru-RU").format(n) + " ₽";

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
        <div class="photo">🚘</div>
        <div>
          <h3>${esc(item.title)}</h3>
          <div class="price">${money(item.price)}</div>
          <p>${esc(item.year || "")} · ${esc(item.region || "")}</p>
          <p>${esc(item.source || "Источник")} · <a target="_blank" rel="noopener" href="${safeUrl(item.url)}">Открыть</a></p>
        </div>
      </article>`).join("")
    : '<div class="empty">Ничего не найдено. Попробуйте изменить фильтры.</div>';
}

async function runSearch(filters) {
  lastFilters = { ...filters };
  const data = await api("/api/search", filters);
  renderListings(data.items || []);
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
    show("Панель администратора", `
      <div class="admin-stats">
        <p><b>Пользователей:</b> ${Number(stats.users || 0)}</p>
        <p><b>Объявлений в базе:</b> ${Number(stats.listings || 0)}</p>
        <p><b>Оплаченных VIP:</b> ${Number(stats.paid || 0)}</p>
      </div>
      <hr>
      <h3>Telegram-источники</h3>
      <p class="muted">Публичные каналы собираются автоматически каждые 10 минут. Для групп добавьте бота в группу и разрешите ему читать сообщения.</p>
      <form id="telegramSourceForm">
        <label>Тип источника
          <select name="kind"><option value="channel">Открытый канал</option><option value="group">Группа (бот должен быть участником)</option></select>
        </label>
        <label>Ссылка или @username<input name="username" required placeholder="@auto_sale или https://t.me/auto_sale"></label>
        <button class="primary" type="submit">Добавить Telegram-источник</button>
      </form>
      <div id="telegramSources" class="cards" style="margin-top:12px"></div>
      <button id="setupTelegramWebhook" class="ghost" type="button" style="margin-top:12px;width:100%">Подключить приём сообщений Telegram</button>
      <hr>
      <h3>Добавить объявление вручную</h3>
      <form id="adminListingForm">
        <label>Источник (например, VK или Avito)<input name="source" required placeholder="VK"></label>
        <label>ID объявления в источнике<input name="external_id" required placeholder="post_12345"></label>
        <label>Название автомобиля<input name="title" required placeholder="BMW X5 2018"></label>
        <label>Ссылка на объявление<input name="url" type="url" required placeholder="https://..."></label>
        <label>Цена, ₽<input name="price" type="number" min="0" placeholder="2500000"></label>
        <label>Год выпуска<input name="year" type="number" min="1950" max="2027" placeholder="2018"></label>
        <label>Регион<input name="region" placeholder="Москва"></label>
        <label>Ссылка на фото<input name="image_url" type="url" placeholder="https://..."></label>
        <button class="primary" type="submit">Добавить в базу</button>
      </form>
      <p class="muted">Объявление появится в результатах поиска. Автоматический сбор с площадок подключается отдельно и требует разрешённого источника данных.</p>
    `);
    async function refreshTelegramSources() {
      const box = $("#telegramSources");
      try {
        const data = await api("/api/admin/sources");
        const items = data.items || [];
        box.innerHTML = items.length ? items.map(item => `
          <article class="car"><div style="width:100%">
            <h3>${esc(item.name)} <span class="badge">${item.kind === "telegram_group" ? "Группа" : "Канал"}</span></h3>
            <p>${item.enabled ? "Включён" : "Отключён"} · ${item.last_run ? "Проверка: " + esc(item.last_run) : "Ещё не проверялся"}</p>
            ${item.last_error ? '<p style="color:#ff9b9b">Ошибка: ' + esc(item.last_error) + '</p>' : ''}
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
    await refreshTelegramSources();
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
    if (me.user.is_admin) {
      $("#vipBtn").style.display = "none";
      const adminButton = document.createElement("button");
      adminButton.className = "ghost";
      adminButton.textContent = "Админ-панель";
      adminButton.onclick = showAdminPanel;
      $("#profileBtn").insertAdjacentElement("afterend", adminButton);
    }
  } catch (error) {
    initError = error.message || "Неизвестная ошибка";
    $("#usage").textContent = "Ошибка подключения";
    console.warn("AutoRadar init:", error);
  }
}

$("#searchForm").addEventListener("submit", async event => {
  event.preventDefault();
  const filters = Object.fromEntries(new FormData(event.currentTarget));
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
  const filters = Object.fromEntries(new FormData($("#searchForm")));
  if (!Object.values(filters).some(value => String(value).trim())) {
    show("Сохранение поиска", "<p>Сначала укажите хотя бы один параметр поиска.</p>");
    return;
  }
  try {
    await api("/api/saved-searches", { name: [filters.make, filters.model].filter(Boolean).join(" ") || "Мой поиск", filters });
    show("Готово", "<p>Поиск сохранён. Его можно открыть во вкладке «Сохранённое».</p>");
  } catch (error) {
    show("Не удалось сохранить", "<p>" + esc(error.message) + "</p>");
  }
};

$("#vipBtn").onclick = async () => {
  try {
    const data = await api("/api/vip/invoice", {});
    if (data.url) tg?.openInvoice(data.url, status => {
      if (status === "paid") init();
    });
    else show("VIP", "<p>Счёт создан, откройте его в Telegram.</p>");
  } catch (error) {
    show("Покупка VIP", "<p>" + esc(error.message) + "</p>");
  }
};

$("#profileBtn").onclick = () => show("Профиль", me
  ? `<p>Пользователь: ${esc(me.user.first_name || "Telegram")}</p>
     <p>Статус: ${me.user.is_admin ? "Администратор" : (me.user.is_vip ? "VIP" : "Бесплатный")}</p>
     <p>Поиски сегодня: ${me.usage.unlimited ? "Без ограничений" : me.usage.used + "/" + me.usage.limit}</p>`
  : `<p>${esc(initError || "Данные профиля пока не загружены.")}</p>
     <p>Telegram WebApp: ${tg ? "найден" : "не найден"}</p>
     <p>initData: ${tg?.initData ? "получен" : "пустой"}</p>`);

$("#closeModal").onclick = closeModal;
document.querySelectorAll("nav button").forEach(button => {
  button.onclick = () => {
    document.querySelectorAll("nav button").forEach(item => item.classList.remove("active"));
    button.classList.add("active");
    if (button.dataset.tab === "saved") loadSavedSearches();
    if (button.dataset.tab === "profile") $("#profileBtn").click();
  };
});

init();
