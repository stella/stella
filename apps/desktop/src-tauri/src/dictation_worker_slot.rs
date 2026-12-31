//! Where dictation's one speech worker is between dictations.
//!
//! A cancelled dictation may still hold the worker, loading the model or
//! answering a request. The dictation thread never waits for that: the next
//! dictation takes the slot as it is, records, and its own transcription
//! thread waits for the worker. That two are never in memory together is
//! `dictation_worker`'s to keep: a new one starts once the last is reaped.

use std::{
  mem,
  sync::atomic::{AtomicBool, Ordering},
};

use crate::dictation_live::CancelledRun;

/// A dictation's transcriber, which holds the worker while it runs.
pub trait KeepsWorker: Sized {
  type Worker;
  fn into_worker(self) -> WorkerSlot<Self>;
}

pub enum WorkerSlot<E: KeepsWorker> {
  Absent,
  /// A cancelled dictation's thread still has it.
  Returning(CancelledRun<E>),
  Ready(E::Worker),
}

impl<E: KeepsWorker> WorkerSlot<E> {
  pub const fn take(&mut self) -> Self {
    mem::replace(self, Self::Absent)
  }

  /// Runs `work` with the worker, once no cancelled dictation holds it, and
  /// keeps what `work` leaves. `None`, with the worker kept, if this
  /// dictation is `cancelled` by then: it starts nothing more.
  pub fn with<R>(
    &mut self,
    cancelled: &AtomicBool,
    work: impl FnOnce(&mut Option<E::Worker>) -> R,
  ) -> Option<R> {
    let mut worker = self.take().wait();
    let done = (!cancelled.load(Ordering::SeqCst)).then(|| work(&mut worker));
    *self = worker.map_or(Self::Absent, Self::Ready);
    done
  }

  /// Lets go of an idle worker, and with it the model's memory. One a
  /// cancelled dictation still holds is not idle and stays.
  pub fn unload(&mut self) {
    let mut slot = self.take();
    while let Self::Returning(run) = slot {
      if !run.is_finished() {
        *self = Self::Returning(run);
        return;
      }
      slot = run.wait().map_or(Self::Absent, E::into_worker);
    }
  }

  fn wait(self) -> Option<E::Worker> {
    let mut slot = self;
    loop {
      slot = match slot {
        Self::Absent => return None,
        Self::Ready(worker) => return Some(worker),
        Self::Returning(run) => run.wait().map_or(Self::Absent, E::into_worker),
      };
    }
  }
}

#[cfg(test)]
mod tests {
  use std::{
    sync::{
      Arc,
      mpsc::{self, Receiver, Sender},
    },
    thread,
    time::Duration,
  };

  use super::*;
  use crate::{
    dictation_audio::MODEL_SAMPLE_RATE,
    dictation_cloud::Destination,
    dictation_live::{Ended, Live, Transcribe, Transcription},
  };

  /// Only ends a test that would otherwise hang.
  const HANG: Duration = Duration::from_secs(20);

  /// What a load comes to, told by the test while the load waits.
  #[derive(Clone, Copy)]
  enum Load {
    Works,
    Fails,
  }

  /// Tells the test when a worker goes.
  struct FakeWorker {
    number: usize,
    gone: Sender<usize>,
  }

  impl Drop for FakeWorker {
    fn drop(&mut self) {
      if self.gone.send(self.number).is_err() {
        tracing::debug!("the test ended before its worker");
      }
    }
  }

  /// Loads one after another, each waiting for the test.
  struct Loads {
    /// The number of each load that begins.
    begun: Sender<usize>,
    outcome: Receiver<Load>,
    gone: Sender<usize>,
    count: usize,
  }

  struct Engines {
    slot: WorkerSlot<Self>,
    loads: Arc<std::sync::Mutex<Loads>>,
    cancelled: Arc<AtomicBool>,
  }

  impl Engines {
    fn use_worker(&mut self) -> Option<usize> {
      let loads = &self.loads;
      self
        .slot
        .with(&self.cancelled, |worker| {
          if worker.is_none() {
            let mut loads = loads.lock().unwrap();
            loads.count += 1;
            loads.begun.send(loads.count).unwrap();
            if matches!(loads.outcome.recv().unwrap(), Load::Works) {
              *worker = Some(FakeWorker {
                number: loads.count,
                gone: loads.gone.clone(),
              });
            }
          }
          worker.as_ref().map(|worker| worker.number)
        })
        .flatten()
    }
  }

  impl KeepsWorker for Engines {
    type Worker = FakeWorker;

    fn into_worker(self) -> WorkerSlot<Self> {
      self.slot
    }
  }

  impl Transcribe for Engines {
    fn cloud(&mut self, _samples: &[f32]) -> crate::dictation_live::CloudOutcome {
      crate::dictation_live::CloudOutcome::Text("cloud".to_string())
    }

    fn local(&mut self, _samples: &[f32]) -> Option<String> {
      self.use_worker().map(|number| format!("worker{number}"))
    }

    fn prewarm(&mut self) {
      self.use_worker();
    }
  }

  /// The dictation thread's side: one slot, and dictations started from it.
  struct Bench {
    slot: WorkerSlot<Engines>,
    loads: Arc<std::sync::Mutex<Loads>>,
    begun: Receiver<usize>,
    outcome: Sender<Load>,
    gone: Receiver<usize>,
  }

  impl Bench {
    fn new() -> Self {
      let (begun_tx, begun) = mpsc::channel();
      let (outcome, outcome_rx) = mpsc::channel();
      let (gone_tx, gone) = mpsc::channel();
      Self {
        slot: WorkerSlot::Absent,
        loads: Arc::new(std::sync::Mutex::new(Loads {
          begun: begun_tx,
          outcome: outcome_rx,
          gone: gone_tx,
          count: 0,
        })),
        begun,
        outcome,
        gone,
      }
    }

    fn start(&mut self, destination: Destination) -> Live<Engines> {
      let cancelled = Arc::<AtomicBool>::default();
      let engines = Engines {
        slot: self.slot.take(),
        loads: Arc::clone(&self.loads),
        cancelled: Arc::clone(&cancelled),
      };
      let transcription = Transcription::new(engines, destination, true);
      Live::start(transcription, MODEL_SAMPLE_RATE, cancelled).unwrap()
    }

    /// Cancels as the dictation thread does; fails if that waits.
    fn cancel(&mut self, live: Live<Engines>) {
      let (done, returned) = mpsc::channel();
      thread::spawn(move || {
        // The test may have failed already.
        drop(done.send(live.cancel()));
      });
      self.slot = WorkerSlot::Returning(
        returned
          .recv_timeout(HANG)
          .expect("cancel waited for the load"),
      );
    }

    fn finish(&mut self, mut live: Live<Engines>) -> Ended {
      live.send(speech());
      let (ended, engines) = live.finish().unwrap();
      self.slot = engines.into_worker();
      ended
    }

    fn load_begins(&self) -> usize {
      self.begun.recv_timeout(HANG).expect("no load began")
    }
  }

  fn speech() -> Vec<f32> {
    (0..MODEL_SAMPLE_RATE)
      .map(|index| 0.3 * ((index as f32) * 0.05).sin())
      .collect()
  }

  fn text(worker: usize) -> Ended {
    Ended::Text(format!("worker{worker}"))
  }

  #[test]
  fn cancel_returns_while_the_model_loads_and_the_next_dictation_gets_that_worker() {
    let mut bench = Bench::new();
    let first = bench.start(Destination::Local);
    assert_eq!(bench.load_begins(), 1);
    bench.cancel(first);

    // The next one takes audio while the load still waits.
    let mut next = bench.start(Destination::Local);
    next.send(speech());
    assert_eq!(next.sent(), 1);

    bench.outcome.send(Load::Works).unwrap();
    let (ended, engines) = next.finish().unwrap();
    assert_eq!(ended, text(1));
    assert!(matches!(engines.slot, WorkerSlot::Ready(_)));
    assert!(bench.begun.try_recv().is_err(), "a second load began");
  }

  #[test]
  fn repeated_cancels_and_starts_during_a_load_keep_one_worker() {
    let mut bench = Bench::new();
    let first = bench.start(Destination::Local);
    assert_eq!(bench.load_begins(), 1);
    bench.cancel(first);
    for _ in 0..20 {
      let live = bench.start(Destination::Local);
      bench.cancel(live);
    }
    let last = bench.start(Destination::Local);
    bench.outcome.send(Load::Works).unwrap();
    assert_eq!(bench.finish(last), text(1));
    assert!(bench.begun.try_recv().is_err(), "a second load began");
    assert!(bench.gone.try_recv().is_err(), "the worker was dropped");
  }

  #[test]
  fn a_failed_load_leaves_the_next_dictation_to_load_itself() {
    let mut bench = Bench::new();
    let first = bench.start(Destination::Local);
    assert_eq!(bench.load_begins(), 1);
    bench.cancel(first);
    // Cancelled before the load ends, so it must not load for itself.
    let second = bench.start(Destination::Local);
    bench.cancel(second);
    let third = bench.start(Destination::Local);
    bench.outcome.send(Load::Fails).unwrap();
    assert_eq!(bench.load_begins(), 2);
    bench.outcome.send(Load::Works).unwrap();
    assert_eq!(bench.finish(third), text(2));
    assert!(bench.begun.try_recv().is_err(), "a third load began");
  }

  #[test]
  fn a_dictation_to_stella_ai_never_waits_for_the_load() {
    let mut bench = Bench::new();
    let first = bench.start(Destination::Local);
    assert_eq!(bench.load_begins(), 1);
    bench.cancel(first);
    let cloud = bench.start(Destination::Cloud);
    assert_eq!(bench.finish(cloud), Ended::Text("cloud".to_string()));
    // The load is still handed on to the dictation after it.
    let local = bench.start(Destination::Local);
    bench.outcome.send(Load::Works).unwrap();
    assert_eq!(bench.finish(local), text(1));
  }

  #[test]
  fn an_idle_slot_keeps_a_running_load_and_drops_a_ready_worker() {
    let mut bench = Bench::new();
    let first = bench.start(Destination::Local);
    assert_eq!(bench.load_begins(), 1);
    bench.cancel(first);
    bench.slot.unload();
    assert!(matches!(bench.slot, WorkerSlot::Returning(_)));

    bench.outcome.send(Load::Works).unwrap();
    let next = bench.start(Destination::Local);
    assert_eq!(bench.finish(next), text(1));
    bench.slot.unload();
    assert!(matches!(bench.slot, WorkerSlot::Absent));
    assert_eq!(bench.gone.try_recv(), Ok(1));
  }

  #[test]
  fn a_load_nobody_waits_for_any_more_ends_its_worker() {
    let mut bench = Bench::new();
    let first = bench.start(Destination::Local);
    assert_eq!(bench.load_begins(), 1);
    bench.cancel(first);
    drop(bench.slot.take());
    bench.outcome.send(Load::Works).unwrap();
    assert_eq!(bench.gone.recv_timeout(HANG), Ok(1));
  }
}
