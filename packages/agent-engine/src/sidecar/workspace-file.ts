import { panic, Result } from "better-result";
import { dlopen, FFIType } from "bun:ffi";
import { lstatSync } from "node:fs";
import {
  constants,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";

/**
 * Reading and writing files in a run's folder, from this process, which runs
 * outside the agent's sandbox while the agent can write in that folder. A
 * link it planted on the way, even one swapped in after a check, or a pipe
 * swapped in for the file, must not make this process read or write
 * something else, or wait. The one owner of every open in a run's folder:
 * each goes through `openInWorkspace`, which refuses a link at any segment
 * at the moment of the open itself.
 */

/** Why a file in the run's folder was not read. */
export type WorkspaceFileRefusal =
  "link" | "not_a_file" | "too_large" | "unreadable";

export type WorkspaceFileRead =
  | { type: "read"; bytes: Uint8Array }
  | { type: "refused"; reason: WorkspaceFileRefusal };

const refused = (reason: WorkspaceFileRefusal): WorkspaceFileRead => ({
  type: "refused",
  reason,
});

/** A flag the platform has, or none: Windows defines none of these. */
const platformFlag = (
  name: "O_CREAT" | "O_DIRECTORY" | "O_EXCL" | "O_NOFOLLOW" | "O_NONBLOCK",
) => (name in constants ? constants[name] : 0);

/**
 * Read-only is the zero flag, so this is read-only. Non-blocking too: a pipe
 * swapped in for the file would otherwise hold the read open for as long as
 * no one writes to it. Distinct bits, so their sum is their union.
 */
const READ_FLAGS = platformFlag("O_NONBLOCK");

/** `READ_FLAGS`, not following a link at the last segment. */
export const NO_FOLLOW_READ_FLAGS = READ_FLAGS + platformFlag("O_NOFOLLOW");

/** A new file only: whatever is already there, a link included, refuses. */
const CREATE_FLAGS =
  constants.O_WRONLY + platformFlag("O_CREAT") + platformFlag("O_EXCL");

/** A folder made in a run's folder is the member's alone. */
const FOLDER_MODE = 0o700;

const FOLDER_FLAGS = platformFlag("O_DIRECTORY") + platformFlag("O_NOFOLLOW");

/**
 * macOS: the open fails with ELOOP when any segment of the path is a link,
 * the last one included (`O_NOFOLLOW_ANY` in `sys/fcntl.h`), checked by the
 * kernel during the open, so no swap between a check and the open can
 * redirect it. The kernel answers EINVAL when `O_NOFOLLOW` is set with it.
 */
const DARWIN_NOFOLLOW_ANY = 0x20_00_00_00;

/** What an open in a run's folder is for. */
type WorkspaceOpen = "create" | "read";

const OPEN_FLAGS = {
  create: CREATE_FLAGS,
  read: READ_FLAGS,
} as const satisfies Record<WorkspaceOpen, number>;

/**
 * How an open in a run's folder refuses a link on the way, per platform.
 * `no_follow_any` (macOS) and `folder_walk` (Linux) refuse it at the open
 * itself. `checked_first` (every other platform, Windows among them) has
 * no such means: the folders on the way are checked just before the open,
 * so a link swapped in between the check and the open is not refused.
 */
type LinkGuard = "checked_first" | "folder_walk" | "no_follow_any";

export const linkGuardOf = (platform: NodeJS.Platform): LinkGuard => {
  if (platform === "darwin") {
    return "no_follow_any";
  }
  return platform === "linux" ? "folder_walk" : "checked_first";
};

/**
 * The flags of an open in a run's folder: `purpose`'s, plus the one that
 * refuses a link. `O_NOFOLLOW` covers the last segment only; macOS takes
 * its no-link-at-any-segment flag alone, never both.
 */
export const workspaceOpenFlags = (
  purpose: WorkspaceOpen,
  guard: LinkGuard,
): number =>
  OPEN_FLAGS[purpose] +
  (guard === "no_follow_any"
    ? DARWIN_NOFOLLOW_ANY
    : platformFlag("O_NOFOLLOW"));

/** Why an open in a run's folder was refused. */
type WorkspaceOpenRefusal = "exists" | "link" | "missing" | "unreadable";

const CODE_REFUSALS: Readonly<Record<string, WorkspaceOpenRefusal>> = {
  EEXIST: "exists",
  ELOOP: "link",
  ENOENT: "missing",
};

const openRefusal = (cause: unknown): WorkspaceOpenRefusal => {
  const code =
    cause instanceof Error && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : "";
  return Object.hasOwn(CODE_REFUSALS, code)
    ? (CODE_REFUSALS[code] ?? "unreadable")
    : "unreadable";
};

type Opened = Result<FileHandle, { reason: WorkspaceOpenRefusal }>;

const tryOpen = async (
  target: string,
  flags: number,
  mode?: number,
): Promise<Opened> =>
  await Result.tryPromise({
    try: async () => await open(target, flags, mode),
    catch: (cause) => ({ reason: openRefusal(cause) }),
  });

/** The segments of a `/`-separated path inside a folder; `null` when it would leave it. */
const segmentsOf = (relativePath: string): string[] | null => {
  const segments = relativePath.split("/");
  return segments.every(
    (segment) => segment !== "" && segment !== "." && segment !== "..",
  )
    ? segments
    : null;
};

type ResolvedRootOptions = {
  guard?: LinkGuard;
  resolve?: (folder: string) => Promise<string>;
};

/**
 * The run's folder without links, as this process reaches it. Some Windows
 * drives (network and substituted ones) cannot say; the folder is then taken
 * as named, which `checked_first` can work with and the other guards cannot.
 */
export const resolvedRoot = async (
  folder: string,
  {
    guard = linkGuardOf(process.platform),
    resolve = realpath,
  }: ResolvedRootOptions = {},
) => {
  const resolved = await Result.tryPromise({
    try: async () => await resolve(folder),
    catch: () => ({ reason: "unreadable" as const }),
  });
  return Result.isError(resolved) && guard === "checked_first"
    ? Result.ok(path.resolve(folder))
    : resolved;
};

/** A path to `name` inside the folder `folder` holds open (Linux). */
const procPath = (folder: FileHandle, name: string) =>
  `/proc/self/fd/${String(folder.fd)}/${name}`;

/** A refusal at `target` named `link` when a link stands there. */
const linkOrSame = async (target: string, refusal: Opened): Promise<Opened> => {
  const entry = await Result.tryPromise(async () => await lstat(target));
  return Result.isOk(entry) && entry.value.isSymbolicLink()
    ? Result.err({ reason: "link" })
    : refusal;
};

/**
 * Linux: walks from the run's folder one segment at a time, each folder
 * opened without following a link and the next reached through the open
 * one, so a folder swapped for a link after it was opened is never
 * followed. Answers the open parent folder of the last segment.
 */
const openParentLinux = async (
  root: string,
  parents: readonly string[],
): Promise<Opened> => {
  let folder = await tryOpen(root, FOLDER_FLAGS);
  for (const segment of parents) {
    if (Result.isError(folder)) {
      return folder;
    }
    const current = folder.value;
    // await-in-loop: each folder is reached through the one before it.
    const next = await tryOpen(procPath(current, segment), FOLDER_FLAGS);
    // Linux answers a link opened as a folder without following it with
    // ENOTDIR, not ELOOP: look at what stands there to name it.
    const named =
      Result.isError(next) && next.error.reason === "unreadable"
        ? await linkOrSame(procPath(current, segment), next)
        : next;
    await current.close();
    folder = named;
  }
  return folder;
};

/** Each folder below `root` on the way to the file is a plain folder. */
const parentsAreFolders = (
  root: string,
  parents: readonly string[],
): WorkspaceOpenRefusal | null => {
  let current = root;
  for (const segment of parents) {
    current = path.join(current, segment);
    const folder = current;
    const entry = Result.try(() =>
      lstatSync(folder, { throwIfNoEntry: false }),
    );
    if (Result.isError(entry) || entry.value === undefined) {
      return "missing";
    }
    if (entry.value.isSymbolicLink()) {
      return "link";
    }
    if (!entry.value.isDirectory()) {
      return "unreadable";
    }
  }
  return null;
};

/**
 * Opens `relativePath` (`/`-separated) inside the run's folder, refusing a
 * link at any segment below it as `linkGuardOf` names for this platform.
 * The run's folder itself is resolved once first, so links above it (a
 * system temp folder reached through one, say) do not count. `create`
 * makes a new file and never replaces one.
 */
export const openInWorkspace = async (
  workspaceDir: string,
  relativePath: string,
  purpose: WorkspaceOpen,
  mode?: number,
): Promise<Opened> => {
  const segments = segmentsOf(relativePath);
  const root = await resolvedRoot(workspaceDir);
  if (segments === null || Result.isError(root)) {
    return Result.err({ reason: "unreadable" });
  }
  const guard = linkGuardOf(process.platform);
  const flags = workspaceOpenFlags(purpose, guard);
  const parents = segments.slice(0, -1);
  switch (guard) {
    case "no_follow_any": {
      return await tryOpen(
        path.join(root.value, segments.join(path.sep)),
        flags,
        mode,
      );
    }
    case "folder_walk": {
      const parent = await openParentLinux(root.value, parents);
      if (Result.isError(parent)) {
        return parent;
      }
      try {
        return await tryOpen(
          procPath(parent.value, segments.at(-1) ?? ""),
          flags,
          mode,
        );
      } finally {
        await parent.value.close();
      }
    }
    case "checked_first": {
      const unsafe = parentsAreFolders(root.value, parents);
      return unsafe === null
        ? await tryOpen(
            path.join(root.value, segments.join(path.sep)),
            flags,
            mode,
          )
        : Result.err({ reason: unsafe });
    }
    default:
      guard satisfies never;
      return panic("Unhandled link guard");
  }
};

/** Opens a folder below the resolved run's folder, refusing every link. */
const openFolder = async (
  root: string,
  segments: readonly string[],
  guard: Exclude<LinkGuard, "checked_first">,
): Promise<Opened> =>
  guard === "folder_walk"
    ? await openParentLinux(root, segments)
    : await tryOpen(
        path.join(root, segments.join(path.sep)),
        platformFlag("O_DIRECTORY") + DARWIN_NOFOLLOW_ANY,
      );

type Placed = Result<void, { reason: WorkspaceOpenRefusal }>;

type MakeFolderOptions = {
  root: string;
  parents: readonly string[];
  name: string;
  guard: LinkGuard;
};

/** Makes a folder; `null` when it was made or something already stands there. */
const tryMakeFolder = async (
  target: string,
): Promise<WorkspaceOpenRefusal | null> => {
  const made = await Result.tryPromise({
    try: async () => {
      await mkdir(target, { mode: FOLDER_MODE });
    },
    catch: openRefusal,
  });
  return Result.isError(made) && made.error !== "exists" ? made.error : null;
};

type FolderRefusal = {
  /** Why none could be made; `null` when that did not fail. */
  notMade: WorkspaceOpenRefusal | null;
  /** What is wrong with what stands there. */
  found: WorkspaceOpenRefusal;
};

/** Nothing stands there because none could be made: that is the reason. */
const folderRefused = ({ found, notMade }: FolderRefusal): Placed =>
  Result.err({
    reason: found === "missing" && notMade !== null ? notMade : found,
  });

/** Makes one folder where none is, then answers whether one stands there. */
const makeFolder = async ({
  guard,
  name,
  parents,
  root,
}: MakeFolderOptions): Promise<Placed> => {
  const segments = [...parents, name];
  if (guard === "checked_first") {
    const unsafe = parentsAreFolders(root, parents);
    if (unsafe !== null) {
      return Result.err({ reason: unsafe });
    }
    const notMade = await tryMakeFolder(
      path.join(root, segments.join(path.sep)),
    );
    const found = parentsAreFolders(root, segments);
    return found === null
      ? Result.ok(undefined)
      : folderRefused({ found, notMade });
  }
  const parent = await openFolder(root, parents, guard);
  if (Result.isError(parent)) {
    return parent;
  }
  let notMade: WorkspaceOpenRefusal | null;
  try {
    if (guard === "no_follow_any") {
      // The call says only that it failed, also where a folder already stands.
      notMade =
        darwinCalls()?.makeFolder(parent.value.fd, name) === true
          ? null
          : "unreadable";
    } else {
      notMade = await tryMakeFolder(procPath(parent.value, name));
    }
  } finally {
    await parent.value.close();
  }
  const made = await openFolder(root, segments, guard);
  if (Result.isError(made)) {
    return folderRefused({ found: made.error.reason, notMade });
  }
  await made.value.close();
  return Result.ok(undefined);
};

/**
 * Creates the folder `relativePath` (`/`-separated) in the run's folder, with
 * the folders on the way; those already there count only when they are plain
 * folders. Each is made in its parent as `openInWorkspace` reaches it, so
 * none is made through a link.
 */
export const createWorkspaceFolder = async (
  workspaceDir: string,
  relativePath: string,
): Promise<Placed> => {
  const segments = segmentsOf(relativePath);
  const root = await resolvedRoot(workspaceDir);
  if (segments === null || Result.isError(root)) {
    return Result.err({ reason: "unreadable" });
  }
  const guard = linkGuardOf(process.platform);
  for (const [index, name] of segments.entries()) {
    const parents = segments.slice(0, index);
    // await-in-loop: each folder is made in the one before it.
    const made = await makeFolder({ guard, name, parents, root: root.value });
    if (Result.isError(made)) {
      return made;
    }
  }
  return Result.ok(undefined);
};

/** A file's identity: the same device and inode is the same file. */
type WorkspaceFileIdentity = { dev: bigint; ino: bigint };

/** What became of a file asked to be removed from the run's folder. */
export type WorkspaceRemoval =
  /** It is gone. */
  | "removed"
  /** Another file stands at its place now; that one is left alone. */
  | "replaced"
  /** Its place could not be reached without a link, or the removal failed. */
  | "unreachable";

const removalOf = (
  removed: Result<WorkspaceRemoval, unknown>,
): WorkspaceRemoval => (Result.isOk(removed) ? removed.value : "unreachable");

/** `AT_FDCWD` and `AT_SYMLINK_NOFOLLOW_ANY` in macOS's `sys/fcntl.h`. */
const DARWIN_AT_FDCWD = -2;
const DARWIN_AT_SYMLINK_NOFOLLOW_ANY = 0x08_00;
/**
 * `RENAME_EXCL` and `RENAME_NOFOLLOW_ANY` in macOS's `sys/stdio.h`. The second
 * exists from macOS 12, below the 13 this process itself needs; a kernel
 * without it refuses the call (`EINVAL`), so a link is never followed.
 */
const DARWIN_RENAME_EXCL = 0x04;
const DARWIN_RENAME_NOFOLLOW_ANY = 0x10;

type DarwinCalls = {
  /** `unlinkat(2)`, failing when any segment of the path is a link. */
  unlink: (target: string) => boolean;
  /** `mkdirat(2)` in the folder a descriptor holds open. */
  makeFolder: (parentFd: number, name: string) => boolean;
  /**
   * `renameatx_np(2)`, failing when any segment of either path is a link,
   * and with `exclusive` also when something is at `to`.
   */
  move: (from: string, to: string, exclusive: boolean) => boolean;
};

const loadDarwinCalls = (): DarwinCalls | null => {
  const opened = Result.try(() =>
    dlopen("/usr/lib/libSystem.B.dylib", {
      mkdirat: {
        args: [FFIType.i32, FFIType.ptr, FFIType.u16],
        returns: FFIType.i32,
      },
      renameatx_np: {
        args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      unlinkat: {
        args: [FFIType.i32, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
    }),
  );
  if (Result.isError(opened)) {
    return null;
  }
  const { mkdirat, renameatx_np, unlinkat } = opened.value.symbols;
  const isPath = (value: string) => !value.includes("\0");
  const cString = (value: string) => Buffer.from(`${value}\0`);
  return {
    makeFolder: (parentFd, name) =>
      isPath(name) && mkdirat(parentFd, cString(name), FOLDER_MODE) === 0,
    move: (from, to, exclusive) =>
      isPath(from) &&
      isPath(to) &&
      renameatx_np(
        DARWIN_AT_FDCWD,
        cString(from),
        DARWIN_AT_FDCWD,
        cString(to),
        DARWIN_RENAME_NOFOLLOW_ANY + (exclusive ? DARWIN_RENAME_EXCL : 0),
      ) === 0,
    unlink: (target) =>
      isPath(target) &&
      unlinkat(
        DARWIN_AT_FDCWD,
        cString(target),
        DARWIN_AT_SYMLINK_NOFOLLOW_ANY,
      ) === 0,
  };
};

/**
 * The macOS calls whose refusal of links the kernel checks during the call
 * itself; `null` when they cannot be loaded, and then nothing is changed.
 */
const darwinCalls = (() => {
  const loaded: { calls?: DarwinCalls | null } = {};
  return () => {
    if (loaded.calls === undefined) {
      loaded.calls = loadDarwinCalls();
    }
    return loaded.calls;
  };
})();

/** What stands where a file could not be put. */
const refusalAt = async (
  workspaceDir: string,
  relativePath: string,
): Promise<WorkspaceOpenRefusal> => {
  const there = await openInWorkspace(workspaceDir, relativePath, "read");
  if (Result.isError(there)) {
    return there.error.reason;
  }
  await there.value.close();
  return "exists";
};

/**
 * Moves the finished file `staged`, which lies outside the run's folder on
 * the same disk, to `relativePath` (`/`-separated) in it. It replaces nothing
 * and follows no link at any segment, as `linkGuardOf` names for this
 * platform: macOS and Linux refuse at the move itself; elsewhere
 * (`checked_first`) the move follows the check.
 */
export const moveIntoWorkspace = async (
  staged: string,
  workspaceDir: string,
  relativePath: string,
): Promise<Placed> => {
  const segments = segmentsOf(relativePath);
  const root = await resolvedRoot(workspaceDir);
  const from = await resolvedRoot(staged);
  if (segments === null || Result.isError(root) || Result.isError(from)) {
    return Result.err({ reason: "unreadable" });
  }
  const guard = linkGuardOf(process.platform);
  const target = path.join(root.value, segments.join(path.sep));
  const parents = segments.slice(0, -1);
  const moved = (result: Result<void, unknown>): Placed =>
    result.mapError((cause) => ({ reason: openRefusal(cause) }));
  switch (guard) {
    case "no_follow_any": {
      if (darwinCalls()?.move(from.value, target, true) === true) {
        return Result.ok(undefined);
      }
      const reason = await refusalAt(workspaceDir, relativePath);
      // A disk that cannot move exclusively (some network and USB ones):
      // nothing is there, and links are refused by the call all the same.
      return reason === "missing" &&
        darwinCalls()?.move(from.value, target, false) === true
        ? Result.ok(undefined)
        : Result.err({ reason });
    }
    case "folder_walk": {
      const parent = await openParentLinux(root.value, parents);
      if (Result.isError(parent)) {
        return parent;
      }
      try {
        // A second name, then the first removed: a link replaces nothing.
        return moved(
          await Result.tryPromise({
            try: async () => {
              await link(
                from.value,
                procPath(parent.value, segments.at(-1) ?? ""),
              );
              await unlink(from.value);
            },
            catch: (cause) => cause,
          }),
        );
      } finally {
        await parent.value.close();
      }
    }
    case "checked_first": {
      const unsafe = parentsAreFolders(root.value, parents);
      if (unsafe !== null) {
        return Result.err({ reason: unsafe });
      }
      const there = Result.try(() =>
        lstatSync(target, { throwIfNoEntry: false }),
      );
      if (Result.isError(there) || there.value !== undefined) {
        return Result.err({ reason: "exists" });
      }
      return moved(
        await Result.tryPromise({
          try: async () => {
            await rename(from.value, target);
          },
          catch: (cause) => cause,
        }),
      );
    }
    default:
      guard satisfies never;
      return panic("Unhandled link guard");
  }
};

/**
 * Removes the file at `target` below the resolved run's folder, once it was
 * judged the file to remove: on macOS refusing a link at any segment during
 * the removal itself, elsewhere (`checked_first`) right after the check.
 */
const unlinkJudged = async (
  target: string,
  guard: "checked_first" | "no_follow_any",
): Promise<WorkspaceRemoval> => {
  switch (guard) {
    case "no_follow_any": {
      return darwinCalls()?.unlink(target) === true ? "removed" : "unreachable";
    }
    case "checked_first": {
      await unlink(target);
      return "removed";
    }
    default:
      guard satisfies never;
      return panic("Unhandled link guard");
  }
};

/**
 * Removes the file at `relativePath` only while it is still the file
 * `identity` names, reached the way `openInWorkspace` reaches it. On Linux
 * the removal goes through the open parent folder; on macOS the check opens
 * the path refusing every link and the removal refuses every link again;
 * elsewhere (`checked_first`) the removal follows the check.
 */
export const removeWorkspaceFile = async (
  workspaceDir: string,
  relativePath: string,
  identity: WorkspaceFileIdentity,
): Promise<WorkspaceRemoval> => {
  const segments = segmentsOf(relativePath);
  const root = await resolvedRoot(workspaceDir);
  if (segments === null || Result.isError(root)) {
    return "unreachable";
  }
  const same = (stat: WorkspaceFileIdentity) =>
    stat.dev === identity.dev && stat.ino === identity.ino;
  const guard = linkGuardOf(process.platform);
  if (guard === "folder_walk") {
    const parent = await openParentLinux(root.value, segments.slice(0, -1));
    if (Result.isError(parent)) {
      return "unreachable";
    }
    try {
      const target = procPath(parent.value, segments.at(-1) ?? "");
      return removalOf(
        await Result.tryPromise(async (): Promise<WorkspaceRemoval> => {
          const stat = await lstat(target, { bigint: true });
          if (!stat.isFile() || !same(stat)) {
            return "replaced";
          }
          await unlink(target);
          return "removed";
        }),
      );
    } finally {
      await parent.value.close();
    }
  }
  const checked = await openInWorkspace(workspaceDir, relativePath, "read");
  if (Result.isError(checked)) {
    return "unreachable";
  }
  return removalOf(
    await Result.tryPromise(async (): Promise<WorkspaceRemoval> => {
      try {
        const stat = await checked.value.stat({ bigint: true });
        if (!stat.isFile() || !same(stat)) {
          return "replaced";
        }
      } finally {
        await checked.value.close();
      }
      return await unlinkJudged(
        path.join(root.value, segments.join(path.sep)),
        guard,
      );
    }),
  );
};

/**
 * The bytes of the regular file at `relativePath` (`/`-separated), at most
 * `maxBytes`. No link on the way is followed, and what was opened is what
 * gets judged and read, so a file swapped after a check is refused too.
 */
export const readWorkspaceFile = async (
  workspaceDir: string,
  relativePath: string,
  maxBytes: number,
): Promise<WorkspaceFileRead> => {
  const opened = await openInWorkspace(workspaceDir, relativePath, "read");
  if (Result.isError(opened)) {
    return refused(opened.error.reason === "link" ? "link" : "unreadable");
  }
  const handle = opened.value;
  // A descriptor that does not close leaves the read in doubt: refused.
  const read = await Result.tryPromise(async (): Promise<WorkspaceFileRead> => {
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return refused("not_a_file");
      }
      if (stat.size > maxBytes) {
        return refused("too_large");
      }
      const bytes = await handle.readFile();
      return bytes.byteLength > maxBytes
        ? refused("too_large")
        : { type: "read", bytes };
    } finally {
      await handle.close();
    }
  });
  return Result.isOk(read) ? read.value : refused("unreadable");
};
