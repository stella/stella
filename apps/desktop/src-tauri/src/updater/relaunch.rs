// Relaunch after an in-place update or a user-requested Activity restart.
//
// `AppHandle::restart` spawns the new binary as a child in the current
// process group and exits. When the app was started by its login launch
// agent, launchd owns that process group and signals every member as soon
// as the job exits, so the freshly spawned binary dies while still blocked
// in exec behind Gatekeeper's rescan of the replaced bundle.
//
// On macOS the relaunch therefore runs from a detached helper that outlives
// this process, waits for it to exit, and asks LaunchServices to open the
// bundle: a Gatekeeper-evaluated launch that belongs to no old job. An
// update on Windows never reaches this module; the updater plugin hands off
// to the installer, which relaunches the app itself.
//
// It is private to the updater and asks for the clearance the updater's one
// relaunch check hands out, so nothing relaunches past a blocker; the exit
// itself goes through `app_exit` with the clearance's `ExitClearance`.

pub(super) enum Cause {
  Update,
  Activity,
}

#[cfg(target_os = "macos")]
pub(super) use macos::request;

#[cfg(not(target_os = "macos"))]
pub(super) fn request(
  handle: &tauri::AppHandle,
  clearance: &super::RelaunchClearance<'_>,
  cause: Cause,
) -> Result<(), String> {
  crate::desktop_crash::clean_exit(handle);
  match cause {
    Cause::Update => crate::app_exit::restart_now(handle, clearance.exit_clearance()),
    Cause::Activity => {
      crate::app_exit::restart(handle, clearance.exit_clearance());
      Ok(())
    }
  }
}

#[cfg(target_os = "macos")]
mod macos {
  use std::ffi::{OsStr, OsString};
  use std::os::unix::process::CommandExt;
  use std::path::{Path, PathBuf};
  use std::process::{Command, Stdio};

  use tauri::{AppHandle, Manager};

  // Positional parameters: $1 = pid to wait for, $2 = bundle path, $3 =
  // executable name inside Contents/MacOS, the rest = arguments for the
  // relaunched app. Waiting for the old process keeps the single-instance
  // socket free for the new one. Nothing observes the helper after this
  // process exits, so it logs and posts the fallback notification itself
  // when the relaunch does not happen.
  //
  // LaunchServices registers the old instance's death a few hundred
  // milliseconds after the pid is gone. A plain `open` in that window
  // resolves to "activate the running instance", finds no process and
  // fails without launching. The helper waits (bounded) until
  // LaunchServices no longer lists the old pid, then launches with `-n`,
  // which never resolves to an existing instance. `-g` keeps the launch
  // out of the foreground, which a locked screen refuses anyway.
  //
  // A retry first checks for a running instance: the single-instance
  // socket is bound asynchronously after startup, so two launches close
  // together can both stay up. The check compares each process's
  // executable (`ps -o comm=`, no arguments) with the bundle's, so a
  // process that only names the app in its arguments does not count.
  const RELAUNCH_SCRIPT: &str = r#"
fallback() {
  logger -t stella-relaunch "relaunch failed: $1"
  if [ "${STELLA_ACTIVITY_RESTART:-}" != "1" ]; then
    osascript -e 'display notification "Quit and reopen stella desktop to finish updating." with title "stella update installed"' >/dev/null 2>&1
  fi
  exit 1
}
running() {
  ps -axww -o comm= | {
    while IFS= read -r command; do
      if [ "$command" = "$executable" ]; then exit 0; fi
    done
    exit 1
  }
}
i=0
while kill -0 "$1" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 300 ]; then fallback "previous instance still running"; fi
  sleep 0.1
done
i=0
while [ -n "$(lsappinfo find pid="$1")" ] && [ "$i" -lt 100 ]; do
  i=$((i + 1))
  sleep 0.1
done
bundle="$2"
executable="$bundle/Contents/MacOS/$3"
shift 3
attempt=0
while :; do
  if running; then exit 0; fi
  open -n -g "$bundle" --args "$@"
  status=$?
  if [ "$status" -eq 0 ]; then exit 0; fi
  attempt=$((attempt + 1))
  logger -t stella-relaunch "open exited $status on attempt $attempt"
  if [ "$attempt" -ge 5 ]; then fallback "open exited $status"; fi
  sleep "$attempt"
done
"#;

  // The helper resolves its tools through this PATH only.
  const RELAUNCH_PATH: &str = "/usr/bin:/bin";

  pub(in crate::updater) fn request(
    handle: &AppHandle,
    clearance: &crate::updater::RelaunchClearance<'_>,
    cause: super::Cause,
  ) -> Result<(), String> {
    let env = handle.env();
    let binary = tauri::process::current_binary(&env)
      .map_err(|err| format!("current binary path unavailable: {err}"))?;
    let bundle = bundle_root(&binary)
      .ok_or_else(|| format!("{} is not inside an app bundle", binary.display()))?;
    let executable = binary
      .file_name()
      .ok_or_else(|| format!("{} has no file name", binary.display()))?;

    let mut command = relaunch_command(RelaunchTarget {
      pid: std::process::id(),
      bundle: &bundle,
      executable,
      args: relaunch_arguments(env.args_os.iter().skip(1).cloned()),
    });
    if matches!(cause, super::Cause::Activity) {
      command.env("STELLA_ACTIVITY_RESTART", "1");
    }
    command
      .spawn()
      .map_err(|err| format!("relaunch helper could not be spawned: {err}"))?;

    crate::app_exit::exit(handle, clearance.exit_clearance(), 0);
    Ok(())
  }

  // An update relaunch is never a user-initiated foreground launch: the
  // clipboard window must stay hidden even when the original launch (Dock,
  // Spotlight) carried no background flag. Deep-link and other arguments
  // are preserved behind the flag.
  fn relaunch_arguments(original: impl IntoIterator<Item = OsString>) -> Vec<OsString> {
    let mut args = vec![OsString::from(
      crate::app_lifecycle::BACKGROUND_LAUNCH_ARGUMENT,
    )];
    args.extend(
      original
        .into_iter()
        .filter(|arg| arg != crate::app_lifecycle::BACKGROUND_LAUNCH_ARGUMENT),
    );
    args
  }

  struct RelaunchTarget<'a> {
    pid: u32,
    bundle: &'a Path,
    executable: &'a OsStr,
    args: Vec<OsString>,
  }

  fn relaunch_command(
    RelaunchTarget {
      pid,
      bundle,
      executable,
      args,
    }: RelaunchTarget<'_>,
  ) -> Command {
    let mut command = Command::new("/bin/sh");
    command
      .arg("-c")
      .arg(RELAUNCH_SCRIPT)
      .arg("stella-relaunch")
      .arg(pid.to_string())
      .arg(bundle)
      .arg(executable)
      .args(args)
      .env("PATH", RELAUNCH_PATH)
      // Own process group: launchd's teardown of the exiting job must not
      // reach the helper.
      .process_group(0)
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null());
    command
  }

  fn bundle_root(binary: &Path) -> Option<PathBuf> {
    let macos_dir = binary
      .parent()
      .filter(|dir| dir.file_name() == Some(OsStr::new("MacOS")))?;
    let contents_dir = macos_dir
      .parent()
      .filter(|dir| dir.file_name() == Some(OsStr::new("Contents")))?;
    let bundle = contents_dir.parent()?;
    (bundle.extension() == Some(OsStr::new("app"))).then(|| bundle.to_path_buf())
  }

  #[cfg(test)]
  mod tests {
    use super::*;

    #[test]
    fn bundle_root_requires_the_bundle_layout() {
      assert_eq!(
        bundle_root(Path::new(
          "/Applications/stella desktop.app/Contents/MacOS/stella-desktop"
        )),
        Some(PathBuf::from("/Applications/stella desktop.app"))
      );
      assert_eq!(
        bundle_root(Path::new("/tmp/build/target/release/stella-desktop")),
        None
      );
      assert_eq!(
        bundle_root(Path::new(
          "/tmp/stella desktop/Contents/MacOS/stella-desktop"
        )),
        None
      );
    }

    #[test]
    fn relaunch_arguments_always_lead_with_the_background_flag() {
      assert_eq!(
        relaunch_arguments([]),
        [OsString::from("--stella-background-launch")]
      );
      assert_eq!(
        relaunch_arguments([OsString::from("--stella-background-launch")]),
        [OsString::from("--stella-background-launch")]
      );
      assert_eq!(
        relaunch_arguments([OsString::from("stella://ping")]),
        [
          OsString::from("--stella-background-launch"),
          OsString::from("stella://ping"),
        ]
      );
    }

    #[test]
    fn relaunch_command_forwards_pid_bundle_executable_and_launch_arguments() {
      let command = relaunch_command(RelaunchTarget {
        pid: 4242,
        bundle: Path::new("/Applications/stella desktop.app"),
        executable: OsStr::new("stella-desktop"),
        args: vec![OsString::from("--stella-background-launch")],
      });

      assert_eq!(command.get_program(), OsStr::new("/bin/sh"));
      let args: Vec<&OsStr> = command.get_args().collect();
      assert_eq!(
        args,
        [
          OsStr::new("-c"),
          OsStr::new(RELAUNCH_SCRIPT),
          OsStr::new("stella-relaunch"),
          OsStr::new("4242"),
          OsStr::new("/Applications/stella desktop.app"),
          OsStr::new("stella-desktop"),
          OsStr::new("--stella-background-launch"),
        ]
      );
      let envs: Vec<_> = command.get_envs().collect();
      assert_eq!(
        envs,
        [(OsStr::new("PATH"), Some(OsStr::new(RELAUNCH_PATH)))]
      );
    }

    // Runs the real helper script against stand-in `open`, `osascript` and
    // `logger` commands and a stand-in app whose executable is a symlink to
    // `/bin/sleep`, so `ps -o comm=` reports the bundle path it was started
    // through. (macOS kills a copied system binary.)
    struct HelperFixture {
      dir: crate::harness_archive::tests::TempDir,
      bundle: PathBuf,
      started: Vec<std::process::Child>,
    }

    const FAKE_EXECUTABLE: &str = "fake-desktop";

    impl HelperFixture {
      fn new(open_failures: u32) -> Self {
        let dir = crate::harness_archive::tests::TempDir::new();
        let bundle = dir.path().join("stella desktop.app");
        let macos = bundle.join("Contents").join("MacOS");
        crate::local_store::create_private_dir(&macos).unwrap();
        let bin = dir.path().join("bin");
        crate::local_store::create_private_dir(&bin).unwrap();
        let logs = dir.path().display().to_string();

        std::os::unix::fs::symlink("/bin/sleep", macos.join(FAKE_EXECUTABLE)).unwrap();
        write_script(
          &bin.join("open"),
          &format!(
            "#!/bin/sh\necho \"$*\" >> '{logs}/open.log'\n\
             if [ \"$(wc -l < '{logs}/open.log')\" -le {open_failures} ]; then exit 1; fi\n\
             \"$3/Contents/MacOS/{FAKE_EXECUTABLE}\" 30 </dev/null >/dev/null 2>&1 &\n\
             echo $! > '{logs}/app.pid'\n"
          ),
        );
        write_script(
          &bin.join("osascript"),
          &format!("#!/bin/sh\necho \"$*\" >> '{logs}/osascript.log'\n"),
        );
        write_script(
          &bin.join("logger"),
          &format!("#!/bin/sh\necho \"$*\" >> '{logs}/logger.log'\n"),
        );
        Self {
          dir,
          bundle,
          started: Vec::new(),
        }
      }

      fn executable(&self) -> PathBuf {
        self.bundle.join("Contents/MacOS").join(FAKE_EXECUTABLE)
      }

      fn start(&mut self, program: &OsStr, args: &[&OsStr]) {
        let child = test_command(program)
          .args(args)
          .stdin(Stdio::null())
          .stdout(Stdio::null())
          .stderr(Stdio::null())
          .spawn()
          .unwrap();
        self.started.push(child);
      }

      fn start_app(&mut self) {
        self.start(self.executable().as_os_str(), &[OsStr::new("30")]);
      }

      // A process that names the app's executable only in its arguments,
      // the way a debugger or editor would. The trailing `:` keeps the shell
      // from exec'ing `sleep`, which would drop the path from its arguments.
      fn start_process_naming_the_app(&mut self) {
        let executable = self.executable();
        self.start(
          OsStr::new("/bin/sh"),
          &[
            OsStr::new("-c"),
            OsStr::new("sleep 30; :"),
            executable.as_os_str(),
          ],
        );
      }

      fn run_helper(&self) -> std::process::ExitStatus {
        let mut exited = test_command(OsStr::new("/usr/bin/true")).spawn().unwrap();
        exited.wait().unwrap();
        let mut command = relaunch_command(RelaunchTarget {
          pid: exited.id(),
          bundle: &self.bundle,
          executable: OsStr::new(FAKE_EXECUTABLE),
          args: vec![OsString::from("--stella-background-launch")],
        });
        command.env(
          "PATH",
          format!("{}:{RELAUNCH_PATH}", self.dir.path().join("bin").display()),
        );
        command.status().unwrap()
      }

      fn log(&self, name: &str) -> Vec<String> {
        match std::fs::read_to_string(self.dir.path().join(name)) {
          Ok(text) => text.lines().map(str::to_string).collect(),
          Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
          Err(err) => panic!("{name} unreadable: {err}"),
        }
      }

      // The stand-in `open` writes this before it returns, so it exists
      // once the helper has exited after a launch.
      fn pid_file(&self) -> PathBuf {
        self.dir.path().join("app.pid")
      }

      fn app_launched(&self) -> bool {
        self.pid_file().exists()
      }
    }

    impl Drop for HelperFixture {
      fn drop(&mut self) {
        if let Ok(pid) = std::fs::read_to_string(self.pid_file()) {
          crate::logging::best_effort(
            test_command(OsStr::new("/bin/kill"))
              .arg(pid.trim())
              .status(),
            "fake app was not stopped",
          );
        }
        for mut child in self.started.drain(..) {
          crate::logging::best_effort(child.kill(), "fake process was not stopped");
          crate::logging::best_effort(child.wait(), "fake process was not reaped");
        }
      }
    }

    // The helper under test is a separate process, so these tests start real
    // processes; every one goes through this line.
    fn test_command(program: &OsStr) -> Command {
      Command::new(program) // kit-allow: the relaunch helper and its stand-ins are real processes
    }

    fn write_script(path: &Path, body: &str) {
      use std::io::Write;
      crate::local_store::create_harness_file(path, true)
        .unwrap()
        .write_all(body.as_bytes())
        .unwrap();
    }

    #[test]
    fn helper_retries_until_open_launches_a_new_background_instance() {
      let fixture = HelperFixture::new(1);

      assert!(fixture.run_helper().success());

      let expected = format!(
        "-n -g {} --args --stella-background-launch",
        fixture.bundle.display()
      );
      assert_eq!(fixture.log("open.log"), [expected.clone(), expected]);
      assert!(fixture.app_launched());
      assert_eq!(fixture.log("osascript.log"), Vec::<String>::new());
    }

    #[test]
    fn helper_leaves_an_instance_that_is_already_running_alone() {
      let mut fixture = HelperFixture::new(0);
      fixture.start_app();

      assert!(fixture.run_helper().success());

      assert_eq!(fixture.log("open.log"), Vec::<String>::new());
    }

    #[test]
    fn helper_launches_when_the_app_path_is_only_another_process_argument() {
      let mut fixture = HelperFixture::new(0);
      fixture.start_process_naming_the_app();

      assert!(fixture.run_helper().success());

      assert_eq!(fixture.log("open.log").len(), 1);
      assert!(fixture.app_launched());
    }
  }
}
