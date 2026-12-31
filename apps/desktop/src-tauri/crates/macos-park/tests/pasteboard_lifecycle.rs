// Use the implementation's private-board seam on the process main thread,
// without exposing native objects or a test-only API from the shipping crate.
#[cfg(target_os = "macos")]
#[path = "../src/pasteboard.rs"]
pub mod pasteboard;
#[cfg(target_os = "macos")]
#[path = "../src/text_input.rs"]
pub mod text_input;

#[cfg(target_os = "macos")]
fn main() {
  let main = objc2::MainThreadMarker::new().expect("AppKit requires the main thread");
  if pasteboard::tests::round_trip(main) {
    println!("PASS private pasteboard round trip and provider release");
  } else {
    // The macOS Actions job already requires a GUI session for panel_lifecycle.
    assert!(
      std::env::var_os("GITHUB_ACTIONS").is_none(),
      "macOS CI requires a pasteboard server"
    );
    eprintln!("SKIP private pasteboard round trip (no pasteboard server)");
  }
}

#[cfg(not(target_os = "macos"))]
fn main() {}
