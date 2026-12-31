// Shared types mirroring SPEC.md (backend contract). Field names must match exactly.

export type SttEngine = "local" | "cloud" | "qwen" | "parakeet" | "cohere" | "cohere-nano" | "haas" | "haas15" | "chibi" | "reazon";
export type PasteMode = "paste" | "clipboard";
export type ProviderKind = "anthropic" | "openai";
/** v0.3: "hold" = record while the hotkey is held (default), "toggle" = press to start/stop. */
export type HotkeyMode = "hold" | "toggle";

export interface LocalSttSettings {
  server_port: number;
  model_path: string;
  server_path: string;
  threads: number;
  /** Legacy v0.8 GPU switch; "auto" resolves to CPU when false. Kept in sync
   * with `accel` (accel !== "cpu"). */
  gpu: boolean;
  /** v0.9: "auto" | "cuda" | "vulkan" | "npu" | "cpu". */
  accel: string;
}

export interface CloudSttSettings {
  base_url: string;
  api_key: string;
  model: string;
}

/** Local Qwen3-ASR through llama-server (v0.12). */
export interface QwenSttSettings {
  model: string; // "0.6b" | "1.7b"
  server_port: number;
  threads: number;
  accel: string; // "auto" | "gpu" | "cpu"
}

/** Local CrispASR server (v0.14), shared by the "parakeet", "cohere" and "cohere-nano" engines. */
export interface CrispSttSettings {
  server_port: number;
  threads: number;
  accel: string; // "auto" | "gpu" | "cpu"
}

/** Local speech.cpp server (v0.18), shared by the "haas", "haas15", "chibi" and "reazon" engines. */
export type SpeechSttSettings = CrispSttSettings;

export interface SttSettings {
  engine: SttEngine;
  local: LocalSttSettings;
  cloud: CloudSttSettings;
  qwen: QwenSttSettings;
  crisp: CrispSttSettings;
  speech: SpeechSttSettings;
}

export interface LlmProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  api_key: string;
  model: string;
}

export interface LlmSettings {
  active_provider_id: string;
  providers: LlmProvider[];
}

export interface Mode {
  id: string;
  name: string;
  instruction: string;
  use_llm: boolean;
  enabled: boolean; // disabled = greyed out, cannot be the active mode (v0.9.4)
}

export interface UpdateSettings {
  auto_check: boolean;
  owner: string;
  repo: string;
}

export interface Settings {
  hotkey: string;
  hotkey_mode: HotkeyMode;
  language: string;
  /** UI display language code (one of the 12 SPEC codes). The backend
   * resolves "" (auto) to a concrete code before the frontend sees it. */
  ui_lang: string;
  update: UpdateSettings;
  active_mode_id: string;
  paste_mode: PasteMode;
  restore_clipboard: boolean;
  autostart: boolean;
  /** Show partial transcription in the HUD while recording (v0.5). */
  live_caption: boolean;
  /** Clipboard + recent dictations as word-choice hints for the LLM (v0.11). */
  llm_context: boolean;
  history_limit: number;
  stt: SttSettings;
  llm: LlmSettings;
  modes: Mode[];
  /** Default-mode set version; round-tripped untouched (v0.6). */
  modes_version: number;
}

/** Term dictionary entry (v0.12.5). */
export interface DictEntry {
  term: string;
  aliases: string[];
  source: "user" | "auto";
  hits: number;
  added: number;
  last_used: number;
}

export interface HistoryEntry {
  id: string;
  timestamp: number; // unix ms
  mode_id: string;
  raw_text: string;
  final_text: string;
}

export interface SetupModelInfo {
  name: string;
  installed: boolean;
  size_mb: number;
}

export interface SetupStatus {
  server_installed: boolean;
  server_path: string;
  model_installed: boolean;
  model_path: string;
  /** Absolute path of the managed models directory ({app_data}/models). */
  models_dir: string;
  models: SetupModelInfo[];
  /** NVIDIA driver present: the CUDA whisper-server build can run (v0.8). */
  gpu_available: boolean;
  /** Installed server build: "cuda" | "vulkan" | "npu" | "cpu" | "" (not installed). */
  server_backend: string;
  /** Detected accelerators (v0.9). */
  hw: Hardware;
  /** `stt.local.accel` values selectable on this platform. */
  accel_options: string[];
  /** What the saved settings resolve to: "cuda" | "vulkan" | "npu" | "cpu". */
  effective_accel: string;
  /** What "auto" picks on this hardware (v0.23). */
  auto_accel: string;
  /** NPU mode: the compiled encoder for the active model is on disk. */
  npu_cache_ready: boolean;
  /** Model the one-click setup installs for this machine (v0.9.1). */
  recommended_model: string;
  /** The managed whisper-server is running (model loaded) (v0.9.2). */
  server_running: boolean;
  last_save_error: string; // "" = last save succeeded (v0.9.5)
  qwen: QwenStatus;
  crisp: CrispStatus;
  /** speech.cpp (v0.18): same shape; `models[].id` is "haas" | "haas15" | "chibi" | "reazon". */
  speech: CrispStatus;
}

export interface QwenStatus {
  server_installed: boolean;
  server_path: string;
  /** The model chosen in `stt.qwen.model` is on disk. */
  model_installed: boolean;
  models: { id: string; installed: boolean; size_mb: number }[];
  server_running: boolean;
  /** "gpu" | "cpu" */
  effective_accel: string;
}

export interface CrispStatus {
  /** A CrispASR build exists for this platform (none for Windows arm64). */
  available: boolean;
  server_installed: boolean;
  server_path: string;
  /** One model per engine; `id` is the engine ("parakeet" | "cohere" | "cohere-nano"). */
  models: { id: string; installed: boolean; size_mb: number }[];
  server_running: boolean;
  /** "gpu" | "cpu" */
  effective_accel: string;
}

export interface Hardware {
  nvidia: boolean;
  amd_gpu: boolean;
  vulkan: boolean;
  npu: boolean;
  intel_npu: boolean; // Intel AI Boost (v0.10)
  gpus: string[];
  vram_mb: number; // largest present GPU, MiB (v0.16.1)
}

export type AppStatus =
  | "idle"
  | "recording"
  | "transcribing"
  | "polishing"
  | "done"
  | "error";

export interface StatusChangedPayload {
  status: AppStatus;
  message?: string;
}

export interface LevelPayload {
  rms: number; // 0.0 - 1.0
}

/** `caption` event (v0.5): partial transcription of the current recording. */
export interface CaptionPayload {
  text: string;
}

export interface ResultPayload {
  raw_text: string;
  final_text: string;
}

export interface UpdateInfo {
  current: string; // e.g. "0.2.0" (tauri app version)
  latest: string; // e.g. "0.3.1" (leading "v" stripped from the tag)
  update_available: boolean; // semver-ish comparison latest > current
  url: string; // setup.exe asset browser_download_url, else the release html_url
  notes: string; // release notes body, truncated to 4000 chars (UNTRUSTED — render as textContent only)
}

/** `update-progress` event (v0.6) from install_update. */
export interface UpdateProgressPayload {
  phase: "download" | "install";
  downloaded?: number; // bytes so far
  total?: number | null; // content-length when known
  version?: string;
}

export interface DownloadProgressPayload {
  kind: "server" | "model" | "npu" | "qwen-server" | "qwen-model" | "crisp-server" | "crisp-model" | "speech-server" | "speech-model";
  name: string;
  downloaded: number;
  total: number;
  done: boolean;
  error?: string;
}
