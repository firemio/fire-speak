use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default = "default_hotkey")]
    pub hotkey: String,
    /// "hold" (record while pressed, default) | "toggle" (press to start/stop).
    #[serde(default = "default_hotkey_mode")]
    pub hotkey_mode: String,
    #[serde(default = "default_language")]
    pub language: String,
    /// UI language code (one of the 12 supported codes) or "" = auto.
    /// When empty, `load` resolves it from the OS locale in memory only.
    #[serde(default)]
    pub ui_lang: String,
    #[serde(default)]
    pub update: UpdateSettings,
    #[serde(default = "default_active_mode_id")]
    pub active_mode_id: String,
    #[serde(default = "default_paste_mode")]
    pub paste_mode: String,
    #[serde(default = "default_true")]
    pub restore_clipboard: bool,
    #[serde(default = "default_true")]
    pub autostart: bool,
    /// Show partial transcription in the HUD while recording (v0.5).
    #[serde(default = "default_true")]
    pub live_caption: bool,
    /// Give the LLM the clipboard and recent dictations as hints for word
    /// choice (homophones, proper nouns) (v0.11).
    #[serde(default = "default_true")]
    pub llm_context: bool,
    #[serde(default = "default_history_limit")]
    pub history_limit: usize,
    #[serde(default)]
    pub stt: SttSettings,
    #[serde(default)]
    pub llm: LlmSettings,
    #[serde(default = "default_modes")]
    pub modes: Vec<Mode>,
    /// Bumped when a new default entry is back-filled into existing settings
    /// (2 = ninja mode, v0.6; 3 = Ollama provider preset, v0.7; 5 = Groq's
    /// retired llama-3.3-70b-versatile → openai/gpt-oss-120b, v0.16.3). Lets `load`
    /// add each entry exactly once without resurrecting it after the user
    /// deletes it.
    #[serde(default)]
    pub modes_version: u32,
}

/// Current defaults version (see `Settings::modes_version`).
pub const MODES_VERSION: u32 = 5;

/// Groq no longer serves the model the v0.7–v0.16.2 preset added (v0.16.3).
const GROQ_OLD_MODEL: &str = "llama-3.3-70b-versatile";
const GROQ_MODEL: &str = "openai/gpt-oss-120b";

/// Point Groq providers still on the retired preset model at the current
/// one. Providers the user set to another model are left alone.
fn migrate_groq_model(providers: &mut [LlmProvider]) {
    for p in providers {
        if p.base_url.contains("api.groq.com") && p.model.trim() == GROQ_OLD_MODEL {
            p.model = GROQ_MODEL.to_string();
        }
    }
}

/// The built-in "no mode" entry (v0.9.4): not stored in `modes`; when
/// `active_mode_id` is this (or names a missing/disabled mode) the transcript
/// is pasted as-is without the LLM.
pub const NONE_MODE_ID: &str = "none";

impl Default for Settings {
    fn default() -> Self {
        Self {
            hotkey: default_hotkey(),
            hotkey_mode: default_hotkey_mode(),
            language: default_language(),
            ui_lang: String::new(),
            update: UpdateSettings::default(),
            active_mode_id: default_active_mode_id(),
            paste_mode: default_paste_mode(),
            restore_clipboard: true,
            autostart: true,
            live_caption: true,
            llm_context: true,
            history_limit: default_history_limit(),
            stt: SttSettings::default(),
            llm: LlmSettings::default(),
            modes: default_modes(),
            modes_version: MODES_VERSION,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateSettings {
    #[serde(default = "default_true")]
    pub auto_check: bool,
    #[serde(default = "default_update_owner")]
    pub owner: String,
    #[serde(default = "default_update_repo")]
    pub repo: String,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            auto_check: true,
            owner: default_update_owner(),
            repo: default_update_repo(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SttSettings {
    #[serde(default = "default_stt_engine")]
    pub engine: String,
    #[serde(default)]
    pub local: LocalSttSettings,
    #[serde(default)]
    pub cloud: CloudSttSettings,
    /// Local Qwen3-ASR through llama-server (v0.12, engine "qwen").
    #[serde(default)]
    pub qwen: QwenSttSettings,
    /// Local CrispASR server (v0.14, engines "parakeet" and "cohere").
    #[serde(default)]
    pub crisp: CrispSttSettings,
    /// Local speech.cpp server (v0.18, engines "haas", "haas15", "chibi" and "reazon").
    #[serde(default)]
    pub speech: SpeechSttSettings,
}

impl Default for SttSettings {
    fn default() -> Self {
        Self {
            engine: default_stt_engine(),
            local: LocalSttSettings::default(),
            cloud: CloudSttSettings::default(),
            qwen: QwenSttSettings::default(),
            crisp: CrispSttSettings::default(),
            speech: SpeechSttSettings::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QwenSttSettings {
    /// "0.6b" | "1.7b" | "nemotron" | "nemotron-iq3" | "nemotron-iq2" (see `qwen::MODELS`).
    #[serde(default = "default_qwen_model")]
    pub model: String,
    #[serde(default = "default_qwen_port")]
    pub server_port: u16,
    #[serde(default = "default_threads")]
    pub threads: u32,
    /// "auto" (GPU when an NVIDIA / AMD Radeon GPU is present) | "gpu" | "cpu".
    #[serde(default = "default_accel")]
    pub accel: String,
}

impl Default for QwenSttSettings {
    fn default() -> Self {
        Self {
            model: default_qwen_model(),
            server_port: default_qwen_port(),
            threads: default_threads(),
            accel: default_accel(),
        }
    }
}

fn default_qwen_model() -> String {
    "0.6b".to_string()
}

fn default_qwen_port() -> u16 {
    8179
}

/// Shared by the CrispASR engines; the engine itself picks the model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrispSttSettings {
    #[serde(default = "default_crisp_port")]
    pub server_port: u16,
    #[serde(default = "default_threads")]
    pub threads: u32,
    /// "auto" (GPU when an NVIDIA / AMD Radeon GPU is present) | "gpu" | "cpu".
    #[serde(default = "default_accel")]
    pub accel: String,
}

impl Default for CrispSttSettings {
    fn default() -> Self {
        Self {
            server_port: default_crisp_port(),
            threads: default_threads(),
            accel: default_accel(),
        }
    }
}

fn default_crisp_port() -> u16 {
    8180
}

/// Shared by the speech.cpp engines; the engine itself picks the model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpeechSttSettings {
    #[serde(default = "default_speech_port")]
    pub server_port: u16,
    #[serde(default = "default_threads")]
    pub threads: u32,
    /// "auto" (GPU when an NVIDIA / AMD Radeon GPU is present) | "gpu" | "cpu".
    #[serde(default = "default_accel")]
    pub accel: String,
}

impl Default for SpeechSttSettings {
    fn default() -> Self {
        Self {
            server_port: default_speech_port(),
            threads: default_threads(),
            accel: default_accel(),
        }
    }
}

fn default_speech_port() -> u16 {
    8181
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalSttSettings {
    #[serde(default = "default_server_port")]
    pub server_port: u16,
    #[serde(default)]
    pub model_path: String,
    #[serde(default)]
    pub server_path: String,
    #[serde(default = "default_threads")]
    pub threads: u32,
    /// Use the GPU (NVIDIA CUDA build of whisper-server) when one is present
    /// (v0.8). Off = CPU build / `--no-gpu`.
    #[serde(default = "default_true")]
    pub gpu: bool,
    /// Accelerator for the local engine (v0.9): "auto" | "cuda" | "vulkan" |
    /// "npu" | "cpu". "auto" picks CUDA on NVIDIA, Vulkan on AMD Radeon,
    /// else CPU — and CPU when the legacy `gpu` switch is off.
    #[serde(default = "default_accel")]
    pub accel: String,
}

fn default_accel() -> String {
    "auto".to_string()
}

impl Default for LocalSttSettings {
    fn default() -> Self {
        Self {
            server_port: default_server_port(),
            model_path: String::new(),
            server_path: String::new(),
            gpu: true,
            accel: default_accel(),
            threads: default_threads(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloudSttSettings {
    #[serde(default = "default_cloud_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_cloud_model")]
    pub model: String,
}

impl Default for CloudSttSettings {
    fn default() -> Self {
        Self {
            base_url: default_cloud_base_url(),
            api_key: String::new(),
            model: default_cloud_model(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmSettings {
    #[serde(default = "default_active_provider_id")]
    pub active_provider_id: String,
    #[serde(default = "default_providers")]
    pub providers: Vec<LlmProvider>,
}

impl Default for LlmSettings {
    fn default() -> Self {
        Self {
            active_provider_id: default_active_provider_id(),
            providers: default_providers(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmProvider {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_provider_kind")]
    pub kind: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mode {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub instruction: String,
    #[serde(default)]
    pub use_llm: bool,
    /// Disabled modes stay in the list greyed out and cannot be activated (v0.9.4).
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_hotkey() -> String {
    "RAlt".to_string()
}
fn default_hotkey_mode() -> String {
    "hold".to_string()
}
fn default_language() -> String {
    "auto".to_string()
}
fn default_active_mode_id() -> String {
    "polish".to_string()
}
fn default_paste_mode() -> String {
    "paste".to_string()
}
fn default_true() -> bool {
    true
}
fn default_history_limit() -> usize {
    50
}
fn default_stt_engine() -> String {
    "local".to_string()
}
fn default_server_port() -> u16 {
    8178
}
/// CPU threads for whisper-server: about the physical core count (half the
/// logical CPUs), clamped to 4..=8 — more than that gives diminishing returns
/// on whisper.cpp and starves the rest of the desktop.
fn default_threads() -> u32 {
    std::thread::available_parallelism()
        .map(|n| (n.get() as u32 / 2).clamp(4, 8))
        .unwrap_or(4)
}
fn default_cloud_base_url() -> String {
    "https://api.openai.com/v1".to_string()
}
fn default_cloud_model() -> String {
    "whisper-1".to_string()
}
fn default_active_provider_id() -> String {
    "anthropic".to_string()
}
fn default_provider_kind() -> String {
    "openai".to_string()
}
fn default_update_owner() -> String {
    "firemio".to_string()
}
fn default_update_repo() -> String {
    "fire-speak".to_string()
}

fn default_providers() -> Vec<LlmProvider> {
    vec![
        LlmProvider {
            id: "poolside".to_string(),
            name: "Laguna S 2.1 (Poolside)".to_string(),
            kind: "openai".to_string(),
            base_url: "https://inference.poolside.ai/v1".to_string(),
            api_key: String::new(),
            model: "poolside/laguna-s-2.1".to_string(),
        },
        LlmProvider {
            id: "anthropic".to_string(),
            name: "Claude (Anthropic)".to_string(),
            kind: "anthropic".to_string(),
            base_url: "https://api.anthropic.com".to_string(),
            api_key: String::new(),
            model: "claude-haiku-5-5".to_string(),
        },
        LlmProvider {
            id: "laguna".to_string(),
            name: "Laguna S 2.1 (OpenRouter free)".to_string(),
            kind: "openai".to_string(),
            base_url: "https://openrouter.ai/api/v1".to_string(),
            api_key: String::new(),
            model: "poolside/laguna-s-2.1:free".to_string(),
        },
        ollama_provider(),
    ]
}

/// Local Ollama preset (v0.7): OpenAI-compatible endpoint on localhost, no API
/// key needed (`llm::is_configured` accepts key-less localhost providers).
pub fn ollama_provider() -> LlmProvider {
    LlmProvider {
        id: "ollama".to_string(),
        name: "Ollama (local, free)".to_string(),
        kind: "openai".to_string(),
        base_url: "http://localhost:11434/v1".to_string(),
        api_key: String::new(),
        model: "qwen2.5:7b".to_string(),
    }
}

/// serde default for a settings file that is missing the `modes` field:
/// keep the v0.1 behavior (Japanese defaults).
fn default_modes() -> Vec<Mode> {
    crate::locale::default_modes_for("ja")
}

pub fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| format!("ERR_FILE_IO|app config dir: {e}"))
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("settings.json"))
}

/// Load settings from disk; creates the file with defaults on first run.
///
/// `ui_lang` keeps its persisted value — `""` means "auto (follow OS locale)"
/// and stays `""` through every save until the user explicitly picks a
/// language. Resolution to a concrete code happens at point of use
/// (`locale::resolve_ui_lang_setting`). At first run the 6 default modes are
/// generated in the resolved initial language.
pub fn load(app: &tauri::AppHandle) -> Settings {
    let first_run_defaults = |persist: bool, app: &tauri::AppHandle| -> Settings {
        let mut s = Settings::default();
        s.modes = crate::locale::default_modes_for(&crate::locale::resolve_ui_lang());
        // Whisper's language auto-detection misfires on short utterances
        // (Japanese speech coming back as English), so a fresh install pins
        // the recognition language to the OS locale (SPEC v0.5). The static
        // serde default stays "auto" for settings files that predate the key.
        s.language = crate::locale::default_stt_language();
        // AltGr layouts (e.g. many European keyboards) use RAlt to type
        // characters, so RAlt cannot be the hotkey there. The static serde
        // default stays "RAlt"; only first-run creation consults the layout.
        if crate::locale::layout_uses_altgr() {
            s.hotkey = "Ctrl+Alt+Space".to_string();
        }
        if persist {
            if let Err(e) = save(app, &s) {
                log_line(app, &format!("first-run save failed: {e}"));
            }
        }
        s
    };

    let path = match settings_path(app) {
        Ok(p) => p,
        Err(e) => {
            log_line(app, &format!("settings path unavailable, running on defaults: {e}"));
            return first_run_defaults(false, app);
        }
    };
    log_line(app, &format!("startup: settings file {}", path.display()));
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(mut s) = serde_json::from_str::<Settings>(&text) {
            if s.modes_version < MODES_VERSION {
                // One-time back-fill of defaults added after this file was
                // created. Each entry is skipped when its id already exists.
                if s.modes_version < 2 && !s.modes.iter().any(|m| m.id == "ninja") {
                    let lang = crate::locale::resolve_ui_lang_setting(&s.ui_lang);
                    s.modes.push(crate::locale::ninja_mode_for(&lang));
                }
                if s.modes_version < 3 && !s.llm.providers.iter().any(|p| p.id == "ollama") {
                    s.llm.providers.push(ollama_provider());
                }
                if s.modes_version < 4 {
                    // v0.9.4: the built-in "none" entry replaces no-LLM modes.
                    // Drop the ones that were pure pass-through (the default
                    // `raw`); a no-LLM mode that has an instruction was meant
                    // to use it, so it becomes an LLM mode.
                    s.modes
                        .retain(|m| m.use_llm || !m.instruction.trim().is_empty());
                    for m in &mut s.modes {
                        m.use_llm = true;
                    }
                    if !s.modes.iter().any(|m| m.id == s.active_mode_id) {
                        s.active_mode_id = NONE_MODE_ID.to_string();
                    }
                }
                if s.modes_version < 5 {
                    migrate_groq_model(&mut s.llm.providers);
                }
                s.modes_version = MODES_VERSION;
                if let Err(e) = save(app, &s) {
                    log_line(app, &format!("migration save failed: {e}"));
                }
            }
            return s;
        } else {
            log_line(app, "settings file could not be parsed; recreating with defaults");
        }
    }
    first_run_defaults(true, app)
}

/// Error text of the most recent failed save (`None` once a save succeeds).
/// Surfaced in `SetupStatus.last_save_error` so the home card can show that
/// settings are NOT being persisted (v0.9.5 — a machine lost every save for
/// weeks and nothing in the UI said so).
static LAST_SAVE_ERROR: Mutex<Option<String>> = Mutex::new(None);

pub fn last_save_error() -> Option<String> {
    LAST_SAVE_ERROR.lock().ok().and_then(|g| g.clone())
}

fn set_last_save_error(err: Option<String>) {
    if let Ok(mut g) = LAST_SAVE_ERROR.lock() {
        *g = err;
    }
}

/// Append one line to `{app_config_dir}/fire-speak.log` (best effort). Used
/// for settings persistence diagnostics only; never for transcripts or keys.
pub fn log_line(app: &tauri::AppHandle, msg: &str) {
    let Ok(dir) = config_dir(app) else { return };
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("fire-speak.log");
    // Keep the log small: start over past 256 KB.
    if path.metadata().map(|m| m.len() > 256 * 1024).unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{} v{} {}", timestamp(), env!("CARGO_PKG_VERSION"), msg);
    }
}

/// `YYYY-MM-DD HH:MM:SS` in UTC (no date crate in the tree).
fn timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let (h, m, s) = ((secs % 86_400) / 3600, (secs % 3600) / 60, secs % 60);
    // civil-from-days (Howard Hinnant), valid for the unix era
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if mo <= 2 { 1 } else { 0 };
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{m:02}:{s:02}Z")
}

/// Persist settings atomically: write `settings.json.tmp`, then rename it
/// over `settings.json`, retrying a few times (transient sharing violations
/// from scanners/sync tools). The result is read back and compared; any
/// failure is logged, remembered for the home card, and returned.
pub fn save(app: &tauri::AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("ERR_SAVE_SETTINGS|create dir: {e}"))?;
    }
    let text = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("ERR_SAVE_SETTINGS|serialize: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    let mut last_err = String::new();
    for attempt in 1..=5u32 {
        let result = std::fs::write(&tmp, &text)
            .map_err(|e| format!("write tmp: {e}"))
            .and_then(|_| std::fs::rename(&tmp, &path).map_err(|e| format!("rename: {e}")))
            .and_then(|_| match std::fs::read_to_string(&path) {
                Ok(back) if back == text => Ok(()),
                Ok(back) => Err(format!(
                    "verify: file holds {} bytes, expected {}",
                    back.len(),
                    text.len()
                )),
                Err(e) => Err(format!("verify: {e}")),
            });
        match result {
            Ok(()) => {
                if attempt > 1 {
                    log_line(app, &format!("settings saved after {attempt} attempts"));
                }
                set_last_save_error(None);
                return Ok(());
            }
            Err(e) => {
                last_err = e;
                std::thread::sleep(std::time::Duration::from_millis(120 * attempt as u64));
            }
        }
    }
    let _ = std::fs::remove_file(&tmp);
    let msg = format!("ERR_SAVE_SETTINGS|{last_err}");
    log_line(app, &format!("settings save FAILED ({}): {last_err}", path.display()));
    set_last_save_error(Some(last_err));
    Err(msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(base_url: &str, model: &str) -> LlmProvider {
        LlmProvider {
            id: "p".into(),
            name: "Groq".into(),
            kind: "openai".into(),
            base_url: base_url.into(),
            api_key: String::new(),
            model: model.into(),
        }
    }

    #[test]
    fn groq_preset_model_is_migrated() {
        let mut ps = vec![
            provider("https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"),
            provider("https://api.groq.com/openai/v1", "qwen/qwen3-32b"),
            provider("https://openrouter.ai/api/v1", "llama-3.3-70b-versatile"),
        ];
        migrate_groq_model(&mut ps);
        assert_eq!(ps[0].model, "openai/gpt-oss-120b");
        assert_eq!(ps[1].model, "qwen/qwen3-32b");
        assert_eq!(ps[2].model, "llama-3.3-70b-versatile");
    }
}
