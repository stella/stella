import { Result } from "better-result";
import { dlopen, FFIType } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import * as v from "valibot";

/** The processes of a session on macOS and Linux: listing, asking, signalling. */

/** The first wait between checks of an ending tree; it doubles up to the cap. */
const GONE_POLL_MS = 20;
const GONE_POLL_MAX_MS = 250;
/** How long one `ps` listing of the system's processes may take. */
const PS_BUDGET_MS = 2000;

/** Waits until `alive` says no, or `ms` passes; true when it said no. */
export const goneWithin = async (
  alive: () => boolean | Promise<boolean>,
  ms: number,
) => {
  const deadline = performance.now() + ms;
  let pause = GONE_POLL_MS;
  while (await alive()) {
    const left = deadline - performance.now();
    if (left <= 0) {
      return false;
    }
    await Bun.sleep(Math.min(pause, left));
    pause = Math.min(pause * 2, GONE_POLL_MAX_MS);
  }
  return true;
};

/**
 * Signal `target` (a pid, or a group as its negative). Ids at or below 1
 * would reach this process's own group (0) or every process the user owns
 * (-1), so only a spawned process's id is accepted. Whether the signal was
 * delivered; signal 0 delivers nothing and only asks whether `target` exists.
 */
export const signal = (target: number, sent: NodeJS.Signals | 0) => {
  if (!Number.isSafeInteger(target) || Math.abs(target) <= 1) {
    return false;
  }
  // A process that already exited is the outcome being asked for.
  return Result.isOk(Result.try(() => process.kill(target, sent)));
};

/** A live process of a session, with the process group it is in. */
type SessionMember = { pid: number; group: number };

/**
 * The live processes of a session, or that they could not be listed: then
 * only the CLI's group can be reached.
 */
type SessionListing =
  { type: "listed"; members: readonly SessionMember[] } | { type: "unlisted" };

const LINUX_STAT_FIELDS = { state: 0, group: 2, session: 3 } as const;

/** A whole decimal id, digits only: no sign, space or other spelling. */
const ProcessIdSchema = v.pipe(
  v.string(),
  v.digits(),
  v.toNumber(),
  v.safeInteger(),
  v.minValue(2),
);

/**
 * A process or group id as `/proc` or `ps` writes it, or `null` for text that
 * names none (`/proc/self`, a header) or one at or below 1, which no spawned
 * process has.
 */
export const processIdOf = (text: string | undefined): number | null => {
  const parsed = v.safeParse(ProcessIdSchema, text);
  return parsed.success ? parsed.output : null;
};

/**
 * The session and group of `pid` from `/proc`, or `null` once it exited (a
 * zombie included) or cannot be read.
 */
const linuxPlaceOf = (pid: number) => {
  const stat = Result.try(() =>
    readFileSync(`/proc/${String(pid)}/stat`, "latin1"),
  );
  if (Result.isError(stat)) {
    return null;
  }
  // `pid (comm) state ppid pgrp session …`; the name can hold spaces and `)`.
  const fields = stat.value.slice(stat.value.lastIndexOf(")") + 2).split(" ");
  const state = fields[LINUX_STAT_FIELDS.state];
  const group = processIdOf(fields[LINUX_STAT_FIELDS.group]);
  const session = processIdOf(fields[LINUX_STAT_FIELDS.session]);
  return state === "Z" || state === "X" || group === null || session === null
    ? null
    : { group, session };
};

const linuxSessionMembers = (sessionId: number): SessionListing => {
  const listed = Result.try(() => readdirSync("/proc"));
  if (Result.isError(listed)) {
    return { type: "unlisted" };
  }
  return {
    type: "listed",
    members: listed.value.flatMap((name) => {
      const pid = processIdOf(name);
      const place = pid === null ? null : linuxPlaceOf(pid);
      return pid !== null && place?.session === sessionId
        ? [{ pid, group: place.group }]
        : [];
    }),
  };
};

/** `getsid(2)`: macOS's `ps` does not show a process's session. */
const darwinGetsid = (() => {
  const loaded: { getsid?: ((pid: number) => number) | null } = {};
  return () => {
    if (loaded.getsid === undefined) {
      const opened = Result.try(() =>
        dlopen("/usr/lib/libSystem.B.dylib", {
          getsid: { args: [FFIType.i32], returns: FFIType.i32 },
        }),
      );
      loaded.getsid = Result.isOk(opened)
        ? (pid) => opened.value.symbols.getsid(pid)
        : null;
    }
    return loaded.getsid;
  };
})();

/**
 * The live (not yet exited) processes of `sessionId`, from `ps`. Without
 * `getsid` it falls back to the CLI's own group, whose id is the session's.
 */
const darwinSessionMembers = async (
  sessionId: number,
): Promise<SessionListing> => {
  const getsid = darwinGetsid();
  const listing = Result.try(() =>
    Bun.spawn(["/bin/ps", "-A", "-o", "pid=,pgid=,stat="], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
  if (Result.isError(listing)) {
    return { type: "unlisted" };
  }
  // A listing that stalls must not hold the ending past its deadline: past
  // its budget it is killed and counts as unlisted.
  const listed = await Promise.race([
    (async () => {
      const text = await new Response(listing.value.stdout).text();
      return (await listing.value.exited) === 0 ? text : null;
    })(),
    Bun.sleep(PS_BUDGET_MS).then(() => null),
  ]);
  if (listed === null) {
    listing.value.kill("SIGKILL");
    return { type: "unlisted" };
  }
  const text = listed;
  const members: SessionMember[] = [];
  for (const line of text.split("\n")) {
    const [pidText, groupText, state] = line.trim().split(/\s+/u);
    const pid = processIdOf(pidText);
    const group = processIdOf(groupText);
    if (
      pid !== null &&
      group !== null &&
      // The listing's own process, when the lister is in the session.
      pid !== listing.value.pid &&
      state !== undefined &&
      !state.startsWith("Z") &&
      (getsid === null ? group === sessionId : getsid(pid) === sessionId)
    ) {
      members.push({ pid, group });
    }
  }
  return { type: "listed", members };
};

/** The live processes of session `sessionId`. */
export const sessionMembers = async (
  sessionId: number,
): Promise<SessionListing> =>
  process.platform === "linux"
    ? linuxSessionMembers(sessionId)
    : await darwinSessionMembers(sessionId);

/** Whether `pid` is still a live process of session `sessionId`. */
export const inSession = (pid: number, sessionId: number) =>
  process.platform === "linux"
    ? linuxPlaceOf(pid)?.session === sessionId
    : (darwinGetsid()?.(pid) ?? sessionId) === sessionId;

/** The session this process is in, or `null` when the system does not say. */
export const ownSession = (): number | null =>
  process.platform === "linux"
    ? (linuxPlaceOf(process.pid)?.session ?? null)
    : (darwinGetsid()?.(process.pid) ?? null);
