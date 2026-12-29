// Page: 诊断 — the three-protocol request playground.
import { api } from "../api.js";
import { loadDebugModels } from "../data.js";
import * as store from "../store.js";
import { t, onChange } from "../i18n.js";
import { $, copyText, el, renderFacts, toast } from "../ui.js";

function playgroundTemplate() {
  const protocol = $("#play-protocol").value;
  const model = $("#play-model").value || "YOUR_MODEL";
  const prompt = t("用一句话说明这个模型的能力。", "playground.samplePrompt");
  if (protocol === "responses") return { model, input: prompt };
  if (protocol === "anthropic")
    return {
      model,
      max_tokens: 512,
      messages: [{ role: "user", content: prompt }],
    };
  return { model, messages: [{ role: "user", content: prompt }] };
}

function resetTemplate() {
  $("#play-request").value = JSON.stringify(playgroundTemplate(), null, 2);
}

function renderModels() {
  const select = $("#play-model");
  const selected = select.value;
  select.replaceChildren();
  (store.get("debug")?.models || []).forEach((item) => {
    select.append(el("option", { value: item.model, text: item.model }));
  });
  if (selected && [...select.options].some((option) => option.value === selected)) select.value = selected;
  if (!$("#play-request").value.trim()) resetTemplate();
}

function showResult(result) {
  const state = $("#play-state");
  state.textContent = result.ok
    ? t(`请求成功 · HTTP ${result.http_status}`, "play.state.ok", result.http_status)
    : t(`请求失败 · HTTP ${result.http_status}`, "play.state.failed", result.http_status);
  state.className = `section-caption ${result.ok ? "ok" : "bad"}`;
  renderFacts($("#play-facts"), [
    [t("HTTP 状态", "play.httpStatus"), result.http_status, result.ok ? "ok" : "bad"],
    [t("耗时", "common.duration"), `${result.duration_ms} ms`],
    ["Request ID", result.request_id || "—"],
  ]);
  $("#play-output").textContent = JSON.stringify(result.response, null, 2);
}

async function run(event) {
  event.preventDefault();
  let request;
  try {
    request = JSON.parse($("#play-request").value);
  } catch (error) {
    toast(t(`请求 JSON 无效：${error.message}`, "toast.play.invalidJson", error.message), true);
    return;
  }
  $("#play-run").disabled = true;
  $("#play-state").textContent = t("Gateway 请求进行中…", "play.state.running");
  try {
    store.set(
      "lastPlayground",
      await api("/api/debug/inference", {
        method: "POST",
        body: JSON.stringify({ protocol: $("#play-protocol").value, request }),
      }),
    );
  } catch (error) {
    toast(error.message, true);
    $("#play-state").textContent = t("诊断入口请求失败", "play.state.failedToCall");
  } finally {
    $("#play-run").disabled = false;
  }
}

export default {
  id: "diagnostics",
  title: "诊断",
  sub: "三协议请求测试。",
  init() {
    $("#play-protocol").addEventListener("change", resetTemplate);
    $("#play-model").addEventListener("change", () => {
      try {
        const request = JSON.parse($("#play-request").value);
        request.model = $("#play-model").value;
        $("#play-request").value = JSON.stringify(request, null, 2);
      } catch {
        resetTemplate();
      }
    });
    $("#play-reset").addEventListener("click", resetTemplate);
    $("#play-form").addEventListener("submit", run);
    $("#play-copy").addEventListener("click", () =>
      copyText($("#play-output").textContent, t("原始响应已复制", "toast.play.copied")),
    );
    store.on("debug", renderModels);
    store.on("lastPlayground", (value) => {
      if (value) showResult(value);
    });
    // The module owns every string it renders, so a language switch rebuilds it.
    onChange(() => {
      renderModels();
      const last = store.get("lastPlayground");
      if (last) showResult(last);
    });
  },
  show() {
    if (!store.get("debug")) loadDebugModels();
    renderModels();
  },
};
