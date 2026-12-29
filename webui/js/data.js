// Shared API loaders that populate the console store.
import { api } from "./api.js";
import * as store from "./store.js";
import { toast } from "./ui.js";

export async function refreshMonitor() {
  try {
    store.set("monitor", await api("/api/monitor"));
  } catch {
    // Transient failures stay silent; the version badge keeps its last value.
  }
}

export async function loadDebugModels() {
  try {
    const data = await api("/api/debug/models");
    if (data.last_inference) store.set("lastPlayground", data.last_inference);
    store.set("debug", data);
  } catch (error) {
    toast(error.message, true);
  }
}
