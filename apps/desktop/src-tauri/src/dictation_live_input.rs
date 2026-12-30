//! The one microphone stream of a recording, and whether it is paused.
//!
//! Open, closed and paused are one state, so a stream can never be held while
//! the recording is paused. Only [`LiveInput`] can publish a pause, and only
//! once its stream is gone; everyone else reads it through [`Pause`].

use std::sync::{
  Arc,
  atomic::{AtomicBool, Ordering},
};

/// Whether the recording is paused, for readers on other threads.
#[derive(Debug, Clone, Default)]
pub struct Pause(Arc<AtomicBool>);

impl Pause {
  pub fn is_on(&self) -> bool {
    self.0.load(Ordering::Acquire)
  }
}

enum Input<S> {
  Open(S),
  /// Between streams, while one is replaced or reopened.
  Closed,
  Paused,
}

pub struct LiveInput<S> {
  input: Input<S>,
  pause: Pause,
}

impl<S> LiveInput<S> {
  pub fn new(stream: S, pause: Pause) -> Self {
    pause.0.store(false, Ordering::Release);
    Self {
      input: Input::Open(stream),
      pause,
    }
  }

  pub const fn is_open(&self) -> bool {
    matches!(self.input, Input::Open(_))
  }

  /// Holds `stream` in place of the one before. While paused it is closed
  /// again instead, and the answer is false.
  pub fn keep(&mut self, stream: S) -> bool {
    if matches!(self.input, Input::Paused) {
      drop(stream);
      return false;
    }
    drop(std::mem::replace(&mut self.input, Input::Open(stream)));
    true
  }

  /// Closes the stream to open another. A pause stays a pause.
  pub fn close(&mut self) {
    if self.is_open() {
      drop(std::mem::replace(&mut self.input, Input::Closed));
    }
  }

  /// Closes the stream, then says so.
  pub fn pause(&mut self) {
    drop(std::mem::replace(&mut self.input, Input::Paused));
    self.pause.0.store(true, Ordering::Release);
  }

  /// Ends the pause before any stream is opened.
  pub fn resume(&mut self) {
    if matches!(self.input, Input::Paused) {
      self.pause.0.store(false, Ordering::Release);
      self.input = Input::Closed;
    }
  }

  #[cfg(test)]
  pub const fn stream(&self) -> Option<&S> {
    match &self.input {
      Input::Open(stream) => Some(stream),
      Input::Closed | Input::Paused => None,
    }
  }

  #[cfg(test)]
  pub const fn stream_mut(&mut self) -> Option<&mut S> {
    match &mut self.input {
      Input::Open(stream) => Some(stream),
      Input::Closed | Input::Paused => None,
    }
  }
}
