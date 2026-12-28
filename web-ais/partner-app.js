(() => {
  "use strict";

  const app = document.getElementById("app");
  const authApi = window.AIS_AUTH_API;
  const authUser = window.AIS_AUTH_USER || {};
  const PROFILE_TAB_STORAGE_KEY = "ais-partner-profile-tabs-v1";
  const DOCUMENTS_VIEW_STORAGE_KEY = "ais-partner-documents-view-v1";
  const PROFILE_TABS = Object.freeze([
    { id: "main", label: "Основное" },
    { id: "contract", label: "Договор" },
    { id: "documents", label: "Документы" }
  ]);
  const NAV_ITEMS = Object.freeze([
    { id: "dashboard", label: "Рабочий стол", icon: "dashboard" },
    { id: "payments", label: "Реестр выплат", icon: "payments" },
    { id: "materials", label: "Материалы партнёра", icon: "folder" },
    { id: "profile", label: "Профиль", icon: "profile" },
    { id: "feedback", label: "Обратная связь", icon: "mail" }
  ]);

  const state = {
    loading: true,
    error: "",
    switchAccountAvailable: false,
    portal: null,
    view: "dashboard",
    sidebarOpen: false,
    paymentFilters: { q: "", status: "", source: "", from: "", to: "" },
    selectedMonth: "",
    paymentSort: { key: "effectiveDate", direction: "desc" },
    groupSort: { key: "month", direction: "desc" },
    materials: null,
    materialsLoading: false,
    materialsError: "",
    materialsTab: "files",
    socialMaterials: null,
    socialLoading: false,
    socialError: "",
    socialSearch: "",
    socialType: "",
    socialProgramId: "",
    socialDrafts: {},
    socialCopyStatus: "",
    profileTab: "main",
    profileTabs: loadProfileTabOrder(),
    draggedProfileTab: "",
    profileDraft: {},
    profileSaving: false,
    profileStatus: "",
    profileError: "",
    profilePhotoUploading: false,
    profilePhotoStatus: "",
    profilePhotoError: "",
    profilePhotoRevision: Date.now(),
    documentsOpen: false,
    documentsPath: "",
    documentsData: null,
    documentsLoading: false,
    documentsError: "",
    documentsView: localStorage.getItem(DOCUMENTS_VIEW_STORAGE_KEY) === "table" ? "table" : "tiles",
    feedbackStatus: "",
    feedbackError: "",
    feedbackSending: false,
    feedbackDraft: { subject: "", message: "" }
  };
  let partnerHistoryGuardBound = false;

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replaceAll("`", "&#096;");
  }

  function icon(name, className = "") {
    const paths = {
      dashboard: '<path d="M4 13h6V4H4v9Zm10 7h6v-9h-6v9ZM4 20h6v-3H4v3Zm10-13h6V4h-6v3Z"/>',
      payments: '<path d="M3 7h18M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2 9h4m4 0h2M7 16h2"/>',
      folder: '<path d="M3 7.5h7l2 2h9v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7.5Zm0 0V6a2 2 0 0 1 2-2h5l2 2h5"/>',
      profile: '<path d="M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z"/>',
      mail: '<path d="M3 6h18v12H3V6Zm0 1 9 7 9-7"/>',
      logout: '<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m5-4 4-4-4-4m4 4H9"/>',
      menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
      close: '<path d="m6 6 12 12M18 6 6 18"/>',
      arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
      download: '<path d="M12 3v12m-5-5 5 5 5-5M5 20h14"/>',
      external: '<path d="M14 4h6v6m0-6-9 9M19 13v6H5V5h6"/>',
      copy: '<path d="M9 9h12v12H9V9ZM15 5V3H3v12h2"/>',
      file: '<path d="M6 3h8l4 4v14H6V3Zm8 0v5h5"/>',
      chevron: '<path d="m9 6 6 6-6 6"/>',
      chart: '<path d="M4 19V9m5 10V5m5 14v-7m5 7V3"/>',
      filter: '<path d="M4 5h16l-6 7v6l-4 2v-8L4 5Z"/>',
      refresh: '<path d="M20 7v5h-5M4 17v-5h5m10-2a8 8 0 0 0-14-3l-1 2m1 5a8 8 0 0 0 14 3l1-2"/>',
      tiles: '<path d="M4 4h6v6H4V4Zm10 0h6v6h-6V4ZM4 14h6v6H4v-6Zm10 0h6v6h-6v-6Z"/>',
      table: '<path d="M4 5h16v14H4V5Zm0 5h16M9 5v14"/>',
      camera: '<path d="M5 7h3l1.5-2h5L16 7h3a2 2 0 0 1 2 2v9H3V9a2 2 0 0 1 2-2Zm7 9a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z"/>',
      eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'
    };
    return `<svg class="partner-icon ${escapeAttr(className)}" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.file}</svg>`;
  }

  function partnerFileIconKind(item) {
    if (item?.isDirectory || item?.type === "dir") return "folder";
    const extension = String(item?.name || "").toLowerCase().match(/\.[^.]+$/u)?.[0] || "";
    if ([".bmp", ".gif", ".heic", ".heif", ".jpeg", ".jpg", ".png", ".svg", ".tif", ".tiff", ".webp"].includes(extension)) return "image";
    if (extension === ".pdf") return "pdf";
    if ([".doc", ".docm", ".docx", ".odt", ".rtf"].includes(extension)) return "word";
    if ([".csv", ".ods", ".tsv", ".xls", ".xlsb", ".xlsm", ".xlsx"].includes(extension)) return "spreadsheet";
    if ([".odp", ".ppt", ".pptm", ".pptx"].includes(extension)) return "presentation";
    if ([".7z", ".gz", ".rar", ".tar", ".zip"].includes(extension)) return "archive";
    if ([".aac", ".flac", ".m4a", ".mp3", ".ogg", ".wav"].includes(extension)) return "audio";
    if ([".avi", ".m4v", ".mkv", ".mov", ".mp4", ".webm"].includes(extension)) return "video";
    if ([".eml", ".htm", ".html", ".ini", ".json", ".log", ".md", ".txt", ".xml", ".yaml", ".yml"].includes(extension)) return "text";
    const serverKind = String(item?.iconKind || "").trim().toLowerCase();
    return ["image", "pdf", "word", "spreadsheet", "presentation", "archive", "audio", "video", "text", "file"].includes(serverKind)
      ? serverKind
      : "file";
  }

  function renderPartnerFileTypeIcon(item, compact = false) {
    const kind = partnerFileIconKind(item);
    const compactClass = compact ? " is-compact" : "";
    if (kind === "folder") {
      return `<span class="student-webdav-browser-entry-icon partner-document-type-icon is-folder${compactClass}" aria-hidden="true"><svg viewBox="0 0 32 32" focusable="false"><path class="folder-back" d="M2.5 8.5h10l2.7 3H29v15H2.5z"></path><path class="folder-front" d="M2.5 12h27l-2.6 14.5H4.4z"></path></svg></span>`;
    }
    const badge = ({
      image: "IMG",
      pdf: "PDF",
      word: "W",
      spreadsheet: "X",
      presentation: "P",
      archive: "ZIP",
      audio: "MP3",
      video: "VID",
      text: "TXT",
      file: ""
    })[kind] || "";
    return `<span class="student-webdav-browser-entry-icon partner-document-type-icon is-file-icon is-${escapeAttr(kind)}${compactClass}" aria-hidden="true"><svg viewBox="0 0 32 32" focusable="false"><path class="file-page" d="M6 2.5h13l7 7v20H6z"></path><path class="file-fold" d="M19 2.5v7h7"></path></svg>${badge ? `<b>${escapeHtml(badge)}</b>` : ""}</span>`;
  }

  function formatMoney(value) {
    return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Number(value) || 0)} ₽`;
  }

  function formatDate(value) {
    const source = String(value || "").slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(source);
    return match ? `${match[3]}.${match[2]}.${match[1]}` : source || "—";
  }

  function formatDateTime(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? String(value || "—")
      : new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" }).format(date);
  }

  function formatFileSize(value) {
    let size = Math.max(0, Number(value) || 0);
    const units = ["Б", "КБ", "МБ", "ГБ"];
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit += 1;
    }
    return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: unit ? 1 : 0 }).format(size)} ${units[unit]}`;
  }

  function loadProfileTabOrder() {
    try {
      const saved = JSON.parse(localStorage.getItem(PROFILE_TAB_STORAGE_KEY) || "[]");
      const ids = PROFILE_TABS.map((tab) => tab.id);
      return [...saved.filter((id) => ids.includes(id)), ...ids.filter((id) => !saved.includes(id))];
    } catch {
      return PROFILE_TABS.map((tab) => tab.id);
    }
  }

  function saveProfileTabOrder() {
    localStorage.setItem(PROFILE_TAB_STORAGE_KEY, JSON.stringify(state.profileTabs));
  }

  function parseRoute() {
    const hash = String(window.location.hash || "").replace(/^#\/?/u, "");
    const [path, query = ""] = hash.split("?");
    const view = path.replace(/^partner\/?/u, "") || "dashboard";
    state.view = NAV_ITEMS.some((item) => item.id === view) ? view : "dashboard";
    const params = new URLSearchParams(query);
    if (state.view === "payments" && params.has("status")) {
      state.paymentFilters.status = params.get("status") || "";
    }
    if (state.portal?.profile?.onboardingRequired) state.view = "profile";
  }

  function navigate(view, options = {}) {
    if (!NAV_ITEMS.some((item) => item.id === view)) return;
    if (state.portal?.profile?.onboardingRequired && view !== "profile") {
      state.view = "profile";
      state.profileTab = "main";
      state.profileError = "Сначала проверьте личные данные и сохраните профиль.";
      window.history.pushState({}, "", "#partner/profile");
      render();
      return;
    }
    state.view = view;
    state.sidebarOpen = false;
    if (view === "payments" && Object.prototype.hasOwnProperty.call(options, "status")) {
      state.paymentFilters.status = options.status || "";
    }
    const params = new URLSearchParams();
    if (view === "payments" && state.paymentFilters.status) params.set("status", state.paymentFilters.status);
    const suffix = params.toString() ? `?${params}` : "";
    window.history.pushState({}, "", `#partner/${view}${suffix}`);
    render();
    if (view === "materials" && !state.materials) loadMaterials("/");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function bindPartnerHistoryGuard() {
    if (partnerHistoryGuardBound) return;
    partnerHistoryGuardBound = true;
    const currentState = window.history.state && typeof window.history.state === "object"
      ? window.history.state
      : {};
    window.history.replaceState({
      ...currentState,
      aisPartnerNavigationRoot: true
    }, "", window.location.href);
    window.history.pushState({
      ...currentState,
      aisPartnerNavigationRoot: false,
      aisPartnerNavigationGuard: true
    }, "", window.location.href);
    window.addEventListener("popstate", (event) => {
      if (!event.state?.aisPartnerNavigationRoot) return;
      window.history.pushState({
        ...event.state,
        aisPartnerNavigationRoot: false,
        aisPartnerNavigationGuard: true
      }, "", window.location.href);
    });
  }

  function renderSidebar() {
    const profile = state.portal?.profile || {};
    const initials = String(profile.name || authUser.name || "П")
      .split(/\s+/u).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toLocaleUpperCase("ru-RU");
    return `
      <aside class="partner-sidebar ${state.sidebarOpen ? "is-open" : ""}" aria-label="Навигация кабинета партнёра">
        <div class="partner-brand">
          <div class="partner-brand-mark">Ц+</div>
          <div><strong>Цифровизация Плюс</strong><span>Кабинет партнёра</span></div>
          <button class="partner-sidebar-close" data-action="toggle-sidebar" type="button" aria-label="Закрыть меню">${icon("close")}</button>
        </div>
        <nav class="partner-nav">
          ${NAV_ITEMS.map((item) => `
            <button class="partner-nav-item ${state.view === item.id ? "is-active" : ""} ${state.portal?.profile?.onboardingRequired && item.id !== "profile" ? "is-locked" : ""}" data-view="${item.id}" type="button" ${state.portal?.profile?.onboardingRequired && item.id !== "profile" ? 'title="Сначала заполните профиль"' : ""}>
              ${icon(item.icon)}<span>${escapeHtml(item.label)}</span>
            </button>
          `).join("")}
        </nav>
        <div class="partner-sidebar-user">
          <span class="partner-avatar">${escapeHtml(initials || "П")}</span>
          <div><strong>${escapeHtml(profile.name || authUser.name || "Партнёр")}</strong><small>${escapeHtml(authUser.login || "")}</small></div>
          <button data-action="logout" type="button" title="Выйти" aria-label="Выйти">${icon("logout")}</button>
        </div>
      </aside>
      <button class="partner-sidebar-backdrop ${state.sidebarOpen ? "is-visible" : ""}" data-action="toggle-sidebar" type="button" aria-label="Закрыть меню"></button>
    `;
  }

  function renderHeader() {
    const active = NAV_ITEMS.find((item) => item.id === state.view) || NAV_ITEMS[0];
    return `
      <header class="partner-topbar">
        <button class="partner-menu-button" data-action="toggle-sidebar" type="button" aria-label="Открыть меню">${icon("menu")}</button>
        <div><span>Кабинет партнёра</span><h1>${escapeHtml(active.label)}</h1></div>
        <div class="partner-account">
          <button class="partner-topbar-profile" id="partner-account-trigger" data-action="toggle-account-menu" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="partner-account-menu" aria-label="Меню партнёра: ${escapeAttr(state.portal?.profile?.name || authUser.name || "Партнёр")}">
            ${icon("profile")}<span>${escapeHtml(state.portal?.profile?.name || authUser.name || "Партнёр")}</span>
          </button>
          <div class="partner-account-menu" id="partner-account-menu" role="menu" aria-labelledby="partner-account-trigger" hidden>
            <button data-view="profile" type="button" role="menuitem" tabindex="-1">${icon("profile")}<span>Профиль</span></button>
            <button data-pwa-install type="button" role="menuitem" tabindex="-1">${icon("download")}<span>Установить приложение</span></button>
            <button data-action="logout" type="button" role="menuitem" tabindex="-1">${icon("logout")}<span>Выйти</span></button>
          </div>
        </div>
      </header>
    `;
  }

  function renderDashboard() {
    const payments = state.portal.payments || {};
    const summary = payments.summary || {};
    const monthly = Array.isArray(payments.monthly) ? payments.monthly : [];
    const maxAmount = Math.max(1, ...monthly.map((item) => Number(item.amount) || 0));
    const payableRows = (payments.rows || []).filter((row) => row.statusKey === "payable" && Number(row.amount) > 0);
    return `
      <section class="partner-page-heading">
        <div><p>Здравствуйте, ${escapeHtml(firstName(state.portal.profile?.name))}!</p><h2>Ваши начисления и выплаты</h2></div>
        <span>Данные обновляются из реестров АИС</span>
      </section>
      <section class="partner-kpi-grid">
        <button class="partner-kpi-card is-primary" data-action="open-payable" type="button">
          <span>Текущая сумма к выплате</span>
          <strong>${formatMoney(summary.currentPayable)}</strong>
          <small>${payableRows.length ? `${payableRows.length} ${plural(payableRows.length, "начисление", "начисления", "начислений")}` : "Начислений к выплате нет"}</small>
          <i>${icon("arrow")}</i>
        </button>
        <article class="partner-kpi-card">
          <span>Выплачено за всё время</span><strong>${formatMoney(summary.totalPaid)}</strong><small>По данным реестра выплат</small>
        </article>
        <article class="partner-kpi-card">
          <span>Последняя выплата</span><strong class="is-date">${formatDate(summary.lastPaymentDate)}</strong><small>${summary.lastPaymentDate ? "Дата последней выплаты" : "Выплат пока нет"}</small>
        </article>
        <article class="partner-kpi-card">
          <span>Записей в реестре</span><strong>${Number(summary.paymentRows) || 0}</strong><small>Начисления и выплаты</small>
        </article>
      </section>
      <section class="partner-panel">
        <header class="partner-panel-head"><div>${icon("payments")}<span><h3>К выплате</h3><p>Начисления, готовые к оплате</p></span></div></header>
        ${payableRows.length ? renderCompactPayments(payableRows.slice(0, 6)) : renderEmpty("Сейчас нет начислений со статусом «К выплате».")}
      </section>
      <section class="partner-panel partner-chart-panel">
        <header class="partner-panel-head"><div>${icon("chart")}<span><h3>Выплаты по месяцам</h3><p>От последней выплаты к более ранним</p></span></div><button data-view="payments" type="button">Открыть реестр ${icon("arrow")}</button></header>
        ${monthly.length ? `
          <div class="partner-month-chart">
            ${monthly.map((item) => `
              <button data-action="open-month" data-month="${escapeAttr(item.month)}" type="button">
                <span>${escapeHtml(item.label)}</span>
                <i><b style="width:${Math.max(3, Math.round((Number(item.amount) / maxAmount) * 100))}%"></b></i>
                <strong>${formatMoney(item.amount)}</strong>
              </button>
            `).join("")}
          </div>
        ` : renderEmpty("Выплат по месяцам пока нет.")}
      </section>
    `;
  }

  function firstName(fullName) {
    const parts = String(fullName || "").trim().split(/\s+/u);
    return parts[1] || parts[0] || "партнёр";
  }

  function plural(number, one, few, many) {
    const value = Math.abs(number) % 100;
    const last = value % 10;
    if (value > 10 && value < 20) return many;
    if (last > 1 && last < 5) return few;
    if (last === 1) return one;
    return many;
  }

  function renderEmpty(message) {
    return `<div class="partner-empty">${icon("file")}<p>${escapeHtml(message)}</p></div>`;
  }

  function renderCompactPayments(rows) {
    return `<div class="partner-compact-list">${rows.map((row) => `
      <button data-action="open-payment-row" data-month="${escapeAttr(row.monthKey)}" type="button">
        <span>
          <strong>${escapeHtml(row.description)}</strong>
          <small>${formatDate(row.effectiveDate)} · ${escapeHtml(row.source)}</small>
          <small class="partner-compact-payment-comment"><b>Комментарий:</b> ${escapeHtml(row.comment || "—")}</small>
        </span>
        <b>${formatMoney(row.amount)}</b>${icon("chevron")}
      </button>
    `).join("")}</div>`;
  }

  function getFilteredPayments() {
    const filters = state.paymentFilters;
    const query = filters.q.trim().toLocaleLowerCase("ru-RU");
    const rows = (state.portal?.payments?.rows || []).filter((row) => {
      if (filters.status && row.statusKey !== filters.status) return false;
      if (filters.source && row.source !== filters.source) return false;
      if (filters.from && String(row.effectiveDate || "") < filters.from) return false;
      if (filters.to && String(row.effectiveDate || "") > filters.to) return false;
      if (query && ![row.source, row.description, row.comment, row.status, row.amount]
        .join(" ").toLocaleLowerCase("ru-RU").includes(query)) return false;
      return true;
    });
    return sortRows(rows, state.paymentSort);
  }

  function sortRows(rows, sort) {
    const multiplier = sort.direction === "asc" ? 1 : -1;
    return [...rows].sort((left, right) => {
      const a = left?.[sort.key];
      const b = right?.[sort.key];
      if (sort.key === "amount") return ((Number(a) || 0) - (Number(b) || 0)) * multiplier;
      return String(a || "").localeCompare(String(b || ""), "ru", { numeric: true, sensitivity: "base" }) * multiplier;
    });
  }

  function groupPayments(rows) {
    const map = new Map();
    rows.forEach((row) => {
      const key = row.monthKey || "undated";
      const group = map.get(key) || { month: key, label: monthLabel(key), count: 0, total: 0, payable: 0, paid: 0 };
      group.count += 1;
      group.total += Number(row.amount) || 0;
      if (row.statusKey === "payable" && Number(row.amount) > 0) group.payable += Number(row.amount);
      if (row.statusKey === "paid" && Number(row.amount) > 0) group.paid += Number(row.amount);
      map.set(key, group);
    });
    return sortRows([...map.values()], state.groupSort);
  }

  function monthLabel(key) {
    if (!/^\d{4}-\d{2}$/u.test(String(key || ""))) return "Без даты";
    const [year, month] = key.split("-").map(Number);
    const label = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
    return label.replace(/^./u, (letter) => letter.toLocaleUpperCase("ru-RU"));
  }

  function sortButton(key, label, type = "payment") {
    const sort = type === "group" ? state.groupSort : state.paymentSort;
    const marker = sort.key === key ? (sort.direction === "asc" ? " ↑" : " ↓") : "";
    return `<button data-action="sort-${type}" data-key="${escapeAttr(key)}" type="button">${escapeHtml(label)}${marker}</button>`;
  }

  function renderPayments() {
    const allRows = state.portal.payments?.rows || [];
    const rows = getFilteredPayments();
    const groups = groupPayments(rows);
    const sources = [...new Set(allRows.map((row) => row.source).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ru"));
    if (!state.selectedMonth || !groups.some((group) => group.month === state.selectedMonth)) {
      state.selectedMonth = groups[0]?.month || "";
    }
    const details = rows.filter((row) => row.monthKey === state.selectedMonth);
    const total = rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
    return `
      <section class="partner-page-heading"><div><p>Финансовые данные</p><h2>Реестр выплат</h2></div><span>${rows.length} из ${allRows.length} записей · ${formatMoney(total)}</span></section>
      <section class="partner-panel partner-filter-panel">
        <div class="partner-filter-heading">${icon("filter")}<strong>Фильтры</strong></div>
        <div class="partner-filters">
          <label class="is-wide is-search"><span>Поиск</span><input data-filter="q" type="search" value="${escapeAttr(state.paymentFilters.q)}" placeholder="Описание, источник, комментарий"></label>
          <label class="is-status"><span>Статус</span><select data-filter="status"><option value="">Все статусы</option>${paymentStatusOptions()}</select></label>
          <label class="is-source"><span>Источник</span><select data-filter="source"><option value="">Все источники</option>${sources.map((source) => `<option value="${escapeAttr(source)}" ${state.paymentFilters.source === source ? "selected" : ""}>${escapeHtml(source)}</option>`).join("")}</select></label>
          <label class="is-date"><span>Дата с</span><input data-filter="from" type="date" value="${escapeAttr(state.paymentFilters.from)}"></label>
          <label class="is-date"><span>Дата по</span><input data-filter="to" type="date" value="${escapeAttr(state.paymentFilters.to)}"></label>
          <div class="partner-filter-actions"><button class="partner-secondary-button" data-action="reset-payment-filters" type="button">Сбросить</button><button class="partner-primary-button" data-action="export-payments" type="button" title="Экспорт выплат в CSV" aria-label="Экспорт выплат в CSV">${icon("download")}CSV</button></div>
        </div>
      </section>
      <section class="partner-panel">
        <header class="partner-panel-head"><div>${icon("payments")}<span><h3>Выплаты по месяцам</h3><p>Выберите месяц для детализации</p></span></div></header>
        ${groups.length ? `<div class="partner-table-wrap"><table class="partner-table partner-month-table"><thead><tr><th>${sortButton("month", "Месяц", "group")}</th><th>${sortButton("count", "Записей", "group")}</th><th>${sortButton("paid", "Оплачено", "group")}</th><th>${sortButton("payable", "К выплате", "group")}</th><th>${sortButton("total", "Всего", "group")}</th></tr></thead><tbody>${groups.map((group) => `<tr class="${state.selectedMonth === group.month ? "is-selected" : ""}" data-action="select-payment-month" data-month="${escapeAttr(group.month)}" tabindex="0"><td><strong>${escapeHtml(group.label)}</strong></td><td>${group.count}</td><td>${formatMoney(group.paid)}</td><td>${formatMoney(group.payable)}</td><td><strong>${formatMoney(group.total)}</strong></td></tr>`).join("")}</tbody></table></div>` : renderEmpty("По выбранным фильтрам выплат не найдено.")}
      </section>
      ${groups.length ? `
        <section class="partner-panel">
          <header class="partner-panel-head"><div>${icon("file")}<span><h3>${escapeHtml(monthLabel(state.selectedMonth))}</h3><p>Детализация начислений и выплат</p></span></div><strong>${details.length} ${plural(details.length, "запись", "записи", "записей")}</strong></header>
          <div class="partner-table-wrap"><table class="partner-table partner-detail-table"><thead><tr><th>${sortButton("effectiveDate", "Дата")}</th><th>${sortButton("source", "Источник")}</th><th>${sortButton("description", "Назначение")}</th><th>Комментарий</th><th>${sortButton("status", "Статус")}</th><th>${sortButton("amount", "Сумма")}</th></tr></thead><tbody>${details.map((row) => `<tr><td>${formatDate(row.effectiveDate)}</td><td>${escapeHtml(row.source)}</td><td><strong>${escapeHtml(row.description)}</strong></td><td>${escapeHtml(row.comment || "—")}</td><td><span class="partner-status is-${escapeAttr(row.statusKey)}">${escapeHtml(row.status)}</span></td><td class="is-money">${formatMoney(row.amount)}</td></tr>`).join("")}</tbody></table></div>
        </section>
      ` : ""}
    `;
  }

  function paymentStatusOptions() {
    const labels = new Map((state.portal.payments?.rows || []).map((row) => [row.statusKey, row.status]));
    return [...labels].map(([key, label]) => `<option value="${escapeAttr(key)}" ${state.paymentFilters.status === key ? "selected" : ""}>${escapeHtml(label)}</option>`).join("");
  }

  function renderMaterials() {
    const folder = state.materials;
    const items = folder?.items || [];
    return `
      <section class="partner-page-heading"><div><p>Рекламные материалы</p><h2>Материалы партнёра</h2></div><a class="partner-secondary-button" href="${escapeAttr(state.portal.materials?.publicUrl || "#")}" target="_blank" rel="noopener noreferrer">${icon("external")}Открыть на Яндекс‑Диске</a></section>
      <nav class="partner-profile-tabs partner-material-tabs" aria-label="Разделы материалов">
        <button type="button" data-action="set-materials-tab" data-tab="files" class="${state.materialsTab === "files" ? "is-active" : ""}" aria-pressed="${state.materialsTab === "files"}">Файлы</button>
        <button type="button" data-action="set-materials-tab" data-tab="social" class="${state.materialsTab === "social" ? "is-active" : ""}" aria-pressed="${state.materialsTab === "social"}">Информация для соцсетей</button>
      </nav>
      ${state.materialsTab === "social" ? renderSocialMaterials() : `
      <section class="partner-panel partner-materials-panel">
        <header class="partner-materials-toolbar">
          <nav class="partner-breadcrumbs" aria-label="Путь в материалах">${renderMaterialBreadcrumbs(folder?.path || "/")}</nav>
          <div class="partner-material-actions">
            <button type="button" class="partner-primary-button" data-action="download-materials" title="Скачать текущую папку со всеми вложенными папками одним архивом ZIP" ${state.materialsLoading || state.materialsError || !items.length ? "disabled" : ""}>${icon("download")}Скачать всё</button>
          </div>
          <button data-action="refresh-materials" type="button" title="Обновить список">${icon("refresh")}</button>
        </header>
        ${state.materialsLoading ? `<div class="partner-loading-inline"><span class="auth-spinner"></span>Загрузка папки...</div>` : state.materialsError ? `<div class="partner-error-panel"><p>${escapeHtml(state.materialsError)}</p><button class="partner-secondary-button" data-action="refresh-materials" type="button">Повторить</button></div>` : items.length ? `<div class="partner-file-grid">${items.map(renderMaterialItem).join("")}</div>` : renderEmpty("В этой папке пока нет материалов.")}
      </section>
      `}
    `;
  }

  function getSocialMessages(materials = state.socialMaterials) {
    if (!materials) return [];
    const coupon = materials.coupon || "";
    const general = {
      id: "general:training-center",
      name: "Об учебном центре",
      type: "",
      landingUrl: "https://edu-plus.ru/",
      message: [
        "Новые знания — новые возможности!",
        "Хотите развиваться в профессии, освоить новое направление или уверенно применять современные технологии? Начните с обучения!",
        "Учебный центр «Цифровизация Плюс» приглашает на программы повышения квалификации и профессиональной переподготовки, дополнительные образовательные программы и вебинары.",
        "Выберите обучение под ваши цели. Сделайте следующий шаг к профессиональному развитию — начните сегодня!",
        "Подробнее о программах и запись: https://edu-plus.ru/",
        coupon ? `🎁 Персональный купон: ${coupon}\nВведите его при оформлении заказа. Условия применения купона уточняйте в интернет-магазине.` : ""
      ].filter(Boolean).join("\n\n")
    };
    return [general, ...(materials.programs || [])];
  }

  function getFilteredSocialPrograms() {
    const words = state.socialSearch.trim().toLocaleLowerCase("ru-RU").split(/\s+/).filter(Boolean);
    return (state.socialMaterials?.programs || []).filter(program => (
      (!state.socialType || program.type === state.socialType)
      && words.every(word => `${program.name} ${program.type}`.toLocaleLowerCase("ru-RU").includes(word))
    ));
  }

  function renderSocialMaterials() {
    if (state.socialLoading && !state.socialMaterials) return `<section class="partner-panel partner-loading-inline" role="status"><span class="auth-spinner"></span>Подготовка сообщений с вашим купоном...</section>`;
    const programs = getFilteredSocialPrograms();
    const general = getSocialMessages()[0];
    const program = programs.find(item => item.id === state.socialProgramId) || general;
    const isGeneral = Boolean(general && program === general);
    state.socialProgramId = program?.id || "";
    const coupon = state.socialMaterials?.coupon || "";
    const message = program ? state.socialDrafts[program.id] ?? program.message : "";
    return `<section class="partner-panel partner-social-panel">
      <header class="partner-panel-head"><div>${icon("mail")}<span><h3>Информация для соцсетей</h3><p>Готовые сообщения об учебном центре и курсах с вашим персональным купоном</p></span></div>
        <button class="partner-secondary-button" data-action="refresh-social-materials" type="button" ${state.socialLoading ? "disabled" : ""}>${icon("refresh")}${state.socialLoading ? "Обновление…" : "Обновить"}</button></header>
      ${state.socialError ? `<div class="partner-error-panel" role="alert">${escapeHtml(state.socialError)}</div>` : ""}
      ${!coupon && !state.socialLoading ? `<div class="partner-error-panel" role="status">Персональный купон не назначен. Обратитесь к администратору: после заполнения поля «Персональный купон» в карточке сотрудника нажмите «Обновить».</div>` : ""}
      <div class="partner-social-layout">
        <aside class="partner-social-catalog">
          ${general ? `<button class="${isGeneral ? "partner-primary-button" : "partner-secondary-button"}" data-action="select-social-general" type="button" aria-pressed="${isGeneral}">${icon("mail")}Об учебном центре</button>` : ""}
          <label class="partner-social-field"><span>Поиск курса</span><input type="search" data-social-search value="${escapeAttr(state.socialSearch)}" placeholder="Название программы"></label>
          <label class="partner-social-field"><span>Тип программы</span><select data-social-type><option value="">Все программы</option>${["ПРО","КПК","ППП","ДОП"].map(type => `<option value="${type}" ${state.socialType === type ? "selected" : ""}>${type}</option>`).join("")}</select></label>
          <label class="partner-social-field"><span>Курсы · ${programs.length}</span><select class="partner-social-programs" data-social-program size="12" aria-label="Выберите курс">${programs.map(item => `<option value="${escapeAttr(item.id)}" ${item.id === program?.id ? "selected" : ""}>${escapeHtml(item.type)} · ${escapeHtml(item.name)}</option>`).join("")}</select></label>
          <small>Программы со статусом «Набор». Архивные программы и прошедшие вебинары не показываются.</small>
        </aside>
        <div class="partner-social-message">
          ${program ? `<h3>${escapeHtml(program.name)}</h3>
            <p class="partner-social-coupon">Ваш купон: <strong>${escapeHtml(coupon || "не назначен")}</strong></p>
            <label class="partner-social-field"><span>Текст для публикации</span><textarea data-social-message rows="16" ${!coupon || state.socialLoading ? "readonly" : ""}>${escapeHtml(message)}</textarea></label>
            <small>Можно отредактировать текст перед копированием. ${isGeneral ? "Купон подставляется из вашей карточки партнёра." : "Изменения здесь не меняют промосообщение в реестре программ."}</small>
            <div class="partner-social-actions">
              <button class="partner-primary-button" data-action="copy-social-message" type="button" ${!coupon || state.socialLoading ? "disabled" : ""}>${icon("copy")}Копировать сообщение</button>
              <button class="partner-secondary-button" data-action="reset-social-message" type="button">Восстановить текст</button>
              ${program.landingUrl ? `<a class="partner-secondary-button" href="${escapeAttr(program.landingUrl)}" target="_blank" rel="noopener noreferrer">${icon("external")}${isGeneral ? "Открыть сайт" : "Открыть курс"}</a>` : ""}
            </div>
            <p class="partner-social-copy-status" role="status" aria-live="polite">${escapeHtml(state.socialCopyStatus)}</p>` : renderEmpty("По выбранным условиям курсов не найдено.")}
        </div>
      </div>
    </section>`;
  }

  async function loadSocialMaterials() {
    if (state.socialLoading) return;
    state.socialLoading = true;
    state.socialError = "";
    state.socialCopyStatus = "";
    render();
    try {
      const result = await authApi.request("api/partner/social-materials");
      // Keep a personal edit only while its source text and coupon have not changed.
      const previous = new Map(getSocialMessages().map(program => [program.id, program.message]));
      state.socialDrafts = Object.fromEntries(getSocialMessages(result).filter(program => (
        state.socialMaterials?.coupon === result.coupon && previous.get(program.id) === program.message
        && Object.prototype.hasOwnProperty.call(state.socialDrafts, program.id)
      )).map(program => [program.id, state.socialDrafts[program.id]]));
      state.socialMaterials = result;
    } catch (error) { state.socialError = error.message || "Не удалось загрузить сообщения. Нажмите «Обновить»."; }
    finally { state.socialLoading = false; render(); }
  }

  async function copySocialMessage() {
    const program = getSocialMessages().find(item => item.id === state.socialProgramId);
    if (!program || !state.socialMaterials?.coupon || state.socialLoading) return;
    const text = state.socialDrafts[program.id] ?? program.message;
    if (!text.trim()) { state.socialCopyStatus = "Текст сообщения пуст."; render(); return; }
    try {
      if (navigator.clipboard?.writeText && window.isSecureContext) await navigator.clipboard.writeText(text);
      else {
        const field = app.querySelector("[data-social-message]");
        if (!field) throw new Error("Поле сообщения недоступно.");
        field.focus(); field.select();
        if (!document.execCommand("copy")) throw new Error("Скопируйте выделенный текст вручную: Ctrl+C.");
      }
      state.socialCopyStatus = "Сообщение скопировано. Вставьте его в публикацию в соцсети.";
    } catch { state.socialCopyStatus = "Не удалось скопировать автоматически. Выделите текст и нажмите Ctrl+C."; }
    render();
  }

  function renderMaterialBreadcrumbs(path) {
    const parts = String(path || "/").split("/").filter(Boolean);
    const crumbs = [{ label: "Материалы", path: "/" }];
    parts.forEach((part, index) => crumbs.push({ label: part, path: `/${parts.slice(0, index + 1).join("/")}` }));
    return crumbs.map((crumb, index) => `${index ? icon("chevron") : ""}<button data-action="open-material-folder" data-path="${escapeAttr(crumb.path)}" type="button" ${index === crumbs.length - 1 ? "disabled" : ""}>${escapeHtml(crumb.label)}</button>`).join("");
  }

  function renderMaterialItem(item) {
    const isDirectory = item.type === "dir";
    const content = `<span class="partner-file-icon">${renderPartnerFileTypeIcon({ ...item, isDirectory })}</span><span><strong>${escapeHtml(item.name)}</strong><small>${isDirectory ? "Папка" : [formatFileSize(item.size), formatDateTime(item.modified)].filter(Boolean).join(" · ")}</small></span>`;
    if (isDirectory) return `<button class="partner-file-card is-folder" type="button" data-action="open-material-folder" data-path="${escapeAttr(item.path)}">${content}${icon("chevron")}</button>`;
    const view = item.viewUrl || item.previewUrl || item.downloadUrl || state.portal.materials?.publicUrl;
    return `<div class="partner-file-card is-file partner-material-file">
      <a class="partner-material-view" href="${escapeAttr(view)}" target="_blank" rel="noopener noreferrer" title="Открыть в новой вкладке — ${escapeAttr(item.name)}">${content}</a>
      ${item.downloadUrl ? `<a class="icon-button" href="${escapeAttr(item.downloadUrl)}" rel="noreferrer" aria-label="Скачать ${escapeAttr(item.name)}" title="Скачать файл">${icon("download")}</a>` : ""}
    </div>`;
  }

  async function downloadMaterials(button) {
    if (button.disabled || !state.materials) return;
    const label = button.innerHTML;
    button.disabled = true;
    button.textContent = "Готовим ZIP…";
    try {
      const result = await authApi.request("api/partner/materials/archive?path=" + encodeURIComponent(state.materials.path || "/"));
      if (!result.href) throw new Error("Ссылка на архив недоступна.");
      window.location.assign(result.href);
    } catch (error) {
      window.alert(error.message || "Не удалось скачать архив.");
    } finally {
      button.disabled = false;
      button.innerHTML = label;
    }
  }

  function renderProfile() {
    const profile = state.portal.profile || {};
    const tabsById = new Map(PROFILE_TABS.map((tab) => [tab.id, tab]));
    // The photo uploader manages the storage path; keep it out of the partner's form.
    const activeFields = (profile.tabs?.[state.profileTab] || []).filter(field => !["photoPath", "notificationEmail"].includes(field.key));
    const photoUrl = authApi.appUrl(`api/partner/photo?v=${state.profilePhotoRevision}`);
    return `
      <section class="partner-page-heading"><div><p>Личные данные</p><h2>${escapeHtml(profile.name || "Профиль")}</h2></div><button class="partner-secondary-button" data-action="open-documents" type="button">${icon("folder")}Документы на Яндекс‑Диске</button></section>
      ${profile.onboardingRequired ? `<section class="partner-onboarding-notice" role="status"><div>${icon("profile")}<span><strong>Завершите первый вход</strong>Проверьте и дополните личные данные. После сохранения откроются рабочий стол, начисления и материалы партнёра.</span></div></section>` : ""}
      <section class="partner-profile-layout">
        <aside class="partner-profile-summary partner-panel">
          <div class="partner-profile-photo-frame ${state.profilePhotoUploading ? "is-loading" : ""}">
            ${profile.photoAvailable ? `<img src="${escapeAttr(photoUrl)}" alt="Фотография ${escapeAttr(profile.name)}">` : `<div class="partner-profile-placeholder">${icon("profile")}</div>`}
            ${state.profilePhotoUploading ? '<span class="auth-spinner" aria-hidden="true"></span>' : ""}
          </div>
          <h3>${escapeHtml(profile.name)}</h3><p>Партнёр Цифровизации Плюс</p>
          <div class="partner-profile-photo-controls">
            <label class="partner-secondary-button partner-profile-photo-upload ${state.profilePhotoUploading ? "is-disabled" : ""}">
              ${icon("camera")}<span>${state.profilePhotoUploading ? "Загрузка..." : profile.photoAvailable ? "Заменить фотографию" : "Загрузить фотографию"}</span>
              <input data-partner-photo-input type="file" accept="image/jpeg,image/png,image/webp,image/gif" ${state.profilePhotoUploading ? "disabled" : ""}>
            </label>
            <small>JPG, PNG, WEBP или GIF, до 16 МБ. Файл сохраняется автоматически.</small>
            ${state.profilePhotoError ? `<p class="partner-form-message is-error" role="alert">${escapeHtml(state.profilePhotoError)}</p>` : ""}
            ${state.profilePhotoStatus ? `<p class="partner-form-message is-success" role="status">${escapeHtml(state.profilePhotoStatus)}</p>` : ""}
          </div>
        </aside>
        <section class="partner-panel partner-profile-card">
          <div class="partner-profile-tabs" role="tablist" aria-label="Разделы профиля" title="Вкладки можно менять местами. Щёлкните правой кнопкой, чтобы восстановить исходный порядок.">
            ${state.profileTabs.map((id) => { const tab = tabsById.get(id); return `<button class="${state.profileTab === id ? "is-active" : ""}" data-profile-tab="${id}" draggable="true" role="tab" aria-selected="${state.profileTab === id}">${escapeHtml(tab.label)}</button>`; }).join("")}
          </div>
          <form data-profile-form>
            <div class="partner-profile-fields">${activeFields.map(renderProfileField).join("") || renderEmpty("Данные этого раздела не заполнены.")}
              ${state.profileTab === "documents" ? `<div class="partner-profile-field is-wide partner-sdo-actions"><a class="partner-secondary-button" href="${escapeAttr(partnerSdoUrl())}" target="_blank" rel="noopener noreferrer">${icon("external")}Открыть СДО</a><small>Логин и пароль изменяет администратор.</small></div>` : ""}
            </div>
            <div class="partner-profile-actions">
              ${state.profileError ? `<p class="partner-form-message is-error">${escapeHtml(state.profileError)}</p>` : ""}
              ${state.profileStatus ? `<p class="partner-form-message is-success">${escapeHtml(state.profileStatus)}</p>` : ""}
              <button class="partner-primary-button" type="submit" ${state.profileSaving ? "disabled" : ""}>${state.profileSaving ? "Сохранение..." : profile.onboardingRequired ? "Сохранить и продолжить" : "Сохранить изменения"}</button>
            </div>
          </form>
        </section>
      </section>
      ${state.documentsOpen ? renderDocumentsModal() : ""}
    `;
  }

  function renderProfileField(field) {
    // Old backend responses may mark these fields editable; never offer partner edits.
    if (field.key === "login") {
      return `<label class="partner-profile-field"><span>${escapeHtml(field.label)}</span><input data-partner-sdo-login type="text" value="${escapeAttr(field.value)}" readonly autocomplete="off"></label>`;
    }
    if (field.key === "password") {
      return `<div class="partner-profile-field"><span id="partner-sdo-password-label">${escapeHtml(field.label)}</span><div class="partner-sdo-password-control"><input data-partner-sdo-password type="password" value="" placeholder="${field.value ? "••••••••" : "Не указан"}" readonly autocomplete="off" aria-labelledby="partner-sdo-password-label"><button class="partner-secondary-button" data-action="toggle-sdo-password" type="button" aria-label="Показать пароль СДО" title="Показать пароль СДО" aria-pressed="false"${field.value ? "" : " disabled"}>${icon("eye")}</button></div><small data-partner-sdo-password-status role="status"></small></div>`;
    }
    let value = Object.prototype.hasOwnProperty.call(state.profileDraft, field.key)
      ? state.profileDraft[field.key] : field.value;
    if (field.editable) {
      if (field.kind === "boolean") {
        return `<label class="partner-profile-field is-checkbox"><span>${escapeHtml(field.label)}</span><input data-profile-field="${escapeAttr(field.key)}" type="checkbox" ${value ? "checked" : ""}></label>`;
      }
      const type = { date: "date", email: "email", phone: "tel", password: "password" }[field.kind] || "text";
      const placeholder = field.kind === "password" ? "Оставьте пустым, чтобы не менять" : "";
      const control = field.kind === "multiline"
        ? `<textarea data-profile-field="${escapeAttr(field.key)}" rows="3">${escapeHtml(value)}</textarea>`
        : `<input data-profile-field="${escapeAttr(field.key)}" type="${type}" value="${field.kind === "password" ? "" : escapeAttr(value)}" placeholder="${placeholder}">`;
      return `<label class="partner-profile-field ${field.kind === "multiline" ? "is-wide" : ""}"><span>${escapeHtml(field.label)}</span>${control}</label>`;
    }
    if (field.kind === "boolean") value = value ? "Да" : "Нет";
    if (field.kind === "date") value = formatDate(value);
    const empty = value === "" || value === null || value === undefined;
    const content = empty ? "Не указано" : String(value);
    const display = field.kind === "email" && !empty
      ? `<a href="mailto:${escapeAttr(content)}">${escapeHtml(content)}</a>`
      : field.kind === "phone" && !empty
        ? `<a href="tel:${escapeAttr(content.replace(/[^+\d]/gu, ""))}">${escapeHtml(content)}</a>`
        : (window.AISFieldHtmlLinks?.renderLinks(content) || escapeHtml(content)).replaceAll("\n", "<br>");
    return `<div class="partner-profile-field ${field.kind === "multiline" ? "is-wide" : ""} ${empty ? "is-empty" : ""}"><span>${escapeHtml(field.label)}</span><strong>${display}</strong></div>`;
  }

  function partnerSdoUrl() {
    try {
      const url = new URL(state.portal?.sdoUrl || "https://portal.edu-plus.ru");
      if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* Fall back to the default portal, never to a script URL. */ }
    return "https://portal.edu-plus.ru/";
  }

  async function togglePartnerSdoPassword(button) {
    const field = button.closest(".partner-profile-field");
    const input = field?.querySelector("[data-partner-sdo-password]");
    const status = field?.querySelector("[data-partner-sdo-password-status]");
    if (!input || button.disabled) return;
    if (input.type === "text") {
      input.value = "";
      input.type = "password";
      button.title = "Показать пароль СДО";
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-pressed", "false");
      return;
    }
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    if (status) status.textContent = "Загружаем пароль…";
    try {
      const result = await authApi.request("api/partner/sdo-password", { method: "POST" });
      // Do not keep the secret in the profile draft, persistent state or a detached form.
      if (!input.isConnected || document.hidden) {
        if (status) status.textContent = "";
        return;
      }
      input.value = String(result.password || "");
      input.type = "text";
      button.title = "Скрыть пароль СДО";
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-pressed", "true");
      if (status) status.textContent = input.value ? "" : "Пароль СДО не указан.";
    } catch {
      if (status?.isConnected) status.textContent = "Не удалось загрузить пароль. Повторите попытку.";
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }

  function renderDocumentsModal() {
    const data = state.documentsData;
    const parts = String(data?.path || "").split("/").filter(Boolean);
    const crumbs = [{ label: "Документы", path: "" }, ...parts.map((part, index) => ({
      label: part, path: parts.slice(0, index + 1).join("/")
    }))];
    return `<div class="student-webdav-browser-backdrop partner-modal-backdrop" data-documents-backdrop><section class="student-webdav-browser-dialog partner-documents-modal" role="dialog" aria-modal="true" aria-label="Документы партнёра">
      <header class="student-webdav-browser-head"><div><h2>Документы партнёра</h2><p>Облачная папка на Яндекс‑Диске</p></div><button class="icon-button" data-action="close-documents" type="button" title="Закрыть" aria-label="Закрыть"><span class="ais-cross">×</span></button></header>
      <div class="student-webdav-browser-toolbar partner-documents-toolbar">
        <nav class="student-webdav-browser-path">${crumbs.map((crumb, index) => `<button data-action="open-document-folder" data-path="${escapeAttr(crumb.path)}" type="button" ${index === crumbs.length - 1 ? 'aria-current="page" disabled' : ""}>${escapeHtml(crumb.label)}</button>`).join("")}</nav>
        <div class="partner-documents-view-switch" role="group" aria-label="Режим отображения">
          <button class="icon-button ${state.documentsView === "tiles" ? "is-active" : ""}" data-action="set-documents-view" data-view-mode="tiles" type="button" title="Плитка" aria-label="Плитка" aria-pressed="${state.documentsView === "tiles"}">${icon("tiles")}</button>
          <button class="icon-button ${state.documentsView === "table" ? "is-active" : ""}" data-action="set-documents-view" data-view-mode="table" type="button" title="Таблица" aria-label="Таблица" aria-pressed="${state.documentsView === "table"}">${icon("table")}</button>
        </div>
        <button class="ghost-button" data-action="refresh-documents" type="button">Обновить</button>
      </div>
      <div class="student-webdav-browser-workspace partner-documents-workspace"><section class="student-webdav-browser-files partner-documents-body">${state.documentsLoading ? `<div class="partner-loading-inline"><span class="auth-spinner"></span>Загрузка папки...</div>` : state.documentsError ? `<div class="student-webdav-browser-empty is-error">${escapeHtml(state.documentsError)}</div>` : data?.entries?.length ? renderPartnerDocumentEntries(data.entries) : `<div class="student-webdav-browser-empty">В папке пока нет документов.</div>`}</section></div>
    </section></div>`;
  }

  function partnerDocumentType(item) {
    if (item.isDirectory) return "Папка";
    const name = String(item.name || "");
    const extension = name.includes(".") ? name.split(".").pop() : "";
    return extension ? extension.toLocaleUpperCase("ru-RU") : "Файл";
  }

  function partnerDocumentUrl(item, download = false) {
    const params = new URLSearchParams({ path: item.path });
    if (download) params.set("download", "1");
    return authApi.appUrl(`api/partner/documents/file?${params}`);
  }

  function renderPartnerDocumentEntries(entries) {
    if (state.documentsView === "table") {
      return `<div class="partner-documents-table-wrap"><table class="partner-documents-table"><thead><tr><th>Название</th><th>Тип</th><th>Размер</th><th>Изменён</th><th></th></tr></thead><tbody>${entries.map((item) => `<tr class="${item.isDirectory ? "is-directory" : "is-file"}"><td>${item.isDirectory
        ? `<button class="partner-document-name" data-action="open-document-folder" data-path="${escapeAttr(item.path)}" type="button">${renderPartnerFileTypeIcon(item, true)}<strong>${escapeHtml(item.name)}</strong></button>`
        : `<a class="partner-document-name" href="${escapeAttr(partnerDocumentUrl(item))}" target="_blank" rel="noopener">${renderPartnerFileTypeIcon(item, true)}<strong>${escapeHtml(item.name)}</strong></a>`}</td><td>${escapeHtml(partnerDocumentType(item))}</td><td>${item.isDirectory ? "—" : escapeHtml(formatFileSize(item.size))}</td><td>${escapeHtml(formatDateTime(item.modifiedAt))}</td><td>${item.isDirectory ? icon("chevron") : `<a class="icon-button" href="${escapeAttr(partnerDocumentUrl(item, true))}" title="Скачать" aria-label="Скачать">${icon("download")}</a>`}</td></tr>`).join("")}</tbody></table></div>`;
    }
    return `<div class="partner-file-grid partner-documents-tiles">${entries.map((item) => item.isDirectory
      ? `<button class="partner-file-card is-folder" data-action="open-document-folder" data-path="${escapeAttr(item.path)}" type="button"><span class="partner-file-icon">${renderPartnerFileTypeIcon(item)}</span><span><strong>${escapeHtml(item.name)}</strong><small>Папка</small></span>${icon("chevron")}</button>`
      : `<a class="partner-file-card is-file" href="${escapeAttr(partnerDocumentUrl(item))}" target="_blank" rel="noopener"><span class="partner-file-icon">${renderPartnerFileTypeIcon(item)}</span><span><strong>${escapeHtml(item.name)}</strong><small>${formatFileSize(item.size)} · ${formatDateTime(item.modifiedAt)}</small></span>${icon("external")}</a>`).join("")}</div>`;
  }

  function renderFeedback() {
    return `
      <section class="partner-page-heading"><div><p>Связь с учебным центром</p><h2>Обратная связь</h2></div><span>Ответ поступит на email из вашего профиля</span></section>
      <section class="partner-feedback-layout">
        <article class="partner-panel partner-feedback-info">${icon("mail")}<h3>Напишите нам</h3><p>Задайте вопрос по начислениям, договору или материалам партнёрской программы.</p><dl><dt>Получатель</dt><dd>${escapeHtml(state.portal.feedbackRecipient || "не настроен")}</dd><dt>Ваш email</dt><dd>${escapeHtml(authUser.email || state.portal.profile?.tabs?.main?.find((field) => field.key === "email")?.value || "не указан")}</dd></dl></article>
        <form class="partner-panel partner-feedback-form" data-feedback-form>
          <label><span>Тема</span><input name="subject" type="text" maxlength="180" required value="${escapeAttr(state.feedbackDraft.subject)}" placeholder="Кратко опишите вопрос"></label>
          <label><span>Сообщение</span><textarea name="message" rows="9" minlength="10" maxlength="10000" required placeholder="Введите сообщение">${escapeHtml(state.feedbackDraft.message)}</textarea></label>
          ${state.feedbackError ? `<p class="partner-form-message is-error" role="alert">${escapeHtml(state.feedbackError)}</p>` : ""}
          ${state.feedbackStatus ? `<p class="partner-form-message is-success" role="status">${escapeHtml(state.feedbackStatus)}</p>` : ""}
          <button class="partner-primary-button" type="submit" ${state.feedbackSending ? "disabled" : ""}>${icon("mail")}${state.feedbackSending ? "Отправка..." : "Отправить сообщение"}</button>
        </form>
      </section>
    `;
  }

  function renderMainView() {
    if (state.view === "payments") return renderPayments();
    if (state.view === "materials") return renderMaterials();
    if (state.view === "profile") return renderProfile();
    if (state.view === "feedback") return renderFeedback();
    return renderDashboard();
  }

  function render() {
    document.body.classList.add("partner-portal-body");
    if (state.loading) {
      app.innerHTML = `<main class="partner-boot"><div class="partner-brand-mark">Ц+</div><strong>Загрузка кабинета партнёра</strong><span class="auth-spinner"></span></main>`;
      return;
    }
    if (state.error) {
      app.innerHTML = `<main class="partner-boot"><div class="partner-error-panel"><h1>Не удалось открыть кабинет</h1><p>${escapeHtml(state.error)}</p>${state.switchAccountAvailable
        ? '<button class="partner-primary-button" data-action="switch-account" type="button">Сменить учетную запись</button>'
        : '<button class="partner-primary-button" data-action="reload-portal" type="button">Повторить</button>'}</div></main>`;
      return;
    }
    app.innerHTML = `<div class="partner-shell">${renderSidebar()}<div class="partner-workspace">${renderHeader()}<main class="partner-content">${renderMainView()}</main><footer class="partner-footer">ООО «Цифровизация Плюс» · Кабинет партнёра</footer></div></div>`;
  }

  async function loadPortal(retryAfterRoleCheck = true) {
    state.loading = true;
    state.error = "";
    state.switchAccountAvailable = false;
    render();
    try {
      state.portal = await authApi.request("api/partner/portal");
      state.profileDraft = {};
      state.profilePhotoRevision = Date.now();
      if (state.portal.profile?.onboardingRequired) {
        state.view = "profile";
        state.profileTab = "main";
        window.history.replaceState({}, "", "#partner/profile");
      }
      state.loading = false;
      document.title = "Кабинет партнёра · Цифровизация Плюс";
      render();
      bindPartnerHistoryGuard();
      if (state.view === "materials") loadMaterials("/");
    } catch (error) {
      if (error.status === 403 && /только партн[её]ру/iu.test(String(error.message || ""))) {
        let sessionUser = null;
        try {
          sessionUser = (await authApi.request("api/auth/me"))?.user || null;
        } catch { /* исходная ошибка точнее описывает проблему доступа */ }
        if (retryAfterRoleCheck && sessionUser?.role === "partner") {
          await loadPortal(false);
          return;
        }
        const currentLogin = String(sessionUser?.login || authUser.login || "").trim();
        state.loading = false;
        state.switchAccountAvailable = true;
        state.error = `Сейчас выполнен вход${currentLogin ? ` под логином «${currentLogin}»` : ""} без роли партнёра. Для кабинета используйте реквизиты СДО партнёра.`;
        render();
        return;
      }
      state.loading = false;
      state.error = error.message;
      render();
    }
  }

  async function loadMaterials(path) {
    state.materialsLoading = true;
    state.materialsError = "";
    render();
    try {
      state.materials = await authApi.request(`api/partner/materials?path=${encodeURIComponent(path || "/")}`);
    } catch (error) {
      state.materialsError = error.message;
    } finally {
      state.materialsLoading = false;
      render();
    }
  }

  async function loadDocuments(path = "") {
    state.documentsOpen = true;
    state.documentsLoading = true;
    state.documentsError = "";
    render();
    try {
      state.documentsData = await authApi.request("api/partner/documents/list", {
        method: "POST", body: JSON.stringify({ path })
      });
      state.documentsPath = state.documentsData.path || "";
    } catch (error) {
      state.documentsError = error.message;
    } finally {
      state.documentsLoading = false;
      render();
    }
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result || "")), { once: true });
      reader.addEventListener("error", () => reject(reader.error || new Error("Не удалось прочитать фотографию.")), { once: true });
      reader.readAsDataURL(file);
    });
  }

  async function uploadPartnerPhoto(file) {
    if (state.profilePhotoUploading) return;
    const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
    if (!allowedTypes.has(String(file?.type || "").toLowerCase())) {
      state.profilePhotoError = "Выберите фотографию в формате JPG, PNG, WEBP или GIF.";
      state.profilePhotoStatus = "";
      render();
      return;
    }
    if (Number(file.size || 0) > 16 * 1024 * 1024) {
      state.profilePhotoError = "Размер фотографии не должен превышать 16 МБ.";
      state.profilePhotoStatus = "";
      render();
      return;
    }
    state.profilePhotoUploading = true;
    state.profilePhotoError = "";
    state.profilePhotoStatus = "";
    render();
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const result = await authApi.request("api/partner/photo", {
        method: "POST",
        body: JSON.stringify({ dataUrl })
      });
      state.portal.profile = result.profile;
      state.profilePhotoRevision = Date.now();
      state.profilePhotoStatus = result.message || "Фотография загружена и сохранена в карточке сотрудника.";
    } catch (error) {
      state.profilePhotoError = error.message || "Не удалось загрузить фотографию.";
    } finally {
      state.profilePhotoUploading = false;
      render();
    }
  }

  function updateFilter(element) {
    const key = element.dataset.filter;
    if (!key) return;
    state.paymentFilters[key] = element.value;
    state.selectedMonth = "";
    const params = new URLSearchParams();
    if (state.paymentFilters.status) params.set("status", state.paymentFilters.status);
    window.history.replaceState({}, "", `#partner/payments${params.toString() ? `?${params}` : ""}`);
    render();
    const replacement = app.querySelector(`[data-filter="${CSS.escape(key)}"]`);
    if (replacement && key === "q") {
      replacement.focus({ preventScroll: true });
      replacement.setSelectionRange(replacement.value.length, replacement.value.length);
    }
  }

  function exportPayments() {
    const rows = getFilteredPayments();
    const columns = [
      ["effectiveDate", "Дата"], ["source", "Источник"], ["description", "Назначение"],
      ["comment", "Комментарий"], ["status", "Статус"], ["amount", "Сумма"]
    ];
    const csvCell = (value) => {
      const source = String(value ?? "");
      const safe = /^[=+@-]/u.test(source) ? `'${source}` : source;
      return `"${safe.replaceAll('"', '""')}"`;
    };
    const lines = [columns.map(([, label]) => csvCell(label)).join(";")];
    rows.forEach((row) => lines.push(columns.map(([key]) => csvCell(key === "effectiveDate" ? formatDate(row[key]) : row[key])).join(";")));
    const blob = new Blob(["\ufeff", lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Реестр_выплат_${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function changeSort(type, key) {
    const sort = type === "group" ? state.groupSort : state.paymentSort;
    sort.direction = sort.key === key && sort.direction === "desc" ? "asc" : "desc";
    sort.key = key;
    render();
  }

  async function logout() {
    try { await authApi.request("api/auth/logout", { method: "POST" }); } catch { /* reload clears the view */ }
    if (authApi.redirectToLogin) authApi.redirectToLogin();
    else window.location.replace(authApi.appUrl(""));
  }

  function setPartnerAccountMenu(open, { focusIndex = null, restoreFocus = false } = {}) {
    const menu = app.querySelector("#partner-account-menu");
    const trigger = app.querySelector("#partner-account-trigger");
    if (!menu || !trigger) return;
    menu.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
    if (open) {
      document.querySelector(".partner-tab-context-menu")?.remove();
      const items = [...menu.querySelectorAll('[role="menuitem"]')].filter(item => item.getClientRects().length);
      if (focusIndex !== null && items.length) items[(focusIndex + items.length) % items.length].focus();
    } else if (restoreFocus) trigger.focus();
  }

  function handlePartnerAccountMenuKeydown(event) {
    const menu = app.querySelector("#partner-account-menu");
    if (!menu) return false;
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      setPartnerAccountMenu(false, { restoreFocus: true });
      return true;
    }
    if (event.target.closest("#partner-account-trigger") && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      setPartnerAccountMenu(true, { focusIndex: event.key === "ArrowUp" ? -1 : 0 });
      return true;
    }
    if (menu.hidden || !menu.contains(event.target) || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return false;
    event.preventDefault();
    const items = [...menu.querySelectorAll('[role="menuitem"]')].filter(item => item.getClientRects().length);
    const index = items.indexOf(document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : index + (event.key === "ArrowUp" ? -1 : 1);
    items[(next + items.length) % items.length]?.focus();
    return true;
  }

  function showProfileTabMenu(x, y) {
    setPartnerAccountMenu(false);
    document.querySelector(".partner-tab-context-menu")?.remove();
    const menu = document.createElement("div");
    menu.className = "partner-tab-context-menu";
    menu.style.left = `${Math.min(x, window.innerWidth - 250)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - 60)}px`;
    menu.innerHTML = '<button data-action="restore-profile-tabs" type="button">Восстановить исходный порядок</button>';
    document.body.append(menu);
  }

  app.addEventListener("click", (event) => {
    if (event.target.matches("[data-documents-backdrop]")) {
      state.documentsOpen = false;
      render();
      return;
    }
    const viewButton = event.target.closest("[data-view]");
    if (viewButton) {
      navigate(viewButton.dataset.view);
      return;
    }
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const action = button.dataset.action;
    if (action === "toggle-account-menu") {
      const open = app.querySelector("#partner-account-menu")?.hidden === true;
      setPartnerAccountMenu(open, { focusIndex: open ? 0 : null });
    }
    if (action === "toggle-sidebar") { state.sidebarOpen = !state.sidebarOpen; render(); }
    if (action === "logout") { setPartnerAccountMenu(false); logout(); }
    if (action === "switch-account") authApi.redirectToLogin?.();
    if (action === "reload-portal") loadPortal();
    if (action === "toggle-sdo-password") togglePartnerSdoPassword(button);
    if (action === "open-payable") navigate("payments", { status: "payable" });
    if (["open-month", "open-payment-row"].includes(action)) { state.selectedMonth = button.dataset.month || ""; navigate("payments"); }
    if (action === "select-payment-month") { state.selectedMonth = button.dataset.month || ""; render(); }
    if (action === "reset-payment-filters") { state.paymentFilters = { q: "", status: "", source: "", from: "", to: "" }; state.selectedMonth = ""; render(); }
    if (action === "export-payments") exportPayments();
    if (action === "sort-payment") changeSort("payment", button.dataset.key);
    if (action === "sort-group") changeSort("group", button.dataset.key);
    if (action === "open-material-folder") loadMaterials(button.dataset.path || "/");
    if (action === "download-materials") downloadMaterials(button);
    if (action === "refresh-materials") loadMaterials(state.materials?.path || "/");
    if (action === "set-materials-tab") {
      state.materialsTab = button.dataset.tab === "social" ? "social" : "files";
      render();
      if (state.materialsTab === "social") loadSocialMaterials();
    }
    if (action === "refresh-social-materials") loadSocialMaterials();
    if (action === "select-social-general") { state.socialProgramId = "general:training-center"; state.socialCopyStatus = ""; render(); }
    if (action === "copy-social-message") copySocialMessage();
    if (action === "reset-social-message") { delete state.socialDrafts[state.socialProgramId]; state.socialCopyStatus = ""; render(); }
    if (action === "open-documents") loadDocuments("");
    if (action === "open-document-folder") loadDocuments(button.dataset.path || "");
    if (action === "refresh-documents") loadDocuments(state.documentsData?.path || "");
    if (action === "set-documents-view") {
      state.documentsView = button.dataset.viewMode === "table" ? "table" : "tiles";
      localStorage.setItem(DOCUMENTS_VIEW_STORAGE_KEY, state.documentsView);
      render();
    }
    if (action === "close-documents") { state.documentsOpen = false; render(); }
  });

  app.addEventListener("input", (event) => {
    if (event.target.matches("[data-social-search]")) {
      const start = event.target.selectionStart, end = event.target.selectionEnd;
      state.socialSearch = event.target.value; state.socialCopyStatus = ""; render();
      const input = app.querySelector("[data-social-search]"); input?.focus({preventScroll:true});
      if (start !== null && end !== null) input?.setSelectionRange(start, end);
    }
    if (event.target.matches("[data-social-message]")) { state.socialDrafts[state.socialProgramId] = event.target.value; state.socialCopyStatus = ""; }
    if (event.target.matches("[data-filter='q']")) updateFilter(event.target);
    if (event.target.closest("[data-feedback-form]") && event.target.name in state.feedbackDraft) {
      state.feedbackDraft[event.target.name] = event.target.value;
    }
    if (event.target.matches("[data-profile-field]")) {
      state.profileDraft[event.target.dataset.profileField] = event.target.type === "checkbox"
        ? event.target.checked : event.target.value;
      state.profileStatus = "";
    }
  });

  app.addEventListener("change", (event) => {
    if (event.target.matches("[data-social-type]")) { state.socialType = event.target.value; state.socialCopyStatus = ""; render(); }
    if (event.target.matches("[data-social-program]")) { state.socialProgramId = event.target.value; state.socialCopyStatus = ""; render(); }
    if (event.target.matches("[data-partner-photo-input]")) {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (file) uploadPartnerPhoto(file);
      return;
    }
    if (event.target.matches("[data-filter]")) updateFilter(event.target);
    if (event.target.matches("[data-profile-field][type='checkbox']")) {
      state.profileDraft[event.target.dataset.profileField] = event.target.checked;
    }
  });

  app.addEventListener("keydown", (event) => {
    if (handlePartnerAccountMenuKeydown(event)) return;
    const row = event.target.closest("tr[data-action='select-payment-month']");
    if (row && ["Enter", " "].includes(event.key)) {
      event.preventDefault();
      state.selectedMonth = row.dataset.month || "";
      render();
    }
    if (event.key === "Escape" && (state.sidebarOpen || state.documentsOpen)) {
      state.sidebarOpen = false; state.documentsOpen = false;
      render();
    }
  });

  app.addEventListener("submit", async (event) => {
    const profileForm = event.target.closest("[data-profile-form]");
    if (profileForm) {
      event.preventDefault();
      if (state.profileSaving) return;
      state.profileSaving = true; state.profileError = ""; state.profileStatus = ""; render();
      try {
        const result = await authApi.request("api/partner/profile", {
          method: "PUT",
          body: JSON.stringify({
            values: state.profileDraft,
            completeOnboarding: state.portal.profile?.onboardingRequired === true
          })
        });
        state.portal.profile = result.profile;
        state.profileDraft = {};
        state.profileStatus = result.message || "Профиль сохранён.";
      } catch (error) { state.profileError = error.message; }
      finally { state.profileSaving = false; render(); }
      return;
    }
    const form = event.target.closest("[data-feedback-form]");
    if (!form) return;
    event.preventDefault();
    if (!form.reportValidity() || state.feedbackSending) return;
    const data = new FormData(form);
    state.feedbackSending = true;
    state.feedbackError = "";
    state.feedbackStatus = "";
    render();
    try {
      const payload = await authApi.request("api/partner/feedback", {
        method: "POST",
        body: JSON.stringify({ subject: data.get("subject"), message: data.get("message") })
      });
      state.feedbackStatus = payload.message || "Сообщение отправлено.";
      state.feedbackDraft = { subject: "", message: "" };
    } catch (error) {
      state.feedbackError = error.message;
    } finally {
      state.feedbackSending = false;
      render();
    }
  });

  app.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-profile-tab]");
    if (!tab) return;
    state.profileTab = tab.dataset.profileTab;
    render();
  });

  app.addEventListener("contextmenu", (event) => {
    if (event.target.closest("#partner-account-trigger")) {
      event.preventDefault();
      setPartnerAccountMenu(true, { focusIndex: 0 });
      return;
    }
    if (!event.target.closest(".partner-profile-tabs")) return;
    event.preventDefault();
    showProfileTabMenu(event.clientX, event.clientY);
  });

  app.addEventListener("dragstart", (event) => {
    const tab = event.target.closest("[data-profile-tab]");
    if (!tab) return;
    state.draggedProfileTab = tab.dataset.profileTab;
    event.dataTransfer.effectAllowed = "move";
  });

  app.addEventListener("dragover", (event) => {
    if (event.target.closest("[data-profile-tab]") && state.draggedProfileTab) event.preventDefault();
  });

  app.addEventListener("drop", (event) => {
    const target = event.target.closest("[data-profile-tab]");
    if (!target || !state.draggedProfileTab) return;
    event.preventDefault();
    const from = state.profileTabs.indexOf(state.draggedProfileTab);
    const to = state.profileTabs.indexOf(target.dataset.profileTab);
    if (from >= 0 && to >= 0 && from !== to) {
      state.profileTabs.splice(to, 0, state.profileTabs.splice(from, 1)[0]);
      saveProfileTabOrder();
      render();
    }
    state.draggedProfileTab = "";
  });

  document.addEventListener("click", (event) => {
    if (!event.target.closest(".partner-account")) setPartnerAccountMenu(false);
    const restore = event.target.closest("[data-action='restore-profile-tabs']");
    if (restore) {
      state.profileTabs = PROFILE_TABS.map((tab) => tab.id);
      saveProfileTabOrder();
      render();
    }
    if (!event.target.closest(".partner-tab-context-menu")) document.querySelector(".partner-tab-context-menu")?.remove();
  });

  app.addEventListener("focusout", (event) => {
    const account = event.target.closest(".partner-account");
    if (account && !account.contains(event.relatedTarget)) setPartnerAccountMenu(false);
  });

  window.addEventListener("popstate", () => setPartnerAccountMenu(false));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      const button = app.querySelector('[data-action="toggle-sdo-password"][aria-pressed="true"]');
      if (button) togglePartnerSdoPassword(button);
    }
  });
  window.addEventListener("hashchange", () => { parseRoute(); render(); if (state.view === "materials" && !state.materials) loadMaterials("/"); });
  window.addEventListener("ais:auth-refreshed", (event) => {
    if (event.detail?.user?.role !== "partner") window.location.reload();
  });

  parseRoute();
  loadPortal();
})();
