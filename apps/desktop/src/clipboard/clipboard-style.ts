import { panic } from "better-result";

import { isClipboardGroupColor } from "./clipboard-types";
import type { ClipboardGroupColor } from "./clipboard-types";

const groupColor = (value: string): ClipboardGroupColor =>
  isClipboardGroupColor(value)
    ? value
    : panic(`Invalid clipboard group color: ${value}`);

/** Gray and the main step of the sky palette (`--sky-*-main`). A group stores
 * its colour as a hex, so they are written out. */
export const CLIPBOARD_GROUP_COLOR_PRESETS = [
  groupColor("#a3a3a3"),
  groupColor("#59a1d4"),
  groupColor("#d7a03d"),
  groupColor("#614092"),
  groupColor("#d87495"),
  groupColor("#34589d"),
  groupColor("#0f938a"),
  groupColor("#b85e31"),
  groupColor("#9284d6"),
] as const satisfies readonly ClipboardGroupColor[];

export const DEFAULT_CLIPBOARD_GROUP_COLOR = CLIPBOARD_GROUP_COLOR_PRESETS[0];
