//! Where the speech model runs on Windows: the graphics card through Vulkan
//! where the Vulkan 1.2 loader lists a physical device, otherwise the processor.
//!
//! A graphics driver that crashes while the model starts on it cannot be
//! caught, and it takes the worker process down with it. So a marker file
//! is written before a worker's first request on the graphics card (model
//! load and first decode) and removed once that request is answered with
//! text. A worker that dies first leaves it behind, and so does one that
//! answers without text (the model or its first decode failed on the card):
//! that request is transcribed again on the processor, and so is the rest
//! of the session. At the next launch, one failed start is retried on the
//! graphics card; after [`MAX_CRASHED_STARTS`], the processor is kept until
//! the next build of stella, and Settings says why.
//!
//! The worker never loads OBS Studio's Vulkan hook layer, which the Vulkan
//! loader would otherwise put into every Vulkan process: stella draws
//! nothing through Vulkan, and holding the hook's DLL keeps OBS from
//! updating it.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine run the worker"
  )
)]

use std::sync::{Mutex, OnceLock};

use serde::Serialize;

use crate::device_preference::DevicePreference;

/// Crashed starts on the graphics card after which the processor is kept.
pub const MAX_CRASHED_STARTS: u32 = 2;
const MARKER_FILE_NAME: &str = "dictation-gpu-start";
const BUILD: &str = env!("CARGO_PKG_VERSION");
/// The speech engine leaves Vulkan alone while this is set.
#[cfg(target_os = "windows")]
const VULKAN_OFF: &str = "GGML_DISABLE_VULKAN";
/// The off switch OBS Studio's Vulkan layer manifest names.
#[cfg(target_os = "windows")]
const OBS_LAYER_OFF: &str = "DISABLE_VULKAN_OBS_CAPTURE";

/// Where the speech model runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Backend {
  Gpu,
  /// No graphics card the speech engine can use: no Vulkan 1.2 driver, or
  /// a build without the Vulkan backend.
  Cpu,
  /// The graphics card failed to start the model [`MAX_CRASHED_STARTS`]
  /// times under this build.
  CpuAfterGpuCrash,
  /// The graphics card failed on a request in this session; the next
  /// launch chooses again.
  CpuForThisSession,
}

/// Whether this computer can run the speech model on its graphics card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GpuSupport {
  Vulkan,
  Missing,
}

/// A start on the graphics card that has not been answered yet, and how
/// many before it under the same build never were.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartMarker {
  build: String,
  crashed_starts: u32,
}

impl StartMarker {
  fn parse(stored: &str) -> Option<Self> {
    let (build, count) = stored.split_once(' ')?;
    Some(Self {
      build: build.to_string(),
      crashed_starts: count.parse().ok()?,
    })
  }

  fn render(&self) -> String {
    format!("{} {}", self.build, self.crashed_starts)
  }
}

/// What the marker file held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkerRead {
  Absent,
  Present(StartMarker),
  /// There, but unreadable: a start that crashed while writing it.
  Unreadable,
}

/// The starts under `build` that crashed, as the marker counts them; a
/// marker another build left counts none, as that build may be fixed.
fn crashed_starts(marker: &MarkerRead, build: &str) -> u32 {
  match marker {
    MarkerRead::Absent => 0,
    MarkerRead::Present(found) if found.build == build => found.crashed_starts,
    MarkerRead::Present(_) => 0,
    MarkerRead::Unreadable => 1,
  }
}

/// Where a launch of `build` runs the model.
pub fn choose(support: GpuSupport, marker: &MarkerRead, build: &str) -> Backend {
  match support {
    GpuSupport::Missing => Backend::Cpu,
    GpuSupport::Vulkan if crashed_starts(marker, build) >= MAX_CRASHED_STARTS => {
      Backend::CpuAfterGpuCrash
    }
    GpuSupport::Vulkan => Backend::Gpu,
  }
}

/// The marker written before a start on the graphics card: this start
/// counts as crashed until it is answered.
pub fn starting(marker: &MarkerRead, build: &str) -> StartMarker {
  StartMarker {
    build: build.to_string(),
    crashed_starts: crashed_starts(marker, build).saturating_add(1),
  }
}

/// This launch's choice and the marker file behind it.
struct Session {
  backend: Backend,
  marker: DevicePreference,
  start: Start,
}

/// The start on the graphics card this session waits for.
enum Start {
  Settled,
  /// Its marker replaced this one.
  Unanswered(MarkerRead),
  /// stella quits: no start counts any more.
  Quitting,
}

impl Session {
  fn before_start(&mut self) {
    if matches!(self.start, Start::Quitting) {
      return;
    }
    let before = read(&self.marker);
    // A marker that was not written leaves the one before in place.
    self.start = match self.marker.write(&starting(&before, BUILD).render()) {
      Ok(()) => Start::Unanswered(before),
      Err(error) => {
        tracing::warn!(%error, "dictation GPU start marker could not be written");
        Start::Settled
      }
    };
  }

  /// Settles the start, if one is unanswered, as `next`.
  fn settle_start(&mut self, next: Start) -> Option<MarkerRead> {
    match std::mem::replace(&mut self.start, next) {
      Start::Unanswered(before) => Some(before),
      Start::Quitting => {
        self.start = Start::Quitting;
        None
      }
      Start::Settled => None,
    }
  }

  fn started(&mut self) {
    self.settle_start(Start::Settled);
    if let Err(error) = self.marker.remove() {
      tracing::warn!(%error, "dictation GPU start marker could not be removed");
    }
  }

  fn failed_start(&mut self) {
    self.settle_start(Start::Settled);
    self.backend = Backend::CpuForThisSession;
  }

  /// Puts back the marker an unanswered start replaced, once.
  fn interrupted_start(&mut self, next: Start) {
    let restored = match self.settle_start(next) {
      None => return,
      Some(MarkerRead::Absent) => self.marker.remove(),
      Some(MarkerRead::Present(marker)) => self.marker.write(&marker.render()),
      // Its bytes were never read; this counts the same.
      Some(MarkerRead::Unreadable) => self.marker.write(
        &StartMarker {
          build: BUILD.to_string(),
          crashed_starts: crashed_starts(&MarkerRead::Unreadable, BUILD),
        }
        .render(),
      ),
    };
    if let Err(error) = restored {
      tracing::warn!(%error, "dictation GPU start marker could not be restored");
    }
  }
}

static SESSION: OnceLock<Mutex<Session>> = OnceLock::new();

fn session() -> &'static Mutex<Session> {
  SESSION.get_or_init(|| {
    let marker = DevicePreference::in_app_data(MARKER_FILE_NAME);
    let backend = choose(support(), &read(&marker), BUILD);
    if backend == Backend::CpuAfterGpuCrash {
      tracing::warn!(
        "dictation runs on the processor: the graphics card crashed starting"
      );
    }
    Mutex::new(Session {
      backend,
      marker,
      start: Start::Settled,
    })
  })
}

fn lock() -> std::sync::MutexGuard<'static, Session> {
  session().lock().unwrap_or_else(|error| error.into_inner())
}

fn read(marker: &DevicePreference) -> MarkerRead {
  match marker.read_stored() {
    Ok(None) => MarkerRead::Absent,
    Ok(Some(stored)) => {
      StartMarker::parse(&stored).map_or(MarkerRead::Unreadable, MarkerRead::Present)
    }
    Err(error) => {
      tracing::warn!(%error, "dictation GPU start marker could not be read");
      MarkerRead::Unreadable
    }
  }
}

/// The speech engine needs Vulkan 1.2.
const NEEDED_VULKAN: (u32, u32) = (1, 2);

fn support() -> GpuSupport {
  match vulkan_loader_version() {
    Some(version) if version >= NEEDED_VULKAN => GpuSupport::Vulkan,
    Some(_) | None => GpuSupport::Missing,
  }
}

/// The loader's Vulkan version as (major, minor), where this build has the
/// speech engine's Vulkan backend; `None` elsewhere.
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn vulkan_loader_version() -> Option<(u32, u32)> {
  stella_desktop_macos::vulkan_loader_version()
    .map(|version| (version.major, version.minor))
}

#[cfg(not(all(target_os = "windows", target_arch = "x86_64")))]
const fn vulkan_loader_version() -> Option<(u32, u32)> {
  None
}

/// Where this launch runs the model; `None` where there is no choice (a
/// Mac runs it on its graphics card through Metal).
pub fn shown_backend() -> Option<Backend> {
  cfg!(target_os = "windows").then(|| lock().backend)
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
pub const PROBE_ARG: &str = "--dictation-vulkan-probe";

/// A driver may hang or crash during instance creation. Probe once per
/// session, on the transcription path only, without holding the settings lock.
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn probe_device() -> std::io::Result<bool> {
  use std::{
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    time::{Duration, Instant},
  };
  const CREATE_NO_WINDOW: u32 = 0x0800_0000;
  let mut child = Command::new(std::env::current_exe()?)
    .arg(PROBE_ARG)
    .env(OBS_LAYER_OFF, "1")
    .creation_flags(CREATE_NO_WINDOW)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .spawn()?;
  let deadline = Instant::now() + Duration::from_secs(3);
  loop {
    match child.try_wait() {
      Ok(Some(status)) => return Ok(status.success()),
      Ok(None) if Instant::now() < deadline => {
        std::thread::sleep(Duration::from_millis(10))
      }
      result => {
        if let Err(error) = child.kill() {
          tracing::warn!(%error, "could not terminate Vulkan probe");
        } else {
          child.wait()?;
        }
        result?;
        return Err(std::io::ErrorKind::TimedOut.into());
      }
    }
  }
}

pub fn backend() -> Backend {
  #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
  {
    static HAS_DEVICE: OnceLock<bool> = OnceLock::new();
    let candidate = lock().backend;
    if candidate != Backend::Gpu {
      return candidate;
    }
    let has_device = HAS_DEVICE.get_or_init(|| {
      probe_device().unwrap_or_else(|error| {
        tracing::warn!(%error, "Vulkan device probe failed");
        false
      })
    });
    if !has_device {
      lock().backend = Backend::Cpu;
    }
  }
  lock().backend
}

/// Before a worker's first request on the graphics card.
pub fn before_start() {
  lock().before_start();
}

/// The worker answered its first request on the graphics card with text.
pub fn started() {
  lock().started();
}

/// The worker died, or answered without text, on its first request on the
/// graphics card: the marker stays, and the rest of this session runs on
/// the processor.
pub fn failed_start() {
  tracing::warn!("dictation worker failed starting on the graphics card");
  lock().failed_start();
}

/// stella ended the worker during its first request on the graphics card:
/// the start says nothing about the card.
pub fn interrupted_start() {
  lock().interrupted_start(Start::Settled);
}

/// stella quits and ended its workers. The marker is put back before this
/// returns, as nothing may run after it. Without a session no worker ran.
pub fn quit() {
  if let Some(session) = SESSION.get() {
    session
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .interrupted_start(Start::Quitting);
  }
}

/// A warm worker died, or answered without text, on a later request on the
/// graphics card: switch the rest of this session to the processor without
/// leaving a startup crash marker behind.
pub fn failed_later() {
  tracing::warn!(
    "dictation worker failed on the graphics card; switching session to CPU"
  );
  lock().backend = Backend::CpuForThisSession;
}

/// Which backend and lifecycle stage a transcription request ran under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Attempt {
  /// The worker's first request on the graphics card.
  FirstOnGpu,
  /// A later request on a warm graphics-card worker.
  LaterOnGpu,
  /// A request on the processor.
  Processor,
}

/// What a worker's reply to a request comes to.
#[derive(Debug, PartialEq, Eq)]
pub enum Settled<T> {
  /// The reply stands, text or none.
  Answer(Option<T>),
  /// The request failed on the graphics card: the same audio goes to a new
  /// worker on the processor.
  RetryOnProcessor,
  /// The worker is gone; the next request starts a new one.
  Stopped,
}

/// Settles a worker's reply. Any graphics-card failure (death or no text)
/// retries once on the processor, so a dictation is transcribed at most
/// twice, and a processor failure is final.
pub fn settle<T, E>(attempt: Attempt, reply: Result<Option<T>, E>) -> Settled<T> {
  match (attempt, reply) {
    (_, Ok(Some(text))) => Settled::Answer(Some(text)),
    (Attempt::FirstOnGpu | Attempt::LaterOnGpu, Ok(None) | Err(_)) => {
      Settled::RetryOnProcessor
    }
    (Attempt::Processor, Ok(None)) => Settled::Answer(None),
    (Attempt::Processor, Err(_)) => Settled::Stopped,
  }
}

/// The worker's environment for `backend`.
#[cfg(target_os = "windows")]
pub fn configure_worker(process: &mut std::process::Command, backend: Backend) {
  process.env(OBS_LAYER_OFF, "1");
  match backend {
    Backend::Gpu => process.env_remove(VULKAN_OFF),
    Backend::Cpu | Backend::CpuAfterGpuCrash | Backend::CpuForThisSession => {
      process.env(VULKAN_OFF, "1")
    }
  };
}

#[cfg(test)]
mod tests {
  use super::*;

  const THIS: &str = "1.2.0";

  fn present(build: &str, crashed_starts: u32) -> MarkerRead {
    MarkerRead::Present(StartMarker {
      build: build.to_string(),
      crashed_starts,
    })
  }

  #[cfg(target_os = "windows")]
  #[test]
  fn every_processor_mode_disables_vulkan_before_worker_start() {
    for backend in [
      Backend::Cpu,
      Backend::CpuAfterGpuCrash,
      Backend::CpuForThisSession,
    ] {
      let mut process = std::process::Command::new("worker"); // kit-allow: inspect env only, no spawn
      configure_worker(&mut process, backend);
      assert!(process.get_envs().any(|(key, value)| {
        key == VULKAN_OFF && value == Some(std::ffi::OsStr::new("1"))
      }));
    }
  }

  #[test]
  fn without_vulkan_the_processor_runs_the_model() {
    assert_eq!(
      choose(GpuSupport::Missing, &MarkerRead::Absent, THIS),
      Backend::Cpu
    );
  }

  #[test]
  fn one_crashed_start_is_retried_and_a_second_keeps_the_processor() {
    let mut marker = MarkerRead::Absent;
    assert_eq!(choose(GpuSupport::Vulkan, &marker, THIS), Backend::Gpu);
    // The start crashes: its marker is left behind.
    marker = MarkerRead::Present(starting(&marker, THIS));
    assert_eq!(choose(GpuSupport::Vulkan, &marker, THIS), Backend::Gpu);
    marker = MarkerRead::Present(starting(&marker, THIS));
    assert_eq!(
      choose(GpuSupport::Vulkan, &marker, THIS),
      Backend::CpuAfterGpuCrash
    );
  }

  #[test]
  fn an_answered_start_clears_the_count() {
    let crashed_once = present(THIS, 1);
    let retried = starting(&crashed_once, THIS);
    assert_eq!(retried.crashed_starts, 2);
    // Answered: the marker is removed, so the next start counts from none.
    assert_eq!(starting(&MarkerRead::Absent, THIS).crashed_starts, 1);
  }

  /// A session whose marker file holds `stored`, in a directory of its own.
  fn session_with(stored: Option<&str>) -> (Session, std::path::PathBuf) {
    let directory =
      std::env::temp_dir().join(format!("stella-gpu-start-{}", uuid::Uuid::new_v4()));
    let marker = DevicePreference::at(directory.join("marker"));
    if let Some(stored) = stored {
      marker.write(stored).unwrap();
    }
    let session = Session {
      backend: Backend::Gpu,
      marker,
      start: Start::Settled,
    };
    (session, directory)
  }

  #[test]
  fn a_start_stella_ended_puts_back_the_marker_it_replaced_once() {
    let crashed_once = format!("{BUILD} 1");
    for stored in [None, Some(crashed_once.as_str()), Some("0.0.1-other 5")] {
      for next in [Start::Settled, Start::Quitting] {
        let (mut session, directory) = session_with(stored);
        session.before_start();
        assert_ne!(session.marker.read().as_deref(), stored);
        session.interrupted_start(next);
        assert_eq!(session.marker.read().as_deref(), stored);

        // The thread that waited on it says so too, after quitting did.
        session.marker.write("0.0.1-later 1").unwrap();
        session.interrupted_start(Start::Settled);
        assert_eq!(session.marker.read().as_deref(), Some("0.0.1-later 1"));
        std::fs::remove_dir_all(directory).unwrap();
      }
    }
  }

  #[test]
  fn a_start_after_quitting_is_not_counted() {
    let (mut session, _directory) = session_with(None);
    session.interrupted_start(Start::Quitting);
    session.before_start();
    assert_eq!(session.marker.read(), None);
  }

  #[test]
  fn a_crashed_start_is_not_undone_by_quitting_after_it() {
    let (mut session, directory) = session_with(None);
    session.before_start();
    session.failed_start();
    session.interrupted_start(Start::Quitting);
    assert_eq!(session.marker.read(), Some(format!("{BUILD} 1")));
    std::fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn a_start_whose_marker_was_not_written_erases_no_earlier_crash() {
    let crashed_once = format!("{BUILD} 1");
    let (mut session, directory) = session_with(Some(&crashed_once));
    // A directory in the marker's place refuses the write; the marker is
    // back before the start ends.
    let marker = directory.join("marker");
    session.marker.remove().unwrap();
    crate::local_store::create_private_dir(&marker).unwrap();
    session.before_start();
    std::fs::remove_dir(&marker).unwrap();
    session.marker.write(&crashed_once).unwrap();
    session.interrupted_start(Start::Settled);
    assert_eq!(session.marker.read(), Some(crashed_once));
    std::fs::remove_dir_all(directory).unwrap();
  }

  #[test]
  fn a_marker_from_another_build_counts_nothing() {
    let old = present("1.1.0", 5);
    assert_eq!(choose(GpuSupport::Vulkan, &old, THIS), Backend::Gpu);
    assert_eq!(
      starting(&old, THIS),
      StartMarker {
        build: THIS.to_string(),
        crashed_starts: 1
      }
    );
  }

  #[test]
  fn an_unreadable_marker_counts_as_one_crashed_start() {
    assert_eq!(
      choose(GpuSupport::Vulkan, &MarkerRead::Unreadable, THIS),
      Backend::Gpu
    );
    assert_eq!(starting(&MarkerRead::Unreadable, THIS).crashed_starts, 2);
  }

  /// A worker's reply as the engine passes it on: text, none, or the
  /// worker died.
  type Reply = Result<Option<&'static str>, ()>;
  const TEXT: Reply = Ok(Some("text"));
  const NO_TEXT: Reply = Ok(None);
  const DIED: Reply = Err(());

  #[test]
  fn a_first_request_on_the_graphics_card_without_text_goes_to_the_processor() {
    assert_eq!(
      settle(Attempt::FirstOnGpu, NO_TEXT),
      Settled::RetryOnProcessor
    );
    assert_eq!(settle(Attempt::FirstOnGpu, DIED), Settled::RetryOnProcessor);
    assert_eq!(
      settle(Attempt::FirstOnGpu, TEXT),
      Settled::Answer(Some("text"))
    );
  }

  #[test]
  fn a_later_graphics_card_failure_falls_back_to_the_processor() {
    assert_eq!(settle(Attempt::LaterOnGpu, DIED), Settled::RetryOnProcessor);
    assert_eq!(
      settle(Attempt::LaterOnGpu, NO_TEXT),
      Settled::RetryOnProcessor
    );
    assert_eq!(
      settle(Attempt::LaterOnGpu, TEXT),
      Settled::Answer(Some("text"))
    );
  }

  #[test]
  fn a_request_on_the_processor_is_final() {
    assert_eq!(settle(Attempt::Processor, NO_TEXT), Settled::Answer(None));
    assert_eq!(settle(Attempt::Processor, DIED), Settled::Stopped);
    assert_eq!(
      settle(Attempt::Processor, TEXT),
      Settled::Answer(Some("text"))
    );
  }

  /// The engine retries on a new worker, which never starts on the graphics
  /// card again this session: whatever each worker replies, one dictation
  /// reaches at most two workers, and text from either is kept.
  #[test]
  fn any_replies_reach_at_most_two_workers_and_keep_the_text() {
    let replies = [TEXT, NO_TEXT, DIED];
    for initial in [Attempt::FirstOnGpu, Attempt::LaterOnGpu] {
      for first in &replies {
        for second in &replies {
          let mut workers = 0;
          let mut attempt = initial;
          let mut script = [*first, *second].into_iter();
          let outcome = loop {
            workers += 1;
            let reply = script.next().expect("a third worker was asked");
            match settle(attempt, reply) {
              Settled::Answer(text) => break text,
              Settled::Stopped => break None,
              Settled::RetryOnProcessor => attempt = Attempt::Processor,
            }
          };
          assert!(workers <= 2);
          let expected = match (first, second) {
            (Ok(Some(text)), _) | (Ok(None) | Err(()), Ok(Some(text))) => Some(*text),
            _ => None,
          };
          assert_eq!(outcome, expected, "{initial:?}: {first:?} then {second:?}");
        }
      }
    }
  }

  #[test]
  fn a_marker_reads_back_as_written() {
    let marker = StartMarker {
      build: "0.9.96-rc.1".to_string(),
      crashed_starts: 2,
    };
    assert_eq!(StartMarker::parse(&marker.render()), Some(marker));
    assert_eq!(StartMarker::parse("0.9.96"), None);
    assert_eq!(StartMarker::parse("0.9.96 many"), None);
  }

  /// Any run of launches, each crashing or answering its start at random:
  /// the graphics card is used only while fewer than
  /// [`MAX_CRASHED_STARTS`] starts in a row crashed under this build, and a
  /// new build always starts on it.
  #[test]
  fn random_launches_keep_the_processor_only_after_repeated_crashes() {
    let mut seed = 0x6E0_5EED_u64;
    let mut next = || {
      seed = seed
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
      seed >> 33
    };
    for _run in 0..500 {
      let mut marker = MarkerRead::Absent;
      let mut in_a_row = 0;
      let mut build = THIS;
      for _launch in 0..20 {
        if next() % 10 == 0 {
          build = if build == THIS { "1.3.0" } else { THIS };
          in_a_row = 0;
        }
        let backend = choose(GpuSupport::Vulkan, &marker, build);
        assert_eq!(backend == Backend::Gpu, in_a_row < MAX_CRASHED_STARTS);
        if backend != Backend::Gpu {
          continue;
        }
        let written = starting(&marker, build);
        if next() % 2 == 0 {
          marker = MarkerRead::Present(written);
          in_a_row += 1;
        } else {
          marker = MarkerRead::Absent;
          in_a_row = 0;
        }
      }
    }
  }
}
