//! Throwaway probe: the measured window, widened, with and without the setup
//! of the shared helper. Names every allocation of any thread inside it.
#[allow(dead_code)]
mod allocation_support;

use std::alloc::{GlobalAlloc, Layout, System};
use std::backtrace::Backtrace;
use std::cell::Cell;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

struct Probe;

#[global_allocator]
static ALLOC: Probe = Probe;

static ARMED: AtomicBool = AtomicBool::new(false);
static WINDOW: AtomicBool = AtomicBool::new(false);
static IN_WINDOW: AtomicUsize = AtomicUsize::new(0);

thread_local! {
  static BUSY: Cell<bool> = const { Cell::new(false) };
  static IS_MAIN: Cell<bool> = const { Cell::new(false) };
}

fn record(size: usize) {
  if !ARMED.load(Ordering::Relaxed) || BUSY.replace(true) {
    return;
  }
  let window = WINDOW.load(Ordering::SeqCst);
  // The backtrace also outside the window: it holds the worker back, which is
  // what a slow machine does.
  let backtrace = (window || !IS_MAIN.get()).then(Backtrace::force_capture);
  if let Some(backtrace) = backtrace {
    let text = backtrace.to_string();
    if window {
      IN_WINDOW.fetch_add(1, Ordering::SeqCst);
      eprintln!(
        "PROBE window main={} thread={:?} size={size}\n{text}\nPROBE end",
        IS_MAIN.get(),
        std::thread::current().name()
      );
    }
  }
  BUSY.set(false);
}

// SAFETY: every call goes to the system allocator unchanged.
unsafe impl GlobalAlloc for Probe {
  unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
    record(layout.size());
    unsafe { System.alloc(layout) }
  }

  unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
    record(size);
    unsafe { System.realloc(pointer, layout, size) }
  }

  unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
    unsafe { System.dealloc(pointer, layout) }
  }
}

fn main() {
  IS_MAIN.set(true);
  let setup = std::env::var_os("PROBE_SETUP").is_some();
  if setup {
    allocation_support::create_wait_table();
  }
  ARMED.store(true, Ordering::SeqCst);
  for size in [64 * 1024, 640 * 1024] {
    let fixture = stella_desktop_lib::session_allocation_harness::Fixture::new(size);
    fixture.retry();
    WINDOW.store(true, Ordering::SeqCst);
    for _ in 0..4 {
      fixture.retry();
      std::thread::sleep(Duration::from_millis(100));
    }
    WINDOW.store(false, Ordering::SeqCst);
    assert_eq!(fixture.reads(), 0);
    drop(fixture);
  }
  ARMED.store(false, Ordering::SeqCst);
  let counted = IN_WINDOW.load(Ordering::SeqCst);
  println!("PROBE result setup={setup} window={counted}");
  if counted > 0 {
    std::process::exit(3);
  }
}
