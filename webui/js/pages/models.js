// Page: 模型列表 — the routable models from /api/debug/models.
import { hasSession } from "../api.js";
import { loadDebugModels } from "../data.js";
import * as store from "../store.js";
import { t, onChange } from "../i18n.js";
import { $, copyText, el, emptyRow, formatNumber } from "../ui.js";

let lastModels = null;

function render() {
  const models = store.get("debug")?.models || [];
  lastModels = models;
  const query = $("#model-search").value.trim().toLowerCase();
  const filtered = models.filter((item) => !query || item.model.toLowerCase().includes(query));
  $("#model-count").textContent = t(`${filtered.length} / ${models.length} 个`, "models.count", filtered.length, models.length);
  const metadata = store.get("debug")?.metadata || {};
  const host = $("#model-list");
  host.replaceChildren();
  for (const item of filtered) {
    const meta = metadata[item.model] || {};
    const cost = meta.cost || {};
    const eligibility = item.anonymous_eligibility || {};
    const plan = [...(item.anonymous ? ["anonymous"] : []), ...(item.key_tiers || [])];
    const copy = el("button", { class: "btn btn-sm btn-ghost", text: t("复制名称", "models.copyName") });
    copy.addEventListener("click", () => copyText(item.model));
    host.append(
      el("tr", {}, [
        el("td", { class: "mono", text: item.model }),
        el("td", {
          text: { chat: "Chat Completions", responses: "Responses", anthropic: "Messages", systemone: "System One" }[item.native_protocol] || item.native_protocol,
        }),
        el("td", {
          class: item.route_error ? "bad" : "",
          text: item.route_error || (plan.length ? plan.join(" → ") : "—"),
        }),
        el("td", {
          class: eligibility.allowed ? "ok" : "warn",
          text: eligibility.allowed ? t("允许", "common.allowed") : t("拒绝", "common.denied"),
        }),
        el("td", { text: eligibility.source || "—" }),
        el("td", { class: "num", text: meta.context_window ? formatNumber(meta.context_window) : "—" }),
        el("td", {
          class: "num",
          text: `${cost.input == null ? "?" : cost.input} / ${cost.output == null ? "?" : cost.output}`,
        }),
        el("td", {}, [copy]),
      ]),
    );
  }
  if (!filtered.length)
    emptyRow(host, 8, models.length ? t("没有匹配的模型", "diag.noMatch") : t("模型目录尚未就绪，请稍后刷新", "models.catalogPending"));
  $("#model-status").textContent = models.length
    ? t("模型名称可直接填入 OPENAI_MODEL。", "models.hint")
    : t("等待模型目录刷新。", "models.pending");
}

export default {
  id: "models",
  title: "模型列表",
  sub: "当前可路由的模型与协议。",
  init() {
    $("#model-refresh").addEventListener("click", async () => {
      await loadDebugModels();
      render();
    });
    $("#model-search").addEventListener("input", render);
    store.on("debug", render);
    onChange(() => {
      if (lastModels) render();
    });
  },
  show() {
    if (hasSession()) render();
  },
  refresh: render,
  reset() {
    lastModels = null;
    $("#model-list").replaceChildren();
    $("#model-count").textContent = "";
    $("#model-status").textContent = "";
  },
};
