//! Files the user saves where they choose in a native save dialog.
//!
//! These are the user's own documents, not application data: they land in
//! any folder the user picked (Desktop, Documents, a synced or network
//! folder), with the permissions the user's other files get. The only way to
//! obtain a [`PickedSavePath`] is [`pick_save_path`], and the path inside it
//! never leaves this module, so a dialog destination cannot reach the
//! owner-private writers that only accept application roots.

use std::{
  fs,
  io::{self, Write},
  path::{Path, PathBuf},
};

use tauri_plugin_dialog::{FileDialogBuilder, FilePath};

/// A destination the user chose in a native save dialog.
pub struct PickedSavePath(PathBuf);

/// The dialog answered with a place that is not a local file path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnusableDestination;

impl PickedSavePath {
  fn from_dialog(file: FilePath) -> Result<Self, UnusableDestination> {
    let path = file
      .into_path()
      .map_err(|_unreadable| UnusableDestination)?;
    Self::new(path)
  }

  fn new(path: PathBuf) -> Result<Self, UnusableDestination> {
    if path.is_absolute() && path.file_name().is_some() && path.parent().is_some() {
      Ok(Self(path))
    } else {
      Err(UnusableDestination)
    }
  }

  #[cfg(test)]
  pub(crate) fn for_test(path: PathBuf) -> Self {
    Self::new(path).unwrap()
  }
}

/// Shows the save `dialog` and returns where the user chose to save; `None`
/// when they cancel.
pub async fn pick_save_path<R: tauri::Runtime>(
  dialog: FileDialogBuilder<R>,
) -> Result<Option<PickedSavePath>, UnusableDestination> {
  let (picked, answer) = tokio::sync::oneshot::channel();
  dialog.save_file(move |file| {
    if picked.send(file).is_err() {
      tracing::debug!("save dialog finished after its command ended");
    }
  });
  let Ok(Some(file)) = answer.await else {
    return Ok(None);
  };
  PickedSavePath::from_dialog(file)
    .inspect_err(|_unusable| {
      tracing::warn!("the save dialog answered without a local file path");
    })
    .map(Some)
}

/// Replaces the file at `destination` with `bytes` through a uniquely named
/// sibling in the same folder, so the folder holds the old file or the new
/// one and never a partial one. The file gets the user's default
/// permissions. A failed save tries to remove its temporary file and logs
/// its step and error kind, never the contents or the path.
///
/// A folder that refuses the temporary file may still let a new file be
/// created under the chosen name: a macOS privacy-protected folder grants an
/// app only the file the user picked. A chosen name that does not exist yet
/// is then created and written directly, and removed again if that write
/// fails. An existing file there is never written in place: the save fails
/// and the file stays as it was.
pub fn write_user_picked_atomic(
  destination: &PickedSavePath,
  bytes: &[u8],
) -> io::Result<()> {
  write_with(&destination.0, bytes, STEPS)
}

/// The steps of a save that tests replace to fail on purpose.
#[derive(Clone, Copy)]
struct Steps {
  create_new: fn(&Path) -> io::Result<fs::File>,
  write: fn(&mut fs::File, &[u8]) -> io::Result<()>,
  replace: fn(&Path, &Path) -> io::Result<()>,
}

const STEPS: Steps = Steps {
  create_new: |path| {
    fs::OpenOptions::new()
      .write(true)
      .create_new(true)
      .open(path)
  },
  write: |file, bytes| file.write_all(bytes),
  replace,
};

fn write_with(path: &Path, bytes: &[u8], steps: Steps) -> io::Result<()> {
  publish(path, steps, |file| (steps.write)(file, bytes), None)
}

pub(crate) type PublishGuard<'a> =
  dyn Fn(&dyn Fn() -> io::Result<()>) -> io::Result<()> + 'a;

/// Stream a large file through the same save protocol without holding it in memory.
pub(crate) fn stream_user_picked_atomic(
  destination: &PickedSavePath,
  write: impl FnOnce(&mut fs::File) -> io::Result<()>,
  guard: &PublishGuard<'_>,
) -> io::Result<()> {
  publish(&destination.0, STEPS, write, Some(guard))
}

fn publish(
  path: &Path,
  steps: Steps,
  write: impl FnOnce(&mut fs::File) -> io::Result<()>,
  guard: Option<&PublishGuard<'_>>,
) -> io::Result<()> {
  let directory = path
    .parent()
    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
  let temporary = directory.join(format!(
    ".stella-save-{}.tmp",
    uuid::Uuid::new_v4().simple()
  ));
  let mut file = match (steps.create_new)(&temporary) {
    Ok(file) => file,
    // A guarded save cannot expose bytes under the final name until the
    // owner has been checked again. Leave the source available for retry.
    Err(refused)
      if guard.is_none() && refused.kind() == io::ErrorKind::PermissionDenied =>
    {
      return create_in_place(path, write, steps, refused);
    }
    Err(error) => return Err(logged("create")(error)),
  };
  let written = write(&mut file)
    .map_err(logged("write"))
    .and_then(|()| sync_file(&file));
  drop(file);
  let replaced = written.and_then(|()| {
    let replace = || (steps.replace)(&temporary, path).map_err(logged("replace"));
    match guard {
      Some(authorize) => authorize(&replace),
      None => replace(),
    }
  });
  if let Err(error) = replaced {
    remove_unfinished(&temporary);
    return Err(error);
  }
  sync_published(directory, path);
  Ok(())
}

/// Creates the chosen file directly, for a folder that refused the
/// temporary file. Only a name that does not exist yet is created: an
/// existing file is never truncated, so a failed write cannot destroy it.
fn create_in_place(
  path: &Path,
  write: impl FnOnce(&mut fs::File) -> io::Result<()>,
  steps: Steps,
  refused: io::Error,
) -> io::Result<()> {
  let mut file = match (steps.create_new)(path) {
    Ok(file) => file,
    Err(exists) if exists.kind() == io::ErrorKind::AlreadyExists => {
      // The existing file stays; the user can pick another folder.
      return Err(logged("create")(refused));
    }
    Err(error) => return Err(logged("create in place")(error)),
  };
  let written = write(&mut file)
    .map_err(logged("write in place"))
    .and_then(|()| sync_file(&file));
  drop(file);
  if let Err(error) = written {
    remove_unfinished(path);
    return Err(error);
  }
  if let Some(directory) = path.parent() {
    sync_published(directory, path);
  }
  Ok(())
}

/// Tries to remove a file a failed save left unfinished; one that cannot be
/// removed is logged, never its path.
fn remove_unfinished(path: &Path) {
  match fs::remove_file(path) {
    Ok(()) => {}
    Err(cleanup) if cleanup.kind() == io::ErrorKind::NotFound => {}
    Err(cleanup) => {
      tracing::warn!(
        kind = ?cleanup.kind(),
        os_error = ?cleanup.raw_os_error(),
        "an unfinished file next to a saved file could not be removed"
      );
    }
  }
}

fn logged(step: &'static str) -> impl FnOnce(io::Error) -> io::Error {
  move |error| {
    tracing::warn!(
      step,
      kind = ?error.kind(),
      os_error = ?error.raw_os_error(),
      "a file could not be saved where the user chose"
    );
    error
  }
}

pub(crate) fn sync_file(file: &fs::File) -> io::Result<()> {
  file
    .sync_all()
    .or_else(|full| plain_sync(file, full))
    .map_err(logged("sync"))
}

/// macOS flushes with `F_FULLFSYNC`, which network and some removable file
/// systems refuse; there the plain `fsync` other apps rely on is used.
#[cfg(unix)]
fn plain_sync(file: &fs::File, full: io::Error) -> io::Result<()> {
  match rustix::fs::fsync(file) {
    Ok(()) => {
      tracing::debug!(
        kind = ?full.kind(),
        "the chosen folder's file system refused a full flush"
      );
      Ok(())
    }
    Err(_plain) => Err(full),
  }
}

#[cfg(windows)]
fn plain_sync(_file: &fs::File, full: io::Error) -> io::Result<()> {
  Err(full)
}

/// Renames the flushed temporary file over the destination; an existing file
/// there is replaced on both platforms. On Windows, a scanner or indexer
/// briefly holding the new file is waited out.
fn replace(source: &Path, destination: &Path) -> io::Result<()> {
  #[cfg(windows)]
  {
    super::contended_rename::retrying(
      || fs::rename(source, destination),
      std::thread::sleep,
    )
  }
  #[cfg(unix)]
  {
    fs::rename(source, destination)
  }
}

/// Makes the saved name durable by flushing the folder that holds it. The
/// file is already saved under its name by then, so a folder that cannot be
/// flushed does not fail the save.
#[cfg(unix)]
fn sync_published(directory: &Path, _destination: &Path) {
  if let Err(error) = fs::File::open(directory).and_then(|folder| folder.sync_all()) {
    tracing::debug!(
      kind = ?error.kind(),
      "the chosen folder could not be flushed after a save"
    );
  }
}

/// Windows cannot flush a folder; flushing the renamed file under its new
/// name (`FlushFileBuffers`) also commits its metadata, the rename included.
/// The file is already saved under its name by then, so a flush that fails
/// does not fail the save.
#[cfg(windows)]
fn sync_published(_directory: &Path, destination: &Path) {
  if let Err(error) = fs::OpenOptions::new()
    .write(true)
    .open(destination)
    .and_then(|file| file.sync_all())
  {
    tracing::debug!(
      kind = ?error.kind(),
      "the saved file could not be flushed under its new name"
    );
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// A folder outside every application root and outside the temporary
  /// directory test builds accept as one: next to the test binary.
  struct Folder(PathBuf);

  impl Folder {
    fn new() -> Self {
      let folder = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .join(format!(
          "stella-user-save-{}",
          uuid::Uuid::new_v4().simple()
        ));
      fs::create_dir(&folder).unwrap();
      Self(folder)
    }

    fn entries(&self) -> Vec<String> {
      let mut names: Vec<_> = fs::read_dir(&self.0)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
      names.sort();
      names
    }
  }

  impl Drop for Folder {
    fn drop(&mut self) {
      crate::logging::best_effort(
        fs::remove_dir_all(&self.0),
        "user save test folder was not removed",
      );
    }
  }

  #[test]
  fn saves_anywhere_the_user_picks_and_replaces_an_earlier_save() {
    let folder = Folder::new();
    let path = folder.0.join("Transcript.docx");
    // The owner-private writer refuses this folder; the save must not.
    if !folder.0.starts_with(std::env::temp_dir()) {
      #[cfg(unix)]
      assert!(super::super::write_private_atomic(&path, b"private").is_err());
    }
    let destination = PickedSavePath::for_test(path.clone());
    write_user_picked_atomic(&destination, b"first").unwrap();
    write_user_picked_atomic(&destination, b"second").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"second");
    assert_eq!(folder.entries(), ["Transcript.docx"]);
  }

  #[cfg(unix)]
  #[test]
  fn a_saved_file_gets_the_users_default_permissions() {
    use std::os::unix::fs::PermissionsExt;
    if super::super::local_file_creation_child(
      "local_store::user_file::tests::a_saved_file_gets_the_users_default_permissions",
    ) {
      return;
    }
    // The child runs with umask 0, so the mode is exactly the default.
    let folder = Folder::new();
    let path = folder.0.join("words.txt");
    write_user_picked_atomic(&PickedSavePath::for_test(path.clone()), b"words")
      .unwrap();
    assert_eq!(
      fs::metadata(&path).unwrap().permissions().mode() & 0o777,
      0o666
    );
  }

  #[test]
  fn a_failed_replace_keeps_the_destination_and_leaves_no_temporary_file() {
    let folder = Folder::new();
    // A folder already holds the chosen name, so the rename itself fails.
    let path = folder.0.join("Transcript.txt");
    fs::create_dir(&path).unwrap();
    fs::File::create(path.join("kept")).unwrap();
    let error =
      write_user_picked_atomic(&PickedSavePath::for_test(path.clone()), b"text")
        .unwrap_err();
    assert_ne!(error.kind(), io::ErrorKind::NotFound);
    assert_eq!(folder.entries(), ["Transcript.txt"]);
    assert!(path.join("kept").is_file());
  }

  /// Steps whose folder refuses the temporary file but not the chosen name.
  const REFUSED_TEMPORARY: Steps = Steps {
    create_new: |path| {
      let temporary = path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with(".stella-save-"));
      if temporary {
        Err(io::Error::from(io::ErrorKind::PermissionDenied))
      } else {
        (STEPS.create_new)(path)
      }
    },
    ..STEPS
  };

  #[test]
  fn a_refused_temporary_file_still_creates_a_new_chosen_file() {
    let folder = Folder::new();
    let path = folder.0.join("Transcript.txt");
    write_with(&path, b"new", REFUSED_TEMPORARY).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"new");
    assert_eq!(folder.entries(), ["Transcript.txt"]);
  }

  #[test]
  fn a_refused_temporary_file_never_overwrites_an_existing_file_in_place() {
    let folder = Folder::new();
    let path = folder.0.join("Transcript.txt");
    write_user_picked_atomic(&PickedSavePath::for_test(path.clone()), b"old").unwrap();
    let error = write_with(&path, b"new", REFUSED_TEMPORARY).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(fs::read(&path).unwrap(), b"old");
    assert_eq!(folder.entries(), ["Transcript.txt"]);
  }

  #[test]
  fn a_failed_write_in_place_leaves_no_partial_file() {
    let folder = Folder::new();
    let path = folder.0.join("Transcript.txt");
    let error = write_with(
      &path,
      b"new",
      Steps {
        write: |file, bytes| {
          file.write_all(&bytes[..1])?;
          Err(io::Error::from(io::ErrorKind::StorageFull))
        },
        ..REFUSED_TEMPORARY
      },
    )
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::StorageFull);
    assert!(folder.entries().is_empty());
  }

  #[cfg(unix)]
  #[test]
  fn a_folder_that_refuses_new_entries_leaves_an_existing_file_as_it_was() {
    use std::os::unix::fs::PermissionsExt;
    let folder = Folder::new();
    let path = folder.0.join("Transcript.txt");
    let destination = PickedSavePath::for_test(path.clone());
    write_user_picked_atomic(&destination, b"old").unwrap();
    fs::set_permissions(&folder.0, fs::Permissions::from_mode(0o555)).unwrap();
    let saved = write_user_picked_atomic(&destination, b"new");
    fs::set_permissions(&folder.0, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(saved.is_err());
    assert_eq!(fs::read(&path).unwrap(), b"old");
    assert_eq!(folder.entries(), ["Transcript.txt"]);
  }

  #[test]
  fn a_failed_replace_step_leaves_the_old_file_and_no_temporary_file() {
    let folder = Folder::new();
    let path = folder.0.join("Transcript.md");
    write_user_picked_atomic(&PickedSavePath::for_test(path.clone()), b"old").unwrap();
    let error = write_with(
      &path,
      b"new",
      Steps {
        replace: |_source, _destination| {
          Err(io::Error::from(io::ErrorKind::StorageFull))
        },
        ..STEPS
      },
    )
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::StorageFull);
    assert_eq!(fs::read(&path).unwrap(), b"old");
    assert_eq!(folder.entries(), ["Transcript.md"]);
  }

  #[test]
  fn only_a_named_absolute_destination_is_accepted() {
    assert!(PickedSavePath::new(PathBuf::from("relative.txt")).is_err());
    assert!(PickedSavePath::new(PathBuf::from("/")).is_err());
    assert!(PickedSavePath::new(std::env::temp_dir().join("named.txt")).is_ok());
  }
}
