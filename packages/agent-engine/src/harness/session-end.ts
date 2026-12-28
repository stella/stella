import { Result, TaggedError } from "better-result";
import { dlopen, FFIType } from "bun:ffi";
import * as v from "valibot";

import {
  goneWithin,
  inSession,
  ownSession,
  processIdOf,
  sessionMembers,
  signal,
} from "./process-session";

/** Longer than any grace a holder asks for, so a wait always ends. */
const GraceSecondsSchema = v.pipe(
  v.string(),
  v.digits(),
  v.toNumber(),
  v.minValue(1),
  v.maxValue(60),
);

/** Refused: nothing was signalled. */
export class SessionEndError extends TaggedError("SessionEndError")<{
  reason: "usage" | "not_ours";
  message: string;
}> {}

/**
 * A group of its own, so the watcher's SIGKILL to the CLI's group does not
 * end the ender before it is done. Still in the session.
 */
const leaveGroup = () => {
  Result.try(() => {
    const library = dlopen(
      process.platform === "linux" ? "libc.so.6" : "/usr/lib/libSystem.B.dylib",
      {
        setpgid: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      },
    );
    library.symbols.setpgid(0, 0);
    library.close();
    // Without it the ender has until the watcher's SIGKILL, which is what the
    // session had before there was an ender.
  }).unwrapOr(undefined);
};

type EndSessionOptions = {
  /** The pid of the CLI the holder started as the leader of the session. */
  leader: string | undefined;
  /** Whole seconds, as the watcher passes them. */
  graceSeconds: string | undefined;
};

/**
 * End what an agent left in its session outside the CLI's own group, whose
 * holder went away: SIGTERM, then SIGKILL to what is left after the grace.
 * The group itself is the watcher's (`process-tree.ts`), which starts this.
 *
 * It ends only the session it is in itself, and only when that session's id
 * is the CLI's pid: the CLI made the session, so it is not the holder's, the
 * desktop's or the login's. While this process is in it the kernel gives its
 * id to no other process or session, so the CLI's pid cannot have been
 * reused, though the CLI is gone.
 */
export const endSession = async ({
  leader,
  graceSeconds,
}: EndSessionOptions): Promise<Result<void, SessionEndError>> => {
  const sessionId = processIdOf(leader);
  const grace = v.safeParse(GraceSecondsSchema, graceSeconds);
  if (sessionId === null || !grace.success) {
    return Result.err(
      new SessionEndError({
        reason: "usage",
        message: "A session's id and a grace in seconds are needed.",
      }),
    );
  }
  if (ownSession() !== sessionId) {
    return Result.err(
      new SessionEndError({
        reason: "not_ours",
        message: "The session is not the one this process was started in.",
      }),
    );
  }
  const graceMs = grace.output * 1000;
  leaveGroup();
  /** Everyone else in it; `null` when they could not be listed this time. */
  const others = async () => {
    const listing = await sessionMembers(sessionId);
    return listing.type === "listed"
      ? listing.members.filter(({ pid }) => pid !== process.pid)
      : null;
  };
  /**
   * Signal whoever is outside the CLI's group. Whether anyone may be left, in
   * the group too: a process can leave it for a group of its own at any time
   * and would then be out of the watcher's reach.
   */
  const signalOthers = async (sent: NodeJS.Signals) => {
    const members = await others();
    for (const { pid, group } of members ?? []) {
      // Checked again right before: the listed process may have exited and
      // left its pid to one outside the session.
      if (group !== sessionId && inSession(pid, sessionId)) {
        signal(pid, sent);
      }
    }
    return members === null || members.length > 0;
  };
  await signalOthers("SIGTERM");
  if (
    !(await goneWithin(async () => (await others())?.length !== 0, graceMs))
  ) {
    // Repeated until none is left: one may fork between listing and signal.
    await goneWithin(async () => await signalOthers("SIGKILL"), graceMs);
  }
  return Result.ok();
};
