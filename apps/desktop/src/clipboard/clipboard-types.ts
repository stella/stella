type ClipboardSourcePage = {
  host: string;
  origin: string;
  url: string;
};

export type ClipboardSourceApp = {
  identifier: string | null;
  name: string;
  page: ClipboardSourcePage | null;
  /** Key into the snapshot's `sourceAppVisuals`, resolved by the desktop core. */
  visualKey: string | null;
};

export type ClipboardSourceAppVisual = {
  color: string | null;
  iconDataUrl: string | null;
  key: string;
};

const MAX_CLIPBOARD_IMAGE_PREVIEW_DATA_URL_LENGTH = 1024 * 1024;

export const isClipboardImagePreviewDataUrl = (
  value: unknown,
): value is string =>
  typeof value === "string" &&
  value.length <= MAX_CLIPBOARD_IMAGE_PREVIEW_DATA_URL_LENGTH &&
  /^data:image\/png;base64,[A-Za-z\d+/]+={0,2}$/u.test(value);

export type ClipboardItem =
  | {
      copiedAt: string;
      /**
       * Present only on a long clip: the whole text's size in bytes.
       * `plainText` then holds a preview; the clip pastes whole, cannot be
       * edited, and leaves history a day after it was copied unless kept.
       */
      fullByteSize?: number;
      groupId: string | null;
      /** When the clip joined its group; groups list clips by it. */
      groupedAt: string | null;
      id: string;
      name: string | null;
      /** Present only on a dictation stella kept itself; a copy has none. */
      origin?: "dictation";
      plainText: string;
      sourceApp: ClipboardSourceApp | null;
      type: "text";
    }
  | {
      copiedAt: string;
      groupId: string | null;
      groupedAt: string | null;
      html: string;
      id: string;
      name: string | null;
      plainText: string;
      sourceApp: ClipboardSourceApp | null;
      type: "formattedText";
    }
  | {
      byteSize: number;
      copiedAt: string;
      groupId: string | null;
      groupedAt: string | null;
      height: number;
      id: string;
      /** The words in the picture, for search; absent until it was read. */
      imageText?: string;
      name: string | null;
      sourceApp: ClipboardSourceApp | null;
      type: "image";
      width: number;
    };

export type ClipboardCaptureStatus = "active" | "paused";

const CLIPBOARD_COPY_FORMATS = ["original", "plainText"] as const;

export type ClipboardCopyFormat = (typeof CLIPBOARD_COPY_FORMATS)[number];

export type ClipboardSourceAppExclusion = {
  identifier: string;
  name: string;
};

/** A group accent as lowercase `#rrggbb`, the shape the native side normalises to. */
export type ClipboardGroupColor = string & {
  readonly __brand: "ClipboardGroupColor";
};

export type ClipboardGroup = {
  color: ClipboardGroupColor;
  id: string;
  name: string;
};

type ClipboardPersistence =
  | { status: "initializing" }
  | { imageCleanup: "idle" | "pendingRetry"; status: "encrypted" }
  | { status: "memoryOnly" }
  | { status: "deletionOnly" };

/** Mirrors the native `ClipboardWelcomeStatus`. `waitsForSetup`: setup is
 *  open and shows what the clipboard does. */
export const CLIPBOARD_WELCOME_STATUSES = [
  "completed",
  "pending",
  "waitsForSetup",
] as const;

/** `initializing` until the first snapshot arrives. */
type ClipboardWelcomeStatus =
  (typeof CLIPBOARD_WELCOME_STATUSES)[number] | "initializing";

const isWelcomeStatus = (value: unknown) =>
  typeof value === "string" &&
  (CLIPBOARD_WELCOME_STATUSES as readonly string[]).includes(value);

export const CLIPBOARD_SCREEN_CAPTURES = ["hidden", "visible"] as const;

type ClipboardScreenCapture = (typeof CLIPBOARD_SCREEN_CAPTURES)[number];

const isClipboardScreenCapture = (
  value: unknown,
): value is ClipboardScreenCapture =>
  CLIPBOARD_SCREEN_CAPTURES.some((capture) => capture === value);

export const CLIPBOARD_RETENTIONS = ["week", "month", "year"] as const;

export type ClipboardRetention = (typeof CLIPBOARD_RETENTIONS)[number];

export const isClipboardRetention = (
  value: unknown,
): value is ClipboardRetention =>
  CLIPBOARD_RETENTIONS.some((retention) => retention === value);

/** Whether choosing `next` deletes clips `current` still keeps; the periods
 *  above run from the shortest to the longest. */
export const shortensClipboardRetention = (
  next: ClipboardRetention,
  current: ClipboardRetention,
) => CLIPBOARD_RETENTIONS.indexOf(next) < CLIPBOARD_RETENTIONS.indexOf(current);

/**
 * How history is kept and how its groups are named and ordered, never a clip
 * (`clipboard::ClipboardSettingsSnapshot`). The Settings window reads only
 * this; the settings commands answer every window with it.
 */
export type ClipboardSettingsSnapshot = {
  encryptedHistory?: boolean;
  revision: number;
  captureStatus: ClipboardCaptureStatus;
  groupLimit: number;
  groups: ClipboardGroup[];
  retention: ClipboardRetention;
  screenCapture: ClipboardScreenCapture;
  sourceAppExclusionLimit: number;
  sourceAppExclusions: ClipboardSourceAppExclusion[];
};

export type ClipboardSnapshot = ClipboardSettingsSnapshot & {
  items: ClipboardItem[];
  persistence: ClipboardPersistence;
  sourceAppVisuals: ClipboardSourceAppVisual[];
  welcomeStatus: ClipboardWelcomeStatus;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isClipboardSourcePage = (value: unknown): value is ClipboardSourcePage =>
  isRecord(value) &&
  typeof value["host"] === "string" &&
  typeof value["origin"] === "string" &&
  typeof value["url"] === "string";

const isClipboardSourceApp = (value: unknown): value is ClipboardSourceApp =>
  isRecord(value) &&
  (value["identifier"] === null || typeof value["identifier"] === "string") &&
  typeof value["name"] === "string" &&
  (value["page"] === null || isClipboardSourcePage(value["page"])) &&
  (value["visualKey"] === null || typeof value["visualKey"] === "string");

export const isClipboardSourceAppVisual = (
  value: unknown,
): value is ClipboardSourceAppVisual =>
  isRecord(value) &&
  (value["color"] === null ||
    (typeof value["color"] === "string" &&
      /^#[\da-f]{6}$/iu.test(value["color"]))) &&
  (value["iconDataUrl"] === null ||
    (typeof value["iconDataUrl"] === "string" &&
      value["iconDataUrl"].startsWith("data:image/png;base64,") &&
      value["iconDataUrl"].length <= 48 * 1024)) &&
  typeof value["key"] === "string";

const isClipboardSourceAppExclusion = (
  value: unknown,
): value is ClipboardSourceAppExclusion =>
  isRecord(value) &&
  typeof value["identifier"] === "string" &&
  value["identifier"].length > 0 &&
  value["identifier"].trim() === value["identifier"] &&
  typeof value["name"] === "string" &&
  value["name"].trim().length > 0;

export const isClipboardItem = (value: unknown): value is ClipboardItem => {
  if (
    !isRecord(value) ||
    typeof value["copiedAt"] !== "string" ||
    (value["groupId"] !== null && typeof value["groupId"] !== "string") ||
    (value["groupedAt"] !== null && typeof value["groupedAt"] !== "string") ||
    typeof value["id"] !== "string" ||
    (value["name"] !== null && typeof value["name"] !== "string") ||
    (value["sourceApp"] !== null && !isClipboardSourceApp(value["sourceApp"]))
  ) {
    return false;
  }

  switch (value["type"]) {
    case "text": {
      const fullByteSize = value["fullByteSize"];
      return (
        typeof value["plainText"] === "string" &&
        (value["origin"] === undefined || value["origin"] === "dictation") &&
        (fullByteSize === undefined ||
          (typeof fullByteSize === "number" &&
            Number.isSafeInteger(fullByteSize) &&
            fullByteSize > 0))
      );
    }
    case "formattedText":
      return (
        typeof value["plainText"] === "string" &&
        typeof value["html"] === "string"
      );
    case "image": {
      const byteSize = value["byteSize"];
      const height = value["height"];
      const width = value["width"];
      if (
        typeof byteSize !== "number" ||
        typeof height !== "number" ||
        typeof width !== "number" ||
        (value["imageText"] !== undefined &&
          typeof value["imageText"] !== "string")
      ) {
        return false;
      }
      return (
        Number.isSafeInteger(byteSize) &&
        byteSize > 0 &&
        Number.isSafeInteger(width) &&
        width > 0 &&
        Number.isSafeInteger(height) &&
        height > 0
      );
    }
    default:
      return false;
  }
};

export const isClipboardGroupColor = (
  value: unknown,
): value is ClipboardGroupColor =>
  typeof value === "string" && /^#[\da-f]{6}$/u.test(value);

export const isClipboardGroup = (value: unknown): value is ClipboardGroup =>
  isRecord(value) &&
  isClipboardGroupColor(value["color"]) &&
  typeof value["id"] === "string" &&
  typeof value["name"] === "string";

const isPersistence = (value: unknown): value is ClipboardPersistence => {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value["status"] === "initializing" ||
    (value["status"] === "encrypted" &&
      (value["imageCleanup"] === "idle" ||
        value["imageCleanup"] === "pendingRetry")) ||
    value["status"] === "memoryOnly" ||
    value["status"] === "deletionOnly"
  );
};

const CLIPBOARD_COPY_ERROR_KINDS = ["copy", "hide", "history"] as const;

export type ClipboardCopyErrorKind =
  (typeof CLIPBOARD_COPY_ERROR_KINDS)[number];

/** Rejection payload of `clipboard_copy_item`; `kind` names the failed step. */
export type ClipboardCopyError = {
  kind: ClipboardCopyErrorKind;
  message: string;
};

export const isClipboardCopyError = (
  value: unknown,
): value is ClipboardCopyError =>
  isRecord(value) &&
  CLIPBOARD_COPY_ERROR_KINDS.some((kind) => kind === value["kind"]) &&
  typeof value["message"] === "string";

/** The group ceiling both the timeline and the editor read from the native side. */
const isGroupLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type ClipboardEditorContext = {
  groupLimit: number;
  groups: ClipboardGroup[];
  item: ClipboardItem;
  sourceAppVisual: ClipboardSourceAppVisual | null;
};

const isClipboardRevision = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 0xff_ff_ff_ff;

export const isClipboardCaptureRevision = (
  value: unknown,
): value is { revision: number } =>
  isRecord(value) &&
  Object.keys(value).length === 1 &&
  isClipboardRevision(value["revision"]);

export type ClipboardCaptureUpdate = {
  revision: number;
  item: ClipboardItem;
  removedItemIds: string[];
  sourceAppVisuals: ClipboardSourceAppVisual[];
};

export const isClipboardCaptureUpdate = (
  value: unknown,
): value is ClipboardCaptureUpdate =>
  isRecord(value) &&
  isClipboardRevision(value["revision"]) &&
  isClipboardItem(value["item"]) &&
  Array.isArray(value["removedItemIds"]) &&
  value["removedItemIds"].every((id: unknown) => typeof id === "string") &&
  Array.isArray(value["sourceAppVisuals"]) &&
  value["sourceAppVisuals"].every(isClipboardSourceAppVisual);

// Native event names; `fixtures/clipboard-contract.json` binds them to the
// Rust constants.
export const CLIPBOARD_HISTORY_CHANGED_EVENT = "clipboard-history-changed";
export const CLIPBOARD_EDITOR_SESSION_EVENT = "clipboard-editor-session";
/** Asks the editor to close, so it can ask about unsaved changes first. */
export const CLIPBOARD_EDITOR_CLOSE_EVENT = "clipboard-editor-close-requested";
export const CLIPBOARD_WINDOW_SESSION_EVENT = "clipboard-window-session";

const CLIPBOARD_HIDE_REASONS = ["requested", "deactivated"] as const;

/** Why the native side hid the clipboard window: `deactivated` is an outside
 *  click, every other close is `requested`. */
export type ClipboardHideReason = (typeof CLIPBOARD_HIDE_REASONS)[number];

/** Native presentation of the clipboard window; it alone starts and ends a
 *  session, never page focus or blur. */
export type ClipboardWindowSession =
  { type: "opened" } | { type: "hidden"; reason: ClipboardHideReason };

const isClipboardHideReason = (value: unknown): value is ClipboardHideReason =>
  CLIPBOARD_HIDE_REASONS.some((reason) => reason === value);

export const isClipboardWindowSession = (
  value: unknown,
): value is ClipboardWindowSession =>
  isRecord(value) &&
  (value["type"] === "opened" ||
    (value["type"] === "hidden" && isClipboardHideReason(value["reason"])));

/** What the reused editor window shows: one clip per session, or nothing. */
export type ClipboardEditorSession =
  { type: "open"; session: number } | { type: "idle" };

export const isClipboardEditorSession = (
  value: unknown,
): value is ClipboardEditorSession =>
  isRecord(value) &&
  (value["type"] === "idle" ||
    (value["type"] === "open" && Number.isSafeInteger(value["session"])));

export const isClipboardEditorContext = (
  value: unknown,
): value is ClipboardEditorContext =>
  isRecord(value) &&
  isGroupLimit(value["groupLimit"]) &&
  Array.isArray(value["groups"]) &&
  value["groups"].every(isClipboardGroup) &&
  (value["sourceAppVisual"] === null ||
    isClipboardSourceAppVisual(value["sourceAppVisual"])) &&
  isClipboardItem(value["item"]);

export const isClipboardSettingsSnapshot = (
  value: unknown,
): value is ClipboardSettingsSnapshot => {
  if (!isRecord(value)) {
    return false;
  }
  const captureStatus = value["captureStatus"];
  const sourceAppExclusionLimit = value["sourceAppExclusionLimit"];
  const sourceAppExclusions = value["sourceAppExclusions"];
  return (
    isClipboardRevision(value["revision"]) &&
    (captureStatus === "active" || captureStatus === "paused") &&
    (value["encryptedHistory"] === undefined ||
      typeof value["encryptedHistory"] === "boolean") &&
    isGroupLimit(value["groupLimit"]) &&
    Array.isArray(value["groups"]) &&
    value["groups"].every(isClipboardGroup) &&
    isClipboardRetention(value["retention"]) &&
    isClipboardScreenCapture(value["screenCapture"]) &&
    isGroupLimit(sourceAppExclusionLimit) &&
    Array.isArray(sourceAppExclusions) &&
    sourceAppExclusions.length <= sourceAppExclusionLimit &&
    sourceAppExclusions.every(isClipboardSourceAppExclusion)
  );
};

export const isClipboardSnapshot = (
  value: unknown,
): value is ClipboardSnapshot =>
  isRecord(value) &&
  Array.isArray(value["items"]) &&
  value["items"].every(isClipboardItem) &&
  isPersistence(value["persistence"]) &&
  Array.isArray(value["sourceAppVisuals"]) &&
  value["sourceAppVisuals"].every(isClipboardSourceAppVisual) &&
  isWelcomeStatus(value["welcomeStatus"]) &&
  isClipboardSettingsSnapshot(value);
