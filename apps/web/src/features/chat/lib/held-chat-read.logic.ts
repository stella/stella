import { panic } from "better-result";
import { shallow } from "zustand/shallow";

/** What a surface's reads say about one fact of its chat. */
export type ChatRead<TValue, TView> =
  | { type: "settled"; value: TValue }
  /** Not known yet: the view of the read still missing. */
  | { type: "waiting"; view: TView }
  /** The chat is missing, or no longer the reader's to see. */
  | { type: "gone" };

export type HeldChatRead<TValue> = { key: string; value: TValue };

type NextHeldChatReadOptions<TValue> = {
  held: HeldChatRead<TValue> | null;
  key: string;
  read: ChatRead<TValue, unknown>;
};

/**
 * What stays held after `read`: the value it settles, or while it waits the
 * one already held for the same key. Answers with `held` itself when nothing
 * changed. Values are compared shallowly, so an object value's fields must be
 * primitives or a query's own data.
 */
export const nextHeldChatRead = <TValue>({
  held,
  key,
  read,
}: NextHeldChatReadOptions<TValue>): HeldChatRead<TValue> | null => {
  const current = held?.key === key ? held : null;
  switch (read.type) {
    case "settled":
      return current !== null && shallow(current.value, read.value)
        ? current
        : { key, value: read.value };
    case "waiting":
      return current;
    case "gone":
      return null;
    default:
      read satisfies never;
      return panic("Unhandled chat read");
  }
};
