//! Local Qwen3-ASR engine (v0.12): llama.cpp's `llama-server` runs the
//! ggml-org GGUF conversion of Qwen3-ASR and takes the recording as an
//! `input_audio` part on `/v1/chat/completions`.
//!
//! Kept apart from the whisper engine on purpose: its own install folder
//! (`{app_data}/llama/` — `setup::find_server_exe` scans `bin/` for any
//! `*server*.exe`, and the llama.cpp archive also ships `ggml-rpc-server.exe`),
//! its own process slot, port and settings (`stt.qwen`).

use crate::settings::Settings;
use crate::setup::{self, FlagReset, ManagedServer};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// How a model is asked to transcribe (both run on the same llama-server).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    /// Qwen3-ASR: audio only, the vocabulary hint as the system message, a
    /// fixed language forced by prefilling `language X<asr_text>`.
    Qwen3Asr,
    /// NVIDIA Nemotron 3.5 Transcribe (v0.16): the instruction and the
    /// context terms in the user message next to the audio, no system
    /// message; the server needs `--reasoning off`.
    Nemotron,
}

/// Which llama-server build runs a model.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Build {
    /// The official llama.cpp release (`LLAMA_TAG`), in `{app_data}/llama/`.
    Upstream,
    /// Our build of maternion's fork (`NL_TAG`, v0.17) for the IQ3_NL /
    /// IQ2_NL types of llama.cpp PR #27983, in `{app_data}/llama-nl/`.
    Nl,
}

pub struct QwenModel {
    pub id: &'static str,
    family: Family,
    build: Build,
    /// Smallest dedicated GPU memory (MiB) that "auto" offloads to (Nemotron
    /// only; 0 = any real GPU): model + mmproj + KV cache must fit.
    min_vram_mb: u64,
    repo: &'static str,
    /// Hugging Face commit the files are pinned to.
    rev: &'static str,
    model_file: &'static str,
    model_sha256: &'static str,
    mmproj_file: &'static str,
    mmproj_sha256: &'static str,
    /// Model + mmproj, for the settings screen.
    pub size_mb: u64,
}

/// Q8_0 conversions by ggml-org (sizes and SHA-256 from the Hugging Face LFS
/// metadata; 0.6B checked against a local download).
/// "auto" keeps the IQ3_NL / IQ2_NL files on the CPU (v0.17). Measured on an
/// RTX 4070 Ti SUPER 16 GB with the whole IQ2_NL model offloaded (1.7 s per
/// sentence vs 2.8 s on 8 CPU threads), one of the 8 Japanese benchmark
/// sentences came out translated into English (CER 24% vs 2.5% on the CPU),
/// also with the audio encoder on the CPU: the fork's new GPU kernels for
/// these types are not trusted yet. "GPU" is still selectable.
const NL_NO_AUTO_GPU: u64 = u64::MAX;

pub const MODELS: &[QwenModel] = &[
    QwenModel {
        id: "0.6b",
        family: Family::Qwen3Asr,
        build: Build::Upstream,
        min_vram_mb: 0,
        repo: "ggml-org/Qwen3-ASR-0.6B-GGUF",
        rev: "928ab958557df9aa2ef1c93e0e83c7ad0933fae2",
        model_file: "Qwen3-ASR-0.6B-Q8_0.gguf",
        model_sha256: "bca259818b50ca7c4c05e9bdb35a5dc04fa039653a6d6f3f0f331f96f6aa1971",
        mmproj_file: "mmproj-Qwen3-ASR-0.6B-Q8_0.gguf",
        mmproj_sha256: "41a342b5e4c514e968cb756de6cd1b7be39eff43c44c57a2ef5fc6522e36603d",
        size_mb: 972,
    },
    QwenModel {
        id: "1.7b",
        family: Family::Qwen3Asr,
        build: Build::Upstream,
        min_vram_mb: 0,
        repo: "ggml-org/Qwen3-ASR-1.7B-GGUF",
        rev: "36a678687ba7d07a74ca70ccb0e36902e005fb80",
        model_file: "Qwen3-ASR-1.7B-Q8_0.gguf",
        model_sha256: "58e22d0532d4eacaf034cfac17a6fed159f37c41390c710186783be439d1fc57",
        mmproj_file: "mmproj-Qwen3-ASR-1.7B-Q8_0.gguf",
        mmproj_sha256: "46c1d533af3f354ceb37ce855dbceff7da7fa7cf1e6a523df3b13440bd164c0d",
        size_mb: 2404,
    },
    // 30B MoE (about 4B active). IQ4_NL is the type the llama.cpp PR
    // (#31471) validated next to Q8_0 (LibriSpeech WER 1.02 vs 1.03) at half
    // the size; the model's row widths (2688, 1856) are not multiples of 256,
    // so K-quants do not apply. maternion's conversion is made with upstream
    // llama.cpp after the merge (sakasegawa's GGUF is speech.cpp-only).
    QwenModel {
        id: "nemotron",
        family: Family::Nemotron,
        build: Build::Upstream,
        // 17.5 GiB model + 1.4 GiB mmproj + KV cache; a 24 GB card reports 24 576
        min_vram_mb: 23 * 1024,
        repo: "maternion/Nemotron-3.5-Transcribe-30B-A4B-IQ-GGUF",
        rev: "5965081f1dc2f58eacdb65f594c43a0ec2fa0ee1",
        model_file: "NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-IQ4_NL.gguf",
        model_sha256: "17e4459dcaebf6ffa4fb0203f6c07962007ad6d4deea95c373add685a4106d6b",
        mmproj_file: "mmproj-NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-F16.gguf",
        mmproj_sha256: "f28378cd7ebb8494012f78b8c3a271402d0daecb8acdfe61565c80196662facb",
        size_mb: 19276,
    },
    // v0.17: block-32 imatrix quants that fit the 2688/1856 row widths, from
    // the same repo and commit. They need the fork build (Build::Nl).
    QwenModel {
        id: "nemotron-iq3",
        family: Family::Nemotron,
        build: Build::Nl,
        // never "auto" (see NL_NO_AUTO_GPU)
        min_vram_mb: NL_NO_AUTO_GPU,
        repo: "maternion/Nemotron-3.5-Transcribe-30B-A4B-IQ-GGUF",
        rev: "5965081f1dc2f58eacdb65f594c43a0ec2fa0ee1",
        model_file: "NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-IQ3_NL.gguf",
        model_sha256: "75bd25ae4a07d8d735d20121f850d85e34f43ead734cbd621dfa6550f56672b9",
        mmproj_file: "mmproj-NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-F16.gguf",
        mmproj_sha256: "f28378cd7ebb8494012f78b8c3a271402d0daecb8acdfe61565c80196662facb",
        size_mb: 15613,
    },
    QwenModel {
        id: "nemotron-iq2",
        family: Family::Nemotron,
        build: Build::Nl,
        min_vram_mb: NL_NO_AUTO_GPU,
        repo: "maternion/Nemotron-3.5-Transcribe-30B-A4B-IQ-GGUF",
        rev: "5965081f1dc2f58eacdb65f594c43a0ec2fa0ee1",
        model_file: "NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-IQ2_NL.gguf",
        model_sha256: "3266fd250ee14b7476bcd670d468c454044f51b4d5a9cc601900bacbad78de29",
        mmproj_file: "mmproj-NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-F16.gguf",
        mmproj_sha256: "f28378cd7ebb8494012f78b8c3a271402d0daecb8acdfe61565c80196662facb",
        size_mb: 11913,
    },
];

/// llama.cpp build pinned like the Lemonade whisper builds: the Vulkan
/// archive also carries every CPU backend (ggml loads backends at runtime),
/// so one download serves GPU (`auto`/`gpu`) and CPU (`-dev none`).
///
/// Vulkan only, on every platform (v0.12.2, measured on an RTX 4070 Ti SUPER
/// with 15 s of Japanese): CUDA 12.4 ran no faster (0.6B 0.17 s vs 0.15 s,
/// 1.7B 0.29 s vs 0.31 s) for a 630 MB download, and the OpenVINO build
/// (Intel GPU/NPU) fails on the audio encoder ("failed to process mtmd
/// chunk"). llama.cpp has no AMD NPU backend.
///
/// b12110 (v0.16): the first builds with Nemotron 3.5 Transcribe (merged in
/// 28b812d, 2026-11-03). Asset SHA-256 from the GitHub release digests.
const LLAMA_TAG: &str = "b12110";

fn llama_asset() -> Option<(&'static str, &'static str)> {
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
        Some((
            "llama-b12110-bin-win-vulkan-x64.zip",
            "9732a5e48887ca54d0bfe4af4324dc85fd56cd8cda19b52df3542fa6ebe6874f",
        ))
    }
    #[cfg(all(windows, target_arch = "aarch64"))]
    {
        Some((
            "llama-b12110-bin-win-vulkan-arm64.zip",
            "2be672cf538aabfc9fcb22c21648422b01d623673f15c2742bd43a9bd1a11ce2",
        ))
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some((
            "llama-b12110-bin-ubuntu-vulkan-x64.tar.gz",
            "a5d741940956ec62e8783aee7e5a4c7c761af867d6f027c3277a51e1a3ac59b0",
        ))
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some((
            "llama-b12110-bin-ubuntu-vulkan-arm64.tar.gz",
            "1c68bf23d35230cc607e3d30f8d447d21fef500d9fa8d65e15520dfa3619ad73",
        ))
    }
    #[cfg(not(any(
        all(windows, any(target_arch = "x86_64", target_arch = "aarch64")),
        all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))
    )))]
    {
        None
    }
}

/// Our build of maternion/llama.cpp (branch nemo-transcribe-iq23nl, kept
/// merged onto upstream master, so it also has the Nemotron audio path) from
/// `.github/workflows/llama-nl.yml`, published as a prerelease of this repo.
const NL_TAG: &str = "llama-nl-58f922d";

fn nl_asset() -> Option<(&'static str, &'static str)> {
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
        Some(("llama-nl-58f922d-bin-win-vulkan-x64.zip", NL_SHA_WIN_X64))
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some(("llama-nl-58f922d-bin-ubuntu-vulkan-x64.tar.gz", NL_SHA_LINUX_X64))
    }
    #[cfg(not(any(
        all(windows, target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64")
    )))]
    {
        None
    }
}

const NL_SHA_WIN_X64: &str = "52e249740c5126010e810808a31f18a02f9f1772b47badb8dfebe7a8fec1a514";
const NL_SHA_LINUX_X64: &str = "71dbcd53049262f325890754dfe9791e4fdbeb6f175e1191fbb78ea660dd2c97";

fn build_tag(build: Build) -> &'static str {
    match build {
        Build::Upstream => LLAMA_TAG,
        Build::Nl => NL_TAG,
    }
}

/// (download URL, asset name, SHA-256) of a build for this platform.
fn build_asset(build: Build) -> Option<(String, &'static str, &'static str)> {
    match build {
        Build::Upstream => llama_asset().map(|(a, s)| {
            (format!("https://github.com/ggml-org/llama.cpp/releases/download/{LLAMA_TAG}/{a}"), a, s)
        }),
        Build::Nl => nl_asset().map(|(a, s)| {
            (format!("https://github.com/firemio/fire-speak/releases/download/{NL_TAG}/{a}"), a, s)
        }),
    }
}

/// Total context, split evenly across the slots (8,192 each). Qwen3-ASR
/// spends about 13 tokens per second of audio, so the 5-minute recording cap
/// is ~3,900 prompt tokens plus the transcript.
const CTX_SIZE: &str = "16384";
/// Parallel slots: the live caption request and the final transcription.
const SLOTS: &str = "2";
const MAX_TOKENS: u32 = 4096;
const HEALTH_TIMEOUT_SECS: u64 = 120;
/// Nemotron's 19 GB load from a cold disk, and its slower CPU decode of a
/// long recording, outlast the Qwen limits.
const NEMOTRON_HEALTH_TIMEOUT_SECS: u64 = 600;
const STT_TIMEOUT_SECS: u64 = 120;
const NEMOTRON_STT_TIMEOUT_SECS: u64 = 300;

const SETUP_REQUIRED_MSG: &str = "ERR_SETUP_REQUIRED";

static SERVER: Mutex<Option<ManagedServer>> = Mutex::new(None);
/// Serializes server starts and the install swap (a start must not spawn the
/// exe that a download is about to replace).
static START_LOCK: Mutex<()> = Mutex::new(());
static SERVER_DOWNLOADING: AtomicBool = AtomicBool::new(false);
static MODEL_DOWNLOADS: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[derive(Debug, Clone, Serialize)]
pub struct QwenModelInfo {
    pub id: String,
    pub installed: bool,
    pub size_mb: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QwenStatus {
    pub server_installed: bool,
    pub server_path: String,
    /// The model chosen in `stt.qwen.model` is on disk.
    pub model_installed: bool,
    pub models: Vec<QwenModelInfo>,
    pub server_running: bool,
    /// What `stt.qwen.accel` resolves to here: "gpu" | "cpu".
    pub effective_accel: String,
}

fn llama_dir(app: &AppHandle, build: Build) -> Result<PathBuf, String> {
    Ok(setup::app_data_dir(app)?.join(match build {
        Build::Upstream => "llama",
        Build::Nl => "llama-nl",
    }))
}

fn server_exe_name() -> &'static str {
    if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    }
}

fn find_exe(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            dirs.push(path);
        } else if path.file_name().and_then(|n| n.to_str()) == Some(server_exe_name()) {
            return Some(path);
        }
    }
    dirs.iter().find_map(|d| find_exe(d))
}

fn server_path(app: &AppHandle, build: Build) -> Option<PathBuf> {
    find_exe(&llama_dir(app, build).ok()?)
}

/// Written next to the install with its tag (v0.16); installs from before
/// have none.
const BUILD_FILE: &str = "BUILD";

/// The installed llama.cpp is the pinned build. An older upstream one still
/// runs Qwen3-ASR but not Nemotron, which needs b12110+.
fn server_current(app: &AppHandle, build: Build) -> bool {
    llama_dir(app, build)
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join(BUILD_FILE)).ok())
        .is_some_and(|t| t.trim() == build_tag(build))
}

/// The installed server can run `model`.
fn server_ready(app: &AppHandle, model: &str) -> bool {
    let build = build_of(model);
    server_path(app, build).is_some()
        && (family_of(model) != Family::Nemotron || server_current(app, build))
}

fn model_def(id: &str) -> Option<&'static QwenModel> {
    MODELS.iter().find(|m| m.id == id)
}

fn build_of(id: &str) -> Build {
    model_def(id).map_or(Build::Upstream, |m| m.build)
}

/// The model can run here: its server build exists for this platform.
fn model_available(m: &QwenModel) -> bool {
    build_asset(m.build).is_some()
}

fn family_of(id: &str) -> Family {
    model_def(id).map_or(Family::Qwen3Asr, |m| m.family)
}

/// (model, mmproj) paths of `id` when both are on disk.
fn model_paths(app: &AppHandle, id: &str) -> Option<(PathBuf, PathBuf)> {
    let m = model_def(id)?;
    let dir = setup::models_dir(app).ok()?;
    let (model, mmproj) = (dir.join(m.model_file), dir.join(m.mmproj_file));
    (model.exists() && mmproj.exists()).then_some((model, mmproj))
}

pub fn effective_accel(settings: &Settings) -> &'static str {
    match settings.stt.qwen.accel.as_str() {
        "gpu" => "gpu",
        "cpu" => "cpu",
        // The 19 GB model does not fit a typical 8–16 GB card, and a partial
        // Vulkan offload of its experts is slower than the CPU (v0.16, RTX
        // 4070 Ti SUPER 16 GB with 8 GB in use: 2.75–3.6 s per sentence on
        // the GPU, 2.0 s on 8 Ryzen threads; keeping the experts on the CPU
        // with --cpu-moe was slower still, 3.5 s). So "auto" offloads only to
        // a GPU that holds the whole model: a 24 GB card, or a Radeon APU
        // with that much memory assigned to graphics.
        // v0.17: the threshold is per model (`min_vram_mb`).
        _ if family_of(&settings.stt.qwen.model) == Family::Nemotron => {
            let hw = crate::hw::get();
            let min = model_def(&settings.stt.qwen.model).map_or(u64::MAX, |m| m.min_vram_mb);
            if (hw.nvidia || hw.amd_gpu) && hw.vram_mb >= min {
                "gpu"
            } else {
                "cpu"
            }
        }
        _ => {
            // An iGPU (Intel, the 2-CU Radeon of desktop Ryzen) can be slower
            // than the CPU; only offload to a real GPU.
            let hw = crate::hw::get();
            if hw.nvidia || hw.amd_gpu {
                "gpu"
            } else {
                "cpu"
            }
        }
    }
}

fn running() -> bool {
    SERVER
        .lock()
        .ok()
        .and_then(|mut g| g.as_mut().map(|m| matches!(m.child.try_wait(), Ok(None))))
        .unwrap_or(false)
}

pub fn status(app: &AppHandle, settings: &Settings) -> QwenStatus {
    let server = server_path(app, build_of(&settings.stt.qwen.model));
    QwenStatus {
        server_installed: server_ready(app, &settings.stt.qwen.model),
        server_path: server
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        model_installed: model_paths(app, &settings.stt.qwen.model).is_some(),
        models: MODELS
            .iter()
            .filter(|m| model_available(m))
            .map(|m| QwenModelInfo {
                id: m.id.to_string(),
                installed: model_paths(app, m.id).is_some(),
                size_mb: m.size_mb,
            })
            .collect(),
        server_running: running(),
        effective_accel: effective_accel(settings).to_string(),
    }
}

// ---------------------------------------------------------------------------
// Process management
// ---------------------------------------------------------------------------

pub async fn ensure_server(app: AppHandle) -> Result<u16, String> {
    let settings = app
        .state::<crate::AppState>()
        .settings
        .lock()
        .unwrap()
        .clone();
    ensure_server_for(app, settings).await
}

/// `ensure_server` for given settings rather than the saved ones: a dictation
/// passes its own snapshot, the model comparison (v0.20) another model's.
pub async fn ensure_server_for(app: AppHandle, settings: Settings) -> Result<u16, String> {
    tokio::task::spawn_blocking(move || ensure_server_blocking(&app, &settings))
        .await
        .map_err(|e| format!("ERR_INTERNAL|server start: {e}"))?
}

fn ensure_server_blocking(app: &AppHandle, settings: &Settings) -> Result<u16, String> {
    let q = &settings.stt.qwen;
    let exe = server_path(app, build_of(&q.model))
        .filter(|_| server_ready(app, &q.model))
        .ok_or_else(|| SETUP_REQUIRED_MSG.to_string())?;
    let (model, mmproj) =
        model_paths(app, &q.model).ok_or_else(|| SETUP_REQUIRED_MSG.to_string())?;
    let accel = effective_accel(settings);
    let signature = format!(
        "{}|{}|{}|{}|{}",
        exe.display(),
        model.display(),
        q.server_port,
        q.threads,
        accel
    );

    let _start = START_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let stale = {
        let mut guard = SERVER.lock().unwrap_or_else(|e| e.into_inner());
        let reusable = guard.as_mut().is_some_and(|m| {
            m.signature == signature
                && matches!(m.child.try_wait(), Ok(None))
                && health(q.server_port) == Some(200)
        });
        if reusable {
            return Ok(q.server_port);
        }
        guard.take()
    };
    if let Some(mut m) = stale {
        setup::terminate(&mut m.child);
    }

    if setup::tcp_ok(q.server_port, Duration::from_millis(300)) {
        std::thread::sleep(Duration::from_millis(400));
        if setup::tcp_ok(q.server_port, Duration::from_millis(300)) {
            return Err(format!("ERR_PORT_IN_USE|{}", q.server_port));
        }
    }

    let mut cmd = Command::new(&exe);
    cmd.arg("-m")
        .arg(&model)
        .arg("--mmproj")
        .arg(&mmproj)
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(q.server_port.to_string())
        .arg("-t")
        .arg(q.threads.to_string())
        .arg("-c")
        .arg(CTX_SIZE)
        .arg("-np")
        .arg(SLOTS)
        .arg("--no-webui");
    if family_of(&q.model) == Family::Nemotron {
        // its chat template thinks by default: without this the server
        // answers only reasoning and an empty transcript
        cmd.arg("--reasoning").arg("off");
    }
    if accel == "cpu" {
        cmd.arg("-dev").arg("none");
    }
    let mut managed = setup::spawn_bound(cmd, &exe, signature)?;

    // The port opens before the model is loaded (`/health` answers 503
    // "Loading model" until then), so wait for 200 rather than a connect.
    let health_secs = match family_of(&q.model) {
        Family::Nemotron => NEMOTRON_HEALTH_TIMEOUT_SECS,
        Family::Qwen3Asr => HEALTH_TIMEOUT_SECS,
    };
    let deadline = Instant::now() + Duration::from_secs(health_secs);
    loop {
        if let Ok(Some(status)) = managed.child.try_wait() {
            eprintln!("llama-server exited immediately (exit: {status})");
            return Err("ERR_SERVER_DIED".to_string());
        }
        if health(q.server_port) == Some(200) {
            break;
        }
        if Instant::now() >= deadline {
            setup::terminate(&mut managed.child);
            return Err(format!(
                "ERR_SERVER_START|health check timeout ({health_secs}s)"
            ));
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    *SERVER.lock().unwrap_or_else(|e| e.into_inner()) = Some(managed);
    let _ = app.emit("server-state", true);
    Ok(q.server_port)
}

/// HTTP status of `GET /health`, or None when nothing answers. Plain
/// HTTP/1.0 over a socket: this runs on a blocking thread.
fn health(port: u16) -> Option<u16> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream =
        std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    stream
        .write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .ok()?;
    let mut head = [0u8; 16];
    let n = stream.read(&mut head).ok()?;
    // "HTTP/1.1 200 OK"
    std::str::from_utf8(&head[..n])
        .ok()?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

/// Delete `id`'s model file, and its mmproj unless another installed model
/// uses the same one (v0.20, the storage card). The server is stopped first.
pub fn delete_model(app: &AppHandle, id: &str) -> Result<(), String> {
    let m = model_def(id).ok_or_else(|| format!("ERR_INTERNAL|unknown model: {id}"))?;
    kill(app);
    let dir = setup::models_dir(app)?;
    let model = dir.join(m.model_file);
    if model.exists() {
        std::fs::remove_file(&model).map_err(|e| format!("ERR_FILE_IO|delete model: {e}"))?;
    }
    let shared = MODELS
        .iter()
        .any(|o| o.id != m.id && o.mmproj_file == m.mmproj_file && dir.join(o.model_file).exists());
    let mmproj = dir.join(m.mmproj_file);
    if !shared && mmproj.exists() {
        std::fs::remove_file(&mmproj).map_err(|e| format!("ERR_FILE_IO|delete mmproj: {e}"))?;
    }
    Ok(())
}

pub fn kill(app: &AppHandle) {
    let taken = SERVER.lock().ok().and_then(|mut g| g.take());
    if let Some(mut m) = taken {
        setup::terminate(&mut m.child);
        let _ = app.emit("server-state", false);
    }
}

/// Start the server in the background and run one second of silence through
/// it, so the first dictation does not wait for the model load or the GPU
/// shader compile (~7 s with Vulkan). No-op unless engine = qwen and the
/// server and model are installed.
pub fn prewarm(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let settings = app.state::<crate::AppState>().settings.lock().unwrap().clone();
        let build = build_of(&settings.stt.qwen.model);
        if settings.stt.engine != "qwen" || server_path(&app, build).is_none() {
            return;
        }
        // an install from before v0.16 (or an older fork build): swap in the
        // pinned build (36 MB), whose success path prewarms again
        if !server_current(&app, build) {
            if !SERVER_DOWNLOADING.load(Ordering::SeqCst) {
                eprintln!("qwen: llama.cpp is not {}; updating", build_tag(build));
                if let Err(e) = download_server(app.clone()).await {
                    eprintln!("qwen: llama.cpp update failed: {e}");
                }
            }
            return;
        }
        if model_paths(&app, &settings.stt.qwen.model).is_none() {
            return;
        }
        if let Ok(wav) = crate::audio::wav_bytes(&[0i16; 16000]) {
            if let Err(e) = transcribe(&app, &settings, wav, None).await {
                eprintln!("qwen prewarm failed: {e}");
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Transcription
// ---------------------------------------------------------------------------

/// Qwen3-ASR language names for the whisper codes in `Settings::language`.
fn language_name(code: &str) -> Option<&'static str> {
    Some(match code {
        "ja" => "Japanese",
        "en" => "English",
        "zh" => "Chinese",
        "ko" => "Korean",
        "es" => "Spanish",
        "fr" => "French",
        "de" => "German",
        "pt" => "Portuguese",
        "ru" => "Russian",
        "vi" => "Vietnamese",
        "id" => "Indonesian",
        _ => return None,
    })
}

/// Split Qwen3-ASR's raw output `language Japanese<asr_text>…` into the
/// detected language and the text. Output without the tag (an endpoint that
/// already strips it) is all text.
pub fn parse_asr_output(raw: &str) -> (Option<String>, String) {
    match raw.split_once("<asr_text>") {
        Some((head, text)) => {
            let lang = head
                .trim()
                .strip_prefix("language")
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty());
            (lang, text.trim().to_string())
        }
        None => (None, raw.trim().to_string()),
    }
}

/// `prompt` (the clipboard vocabulary hint) goes in as the system message —
/// Qwen3-ASR's context-biasing input. A fixed recognition language is forced
/// by prefilling the assistant turn with its language tag.
pub async fn transcribe(
    app: &AppHandle,
    settings: &Settings,
    wav: Vec<u8>,
    prompt: Option<&str>,
) -> Result<crate::stt::Transcript, String> {
    let port = ensure_server_for(app.clone(), settings.clone()).await?;
    let family = family_of(&settings.stt.qwen.model);
    transcribe_at(port, family, &settings.language, wav, prompt).await
}

/// The model card's "readable text" instruction (fillers and accidental
/// repetitions dropped, the rest kept as spoken) — dictation wants clean
/// text, and the LLM pass does any further rewriting. Vocabulary goes in
/// as the card's contextual-transcription "Context terms:".
pub fn nemotron_instruction(language: &str, prompt: Option<&str>) -> String {
    let lang = language_name(language).unwrap_or("as spoken");
    let mut s = format!(
        "Audio transcription. Language: {lang}. Wording: omit fillers and accidental repetitions; \
         keep the remaining spoken wording unchanged. Formatting: punctuation and capitalization; \
         numbers in their standard written form. Output: transcript only."
    );
    // the hint is "A、B。" / "A, B." (context.rs); drop its own full stop
    let terms = prompt.map(|p| p.trim().trim_end_matches(['。', '.']).trim_end());
    if let Some(p) = terms.filter(|p| !p.is_empty()) {
        s.push_str(&format!(" Context terms: {p}."));
    }
    s
}

fn request_body(family: Family, language: &str, wav: &[u8], prompt: Option<&str>) -> serde_json::Value {
    use base64::Engine;
    let audio = serde_json::json!({
        "type": "input_audio",
        "input_audio": {
            "data": base64::engine::general_purpose::STANDARD.encode(wav),
            "format": "wav",
        },
    });
    let mut messages = Vec::new();
    match family {
        Family::Qwen3Asr => {
            if let Some(p) = prompt.filter(|p| !p.trim().is_empty()) {
                messages.push(serde_json::json!({ "role": "system", "content": p }));
            }
            messages.push(serde_json::json!({ "role": "user", "content": [audio] }));
            if let Some(name) = language_name(language) {
                messages.push(serde_json::json!({
                    "role": "assistant",
                    "content": format!("language {name}<asr_text>"),
                }));
            }
        }
        Family::Nemotron => {
            messages.push(serde_json::json!({
                "role": "user",
                "content": [
                    { "type": "text", "text": nemotron_instruction(language, prompt) },
                    audio,
                ],
            }));
        }
    }
    serde_json::json!({
        "messages": messages,
        "temperature": 0,
        "max_tokens": MAX_TOKENS,
    })
}

/// Nemotron's transcript with a leaked reasoning block (`<think>…</think>`)
/// and speaker tags (`<spk:0>`) removed. `--reasoning off` normally keeps
/// both out; this is the fallback so they never get pasted.
pub fn clean_nemotron_output(raw: &str) -> String {
    let s = match raw.find("</think>") {
        Some(end) => &raw[end + "</think>".len()..],
        None => raw,
    };
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("<spk:") {
        out.push_str(&rest[..i]);
        rest = rest[i..].find('>').map_or("", |j| &rest[i + j + 1..]);
    }
    out.push_str(rest);
    // a removed tag can leave two spaces or a leading space on a line
    let lines: Vec<String> = out
        .lines()
        .map(|l| l.split(' ').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "))
        .collect();
    lines.join("
").trim().to_string()
}

async fn transcribe_at(
    port: u16,
    family: Family,
    language: &str,
    wav: Vec<u8>,
    prompt: Option<&str>,
) -> Result<crate::stt::Transcript, String> {
    let body = request_body(family, language, &wav, prompt);

    let resp = reqwest::Client::builder()
        .timeout(Duration::from_secs(match family {
            Family::Nemotron => NEMOTRON_STT_TIMEOUT_SECS,
            Family::Qwen3Asr => STT_TIMEOUT_SECS,
        }))
        .build()
        .map_err(|e| format!("ERR_INTERNAL|http client: {e}"))?
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("ERR_STT_NETWORK|{e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        eprintln!(
            "qwen STT failed (HTTP {}): {}",
            status.as_u16(),
            text.chars().take(200).collect::<String>()
        );
        return Err(format!("ERR_STT_HTTP|{}", status.as_u16()));
    }
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("ERR_STT_NETWORK|invalid response: {e}"))?;
    let raw = v["choices"][0]["message"]["content"].as_str().unwrap_or("");
    let (lang, text) = match family {
        Family::Nemotron => (None, clean_nemotron_output(raw)),
        Family::Qwen3Asr => parse_asr_output(raw),
    };
    // Qwen3-ASR tags audio it hears no speech in as "language None".
    let no_speech = lang.as_deref() == Some("None");
    Ok(crate::stt::Transcript { text, no_speech })
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/// Install the llama.cpp build the selected model needs into
/// `{app_data}/llama/` or `{app_data}/llama-nl/` (staged in `<dir>.new/`,
/// verified, then swapped in). A second call while one runs joins it
/// (returns Ok; the running one's events report the outcome).
pub async fn download_server(app: AppHandle) -> Result<(), String> {
    if SERVER_DOWNLOADING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let result = {
        let _reset = FlagReset(&SERVER_DOWNLOADING);
        download_server_inner(&app).await
    };
    match &result {
        Ok(()) => prewarm(&app),
        Err(e) => setup::emit_progress(&app, "qwen-server", "llama-server", 0, 0, true, Some(e)),
    }
    result
}

async fn download_server_inner(app: &AppHandle) -> Result<(), String> {
    let model = app.state::<crate::AppState>().settings.lock().unwrap().stt.qwen.model.clone();
    let build = build_of(&model);
    let (url, asset, sha256) =
        build_asset(build).ok_or_else(|| "ERR_NO_SERVER_ASSET".to_string())?;
    let dir = llama_dir(app, build)?;
    let mut staging_name = dir.file_name().unwrap_or_default().to_os_string();
    staging_name.push(".new");
    let staging = dir.with_file_name(staging_name);
    if staging.exists() {
        let _ = tokio::fs::remove_dir_all(&staging).await;
    }
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(|e| format!("ERR_FILE_IO|create dir: {e}"))?;
    let archive = staging.join(if cfg!(windows) { "_llama.zip" } else { "_llama.tar.gz" });

    let staged = async {
        let client = setup::download_client()?;
        let (downloaded, total) =
            setup::stream_download(app, &client, &url, &archive, "qwen-server", asset).await?;
        let a = archive.clone();
        let actual = tokio::task::spawn_blocking(move || setup::sha256_file(&a))
            .await
            .map_err(|e| format!("ERR_INTERNAL|hash: {e}"))??;
        if actual != sha256 {
            return Err(format!("ERR_DOWNLOAD_FAILED|checksum mismatch for {asset}"));
        }
        let (a, s) = (archive.clone(), staging.clone());
        tokio::task::spawn_blocking(move || setup::extract_server_archive(&a, &s))
            .await
            .map_err(|e| format!("ERR_INTERNAL|extract: {e}"))??;
        let _ = tokio::fs::remove_file(&archive).await;
        let exe = find_exe(&staging).ok_or_else(|| "ERR_NO_SERVER_ASSET".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("ERR_FILE_IO|chmod server: {e}"))?;
        }
        #[cfg(not(unix))]
        let _ = exe;
        std::fs::write(staging.join(BUILD_FILE), build_tag(build))
            .map_err(|e| format!("ERR_FILE_IO|write build tag: {e}"))?;
        Ok::<(u64, u64), String>((downloaded, total))
    }
    .await;
    let (downloaded, total) = match staged {
        Ok(v) => v,
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(e);
        }
    };

    // Swap with no server start in between; the running server holds the
    // old exe open (Windows), so stop it first.
    let app2 = app.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let _start = START_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        kill(&app2);
        if dir.exists() {
            std::fs::remove_dir_all(&dir)
                .map_err(|e| format!("ERR_FILE_IO|remove old server: {e}"))?;
        }
        std::fs::rename(&staging, &dir).map_err(|e| format!("ERR_FILE_IO|install server: {e}"))
    })
    .await
    .map_err(|e| format!("ERR_INTERNAL|install: {e}"))??;

    setup::emit_progress(app, "qwen-server", asset, downloaded, total.max(downloaded), true, None);
    Ok(())
}

/// Download model + mmproj of `id` (each verified by SHA-256). Progress
/// events carry kind "qwen-model" and name `id`; the mmproj comes first, so
/// the bar runs twice. Joins a running download of the same model.
pub async fn download_model(app: AppHandle, id: String) -> Result<(), String> {
    let model = model_def(&id).ok_or_else(|| format!("ERR_INTERNAL|unknown model: {id}"))?;
    {
        let mut list = MODEL_DOWNLOADS.lock().unwrap();
        if list.contains(&id) {
            return Ok(());
        }
        list.push(id.clone());
    }
    let result = download_model_inner(&app, model).await;
    MODEL_DOWNLOADS.lock().unwrap().retain(|m| m != &id);
    match &result {
        Ok(()) => prewarm(&app),
        Err(e) => setup::emit_progress(&app, "qwen-model", &id, 0, 0, true, Some(e)),
    }
    result
}

async fn download_model_inner(app: &AppHandle, m: &QwenModel) -> Result<(), String> {
    let client = setup::download_client()?;
    let dir = setup::models_dir(app)?;
    let mut done = (0u64, 0u64);
    for (file, sha256) in [(m.mmproj_file, m.mmproj_sha256), (m.model_file, m.model_sha256)] {
        let dest = dir.join(file);
        if dest.exists() {
            continue;
        }
        let part = dir.join(format!("{file}.part"));
        let url = format!("https://huggingface.co/{}/resolve/{}/{file}", m.repo, m.rev);
        let (downloaded, total) =
            setup::stream_download(app, &client, &url, &part, "qwen-model", m.id).await?;
        let p = part.clone();
        let actual = tokio::task::spawn_blocking(move || setup::sha256_file(&p))
            .await
            .map_err(|e| format!("ERR_INTERNAL|hash: {e}"))??;
        if actual != sha256 {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(format!("ERR_DOWNLOAD_FAILED|checksum mismatch for {file}"));
        }
        tokio::fs::rename(&part, &dest)
            .await
            .map_err(|e| format!("ERR_FILE_IO|rename model: {e}"))?;
        done = (done.0 + downloaded, done.1 + total.max(downloaded));
    }
    setup::emit_progress(app, "qwen-model", m.id, done.0, done.1, true, None);
    Ok(())
}

fn downloading_model(id: &str) -> bool {
    MODEL_DOWNLOADS.lock().unwrap().iter().any(|m| m == id)
}

/// One-click setup for engine = qwen: server, then the selected model, then
/// prewarm. Steps already done are skipped.
pub async fn quick_setup(app: AppHandle) -> Result<(), String> {
    let id = app.state::<crate::AppState>().settings.lock().unwrap().stt.qwen.model.clone();
    if !server_ready(&app, &id) {
        download_server(app.clone()).await?;
        while SERVER_DOWNLOADING.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        if !server_ready(&app, &id) {
            return Err(SETUP_REQUIRED_MSG.to_string());
        }
    }
    if model_paths(&app, &id).is_none() {
        download_model(app.clone(), id.clone()).await?;
        while downloading_model(&id) {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        if model_paths(&app, &id).is_none() {
            return Err(SETUP_REQUIRED_MSG.to_string());
        }
    }
    prewarm(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_language_tag() {
        let (lang, text) = parse_asr_output("language Japanese<asr_text>明日の会議は午後三時からです。");
        assert_eq!(lang.as_deref(), Some("Japanese"));
        assert_eq!(text, "明日の会議は午後三時からです。");
        let (lang, text) = parse_asr_output("language None<asr_text>");
        assert_eq!(lang.as_deref(), Some("None"));
        assert_eq!(text, "");
        let (lang, text) = parse_asr_output(" hello ");
        assert_eq!(lang, None);
        assert_eq!(text, "hello");
    }

    /// Against a llama-server with Qwen3-ASR already listening on 8179:
    /// `FIRE_SPEAK_QWEN_WAV=<16 kHz wav> cargo test --lib live_server -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_server() {
        let wav = std::fs::read(std::env::var("FIRE_SPEAK_QWEN_WAV").unwrap()).unwrap();
        // FIRE_SPEAK_QWEN_FAMILY=nemotron for a server running Nemotron
        let family = match std::env::var("FIRE_SPEAK_QWEN_FAMILY").as_deref() {
            Ok("nemotron") => Family::Nemotron,
            _ => Family::Qwen3Asr,
        };
        let t = transcribe_at(8179, family, "ja", wav.clone(), Some("fire-speak")).await.unwrap();
        println!("ja+prompt: {:?}", t);
        assert!(!t.text.is_empty() && !t.text.contains("<asr_text>"));
        let t = transcribe_at(8179, family, "auto", wav, None).await.unwrap();
        println!("auto: {:?}", t);
        let silence = crate::audio::wav_bytes(&[0i16; 16000]).unwrap();
        println!("silence: {:?}", transcribe_at(8179, family, "ja", silence, None).await.unwrap());
    }

    #[test]
    fn nemotron_request_puts_the_instruction_next_to_the_audio() {
        let b = request_body(Family::Nemotron, "ja", b"RIFF", Some("fire-speak, Tauri"));
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 1, "no system message, no prefill");
        assert_eq!(msgs[0]["role"], "user");
        let text = msgs[0]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("Language: Japanese."));
        assert!(text.ends_with("Context terms: fire-speak, Tauri."));
        assert_eq!(msgs[0]["content"][1]["type"], "input_audio");
        assert!(nemotron_instruction("auto", None).contains("Language: as spoken."));
        assert_eq!(clean_nemotron_output("<think>x</think> 明日です。"), "明日です。");
        assert_eq!(clean_nemotron_output("<spk:0> hello <spk:1> world"), "hello world");
        assert_eq!(clean_nemotron_output("一行目。
二行目。"), "一行目。
二行目。");
        assert_eq!(clean_nemotron_output("そのまま"), "そのまま");
        assert!(!nemotron_instruction("ja", Some("  ")).contains("Context terms"));
        assert!(nemotron_instruction("ja", Some("Tauri、ラグナ。")).ends_with("Context terms: Tauri、ラグナ."));
        // Qwen3-ASR keeps its own shape
        let b = request_body(Family::Qwen3Asr, "ja", b"RIFF", Some("x"));
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        assert_eq!(msgs[2]["content"], "language Japanese<asr_text>");
    }

    #[test]
    fn models_are_known() {
        assert!(model_def("0.6b").is_some());
        assert!(model_def("1.7b").is_some());
        assert_eq!(family_of("nemotron"), Family::Nemotron);
        assert_eq!(family_of("1.7b"), Family::Qwen3Asr);
        assert!(model_def("small").is_none());
        assert_eq!(language_name("ja"), Some("Japanese"));
        assert_eq!(language_name("auto"), None);
    }

    #[test]
    fn small_nemotrons_run_on_the_fork_build() {
        for id in ["nemotron-iq3", "nemotron-iq2"] {
            assert_eq!(family_of(id), Family::Nemotron);
            assert_eq!(build_of(id), Build::Nl);
        }
        assert_eq!(build_of("nemotron"), Build::Upstream);
        assert_eq!(build_of("0.6b"), Build::Upstream);
        // the fork's GPU kernels are not trusted for "auto"
        for id in ["nemotron-iq3", "nemotron-iq2"] {
            assert_eq!(model_def(id).unwrap().min_vram_mb, NL_NO_AUTO_GPU);
        }
    }

    #[test]
    fn pins_are_filled() {
        for m in MODELS {
            assert_eq!(m.model_sha256.len(), 64, "{}", m.id);
            assert_eq!(m.mmproj_sha256.len(), 64, "{}", m.id);
        }
        for build in [Build::Upstream, Build::Nl] {
            if let Some((url, _, sha)) = build_asset(build) {
                assert_eq!(sha.len(), 64, "{url}");
            }
        }
    }
}
