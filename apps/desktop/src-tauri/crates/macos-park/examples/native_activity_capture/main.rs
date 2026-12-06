#![allow(
  clippy::disallowed_methods,
  reason = "the fixture executable stores only synthetic commands and results in its temporary directory"
)]

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod smoke;

fn main() -> std::process::ExitCode {
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  {
    let result = smoke::run();
    #[cfg(target_os = "macos")]
    {
      let mut args = std::env::args_os().skip(1);
      if args.next().is_some_and(|arg| arg == "--expect-ax-denied")
        && let Some(path) = args.next()
        && let Err(error) =
          std::fs::write(path, result.as_ref().err().map_or("", String::as_str))
      {
        eprintln!("Could not write Accessibility denial result: {error}");
        return std::process::ExitCode::FAILURE;
      }
    }
    if let Err(message) = result {
      eprintln!("{message}");
      return std::process::ExitCode::FAILURE;
    }
  }
  std::process::ExitCode::SUCCESS
}
