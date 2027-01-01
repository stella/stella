#[cfg(target_os = "linux")]
const DEBUG_OPT_OUT: &str = "STELLA_ALLOW_CORE_DUMPS";

#[cfg(any(target_os = "linux", test))]
fn opted_out(value: Option<&std::ffi::OsStr>) -> bool {
  value == Some(std::ffi::OsStr::new("1"))
}

#[cfg_attr(
  not(target_os = "linux"),
  allow(
    clippy::unnecessary_wraps,
    reason = "only Linux can fail, but startup handles the same result on every platform"
  )
)]
pub fn apply() -> std::io::Result<()> {
  #[cfg(target_os = "linux")]
  {
    use rustix::process::{
      DumpableBehavior, Resource, Rlimit, set_dumpable_behavior, setrlimit,
    };

    if opted_out(std::env::var_os(DEBUG_OPT_OUT).as_deref()) {
      return Ok(());
    }

    // A piped core collector can ignore RLIMIT_CORE. Disable dumping in the
    // kernel too, before any mode reads credentials or starts threads.
    set_dumpable_behavior(DumpableBehavior::NotDumpable)?;
    setrlimit(
      Resource::Core,
      Rlimit {
        current: Some(0),
        maximum: Some(0),
      },
    )?;
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_an_explicit_one_opts_out() {
    assert!(!opted_out(None));
    for value in ["", "0", "true", "yes", " 1", "1 ", "01"] {
      assert!(!opted_out(Some(value.as_ref())));
    }
    assert!(opted_out(Some("1".as_ref())));
  }

  #[cfg(not(target_os = "linux"))]
  #[test]
  fn other_platforms_succeed_without_hardening() {
    assert!(apply().is_ok());
  }

  #[cfg(target_os = "linux")]
  #[test]
  fn linux_process_settings() -> std::io::Result<()> {
    use rustix::process::{DumpableBehavior, Resource, dumpable_behavior, getrlimit};

    // Lowering a hard limit is irreversible for the test runner.
    const CHILD: &str = "STELLA_TEST_PROCESS_HARDENING";
    if std::env::var_os(CHILD).is_none() {
      for opt_out in [None, Some("1")] {
        let mut child = std::process::Command::new(std::env::current_exe()?); // kit-allow: lowering RLIMIT_CORE hard limit is irreversible for the test runner
        child
          .arg("linux_process_settings")
          .env(CHILD, "1")
          .env_remove(DEBUG_OPT_OUT);
        if let Some(value) = opt_out {
          child.env(DEBUG_OPT_OUT, value);
        }
        assert!(child.status()?.success());
      }
      return Ok(());
    }

    let before = (dumpable_behavior()?, getrlimit(Resource::Core));
    apply()?;
    let after = (dumpable_behavior()?, getrlimit(Resource::Core));
    if std::env::var_os(DEBUG_OPT_OUT).is_some() {
      assert_eq!(after, before);
    } else {
      assert_eq!(after.0, DumpableBehavior::NotDumpable);
      assert_eq!(after.1.current, Some(0));
      assert_eq!(after.1.maximum, Some(0));
    }
    Ok(())
  }
}
