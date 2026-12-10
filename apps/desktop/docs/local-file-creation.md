# Local file creation

`local_store` owns application file creation, opening and publication. Its
platform backends implement the native filesystem operations. On Unix, harness
archives use owner-only files (0700 for executables, 0600 otherwise) and directories;
release directories are published through the same storage owner.
Unix operations use pinned parent descriptors and no-follow traversal:
`create_private_dir_new` creates an exclusive 0700 directory, and
`publish_directory` publishes a staged directory without replacing an existing
entry, syncing both parents. `move_private` moves a file without replacing
one. On Windows, ancestor handles deny delete sharing and reparse points are
refused; publication uses a write-through move.

`local_store::token_broker` owns the private channel directory and socket
permissions, and Windows pipe client options. Its Unix directory is under the
platform temporary directory; its socket is 0600 inside a 0700 directory. The
broker records its endpoint in application data, through
`write_private_atomic`, and every later start listens there again, so a run
kept through an app restart still reaches it. A recorded directory is reused
only when it is directly in a temporary directory, this user's, 0700 and not
a symlink, and its socket only when nothing listens on it; otherwise the start
takes a fresh endpoint and records that. Linux binds the socket through a
descriptor pinned to the checked directory; macOS, which has no
directory-relative bind, binds the checked directory's path. The token helper
connects only to a socket of its user's in a 0700 directory of its user's.
Windows clients retain identification-only security quality of service.
These channel operations do not use application-data file opens, apart from
the endpoint record.

A place the user chose in a native save dialog is the user's own folder, not
application data. `local_store::pick_save_path` shows the dialog and returns a
`PickedSavePath`, whose path stays inside `local_store`; only
`write_user_picked_atomic` writes it. That write goes through a temporary
sibling in the chosen folder, flushed and renamed over the destination, with
the user's default permissions and no application-root check. After the
rename, Unix flushes the folder; Windows has no folder flush, so it reopens
the file under its new name and flushes it (`FlushFileBuffers`), which also
commits its metadata. Both flushes are best effort: the file is saved under
its name already, and a flush that fails is logged at debug level. A failed
save logs only the failed step and error kind and attempts to remove the
temporary file; that removal can fail, and then a temporary file holding all
or part of the document may remain next to the destination, with a warning
logged. A folder that refuses the temporary file (a macOS privacy-protected
folder grants only the picked file) gets a chosen name that does not exist
yet created and written directly, and removed again if that write fails; an
existing file there is never written in place, so the save fails and the
file stays as it was. Clippy rejects the dialog's save methods outside
`local_store`.

The approved roots are Stella's platform data, local-data, cache and state
directories, plus its macOS log directory. The macOS LaunchAgents directory
is a shared per-user registration directory. Root handles are cached; a
test-only temporary anchor supports isolated fixtures. The test-only
`write_generated_rpc_bindings` entry point writes the fixed repository source
artifact with ordinary source-file permissions, outside application data.

## Dependency-managed write allow-list

Only the following dependency-owned writes are delegated, through named
`local_store` entry points. They manage application registration and release
assets.

| Owner entry point                       | Dependency               | Files managed by the dependency                                                            |
| --------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------ |
| `enable_autostart`, `disable_autostart` | `tauri-plugin-autostart` | Platform login registration (LaunchAgents, Linux autostart entries, Windows registration). |
| `install_update`                        | `tauri-plugin-updater`   | Download staging, archive extraction, bundle replacement and the platform installer.       |

The application serializes its macOS launch-agent amendment to memory and
publishes it through `write_private_atomic`. The plugin's registration and
installation internals own their filesystem policies.

Clippy rejects raw writers, publication primitives and delegated plugin writer
calls outside `local_store`. Compile-fail probes enumerate the configured
methods and verify diagnostics at each call site. The probe example requires
the test-only `local-file-guard-probe` feature; its expected result is Clippy
failure, checked by `local_file_creation_clippy_contract`.
