//! The speech model runs in a child process of this same executable, so a
//! native crash cannot take clipboard or activity tracking down with it, and
//! closing the child returns the model's memory.
//!
//! One request is a JSON header line followed by raw little-endian `f32`
//! samples; one response is a JSON line. Closing stdin ends the process.
//! Audio and text exist only in memory here and are never logged.
//!
//! The user waits on every request, so on macOS the worker runs as
//! user-initiated work and on Windows above normal priority: a busy machine
//! must not starve a dictation the speaker is waiting for.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine run the worker"
  )
)]

use std::{
  io::{self, BufRead, BufReader, Write},
  path::{Path, PathBuf},
  process::{Child, ChildStdin, ChildStdout},
  sync::{
    Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError, TryLockError,
    atomic::{AtomicBool, Ordering},
  },
};

use serde::{Deserialize, Serialize};

use crate::dictation_words::MAX_LOCAL_TERMS;

pub const WORKER_ARG: &str = "--dictation-worker";
/// Ten minutes at the model's rate.
pub const MAX_SAMPLES: usize = 9_600_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestHeader {
  pub model_path: PathBuf,
  pub samples: usize,
  /// A language hint, passed on only when the loaded model lists it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub language: Option<String>,
  /// Terms to spell the speaker's way, in priority order; passed on only
  /// when the loaded model takes a vocabulary.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub vocabulary: Vec<String>,
  /// Loads the model and touches its weights on silence so idle eviction does
  /// not stall after key release.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub prewarm: bool,
}

/// What one transcription runs with besides the model and the audio.
#[derive(Debug, Clone, Copy, Default)]
pub struct Run<'a> {
  pub language: Option<&'a str>,
  pub vocabulary: &'a [String],
  pub prewarm: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum Response {
  Text(String),
  Failed,
}

/// One answer, with the compute backend the loaded model runs on (a short
/// code such as `metal` or `cpu`), when one is loaded.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reply {
  pub response: Response,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub backend: Option<String>,
}

pub fn write_request(
  output: &mut impl Write,
  model_path: &Path,
  samples: &[f32],
  run: Run<'_>,
) -> io::Result<()> {
  let header = RequestHeader {
    model_path: model_path.to_path_buf(),
    samples: samples.len(),
    language: run.language.map(ToString::to_string),
    vocabulary: run.vocabulary.to_vec(),
    prewarm: run.prewarm,
  };
  serde_json::to_writer(&mut *output, &header)?;
  output.write_all(b"\n")?;
  let bytes = samples
    .iter()
    .flat_map(|sample| sample.to_le_bytes())
    .collect::<Vec<_>>();
  output.write_all(&bytes)?;
  output.flush()
}

pub fn read_response(input: &mut impl BufRead) -> io::Result<Reply> {
  let mut line = String::new();
  if input.read_line(&mut line)? == 0 {
    return Err(io::ErrorKind::UnexpectedEof.into());
  }
  serde_json::from_str(&line).map_err(io::Error::other)
}

/// What one request produced: the text, or `None`, and the backend.
pub type Transcribed = (Option<String>, Option<String>);

/// Answers requests until the parent closes stdin.
fn serve(
  input: &mut impl BufRead,
  output: &mut impl Write,
  mut transcribe: impl FnMut(&Path, &[f32], Run<'_>) -> Transcribed,
) -> io::Result<()> {
  let mut line = String::new();
  loop {
    line.clear();
    if input.read_line(&mut line)? == 0 {
      return Ok(());
    }
    let header: RequestHeader =
      serde_json::from_str(&line).map_err(io::Error::other)?;
    if header.samples > MAX_SAMPLES || header.vocabulary.len() > MAX_LOCAL_TERMS {
      return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; header.samples * size_of::<f32>()];
    input.read_exact(&mut bytes)?;
    let (frames, _) = bytes.as_chunks::<{ size_of::<f32>() }>();
    let samples = frames
      .iter()
      .copied()
      .map(f32::from_le_bytes)
      .collect::<Vec<_>>();
    let (text, backend) = transcribe(
      &header.model_path,
      &samples,
      Run {
        language: header.language.as_deref(),
        vocabulary: &header.vocabulary,
        prewarm: header.prewarm,
      },
    );
    let reply = Reply {
      response: text.map_or(Response::Failed, Response::Text),
      backend,
    };
    serde_json::to_writer(&mut *output, &reply)?;
    output.write_all(b"\n")?;
    output.flush()?;
  }
}

type SharedChild = Arc<Mutex<Child>>;

/// Who a speech process works for, and so how many may run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seat {
  /// One at a time in the whole app: the next one starts only once the one
  /// before is reaped, whichever dictation thread it belonged to.
  Dictation,
  /// A recording takes minutes, so dictation does not wait for it.
  Recording,
}

/// Every speech process of the app, from before it starts until it is
/// reaped, so quitting finds each of them.
#[derive(Default)]
pub struct SpeechProcesses {
  state: Mutex<Processes>,
  /// Told when a process is gone, and when an owner or the app stops.
  changed: Condvar,
}

#[derive(Default)]
struct Processes {
  quitting: bool,
  next_id: u64,
  live: Vec<Live>,
}

struct Live {
  id: u64,
  owner: u64,
  seat: Seat,
  /// `None` while the process is being started.
  child: Option<SharedChild>,
}

impl Processes {
  const fn take_id(&mut self) -> u64 {
    self.next_id += 1;
    self.next_id
  }
}

impl SpeechProcesses {
  fn lock(&self) -> MutexGuard<'_, Processes> {
    self.state.lock().unwrap_or_else(PoisonError::into_inner)
  }

  /// Ends every process and lets no other start.
  pub fn quit(&self) {
    let mut state = self.lock();
    state.quitting = true;
    let children = state
      .live
      .iter()
      .filter_map(|live| live.child.clone())
      .collect::<Vec<_>>();
    drop(state);
    self.changed.notify_all();
    children.iter().for_each(kill_child);
  }
}

fn processes() -> &'static Arc<SpeechProcesses> {
  static PROCESSES: OnceLock<Arc<SpeechProcesses>> = OnceLock::new();
  PROCESSES.get_or_init(Arc::default)
}

/// stella quits: every speech process ends now, even in the middle of
/// loading its model.
pub fn quit() {
  processes().quit();
  // The app may be gone before the thread that waited on it says so.
  crate::dictation_gpu::quit();
}

/// One owner's way to the speech processes: a dictation thread, or a
/// recording's job. Stopping it from any thread ends what it runs, and with
/// that the wait on its pipes; after that it starts nothing more.
pub struct LocalWorkers {
  processes: Arc<SpeechProcesses>,
  owner: u64,
  seat: Seat,
  /// Set under the lock of `processes`.
  stopped: AtomicBool,
}

impl LocalWorkers {
  pub fn new(seat: Seat) -> Self {
    Self::among(Arc::clone(processes()), seat)
  }

  pub fn among(processes: Arc<SpeechProcesses>, seat: Seat) -> Self {
    let owner = processes.lock().take_id();
    Self {
      processes,
      owner,
      seat,
      stopped: AtomicBool::new(false),
    }
  }

  pub fn kill(&self) {
    let state = self.processes.lock();
    self.stopped.store(true, Ordering::SeqCst);
    let children = state
      .live
      .iter()
      .filter(|live| live.owner == self.owner)
      .filter_map(|live| live.child.clone())
      .collect::<Vec<_>>();
    drop(state);
    self.processes.changed.notify_all();
    children.iter().for_each(kill_child);
  }

  pub fn stopped(&self) -> bool {
    self.stopped_in(&self.processes.lock())
  }

  fn stopped_in(&self, state: &Processes) -> bool {
    state.quitting || self.stopped.load(Ordering::SeqCst)
  }

  /// Starts a process with `spawn`, once its seat is free: `spawn` runs
  /// only then. Fails once this owner or the app stopped, a wait included.
  pub fn start<T>(
    &self,
    spawn: impl FnOnce() -> io::Result<(Child, T)>,
  ) -> io::Result<(LocalProcess, T)> {
    let place = self.wait_for_place()?;
    let (mut child, with) = spawn()?;
    let (stdin, stdout) = (child.stdin.take(), child.stdout.take());
    let child = Arc::new(Mutex::new(child));
    let reaper = Reaper {
      child: Arc::clone(&child),
      place,
    };
    let mut state = self.processes.lock();
    if let Some(live) = state
      .live
      .iter_mut()
      .find(|live| live.id == reaper.place.id)
    {
      live.child = Some(child);
    }
    let stopped = self.stopped_in(&state);
    drop(state);
    if stopped {
      return Err(io::ErrorKind::Interrupted.into());
    }
    let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
      return Err(io::ErrorKind::BrokenPipe.into());
    };
    let process = LocalProcess {
      stdin,
      stdout: BufReader::new(stdout),
      reaper,
    };
    Ok((process, with))
  }

  fn wait_for_place(&self) -> io::Result<Place> {
    let mut state = self.processes.lock();
    while !self.stopped_in(&state)
      && self.seat == Seat::Dictation
      && state.live.iter().any(|live| live.seat == Seat::Dictation)
    {
      state = self
        .processes
        .changed
        .wait(state)
        .unwrap_or_else(PoisonError::into_inner);
    }
    if self.stopped_in(&state) {
      return Err(io::ErrorKind::Interrupted.into());
    }
    let id = state.take_id();
    state.live.push(Live {
      id,
      owner: self.owner,
      seat: self.seat,
      child: None,
    });
    drop(state);
    Ok(Place {
      processes: Arc::clone(&self.processes),
      id,
    })
  }
}

/// A process's entry among the live ones, given up when dropped.
struct Place {
  processes: Arc<SpeechProcesses>,
  id: u64,
}

impl Drop for Place {
  fn drop(&mut self) {
    self.processes.lock().live.retain(|live| live.id != self.id);
    self.processes.changed.notify_all();
  }
}

/// Ends and reaps its process when dropped, and only then gives up its place.
struct Reaper {
  child: SharedChild,
  place: Place,
}

impl Drop for Reaper {
  fn drop(&mut self) {
    let mut child = self.child.lock().unwrap_or_else(PoisonError::into_inner);
    if let Err(error) = child.kill() {
      tracing::debug!(%error, "speech worker already gone");
    }
    if let Err(error) = child.wait() {
      tracing::debug!(%error, "speech worker could not be reaped");
    }
  }
}

/// A running speech process and its pipes.
pub struct LocalProcess {
  stdin: ChildStdin,
  stdout: BufReader<ChildStdout>,
  #[cfg_attr(not(all(test, unix)), expect(dead_code, reason = "held for its drop"))]
  reaper: Reaper,
}

impl LocalProcess {
  /// Sends one request and waits for its reply.
  pub fn ask(
    &mut self,
    model: &Path,
    samples: &[f32],
    run: Run<'_>,
  ) -> io::Result<Reply> {
    write_request(&mut self.stdin, model, samples, run)?;
    read_response(&mut self.stdout)
  }
}

/// Ends a process without waiting: one whose lock is taken is being ended
/// already, by its reaper or by another stop.
fn kill_child(child: &SharedChild) {
  let killed = match child.try_lock() {
    Ok(mut child) => child.kill(),
    Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner().kill(),
    Err(TryLockError::WouldBlock) => return,
  };
  if let Err(error) = killed {
    tracing::debug!(%error, "speech worker already gone");
  }
}

#[cfg(dictation)]
mod engine {
  use std::path::{Path, PathBuf};

  use transcribe_cpp::{Feature, Model, RunOptions, Session};

  struct Loaded {
    path: PathBuf,
    session: Session,
    backend: String,
    /// Empty when the model is language-agnostic.
    languages: Vec<String>,
    /// Whether the model biases its output toward vocabulary terms.
    vocabulary: bool,
  }

  /// The loaded model stays warm between requests of one worker.
  #[derive(Default)]
  pub struct Engine(Option<Loaded>);

  impl Engine {
    fn load(&mut self, model_path: &Path) -> Option<&mut Loaded> {
      if self
        .0
        .as_ref()
        .is_none_or(|loaded| loaded.path != model_path)
      {
        let model = Model::load(model_path).ok()?;
        let languages = model
          .capabilities()
          .map(|capabilities| capabilities.languages)
          .unwrap_or_default();
        let backend = model.backend();
        let vocabulary = model.supports(Feature::Vocabulary);
        self.0 = Some(Loaded {
          path: model_path.to_path_buf(),
          session: model.session().ok()?,
          backend,
          languages,
          vocabulary,
        });
      }
      self.0.as_mut()
    }

    pub fn transcribe(
      &mut self,
      model_path: &Path,
      pcm: &[f32],
      run: super::Run<'_>,
    ) -> super::Transcribed {
      #[cfg(feature = "proof-windows-dictation")]
      if crate::dictation_proof::active() {
        return crate::dictation_proof::transcribe(pcm, run.prewarm);
      }
      let Some(loaded) = self.load(model_path) else {
        return (None, None);
      };
      if run.prewarm {
        static PREWARM_SILENCE: [f32; 4_800] = [0.0; 4_800];
        let warmed = loaded
          .session
          .run(&PREWARM_SILENCE, &RunOptions::default())
          .ok()
          .map(|_| String::new());
        return (warmed, Some(loaded.backend.clone()));
      }
      // A hint the model does not list would fail the run, so it is dropped.
      let language = run
        .language
        .filter(|hint| loaded.languages.iter().any(|listed| listed == hint))
        .map(ToString::to_string);
      let vocabulary = if loaded.vocabulary {
        run.vocabulary.to_vec()
      } else {
        Vec::new()
      };
      let options = RunOptions {
        language,
        vocabulary,
        ..RunOptions::default()
      };
      let text = loaded
        .session
        .run(pcm, &options)
        .ok()
        .map(|transcript| transcript.text);
      (text, Some(loaded.backend.clone()))
    }
  }
}

/// Serves as the worker when the process was started as one, and returns its
/// exit code; `None` for an ordinary launch.
#[cfg(dictation)]
pub fn run_if_requested(args: &[std::ffi::OsString]) -> Option<i32> {
  #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
  if args
    .get(1)
    .is_some_and(|arg| arg == crate::dictation_gpu::PROBE_ARG)
  {
    return Some(i32::from(!stella_desktop_macos::vulkan_has_device()));
  }
  if args.get(1).is_none_or(|arg| arg != WORKER_ARG) {
    return None;
  }
  // Before the model loads, so its threads start from the same class.
  #[cfg(target_os = "macos")]
  let _scheduled: bool = stella_desktop_macos::prefer_user_initiated();
  let mut engine = engine::Engine::default();
  let served = serve(
    &mut io::stdin().lock(),
    &mut io::stdout().lock(),
    |model_path, pcm, run| engine.transcribe(model_path, pcm, run),
  );
  Some(i32::from(served.is_err()))
}

#[cfg(test)]
pub mod tests {
  use std::io::Cursor;
  #[cfg(unix)]
  use std::{
    process::{ChildStderr, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::Duration,
  };

  use super::*;

  /// Only ends a test that would otherwise hang.
  #[cfg(unix)]
  const HANG: Duration = Duration::from_secs(60);

  /// A real process that takes one request, says so and never answers. Not
  /// killed, it ends well, so its exit status tells whether it was.
  #[cfg(unix)]
  pub struct SilentWorker {
    pub process: LocalProcess,
    /// Said once the request arrived.
    pub asked: BufReader<ChildStderr>,
    child: SharedChild,
  }

  #[cfg(unix)]
  impl SilentWorker {
    pub fn start(workers: &LocalWorkers) -> io::Result<Self> {
      let (process, asked) = workers.start(|| {
        let mut child =
          std::process::Command::new("sh") // kit-allow: a real worker process, killed and reaped; no timing is waited on
            .args(["-c", "read -r request; echo asked >&2; exec sleep 30"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let asked = BufReader::new(child.stderr.take().unwrap());
        Ok((child, asked))
      })?;
      let child = Arc::clone(&process.reaper.child);
      Ok(Self {
        process,
        asked,
        child,
      })
    }

    /// Its exit, to look at after the process went elsewhere.
    pub fn ending(&self) -> Exit {
      Exit(Arc::clone(&self.child))
    }

    /// Gives it a request and waits until it has it.
    fn busy(mut self) -> Self {
      write_request(
        &mut self.process.stdin,
        Path::new("/m"),
        &[],
        Run::default(),
      )
      .unwrap();
      wait_until_asked(&mut self.asked);
      self
    }
  }

  #[cfg(unix)]
  pub fn wait_until_asked(asked: &mut impl BufRead) {
    let mut line = String::new();
    asked.read_line(&mut line).unwrap();
    assert_eq!(line, "asked\n");
  }

  #[cfg(unix)]
  pub struct Exit(SharedChild);

  #[cfg(unix)]
  impl Exit {
    pub fn was_killed(&self) -> bool {
      !self.0.lock().unwrap().wait().unwrap().success()
    }

    pub fn is_reaped(&self) -> bool {
      self.0.lock().unwrap().try_wait().unwrap().is_some()
    }
  }

  #[cfg(unix)]
  #[test]
  fn stopping_kills_a_worker_that_is_still_busy() {
    let processes = Arc::<SpeechProcesses>::default();
    let workers = LocalWorkers::among(Arc::clone(&processes), Seat::Recording);
    let other = LocalWorkers::among(processes, Seat::Recording);
    let busy = SilentWorker::start(&workers).unwrap().busy();
    let neighbour = SilentWorker::start(&other).unwrap();
    workers.kill();
    assert!(busy.ending().was_killed());
    assert!(
      !neighbour.ending().is_reaped(),
      "another owner's worker ended"
    );
    assert!(
      SilentWorker::start(&workers).is_err(),
      "a stopped owner starts no new worker"
    );
  }

  /// The second start waits for the first process, which goes on: a
  /// recording already released still gets its text. The same owner starts
  /// it, as after a load that was let go of, or the next dictation thread.
  #[cfg(unix)]
  #[test]
  fn dictation_starts_no_process_before_the_last_one_is_reaped() {
    let processes = Arc::<SpeechProcesses>::default();
    let first_owner =
      Arc::new(LocalWorkers::among(Arc::clone(&processes), Seat::Dictation));
    let next_owner = Arc::new(LocalWorkers::among(processes, Seat::Dictation));
    for owner in [Arc::clone(&first_owner), next_owner] {
      let first = SilentWorker::start(&first_owner).unwrap().busy();
      let exit = first.ending();
      let (started, starts) = mpsc::channel();
      let waiting = thread::spawn(move || {
        let worker = SilentWorker::start(&owner);
        started.send(()).unwrap();
        worker.is_ok()
      });
      assert_eq!(
        starts.recv_timeout(Duration::from_millis(200)),
        Err(RecvTimeoutError::Timeout),
        "two processes at once"
      );
      assert!(!exit.is_reaped(), "the first process was ended");
      drop(first);
      starts.recv_timeout(HANG).unwrap();
      assert!(exit.is_reaped());
      assert!(waiting.join().unwrap());
    }
  }

  #[cfg(unix)]
  #[test]
  fn quitting_ends_every_owners_process_and_every_wait() {
    let processes = Arc::<SpeechProcesses>::default();
    let owner = |seat| LocalWorkers::among(Arc::clone(&processes), seat);
    let earlier = SilentWorker::start(&owner(Seat::Dictation)).unwrap().busy();
    let recording = SilentWorker::start(&owner(Seat::Recording)).unwrap().busy();
    let later = owner(Seat::Dictation);
    let (ended, ends) = mpsc::channel();
    let waiting = thread::spawn(move || {
      ended.send(SilentWorker::start(&later).is_err()).unwrap();
    });
    processes.quit();
    assert_eq!(ends.recv_timeout(HANG), Ok(true), "a wait went on");
    waiting.join().unwrap();
    assert!(earlier.ending().was_killed());
    assert!(recording.ending().was_killed());
  }

  #[test]
  fn a_process_that_does_not_start_gives_up_its_place() {
    let workers = LocalWorkers::among(Arc::default(), Seat::Dictation);
    for _ in 0..2 {
      let failed = workers.start::<()>(|| Err(io::ErrorKind::NotFound.into()));
      assert!(failed.is_err_and(|error| error.kind() == io::ErrorKind::NotFound));
    }
  }

  fn request(samples: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::new();
    write_request(
      &mut bytes,
      Path::new("/model.gguf"),
      samples,
      Run::default(),
    )
    .unwrap();
    bytes
  }

  #[test]
  fn serves_each_request_with_its_samples() {
    let mut input = request(&[0.25, -0.5]);
    input.extend(request(&[1.0]));
    let mut output = Vec::new();
    let mut seen = Vec::new();

    serve(&mut Cursor::new(input), &mut output, |path, pcm, _| {
      seen.push((path.to_path_buf(), pcm.to_vec()));
      (Some(format!("{}", pcm.len())), Some("cpu".to_string()))
    })
    .unwrap();

    assert_eq!(
      seen,
      vec![
        (PathBuf::from("/model.gguf"), vec![0.25, -0.5]),
        (PathBuf::from("/model.gguf"), vec![1.0]),
      ]
    );
    let mut replies = Cursor::new(output);
    assert_eq!(
      read_response(&mut replies).unwrap(),
      Reply {
        response: Response::Text("2".to_string()),
        backend: Some("cpu".to_string()),
      }
    );
    assert_eq!(
      read_response(&mut replies).unwrap().response,
      Response::Text("1".to_string())
    );
  }

  #[test]
  fn reports_a_failed_transcription_and_keeps_serving() {
    let mut input = request(&[0.0]);
    input.extend(request(&[0.0]));
    let mut output = Vec::new();
    let mut calls = 0;

    serve(&mut Cursor::new(input), &mut output, |_, _, _| {
      calls += 1;
      ((calls > 1).then(|| "ok".to_string()), None)
    })
    .unwrap();

    let mut replies = Cursor::new(output);
    assert_eq!(
      read_response(&mut replies).unwrap().response,
      Response::Failed
    );
    assert_eq!(
      read_response(&mut replies).unwrap().response,
      Response::Text("ok".to_string())
    );
  }

  #[test]
  fn closed_stdin_ends_cleanly() {
    let mut output = Vec::new();

    let served = serve(&mut Cursor::new(Vec::new()), &mut output, |_, _, _| {
      (None, None)
    });

    assert!(served.is_ok());
    assert!(output.is_empty());
  }

  #[test]
  fn refuses_an_oversized_request_before_allocating() {
    let header = format!(
      "{}\n",
      serde_json::json!({ "modelPath": "/m", "samples": MAX_SAMPLES + 1 })
    );

    let served = serve(&mut Cursor::new(header), &mut Vec::new(), |_, _, _| {
      (None, None)
    });

    assert_eq!(served.unwrap_err().kind(), io::ErrorKind::InvalidData);
  }

  #[test]
  fn a_truncated_body_is_an_error_not_a_transcription() {
    let mut input = request(&[0.0, 0.0]);
    input.truncate(input.len() - 1);

    let served = serve(&mut Cursor::new(input), &mut Vec::new(), |_, _, _| {
      panic!("truncated audio reached the model")
    });

    assert!(served.is_err());
  }

  #[test]
  fn the_language_hint_reaches_the_model_side_unchanged() {
    let mut input = Vec::new();
    write_request(
      &mut input,
      Path::new("/m"),
      &[0.0],
      Run {
        language: Some("cs"),
        vocabulary: &[],
        prewarm: false,
      },
    )
    .unwrap();
    input.extend(request(&[0.0]));
    let mut hints = Vec::new();

    serve(&mut Cursor::new(input), &mut Vec::new(), |_, _, run| {
      hints.push(run.language.map(ToString::to_string));
      (None, None)
    })
    .unwrap();

    assert_eq!(hints, vec![Some("cs".to_string()), None]);
  }

  #[test]
  fn the_vocabulary_reaches_the_model_side_in_order() {
    let terms = ["Pekárna & Partneři".to_string(), "Libeňská".to_string()];
    let mut input = Vec::new();
    write_request(
      &mut input,
      Path::new("/m"),
      &[0.0],
      Run {
        language: None,
        vocabulary: &terms,
        prewarm: false,
      },
    )
    .unwrap();
    input.extend(request(&[0.0]));
    let mut seen = Vec::new();

    serve(&mut Cursor::new(input), &mut Vec::new(), |_, _, run| {
      seen.push(run.vocabulary.to_vec());
      (None, None)
    })
    .unwrap();

    assert_eq!(seen, vec![terms.to_vec(), Vec::new()]);
  }

  #[test]
  fn refuses_a_vocabulary_longer_than_any_list() {
    let header = format!(
      "{}\n",
      serde_json::json!({
        "modelPath": "/m",
        "samples": 1,
        "vocabulary": vec!["term"; MAX_LOCAL_TERMS + 1],
      })
    );

    let served = serve(&mut Cursor::new(header), &mut Vec::new(), |_, _, _| {
      panic!("an oversized vocabulary reached the model")
    });

    assert_eq!(served.unwrap_err().kind(), io::ErrorKind::InvalidData);
  }

  #[test]
  fn a_dead_worker_reads_as_an_error() {
    assert!(read_response(&mut Cursor::new(Vec::new())).is_err());
  }

  #[test]
  fn prewarm_request_carries_empty_audio_and_prewarm_flag() {
    let mut input = Vec::new();
    write_request(
      &mut input,
      Path::new("/model.gguf"),
      &[],
      Run {
        prewarm: true,
        ..Run::default()
      },
    )
    .unwrap();
    let mut output = Vec::new();
    let mut saw = Vec::new();

    serve(&mut Cursor::new(input), &mut output, |path, pcm, run| {
      saw.push((path.to_path_buf(), pcm.len(), run.prewarm));
      (Some(String::new()), Some("metal".to_string()))
    })
    .unwrap();

    assert_eq!(saw, vec![(PathBuf::from("/model.gguf"), 0, true)]);
    let reply = read_response(&mut Cursor::new(output)).unwrap();
    assert_eq!(
      reply,
      Reply {
        response: Response::Text(String::new()),
        backend: Some("metal".to_string()),
      }
    );
  }
}
