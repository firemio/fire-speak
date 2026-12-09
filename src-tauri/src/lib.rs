mod audio;
mod context;
mod dictionary;
mod glossary;
mod history;
mod hw;
mod hook;
mod llm;
mod locale;
mod paste;
mod crisp;
mod qwen;
mod pipeline;
mod settings;
mod speechcpp;
mod setup;
mod stt;
mod update;
#[cfg(target_os = "linux")]
mod x11util;

use settings::Settings;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const TRAY_ID: &str = "fire-speak-tray";

pub struct AppState {
    pub settings: Mutex<Settings>,
    pub status: Mutex<pipeline::Status>,
    pub recorder: Mutex<Option<audio::RecorderHandle>>,
    pub generation: AtomicU64,
    pub server: Mutex<Option<setup::ManagedServer>>,
    pub server_starting: AtomicBool,
    /// Error that occurred before the webview could listen (e.g. startup
    /// hotkey registration failure); drained once by `get_startup_error`.
    pub startup_error: Mutex<Option<String>>,
}

impl AppState {
    fn new(settings: Settings) -> Self {
        Self {
            settings: Mutex::new(settings),
            status: Mutex::new(pipeline::Status::Idle),
            recorder: Mutex::new(None),
            generation: AtomicU64::new(0),
            server: Mutex::new(None),
            server_starting: AtomicBool::new(false),
            startup_error: Mutex::new(None),
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Stop every local STT server (whisper-server, llama-server) before exit.
fn kill_engines(app: &AppHandle) {
    setup::kill_server(app);
    qwen::kill(app);
    crisp::kill(app);
    speechcpp::kill(app);
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Register `hotkey` — either a single-modifier special token
/// (RAlt/LAlt/RCtrl/LCtrl/RShift/LShift, handled by the platform key listener:
/// the low-level keyboard hook on Windows, an exclusive X11 passive key grab
/// on Linux) or a combo string (handled by the global-shortcut plugin).
///
/// Validation happens BEFORE any persistent change, so a failure leaves the
/// existing hotkey working. If registration of a new valid combo fails (e.g.
/// taken by another app), `previous` is restored best-effort — including a
/// previous special token, whose listener state was never cleared.
fn register_hotkey(app: &AppHandle, hotkey: &str, previous: Option<&str>) -> Result<(), String> {
    if hook::is_special_token(hotkey) {
        // Special token -> platform key listener path.
        // RAlt on an AltGr layout would swallow the key used to type
        // characters — refuse BEFORE changing any state (the existing
        // validate-before-persist flow keeps the old hotkey working).
        if hotkey == "RAlt" && locale::layout_uses_altgr() {
            return Err("ERR_HOTKEY_REGISTER|RAlt".to_string());
        }
        if !hook::is_installed() {
            return Err(format!("ERR_HOTKEY_REGISTER|{hotkey}"));
        }
        // Resolves the token to platform key codes; fails (without changing
        // state) if the key is not available in this session.
        if !hook::set_watched_token(Some(hotkey)) {
            return Err(format!("ERR_HOTKEY_REGISTER|{hotkey}"));
        }
        let _ = app.global_shortcut().unregister_all();
        return Ok(());
    }
    // Combo -> plugin path. Parse first; the listener is only disabled after
    // the combo registers successfully.
    let shortcut: Shortcut = hotkey
        .parse()
        .map_err(|_| format!("ERR_HOTKEY_PARSE|{hotkey}"))?;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    if let Err(e) = gs.register(shortcut) {
        eprintln!("hotkey register failed for {hotkey}: {e}");
        // best effort: restore the previous hotkey so the user keeps a working one
        if let Some(prev) = previous {
            if !hook::is_special_token(prev) {
                if let Ok(prev_shortcut) = prev.parse::<Shortcut>() {
                    let _ = gs.register(prev_shortcut);
                }
            }
            // previous was a special token: the listener still watches its
            // key (never cleared on this failure path), so it stays active
        }
        return Err(format!("ERR_HOTKEY_REGISTER|{hotkey}"));
    }
    hook::set_watched_token(None);
    Ok(())
}

fn apply_autostart(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let autolaunch = app.autolaunch();
    let current = autolaunch.is_enabled().unwrap_or(false);
    if current == enabled {
        return Ok(());
    }
    let result = if enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    };
    result.map_err(|e| format!("ERR_INTERNAL|autostart: {e}"))
}

fn build_tray_menu(app: &AppHandle, settings: &Settings) -> tauri::Result<Menu<Wry>> {
    let lang = locale::resolve_ui_lang_setting(&settings.ui_lang);
    let (open_settings_label, quit_label, none_label) = locale::tray_labels(&lang);
    let mut builder = MenuBuilder::new(app);
    // An available update goes on top, where it cannot be missed (v0.12.1).
    if let Some(info) = update::available() {
        let (label, _, _) = locale::update_labels(&lang);
        builder = builder
            .item(&MenuItem::with_id(
                app,
                "update",
                label.replace("{0}", &info.latest),
                true,
                None::<&str>,
            )?)
            .separator();
    }
    // Built-in "none" first; a missing or disabled active mode counts as none.
    let active_is_none = !settings
        .modes
        .iter()
        .any(|m| m.enabled && m.id == settings.active_mode_id);
    let none_item = CheckMenuItem::with_id(
        app,
        format!("mode::{}", settings::NONE_MODE_ID),
        none_label,
        true,
        active_is_none,
        None::<&str>,
    )?;
    builder = builder.item(&none_item);
    for mode in &settings.modes {
        let item = CheckMenuItem::with_id(
            app,
            format!("mode::{}", mode.id),
            &mode.name,
            mode.enabled, // disabled modes are greyed out
            mode.enabled && mode.id == settings.active_mode_id,
            None::<&str>,
        )?;
        builder = builder.item(&item);
    }
    builder = builder.separator();
    builder = builder.item(&MenuItem::with_id(
        app,
        "open-settings",
        open_settings_label,
        true,
        None::<&str>,
    )?);
    builder = builder.item(&MenuItem::with_id(
        app,
        "quit",
        quit_label,
        true,
        None::<&str>,
    )?);
    builder.build()
}

fn rebuild_tray_menu(app: &AppHandle, settings: &Settings) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app, settings) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

/// Rebuild the tray menu and tooltip from the current settings and update
/// state (called when a check finds a new version).
pub(crate) fn refresh_tray(app: &AppHandle) {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();
    rebuild_tray_menu(app, &settings);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tip = match update::available() {
            Some(info) => format!("fire-speak — v{} available", info.latest),
            None => "fire-speak".to_string(),
        };
        let _ = tray.set_tooltip(Some(tip));
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "open-settings" => show_main_window(app),
        "update" => {
            // the settings window opens its update dialog on this event
            show_main_window(app);
            if let Some(info) = update::available() {
                let _ = app.emit("update-open-dialog", info);
            }
        }
        "quit" => {
            kill_engines(app);
            app.exit(0);
        }
        other => {
            if let Some(mode_id) = other.strip_prefix("mode::") {
                if let Err(e) = do_set_active_mode(app, mode_id.to_string()) {
                    eprintln!("set_active_mode failed: {e}");
                }
            }
        }
    }
}

fn build_tray(app: &AppHandle, settings: &Settings) -> tauri::Result<()> {
    let menu = build_tray_menu(app, settings)?;
    let icon = app
        .default_window_icon()
        .cloned()
        .expect("default window icon missing");
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("fire-speak")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn do_set_active_mode(app: &AppHandle, mode_id: String) -> Result<(), String> {
    let state = app.state::<AppState>();
    let new_settings = {
        let mut guard = state.settings.lock().unwrap();
        let known = mode_id == settings::NONE_MODE_ID
            || guard.modes.iter().any(|m| m.id == mode_id && m.enabled);
        if !known {
            return Err(format!("ERR_INTERNAL|mode not found: {mode_id}"));
        }
        guard.active_mode_id = mode_id;
        guard.clone()
    };
    settings::save(app, &new_settings)?;
    rebuild_tray_menu(app, &new_settings);
    let _ = app.emit("settings-changed", &new_settings);
    Ok(())
}

fn apply_settings(app: &AppHandle, new_settings: Settings) -> Result<(), String> {
    let state = app.state::<AppState>();
    let old_settings = state.settings.lock().unwrap().clone();

    // Hotkey first: if the new hotkey cannot be registered, fail WITHOUT
    // persisting or replacing the in-memory settings (the old hotkey stays
    // registered, best effort).
    if old_settings.hotkey != new_settings.hotkey {
        register_hotkey(app, &new_settings.hotkey, Some(&old_settings.hotkey))?;
    }

    {
        let mut guard = state.settings.lock().unwrap();
        *guard = new_settings.clone();
    }
    settings::save(app, &new_settings)?;

    if old_settings.autostart != new_settings.autostart {
        apply_autostart(app, new_settings.autostart)?;
    }
    if old_settings.stt != new_settings.stt {
        // free the RAM/VRAM held by a local engine that is no longer in use
        if new_settings.stt.engine != "local" {
            setup::kill_server(app);
        }
        if new_settings.stt.engine != "qwen" {
            qwen::kill(app);
        }
        if !crisp::is_crisp_engine(&new_settings.stt.engine) {
            crisp::kill(app);
        }
        if !speechcpp::is_speech_engine(&new_settings.stt.engine) {
            speechcpp::kill(app);
        }
        if new_settings.stt.engine != "cloud" {
            // ensure_server compares the launch signature, so this restarts
            // the server only when a launch-relevant field changed (v0.8.1)
            // downloads a different server build / NPU encoder if the new
            // settings need one, then prewarms (v0.9)
            setup::sync_server_build(app);
        }
    }
    rebuild_tray_menu(app, &new_settings);
    let _ = app.emit("settings-changed", &new_settings);
    Ok(())
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Result<Settings, String> {
    Ok(state.settings.lock().unwrap().clone())
}

#[tauri::command]
async fn save_settings(app: AppHandle, settings: Settings) -> Result<(), String> {
    apply_settings(&app, settings)
}

#[tauri::command]
async fn toggle_recording(app: AppHandle) -> Result<(), String> {
    pipeline::toggle(&app);
    Ok(())
}

#[tauri::command]
async fn cancel_recording(app: AppHandle) -> Result<(), String> {
    pipeline::cancel(&app);
    Ok(())
}

/// While suspended, both hotkey paths (platform key listener + plugin handler)
/// are inert and the platform listener stops taking the key away from other
/// apps, so the settings capture field can see it: the Windows hook stops
/// swallowing, and the Linux listener drops its exclusive X11 grab
/// (`hook::set_suspended`). When the current hotkey is a plugin combo, the
/// combo is unregistered for the duration of the suspension (a registered
/// global shortcut never reaches the webview at all) and re-registered on
/// unsuspend. The UI record button is unaffected.
///
/// `pipeline::set_hotkey_suspended` strictly encloses `hook::set_suspended` in
/// both directions, so during the handover the key is at worst swallowed and
/// ignored — it can never leak a bare Alt to the focused app.
#[tauri::command]
async fn set_hotkey_suspended(app: AppHandle, suspended: bool) -> Result<(), String> {
    let hotkey = app.state::<AppState>().settings.lock().unwrap().hotkey.clone();
    let is_combo = !hook::is_special_token(&hotkey);
    if suspended {
        pipeline::set_hotkey_suspended(true);
        hook::set_suspended(true);
        if is_combo {
            let _ = app.global_shortcut().unregister_all();
        }
    } else {
        if is_combo {
            // Re-register the current combo. apply_settings may already have
            // registered a new hotkey during the suspension, so skip if it is
            // already active; failure is eprintln-only to keep the suspend
            // state consistent.
            match hotkey.parse::<Shortcut>() {
                Ok(shortcut) => {
                    let gs = app.global_shortcut();
                    if !gs.is_registered(shortcut) {
                        if let Err(e) = gs.register(shortcut) {
                            eprintln!("hotkey re-register after unsuspend failed for {hotkey}: {e}");
                        }
                    }
                }
                Err(_) => eprintln!("hotkey re-register after unsuspend: unparsable {hotkey}"),
            }
        }
        hook::set_suspended(false);
        pipeline::set_hotkey_suspended(false);
    }
    Ok(())
}

#[tauri::command]
fn get_status(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.status.lock().unwrap().as_str().to_string())
}

/// Overlay HUD: a frame was painted after `status-changed{recording}`
/// (feeds the paint watchdog in `pipeline::show_overlay`).
#[tauri::command]
fn overlay_painted() {
    pipeline::overlay_painted();
}

#[tauri::command]
fn get_startup_error(state: State<'_, AppState>) -> Result<Option<String>, String> {
    Ok(state.startup_error.lock().unwrap().take())
}

/// Concrete UI language code: the stored ui_lang if set, else the OS locale.
/// The persisted setting itself may be "" (= auto / follow the OS).
#[tauri::command]
fn get_ui_lang(state: State<'_, AppState>) -> Result<String, String> {
    let stored = state.settings.lock().unwrap().ui_lang.clone();
    Ok(locale::resolve_ui_lang_setting(&stored))
}

#[tauri::command]
async fn set_active_mode(app: AppHandle, mode_id: String) -> Result<(), String> {
    do_set_active_mode(&app, mode_id)
}

#[tauri::command]
fn get_history(app: AppHandle) -> Result<Vec<history::HistoryEntry>, String> {
    Ok(history::load(&app))
}

#[tauri::command]
async fn clear_history(app: AppHandle) -> Result<(), String> {
    history::clear(&app)
}

/// Term dictionary (v0.12.5), user entries first, then learned by recency.
#[tauri::command]
fn dict_list(app: AppHandle) -> Vec<dictionary::DictEntry> {
    let list = dictionary::load(&app);
    dictionary::ranked(&list).into_iter().cloned().collect()
}

#[tauri::command]
fn dict_add(app: AppHandle, term: String, aliases: Vec<String>) -> Result<(), String> {
    dictionary::add_user(&app, &term, &aliases)
}

#[tauri::command]
fn dict_remove(app: AppHandle, term: String) -> Result<(), String> {
    dictionary::remove(&app, &term)
}

/// Built-in glossary for the settings screen (v0.15.2).
#[tauri::command]
fn glossary_list() -> Vec<serde_json::Value> {
    glossary::ENTRIES
        .iter()
        .map(|e| {
            serde_json::json!({
                "term": e.term,
                "aliases": e.aliases,
                "readings": e.readings,
                "category": e.category,
            })
        })
        .collect()
}

#[tauri::command]
async fn copy_text(text: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || paste::copy_only(&text))
        .await
        .map_err(|e| format!("ERR_INTERNAL|{e}"))?
}

#[tauri::command]
async fn test_stt(app: AppHandle) -> Result<String, String> {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();
    if settings.stt.engine == "cloud" {
        // half a second of silence to verify credentials & endpoint
        let wav = audio::wav_bytes(&vec![0i16; 8000])?;
        let _ = stt::transcribe_cloud(&settings, wav, None).await?;
        Ok("OK_STT".to_string())
    } else if settings.stt.engine == "qwen" {
        qwen::ensure_server(app.clone()).await?;
        Ok("OK_STT".to_string())
    } else if crisp::is_crisp_engine(&settings.stt.engine) {
        crisp::ensure_server(app.clone()).await?;
        Ok("OK_STT".to_string())
    } else if speechcpp::is_speech_engine(&settings.stt.engine) {
        speechcpp::ensure_server(app.clone()).await?;
        Ok("OK_STT".to_string())
    } else {
        setup::ensure_server(app.clone()).await?;
        Ok("OK_STT".to_string())
    }
}

/// One model for the comparison (v0.20): an engine, and for engine "qwen"
/// its model.
#[derive(serde::Deserialize)]
struct CompareChoice {
    engine: String,
    qwen_model: Option<String>,
}

#[derive(serde::Serialize)]
struct CompareResult {
    engine: String,
    qwen_model: Option<String>,
    text: String,
    /// Transcription time, model load excluded.
    ms: u64,
    error: Option<String>,
}

/// Length in seconds of the last dictation kept for the comparison.
#[tauri::command]
fn last_recording_secs() -> Option<f32> {
    // 16 kHz mono 16-bit after a 44-byte header
    pipeline::last_wav().map(|w| w.len().saturating_sub(44) as f32 / 32_000.0)
}

fn kill_engine_server(app: &AppHandle, engine: &str) {
    match engine {
        "cloud" => {}
        "qwen" => qwen::kill(app),
        e if crisp::is_crisp_engine(e) => crisp::kill(app),
        e if speechcpp::is_speech_engine(e) => speechcpp::kill(app),
        _ => setup::kill_server(app),
    }
}

fn prewarm_engine(app: &AppHandle, engine: &str) {
    match engine {
        "cloud" => {}
        "qwen" => qwen::prewarm(app),
        e if crisp::is_crisp_engine(e) => crisp::prewarm(app),
        e if speechcpp::is_speech_engine(e) => speechcpp::prewarm(app),
        _ => setup::prewarm(app),
    }
}

/// Run the last dictation through each chosen model, one after another
/// (v0.20). Each model's server is loaded untimed first, then timed on the
/// recording; servers of models other than the active one are stopped after
/// their turn so GPU memory is freed, and the active engine is warmed again
/// at the end. No vocabulary hint: the raw recognition is compared.
#[tauri::command]
async fn compare_last(app: AppHandle, choices: Vec<CompareChoice>) -> Result<Vec<CompareResult>, String> {
    let wav = pipeline::last_wav().ok_or_else(|| "ERR_NO_RECORDING".to_string())?;
    let base = app.state::<AppState>().settings.lock().unwrap().clone();
    let silence = audio::wav_bytes(&vec![0i16; 8000])?;
    let mut out = Vec::new();
    for (i, c) in choices.into_iter().enumerate() {
        let _ = app.emit("compare-progress", i);
        let mut s = base.clone();
        s.stt.engine = c.engine.clone();
        if let Some(m) = &c.qwen_model {
            s.stt.qwen.model = m.clone();
        }
        let active =
            s.stt.engine == base.stt.engine && (s.stt.engine != "qwen" || s.stt.qwen.model == base.stt.qwen.model);
        if s.stt.engine != "cloud" {
            // load the model untimed; errors resurface on the real run
            let _ = stt::transcribe(&app, &s, silence.clone(), None).await;
        }
        let t0 = std::time::Instant::now();
        let r = stt::transcribe(&app, &s, wav.clone(), None).await;
        let ms = t0.elapsed().as_millis() as u64;
        let (text, error) = match r {
            Ok(t) => (t.text.trim().to_string(), None),
            Err(e) => (String::new(), Some(e)),
        };
        out.push(CompareResult { engine: c.engine, qwen_model: c.qwen_model, text, ms, error });
        if !active {
            kill_engine_server(&app, &s.stt.engine);
        }
    }
    prewarm_engine(&app, &base.stt.engine);
    Ok(out)
}

/// Delete an installed model (v0.20, the storage card). `family` is
/// "whisper" | "qwen" | "crisp" | "speech". The model in use is refused.
#[tauri::command]
fn delete_model(app: AppHandle, family: String, id: String) -> Result<(), String> {
    let s = app.state::<AppState>().settings.lock().unwrap().clone();
    let in_use = match family.as_str() {
        "whisper" => {
            s.stt.engine == "local"
                && setup::resolve_model_path(&app, &s)
                    .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
                    .is_some_and(|n| n == format!("ggml-{id}.bin"))
        }
        "qwen" => s.stt.engine == "qwen" && s.stt.qwen.model == id,
        _ => s.stt.engine == id,
    };
    if in_use {
        return Err("ERR_MODEL_IN_USE".to_string());
    }
    match family.as_str() {
        "whisper" => setup::delete_model(&app, &id),
        "qwen" => qwen::delete_model(&app, &id),
        "crisp" => crisp::delete_model(&app, &id),
        "speech" => speechcpp::delete_model(&app, &id),
        _ => Err(format!("ERR_INTERNAL|unknown family: {family}")),
    }
}

#[tauri::command]
async fn test_llm(app: AppHandle, provider_id: String) -> Result<String, String> {
    let provider = {
        let state = app.state::<AppState>();
        let guard = state.settings.lock().unwrap();
        guard
            .llm
            .providers
            .iter()
            .find(|p| p.id == provider_id)
            .cloned()
    };
    let provider =
        provider.ok_or_else(|| format!("ERR_INTERNAL|provider not found: {provider_id}"))?;
    llm::test(&provider).await
}

/// Async + blocking pool: the first call may run the hardware probe
/// (PowerShell/WMI, up to 8 s), which must never block the main thread.
#[tauri::command]
async fn setup_status(app: AppHandle) -> Result<setup::SetupStatus, String> {
    tokio::task::spawn_blocking(move || {
        let settings = app.state::<AppState>().settings.lock().unwrap().clone();
        setup::get_setup_status(&app, &settings)
    })
    .await
    .map_err(|e| format!("ERR_INTERNAL|setup status: {e}"))?
}

#[tauri::command]
async fn download_whisper_server(app: AppHandle) -> Result<(), String> {
    // prewarms itself after a completed download (not when joining one)
    setup::download_whisper_server(app).await
}

#[tauri::command]
async fn download_model(app: AppHandle, model: String) -> Result<(), String> {
    setup::download_model(app.clone(), model).await?;
    // NPU mode: also fetches the new model's compiled encoder; then prewarms
    setup::sync_server_build(&app);
    Ok(())
}

#[tauri::command]
async fn qwen_download_server(app: AppHandle) -> Result<(), String> {
    qwen::download_server(app).await
}

#[tauri::command]
async fn qwen_download_model(app: AppHandle, model: String) -> Result<(), String> {
    qwen::download_model(app, model).await
}

#[tauri::command]
async fn crisp_download_server(app: AppHandle) -> Result<(), String> {
    crisp::download_server(app).await
}

#[tauri::command]
async fn crisp_download_model(app: AppHandle, model: String) -> Result<(), String> {
    crisp::download_model(app, model).await
}

#[tauri::command]
async fn speech_download_server(app: AppHandle) -> Result<(), String> {
    speechcpp::download_server(app).await
}

#[tauri::command]
async fn speech_download_model(app: AppHandle, model: String) -> Result<(), String> {
    speechcpp::download_model(app, model).await
}

#[tauri::command]
async fn quick_setup(app: AppHandle) -> Result<(), String> {
    setup::quick_setup(app).await
}

#[tauri::command]
async fn download_npu_cache(app: AppHandle) -> Result<(), String> {
    setup::download_npu_cache(app.clone()).await?;
    setup::prewarm(&app);
    Ok(())
}

#[tauri::command]
fn open_config_dir(app: AppHandle) -> Result<(), String> {
    let dir = settings::config_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("ERR_FILE_IO|create config dir: {e}"))?;
    tauri_plugin_opener::OpenerExt::opener(&app)
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("ERR_OPEN_FOLDER|{e}"))
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<update::UpdateInfo, String> {
    update::check_now(&app).await
}

/// Newest release a check already found, if newer than this app (v0.12.1).
#[tauri::command]
fn get_available_update() -> Option<update::UpdateInfo> {
    update::available()
}

/// Download, verify (minisign, pubkey in tauri.conf.json) and install the
/// latest release with tauri-plugin-updater, then relaunch (SPEC v0.6).
/// Progress is streamed as `update-progress`. On Windows the installer is
/// started in passive mode and this process exits inside the plugin; on Linux
/// the package is installed in place and the app restarts itself.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let err = |detail: String| format!("ERR_UPDATE_INSTALL|{detail}");

    let (owner, repo) = {
        let state = app.state::<AppState>();
        let guard = state.settings.lock().unwrap();
        (guard.update.owner.trim().to_string(), guard.update.repo.trim().to_string())
    };
    if owner.is_empty() || repo.is_empty() {
        return Err(err("owner/repo not configured".to_string()));
    }
    // latest.json is assembled by tauri-action from the release's *.sig files
    // (release.yml: uploadUpdaterJson). The plugin resolves the platform key
    // (e.g. windows-x86_64) and verifies the download against the pubkey.
    let endpoint = format!("https://github.com/{owner}/{repo}/releases/latest/download/latest.json");
    let endpoint: url::Url = endpoint
        .parse()
        .map_err(|e| err(format!("endpoint: {e}")))?;

    let app_exit = app.clone();
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| err(e.to_string()))?
        // The plugin leaves via std::process::exit on Windows, which skips
        // RunEvent::Exit — stop the managed whisper-server here instead.
        .on_before_exit(move || kill_engines(&app_exit))
        .build()
        .map_err(|e| err(e.to_string()))?;
    let update = updater
        .check()
        .await
        .map_err(|e| err(e.to_string()))?
        .ok_or_else(|| err("no update available".to_string()))?;

    let version = update.version.clone();
    let app_dl = app.clone();
    let app_inst = app.clone();
    let mut downloaded: u64 = 0;
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = app_dl.emit(
                    "update-progress",
                    serde_json::json!({
                        "phase": "download",
                        "downloaded": downloaded,
                        "total": total,
                        "version": version,
                    }),
                );
            },
            move || {
                let _ = app_inst.emit("update-progress", serde_json::json!({ "phase": "install" }));
            },
        )
        .await
        .map_err(|e| err(e.to_string()))?;

    // Linux: the new package is in place; relaunch into it.
    kill_engines(&app);
    app.restart();
}

#[tauri::command]
async fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err(format!("ERR_INTERNAL|only https:// URLs can be opened: {url}"));
    }
    tauri_plugin_opener::OpenerExt::opener(&app)
        .open_url(url, None::<&str>)
        .map_err(|e| format!("ERR_INTERNAL|open url: {e}"))
}

#[tauri::command]
fn quit_app(app: AppHandle) -> Result<(), String> {
    kill_engines(&app);
    app.exit(0);
    Ok(())
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    // Never run the pipeline inline (audio::start can block up
                    // to 8s), and go through the shared dispatcher so a fast
                    // tap's Pressed/Released cannot be reordered by thread
                    // scheduling.
                    if event.state == ShortcutState::Pressed {
                        hook::dispatch_event(app, true);
                    } else if event.state == ShortcutState::Released {
                        hook::dispatch_event(app, false);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();
            let loaded = settings::load(&handle);
            app.manage(AppState::new(loaded.clone()));

            if !hook::install(handle.clone()) {
                // Non-fatal: bare-modifier hotkeys are unavailable (no X11
                // display on Linux, hook refused on Windows); combos still
                // work and register_hotkey reports ERR_HOTKEY_REGISTER.
                eprintln!("bare-modifier hotkey listener install failed");
            }
            if let Err(e) = register_hotkey(&handle, &loaded.hotkey, None) {
                // non-fatal; the webview has no listener yet, so stash the
                // error for the frontend to drain via get_startup_error
                eprintln!("hotkey registration failed: {e}");
                let msg = format!("ERR_STARTUP_HOTKEY|{e}");
                *handle.state::<AppState>().startup_error.lock().unwrap() = Some(msg);
            }
            if let Err(e) = apply_autostart(&handle, loaded.autostart) {
                eprintln!("autostart sync failed: {e}");
            }
            context::start_watcher(handle.clone());
            build_tray(&handle, &loaded)?;
            setup::on_startup(&handle);
            update::start_background_checks(handle.clone());

            // Launched by autostart with --hidden: start minimized to tray.
            if std::env::args().any(|a| a == "--hidden") {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            toggle_recording,
            cancel_recording,
            set_hotkey_suspended,
            get_status,
            overlay_painted,
            get_startup_error,
            get_ui_lang,
            set_active_mode,
            get_history,
            clear_history,
            dict_list,
            dict_add,
            dict_remove,
            glossary_list,
            copy_text,
            test_stt,
            test_llm,
            last_recording_secs,
            compare_last,
            delete_model,
            setup_status,
            download_whisper_server,
            download_model,
            download_npu_cache,
            quick_setup,
            qwen_download_server,
            qwen_download_model,
            crisp_download_server,
            crisp_download_model,
            speech_download_server,
            speech_download_model,
            open_config_dir,
            quit_app,
            check_update,
            get_available_update,
            install_update,
            open_url
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                kill_engines(app);
            }
        });
}
