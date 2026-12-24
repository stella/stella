use crate::onboarding::FirstRun;

pub const BACKGROUND_LAUNCH_ARGUMENT: &str = "--stella-background-launch";

/// How the app was started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Launch {
  /// With the computer.
  Background,
  /// By a link, which opens what it names.
  Link,
  /// By the person, to use it.
  Person,
}

impl Launch {
  pub fn of<'a>(
    args: impl IntoIterator<Item = &'a str>,
    has_current_deep_link: bool,
  ) -> Self {
    let mut launch = if has_current_deep_link {
      Self::Link
    } else {
      Self::Person
    };
    for arg in args {
      if arg == BACKGROUND_LAUNCH_ARGUMENT {
        return Self::Background;
      }
      if arg.starts_with("stella://") {
        launch = Self::Link;
      }
    }
    launch
  }
}

/// The window a start brings up by itself, if any.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchWindow {
  Setup,
  Clipboard,
}

/// One window at most: setup until its first run is finished, and only then
/// the clipboard.
pub fn launch_window(launch: Launch, first_run: FirstRun) -> Option<LaunchWindow> {
  match (launch, first_run) {
    (Launch::Background, _) | (Launch::Link, FirstRun::Finished) => None,
    (Launch::Link | Launch::Person, FirstRun::Pending) => Some(LaunchWindow::Setup),
    (Launch::Person, FirstRun::Finished) => Some(LaunchWindow::Clipboard),
  }
}

pub fn should_prevent_exit(code: Option<i32>) -> bool {
  code.is_none()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn background_exit_is_prevented_but_explicit_exit_is_allowed() {
    assert!(should_prevent_exit(None));
    assert!(!should_prevent_exit(Some(0)));
    assert!(!should_prevent_exit(Some(i32::MAX)));
  }

  #[test]
  fn a_start_is_read_from_its_arguments_and_link() {
    let of = |arg: Option<&str>, link| {
      Launch::of(["stella-desktop"].into_iter().chain(arg), link)
    };
    assert_eq!(of(None, false), Launch::Person);
    assert_eq!(of(None, true), Launch::Link);
    assert_eq!(of(Some("stella://open/session"), false), Launch::Link);
    assert_eq!(
      of(Some(BACKGROUND_LAUNCH_ARGUMENT), false),
      Launch::Background
    );
    assert_eq!(
      of(Some(BACKGROUND_LAUNCH_ARGUMENT), true),
      Launch::Background
    );
  }

  #[test]
  fn the_clipboard_comes_up_by_itself_only_once_setup_is_finished() {
    for launch in [Launch::Background, Launch::Link, Launch::Person] {
      assert_ne!(
        launch_window(launch, FirstRun::Pending),
        Some(LaunchWindow::Clipboard),
        "{launch:?}"
      );
    }
    assert_eq!(
      launch_window(Launch::Person, FirstRun::Pending),
      Some(LaunchWindow::Setup)
    );
    assert_eq!(
      launch_window(Launch::Person, FirstRun::Finished),
      Some(LaunchWindow::Clipboard)
    );
  }

  #[test]
  fn a_start_with_the_computer_or_a_link_opens_no_clipboard() {
    for first_run in [FirstRun::Pending, FirstRun::Finished] {
      assert_eq!(launch_window(Launch::Background, first_run), None);
    }
    assert_eq!(launch_window(Launch::Link, FirstRun::Finished), None);
  }
}
