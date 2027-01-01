// Prevents an extra console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod process_hardening;

fn main() {
  if let Err(error) = process_hardening::apply() {
    eprintln!("stella-desktop: could not disable core dumps: {error}");
  }

  // Codex asks this executable for its ChatGPT token; that mode starts no app.
  if let Some(code) = stella_desktop_lib::run_codex_token_helper() {
    std::process::exit(code);
  }
  // The speech model's process: it runs the model and starts no app.
  if let Some(code) = stella_desktop_lib::run_dictation_worker() {
    std::process::exit(code);
  }
  // Local stdio MCP server for opt-in on-device data; starts no app.
  if let Some(code) = stella_desktop_lib::run_local_mcp() {
    std::process::exit(code);
  }
  stella_desktop_lib::run();
}
