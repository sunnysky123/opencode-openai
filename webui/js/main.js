// Console shell: boot, login, navigation and shared data loading.
import { api, setCsrf, clearCsrf, setUnauthorizedHandler } from "./api.js";
import { refreshMonitor, loadDebugModels } from "./data.js";
import * as i18n from "./i18n.js";
import * as store from "./store.js";
import { $, $$, toast } from "./ui.js";
import { init as initTheme } from "./theme.js";

import diagnostics from "./pages/diagnostics.js";
import models from "./pages/models.js";

const PAGES = [diagnostics, models];
const byId = new Map(PAGES.map((page) => [page.id, page]));

// Hrefs from earlier layouts keep working.
const HASH_ALIASES = {
  guide: "diagnostics",
  usage: "diagnostics",
  overview: "diagnostics",
  playground: "diagnostics",
  logs: "diagnostics",
  availability: "models",
  "model-quotas": "models",
};

let current = null;

function renderPageHeader(page) {
  if (!page) return;
  $("#page-title").textContent = i18n.t(page.title, `page.${page.id}.title`);
  $("#page-sub").textContent = i18n.t(page.sub, `page.${page.id}.sub`);
}

function openPage(id) {
  const page = byId.get(id);
  if (!page) return;
  current?.hide?.();
  history.replaceState(null, "", `#${id}`);
  $$(".nav-item").forEach((button) =>
    button.classList.toggle("active", button.dataset.page === id),
  );
  $$(".page").forEach((node) => node.classList.toggle("hidden", node.id !== `page-${id}`));
  renderPageHeader(page);
  current = page;
  page.show?.();
}

function showLogin() {
  clearCsrf();
  store.clear();
  $$("input[type='password']").forEach((input) => (input.value = ""));
  current?.hide?.();
  current = null;
  $("#app").classList.add("hidden");
  $("#login").classList.remove("hidden");
  for (const page of PAGES) page.reset?.();
}

async function enterConsole(session) {
  setCsrf(session.csrf_token);
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  await Promise.all([refreshMonitor(), loadDebugModels()]);
  const hash = location.hash.slice(1);
  const id = byId.has(hash) ? hash : HASH_ALIASES[hash];
  openPage(id && byId.has(id) ? id : "diagnostics");
}

async function boot() {
  try {
    await enterConsole(await api("/api/auth/session"));
  } catch {
    showLogin();
  }
}

setUnauthorizedHandler(showLogin);

store.on("monitor", (data) => {
  const version = String(data.version || "");
  $("#version").textContent = version.startsWith("v") || version === "dev" ? version : `v${version}`;
});

for (const page of PAGES) page.init?.();
initTheme();

$$(".nav-item").forEach((button) => {
  button.addEventListener("click", () => openPage(button.dataset.page));
});

$("#refresh-now").addEventListener("click", async () => {
  await Promise.all([refreshMonitor(), loadDebugModels()]);
  await current?.refresh?.();
  toast(i18n.t("状态已刷新", "toast.refreshed"));
});

$("#logout").addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST", body: "{}" });
  } finally {
    showLogin();
  }
});

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#login-error").textContent = "";
  try {
    const session = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ key: $("#login-key").value }),
    });
    $("#login-key").value = "";
    await enterConsole(session);
  } catch (error) {
    $("#login-error").textContent = error.message;
  }
});

i18n.onChange(() => {
  renderPageHeader(current);
});

i18n.init();
boot();
