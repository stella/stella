import { panic, Result } from "better-result";

import { isSelectionMovedError, isUnansweredError } from "@/lib/outlook-error";
import type { SelectedItem, SelectedMessage } from "@/outlook";
import type { MailSnapshot } from "@/types";

/**
 * What the pane learned when an action met Outlook.
 * - `same`: the message shown is selected; the action goes ahead.
 * - `edited`, `other`: see `SelectedMessage`; nothing was done.
 * - `unreadable`: Outlook gave no answer; nothing was done.
 */
export type SelectionReport = SelectedMessage["type"] | "unreadable";

export type MessageActionResult<T> =
  | { type: "done"; value: T }
  /** The same action is still running for this message. */
  | { type: "busy" }
  /** Nothing was done. `stale`: the pane shows another message by now, which
   *  this press had nothing to do with. */
  | { reason: Exclude<SelectionReport, "same"> | "stale"; type: "refused" };

type RunOptions<T> = {
  /** Works on the item it is given. Rejecting with `selection-moved` or
   *  `unanswered` means that it wrote nothing. */
  action: (selected: SelectedItem) => Promise<T>;
  compare: (snapshot: MailSnapshot) => Promise<SelectedMessage>;
  /** Whether the pane still shows the message of the press. */
  isShown: (snapshot: MailSnapshot) => boolean;
  /** Names the action; two presses on one name run it once. */
  name: string;
  report: (selection: SelectionReport) => void;
  snapshot: MailSnapshot;
};

/**
 * The one way to act on the message in the pane. Between Outlook's switch to
 * another message and the pane showing it, a press belongs to neither: an
 * action runs only on the item that was compared with the message shown.
 * Its name is taken before the comparison and given back when it has ended.
 */
export const createMessageActions = () => {
  const running = new Set<string>();

  const act = async <T>({
    action,
    compare,
    isShown,
    report,
    snapshot,
  }: Omit<RunOptions<T>, "name">): Promise<MessageActionResult<T>> => {
    const refuse = (
      reason: Exclude<SelectionReport, "same">,
    ): MessageActionResult<T> => {
      if (!isShown(snapshot)) {
        return { reason: "stale", type: "refused" };
      }
      report(reason);
      return { reason, type: "refused" };
    };

    const compared = await Result.tryPromise(
      async () => await compare(snapshot),
    );
    if (Result.isError(compared)) {
      return refuse("unreadable");
    }
    const selection = compared.value;
    switch (selection.type) {
      case "edited":
      case "other":
        return refuse(selection.type);
      case "same":
        break;
      default:
        selection satisfies never;
        return panic("Unknown selected message");
    }
    if (!isShown(snapshot)) {
      return { reason: "stale", type: "refused" };
    }
    report("same");

    const acted = await Result.tryPromise({
      catch: (cause) => cause,
      try: async () => await action(selection.selected),
    });
    if (Result.isOk(acted)) {
      return { type: "done", value: acted.value };
    }
    if (isSelectionMovedError(acted.error)) {
      return refuse("other");
    }
    if (isUnansweredError(acted.error)) {
      return refuse("unreadable");
    }
    throw acted.error;
  };

  return {
    run: async <T>({
      name,
      ...options
    }: RunOptions<T>): Promise<MessageActionResult<T>> => {
      const key = `${options.snapshot.itemInstanceKey}:${name}`;
      if (running.has(key)) {
        return { type: "busy" };
      }
      running.add(key);
      try {
        return await act(options);
      } finally {
        running.delete(key);
      }
    },
  };
};

/** `run` for the message in view, as the pane's sections get it. */
export type RunOnMessage = <T>(
  name: string,
  action: (selected: SelectedItem) => Promise<T>,
) => Promise<MessageActionResult<T>>;
