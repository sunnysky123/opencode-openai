// DOM helpers, formatters, clipboard and toast.
import { t } from "./i18n.js";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function")
      node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export const formatNumber = (value) => Number(value || 0).toLocaleString();

let toastTimer = null;

export function toast(message, bad = false) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.toggle("bad-toast", bad);
  node.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add("hidden"), 3600);
}

export async function copyText(text, okMessage = t("已复制", "toast.copied")) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage);
    return true;
  } catch {
    toast(t("浏览器不允许剪贴板访问，请手动选中复制", "toast.copyDenied"), true);
    return false;
  }
}

export function emptyRow(host, columns, message = t("暂无数据", "common.empty")) {
  host.append(el("tr", {}, [el("td", { class: "empty", colspan: columns, text: message })]));
}

export function renderFacts(host, entries) {
  host.replaceChildren();
  for (const [label, value, tone] of entries) {
    host.append(
      el("div", { class: "fact" }, [
        el("div", { class: "fact-label", text: label }),
        el("div", { class: `fact-value ${tone || ""}`.trim(), text: value ?? "—" }),
      ]),
    );
  }
}
