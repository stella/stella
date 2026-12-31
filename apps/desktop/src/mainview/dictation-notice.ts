/**
 * What the dictation notice panel says and the action it offers.
 * Mirrors `dictation_notice.rs`.
 */

import type { DesktopPlatform } from "../shared/shortcut-keys";

/**
 * `microphone`: the microphone could not be opened or access is missing;
 * `microphoneSilent`: the microphone delivered only zeros with access granted;
 * `nothingHeard`: sound, no words;
 * `modelWithdrawn`: the chosen stella AI model is no longer offered, so this
 * computer transcribed; `lengthLimit`: the dictation reached its length
 * limit and was transcribed up to there; `cloudPartial`: stella AI did not
 * answer for the end of a cloud-only dictation and the earlier text was
 * inserted; `instructionNotApplied`: a spoken instruction for AI cleanup was
 * left out of the typed text.
 */
const KINDS = [
  "cloudPartial",
  "instructionNotApplied",
  "lengthLimit",
  "lidClosed",
  "microphone",
  "microphoneMissing",
  "microphoneSilent",
  "modelWithdrawn",
  "nothingHeard",
  "pasteReplaced",
  "pasteUnread",
  "pasteUnreadInsert",
] as const;
export type DictationNoticeKind = (typeof KINDS)[number];

/**
 * `request` asks the OS for the microphone, `openSettings` opens its privacy
 * page, `openSound` opens the sound input settings.
 */
type DictationNoticeFix =
  | "chooseMicrophone"
  | "chooseModel"
  | "openSettings"
  | "openSound"
  | "request"
  | "retype";

export type DictationNoticeSnapshot = {
  fix: DictationNoticeFix | null;
  /** The input device the dictation listened to, as the OS names it. */
  inputDevice: string | null;
  kind: DictationNoticeKind;
  /** The chosen microphone that was not connected. */
  missing: string | null;
  /** Generation of the temporary dictation offered by `fix === "retype"`. */
  retypeGeneration?: number | null;
};

export type DictationNoticeAction = "chooseMicrophone" | "dismiss" | "fix";

const FIXES: readonly unknown[] = [
  null,
  "chooseMicrophone",
  "chooseModel",
  "openSettings",
  "openSound",
  "request",
  "retype",
];

export const isDictationNoticeSnapshot = (
  value: unknown,
): value is DictationNoticeSnapshot => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("fix" in value) ||
    !("kind" in value) ||
    !("inputDevice" in value) ||
    !("missing" in value)
  ) {
    return false;
  }
  const generation =
    "retypeGeneration" in value ? value.retypeGeneration : undefined;
  return (
    FIXES.includes(value.fix) &&
    KINDS.some((kind) => kind === value.kind) &&
    (value.inputDevice === null || typeof value.inputDevice === "string") &&
    (value.missing === null || typeof value.missing === "string") &&
    (generation === undefined ||
      generation === null ||
      typeof generation === "number")
  );
};

/** Message keys under `dictation.notice`. */
type DictationNoticeCopy =
  | {
      action: null;
      body: "pasteUnreadBody";
      shortcut: string;
      title: "pasteTitle";
    }
  | {
      title:
        | "cloudPartialTitle"
        | "instructionTitle"
        | "lidClosedTitle"
        | "limitTitle"
        | "missingTitle"
        | "modelTitle"
        | "noSound"
        | "nothingTitle"
        | "pasteTitle"
        | "title";
      body:
        | "allowBody"
        | "checkBodyMac"
        | "checkBodyPc"
        | "cloudPartialBody"
        | "instructionBody"
        | "lidClosedBody"
        | "limitBody"
        | "missingBody"
        | "modelBody"
        | "nothingBody"
        | "pasteReplacedBody"
        | "silentBody";
      /** The action button's key, or null where there is nothing to open. */
      action:
        | "allow"
        | "chooseMicrophone"
        | "chooseModel"
        | "openSettingsMac"
        | "openSettingsPc"
        | "openSoundMac"
        | "openSoundPc"
        | "retype"
        | null;
    };

export const dictationNoticeCopy = (
  { fix, kind }: Pick<DictationNoticeSnapshot, "fix" | "kind">,
  platform: DesktopPlatform,
): DictationNoticeCopy => {
  const mac = platform === "mac";
  if (kind === "pasteUnread" || kind === "pasteUnreadInsert") {
    const paste = mac ? "Command+V" : "Ctrl+V";
    return {
      action: null,
      body: "pasteUnreadBody",
      shortcut: kind === "pasteUnreadInsert" ? "Shift+Insert" : paste,
      title: "pasteTitle",
    };
  }
  if (kind === "pasteReplaced") {
    return {
      action: fix === "retype" ? "retype" : null,
      body: "pasteReplacedBody",
      title: "pasteTitle",
    };
  }
  if (kind === "lengthLimit") {
    return { action: null, body: "limitBody", title: "limitTitle" };
  }
  if (kind === "cloudPartial") {
    return {
      action: null,
      body: "cloudPartialBody",
      title: "cloudPartialTitle",
    };
  }
  if (kind === "instructionNotApplied") {
    return {
      action: null,
      body: "instructionBody",
      title: "instructionTitle",
    };
  }
  if (kind === "microphoneSilent") {
    return {
      action: "chooseMicrophone",
      body: "silentBody",
      title: "noSound",
    };
  }
  if (kind === "lidClosed") {
    return {
      action: "chooseMicrophone",
      body: "lidClosedBody",
      title: "lidClosedTitle",
    };
  }
  if (kind === "microphoneMissing") {
    return {
      action: "chooseMicrophone",
      body: "missingBody",
      title: "missingTitle",
    };
  }
  if (kind === "modelWithdrawn") {
    return { action: "chooseModel", body: "modelBody", title: "modelTitle" };
  }
  if (kind === "nothingHeard") {
    return {
      action: fix === null ? null : soundAction(mac),
      body: "nothingBody",
      title: "nothingTitle",
    };
  }
  if (fix === "request") {
    return { action: "allow", body: "allowBody", title: "title" };
  }
  const body = mac ? "checkBodyMac" : "checkBodyPc";
  if (fix === null) {
    return { action: null, body, title: "title" };
  }
  return {
    action: mac ? "openSettingsMac" : "openSettingsPc",
    body,
    title: "title",
  };
};

const soundAction = (mac: boolean) => (mac ? "openSoundMac" : "openSoundPc");
