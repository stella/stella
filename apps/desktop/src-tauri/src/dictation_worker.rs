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
  io::{self, BufRead, Write},
  path::{Path, PathBuf},
  process::Child,
  sync::{
    Arc, Mutex, PoisonError,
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

pub type SharedChild = Arc<Mutex<Child>>;

/// The worker process of one owner (dictation, or a recording's job),
/// reachable while another thread waits on its pipes: killing it ends that
/// wait, and once the owner stopped no new process is kept.
#[derive(Default)]
pub struct LocalWorkers {
  stopped: AtomicBool,
  child: Mutex<Option<SharedChild>>,
}

impl LocalWorkers {
  pub fn kill(&self) {
    self.stopped.store(true, Ordering::SeqCst);
    let child = self
      .child
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .take();
    if let Some(child) = child {
      kill_child(&child);
    }
  }

  pub fn stopped(&self) -> bool {
    self.stopped.load(Ordering::SeqCst)
  }

  /// Keeps `child` where a stop finds it; `false`, with the child killed,
  /// once the owner stopped.
  pub fn register(&self, child: &SharedChild) -> bool {
    *self.child.lock().unwrap_or_else(PoisonError::into_inner) =
      Some(Arc::clone(child));
    if self.stopped() {
      kill_child(child);
      return false;
    }
    true
  }
}

pub fn kill_child(child: &SharedChild) {
  let killed = child.lock().unwrap_or_else(PoisonError::into_inner).kill();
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
mod tests {
  use std::io::Cursor;

  use super::*;

  /// A real child process that stays busy until it is killed.
  #[cfg(unix)]
  fn busy_worker() -> SharedChild {
    Arc::new(Mutex::new(
      std::process::Command::new("sleep") // kit-allow: a real worker process, killed and reaped; no timing is waited on
        .arg("30")
        .spawn()
        .unwrap(),
    ))
  }

  #[cfg(unix)]
  #[test]
  fn stopping_kills_a_worker_that_is_still_busy() {
    let workers = LocalWorkers::default();
    let child = busy_worker();
    assert!(workers.register(&child));
    workers.kill();
    let status = child.lock().unwrap().wait().unwrap();
    assert!(!status.success());

    let late = busy_worker();
    assert!(
      !workers.register(&late),
      "a stopped owner keeps no new worker"
    );
    assert!(!late.lock().unwrap().wait().unwrap().success());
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
