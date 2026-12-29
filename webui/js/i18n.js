// Interface language handling for the management console.
//
// The console ships with Simplified Chinese as its original language. That copy
// stays in index.html and the page modules and is used whenever the active
// locale has no entry in DICTIONARY, so switching languages never rewrites the
// originals.
//
// Usage from markup (static text is re-applied on every switch):
//   <h2 data-i18n="config.title">…original…</h2>
//   <input data-i18n-attr="placeholder:logs.search" />
// Usage from a page module:
//   import { t } from "../i18n.js";
//   t("配置已保存", "toast.config.saved")
//   t(`${n} 个`, "apikeys.count", n)
const STORAGE_KEY = "opencode2api.ui.lang";
const DEFAULT_LOCALE = "zh-CN";
const FLAGS = { "zh-CN": "🇨🇳", en: "🇺🇸", vi: "🇻🇳", it: "🇮🇹" };
const SUPPORTED = ["zh-CN", "en", "vi", "it"];
const LABELS = { "zh-CN": "简体中文", en: "English", vi: "Tiếng Việt", it: "Italiano" };
const listeners = [];
// Snapshot of the authored copy, so switching back restores it untouched.
const originals = new WeakMap();

const DICTIONARY = {
    en: {
      "doc.title": "opencode2api · Operations Handbook",
      "lang.label": "Language",
      "a11y.skip": "Skip to main content",

      "login.title": "Admin sign-in",
      "login.submit": "Enter the Operations Handbook",

      "nav.diagnostics": "Routing diagnostics",
      "nav.group.runtime": "Runtime",
      "nav.group.models": "Models",

      "topbar.refresh": "Refresh now",
      "topbar.logout": "Sign out",
      "theme.toggle": "Toggle theme",
      "theme.auto": "System",
      "theme.light": "Light",
      "theme.dark": "Dark",

      "page.diagnostics.title": "Request playground",
      "page.diagnostics.sub": "Three-protocol request testing through the real gateway.",






      "playground.title": "Three-protocol request bench",
      "playground.caption": "The server forces non-streaming and routes through the real Gateway.",
      "playground.protocol": "Input protocol",
      "playground.model": "Model",
      "playground.request": "Request JSON",
      "playground.reset": "Reset sample",
      "playground.run": "Send diagnostic request",
      "playground.result.title": "Diagnostic result",
      "playground.result.idle": "No request sent yet.",
      "playground.output": "Raw protocol response",









      "common.copy": "Copy",
      "common.cancel": "Cancel",
      "common.confirm": "Confirm",
      "common.empty": "No data yet",
      "common.duration": "Duration",
      "common.allowed": "Allowed",
      "common.denied": "Denied",

      "error.session": "Your session has expired",





      "playground.samplePrompt": "Explain what this model can do in one sentence.",
      "play.httpStatus": "HTTP",
      "play.state.ok": "Request succeeded · HTTP {0}",
      "play.state.failed": "Request failed · HTTP {0}",
      "play.state.running": "Sending the request through the Gateway…",
      "play.state.failedToCall": "Could not reach the diagnostics endpoint",

      "diag.noMatch": "No matching models",




      "models.count": "{0} / {1} models",
      "models.copyName": "Copy name",
      "models.catalogPending": "The model catalog is not ready yet; please refresh later.",
      "models.hint": "Copy a model name straight into OPENAI_MODEL.",
      "models.pending": "Waiting for the model catalog to refresh.",
      "page.models.title": "Models",
      "page.models.sub": "Routable models and their upstream protocols.",





      "toast.refreshed": "Status refreshed",
      "toast.copied": "Copied",
      "toast.copyDenied": "The browser denied the copy; select the text and copy it manually",
      "toast.play.invalidJson": "The request JSON is invalid: {0}",
      "toast.play.copied": "Raw response copied",
    },

    vi: {
      "doc.title": "opencode2api · Sổ tay vận hành",
      "lang.label": "Ngôn ngữ",
      "a11y.skip": "Bỏ qua đến nội dung chính",

      "login.title": "Đăng nhập quản trị",
      "login.submit": "Vào Sổ tay vận hành",

      "nav.diagnostics": "Chẩn đoán định tuyến",
      "nav.group.runtime": "Vận hành",
      "nav.group.models": "Mô hình",

      "topbar.refresh": "Làm mới ngay",
      "topbar.logout": "Đăng xuất",
      "theme.toggle": "Đổi chủ đề",
      "theme.auto": "Theo hệ thống",
      "theme.light": "Sáng",
      "theme.dark": "Tối",

      "page.diagnostics.title": "Kiểm tra request",
      "page.diagnostics.sub": "Kiểm tra request ba giao thức qua gateway thực.",






      "playground.title": "Bàn gửi request ba giao thức",
      "playground.caption": "Máy chủ ép buộc không streaming và định tuyến qua Gateway thật.",
      "playground.protocol": "Giao thức đầu vào",
      "playground.model": "Mô hình",
      "playground.request": "JSON của request",
      "playground.reset": "Đặt lại mẫu",
      "playground.run": "Gửi request chẩn đoán",
      "playground.result.title": "Kết quả chẩn đoán",
      "playground.result.idle": "Chưa gửi request nào.",
      "playground.output": "Phản hồi giao thức gốc",









      "common.copy": "Sao chép",
      "common.cancel": "Huỷ",
      "common.confirm": "Xác nhận",
      "common.empty": "Chưa có dữ liệu",
      "common.duration": "Thời gian",
      "common.allowed": "Cho phép",
      "common.denied": "Từ chối",

      "error.session": "Phiên đăng nhập đã hết hạn",





      "playground.samplePrompt": "Giải thích năng lực của mô hình này trong một câu.",
      "play.httpStatus": "HTTP",
      "play.state.ok": "Request thành công · HTTP {0}",
      "play.state.failed": "Request thất bại · HTTP {0}",
      "play.state.running": "Đang gửi request qua Gateway…",
      "play.state.failedToCall": "Không gọi được cổng chẩn đoán",

      "diag.noMatch": "Không có mô hình phù hợp",


      "models.count": "{0} / {1} mô hình",
      "models.copyName": "Sao chép tên",
      "models.catalogPending": "Danh mục mô hình chưa sẵn sàng, vui lòng làm mới sau",
      "models.hint": "Sao chép tên mô hình vào OPENAI_MODEL.",
      "models.pending": "Đang chờ danh mục mô hình làm mới.",
      "page.models.title": "Mô hình",
      "page.models.sub": "Các mô hình có thể định tuyến và giao thức thượng nguồn.",





      "toast.refreshed": "Đã làm mới trạng thái",
      "toast.copied": "Đã sao chép",
      "toast.copyDenied": "Trình duyệt không cho phép sao chép, hãy chọn và sao chép thủ công",
      "toast.play.invalidJson": "JSON của request không hợp lệ: {0}",
      "toast.play.copied": "Đã sao chép phản hồi gốc",
    },
    it: {
      "doc.title": "opencode2api · Manuale operativo",
      "lang.label": "Lingua",
      "a11y.skip": "Vai al contenuto principale",

      "login.title": "Accesso amministratore",
      "login.submit": "Entra nel Manuale operativo",

      "nav.diagnostics": "Diagnostica instradamento",
      "nav.group.runtime": "Runtime",
      "nav.group.models": "Modelli",

      "topbar.refresh": "Aggiorna ora",
      "topbar.logout": "Esci",
      "theme.toggle": "Cambia tema",
      "theme.auto": "Sistema",
      "theme.light": "Chiaro",
      "theme.dark": "Scuro",

      "page.diagnostics.title": "Test richieste",
      "page.diagnostics.sub": "Test di richieste nei tre protocolli tramite il gateway reale.",






      "playground.title": "Banco di prova a tre protocolli",
      "playground.caption":
        "Il server forza il non-streaming e instrada tramite il Gateway reale.",
      "playground.protocol": "Protocollo di input",
      "playground.model": "Modello",
      "playground.request": "JSON della richiesta",
      "playground.reset": "Reimposta esempio",
      "playground.run": "Invia richiesta diagnostica",
      "playground.result.title": "Esito diagnostica",
      "playground.result.idle": "Nessuna richiesta inviata.",
      "playground.output": "Risposta grezza del protocollo",









      "common.copy": "Copia",
      "common.cancel": "Annulla",
      "common.confirm": "Conferma",
      "common.empty": "Nessun dato",
      "common.duration": "Durata",
      "common.allowed": "Consentito",
      "common.denied": "Negato",

      "error.session": "La tua sessione è scaduta",





      "playground.samplePrompt": "Spiega in una frase cosa sa fare questo modello.",
      "play.httpStatus": "HTTP",
      "play.state.ok": "Richiesta riuscita · HTTP {0}",
      "play.state.failed": "Richiesta non riuscita · HTTP {0}",
      "play.state.running": "Invio della richiesta tramite il Gateway…",
      "play.state.failedToCall": "Impossibile raggiungere l'endpoint di diagnostica",

      "diag.noMatch": "Nessun modello corrispondente",


      "models.count": "{0} / {1} modelli",
      "models.copyName": "Copia nome",
      "models.catalogPending": "Il catalogo modelli non è ancora pronto; aggiorna più tardi.",
      "models.hint": "Copia il nome del modello direttamente in OPENAI_MODEL.",
      "models.pending": "In attesa dell'aggiornamento del catalogo modelli.",
      "page.models.title": "Modelli",
      "page.models.sub": "Modelli instradabili e relativi protocolli upstream.",





      "toast.refreshed": "Stato aggiornato",
      "toast.copied": "Copiato",
      "toast.copyDenied":
        "Il browser ha negato la copia; seleziona il testo e copialo manualmente",
      "toast.play.invalidJson": "Il JSON della richiesta non è valido: {0}",
      "toast.play.copied": "Risposta grezza copiata",
    },
  };

let locale = DEFAULT_LOCALE;

const fill = (text, args) =>
  args.reduce((value, item, index) => value.replaceAll(`{${index}}`, String(item)), text);

const lookup = (key) => {
  for (const code of [locale, DEFAULT_LOCALE]) {
    const value = DICTIONARY[code]?.[key];
    if (value !== undefined) return value;
  }
  return undefined;
};

const interpolate = (value, args) => (args.length ? fill(value, args) : value);

// t maps an authored Simplified Chinese string to the active locale. The
// original text is returned whenever the dictionary has no entry, so a page
// module is always readable without consulting the dictionary.
export const t = (original, key, ...args) => {
  const value = lookup(key);
  return interpolate(value === undefined ? original : value, args);
};

// apply re-renders every node carrying a static translation attribute. Any
// node created after a language switch is picked up by the next apply() call.
export const apply = (root = document) => {
  const dictionary = DICTIONARY[locale] || {};
  root.querySelectorAll("[data-i18n]").forEach((node) => {
    if (!originals.has(node)) originals.set(node, node.innerHTML);
    const value = dictionary[node.dataset.i18n];
    node.innerHTML = value === undefined ? originals.get(node) : value;
  });
  root.querySelectorAll("[data-i18n-attr]").forEach((node) => {
    const targets = node.dataset.i18nAttr.split(",").map((pair) => pair.trim().split(":"));
    if (!originals.has(node))
      originals.set(
        node,
        targets.map(([attribute]) => node.getAttribute(attribute) || ""),
      );
    const snapshot = originals.get(node);
    targets.forEach(([attribute, key], index) => {
      const value = dictionary[key];
      node.setAttribute(attribute, value === undefined ? snapshot[index] : value);
    });
  });
};

const syncSelectors = () => {
  document.querySelectorAll("[data-lang-switch]").forEach((node) => {
    node.value = locale;
    node.setAttribute("aria-label", LABELS[locale] || lookup("lang.label") || "Language");
  });
};

const notify = () => listeners.forEach((listener) => listener(locale));

export const setLocale = (code, persist = true) => {
  const next = SUPPORTED.includes(code) ? code : DEFAULT_LOCALE;
  const changed = next !== locale;
  if (changed) {
    locale = next;
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEY, locale);
      } catch (_) {}
    }
    document.documentElement.lang = locale;
    apply();
  }
  syncSelectors();
  if (changed) notify();
};

const stored = () => {
  try {
    return localStorage.getItem(STORAGE_KEY) || "";
  } catch {
    return "";
  }
};

const browserLocale = () => {
  const candidates = [...(navigator.languages || []), navigator.language].filter(Boolean);
  for (const candidate of candidates) {
    const normalized = String(candidate).toLowerCase();
    if (normalized.startsWith("zh")) return "zh-CN";
    if (normalized.startsWith("vi")) return "vi";
    if (normalized.startsWith("en")) return "en";
    if (normalized.startsWith("it")) return "it";
  }
  return "";
};

// init fills the selectors, applies the stored locale and translates the static
// markup. It never notifies listeners: the shell imports this module after its
// pages are registered, so the first render already happens in the right locale.
export const init = () => {
  document.documentElement.lang = locale;
  document.querySelectorAll("[data-lang-switch]").forEach((node) => {
    node.replaceChildren(
      ...SUPPORTED.map((code) => {
        const option = document.createElement("option");
        option.value = code;
        option.textContent = FLAGS[code];
        option.setAttribute("aria-label", LABELS[code]);
        return option;
      }),
    );
    node.onchange = (event) => setLocale(event.target.value);
  });
  const initial = SUPPORTED.includes(stored()) ? stored() : browserLocale();
  if (initial) setLocale(initial, false);
  else apply();
  syncSelectors();
};

// onChange lets page modules re-render their dynamic text after a switch. It
// returns an unsubscribe function so a page can drop the listener on reset.
export const onChange = (listener) => {
  listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index >= 0) listeners.splice(index, 1);
  };
};
