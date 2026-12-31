//! Proof-only stand-ins for a runner without a microphone or signed-in user.
//! Compiled only when the `proof-windows-dictation` feature is enabled.

use std::{
  io::Write,
  path::PathBuf,
  sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
  },
  thread::{self, JoinHandle},
  time::{Duration, SystemTime, UNIX_EPOCH},
};

use tauri::AppHandle;

pub const SAMPLE_RATE: u32 = 16_000;
pub const CHANNELS: usize = 1;
const CHUNK_SAMPLES: usize = 160;
const CHUNK_INTERVAL: Duration = Duration::from_millis(10);
const TONE_CHUNKS: usize = 50;
const DEFAULT_TEXT: &str = "Sample dictation text for verification.";

static OPEN_STREAMS: AtomicUsize = AtomicUsize::new(0);
static TRANSCRIBE_COUNT: AtomicUsize = AtomicUsize::new(0);

pub fn active() -> bool {
  std::env::var_os("STELLA_DICTATION_PROOF_LOG").is_some()
}

pub fn enable_for_proof(app: &AppHandle) {
  if active() {
    log_line("proof_enabled");
    crate::dictation::apply_feature_gate(app, true);
  }
  // Proof-only seed for Windows setup proof cases 5 & 6: replaces a signed-in
  // Stella account (LocalAgents gate) and an expired provider session probe so
  // the real NoticeStore (loaded from ai-sign-in-notice-v1.json), toast
  // notification, and notification click handler run end to end.
  if std::env::var_os("STELLA_SETUP_PROOF_SIGNIN_EXPIRED").is_some() {
    use std::collections::HashSet;
    use tauri::Manager;
    if let Some(gates) = app.try_state::<crate::feature_gate::FeatureGates>() {
      gates.enable_for_proof(HashSet::from([
        crate::feature_gate::DesktopFeature::LocalAgents,
      ]));
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
      tokio::time::sleep(Duration::from_secs(2)).await;
      let (before, after) = if let Some(gates) =
        handle.try_state::<crate::feature_gate::FeatureGates>()
      {
        let before = gates.is_enabled(crate::feature_gate::DesktopFeature::LocalAgents);
        gates.enable_for_proof(HashSet::from([
          crate::feature_gate::DesktopFeature::LocalAgents,
        ]));
        let after = gates.is_enabled(crate::feature_gate::DesktopFeature::LocalAgents);
        (before, after)
      } else {
        (false, false)
      };
      log_line(&format!(
        "setup_proof_signin_expired local_agents_before={before} local_agents_after={after}"
      ));
      crate::ai_sign_in_notice::observe_proof_not_signed_in(
        &handle,
        crate::ai_sign_in_notice::AiTool::ChatGpt,
      );
    });
  }
  // Proof-only seed for Windows setup proof case 7: replaces a real microphone
  // silence failure by entering `dictation_notice::on_failure` directly so the
  // real Windows toast notification and click-to-Settings handler run end to end.
  if std::env::var_os("STELLA_SETUP_PROOF_DICTATION_NOTICE").is_some() {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
      tokio::time::sleep(Duration::from_secs(2)).await;
      log_line("setup_proof_dictation_notice");
      crate::dictation_notice::on_failure(
        &handle,
        crate::dictation::Failure::NothingHeard,
        None,
      );
    });
  }
}

pub fn model_path() -> Option<PathBuf> {
  active().then(|| PathBuf::from("proof-model.gguf"))
}

/// Three formatted runs (`alpha `, bold `beta`, ` gamma`) for the Windows
/// multi-run unread-paste proof, routed through the normal formatting path.
pub fn formatted_runs() -> Option<Vec<crate::dictation_format::Segment>> {
  if !active() || std::env::var_os("STELLA_DICTATION_PROOF_FORMATTED").is_none() {
    return None;
  }
  use crate::dictation_format::Segment;
  Some(vec![
    Segment::Text {
      text: "alpha ".to_owned(),
      bold: false,
    },
    Segment::Text {
      text: "beta".to_owned(),
      bold: true,
    },
    Segment::Text {
      text: " gamma".to_owned(),
      bold: false,
    },
  ])
}

pub fn transcribe(samples: &[f32], prewarm: bool) -> (Option<String>, Option<String>) {
  if prewarm || samples.is_empty() {
    return (Some(String::new()), Some("proof".to_owned()));
  }
  if let Some(path) = std::env::var_os("STELLA_DICTATION_PROOF_TEXT_FILE")
    && let Ok(raw) = std::fs::read_to_string(path)
  {
    let text = raw.trim().to_owned();
    if !text.is_empty() {
      log_line(&format!(
        "worker_transcribe samples={} text={text}",
        samples.len()
      ));
      return (Some(text), Some("proof".to_owned()));
    }
  }
  let base = std::env::var("STELLA_DICTATION_PROOF_TEXT")
    .ok()
    .filter(|value| !value.trim().is_empty())
    .unwrap_or_else(|| DEFAULT_TEXT.to_owned());
  let index = TRANSCRIBE_COUNT.fetch_add(1, Ordering::SeqCst) + 1;
  let text = format!("{base} [{index}]");
  log_line(&format!(
    "worker_transcribe samples={} text={text}",
    samples.len()
  ));
  (Some(text), Some("proof".to_owned()))
}

pub fn log_preview_regions(
  origin: Option<(f64, f64, f64)>,
  regions: &[(f64, f64, f64, f64)],
) {
  if !active() {
    return;
  }
  let origin_str = origin.map_or_else(
    || "none".to_owned(),
    |(x, y, scale)| format!("{x:.1},{y:.1},{scale:.3}"),
  );
  let regions_str = regions
    .iter()
    .map(|(x, y, w, h)| format!("{x:.1},{y:.1},{w:.1},{h:.1}"))
    .collect::<Vec<_>>()
    .join(";");
  log_line(&format!(
    "preview_regions origin={origin_str} regions={regions_str}"
  ));
}

fn log_line(line: &str) {
  let Some(path) = std::env::var_os("STELLA_DICTATION_PROOF_LOG") else {
    return;
  };
  let path = PathBuf::from(path);
  let ts_ms = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map_or(0, |duration| duration.as_millis());
  if let Ok(mut file) =
    crate::local_store::open_private(crate::local_store::OpenMode::Append, &path)
  {
    if let Err(error) = writeln!(file, "ts_ms={ts_ms} {line}") {
      tracing::warn!(%error, "dictation proof log write failed");
    } else if let Err(error) = file.flush() {
      tracing::warn!(%error, "dictation proof log flush failed");
    }
  }
}

/// Synthetic input stream whose open count changes only on creation and drop.
pub struct ProofStream {
  stop: Arc<AtomicBool>,
  thread: Option<JoinHandle<()>>,
}

impl ProofStream {
  pub fn open(mut push: impl FnMut(&[f32]) + Send + 'static) -> Option<Self> {
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = Arc::clone(&stop);
    let thread = thread::Builder::new()
      .name("dictation-proof-input".to_owned())
      .spawn(move || {
        let mut phase = 0.0_f32;
        let step = std::f32::consts::TAU * 440.0 / SAMPLE_RATE as f32;
        let mut chunk = [0.0_f32; CHUNK_SAMPLES];
        let mut chunk_index = 0_usize;
        while !worker_stop.load(Ordering::Acquire) {
          if chunk_index < TONE_CHUNKS {
            for sample in &mut chunk {
              *sample = 0.15 * phase.sin();
              phase = (phase + step).rem_euclid(std::f32::consts::TAU);
            }
          } else {
            chunk.fill(0.0);
          }
          push(&chunk);
          chunk_index = chunk_index.saturating_add(1);
          thread::sleep(CHUNK_INTERVAL);
        }
      })
      .ok()?;
    let count = OPEN_STREAMS.fetch_add(1, Ordering::SeqCst) + 1;
    log_line(&format!("stream_open open_streams={count}"));
    Some(Self {
      stop,
      thread: Some(thread),
    })
  }
}

impl Drop for ProofStream {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::Release);
    if let Some(thread) = self.thread.take()
      && thread.join().is_err()
    {
      tracing::warn!("dictation proof input thread panicked");
    }
    let count = OPEN_STREAMS.fetch_sub(1, Ordering::SeqCst) - 1;
    log_line(&format!("stream_drop open_streams={count}"));
  }
}
