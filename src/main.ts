// fire-speak — settings window (index.html)

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { applyDom, displayHotkey, getLang, LANGS, setLang, t, tMsg } from "./i18n";
import type {
  AppStatus,
  DictEntry,
  DownloadProgressPayload,
  HistoryEntry,
  LlmProvider,
  Mode,
  ProviderKind,
  Settings,
  SetupStatus,
  StatusChangedPayload,
  SttEngine,
  UpdateInfo,
  UpdateProgressPayload,
} from "./types";

/** Whisper language codes offered in the recognition-language selector
 * (SPEC v0.5). Native names need no translation. */
const STT_LANGS: readonly { code: string; label: string }[] = [
  { code: "ja", label: "日本語" },
  { code: "en", label: "English" },
  { code: "zh", label: "中文" },
  { code: "ko", label: "한국어" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "de", label: "Deutsch" },
  { code: "pt", label: "Português" },
  { code: "ru", label: "Русский" },
  { code: "vi", label: "Tiếng Việt" },
  { code: "id", label: "Bahasa Indonesia" },
];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el;
}

function input(id: string): HTMLInputElement {
  return $(id) as HTMLInputElement;
}

function selectEl(id: string): HTMLSelectElement {
  return $(id) as HTMLSelectElement;
}

function errMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Localized error text: backend Err values are "KEY|p0|p1" message keys. */
function errText(e: unknown): string {
  return tMsg(errMsg(e));
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(message: string, isError = false): void {
  const host = $("toast-host");
  const t = el("div", `toast${isError ? " err" : ""}`, message);
  host.appendChild(t);
  window.setTimeout(() => {
    t.style.opacity = "0";
    t.style.transition = "opacity 0.25s";
    window.setTimeout(() => t.remove(), 300);
  }, isError ? 6000 : 2600);
}

/**
 * In-app replacement for window.confirm (v0.9.4): resolves true when the
 * primary button was pressed. Esc / backdrop click resolve false.
 */
function confirmDialog(message: string, okLabel = t("common.ok"), danger = false): Promise<boolean> {
  const dlg = $("confirm-dialog") as HTMLDialogElement;
  const ok = $("btn-confirm-ok") as HTMLButtonElement;
  $("confirm-message").textContent = message;
  ok.textContent = okLabel;
  ok.classList.toggle("btn-danger", danger);
  ok.classList.toggle("btn-primary", !danger);
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.returnValue = "";
    dlg.showModal();
    ok.focus();
  });
}

/** Closes a modal when the backdrop (outside the body) is clicked. */
function wireDialogs(): void {
  for (const id of ["confirm-dialog", "update-dialog"]) {
    const dlg = $(id) as HTMLDialogElement;
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) dlg.close("");
    });
  }
  const upd = $("update-dialog") as HTMLDialogElement;
  upd.addEventListener("close", () => {
    if (upd.returnValue === "install") void startInstallUpdate();
  });
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function formatTime(unixMs: number): string {
  const d = new Date(unixMs);
  return d.toLocaleString(getLang(), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

let settings: Settings | null = null;
let setupStatus: SetupStatus | null = null;
let historyEntries: HistoryEntry[] = [];

let saveTimer: number | undefined;
let apiKeyDirty = false;

/** Last 5 saved settings snapshots, used to suppress settings-changed echoes.
 * Snapshots are stored with active_mode_id stripped: the tray switches modes
 * autonomously, and a mode round-trip re-produces byte-identical JSON that a
 * naive ring would swallow forever. */
const savedSnapshots: string[] = [];

function snapshotKey(s: Settings): string {
  return JSON.stringify({ ...s, active_mode_id: "" });
}

function recordSavedSnapshot(json: string): void {
  savedSnapshots.push(json);
  if (savedSnapshots.length > 5) savedSnapshots.shift();
}

const activeDownloads = new Map<string, DownloadProgressPayload>();

function statusLabel(status: AppStatus): string {
  return t(`status.${status}`);
}

/** Last status payload, re-rendered when the UI language changes. */
let lastStatusPayload: StatusChangedPayload = { status: "idle" };

/** Update info shown in the home banner (kept for language-change re-render). */
let bannerInfo: UpdateInfo | null = null;

/** Result of the last manual/auto update check (update section). */
let updateInfo: UpdateInfo | null = null;

// ---------------------------------------------------------------------------
// persistence
// ---------------------------------------------------------------------------

function scheduleSave(): void {
  if (saveTimer !== undefined) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void doSave();
  }, 500);
}

/** Persist settings immediately. Throws on backend rejection (nothing is persisted then). */
async function persistSettings(): Promise<void> {
  if (!settings) return;
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  apiKeyDirty = false;
  recordSavedSnapshot(snapshotKey(settings));
  await invoke("save_settings", { settings });
}

async function doSave(): Promise<void> {
  try {
    await persistSettings();
  } catch (e: unknown) {
    toast(t("err.saveFailed", errText(e)), true);
    // The home card shows a persistent "settings not saved" row (v0.9.5).
    void refreshSetupStatus();
  }
}

/** API key inputs: keep in-memory, persist on blur only. */
function markApiKeyDirty(): void {
  apiKeyDirty = true;
}

function flushApiKeySave(): void {
  if (apiKeyDirty) void doSave();
}

// ---------------------------------------------------------------------------
// navigation
// ---------------------------------------------------------------------------

const SECTION_NAMES = ["home", "stt", "llm", "dictionary", "history", "general"];

function showSection(name: string): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".nav-item")) {
    btn.classList.toggle("is-active", btn.dataset.section === name);
  }
  for (const sec of document.querySelectorAll<HTMLElement>(".section")) {
    sec.classList.toggle("is-active", sec.id === `section-${name}`);
  }
  // settings may have changed on another screen: refresh the status card
  if (name === "home") void refreshSetupStatus();
  // Keep the data-i18n key in sync so applyDom() re-translates the title on
  // language change.
  const title = $("section-title");
  if (SECTION_NAMES.includes(name)) {
    title.dataset.i18n = `nav.${name}`;
    title.textContent = t(`nav.${name}`);
  } else {
    delete title.dataset.i18n;
    title.textContent = name;
  }
  if (name === "home") {
    renderHome();
  } else if (name === "history") {
    void refreshHistory();
  } else if (name === "stt") {
    void refreshSetupStatus();
  }
}

function setupNav(): void {
  $("nav").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".nav-item");
    if (btn?.dataset.section) showSection(btn.dataset.section);
  });
}

// ---------------------------------------------------------------------------
// status pill
// ---------------------------------------------------------------------------

function setStatusPill(payload: StatusChangedPayload): void {
  lastStatusPayload = payload;
  const pill = $("status-pill");
  pill.dataset.status = payload.status;
  const message = payload.message !== undefined ? tMsg(payload.message) : undefined;
  const label =
    payload.status === "error" && message
      ? t("status.errorWith", message)
      : message && payload.status !== "done"
        ? t("status.withMessage", statusLabel(payload.status), message)
        : statusLabel(payload.status);
  $("status-label").textContent = label;
  pill.title = message ?? "";
}

// ---------------------------------------------------------------------------
// home
// ---------------------------------------------------------------------------

function renderHome(): void {
  if (!settings) return;
  $("home-hotkey").textContent = displayHotkey(settings.hotkey);
  // what the context feature reads (v0.15): the clipboard is not obvious
  $("home-context-text").textContent = t(settings.llm_context ? "home.contextOn" : "home.contextOff");
  renderOnboard();
  renderHomeStatus();
  renderHomeModes();
  renderHomeRecent();
}

/** Built-in "no mode" id (mirrors `settings::NONE_MODE_ID`). */
const NONE_MODE_ID = "none";

/** The active mode, or null when it is "none", deleted, or disabled. */
function activeMode(): Mode | null {
  if (!settings) return null;
  const id = settings.active_mode_id;
  return settings.modes.find((m) => m.id === id && m.enabled) ?? null;
}

function renderHomeModes(): void {
  if (!settings) return;
  const host = $("home-modes");
  host.textContent = "";
  const current = activeMode();
  const none = el("button", "mode-chip-btn", t("modes.none"));
  none.type = "button";
  none.title = t("home.noLlm");
  if (!current) none.classList.add("is-active");
  none.addEventListener("click", () => void activateMode(NONE_MODE_ID));
  host.appendChild(none);
  for (const mode of settings.modes) {
    const chip = el("button", "mode-chip-btn", mode.name);
    chip.type = "button";
    // The instruction is long; keep it as a tooltip rather than on the card.
    chip.title = mode.instruction || t("home.llmDefault");
    if (!mode.enabled) {
      chip.classList.add("is-disabled");
      chip.disabled = true;
      chip.title = t("modes.disabledHint");
    } else if (mode.id === current?.id) {
      chip.classList.add("is-active");
    }
    chip.addEventListener("click", () => void activateMode(mode.id));
    host.appendChild(chip);
  }
}

async function activateMode(modeId: string): Promise<void> {
  if (!settings) return;
  settings.active_mode_id = modeId;
  renderHomeModes();
  renderModeList();
  try {
    await invoke("set_active_mode", { modeId });
  } catch (e: unknown) {
    toast(t("err.modeSwitch", errText(e)), true);
  }
}

function renderHomeRecent(): void {
  const host = $("home-recent");
  host.textContent = "";
  const recent = historyEntries.slice(0, 3);
  if (recent.length === 0) {
    const empty = el("div", "empty-state");
    empty.appendChild(el("span", "empty-icon", "🎤"));
    empty.appendChild(el("span", undefined, t("home.empty")));
    host.appendChild(empty);
    return;
  }
  for (const entry of recent) {
    host.appendChild(buildHistoryItem(entry, false));
  }
}

// ---------------------------------------------------------------------------
// home: first-run setup card (v0.9.1)
// ---------------------------------------------------------------------------

/** Approximate download size of each server build (MB), for the setup total. */
const SERVER_BUILD_MB: Record<string, number> = { cuda: 643, vulkan: 20, npu: 3, openvino: 81, cpu: 8 };
/** AMD's compiled NPU encoder; only large-v3-turbo's size is known here. */
const NPU_ENCODER_MB: Record<string, number> = { "large-v3-turbo": 708 };
/** FP16 OpenVINO encoder IR zips for the Intel NPU (v0.10, release asset sizes). */
const OV_ENCODER_MB: Record<string, number> = { tiny: 14, base: 36, small: 155, medium: 541, "large-v3-turbo": 1110 };

/** Builds that run the encoder on an NPU and need a per-model encoder download. */
function needsEncoderCache(accel: string): boolean {
  return accel === "npu" || accel === "openvino";
}

let quickSetupRunning = false;

interface OnboardStep {
  key: string;
  label: string;
  sizeMb: number;
  done: boolean;
}

/**
 * First run on a PC without an NVIDIA / Radeon GPU (v0.14.3): instead of
 * whisper on the CPU (5.5 s per sentence), the setup card installs the
 * engine the comparison chart recommends — Parakeet for Japanese, else
 * Qwen3-ASR 0.6B — and switches to it. Only while nothing of whisper is
 * installed and no custom model path is set.
 */
function onboardRedirect(s: SetupStatus): EngineChoice | null {
  if (!settings || settings.stt.engine !== "local") return null;
  if (s.server_installed || s.model_installed || settings.stt.local.model_path.trim() !== "") return null;
  if (s.effective_accel !== "cpu") return null;
  const reco = recommendedChoice();
  if (!reco || reco.engine === "local") return null;
  // already fully installed: the user picked whisper on purpose
  const ready =
    reco.engine === "qwen"
      ? s.qwen.server_installed && !!s.qwen.models.find((m) => m.id === reco.qwenModel)?.installed
      : isSpeechEngine(reco.engine)
        ? s.speech.server_installed && !!s.speech.models.find((m) => m.id === reco.engine)?.installed
        : s.crisp.server_installed && !!s.crisp.models.find((m) => m.id === reco.engine)?.installed;
  return ready ? null : reco;
}

/** Steps of the one-click setup for the current machine, or null if the local engine is not in use. */
function onboardSteps(s: SetupStatus): OnboardStep[] | null {
  const redirect = onboardRedirect(s);
  const engine = redirect ? redirect.engine : settings?.stt.engine;
  if (!settings || !engine) return null;
  return stepsFor(s, engine, redirect?.qwenModel);
}

/**
 * What one engine (and, for qwen, model) needs on this machine: the steps
 * `quick_setup` runs for it, each done or not (v0.20: also the model list's
 * state column). Null for the cloud engine.
 */
function stepsFor(s: SetupStatus, engine: string, qwenModel?: string): OnboardStep[] | null {
  if (settings && engine === "qwen") {
    const id = qwenModel ?? settings.stt.qwen.model;
    return [
      {
        key: downloadKey("qwen-server", "llama-server"),
        label: t("onboard.stepServer", "llama.cpp"),
        sizeMb: LLAMA_SERVER_MB,
        done: s.qwen.server_installed,
      },
      {
        key: downloadKey("qwen-model", id),
        label: t("onboard.stepModel", qwenModelLabel(id)),
        sizeMb: s.qwen.models.find((m) => m.id === id)?.size_mb ?? 0,
        done: !!s.qwen.models.find((m) => m.id === id)?.installed,
      },
    ];
  }
  if (settings && engine && isCrispEngine(engine)) {
    const id = engine;
    const m = s.crisp.models.find((x) => x.id === id);
    return [
      {
        key: downloadKey("crisp-server", "crispasr"),
        label: t("onboard.stepServer", "CrispASR"),
        sizeMb: CRISP_SERVER_MB,
        done: s.crisp.server_installed,
      },
      {
        key: downloadKey("crisp-model", id),
        label: t("onboard.stepModel", crispModelLabel(id)),
        sizeMb: m?.size_mb ?? 0,
        done: !!m?.installed,
      },
    ];
  }
  if (settings && engine && isSpeechEngine(engine)) {
    const m = s.speech.models.find((x) => x.id === engine);
    return [
      {
        key: downloadKey("speech-server", "speechcpp"),
        label: t("onboard.stepServer", "speech.cpp"),
        sizeMb: SPEECH_SERVER_MB,
        done: s.speech.server_installed,
      },
      {
        key: downloadKey("speech-model", engine),
        label: t("onboard.stepModel", speechModelLabel(engine)),
        sizeMb: m?.size_mb ?? 0,
        done: !!m?.installed,
      },
    ];
  }
  if (!settings || engine !== "local") return null;
  const accel = s.effective_accel;
  const customServer = settings.stt.local.server_path.trim() !== "";
  const model = s.recommended_model;
  const steps: OnboardStep[] = [
    {
      key: downloadKey("server", "whisper-server"),
      label: t("onboard.stepServer", ACCEL_SHORT[accel] ?? "CPU"),
      sizeMb: SERVER_BUILD_MB[accel] ?? 8,
      done: s.server_installed && (customServer || buildSatisfies(s.server_backend || "cpu", accel)),
    },
    {
      key: downloadKey("model", model),
      label: t("onboard.stepModel", model),
      sizeMb: s.models.find((m) => m.name === model)?.size_mb ?? 0,
      done: s.model_installed,
    },
  ];
  if (needsEncoderCache(accel)) {
    steps.push({
      key: downloadKey("npu", "npu-encoder"),
      label: t("onboard.stepNpu"),
      sizeMb: (accel === "openvino" ? OV_ENCODER_MB : NPU_ENCODER_MB)[model] ?? 0,
      done: s.npu_cache_ready,
    });
  }
  return steps;
}

/** Show the setup card instead of the "ready" hero until the local engine can run. */
function renderOnboard(): void {
  const card = $("home-setup");
  const hero = $("home-hero");
  const s = setupStatus;
  const steps = s ? onboardSteps(s) : null;
  const pending = steps?.filter((st) => !st.done) ?? [];
  const show = !!s && !!steps && pending.length > 0;
  card.hidden = !show;
  hero.hidden = show;
  if (!show || !s || !steps) return;

  const found = foundHardware(s.hw);
  $("onboard-detected").textContent = t("onboard.detected", found, accelDevice(s.effective_accel));

  const list = $("onboard-steps");
  list.textContent = "";
  for (const st of steps) {
    const li = el("li", `onboard-step${st.done ? " is-done" : ""}`);
    li.appendChild(el("span", "onboard-mark", st.done ? "✓" : "○"));
    const body = el("div", "onboard-body");
    const line = el("div", "onboard-line");
    line.appendChild(el("span", "onboard-label", st.label));
    if (st.sizeMb > 0) line.appendChild(el("span", "onboard-size", formatBytes(st.sizeMb * 1024 * 1024)));
    body.appendChild(line);
    if (!st.done) body.appendChild(buildProgressEl(st.key));
    li.appendChild(body);
    list.appendChild(li);
  }

  const totalMb = pending.reduce((sum, st) => sum + st.sizeMb, 0);
  const btn = $("btn-quick-setup") as HTMLButtonElement;
  btn.disabled = quickSetupRunning;
  btn.textContent = quickSetupRunning
    ? t("onboard.running")
    : t("onboard.start", formatBytes(totalMb * 1024 * 1024));
}

async function runQuickSetup(): Promise<void> {
  if (quickSetupRunning) return;
  quickSetupRunning = true;
  renderOnboard();
  try {
    const redirect = setupStatus ? onboardRedirect(setupStatus) : null;
    if (redirect && settings) {
      settings.stt.engine = redirect.engine;
      if (redirect.qwenModel) settings.stt.qwen.model = redirect.qwenModel;
      await persistSettings();
      renderSttSection();
    }
    await invoke("quick_setup");
    toast(t("onboard.done", settings ? displayHotkey(settings.hotkey) : ""));
  } catch (e: unknown) {
    // Every download error was already toasted by its download-progress
    // event; only the "still not ready" result comes from quick_setup itself.
    if (String(e).startsWith("ERR_SETUP_REQUIRED")) {
      toast(t("onboard.failed", errText(e)), true);
    }
  } finally {
    quickSetupRunning = false;
    await refreshSetupStatus();
  }
}

function wireOnboard(): void {
  $("btn-quick-setup").addEventListener("click", () => void runQuickSetup());
  $("btn-home-context").addEventListener("click", () => showSection("general"));
  $("btn-onboard-cloud").addEventListener("click", async () => {
    if (!settings) return;
    settings.stt.engine = "cloud";
    try {
      await persistSettings();
    } catch (e: unknown) {
      toast(errText(e), true);
    }
    renderSttSection();
    renderOnboard();
    showSection("stt");
  });
}

// ---------------------------------------------------------------------------
// home: status card — what is installed / configured (v0.9.2)
// ---------------------------------------------------------------------------

/** Mirror of `llm::is_configured`: a key, or an OpenAI-compatible server on localhost. */
function providerReady(p: LlmProvider): boolean {
  if (p.api_key.trim() !== "") return true;
  if (p.kind === "anthropic") return false;
  try {
    const host = new URL(p.base_url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return ["localhost", "127.0.0.1", "0.0.0.0", "::1"].includes(host);
  } catch {
    return false;
  }
}

type StatusLevel = "ok" | "warn" | "missing";

function statusRow(level: StatusLevel, label: string, value: string, section: string): HTMLElement {
  const row = el("div", `sys-row is-${level}`);
  row.appendChild(el("span", "sys-mark", level === "ok" ? "✓" : level === "warn" ? "!" : "✕"));
  row.appendChild(el("span", "sys-label", label));
  row.appendChild(el("span", "sys-value", value));
  const link = el("button", "btn btn-ghost btn-sm sys-change", t("sys.change")) as HTMLButtonElement;
  link.type = "button";
  link.addEventListener("click", () => showSection(section));
  row.appendChild(link);
  return row;
}

/** Model name from a resolved model path (`…/ggml-large-v3-turbo.bin` -> `large-v3-turbo`). */
function modelNameFromPath(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.replace(/^ggml-/, "").replace(/\.bin$/, "");
}

function renderHomeStatus(): void {
  const card = $("home-status");
  const heading = $("home-status-heading");
  const s = setupStatus;
  // While the setup card is up it already lists what is missing.
  const hidden = !settings || !s || !$("home-setup").hidden;
  card.hidden = hidden;
  heading.hidden = hidden;
  if (hidden || !settings || !s) return;

  card.textContent = "";
  if (s.last_save_error) {
    // Settings are not reaching disk: everything below would be lost at exit.
    card.appendChild(statusRow("missing", t("sys.save"), t("sys.saveFailed", s.last_save_error), "stt"));
  }
  if (settings.stt.engine === "local") {
    const backend = s.server_backend || "cpu";
    const build = t("sys.build", ACCEL_SHORT[backend] ?? "CPU");
    card.appendChild(
      s.server_installed
        ? statusRow("ok", t("sys.engine"), `${build} · ${t(s.server_running ? "sys.running" : "sys.idle")}`, "stt")
        : statusRow("missing", t("sys.engine"), t("sys.notInstalled"), "stt"),
    );
    card.appendChild(
      s.model_installed
        ? statusRow("ok", t("sys.model"), modelNameFromPath(s.model_path), "stt")
        : statusRow("missing", t("sys.model"), t("sys.notInstalled"), "stt"),
    );
    const found = foundHardware(s.hw);
    const mismatch = s.server_installed && !buildSatisfies(backend, s.effective_accel);
    card.appendChild(
      statusRow(
        mismatch ? "warn" : "ok",
        t("sys.device"),
        `${found} → ${accelDevice(s.effective_accel)}`,
        "stt",
      ),
    );
    if (needsEncoderCache(s.effective_accel)) {
      card.appendChild(
        statusRow(
          s.npu_cache_ready ? "ok" : "missing",
          t("sys.npu"),
          t(s.npu_cache_ready ? "common.installed" : "sys.notInstalled"),
          "stt",
        ),
      );
    }
  } else if (settings.stt.engine === "qwen") {
    const q = s.qwen;
    const device = q.effective_accel === "gpu" ? "GPU (Vulkan)" : "CPU";
    card.appendChild(
      q.server_installed
        ? statusRow("ok", t("sys.engine"), `llama.cpp · ${device} · ${t(q.server_running ? "sys.running" : "sys.idle")}`, "stt")
        : statusRow("missing", t("sys.engine"), t("sys.notInstalled"), "stt"),
    );
    card.appendChild(
      q.model_installed
        ? statusRow("ok", t("sys.model"), qwenModelLabel(settings.stt.qwen.model), "stt")
        : statusRow("missing", t("sys.model"), t("sys.notInstalled"), "stt"),
    );
  } else if (isCrispEngine(settings.stt.engine)) {
    const c = s.crisp;
    const engine = settings.stt.engine;
    const device = c.effective_accel === "gpu" ? "GPU (Vulkan)" : "CPU";
    card.appendChild(
      c.server_installed
        ? statusRow("ok", t("sys.engine"), `CrispASR · ${device} · ${t(c.server_running ? "sys.running" : "sys.idle")}`, "stt")
        : statusRow("missing", t("sys.engine"), t("sys.notInstalled"), "stt"),
    );
    card.appendChild(
      c.models.find((m) => m.id === engine)?.installed
        ? statusRow("ok", t("sys.model"), crispModelLabel(engine), "stt")
        : statusRow("missing", t("sys.model"), t("sys.notInstalled"), "stt"),
    );
  } else if (isSpeechEngine(settings.stt.engine)) {
    const c = s.speech;
    const engine = settings.stt.engine;
    const device = c.effective_accel === "gpu" ? "GPU (Vulkan)" : "CPU";
    card.appendChild(
      c.server_installed
        ? statusRow("ok", t("sys.engine"), `speech.cpp · ${device} · ${t(c.server_running ? "sys.running" : "sys.idle")}`, "stt")
        : statusRow("missing", t("sys.engine"), t("sys.notInstalled"), "stt"),
    );
    card.appendChild(
      c.models.find((m) => m.id === engine)?.installed
        ? statusRow("ok", t("sys.model"), speechModelLabel(engine), "stt")
        : statusRow("missing", t("sys.model"), t("sys.notInstalled"), "stt"),
    );
  } else {
    const cloud = settings.stt.cloud;
    let host = cloud.base_url;
    try {
      host = new URL(cloud.base_url).host;
    } catch {
      /* keep the raw value */
    }
    const hasKey = cloud.api_key.trim() !== "";
    card.appendChild(
      statusRow(
        hasKey ? "ok" : "missing",
        t("sys.cloud"),
        hasKey ? t("sys.cloudReady", `${host} / ${cloud.model}`) : t("sys.cloudKeyMissing"),
        "stt",
      ),
    );
  }

  const lang = STT_LANGS.find((l) => l.code === settings?.language);
  card.appendChild(
    lang
      ? statusRow("ok", t("sys.language"), lang.label, "stt")
      : statusRow("warn", t("sys.language"), t("sys.langAuto"), "stt"),
  );

  const mode = activeMode();
  const provider = settings.llm.providers.find((p) => p.id === settings?.llm.active_provider_id);
  if (!mode) {
    card.appendChild(statusRow("ok", t("sys.llm"), t("sys.llmOff", t("modes.none")), "llm"));
  } else if (provider && providerReady(provider)) {
    card.appendChild(statusRow("ok", t("sys.llm"), `${provider.name} (${provider.model})`, "llm"));
  } else {
    card.appendChild(statusRow("warn", t("sys.llm"), t("sys.llmNoKey", provider?.name ?? "—"), "llm"));
  }
}

// ---------------------------------------------------------------------------
// stt section
// ---------------------------------------------------------------------------

/**
 * Engine comparison (SPEC v0.14.2). Measured on the v0.14 benchmark: 8
 * synthetic Japanese sentences of about 4 s; character error rate and
 * seconds per sentence on a Ryzen 7 9800X3D with 8 threads. On a GPU every
 * engine takes 0.1–0.15 s, so only the CPU time is charted.
 */
interface EngineChoice {
  engine: SttEngine;
  /** Qwen rows also pick the model. */
  qwenModel?: string;
  name: string;
  /** i18n key: the kind of PC the engine suits */
  fit: string;
  err: number; // %
  cpu: number; // s per sentence
  mb: number; // download size (model + runtime)
  /** v0.24: day the model itself was first published by its maker (not the GGUF conversion); "YYYY-MM" if the day is unknown. */
  released: string;
  /** v0.18: not on the app's benchmark yet; err/cpu estimated from upstream's figures (shown with ≈). */
  est?: boolean;
  /** v0.20: Japanese-only models, for the list filter. */
  jaOnly?: boolean;
}

const ENGINE_CHOICES: EngineChoice[] = [
  { engine: "local", name: "whisper.cpp · large-v3-turbo", fit: "stt.fitWhisper", err: 0.5, cpu: 5.5, mb: 1645, released: "2024-10-01" },
  { engine: "qwen", qwenModel: "1.7b", name: "Qwen3-ASR 1.7B", fit: "stt.fitQwen17", err: 1.5, cpu: 1.36, mb: 2434, released: "2026-01-29" },
  { engine: "parakeet", name: "Parakeet TDT-CTC 0.6B ja", fit: "stt.fitParakeet", err: 2.0, cpu: 0.32, mb: 678, released: "2024-05", jaOnly: true },
  { engine: "qwen", qwenModel: "0.6b", name: "Qwen3-ASR 0.6B", fit: "stt.fitQwen06", err: 4.5, cpu: 0.54, mb: 1002, released: "2026-01-29" },
  // speech.cpp (v0.18), estimated: upstream measures Haas 4.4% vs Parakeet
  // 5.0% CER on FLEURS ja, ReazonSpeech 12.0% vs Parakeet 7.9% on Common
  // Voice ja, and on a GPU 1.7x / 2x Parakeet's latency.
  // Haas-ja v1.5 (v0.22), estimated from upstream: FLEURS ja CER 5.2% vs
  // v1.0's 6.1%, same speed (speech.cpp v0.20.0's table).
  { engine: "haas15", name: "Haas-ja v1.5 (speech.cpp)", fit: "stt.fitHaas15", err: 1.5, cpu: 0.5, mb: 686, released: "2026-12-18", est: true, jaOnly: true },
  // chibi-asr-v2 (v0.25), estimated from upstream's asr-ja-bench v2.0: CER
  // 6.95% strict vs Haas-ja v1.5 5.11% and Parakeet 7.15%; 25M parameters,
  // CPU RTFx 75–84 on an Apple M5 (about 0.05 s for a 4 s sentence).
  { engine: "chibi", name: "chibi-asr-v2 25M (speech.cpp)", fit: "stt.fitChibi", err: 2.0, cpu: 0.1, mb: 62, released: "2026-12-31", est: true, jaOnly: true },
  { engine: "haas", name: "Haas-ja v1.0 (speech.cpp)", fit: "stt.fitHaas", err: 1.8, cpu: 0.5, mb: 659, released: "2026-10-30", est: true, jaOnly: true },
  { engine: "reazon", name: "ReazonSpeech v2 (speech.cpp)", fit: "stt.fitReazon", err: 4.5, cpu: 0.6, mb: 664, released: "2024-02-14", est: true, jaOnly: true },
  // Cohere Transcribe 2 (v0.19): measured with Parakeet on a second 8-sentence
  // set (CER 3.0% vs 2.4%; CPU 0.15 / 0.48 s vs 0.33 s) and scaled to
  // Parakeet's row here.
  { engine: "cohere-nano", name: "Cohere Transcribe 2 Nano 0.45B", fit: "stt.fitCohereNano", err: 2.5, cpu: 0.15, mb: 539, released: "2026-12-07", est: true },
  { engine: "cohere", name: "Cohere Transcribe 2 2B", fit: "stt.fitCohere", err: 2.5, cpu: 0.47, mb: 2349, released: "2026-12-07", est: true },
  { engine: "qwen", qwenModel: "nemotron", name: "Nemotron 3.5 Transcribe 30B", fit: "stt.fitNemotron", err: 0.0, cpu: 2.02, mb: 19306, released: "2026-10-28" },
];

type EngineSort = "accuracy" | "speed" | "size" | "date";
let engineSort: EngineSort = "accuracy";

/** Detected GPUs and NPUs, for the "detected" lines. */
function foundHardware(hw: SetupStatus["hw"]): string {
  const found = hw.gpus.length ? [...hw.gpus] : [t("stt.noGpu")];
  if (hw.npu) found.push(t("stt.npuFound"));
  if (hw.intel_npu) found.push(t("stt.intelNpuFound"));
  return found.join(" / ");
}

/** "GPU (CUDA)", "NPU (Intel)", "CPU" … for a resolved whisper accelerator. */
function accelDevice(accel: string): string {
  const names: Record<string, string> = {
    cuda: "GPU (CUDA)",
    vulkan: "GPU (Vulkan)",
    npu: "NPU (AMD)",
    openvino: "NPU (Intel)",
  };
  return names[accel] ?? "CPU";
}

/** v0.23: the device a row runs on here, with the current device settings. */
function choiceDevice(c: EngineChoice): string {
  const s = setupStatus;
  if (!s || !settings) return "";
  if (c.engine === "local") return accelDevice(s.effective_accel);
  let gpu: boolean;
  if (isCrispEngine(c.engine)) gpu = s.crisp.effective_accel === "gpu";
  else if (isSpeechEngine(c.engine)) gpu = s.speech.effective_accel === "gpu";
  else {
    // effective_accel is for the selected Qwen model; mirror
    // qwen::effective_accel for the other rows
    const id = choiceModel(c) ?? "";
    const accel = settings.stt.qwen.accel || "auto";
    if (id === settings.stt.qwen.model) gpu = s.qwen.effective_accel === "gpu";
    else if (accel !== "auto") gpu = accel === "gpu";
    else gpu = (s.hw.nvidia || s.hw.amd_gpu) && (!isNemotron(id) || (id === "nemotron" && s.hw.vram_mb >= 23 * 1024));
  }
  return gpu ? "GPU (Vulkan)" : "CPU";
}

/** Small "GPU" / "NPU" / "CPU" tag of a row or card. */
function deviceTag(c: EngineChoice): HTMLElement | null {
  const device = choiceDevice(c);
  if (!device || !choiceAvailable(c)) return null;
  const kind = device.slice(0, 3);
  const tag = el("span", `device-tag device-${kind.toLowerCase()}`, kind);
  tag.title = t("stt.runsOn", device);
  return tag;
}

/** Whisper runs on a GPU or an NPU on this PC when the device is "auto". */
function whisperAccelerated(s: SetupStatus): boolean {
  return s.auto_accel !== "cpu";
}

/**
 * The row recommended for this PC: whisper with an NVIDIA / Radeon GPU or,
 * failing that, an NPU (v0.23); on a CPU-only PC, Parakeet for Japanese (or
 * auto) and Qwen 0.6B otherwise.
 */
function recommendedChoice(): EngineChoice | null {
  const hw = setupStatus?.hw;
  if (!hw || !settings) return null;
  if (setupStatus && whisperAccelerated(setupStatus)) return ENGINE_CHOICES[0];
  const ja = settings.language === "ja" || settings.language === "auto" || settings.language === "";
  // no CrispASR build for Windows arm64
  const parakeet = ja && !!setupStatus?.crisp.available;
  return ENGINE_CHOICES.find((c) => (parakeet ? c.engine === "parakeet" : c.qwenModel === "0.6b")) ?? null;
}

function isChoiceActive(c: EngineChoice): boolean {
  if (!settings || settings.stt.engine !== c.engine) return false;
  if (!c.qwenModel) return true;
  // the Nemotron row stands for all its sizes (picked in the model card)
  if (c.qwenModel === "nemotron") return isNemotron(settings.stt.qwen.model);
  return settings.stt.qwen.model === c.qwenModel;
}

function bar(value: number, max: number, label: string): HTMLElement {
  const wrap = el("span", "engine-bar");
  const track = el("span", "engine-bar-track");
  const fill = el("span", "engine-bar-fill");
  fill.style.width = `${Math.max(3, (value / max) * 100)}%`;
  track.appendChild(fill);
  wrap.appendChild(track);
  wrap.appendChild(el("span", "engine-bar-val", label));
  return wrap;
}

/** v0.20: the model list's filter. */
type EngineFilter = "all" | "ja" | "multi" | "have";
let engineFilter: EngineFilter = "all";

/** The qwen model a row stands for: the Nemotron row keeps the size already picked. */
function choiceModel(c: EngineChoice): string | undefined {
  if (!c.qwenModel) return undefined;
  if (c.qwenModel === "nemotron" && settings && isNemotron(settings.stt.qwen.model)) return settings.stt.qwen.model;
  return c.qwenModel;
}

function choiceKey(c: EngineChoice | null): string {
  return c ? `${c.engine}:${c.qwenModel ?? ""}` : "cloud:";
}

/** Downloads still needed for a row (empty: ready to use). Null for the cloud row. */
function choicePending(c: EngineChoice): OnboardStep[] {
  if (!setupStatus) return [];
  return (stepsFor(setupStatus, c.engine, choiceModel(c)) ?? []).filter((st) => !st.done);
}

function cloudConfigured(): boolean {
  return !!settings && settings.stt.cloud.base_url.trim() !== "" && settings.stt.cloud.api_key.trim() !== "";
}

/** Engines with no build for this platform (CrispASR / speech.cpp on Windows arm64). */
function choiceAvailable(c: EngineChoice): boolean {
  if (!setupStatus) return true;
  if (isCrispEngine(c.engine)) return setupStatus.crisp.available;
  if (isSpeechEngine(c.engine)) return setupStatus.speech.available;
  return true;
}

/**
 * v0.20: three picks for this PC — most accurate, fastest, and Japanese-only
 * (or multilingual when the recognition language is not Japanese).
 */
function recoChoices(): { tag: string; c: EngineChoice }[] {
  const s = setupStatus;
  if (!s || !settings) return [];
  const accelerated = whisperAccelerated(s);
  const find = (pred: (c: EngineChoice) => boolean) => ENGINE_CHOICES.find(pred);
  const ja = settings.language === "ja" || settings.language === "auto" || settings.language === "";
  const out: { tag: string; c: EngineChoice | undefined }[] = [
    { tag: "stt.recoAccuracy", c: accelerated ? find((c) => c.engine === "local") : find((c) => c.qwenModel === "1.7b") },
    {
      tag: "stt.recoSpeed",
      c: s.crisp.available ? find((c) => c.engine === "cohere-nano") : find((c) => c.qwenModel === "0.6b"),
    },
    ja
      ? {
          tag: "stt.recoJa",
          c: s.crisp.available
            ? find((c) => c.engine === "parakeet")
            : s.speech.available
              ? find((c) => c.engine === "haas15")
              : undefined,
        }
      : { tag: "stt.recoMulti", c: s.crisp.available ? find((c) => c.engine === "cohere") : find((c) => c.qwenModel === "1.7b") },
  ];
  return out.filter((x): x is { tag: string; c: EngineChoice } => !!x.c);
}

function renderRecoCards(): void {
  const host = $("reco-cards");
  host.textContent = "";
  const recos = recoChoices();
  $("reco-heading").hidden = recos.length === 0;
  const hw = setupStatus?.hw;
  $("reco-detected").textContent = hw ? t("stt.recoDetected", foundHardware(hw)) : "";
  for (const { tag, c } of recos) {
    const card = el("button", "reco-card") as HTMLButtonElement;
    card.type = "button";
    const active = isChoiceActive(c);
    card.classList.toggle("is-active", active);
    card.appendChild(el("span", "reco-tag", t(tag)));
    card.appendChild(el("span", "reco-name", c.name));
    card.appendChild(el("span", "reco-why", t(c.fit)));
    card.appendChild(el("span", "reco-device", t("stt.runsOn", choiceDevice(c))));
    const pending = choicePending(c);
    const sizeMb = pending.reduce((n, st) => n + st.sizeMb, 0);
    card.appendChild(
      el(
        "span",
        "reco-state",
        active && !pending.length
          ? `● ${t("stt.inUse")}`
          : pending.length
            ? t("stt.getAndUse", formatBytes(sizeMb * 1024 * 1024))
            : t("stt.use"),
      ),
    );
    card.disabled = quickSetupRunning || (active && !pending.length);
    card.addEventListener("click", () => void useChoice(c));
    host.appendChild(card);
  }
}

/** The state column: in use / download progress / a "use" button. */
function rowState(c: EngineChoice | null, active: boolean): HTMLElement {
  const cell = el("span", "engine-state");
  if (!c) {
    if (active) cell.appendChild(el("span", "state-active", `● ${t("stt.inUse")}`));
    else cell.appendChild(actButton(null, t("stt.use")));
    return cell;
  }
  if (!choiceAvailable(c)) {
    cell.appendChild(el("span", "state-na", t("stt.unavailable")));
    return cell;
  }
  const pending = choicePending(c);
  const loading = pending.filter((st) => activeDownloads.has(st.key));
  if (loading.length) {
    const prog = el("span", "row-progress");
    prog.dataset.keys = pending.map((st) => st.key).join(" ");
    const track = el("span", "row-progress-track");
    track.appendChild(el("span", "row-progress-fill"));
    prog.appendChild(track);
    prog.appendChild(el("span", "row-progress-val"));
    cell.appendChild(prog);
    updateRowProgressEl(prog);
    return cell;
  }
  const sizeMb = pending.reduce((n, st) => n + st.sizeMb, 0);
  if (active && !pending.length) {
    cell.appendChild(el("span", "state-active", `● ${t("stt.inUse")}`));
  } else if (active) {
    const b = actButton(c, t("stt.finishSetupShort"), true);
    b.title = t("stt.finishSetup", formatBytes(sizeMb * 1024 * 1024));
    cell.appendChild(b);
  } else if (pending.length) {
    // the size column shows the full download; the button only says what it does
    const b = actButton(c, t("stt.getAndUseShort"));
    b.title = t("stt.getAndUse", formatBytes(sizeMb * 1024 * 1024));
    cell.appendChild(b);
  } else {
    cell.appendChild(actButton(c, t("stt.use"), true));
  }
  return cell;
}

function actButton(c: EngineChoice | null, label: string, primary = false): HTMLButtonElement {
  const b = el("button", `btn btn-sm engine-act${primary ? " btn-primary" : ""}`, label) as HTMLButtonElement;
  b.type = "button";
  b.disabled = quickSetupRunning;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    void useChoice(c);
  });
  return b;
}

/** A row's progress: every pending download of the row summed. */
function updateRowProgressEl(prog: HTMLElement): void {
  let done = 0;
  let total = 0;
  for (const k of (prog.dataset.keys ?? "").split(" ")) {
    const p = activeDownloads.get(k);
    if (!p) continue;
    done += p.downloaded;
    total += p.total;
  }
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  const fill = prog.querySelector<HTMLElement>(".row-progress-fill");
  if (fill) fill.style.width = `${pct.toFixed(1)}%`;
  const val = prog.querySelector<HTMLElement>(".row-progress-val");
  if (val) val.textContent = total > 0 ? `${pct.toFixed(0)}%` : "…";
}

/** A download event: update the rows in place, or redraw them when a row's first download starts. */
function onRowDownloadProgress(key: string): void {
  const progs = [...document.querySelectorAll<HTMLElement>("#engine-rows .row-progress")];
  const shown = progs.some((p) => (p.dataset.keys ?? "").split(" ").includes(key));
  const owner = [...document.querySelectorAll<HTMLElement>("#engine-rows .engine-row")].some((r) =>
    (r.dataset.pendingKeys ?? "").split(" ").includes(key),
  );
  if (!shown && owner) {
    renderEngineCompare();
    return;
  }
  for (const p of progs) updateRowProgressEl(p);
}

/**
 * v0.20: "use" a row — select it, and when it is not ready, run the same
 * one-click setup as the home card (runtime + model in one go).
 */
async function useChoice(c: EngineChoice | null): Promise<void> {
  if (!settings || quickSetupRunning) return;
  if (!c) {
    settings.stt.engine = "cloud";
    engineSettingsOpen = true;
  } else {
    settings.stt.engine = c.engine;
    const m = choiceModel(c);
    if (m) settings.stt.qwen.model = m;
  }
  try {
    await persistSettings();
  } catch (e: unknown) {
    toast(t("err.saveFailed", errText(e)), true);
    return;
  }
  renderSttSection();
  if (!c) return;
  if (!choicePending(c).length) {
    toast(t("stt.switched", c.name));
    void refreshSetupStatus();
    return;
  }
  quickSetupRunning = true;
  renderEngineCompare();
  renderOnboard();
  try {
    await invoke("quick_setup");
    toast(t("stt.readyNow", c.name));
  } catch (e: unknown) {
    // download errors were toasted by their progress events
    if (String(e).startsWith("ERR_SETUP_REQUIRED")) toast(t("onboard.failed", errText(e)), true);
  } finally {
    quickSetupRunning = false;
    await refreshSetupStatus();
  }
}

function renderEngineCompare(): void {
  if (!settings) return;
  for (const b of document.querySelectorAll<HTMLButtonElement>("#engine-sort-seg button")) {
    b.classList.toggle("is-active", b.dataset.sort === engineSort);
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("#engine-filter-seg button")) {
    b.classList.toggle("is-active", b.dataset.filter === engineFilter);
  }
  // the column the rows are ordered by
  for (const h of document.querySelectorAll<HTMLElement>(".engine-head [data-col]")) {
    h.classList.toggle("is-sorted", h.dataset.col === engineSort);
  }
  const key: Record<EngineSort, (c: EngineChoice) => number> = {
    accuracy: (c) => c.err,
    speed: (c) => c.cpu,
    size: (c) => c.mb,
    date: (c) => -Date.parse(c.released), // newest first
  };
  const keep = (c: EngineChoice): boolean =>
    engineFilter === "all" ||
    (engineFilter === "ja" && !!c.jaOnly) ||
    (engineFilter === "multi" && !c.jaOnly) ||
    (engineFilter === "have" && choiceAvailable(c) && choicePending(c).length === 0);
  const rows = ENGINE_CHOICES.filter(keep).sort((x, y) => key[engineSort](x) - key[engineSort](y));
  const maxErr = Math.max(...ENGINE_CHOICES.map((c) => c.err));
  const maxCpu = Math.max(...ENGINE_CHOICES.map((c) => c.cpu));
  const reco = recommendedChoice();
  const host = $("engine-rows");
  parkEnginePanels();
  host.textContent = "";
  const row = (c: EngineChoice | null): HTMLElement => {
    const active = c ? isChoiceActive(c) : settings?.stt.engine === "cloud";
    const r = el("div", "engine-row");
    r.tabIndex = 0;
    r.setAttribute("role", "radio");
    r.setAttribute("aria-checked", String(active));
    r.dataset.engine = c ? c.engine : "cloud";
    if (c?.qwenModel) r.dataset.qwenModel = c.qwenModel;
    if (c) r.dataset.pendingKeys = choicePending(c).map((st) => st.key).join(" ");
    r.classList.toggle("is-active", active);
    r.appendChild(el("span", "engine-radio"));
    const name = el("span", "engine-name");
    const title = el("b", "", c ? c.name : t("stt.engineCloud"));
    const tag = c ? deviceTag(c) : null;
    if (tag) title.appendChild(tag);
    if (c && c === reco) title.appendChild(el("span", "engine-reco", t("stt.recommended")));
    name.appendChild(title);
    name.appendChild(el("span", "engine-fit", t(c ? c.fit : "stt.fitCloud")));
    r.appendChild(name);
    if (c) {
      const approx = c.est ? "≈" : "";
      r.appendChild(bar(c.err, maxErr, `${approx}${c.err.toFixed(1)}%`));
      r.appendChild(bar(c.cpu, maxCpu, approx + t("stt.seconds", c.cpu.toFixed(c.cpu < 1 ? 2 : 1))));
      r.appendChild(el("span", "engine-date", c.released.replace(/-/g, "/")));
      r.appendChild(el("span", "engine-size", formatBytes(c.mb * 1024 * 1024)));
    } else {
      r.appendChild(el("span", "engine-na", t("stt.engineMetaCloud")));
    }
    r.appendChild(rowState(c, active));
    return r;
  };
  for (const c of rows) host.appendChild(row(c));
  if (engineFilter === "all" || (engineFilter === "have" && cloudConfigured())) host.appendChild(row(null));
  if (!host.childElementCount) host.appendChild(el("div", "hint engine-empty", t("stt.filterEmpty")));
  placeEnginePanel();
  renderRecoCards();

  let note = t("stt.engineNote");
  const hw = setupStatus?.hw;
  if (hw && reco) {
    const found = foundHardware(hw);
    note = `${t("stt.recoThisPc", found, `${reco.name} (${choiceDevice(reco)})`)} ${note}`;
  }
  $("engine-note").textContent = note;
}

const ENGINE_PANEL_IDS = ["stt-local-panel", "stt-qwen-panel", "stt-crisp-panel", "stt-speech-panel", "stt-cloud-panel"];

/** Settings panel of an engine. */
function enginePanelId(engine: string): string {
  if (engine === "qwen") return "stt-qwen-panel";
  if (isCrispEngine(engine)) return "stt-crisp-panel";
  if (isSpeechEngine(engine)) return "stt-speech-panel";
  return engine === "cloud" ? "stt-cloud-panel" : "stt-local-panel";
}

/** Move every panel (and the test row) back out of the list before it is rebuilt. */
function parkEnginePanels(): void {
  const park = $("engine-panel-park");
  for (const id of ENGINE_PANEL_IDS) park.appendChild($(id));
  park.appendChild($("stt-test-row"));
}

/** v0.16.4: the selected engine's settings stay folded until asked for. */
let engineSettingsOpen = false;
let sttTestRunning = false;

/**
 * v0.16.2: the selected engine row carries its own settings (server, device,
 * model, advanced) right below it, so the engine and its model read as one
 * choice. v0.16.4: only the "Settings" toggle and the connection test show
 * there; the panel opens on the toggle, not on selecting the row.
 */
function placeEnginePanel(): void {
  if (!settings) return;
  const active = document.querySelector<HTMLElement>("#engine-rows .engine-row.is-active");
  if (!active) return;
  const detail = el("div", "engine-detail");
  const toggle = $("btn-engine-settings");
  toggle.textContent = `${engineSettingsOpen ? "▾" : "▸"} ${t("stt.engineSettings")}`;
  toggle.setAttribute("aria-expanded", String(engineSettingsOpen));
  detail.appendChild($("stt-test-row"));
  const panel = $(enginePanelId(settings.stt.engine));
  panel.hidden = !engineSettingsOpen;
  detail.appendChild(panel);
  active.after(detail);
}

function renderSttSection(): void {
  if (!settings) return;
  const engine = settings.stt.engine;
  $("stt-local-panel").hidden = engine !== "local";
  $("stt-qwen-panel").hidden = engine !== "qwen";
  $("stt-crisp-panel").hidden = !isCrispEngine(engine);
  $("stt-speech-panel").hidden = !isSpeechEngine(engine);
  $("stt-cloud-panel").hidden = engine !== "cloud";

  // v0.20: the list has a row per model; the qwen card stays for the Nemotron sizes only
  $("qwen-model-card").hidden = !isNemotron(settings.stt.qwen.model);
  input("in-qwen-port").value = String(settings.stt.qwen.server_port);
  input("in-qwen-threads").value = String(settings.stt.qwen.threads);
  ($("in-qwen-accel") as HTMLSelectElement).value = settings.stt.qwen.accel || "auto";
  renderQwenPanel();

  input("in-crisp-port").value = String(settings.stt.crisp.server_port);
  input("in-crisp-threads").value = String(settings.stt.crisp.threads);
  ($("in-crisp-accel") as HTMLSelectElement).value = settings.stt.crisp.accel || "auto";
  renderCrispPanel();

  input("in-speech-port").value = String(settings.stt.speech.server_port);
  input("in-speech-threads").value = String(settings.stt.speech.threads);
  ($("in-speech-accel") as HTMLSelectElement).value = settings.stt.speech.accel || "auto";
  renderSpeechPanel();

  input("in-local-port").value = String(settings.stt.local.server_port);
  input("in-local-threads").value = String(settings.stt.local.threads);
  input("in-local-model-path").value = settings.stt.local.model_path;
  input("in-local-server-path").value = settings.stt.local.server_path;

  input("in-cloud-base-url").value = settings.stt.cloud.base_url;
  input("in-cloud-api-key").value = settings.stt.cloud.api_key;
  input("in-cloud-model").value = settings.stt.cloud.model;

  renderSttModelList();
  // last: places the panel just made visible under the selected row
  renderEngineCompare();
}

// ---------------------------------------------------------------------------
// stt section: local Qwen3-ASR (llama-server) panel (v0.12)
// ---------------------------------------------------------------------------

/** Download size of the pinned llama.cpp Vulkan build (`qwen::LLAMA_TAG`). */
const LLAMA_SERVER_MB = 36;

/** "nemotron" (IQ4_NL) and its v0.17 smaller sizes "nemotron-iq3" / "nemotron-iq2". */
function isNemotron(id: string): boolean {
  return id === "nemotron" || id.startsWith("nemotron-");
}

const NEMOTRON_QUANT: Record<string, string> = {
  nemotron: "IQ4_NL",
  "nemotron-iq3": "IQ3_NL",
  "nemotron-iq2": "IQ2_NL",
};

function qwenModelLabel(id: string): string {
  if (isNemotron(id)) return `Nemotron 3.5 Transcribe 30B · ${NEMOTRON_QUANT[id] ?? id}`;
  return `Qwen3-ASR ${id.toUpperCase()}`;
}

function renderQwenPanel(): void {
  if (!settings) return;
  const q = setupStatus?.qwen;
  const badge = $("qwen-server-badge");
  const installBtn = $("btn-qwen-install-server") as HTMLButtonElement;
  badge.textContent = !q ? t("setup.checking") : q.server_installed ? t("common.installed") : t("common.notInstalled");
  badge.className = `badge${q?.server_installed ? " ok" : ""}`;
  $("qwen-server-path").textContent = q?.server_path || "—";
  installBtn.textContent = q?.server_installed ? t("setup.reinstall") : t("setup.install");
  installBtn.className = `btn btn-sm${q?.server_installed ? "" : " btn-primary"}`;
  installBtn.disabled = !q || activeDownloads.has(downloadKey("qwen-server", "llama-server"));
  if (setupStatus) {
    const s = setupStatus;
    const found = foundHardware(s.hw);
    const resolved = s.qwen.effective_accel === "gpu" ? "GPU (Vulkan)" : "CPU";
    const npuNote = s.hw.npu || s.hw.intel_npu ? ` ${t("stt.qwenNoNpu")}` : "";
    // say why a GPU PC still runs Nemotron on the CPU
    const model = settings.stt.qwen.model;
    const autoCpu =
      isNemotron(model) && s.qwen.effective_accel === "cpu" && (settings.stt.qwen.accel || "auto") === "auto";
    const vramNote = !autoCpu
      ? ""
      : model !== "nemotron"
        ? ` (${t("stt.nemotronNlCpuNote")})`
        : s.hw.vram_mb > 0
          ? ` (${t("stt.nemotronVramNote", Math.round(s.hw.vram_mb / 1024))})`
          : "";
    $("qwen-accel-hint").textContent = `${t("stt.accelDetected", found)} → ${resolved}${vramNote}${npuNote}`;
  }

  const host = $("qwen-model-list");
  host.textContent = "";
  if (!q) {
    host.appendChild(el("div", "hint", t("stt.loadingModels")));
    return;
  }
  // The engine list above already picks the Qwen model (one row per model),
  // so the card shows only the selected one: its size and download. The
  // Nemotron row has three sizes (v0.17), picked here.
  const selected = settings.stt.qwen.model;
  const pickable = isNemotron(selected);
  const shown = q.models.filter((x) => (pickable ? isNemotron(x.id) : x.id === selected));
  for (const m of shown) {
    const key = downloadKey("qwen-model", m.id);
    const wrap = el("div", "model-row-wrap");
    const row = el("div", "model-row");
    const opt = el("div", "model-option");
    if (pickable) {
      opt.classList.toggle("is-selected", m.id === selected);
      opt.appendChild(el("span", "radio"));
      opt.addEventListener("click", () => {
        if (!settings || settings.stt.qwen.model === m.id) return;
        settings.stt.qwen.model = m.id;
        scheduleSave();
        renderQwenPanel();
        void refreshSetupStatus();
      });
    } else {
      opt.classList.add("is-static");
      if (!m.installed) opt.classList.add("is-disabled");
    }
    // the Nemotron row above already names the model: just the size here
    opt.appendChild(el("span", "model-option-name", pickable ? (NEMOTRON_QUANT[m.id] ?? m.id) : qwenModelLabel(m.id)));
    if (pickable) opt.appendChild(el("span", "model-option-meta", t(`stt.quant.${m.id}`)));
    opt.appendChild(
      el("span", "model-option-meta", t(m.installed ? "stt.modelInstalledMeta" : "stt.modelNotInstalledMeta", m.size_mb)),
    );
    row.appendChild(opt);
    // verified model files are kept and skipped, so there is no re-download
    if (!m.installed) {
      const btn = el("button", "btn btn-sm btn-primary", t("setup.download")) as HTMLButtonElement;
      btn.type = "button";
      btn.disabled = activeDownloads.has(key);
      btn.addEventListener("click", () => void startQwenModelDownload(m.id));
      row.appendChild(btn);
    }
    wrap.appendChild(row);
    wrap.appendChild(buildProgressEl(key));
    host.appendChild(wrap);
  }
  if (pickable && shown.length > 1) host.appendChild(el("div", "hint", t("stt.nemotronSizesHint")));
}

async function startQwenServerDownload(): Promise<void> {
  const key = downloadKey("qwen-server", "llama-server");
  activeDownloads.set(key, { kind: "qwen-server", name: "llama-server", downloaded: 0, total: 0, done: false });
  const wrap = $("qwen-server-progress");
  wrap.dataset.downloadKey = key;
  wrap.hidden = false;
  wrap.classList.add("indeterminate");
  ($("btn-qwen-install-server") as HTMLButtonElement).disabled = true;
  try {
    await invoke("qwen_download_server");
  } catch (e: unknown) {
    // If the key is gone, a download-progress error event already toasted it.
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    wrap.hidden = true;
    ($("btn-qwen-install-server") as HTMLButtonElement).disabled = false;
    if (stillPending) toast(t("setup.serverInstallFailed", errText(e)), true);
  }
}

async function startQwenModelDownload(id: string): Promise<void> {
  const key = downloadKey("qwen-model", id);
  activeDownloads.set(key, { kind: "qwen-model", name: id, downloaded: 0, total: 0, done: false });
  renderQwenPanel();
  try {
    await invoke("qwen_download_model", { model: id });
  } catch (e: unknown) {
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    renderQwenPanel();
    if (stillPending) toast(t("setup.modelDownloadFailed", qwenModelLabel(id), errText(e)), true);
  }
}

function wireQwenPanel(): void {
  $("btn-qwen-install-server").addEventListener("click", () => void startQwenServerDownload());
  $("in-qwen-accel").addEventListener("change", async () => {
    if (!settings) return;
    settings.stt.qwen.accel = ($("in-qwen-accel") as HTMLSelectElement).value;
    try {
      await persistSettings();
    } catch (e: unknown) {
      toast(errText(e), true);
    }
    await refreshSetupStatus();
  });
  input("in-qwen-port").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-qwen-port").value, 10);
    if (Number.isFinite(v) && v > 0 && v < 65536) {
      settings.stt.qwen.server_port = v;
      scheduleSave();
    }
  });
  input("in-qwen-threads").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-qwen-threads").value, 10);
    if (Number.isFinite(v) && v > 0) {
      settings.stt.qwen.threads = v;
      scheduleSave();
    }
  });
}

// ---------------------------------------------------------------------------
// stt section: local CrispASR panel — Parakeet JA / Cohere Transcribe 2 / 2 Nano (v0.14, v0.19)
// ---------------------------------------------------------------------------

/** Download size of the pinned CrispASR Vulkan build (`crisp::CRISP_TAG`). */
const CRISP_SERVER_MB = 35;

function isCrispEngine(engine: string): engine is "parakeet" | "cohere" | "cohere-nano" {
  return engine === "parakeet" || engine === "cohere" || engine === "cohere-nano";
}

function crispModelLabel(id: string): string {
  if (id === "cohere") return "Cohere Transcribe 2 (2B)";
  if (id === "cohere-nano") return "Cohere Transcribe 2 Nano (0.45B)";
  return "Parakeet TDT-CTC 0.6B ja";
}

function renderCrispPanel(): void {
  if (!settings) return;
  const engine = settings.stt.engine;
  const c = setupStatus?.crisp;
  const badge = $("crisp-server-badge");
  const installBtn = $("btn-crisp-install-server") as HTMLButtonElement;
  badge.textContent = !c ? t("setup.checking") : c.server_installed ? t("common.installed") : t("common.notInstalled");
  badge.className = `badge${c?.server_installed ? " ok" : ""}`;
  $("crisp-server-path").textContent = c?.server_path || "—";
  installBtn.textContent = c?.server_installed ? t("setup.reinstall") : t("setup.install");
  installBtn.className = `btn btn-sm${c?.server_installed ? "" : " btn-primary"}`;
  installBtn.disabled = !c || activeDownloads.has(downloadKey("crisp-server", "crispasr"));
  if (setupStatus) {
    const s = setupStatus;
    const found = foundHardware(s.hw);
    const resolved = s.crisp.effective_accel === "gpu" ? "GPU (Vulkan)" : "CPU";
    $("crisp-accel-hint").textContent = `${t("stt.accelDetected", found)} → ${resolved}`;
  }
  $("crisp-model-hint").textContent = t(
    engine === "cohere" ? "stt.cohereHint" : engine === "cohere-nano" ? "stt.cohereNanoHint" : "stt.parakeetHint",
  );

  const host = $("crisp-model-list");
  host.textContent = "";
  if (!c) {
    host.appendChild(el("div", "hint", t("stt.loadingModels")));
    return;
  }
  const m = c.models.find((x) => x.id === engine);
  if (!m) return;
  const key = downloadKey("crisp-model", m.id);
  const wrap = el("div", "model-row-wrap");
  const row = el("div", "model-row");
  const opt = el("div", "model-option");
  opt.classList.add(m.installed ? "is-selected" : "is-disabled");
  opt.appendChild(el("span", "radio"));
  opt.appendChild(el("span", "model-option-name", crispModelLabel(m.id)));
  opt.appendChild(
    el("span", "model-option-meta", t(m.installed ? "stt.modelInstalledMeta" : "stt.modelNotInstalledMeta", m.size_mb)),
  );
  row.appendChild(opt);
  if (!m.installed) {
    const btn = el("button", "btn btn-sm btn-primary", t("setup.download")) as HTMLButtonElement;
    btn.type = "button";
    btn.disabled = activeDownloads.has(key);
    btn.addEventListener("click", () => void startCrispModelDownload(m.id));
    row.appendChild(btn);
  }
  wrap.appendChild(row);
  wrap.appendChild(buildProgressEl(key));
  host.appendChild(wrap);
}

async function startCrispServerDownload(): Promise<void> {
  const key = downloadKey("crisp-server", "crispasr");
  activeDownloads.set(key, { kind: "crisp-server", name: "crispasr", downloaded: 0, total: 0, done: false });
  const wrap = $("crisp-server-progress");
  wrap.dataset.downloadKey = key;
  wrap.hidden = false;
  wrap.classList.add("indeterminate");
  ($("btn-crisp-install-server") as HTMLButtonElement).disabled = true;
  try {
    await invoke("crisp_download_server");
  } catch (e: unknown) {
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    wrap.hidden = true;
    ($("btn-crisp-install-server") as HTMLButtonElement).disabled = false;
    if (stillPending) toast(t("setup.serverInstallFailed", errText(e)), true);
  }
}

async function startCrispModelDownload(id: string): Promise<void> {
  const key = downloadKey("crisp-model", id);
  activeDownloads.set(key, { kind: "crisp-model", name: id, downloaded: 0, total: 0, done: false });
  renderCrispPanel();
  try {
    await invoke("crisp_download_model", { model: id });
  } catch (e: unknown) {
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    renderCrispPanel();
    if (stillPending) toast(t("setup.modelDownloadFailed", crispModelLabel(id), errText(e)), true);
  }
}

function wireCrispPanel(): void {
  $("btn-crisp-install-server").addEventListener("click", () => void startCrispServerDownload());
  $("in-crisp-accel").addEventListener("change", async () => {
    if (!settings) return;
    settings.stt.crisp.accel = ($("in-crisp-accel") as HTMLSelectElement).value;
    try {
      await persistSettings();
    } catch (e: unknown) {
      toast(errText(e), true);
    }
    await refreshSetupStatus();
  });
  input("in-crisp-port").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-crisp-port").value, 10);
    if (Number.isFinite(v) && v > 0 && v < 65536) {
      settings.stt.crisp.server_port = v;
      scheduleSave();
    }
  });
  input("in-crisp-threads").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-crisp-threads").value, 10);
    if (Number.isFinite(v) && v > 0) {
      settings.stt.crisp.threads = v;
      scheduleSave();
    }
  });
}

// ---------------------------------------------------------------------------
// stt section: local speech.cpp panel — Haas-ja v1.0 / v1.5 / chibi-asr-v2 / ReazonSpeech v2 (v0.18, v0.22, v0.25)
// ---------------------------------------------------------------------------

/** Download size of the pinned speech.cpp Vulkan build (`speechcpp::SPEECH_TAG`). */
const SPEECH_SERVER_MB = 34;

function isSpeechEngine(engine: string): engine is "haas" | "haas15" | "chibi" | "reazon" {
  return engine === "haas" || engine === "haas15" || engine === "chibi" || engine === "reazon";
}

function speechModelLabel(id: string): string {
  if (id === "reazon") return "ReazonSpeech v2";
  if (id === "chibi") return "chibi-asr-v2";
  return id === "haas15" ? "Haas-ja v1.5" : "Haas-ja v1.0";
}

function renderSpeechPanel(): void {
  if (!settings) return;
  const engine = settings.stt.engine;
  const c = setupStatus?.speech;
  const badge = $("speech-server-badge");
  const installBtn = $("btn-speech-install-server") as HTMLButtonElement;
  badge.textContent = !c ? t("setup.checking") : c.server_installed ? t("common.installed") : t("common.notInstalled");
  badge.className = `badge${c?.server_installed ? " ok" : ""}`;
  $("speech-server-path").textContent = c?.server_path || (c && !c.available ? t("stt.speechUnavailable") : "—");
  installBtn.textContent = c?.server_installed ? t("setup.reinstall") : t("setup.install");
  installBtn.className = `btn btn-sm${c?.server_installed ? "" : " btn-primary"}`;
  installBtn.disabled = !c || !c.available || activeDownloads.has(downloadKey("speech-server", "speechcpp"));
  if (setupStatus) {
    const s = setupStatus;
    const found = foundHardware(s.hw);
    const resolved = s.speech.effective_accel === "gpu" ? "GPU (Vulkan)" : "CPU";
    $("speech-accel-hint").textContent = `${t("stt.accelDetected", found)} → ${resolved}`;
  }
  $("speech-model-hint").textContent = t(
    engine === "reazon"
      ? "stt.reazonHint"
      : engine === "chibi"
        ? "stt.chibiHint"
        : engine === "haas15"
          ? "stt.haas15Hint"
          : "stt.haasHint",
  );

  const host = $("speech-model-list");
  host.textContent = "";
  if (!c) {
    host.appendChild(el("div", "hint", t("stt.loadingModels")));
    return;
  }
  const m = c.models.find((x) => x.id === engine);
  if (!m) return;
  const key = downloadKey("speech-model", m.id);
  const wrap = el("div", "model-row-wrap");
  const row = el("div", "model-row");
  const opt = el("div", "model-option");
  opt.classList.add(m.installed ? "is-selected" : "is-disabled");
  opt.appendChild(el("span", "radio"));
  opt.appendChild(el("span", "model-option-name", speechModelLabel(m.id)));
  opt.appendChild(
    el("span", "model-option-meta", t(m.installed ? "stt.modelInstalledMeta" : "stt.modelNotInstalledMeta", m.size_mb)),
  );
  row.appendChild(opt);
  if (!m.installed) {
    const btn = el("button", "btn btn-sm btn-primary", t("setup.download")) as HTMLButtonElement;
    btn.type = "button";
    btn.disabled = activeDownloads.has(key);
    btn.addEventListener("click", () => void startSpeechModelDownload(m.id));
    row.appendChild(btn);
  }
  wrap.appendChild(row);
  wrap.appendChild(buildProgressEl(key));
  host.appendChild(wrap);
}

async function startSpeechServerDownload(): Promise<void> {
  const key = downloadKey("speech-server", "speechcpp");
  activeDownloads.set(key, { kind: "speech-server", name: "speechcpp", downloaded: 0, total: 0, done: false });
  const wrap = $("speech-server-progress");
  wrap.dataset.downloadKey = key;
  wrap.hidden = false;
  wrap.classList.add("indeterminate");
  ($("btn-speech-install-server") as HTMLButtonElement).disabled = true;
  try {
    await invoke("speech_download_server");
  } catch (e: unknown) {
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    wrap.hidden = true;
    ($("btn-speech-install-server") as HTMLButtonElement).disabled = false;
    if (stillPending) toast(t("setup.serverInstallFailed", errText(e)), true);
  }
}

async function startSpeechModelDownload(id: string): Promise<void> {
  const key = downloadKey("speech-model", id);
  activeDownloads.set(key, { kind: "speech-model", name: id, downloaded: 0, total: 0, done: false });
  renderSpeechPanel();
  try {
    await invoke("speech_download_model", { model: id });
  } catch (e: unknown) {
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    renderSpeechPanel();
    if (stillPending) toast(t("setup.modelDownloadFailed", speechModelLabel(id), errText(e)), true);
  }
}

function wireSpeechPanel(): void {
  $("btn-speech-install-server").addEventListener("click", () => void startSpeechServerDownload());
  $("in-speech-accel").addEventListener("change", async () => {
    if (!settings) return;
    settings.stt.speech.accel = ($("in-speech-accel") as HTMLSelectElement).value;
    try {
      await persistSettings();
    } catch (e: unknown) {
      toast(errText(e), true);
    }
    await refreshSetupStatus();
  });
  input("in-speech-port").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-speech-port").value, 10);
    if (Number.isFinite(v) && v > 0 && v < 65536) {
      settings.stt.speech.server_port = v;
      scheduleSave();
    }
  });
  input("in-speech-threads").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-speech-threads").value, 10);
    if (Number.isFinite(v) && v > 0) {
      settings.stt.speech.threads = v;
      scheduleSave();
    }
  });
}

function onSpeechDownloadProgress(p: DownloadProgressPayload, key: string): void {
  const isServer = p.kind === "speech-server";
  if (p.done) {
    activeDownloads.delete(key);
    if (p.error) {
      toast(
        isServer
          ? t("setup.serverInstallFailed", tMsg(p.error))
          : t("setup.modelDownloadFailed", speechModelLabel(p.name), tMsg(p.error)),
        true,
      );
    } else {
      toast(isServer ? t("setup.speechServerInstalled") : t("setup.modelDownloaded", speechModelLabel(p.name)));
    }
    if (isServer) $("speech-server-progress").hidden = true;
    void refreshSetupStatus();
    return;
  }
  activeDownloads.set(key, p);
  const onboardBar = document.querySelector<HTMLElement>(`#onboard-steps .progress[data-download-key="${key}"]`);
  if (onboardBar) applyProgress(onboardBar, p);
  if (isServer) {
    applyProgress($("speech-server-progress"), p);
    ($("btn-speech-install-server") as HTMLButtonElement).disabled = true;
  } else {
    const wrap = document.querySelector<HTMLElement>(`#speech-model-list .progress[data-download-key="${key}"]`);
    if (wrap) applyProgress(wrap, p);
    else renderSpeechPanel();
  }
}

/** Build the managed model path from setup_status.models_dir. */
function managedModelPathFor(name: string): string | null {
  if (!setupStatus || !setupStatus.models_dir) return null;
  const dir = setupStatus.models_dir.replace(/[\\/]+$/, "");
  return `${dir}\\ggml-${name}.bin`;
}

function renderSttModelList(): void {
  if (!settings) return;
  const host = $("stt-model-list");
  host.textContent = "";
  const models = setupStatus?.models ?? [];
  if (models.length === 0) {
    host.appendChild(el("div", "hint", t("stt.loadingModels")));
    return;
  }
  const currentPath = settings.stt.local.model_path;

  /** One row: radio option (select when installed) + optional download button + progress. */
  const addRow = (
    label: string,
    meta: string,
    selected: boolean,
    installed: boolean,
    onSelect: (() => void) | null,
    download: { name: string; installed: boolean } | null,
  ): void => {
    const wrap = el("div", "model-row-wrap");
    const row = el("div", "model-row");
    const opt = el("div", "model-option");
    if (selected) opt.classList.add("is-selected");
    if (!installed) opt.classList.add("is-disabled");
    opt.appendChild(el("span", "radio"));
    opt.appendChild(el("span", "model-option-name", label));
    opt.appendChild(el("span", "model-option-meta", meta));
    if (installed && onSelect) opt.addEventListener("click", onSelect);
    row.appendChild(opt);
    if (download) {
      const key = downloadKey("model", download.name);
      const btn = el(
        "button",
        `btn btn-sm${download.installed ? "" : " btn-primary"}`,
        download.installed ? t("setup.redownload") : t("setup.download"),
      ) as HTMLButtonElement;
      btn.type = "button";
      btn.disabled = activeDownloads.has(key);
      btn.addEventListener("click", () => void startModelDownload(download.name));
      row.appendChild(btn);
      wrap.appendChild(row);
      wrap.appendChild(buildProgressEl(key));
    } else {
      wrap.appendChild(row);
    }
    host.appendChild(wrap);
  };

  // Only large-v3-turbo is offered (v0.14.3); the "auto" row is noise unless
  // older models are installed alongside it.
  const single = models.length <= 1;
  if (!single) addRow(
    t("stt.autoModel"),
    setupStatus?.model_installed ? t("stt.available") : t("stt.modelNotInstalled"),
    currentPath === "",
    true,
    () => {
      if (!settings) return;
      settings.stt.local.model_path = "";
      input("in-local-model-path").value = "";
      renderSttModelList();
      scheduleSave();
    },
    null,
  );

  for (const m of models) {
    const managed = managedModelPathFor(m.name);
    const selected = single
      ? m.installed && (currentPath === "" || currentPath === managed)
      : managed !== null && currentPath === managed && currentPath !== "";
    addRow(
      m.name,
      m.installed
        ? t("stt.modelInstalledMeta", m.size_mb)
        : t("stt.modelNotInstalledMeta", m.size_mb),
      selected,
      m.installed && managed !== null,
      () => {
        if (!settings || managed === null) return;
        settings.stt.local.model_path = managed;
        input("in-local-model-path").value = managed;
        renderSttModelList();
        scheduleSave();
      },
      m.installed ? null : { name: m.name, installed: false },
    );
  }
}

function wireSttSection(): void {
  const pickRow = (target: HTMLElement): void => {
    const sortBtn = target.closest<HTMLButtonElement>("button[data-sort]");
    if (sortBtn) {
      engineSort = sortBtn.dataset.sort as EngineSort;
      renderEngineCompare();
      return;
    }
    const filterBtn = target.closest<HTMLButtonElement>("button[data-filter]");
    if (filterBtn) {
      engineFilter = filterBtn.dataset.filter as EngineFilter;
      renderEngineCompare();
      return;
    }
    // inside a row's open settings, or on its "use" button: not a row pick
    if (target.closest(".engine-detail, .engine-act")) return;
    const btn = target.closest<HTMLElement>(".engine-row[data-engine]");
    if (!btn || !settings) return;
    if (btn.classList.contains("is-active")) return;
    settings.stt.engine = btn.dataset.engine as SttEngine;
    if (btn.dataset.qwenModel) settings.stt.qwen.model = btn.dataset.qwenModel;
    engineSettingsOpen = false;
    const testResult = $("stt-test-result");
    if (!sttTestRunning) {
      testResult.className = "test-result";
      testResult.textContent = "";
    }
    renderSttSection();
    scheduleSave();
    // a different model changes what the home setup card offers
    void refreshSetupStatus();
  };
  $("stt-engine-seg").addEventListener("click", (e) => pickRow(e.target as HTMLElement));
  $("stt-engine-seg").addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if ((e.key === "Enter" || e.key === " ") && target.classList.contains("engine-row")) {
      e.preventDefault();
      pickRow(target);
    }
  });

  input("in-local-port").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-local-port").value, 10);
    if (Number.isFinite(v) && v > 0 && v < 65536) {
      settings.stt.local.server_port = v;
      scheduleSave();
    }
  });
  input("in-local-threads").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-local-threads").value, 10);
    if (Number.isFinite(v) && v > 0) {
      settings.stt.local.threads = v;
      scheduleSave();
    }
  });
  input("in-local-model-path").addEventListener("input", () => {
    if (!settings) return;
    settings.stt.local.model_path = input("in-local-model-path").value.trim();
    renderSttModelList();
    scheduleSave();
  });
  input("in-local-server-path").addEventListener("input", () => {
    if (!settings) return;
    settings.stt.local.server_path = input("in-local-server-path").value.trim();
    scheduleSave();
  });

  input("in-cloud-base-url").addEventListener("input", () => {
    if (!settings) return;
    settings.stt.cloud.base_url = input("in-cloud-base-url").value.trim();
    scheduleSave();
  });
  input("in-cloud-model").addEventListener("input", () => {
    if (!settings) return;
    settings.stt.cloud.model = input("in-cloud-model").value.trim();
    scheduleSave();
  });
  // Presets fill URL + model only; the API key is provider-specific and
  // stays for the user to paste (v0.8.1).
  const STT_PRESETS: Record<string, { base_url: string; model: string }> = {
    openai: { base_url: "https://api.openai.com/v1", model: "whisper-1" },
    groq: { base_url: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" },
    "openrouter-qwen": { base_url: "https://openrouter.ai/api/v1", model: "qwen/qwen3-asr-0.6b" },
    "openrouter-nemotron": { base_url: "https://openrouter.ai/api/v1", model: "nvidia/nemotron-3.5-transcribe" },
    cohere: { base_url: "https://api.cohere.com/compatibility/v1", model: "cohere-transcribe-2.0" },
  };
  document.querySelectorAll<HTMLButtonElement>("[data-stt-preset]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const preset = STT_PRESETS[btn.dataset.sttPreset ?? ""];
      if (!settings || !preset) return;
      settings.stt.cloud.base_url = preset.base_url;
      settings.stt.cloud.model = preset.model;
      input("in-cloud-base-url").value = preset.base_url;
      input("in-cloud-model").value = preset.model;
      scheduleSave();
    });
  });

  const cloudKey = input("in-cloud-api-key");
  cloudKey.addEventListener("input", () => {
    if (!settings) return;
    settings.stt.cloud.api_key = cloudKey.value;
    markApiKeyDirty();
  });
  cloudKey.addEventListener("blur", flushApiKeySave);

  $("btn-cloud-key-eye").addEventListener("click", (e) => {
    e.preventDefault();
    cloudKey.type = cloudKey.type === "password" ? "text" : "password";
  });

  $("btn-engine-settings").addEventListener("click", () => {
    engineSettingsOpen = !engineSettingsOpen;
    renderEngineCompare();
  });

  const testBtn = $("btn-test-stt") as HTMLButtonElement;
  testBtn.addEventListener("click", async () => {
    if (!settings) return;
    const result = $("stt-test-result");
    testBtn.disabled = true;
    sttTestRunning = true;
    result.className = "test-result is-running";
    // A local engine's test starts its server and loads the model, which
    // takes from seconds (whisper) to minutes (Nemotron, 19 GB): count up so
    // it does not look stuck.
    const local = settings.stt.engine !== "cloud";
    const started = Date.now();
    const tick = () => {
      const secs = Math.floor((Date.now() - started) / 1000);
      result.textContent = local ? t("stt.testLoading", String(secs)) : t("common.testing");
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    try {
      await doSave();
      const msg = await invoke<string>("test_stt");
      result.className = "test-result ok";
      result.textContent = `✓ ${tMsg(msg)}`;
    } catch (e: unknown) {
      result.className = "test-result err";
      result.textContent = `✗ ${errText(e)}`;
    } finally {
      window.clearInterval(timer);
      sttTestRunning = false;
      testBtn.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// llm section (provider CRUD)
// ---------------------------------------------------------------------------

/** Provider cards start collapsed (v0.9.3); only ids in this set show the editor. */
const expandedProviders = new Set<string>();

function renderProviderList(): void {
  if (!settings) return;
  const host = $("provider-list");
  host.textContent = "";
  if (settings.llm.providers.length === 0) {
    const empty = el("div", "empty-state");
    empty.appendChild(el("span", "empty-icon", "✨"));
    empty.appendChild(el("span", undefined, t("llm.empty")));
    host.appendChild(empty);
    return;
  }
  for (const provider of settings.llm.providers) {
    host.appendChild(buildProviderCard(provider));
  }
}

function buildProviderCard(provider: LlmProvider): HTMLElement {
  const card = el("div", "entity-card");
  const isActive = settings?.llm.active_provider_id === provider.id;
  if (isActive) card.classList.add("is-active-entity");
  const expanded = expandedProviders.has(provider.id);
  if (!expanded) card.classList.add("is-collapsed");

  // head: active radio + name + delete
  const head = el("div", "entity-head");

  const radioLabel = el("label", "active-radio");
  const radio = el("input") as HTMLInputElement;
  radio.type = "radio";
  radio.name = "active-provider";
  radio.checked = isActive;
  radio.addEventListener("change", () => {
    if (!settings) return;
    settings.llm.active_provider_id = provider.id;
    renderProviderList();
    scheduleSave();
  });
  radioLabel.append(radio, el("span", undefined, t("common.active")));

  const nameInput = el("input", "name-input") as HTMLInputElement;
  nameInput.type = "text";
  nameInput.value = provider.name;
  nameInput.placeholder = t("llm.namePlaceholder");
  nameInput.addEventListener("input", () => {
    provider.name = nameInput.value;
    scheduleSave();
  });

  const delBtn = el("button", "icon-btn danger", "🗑");
  delBtn.title = t("common.delete");
  delBtn.addEventListener("click", async () => {
    if (!settings) return;
    if (!(await confirmDialog(t("llm.deleteConfirm", provider.name), t("common.delete"), true))) return;
    settings.llm.providers = settings.llm.providers.filter((p) => p.id !== provider.id);
    if (settings.llm.active_provider_id === provider.id) {
      settings.llm.active_provider_id = settings.llm.providers[0]?.id ?? "";
    }
    renderProviderList();
    scheduleSave();
  });

  // collapsed summary: model + key state, and the expand toggle
  const summary = el("span", "entity-summary", provider.model || "—");
  summary.title = provider.base_url;
  if (!providerReady(provider)) summary.appendChild(el("span", "badge warn", t("llm.noKey")));
  const toggleBtn = el("button", "icon-btn", expanded ? "▾" : "▸") as HTMLButtonElement;
  toggleBtn.type = "button";
  toggleBtn.title = t("llm.edit");
  toggleBtn.setAttribute("aria-expanded", String(expanded));
  toggleBtn.addEventListener("click", () => {
    if (expandedProviders.has(provider.id)) expandedProviders.delete(provider.id);
    else expandedProviders.add(provider.id);
    renderProviderList();
  });

  head.append(radioLabel, nameInput, summary, toggleBtn, delBtn);

  // form grid: one field per row, label beside the input (v0.9.3)
  const grid = el("div", "form-grid form-grid-inline");

  const kindField = el("label", "field");
  kindField.appendChild(el("span", "field-label", t("llm.kind")));
  const kindSel = el("select") as HTMLSelectElement;
  for (const [value, label] of [
    ["anthropic", t("llm.kindAnthropic")],
    ["openai", t("llm.kindOpenai")],
  ] as [string, string][]) {
    const opt = el("option", undefined, label) as HTMLOptionElement;
    opt.value = value;
    kindSel.appendChild(opt);
  }
  kindSel.value = provider.kind;
  kindSel.addEventListener("change", () => {
    provider.kind = kindSel.value as ProviderKind;
    scheduleSave();
  });
  kindField.appendChild(kindSel);

  const modelField = el("label", "field");
  modelField.appendChild(el("span", "field-label", t("llm.model")));
  const modelInput = el("input") as HTMLInputElement;
  modelInput.type = "text";
  modelInput.spellcheck = false;
  modelInput.value = provider.model;
  modelInput.placeholder = "claude-haiku-5-5";
  modelInput.addEventListener("input", () => {
    provider.model = modelInput.value.trim();
    scheduleSave();
  });
  modelField.appendChild(modelInput);

  const urlField = el("label", "field field-wide");
  urlField.appendChild(el("span", "field-label", t("llm.baseUrl")));
  const urlInput = el("input") as HTMLInputElement;
  urlInput.type = "text";
  urlInput.spellcheck = false;
  urlInput.value = provider.base_url;
  urlInput.placeholder = "https://api.anthropic.com";
  urlInput.addEventListener("input", () => {
    provider.base_url = urlInput.value.trim();
    scheduleSave();
  });
  urlField.appendChild(urlInput);

  const keyField = el("label", "field field-wide");
  keyField.appendChild(el("span", "field-label", t("llm.apiKey")));
  const keyWrap = el("span", "input-with-btn");
  const keyInput = el("input") as HTMLInputElement;
  keyInput.type = "password";
  keyInput.spellcheck = false;
  keyInput.autocomplete = "off";
  keyInput.value = provider.api_key;
  keyInput.placeholder = "sk-...";
  keyInput.addEventListener("input", () => {
    provider.api_key = keyInput.value;
    markApiKeyDirty();
  });
  keyInput.addEventListener("blur", flushApiKeySave);
  const eyeBtn = el("button", "btn btn-ghost btn-sm eye-btn", "👁") as HTMLButtonElement;
  eyeBtn.type = "button";
  eyeBtn.title = t("common.showHide");
  eyeBtn.addEventListener("click", () => {
    keyInput.type = keyInput.type === "password" ? "text" : "password";
  });
  keyWrap.append(keyInput, eyeBtn);
  keyField.appendChild(keyWrap);

  grid.append(kindField, modelField, urlField, keyField);

  // test row
  const testRow = el("div", "test-row inline-test");
  const testBtn = el("button", "btn btn-sm", t("llm.testBtn")) as HTMLButtonElement;
  const testResult = el("span", "test-result");
  testBtn.addEventListener("click", async () => {
    testBtn.disabled = true;
    testResult.className = "test-result";
    testResult.textContent = t("common.testing");
    try {
      await doSave();
      // test_llm's Ok value is the model's raw reply — NOT a message key (SPEC).
      const reply = await invoke<string>("test_llm", { providerId: provider.id });
      testResult.classList.add("ok");
      testResult.textContent = t("llm.reply", reply);
    } catch (e: unknown) {
      testResult.classList.add("err");
      testResult.textContent = `✗ ${errText(e)}`;
    } finally {
      testBtn.disabled = false;
    }
  });
  testRow.append(testBtn, testResult);

  card.appendChild(head);
  if (expanded) card.append(grid, testRow);
  return card;
}

// Presets add a new provider with name / kind / URL / model filled in; the
// API key stays empty for the user to paste (v0.9.3, same idea as the STT
// presets). Ollama mirrors `settings::ollama_provider` in the backend.
const LLM_PRESETS: Record<string, Omit<LlmProvider, "id" | "api_key">> = {
  poolside: { name: "Laguna S 2.1 (Poolside)", kind: "openai", base_url: "https://inference.poolside.ai/v1", model: "poolside/laguna-s-2.1" },
  anthropic: { name: "Claude (Anthropic)", kind: "anthropic", base_url: "https://api.anthropic.com", model: "claude-haiku-5-5" },
  openai: { name: "OpenAI", kind: "openai", base_url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  openrouter: { name: "Laguna S 2.1 (OpenRouter free)", kind: "openai", base_url: "https://openrouter.ai/api/v1", model: "poolside/laguna-s-2.1:free" },
  groq: { name: "Groq", kind: "openai", base_url: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b" },
  ollama: { name: "Ollama (local, free)", kind: "openai", base_url: "http://localhost:11434/v1", model: "qwen2.5:7b" },
};

function addProvider(preset: Omit<LlmProvider, "id" | "api_key">): void {
  if (!settings) return;
  const id = `provider_${Date.now().toString(36)}`;
  settings.llm.providers.push({ id, api_key: "", ...preset });
  if (!settings.llm.active_provider_id) settings.llm.active_provider_id = id;
  expandedProviders.add(id); // the new card opens so the key can be pasted right away
  renderProviderList();
  scheduleSave();
  const cards = $("provider-list").children;
  cards[cards.length - 1]?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function wireLlmSection(): void {
  $("btn-add-provider").addEventListener("click", () => {
    addProvider({
      name: t("llm.newProviderName"),
      kind: "openai",
      base_url: "https://api.openai.com/v1",
      model: "",
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-llm-preset]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const preset = LLM_PRESETS[btn.dataset.llmPreset ?? ""];
      if (preset) addProvider(preset);
    });
  });
}

// ---------------------------------------------------------------------------
// modes section (CRUD)
// ---------------------------------------------------------------------------

function renderModeList(): void {
  if (!settings) return;
  const host = $("mode-list");
  host.textContent = "";
  host.appendChild(buildNoneCard());
  if (settings.modes.length === 0) {
    const empty = el("div", "empty-state");
    empty.appendChild(el("span", "empty-icon", "🧩"));
    empty.appendChild(el("span", undefined, t("modes.empty")));
    host.appendChild(empty);
    return;
  }
  for (const mode of settings.modes) {
    host.appendChild(buildModeCard(mode));
  }
}

/** The fixed "none" row: always present, cannot be edited, disabled or deleted. */
function buildNoneCard(): HTMLElement {
  const card = el("div", "entity-card none-card");
  const isActive = activeMode() === null;
  if (isActive) card.classList.add("is-active-entity");
  const head = el("div", "entity-head");
  if (isActive) head.appendChild(el("span", "badge accent", t("common.active")));
  head.appendChild(el("span", "none-name", t("modes.none")));
  head.appendChild(el("span", "hint none-hint", t("home.noLlm")));
  card.appendChild(head);
  if (!isActive) {
    card.classList.add("is-clickable");
    card.title = t("modes.activateHint");
    card.addEventListener("click", () => void activateMode(NONE_MODE_ID));
  }
  return card;
}

function buildModeCard(mode: Mode): HTMLElement {
  const card = el("div", "entity-card");
  const isActive = mode.enabled && settings?.active_mode_id === mode.id;
  if (isActive) card.classList.add("is-active-entity");
  if (!mode.enabled) card.classList.add("is-disabled");

  const head = el("div", "entity-head");

  const nameInput = el("input", "name-input") as HTMLInputElement;
  nameInput.type = "text";
  nameInput.value = mode.name;
  nameInput.placeholder = t("modes.namePlaceholder");
  nameInput.addEventListener("input", () => {
    mode.name = nameInput.value;
    renderHomeModes();
    scheduleSave();
  });

  // enabled switch (v0.9.4, replaces "use LLM": every mode uses the LLM,
  // "none" is the no-LLM choice). Disabling the active mode falls back to none.
  const enabledLabel = el("label", "use-llm-row");
  const enabledSw = el("input", "switch") as HTMLInputElement;
  enabledSw.type = "checkbox";
  enabledSw.checked = mode.enabled;
  enabledLabel.append(el("span", undefined, t("modes.enabled")), enabledSw);
  enabledSw.addEventListener("change", () => {
    if (!settings) return;
    mode.enabled = enabledSw.checked;
    if (!mode.enabled && settings.active_mode_id === mode.id) {
      settings.active_mode_id = NONE_MODE_ID;
    }
    renderModeList();
    renderHomeModes();
    renderHomeStatus();
    scheduleSave();
  });

  const delBtn = el("button", "icon-btn danger", "🗑");
  delBtn.title = t("common.delete");
  delBtn.addEventListener("click", async () => {
    if (!settings) return;
    if (!(await confirmDialog(t("modes.deleteConfirm", mode.name), t("common.delete"), true))) return;
    settings.modes = settings.modes.filter((m) => m.id !== mode.id);
    if (settings.active_mode_id === mode.id) settings.active_mode_id = NONE_MODE_ID;
    renderModeList();
    renderHomeModes();
    renderHomeStatus();
    scheduleSave();
  });

  if (isActive) head.appendChild(el("span", "badge accent", t("common.active")));
  head.append(nameInput, enabledLabel, delBtn);

  const instr = el("textarea") as HTMLTextAreaElement;
  instr.value = mode.instruction;
  instr.placeholder = t("modes.instructionPlaceholder");
  instr.rows = 3;
  instr.addEventListener("input", () => {
    mode.instruction = instr.value;
    scheduleSave();
  });

  card.append(head, instr);
  return card;
}

function wireModesSection(): void {
  $("btn-add-mode").addEventListener("click", () => {
    if (!settings) return;
    settings.modes.push({
      id: `mode_${Date.now().toString(36)}`,
      name: t("modes.newModeName"),
      instruction: "",
      use_llm: true,
      enabled: true,
    });
    renderModeList();
    renderHomeModes();
    scheduleSave();
  });
}

// ---------------------------------------------------------------------------
// history section
// ---------------------------------------------------------------------------

function modeNameFor(modeId: string): string {
  if (modeId === NONE_MODE_ID || modeId === "") return t("modes.none");
  return settings?.modes.find((m) => m.id === modeId)?.name ?? modeId;
}

function buildHistoryItem(entry: HistoryEntry, expandable: boolean): HTMLElement {
  const item = el("div", "history-item");

  const head = el("div", "history-head");
  head.appendChild(el("span", "history-time", formatTime(entry.timestamp)));
  head.appendChild(el("span", "history-mode", modeNameFor(entry.mode_id)));
  const actions = el("div", "history-actions");
  const copyBtn = el("button", "icon-btn", "📋");
  copyBtn.title = t("common.copy");
  copyBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    try {
      await invoke("copy_text", { text: entry.final_text });
      toast(t("history.copied"));
    } catch (err: unknown) {
      toast(t("history.copyFailed", errText(err)), true);
    }
  });
  actions.appendChild(copyBtn);
  head.appendChild(actions);

  const text = el("div", "history-text", entry.final_text);
  item.append(head, text);

  if (expandable) {
    let raw: HTMLElement | null = null;
    item.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) return;
      const sel = window.getSelection();
      if (sel && sel.toString().length > 0) return;
      if (raw) {
        raw.remove();
        raw = null;
      } else {
        raw = el("div", "history-raw");
        raw.appendChild(el("span", "history-raw-label", t("history.rawLabel")));
        raw.appendChild(document.createTextNode(entry.raw_text));
        item.appendChild(raw);
      }
    });
  }
  return item;
}

function renderHistoryList(): void {
  const host = $("history-list");
  host.textContent = "";
  if (historyEntries.length === 0) {
    const empty = el("div", "empty-state");
    empty.appendChild(el("span", "empty-icon", "🕘"));
    empty.appendChild(el("span", undefined, t("history.empty")));
    host.appendChild(empty);
    return;
  }
  for (const entry of historyEntries) {
    host.appendChild(buildHistoryItem(entry, true));
  }
}

async function refreshHistory(): Promise<void> {
  try {
    historyEntries = await invoke<HistoryEntry[]>("get_history");
  } catch {
    historyEntries = [];
  }
  renderHistoryList();
  renderHomeRecent();
}

function wireHistorySection(): void {
  $("btn-clear-history").addEventListener("click", async () => {
    if (!(await confirmDialog(t("history.clearConfirm"), t("common.delete"), true))) return;
    try {
      await invoke("clear_history");
      historyEntries = [];
      renderHistoryList();
      renderHomeRecent();
      toast(t("history.cleared"));
    } catch (e: unknown) {
      toast(t("history.clearFailed", errText(e)), true);
    }
  });
}

// ---------------------------------------------------------------------------
// term dictionary section (v0.12.5)
// ---------------------------------------------------------------------------

let dictEntries: DictEntry[] = [];

function renderDictList(): void {
  const host = $("dict-list");
  host.textContent = "";
  if (dictEntries.length === 0) {
    const empty = el("div", "empty-state");
    empty.appendChild(el("span", "empty-icon", "📖"));
    empty.appendChild(el("span", undefined, t("dict.empty")));
    host.appendChild(empty);
    return;
  }
  for (const e of dictEntries) {
    const item = el("div", "dict-item");
    const head = el("div", "dict-head");
    head.appendChild(el("span", "dict-term", e.term));
    head.appendChild(el("span", `dict-source${e.source === "user" ? " user" : ""}`, t(e.source === "user" ? "dict.sourceUser" : "dict.sourceAuto")));
    if (e.hits > 0) head.appendChild(el("span", "dict-hits", t("dict.hits", String(e.hits))));
    const del = el("button", "icon-btn", "🗑");
    del.title = t("common.delete");
    del.addEventListener("click", async () => {
      try {
        await invoke("dict_remove", { term: e.term });
        await refreshDictionary();
      } catch (err: unknown) {
        toast(errText(err), true);
      }
    });
    const actions = el("div", "history-actions");
    actions.appendChild(del);
    head.appendChild(actions);
    item.appendChild(head);
    if (e.aliases.length) {
      item.appendChild(el("div", "dict-aliases", `${t("dict.aliases")}: ${e.aliases.join(", ")}`));
    }
    host.appendChild(item);
  }
}

async function refreshDictionary(): Promise<void> {
  try {
    dictEntries = await invoke<DictEntry[]>("dict_list");
  } catch {
    dictEntries = [];
  }
  renderDictList();
}

interface GlossaryEntry {
  term: string;
  aliases: string[];
  readings: string[];
  category: "ai" | "dev" | "life";
}

let glossaryEntries: GlossaryEntry[] = [];

/** Built-in glossary (v0.15.2), grouped by category; read-only. */
function renderGlossary(): void {
  $("glossary-summary").textContent = t("dict.builtinCount", String(glossaryEntries.length));
  const host = $("glossary-list");
  host.textContent = "";
  for (const cat of ["ai", "dev", "life"] as const) {
    const items = glossaryEntries.filter((g) => g.category === cat);
    if (!items.length) continue;
    host.appendChild(el("div", "glossary-cat", `${t(`dict.cat_${cat}`)} (${items.length})`));
    const grid = el("div", "glossary-grid");
    for (const g of items) {
      const row = el("div", "glossary-row");
      row.appendChild(el("span", "dict-term", g.term));
      const heard = [...g.aliases, ...g.readings];
      row.appendChild(el("span", "dict-aliases", heard.join(", ")));
      grid.appendChild(row);
    }
    host.appendChild(grid);
  }
}

async function refreshGlossary(): Promise<void> {
  try {
    glossaryEntries = await invoke<GlossaryEntry[]>("glossary_list");
  } catch {
    glossaryEntries = [];
  }
  renderGlossary();
}

function wireDictionarySection(): void {
  void refreshGlossary();
  const add = async () => {
    const termIn = $("in-dict-term") as HTMLInputElement;
    const aliasIn = $("in-dict-aliases") as HTMLInputElement;
    const term = termIn.value.trim();
    if (!term) return;
    const aliases = aliasIn.value
      .split(/[,、，]/)
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
    try {
      await invoke("dict_add", { term, aliases });
      termIn.value = "";
      aliasIn.value = "";
      await refreshDictionary();
      toast(t("dict.added", term));
    } catch (err: unknown) {
      toast(errText(err), true);
    }
  };
  $("btn-dict-add").addEventListener("click", () => void add());
  for (const id of ["in-dict-term", "in-dict-aliases"]) {
    $(id).addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") void add();
    });
  }
}

// ---------------------------------------------------------------------------
// general section
// ---------------------------------------------------------------------------

function renderGeneralSection(): void {
  if (!settings) return;
  input("in-hotkey").value = displayHotkey(settings.hotkey);
  for (const btn of document.querySelectorAll<HTMLButtonElement>("#hotkey-mode-seg button")) {
    btn.classList.toggle("is-active", btn.dataset.mode === settings.hotkey_mode);
  }
  selectEl("in-ui-lang").value = settings.ui_lang;
  {
    // keep an unknown persisted code selectable instead of showing blank
    const sel = selectEl("in-language");
    const lang = settings.language;
    for (const o of sel.querySelectorAll("option[data-synthetic]")) {
      if ((o as HTMLOptionElement).value !== lang) o.remove();
    }
    if (![...sel.options].some((o) => o.value === lang)) {
      const opt = el("option", undefined, lang) as HTMLOptionElement;
      opt.value = lang;
      opt.dataset.synthetic = "1";
      sel.appendChild(opt);
    }
    sel.value = lang;
  }
  selectEl("in-paste-mode").value = settings.paste_mode;
  input("in-history-limit").value = String(settings.history_limit);
  input("in-restore-clipboard").checked = settings.restore_clipboard;
  input("in-autostart").checked = settings.autostart;
  input("in-live-caption").checked = settings.live_caption;
  input("in-llm-context").checked = settings.llm_context;
}

/**
 * Map a keydown to a key name accepted by the global-hotkey 0.8 parser,
 * based on the physical key (e.code) so IME/layout cannot interfere.
 * Returns null for anything else (IME keys, JIS punctuation, dead keys, ...).
 */
function normalizeHotkeyKey(e: KeyboardEvent): string | null {
  const code = e.code;
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  switch (code) {
    case "Space":
      return "Space";
    case "Enter":
      return "Enter";
    case "Tab":
      return "Tab";
    case "Backspace":
      return "Backspace";
    case "Delete":
      return "Delete";
    case "Insert":
      return "Insert";
    case "Home":
      return "Home";
    case "End":
      return "End";
    case "PageUp":
      return "PageUp";
    case "PageDown":
      return "PageDown";
    // global-hotkey accepts "UP"/"DOWN"/"LEFT"/"RIGHT" aliases for the arrows.
    case "ArrowUp":
      return "Up";
    case "ArrowDown":
      return "Down";
    case "ArrowLeft":
      return "Left";
    case "ArrowRight":
      return "Right";
    default:
      return null;
  }
}

/**
 * Save a new hotkey immediately. The backend validates before persisting and
 * returns Err on a bad/taken hotkey; on rejection, toast the backend message
 * and revert the field and local state to the previous value.
 */
async function applyHotkey(combo: string): Promise<void> {
  if (!settings) return;
  const prev = settings.hotkey;
  settings.hotkey = combo;
  input("in-hotkey").value = displayHotkey(combo);
  $("home-hotkey").textContent = displayHotkey(combo);
  if (combo === prev) return;
  try {
    await persistSettings();
  } catch (e: unknown) {
    toast(errText(e), true);
    if (settings) {
      settings.hotkey = prev;
      input("in-hotkey").value = displayHotkey(prev);
      $("home-hotkey").textContent = displayHotkey(prev);
      // The rejected save also un-queued any coincidental pending edits
      // (persistSettings cleared the debounce timer); re-arm so they retry
      // without the bad hotkey.
      scheduleSave();
    }
  }
}

/** e.code → special single-modifier hotkey token (SPEC v0.3). */
const MOD_CODE_TOKEN: Record<string, string> = {
  AltRight: "RAlt",
  AltLeft: "LAlt",
  ControlRight: "RCtrl",
  ControlLeft: "LCtrl",
  ShiftRight: "RShift",
  ShiftLeft: "LShift",
};

function wireGeneralSection(): void {
  const hotkeyInput = input("in-hotkey");
  /** e.code of a lone modifier currently held down in the capture field; its
   * keyup (with no other key in between) confirms a bare-modifier hotkey. */
  let pendingModCode: string | null = null;
  /** e.codes of all modifiers currently held down in the capture field
   * (SPEC v0.3.1 F1). A bare-modifier tap confirms only if, from its keydown
   * to its keyup, this set never contained more than that single code — so
   * holding both Shifts is never misdetected as a tap. */
  const heldModCodes = new Set<string>();

  hotkeyInput.addEventListener("focus", () => {
    hotkeyInput.classList.add("capturing");
    hotkeyInput.value = t("hotkey.press");
    pendingModCode = null;
    heldModCodes.clear();
    // Suspend the global hotkey path while capturing so pressing the current
    // hotkey doesn't start a recording (fire-and-forget; failures ignored).
    void invoke("set_hotkey_suspended", { suspended: true }).catch(() => {});
  });
  hotkeyInput.addEventListener("blur", () => {
    hotkeyInput.classList.remove("capturing");
    pendingModCode = null;
    heldModCodes.clear();
    if (settings) hotkeyInput.value = displayHotkey(settings.hotkey);
    void invoke("set_hotkey_suspended", { suspended: false }).catch(() => {});
  });
  hotkeyInput.addEventListener("keydown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!settings) return;
    if (e.key === "Escape") {
      pendingModCode = null;
      heldModCodes.clear();
      hotkeyInput.blur();
      return;
    }
    const mods: string[] = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Super");
    // AltGraph (e.code AltRight) is a modifier too (SPEC v0.3.1 F2): it maps
    // to RAlt for bare-tap detection and must not hit the "invalid key"
    // rejection. On AltGr layouts the backend rejects RAlt
    // (ERR_HOTKEY_REGISTER|RAlt) and the applyHotkey rollback handles it.
    if (
      e.key === "Control" ||
      e.key === "Alt" ||
      e.key === "Shift" ||
      e.key === "Meta" ||
      e.key === "AltGraph"
    ) {
      heldModCodes.add(e.code);
      const token = MOD_CODE_TOKEN[e.code];
      if (token !== undefined && heldModCodes.size === 1) {
        // A lone modifier went down: pending bare-modifier tap. If its keyup
        // arrives while it stayed the only held modifier, it becomes the
        // hotkey.
        pendingModCode = e.code;
        hotkeyInput.value = `${displayHotkey(token)}…`;
      } else {
        // A second modifier joined (or an unmapped one, e.g. Meta): this is a
        // combo in progress, not a bare tap.
        pendingModCode = null;
        hotkeyInput.value = mods.length > 0 ? `${mods.join("+")}+…` : t("hotkey.press");
      }
      return;
    }
    // Any non-modifier key cancels a pending bare-modifier tap: combo path.
    pendingModCode = null;
    const key = normalizeHotkeyKey(e);
    if (key === null) {
      hotkeyInput.value = t("hotkey.invalid");
      return;
    }
    const isFKey = /^F([1-9]|1[0-9]|2[0-4])$/.test(key);
    if (mods.length === 0 && !isFKey) {
      hotkeyInput.value = t("hotkey.needModifier");
      return;
    }
    const combo = [...mods, key].join("+");
    void applyHotkey(combo);
    hotkeyInput.blur();
  });
  hotkeyInput.addEventListener("keyup", (e) => {
    e.preventDefault();
    e.stopPropagation();
    heldModCodes.delete(e.code);
    if (!settings) return;
    const token = MOD_CODE_TOKEN[e.code];
    if (pendingModCode !== null && e.code === pendingModCode && token !== undefined) {
      // Bare-modifier tap confirmed: from its keydown to this keyup the held
      // set never contained more than this single code (any other keydown
      // cleared pendingModCode). applyHotkey validates via the backend and
      // rolls back on Err.
      pendingModCode = null;
      void applyHotkey(token);
      hotkeyInput.blur();
    }
  });

  $("hotkey-mode-seg").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-mode]");
    if (!btn || !settings) return;
    settings.hotkey_mode = btn.dataset.mode as Settings["hotkey_mode"];
    renderGeneralSection();
    scheduleSave();
  });

  const uiLangSel = selectEl("in-ui-lang");
  const autoOpt = el("option", undefined, t("general.langAuto")) as HTMLOptionElement;
  autoOpt.value = "";
  autoOpt.dataset.i18n = "general.langAuto";
  uiLangSel.appendChild(autoOpt);
  for (const lang of LANGS) {
    const opt = el("option", undefined, lang.native) as HTMLOptionElement;
    opt.value = lang.code;
    uiLangSel.appendChild(opt);
  }
  uiLangSel.addEventListener("change", () => {
    if (!settings) return;
    settings.ui_lang = uiLangSel.value; // "" = auto (follow OS locale)
    scheduleSave();
    // Re-render immediately (no restart). Pending edits are safe: every edit
    // mutates `settings` synchronously, and renderAll() rebuilds inputs from
    // that same live object — only the (debounced) save is deferred.
    void applyLanguageSetting(uiLangSel.value);
  });

  // STT language: whisper language codes (SPEC v0.5). "auto" = whisper
  // detects the language itself, which is error-prone on short utterances.
  const sttLangSel = selectEl("in-language");
  const detectOpt = el("option", undefined, t("general.langDetect")) as HTMLOptionElement;
  detectOpt.value = "auto";
  detectOpt.dataset.i18n = "general.langDetect";
  sttLangSel.appendChild(detectOpt);
  for (const lang of STT_LANGS) {
    const opt = el("option", undefined, lang.label) as HTMLOptionElement;
    opt.value = lang.code;
    sttLangSel.appendChild(opt);
  }
  selectEl("in-language").addEventListener("change", () => {
    if (!settings) return;
    settings.language = selectEl("in-language").value;
    scheduleSave();
  });
  selectEl("in-paste-mode").addEventListener("change", () => {
    if (!settings) return;
    settings.paste_mode = selectEl("in-paste-mode").value as Settings["paste_mode"];
    scheduleSave();
  });
  input("in-history-limit").addEventListener("input", () => {
    if (!settings) return;
    const v = parseInt(input("in-history-limit").value, 10);
    if (Number.isFinite(v) && v >= 0) {
      settings.history_limit = v;
      scheduleSave();
    }
  });
  input("in-restore-clipboard").addEventListener("change", () => {
    if (!settings) return;
    settings.restore_clipboard = input("in-restore-clipboard").checked;
    scheduleSave();
  });
  input("in-live-caption").addEventListener("change", () => {
    if (!settings) return;
    settings.live_caption = input("in-live-caption").checked;
    scheduleSave();
  });
  input("in-llm-context").addEventListener("change", () => {
    if (!settings) return;
    settings.llm_context = input("in-llm-context").checked;
    scheduleSave();
  });
  input("in-autostart").addEventListener("change", () => {
    if (!settings) return;
    settings.autostart = input("in-autostart").checked;
    scheduleSave();
  });
}

// ---------------------------------------------------------------------------
// stt section: downloads, storage and the model comparison (v0.20)
// ---------------------------------------------------------------------------

/** What a download is, for the downloads card. */
function downloadLabel(p: DownloadProgressPayload): string {
  switch (p.kind) {
    case "server":
      return t("dl.runtime", "whisper.cpp");
    case "qwen-server":
      return t("dl.runtime", "llama.cpp");
    case "crisp-server":
      return t("dl.runtime", "CrispASR");
    case "speech-server":
      return t("dl.runtime", "speech.cpp");
    case "npu":
      return t("onboard.stepNpu");
    case "qwen-model":
      return qwenModelLabel(p.name);
    case "crisp-model":
      return crispModelLabel(p.name);
    case "speech-model":
      return speechModelLabel(p.name);
    default:
      return `whisper ${p.name}`;
  }
}

/** Every download in progress, wherever it was started. */
function renderDownloads(): void {
  const host = $("dl-list");
  host.textContent = "";
  for (const [key, p] of activeDownloads) {
    const item = el("div", "dl-item");
    item.appendChild(el("div", "dl-name", downloadLabel(p)));
    item.appendChild(buildProgressEl(key));
    host.appendChild(item);
  }
  $("dl-empty").hidden = activeDownloads.size > 0;
}

interface StorageItem {
  family: "whisper" | "qwen" | "crisp" | "speech";
  id: string;
  label: string;
  mb: number;
  inUse: boolean;
}

function storageItems(): StorageItem[] {
  const s = setupStatus;
  if (!s || !settings) return [];
  const engine = settings.stt.engine;
  const items: StorageItem[] = [];
  const whisperInUse = engine === "local" && s.model_path ? modelNameFromPath(s.model_path) : "";
  for (const m of s.models.filter((m) => m.installed)) {
    items.push({ family: "whisper", id: m.name, label: `whisper ${m.name}`, mb: m.size_mb, inUse: m.name === whisperInUse });
  }
  for (const m of s.qwen.models.filter((m) => m.installed)) {
    items.push({
      family: "qwen",
      id: m.id,
      label: qwenModelLabel(m.id),
      mb: m.size_mb,
      inUse: engine === "qwen" && settings.stt.qwen.model === m.id,
    });
  }
  for (const m of s.crisp.models.filter((m) => m.installed)) {
    items.push({ family: "crisp", id: m.id, label: crispModelLabel(m.id), mb: m.size_mb, inUse: engine === m.id });
  }
  for (const m of s.speech.models.filter((m) => m.installed)) {
    items.push({ family: "speech", id: m.id, label: speechModelLabel(m.id), mb: m.size_mb, inUse: engine === m.id });
  }
  return items.sort((a, b) => b.mb - a.mb);
}

function renderStorage(): void {
  const items = storageItems();
  const totalMb = items.reduce((n, it) => n + it.mb, 0);
  $("storage-total").textContent = t("storage.total", formatBytes(totalMb * 1024 * 1024));
  const barEl = $("storage-bar");
  barEl.textContent = "";
  items.forEach((it, i) => {
    const seg = el("span", `storage-seg storage-seg-${i % 4}`);
    seg.style.width = totalMb > 0 ? `${(it.mb / totalMb) * 100}%` : "0";
    seg.title = it.label;
    barEl.appendChild(seg);
  });
  barEl.hidden = items.length === 0;
  const host = $("storage-list");
  host.textContent = "";
  items.forEach((it, i) => {
    const row = el("div", "storage-item");
    const name = el("span", "storage-name");
    name.appendChild(el("span", `storage-dot storage-seg-${i % 4}`));
    name.appendChild(document.createTextNode(it.label));
    row.appendChild(name);
    const right = el("span", "storage-right");
    right.appendChild(el("span", "storage-size", formatBytes(it.mb * 1024 * 1024)));
    if (it.inUse) {
      right.appendChild(el("span", "storage-inuse", t("storage.inUse")));
    } else {
      const del = el("button", "btn btn-sm btn-ghost storage-del", t("storage.delete")) as HTMLButtonElement;
      del.type = "button";
      del.addEventListener("click", () => void deleteModel(it));
      right.appendChild(del);
    }
    row.appendChild(right);
    host.appendChild(row);
  });
  $("storage-empty").hidden = items.length > 0;
}

async function deleteModel(it: StorageItem): Promise<void> {
  const ok = await confirmDialog(t("storage.confirm", it.label, formatBytes(it.mb * 1024 * 1024)), t("storage.delete"), true);
  if (!ok) return;
  try {
    await invoke("delete_model", { family: it.family, id: it.id });
    toast(t("storage.deleted", it.label));
  } catch (e: unknown) {
    toast(errText(e), true);
  }
  await refreshSetupStatus();
}

/** Rows ticked for the comparison; empty until the user picks (then all ready ones). */
const compareSel = new Set<string>();
let compareTouched = false;
let compareRunning = false;
let compareStep = 0;
let lastRecordingSecs: number | null = null;
interface CompareRow {
  name: string;
  choice: EngineChoice | null;
  text: string;
  ms: number;
  error: string | null;
}
let compareResults: CompareRow[] = [];

/** Models that can take part: installed ones, and the cloud API when it is set up. */
function compareCandidates(): (EngineChoice | null)[] {
  const out: (EngineChoice | null)[] = ENGINE_CHOICES.filter((c) => choiceAvailable(c) && choicePending(c).length === 0);
  if (cloudConfigured()) out.push(null);
  return out;
}

async function refreshLastRecording(): Promise<void> {
  try {
    lastRecordingSecs = await invoke<number | null>("last_recording_secs");
  } catch {
    lastRecordingSecs = null;
  }
  renderCompare();
}

/** Characters of `text` that are not in its longest common subsequence with `ref`. */
function diffMarks(ref: string, text: string): boolean[] {
  const a = [...ref];
  const b = [...text];
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const marks = new Array<boolean>(b.length).fill(true);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      marks[j] = false;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return marks;
}

/** The text with the parts that differ from `ref` marked. */
function diffText(ref: string, text: string): HTMLElement {
  const span = el("span", "cmp-text");
  const chars = [...text];
  const marks = ref ? diffMarks(ref, text) : chars.map(() => false);
  let run = "";
  let runMarked = false;
  const flush = (): void => {
    if (!run) return;
    span.appendChild(runMarked ? el("mark", "cmp-diff", run) : document.createTextNode(run));
    run = "";
  };
  chars.forEach((ch, k) => {
    if (marks[k] !== runMarked) {
      flush();
      runMarked = marks[k];
    }
    run += ch;
  });
  flush();
  return span;
}

function renderCompare(): void {
  if (!settings) return;
  const cands = compareCandidates();
  if (!compareTouched) {
    compareSel.clear();
    for (const c of cands.slice(0, 4)) compareSel.add(choiceKey(c));
  }
  const picks = $("cmp-picks");
  picks.textContent = "";
  for (const c of cands) {
    const k = choiceKey(c);
    const on = compareSel.has(k);
    const chip = el("button", `cmp-chip${on ? " is-on" : ""}`, `${on ? "✓" : "+"} ${c ? c.name : t("stt.engineCloud")}`) as HTMLButtonElement;
    chip.type = "button";
    chip.setAttribute("aria-pressed", String(on));
    chip.disabled = compareRunning;
    chip.addEventListener("click", () => {
      compareTouched = true;
      if (on) compareSel.delete(k);
      else compareSel.add(k);
      renderCompare();
    });
    picks.appendChild(chip);
  }
  $("cmp-none").hidden = cands.length > 0;
  const chosen = cands.filter((c) => compareSel.has(choiceKey(c)));
  const run = $("btn-compare") as HTMLButtonElement;
  run.disabled = compareRunning || lastRecordingSecs === null || chosen.length === 0;
  run.textContent = compareRunning
    ? t("cmp.running", String(compareStep + 1), String(chosen.length))
    : lastRecordingSecs === null
      ? t("cmp.run", "—")
      : t("cmp.run", lastRecordingSecs.toFixed(1));
  $("cmp-no-recording").hidden = lastRecordingSecs !== null;

  const host = $("cmp-results");
  host.textContent = "";
  host.hidden = compareResults.length === 0;
  if (!compareResults.length) return;
  // the reference: the model in use when it took part, else the first
  const refRow = compareResults.find((r) => (r.choice ? isChoiceActive(r.choice) : settings?.stt.engine === "cloud")) ?? compareResults[0];
  for (const r of compareResults) {
    const row = el("div", "cmp-row");
    const name = el("span", "cmp-name", r.name);
    if (r === refRow) name.appendChild(el("span", "cmp-ref", t("cmp.reference")));
    row.appendChild(name);
    if (r.error) row.appendChild(el("span", "cmp-text cmp-error", tMsg(r.error)));
    else row.appendChild(diffText(r === refRow ? "" : refRow.text, r.text));
    row.appendChild(el("span", "cmp-time", r.error ? "—" : t("stt.seconds", (r.ms / 1000).toFixed(2))));
    const use = el("button", "btn btn-sm", t("cmp.useThis")) as HTMLButtonElement;
    use.type = "button";
    const active = r.choice ? isChoiceActive(r.choice) : settings.stt.engine === "cloud";
    use.disabled = active || !!r.error || quickSetupRunning;
    use.addEventListener("click", () => void useChoice(r.choice));
    row.appendChild(use);
    host.appendChild(row);
  }
}

async function runCompare(): Promise<void> {
  if (compareRunning || !settings) return;
  const chosen = compareCandidates().filter((c) => compareSel.has(choiceKey(c)));
  if (!chosen.length) return;
  compareRunning = true;
  compareStep = 0;
  compareResults = [];
  renderCompare();
  try {
    const res = await invoke<{ engine: string; qwen_model: string | null; text: string; ms: number; error: string | null }[]>(
      "compare_last",
      { choices: chosen.map((c) => ({ engine: c ? c.engine : "cloud", qwen_model: c ? (choiceModel(c) ?? null) : null })) },
    );
    compareResults = res.map((r, i) => ({
      name: chosen[i] ? chosen[i]!.name : t("stt.engineCloud"),
      choice: chosen[i],
      text: r.text,
      ms: r.ms,
      error: r.error,
    }));
  } catch (e: unknown) {
    toast(errText(e), true);
  } finally {
    compareRunning = false;
    renderCompare();
    void refreshSetupStatus();
  }
}

function wireModelHub(): void {
  $("btn-compare").addEventListener("click", () => void runCompare());
}

// ---------------------------------------------------------------------------
// setup section
// ---------------------------------------------------------------------------

function downloadKey(kind: string, name: string): string {
  return `${kind}:${name}`;
}

const ACCEL_LABEL_KEYS: Record<string, string> = {
  auto: "stt.accelAuto",
  cuda: "stt.accelCuda",
  vulkan: "stt.accelVulkan",
  npu: "stt.accelNpu",
  openvino: "stt.accelOpenvino",
  cpu: "stt.accelCpu",
};

/** Short, untranslated build names for buttons and the resolved-device line. */
const ACCEL_SHORT: Record<string, string> = { cuda: "CUDA", vulkan: "Vulkan", npu: "NPU", openvino: "Intel NPU", cpu: "CPU" };

const BACKEND_BADGE_KEYS: Record<string, string> = {
  cuda: "setup.backendCuda",
  vulkan: "setup.backendVulkan",
  npu: "setup.backendNpu",
  openvino: "setup.backendOpenvino",
  cpu: "setup.backendCpu",
};

/** Mirror of `hw::build_satisfies`: CPU runs on the CUDA/Vulkan/OpenVINO builds too. */
function buildSatisfies(installed: string, wanted: string): boolean {
  return (
    installed === wanted ||
    (wanted === "cpu" && (installed === "cuda" || installed === "vulkan" || installed === "openvino"))
  );
}

/** Accelerator selector + detected-hardware line inside the server card (v0.9). */
function renderAccel(s: SetupStatus): void {
  const select = $("in-local-accel") as HTMLSelectElement;
  const current = settings?.stt.local.accel || "auto";
  const options = s.accel_options.length ? s.accel_options : ["auto", "cpu"];
  select.replaceChildren(
    ...options.map((v) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = t(ACCEL_LABEL_KEYS[v] ?? "stt.accelAuto");
      return opt;
    }),
  );
  select.value = options.includes(current) ? current : "auto";

  const resolved = accelDevice(s.effective_accel);
  $("accel-hint").textContent = `${t("stt.accelDetected", foundHardware(s.hw))} → ${resolved}`;
}

/** whisper-server card at the top of the local STT panel (was the Setup section). */
function renderServerCard(): void {
  const s = setupStatus;
  const serverBadge = $("server-badge");
  const backendBadge = $("server-backend-badge");
  const buildHint = $("server-build-hint");
  const serverPath = $("server-path");
  const installBtn = $("btn-install-server") as HTMLButtonElement;
  const npuRow = $("npu-cache-row");

  if (!s) {
    serverBadge.textContent = t("setup.checking");
    serverBadge.className = "badge";
    backendBadge.hidden = true;
    buildHint.hidden = true;
    npuRow.hidden = true;
    serverPath.textContent = "—";
    installBtn.disabled = true;
    return;
  }

  serverBadge.textContent = s.server_installed ? t("common.installed") : t("common.notInstalled");
  serverBadge.className = `badge${s.server_installed ? " ok" : ""}`;
  serverPath.textContent = s.server_path || "—";
  renderAccel(s);

  // Which build is installed, and whether the selected accelerator needs a
  // different one (the backend also fetches it on its own after a change).
  const wanted = s.effective_accel;
  const backend = s.server_backend || "cpu";
  backendBadge.hidden = !s.server_installed;
  backendBadge.textContent = t(BACKEND_BADGE_KEYS[backend] ?? "setup.backendCpu");
  backendBadge.className = `badge${backend !== "cpu" ? " accent" : ""}`;
  const offerBuild = s.server_installed && !buildSatisfies(backend, wanted);
  const wantedLabel = ACCEL_SHORT[wanted] ?? "CPU";
  buildHint.hidden = !offerBuild;
  buildHint.textContent = offerBuild ? t("setup.buildHint", wantedLabel) : "";
  installBtn.textContent = offerBuild
    ? t("setup.installBuild", wantedLabel)
    : s.server_installed
      ? t("setup.reinstall")
      : t("setup.install");
  installBtn.className = `btn btn-sm${offerBuild || !s.server_installed ? " btn-primary" : ""}`;
  installBtn.disabled = activeDownloads.has(downloadKey("server", "whisper-server"));

  npuRow.hidden = !(needsEncoderCache(wanted) && s.model_installed && !s.npu_cache_ready);
  ($("btn-install-npu") as HTMLButtonElement).disabled = activeDownloads.has(
    downloadKey("npu", "npu-encoder"),
  );
}

async function startNpuCacheDownload(): Promise<void> {
  const key = downloadKey("npu", "npu-encoder");
  activeDownloads.set(key, { kind: "npu", name: "npu-encoder", downloaded: 0, total: 0, done: false });
  const wrap = $("npu-progress");
  wrap.hidden = false;
  wrap.classList.add("indeterminate");
  ($("btn-install-npu") as HTMLButtonElement).disabled = true;
  try {
    await invoke("download_npu_cache");
  } catch (e: unknown) {
    // If the key is gone, a download-progress done/error event already
    // handled (and toasted) this failure — don't toast twice.
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    wrap.hidden = true;
    ($("btn-install-npu") as HTMLButtonElement).disabled = false;
    if (stillPending) toast(t("setup.npuCacheFailed", errText(e)), true);
  }
}

function buildProgressEl(key: string): HTMLElement {
  const wrap = el("div", "progress");
  wrap.dataset.downloadKey = key;
  wrap.hidden = !activeDownloads.has(key);
  wrap.appendChild(el("div", "progress-bar"));
  wrap.appendChild(el("span", "progress-text"));
  const current = activeDownloads.get(key);
  if (current) applyProgress(wrap, current);
  return wrap;
}

function applyProgress(wrap: HTMLElement, p: DownloadProgressPayload): void {
  const bar = wrap.querySelector<HTMLElement>(".progress-bar");
  const text = wrap.querySelector<HTMLElement>(".progress-text");
  if (!bar || !text) return;
  wrap.hidden = false;
  if (p.total > 0) {
    wrap.classList.remove("indeterminate");
    const pct = Math.min(100, (p.downloaded / p.total) * 100);
    bar.style.width = `${pct.toFixed(1)}%`;
    text.textContent = `${formatBytes(p.downloaded)} / ${formatBytes(p.total)} (${pct.toFixed(0)}%)`;
  } else {
    wrap.classList.add("indeterminate");
    text.textContent = formatBytes(p.downloaded);
  }
}

async function startServerDownload(): Promise<void> {
  const key = downloadKey("server", "whisper-server");
  activeDownloads.set(key, {
    kind: "server",
    name: "whisper-server",
    downloaded: 0,
    total: 0,
    done: false,
  });
  const wrap = $("server-progress");
  wrap.dataset.downloadKey = key;
  wrap.hidden = false;
  wrap.classList.add("indeterminate");
  ($("btn-install-server") as HTMLButtonElement).disabled = true;
  try {
    await invoke("download_whisper_server");
  } catch (e: unknown) {
    // If the key is gone, a download-progress done/error event already
    // handled (and toasted) this failure — don't toast twice.
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    wrap.hidden = true;
    ($("btn-install-server") as HTMLButtonElement).disabled = false;
    if (stillPending) toast(t("setup.serverInstallFailed", errText(e)), true);
  }
}

async function startModelDownload(name: string): Promise<void> {
  const key = downloadKey("model", name);
  activeDownloads.set(key, {
    kind: "model",
    name,
    downloaded: 0,
    total: 0,
    done: false,
  });
  renderSttModelList();
  try {
    await invoke("download_model", { model: name });
  } catch (e: unknown) {
    // If the key is gone, a download-progress done/error event already
    // handled (and toasted) this failure — don't toast twice.
    const stillPending = activeDownloads.has(key);
    activeDownloads.delete(key);
    renderSttModelList();
    if (stillPending) toast(t("setup.modelDownloadFailed", name, errText(e)), true);
  }
}

/** The activeDownloads key of a progress event. */
function progressKey(p: DownloadProgressPayload): string {
  // server events carry the asset file name; their key is fixed
  const name =
    p.kind === "server"
      ? "whisper-server"
      : p.kind === "qwen-server"
        ? "llama-server"
        : p.kind === "crisp-server"
          ? "crispasr"
          : p.kind === "speech-server"
            ? "speechcpp"
            : p.name;
  return downloadKey(p.kind, name);
}

function onDownloadProgress(p: DownloadProgressPayload): void {
  const key = progressKey(p);
  if (p.kind === "crisp-server" || p.kind === "crisp-model") {
    onCrispDownloadProgress(p, key);
    return;
  }
  if (p.kind === "speech-server" || p.kind === "speech-model") {
    onSpeechDownloadProgress(p, key);
    return;
  }
  if (p.kind === "qwen-server" || p.kind === "qwen-model") {
    onQwenDownloadProgress(p, key);
    return;
  }
  if (p.done) {
    activeDownloads.delete(key);
    if (p.error) {
      toast(
        p.kind === "server"
          ? t("setup.serverInstallFailed", tMsg(p.error))
          : p.kind === "npu"
            ? t("setup.npuCacheFailed", tMsg(p.error))
            : t("setup.modelDownloadFailed", p.name, tMsg(p.error)),
        true,
      );
    } else {
      toast(
        p.kind === "server"
          ? t("setup.serverInstalled")
          : p.kind === "npu"
            ? t("setup.npuCacheDownloaded")
            : t("setup.modelDownloaded", p.name),
      );
    }
    if (p.kind === "server" || p.kind === "npu") {
      $(p.kind === "server" ? "server-progress" : "npu-progress").hidden = true;
    }
    void refreshSetupStatus();
    return;
  }
  activeDownloads.set(key, p);
  // the home setup card shows the same downloads as its steps
  const onboardBar = document.querySelector<HTMLElement>(
    `#onboard-steps .progress[data-download-key="${key}"]`,
  );
  if (onboardBar) applyProgress(onboardBar, p);
  if (p.kind === "server" || p.kind === "npu") {
    // the server build and the NPU encoder can download at the same time,
    // each with its own bar
    applyProgress($(p.kind === "server" ? "server-progress" : "npu-progress"), p);
    const btn = p.kind === "server" ? "btn-install-server" : "btn-install-npu";
    ($(btn) as HTMLButtonElement).disabled = true;
  } else {
    const wrap = document.querySelector<HTMLElement>(
      `#stt-model-list .progress[data-download-key="${key}"]`,
    );
    if (wrap) {
      applyProgress(wrap, p);
    } else {
      renderSttModelList();
    }
  }
}

function onQwenDownloadProgress(p: DownloadProgressPayload, key: string): void {
  const isServer = p.kind === "qwen-server";
  if (p.done) {
    activeDownloads.delete(key);
    if (p.error) {
      toast(
        isServer
          ? t("setup.serverInstallFailed", tMsg(p.error))
          : t("setup.modelDownloadFailed", qwenModelLabel(p.name), tMsg(p.error)),
        true,
      );
    } else {
      toast(isServer ? t("setup.qwenServerInstalled") : t("setup.modelDownloaded", qwenModelLabel(p.name)));
    }
    if (isServer) $("qwen-server-progress").hidden = true;
    void refreshSetupStatus();
    return;
  }
  activeDownloads.set(key, p);
  const onboardBar = document.querySelector<HTMLElement>(`#onboard-steps .progress[data-download-key="${key}"]`);
  if (onboardBar) applyProgress(onboardBar, p);
  if (isServer) {
    applyProgress($("qwen-server-progress"), p);
    ($("btn-qwen-install-server") as HTMLButtonElement).disabled = true;
  } else {
    const wrap = document.querySelector<HTMLElement>(`#qwen-model-list .progress[data-download-key="${key}"]`);
    if (wrap) applyProgress(wrap, p);
    else renderQwenPanel();
  }
}

function onCrispDownloadProgress(p: DownloadProgressPayload, key: string): void {
  const isServer = p.kind === "crisp-server";
  if (p.done) {
    activeDownloads.delete(key);
    if (p.error) {
      toast(
        isServer
          ? t("setup.serverInstallFailed", tMsg(p.error))
          : t("setup.modelDownloadFailed", crispModelLabel(p.name), tMsg(p.error)),
        true,
      );
    } else {
      toast(isServer ? t("setup.crispServerInstalled") : t("setup.modelDownloaded", crispModelLabel(p.name)));
    }
    if (isServer) $("crisp-server-progress").hidden = true;
    void refreshSetupStatus();
    return;
  }
  activeDownloads.set(key, p);
  const onboardBar = document.querySelector<HTMLElement>(`#onboard-steps .progress[data-download-key="${key}"]`);
  if (onboardBar) applyProgress(onboardBar, p);
  if (isServer) {
    applyProgress($("crisp-server-progress"), p);
    ($("btn-crisp-install-server") as HTMLButtonElement).disabled = true;
  } else {
    const wrap = document.querySelector<HTMLElement>(`#crisp-model-list .progress[data-download-key="${key}"]`);
    if (wrap) applyProgress(wrap, p);
    else renderCrispPanel();
  }
}

async function refreshSetupStatus(): Promise<void> {
  try {
    setupStatus = await invoke<SetupStatus>("setup_status");
  } catch {
    setupStatus = null;
  }
  renderServerCard();
  renderSttModelList();
  renderQwenPanel();
  renderCrispPanel();
  renderSpeechPanel();
  renderEngineCompare();
  renderOnboard();
  renderStorage();
  renderCompare();
  renderHomeStatus();
}

function wireServerCard(): void {
  $("btn-install-server").addEventListener("click", () => void startServerDownload());
  $("btn-install-npu").addEventListener("click", () => void startNpuCacheDownload());
  // Save right away (not debounced) so setup_status reflects the choice and
  // the backend starts fetching a matching build if one is needed (v0.9).
  $("in-local-accel").addEventListener("change", async () => {
    if (!settings) return;
    const v = ($("in-local-accel") as HTMLSelectElement).value;
    settings.stt.local.accel = v;
    settings.stt.local.gpu = v !== "cpu";
    try {
      await persistSettings();
    } catch (e: unknown) {
      toast(errText(e), true);
    }
    void refreshSetupStatus();
  });
  $("btn-open-config").addEventListener("click", async () => {
    try {
      await invoke("open_config_dir");
    } catch (e: unknown) {
      toast(errText(e), true);
    }
  });
}

// ---------------------------------------------------------------------------
// update section
// ---------------------------------------------------------------------------

async function openUpdateUrl(url: string): Promise<void> {
  try {
    await invoke("open_url", { url });
  } catch (e: unknown) {
    toast(errText(e), true);
  }
}

function renderUpdateSection(): void {
  if (!settings) return;
  input("in-auto-check").checked = settings.update.auto_check;
  renderUpdateResult();
}

/** True while install_update runs; both update buttons stay disabled. */
let updateInstalling = false;
/** Set after a failed install so the download-page fallback becomes visible. */
let updateInstallFailed = false;

function formatProgress(p: UpdateProgressPayload): string {
  if (p.phase === "install") return t("update.installing");
  const done = p.downloaded ?? 0;
  if (p.total && p.total > 0) {
    return t("update.downloading", `${Math.min(100, Math.round((done / p.total) * 100))}%`);
  }
  return t("update.downloading", `${(done / (1024 * 1024)).toFixed(1)} MB`);
}

function setUpdateButtonsDisabled(disabled: boolean): void {
  for (const id of [
    "btn-banner-install",
    "btn-banner-open",
    "btn-install-update",
    "btn-open-download",
    "btn-check-update",
  ]) {
    ($(id) as HTMLButtonElement).disabled = disabled;
  }
}

/**
 * One-click update (SPEC v0.6): the backend downloads, verifies and installs
 * the latest release and relaunches; the UI only mirrors `update-progress`.
 * On failure the download-page buttons appear as a manual fallback.
 */
async function startInstallUpdate(): Promise<void> {
  if (updateInstalling) return;
  updateInstalling = true;
  updateInstallFailed = false;
  setUpdateButtonsDisabled(true);
  // a retry hides the fallback from the previous failure
  ($("btn-banner-open") as HTMLButtonElement).hidden = true;
  ($("btn-open-download") as HTMLButtonElement).hidden = true;
  const initial = t("update.downloading", "0%");
  $("update-install-result").className = "test-result";
  $("update-install-result").textContent = initial;
  $("update-banner-text").textContent = initial;
  try {
    await invoke("install_update");
    // On success the process is replaced (Windows: installer, Linux: restart).
  } catch (e: unknown) {
    updateInstalling = false;
    updateInstallFailed = true;
    setUpdateButtonsDisabled(false);
    const msg = errText(e);
    $("update-install-result").classList.add("err");
    $("update-install-result").textContent = `✗ ${msg}`;
    toast(msg, true);
    renderUpdateResult();
    if (bannerInfo) {
      $("update-banner-text").textContent = t("update.available", bannerInfo.latest);
      ($("btn-banner-open") as HTMLButtonElement).hidden = false;
    }
  }
}

function renderUpdateResult(): void {
  const panel = $("update-result");
  if (!updateInfo) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const title = $("update-result-title");
  if (updateInfo.update_available) {
    title.textContent = t("update.available", updateInfo.latest);
    title.className = "update-result-title is-new";
  } else {
    title.textContent = t("update.upToDate", updateInfo.latest);
    title.className = "update-result-title";
  }
  // Release notes are untrusted remote content — textContent only, never HTML.
  $("update-notes").textContent = updateInfo.notes;
  $("update-notes-wrap").hidden = updateInfo.notes.trim() === "";
  ($("btn-install-update") as HTMLButtonElement).hidden = !updateInfo.update_available;
  ($("btn-open-download") as HTMLButtonElement).hidden =
    !(updateInfo.update_available && updateInstallFailed);
}

function showUpdateBanner(info: UpdateInfo): void {
  bannerInfo = info;
  $("update-banner-text").textContent = t("update.available", info.latest);
  $("update-banner").hidden = false;
  // the sidebar badge stays until the app is updated (the banner can be closed)
  const badge = $("nav-update-badge");
  badge.textContent = `v${info.latest}`;
  badge.hidden = false;
}

/** A newer release found by the backend (startup, every 6 h, or the check button) (v0.12.1). */
function onUpdateAvailable(info: UpdateInfo): void {
  if (!info.update_available) return;
  updateInfo = info;
  renderUpdateResult();
  showUpdateBanner(info);
  showUpdateDialog(info);
}

function wireUpdateSection(): void {
  const checkBtn = $("btn-check-update") as HTMLButtonElement;
  const checkResult = $("update-check-result");
  checkBtn.addEventListener("click", async () => {
    checkBtn.disabled = true;
    checkResult.className = "test-result";
    checkResult.textContent = t("update.checking");
    try {
      await doSave();
      updateInfo = await invoke<UpdateInfo>("check_update");
      checkResult.textContent = "";
      renderUpdateResult();
    } catch (e: unknown) {
      checkResult.classList.add("err");
      checkResult.textContent = `✗ ${errText(e)}`;
    } finally {
      checkBtn.disabled = false;
    }
  });

  $("btn-open-download").addEventListener("click", () => {
    if (updateInfo) void openUpdateUrl(updateInfo.url);
  });
  $("btn-install-update").addEventListener("click", () => {
    void startInstallUpdate();
  });

  $("btn-banner-install").addEventListener("click", () => {
    void startInstallUpdate();
  });
  $("btn-banner-open").addEventListener("click", () => {
    if (bannerInfo) void openUpdateUrl(bannerInfo.url);
  });
  void listen<UpdateProgressPayload>("update-progress", (event) => {
    if (!updateInstalling) return;
    const text = formatProgress(event.payload);
    $("update-install-result").textContent = text;
    $("update-banner-text").textContent = text;
  });
  $("btn-banner-close").addEventListener("click", () => {
    $("update-banner").hidden = true;
    bannerInfo = null;
  });

  input("in-auto-check").addEventListener("change", () => {
    if (!settings) return;
    settings.update.auto_check = input("in-auto-check").checked;
    scheduleSave();
  });
}

/** Silent auto-check at startup (SPEC): failures are ignored; a newer version
 * shows a dismissible banner on the home section. */
async function autoCheckUpdate(): Promise<void> {
  try {
    const info = await invoke<UpdateInfo>("check_update");
    updateInfo = info;
    renderUpdateResult();
    if (info.update_available) {
      showUpdateBanner(info);
      showUpdateDialog(info);
    }
  } catch {
    // silent by contract
  }
}

/** Shown once per detected version (v0.9.4); "install" runs startInstallUpdate via wireDialogs. */
let updateDialogShownFor = "";
function showUpdateDialog(info: UpdateInfo): void {
  if (updateDialogShownFor === info.latest || updateInstalling) return;
  updateDialogShownFor = info.latest;
  const dlg = $("update-dialog") as HTMLDialogElement;
  $("update-dialog-text").textContent = t("update.available", info.latest);
  const notes = $("update-dialog-notes");
  notes.textContent = info.notes; // untrusted → textContent only (SPEC)
  notes.hidden = info.notes.trim() === "";
  dlg.returnValue = "";
  dlg.showModal();
}

// ---------------------------------------------------------------------------
// full re-render
// ---------------------------------------------------------------------------

function renderAll(): void {
  if (!settings) return;
  renderHome();
  renderSttSection();
  renderProviderList();
  renderModeList();
  renderGeneralSection();
  renderServerCard();
  renderUpdateSection();
}

/**
 * Switch the UI language in place: re-translate static DOM, then re-render all
 * dynamically built strings. Input values are re-read from the live `settings`
 * object (which already holds any pending edits), so nothing is lost.
 */
function applyLanguage(code: string): void {
  setLang(code);
  applyDom();
  setStatusPill(lastStatusPayload);
  renderAll();
  renderHistoryList();
  renderGlossary();
  // Persistent one-shot result lines cannot be re-translated (they hold
  // free-form past results) — clear them instead of showing stale language.
  for (const id of ["stt-test-result", "update-check-result"]) {
    const node = document.getElementById(id);
    if (node) node.textContent = "";
  }
  if (bannerInfo) {
    $("update-banner-text").textContent = t("update.available", bannerInfo.latest);
  }
}

/**
 * Resolve a ui_lang SETTING value ("" = auto → ask the backend for the OS
 * locale) and apply it. Falls back to the current language on failure.
 */
async function applyLanguageSetting(value: string): Promise<void> {
  let code = value;
  if (!code) {
    try {
      code = await invoke<string>("get_ui_lang");
    } catch {
      code = getLang();
    }
  }
  if (code !== getLang()) {
    applyLanguage(code);
  } else {
    renderAll();
  }
}

// ---------------------------------------------------------------------------
// events + init
// ---------------------------------------------------------------------------

async function setupListeners(): Promise<void> {
  await listen<StatusChangedPayload>("status-changed", (event) => {
    setStatusPill(event.payload);
  });

  await listen<Settings>("settings-changed", (event) => {
    // Adopt active_mode_id unconditionally first — the tray changes it
    // autonomously, and the echo suppression below must never swallow it.
    if (settings && event.payload.active_mode_id !== settings.active_mode_id) {
      settings.active_mode_id = event.payload.active_mode_id;
      renderHomeModes();
      renderModeList();
    }
    // Ignore echoes of our own recent saves, and no-op updates (compared with
    // active_mode_id stripped). Keep the current settings object so live input
    // closures (provider/mode cards) stay valid.
    const incoming = snapshotKey(event.payload);
    if (savedSnapshots.includes(incoming) || (settings && incoming === snapshotKey(settings))) {
      return;
    }
    // Pending local edits (debounced save armed, or a dirty API key not yet
    // blurred): don't wholesale-replace; active_mode_id was already merged.
    const hasPendingEdits = saveTimer !== undefined || apiKeyDirty;
    if (hasPendingEdits && settings) {
      return;
    }
    settings = event.payload;
    recordSavedSnapshot(incoming);
    // "" = auto: resolve via backend, then re-render either way.
    void applyLanguageSetting(settings.ui_lang);
  });

  await listen<null>("history-updated", () => {
    void refreshHistory();
    // a new dictation is what the model comparison runs on
    void refreshLastRecording();
  });
  await listen<null>("dictionary-updated", () => {
    void refreshDictionary();
  });

  // whisper-server started / stopped: the home status card shows it
  await listen<boolean>("server-state", () => {
    void refreshSetupStatus();
  });

  await listen<UpdateInfo>("update-available", (event) => {
    onUpdateAvailable(event.payload);
  });

  // tray menu "Update to vX": open the dialog even if it was shown before
  await listen<UpdateInfo>("update-open-dialog", (event) => {
    updateDialogShownFor = "";
    onUpdateAvailable(event.payload);
  });

  await listen<DownloadProgressPayload>("download-progress", (event) => {
    onDownloadProgress(event.payload);
    // v0.20: the model list's rows and the downloads card show every download
    if (!event.payload.done) onRowDownloadProgress(progressKey(event.payload));
    renderDownloads();
  });

  await listen<number>("compare-progress", (event) => {
    compareStep = event.payload;
    renderCompare();
  });
}

async function init(): Promise<void> {
  setupNav();
  wireSttSection();
  wireLlmSection();
  wireModesSection();
  wireHistorySection();
  wireDictionarySection();
  wireGeneralSection();
  wireServerCard();
  wireQwenPanel();
  wireCrispPanel();
  wireSpeechPanel();
  wireOnboard();
  wireModelHub();
  wireUpdateSection();
  wireDialogs();

  $("btn-record-test").addEventListener("click", async () => {
    try {
      await invoke("toggle_recording");
    } catch (e: unknown) {
      toast(errText(e), true);
    }
  });

  $("btn-quit").addEventListener("click", async () => {
    if (!(await confirmDialog(t("quit.confirm"), t("sidebar.quit"), true))) return;
    try {
      await invoke("quit_app");
    } catch (e: unknown) {
      toast(errText(e), true);
    }
  });

  await setupListeners();

  try {
    settings = await invoke<Settings>("get_settings");
    recordSavedSnapshot(snapshotKey(settings));
    // ui_lang "" means auto — ask the backend for the OS-resolved code.
    let lang = settings.ui_lang;
    if (!lang) {
      try {
        lang = await invoke<string>("get_ui_lang");
      } catch {
        lang = "en";
      }
    }
    setLang(lang);
  } catch (e: unknown) {
    toast(t("err.loadSettings", errText(e)), true);
  }
  applyDom();

  try {
    const version = await getVersion();
    $("app-version").textContent = `v${version}`;
    $("update-current-version").textContent = `v${version}`;
  } catch {
    // non-fatal: version chips stay empty
  }

  try {
    const status = await invoke<string>("get_status");
    setStatusPill({ status: status as AppStatus });
  } catch {
    setStatusPill({ status: "idle" });
  }

  // Errors that happened before this page could listen (e.g. the saved hotkey
  // is taken by another app at startup).
  try {
    const startupError = await invoke<string | null>("get_startup_error");
    if (startupError) toast(tMsg(startupError), true);
  } catch {
    // non-fatal
  }

  renderAll();
  void refreshHistory();
  void refreshDictionary();
  void refreshSetupStatus();
  void refreshLastRecording();

  // the backend may already know of a release (the window opens later than
  // its first check when started hidden)
  try {
    const known = await invoke<UpdateInfo | null>("get_available_update");
    if (known) onUpdateAvailable(known);
  } catch {
    // non-fatal
  }
  if (settings?.update.auto_check) {
    void autoCheckUpdate();
  }
}

window.addEventListener("DOMContentLoaded", () => {
  void init();
});
