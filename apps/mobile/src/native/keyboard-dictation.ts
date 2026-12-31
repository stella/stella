import { requireOptionalNativeModule } from "expo";
import * as Linking from "expo-linking";
import { Platform } from "react-native";

import type { PinGroups } from "@stll/api-contract/pin-sync";

import { KEYBOARD_DICTATION } from "@/env";
import {
  DICTATION_CHUNK_RULES,
  DICTATION_TOTAL_MAX_MS,
} from "@/state/dictation-chunks";
import type { DictationMicrophone } from "@/state/dictation-preferences";
import {
  keyboardTimerHost,
  parseKeyboardPieces,
  parseKeyboardStatus,
} from "@/state/keyboard-dictation";
import type {
  KeepWarm,
  KeyboardCloudModel,
  KeyboardHaptics,
  KeyboardLanguage,
  KeyboardLayout,
  KeyboardOutcome,
  KeyboardPiece,
  KeyboardStatus,
  KeyboardTimerHost,
  KeyboardTimerNotice,
} from "@/state/keyboard-dictation";
import { parseGuideStatus, reportTrialResult } from "@/state/keyboard-guide";

type KeyboardDictationEvents = {
  onInputModeChange: () => void;
  /** Pieces are waiting in `takeCaptures`. */
  onCapture: () => void;
  /** The session's state changed. */
  onStatus: () => void;
  onTimerRequest: () => void;
};

/**
 * `modules/keyboard-dictation`, the app's half of the stella keyboard. As
 * every Expo module, it is an event emitter.
 */
type KeyboardDictationModule = {
  addListener: (
    event: keyof KeyboardDictationEvents,
    listener: () => void,
  ) => { remove: () => void };
  takeTimerRequest?: () => string | null;
  finishTimerRequest?: (
    id: string,
    notice: KeyboardTimerNotice,
    chooser: string | null,
  ) => boolean;
  configure: (group: string) => boolean;
  setKeepWarm: (seconds: number) => boolean;
  setLanguage?: (language: KeyboardLanguage) => boolean;
  setLayout: (layout: string) => boolean;
  setHaptics?: (haptics: string) => boolean;
  setCloudModels?: (
    models: readonly KeyboardCloudModel[],
    selectedModelId: string | null,
  ) => boolean;
  setMicrophone?: (microphone: string) => boolean;
  keyboardAdded?: () => boolean | null;
  inputMethodState?: () => unknown;
  startPractice?: (rules: typeof chunkRules, seconds: number) => boolean;
  endPractice?: () => void;
  start: (
    warmSeconds: number,
    rules: {
      minimumMs: number;
      maximumMs: number;
      silenceDb: number;
      pauseMs: number;
      totalMaxMs: number;
    },
    handoffJobId?: string | null,
  ) => string;
  end: () => void;
  openPins?: (
    code: string,
    ciphertext: string,
    context: string,
  ) => Promise<string | null>;
  setPins?: (json: string | null) => boolean;
  pinsActive?: () => boolean;
  claimHandoff: (jobId: string, language: string) => boolean;
  startCapture: (
    jobId: string,
    language: string,
    modelId?: string | null,
  ) => boolean;
  stopCapture: (jobId: string) => boolean;
  cancelCapture: (jobId: string) => boolean;
  deliver: (jobId: string, outcome: string, text: string | null) => boolean;
  takeCaptures: () => unknown;
  status: () => unknown;
  openInputMethodSettings?: () => boolean;
  showInputMethodPicker?: () => boolean;
};

let resolved: { module: KeyboardDictationModule | null } | undefined;

/**
 * The native session: configured with the build's App Group on iOS, or
 * in-process with the Android IME on Android; null in a build without the
 * keyboard.
 */
const keyboardDictation = (): KeyboardDictationModule | null => {
  if (resolved === undefined) {
    const supported =
      Platform.OS === "android" ||
      (Platform.OS === "ios" && KEYBOARD_DICTATION !== null);
    const native = supported
      ? requireOptionalNativeModule<KeyboardDictationModule>(
          "KeyboardDictation",
        )
      : null;
    const group =
      Platform.OS === "ios" ? (KEYBOARD_DICTATION?.appGroup ?? "") : "";
    resolved = {
      module: native?.configure(group) ? native : null,
    };
  }
  return resolved.module;
};

/** Whether this build carries the stella keyboard at all. */
export const keyboardDictationAvailable = (): boolean =>
  keyboardDictation() !== null;

const chunkRules = {
  ...DICTATION_CHUNK_RULES,
  totalMaxMs: DICTATION_TOTAL_MAX_MS,
};

export const keyboardInstallation = () => {
  const native = keyboardDictation();
  if (Platform.OS === "android") {
    return parseGuideStatus(native?.inputMethodState?.());
  }
  const added = native?.keyboardAdded?.();
  return parseGuideStatus({ added: added ?? undefined });
};

// An update can reach a build whose keyboard cannot acknowledge practice.
export const keyboardPracticeAvailable = () => {
  const native = keyboardDictation();
  return Platform.OS === "android"
    ? native?.inputMethodState !== undefined
    : native?.startPractice !== undefined && native.endPractice !== undefined;
};

export const openTrialMicrophone = (seconds: number) =>
  Platform.OS === "android" ||
  keyboardDictation()?.startPractice?.(chunkRules, seconds) === true;
export const closeTrialMicrophone = () => keyboardDictation()?.endPractice?.();
export const observeKeyboardSwitch = (listener: () => void) => {
  const native = keyboardDictation();
  const subscription = native?.startPractice
    ? native.addListener("onInputModeChange", listener)
    : undefined;
  return () => subscription?.remove();
};

/** How opening the microphone for the keyboard went. */
export type KeyboardSessionStart = "started" | "denied" | "failed";

/**
 * Opens the microphone for the keyboard, kept warm for `keepWarm` seconds
 * after each dictation, with the composer's rules for cutting a long one
 * into pieces. Microphone permission is asked for before this.
 */
export const startKeyboardSession = (
  keepWarm: KeepWarm,
  handoffJobId?: string,
): KeyboardSessionStart => {
  const rules = chunkRules;
  const started =
    Platform.OS === "ios"
      ? keyboardDictation()?.start(keepWarm, rules, handoffJobId ?? null)
      : keyboardDictation()?.start(keepWarm, rules);
  return started === "started" || started === "denied" ? started : "failed";
};

export const endKeyboardSession = (): void => {
  keyboardDictation()?.end();
};

/**
 * Whether the keyboard itself left this dictation in the App Group just
 * before it opened the app; true once, as the claim consumes it.
 */
export const claimKeyboardHandoff = (
  jobId: string,
  language: KeyboardLanguage,
): boolean => keyboardDictation()?.claimHandoff(jobId, language) ?? false;

/** Starts the dictation a keyboard link named; false when one is under way already. */
export const startKeyboardCapture = (
  jobId: string,
  language: KeyboardLanguage,
  modelId?: string,
): boolean =>
  keyboardDictation()?.startCapture(jobId, language, modelId ?? null) ?? false;

export const stopKeyboardCapture = (jobId: string): boolean =>
  keyboardDictation()?.stopCapture(jobId) ?? false;

export const cancelKeyboardCapture = (jobId: string): boolean =>
  keyboardDictation()?.cancelCapture(jobId) ?? false;

/** Hands the dictation's outcome to the keyboard; false when it was cancelled meanwhile. */
export const deliverKeyboardOutcome = (
  jobId: string,
  outcome: KeyboardOutcome,
): boolean => {
  const delivered =
    keyboardDictation()?.deliver(
      jobId,
      outcome.type,
      "text" in outcome ? outcome.text : null,
    ) ?? false;
  reportTrialResult({
    jobId,
    outcome: delivered ? outcome : { type: "failed" },
  });
  return delivered;
};

/** The recorded pieces waiting for transcription, each handed over once. */
export const takeKeyboardPieces = (): KeyboardPiece[] => {
  const native = keyboardDictation();
  return native === null ? [] : parseKeyboardPieces(native.takeCaptures());
};

/** The session and the keyboard's last run; null in a build without the keyboard. */
export const readKeyboardStatus = (): KeyboardStatus | null => {
  const native = keyboardDictation();
  return native === null ? null : parseKeyboardStatus(native.status());
};

export const openPins = async ({
  code,
  ciphertext,
  additionalData,
}: {
  code: string;
  ciphertext: string;
  additionalData: string;
}) =>
  (await keyboardDictation()?.openPins?.(code, ciphertext, additionalData)) ??
  null;

export const keyboardPinsAvailable = () =>
  keyboardDictation()?.openPins !== undefined &&
  keyboardDictation()?.setPins !== undefined;
export const keyboardPinsActive = () =>
  keyboardDictation()?.pinsActive?.() ?? false;
export const setKeyboardPins = (
  offer: {
    label: string;
    groups: PinGroups;
  } | null,
) =>
  keyboardDictation()?.setPins?.(
    offer === null
      ? null
      : JSON.stringify(Platform.OS === "android" ? offer : offer.groups),
  ) ?? false;

/** Keeps the choice in the App Group; a session under way takes it at once. */
export const setKeepWarm = (seconds: KeepWarm): boolean =>
  keyboardDictation()?.setKeepWarm(seconds) ?? false;

export const setKeyboardLanguage = (language: KeyboardLanguage): boolean =>
  keyboardDictation()?.setLanguage?.(language) ?? false;

/** Keeps the keyboard's letter layout, for it to read as it next appears. */
export const setKeyboardLayout = (layout: KeyboardLayout): boolean =>
  keyboardDictation()?.setLayout(layout) ?? false;

/** Sets the keyboard's haptic feedback strength (`off` disables all haptics). */
export const setKeyboardHaptics = (haptics: KeyboardHaptics | "on"): boolean =>
  keyboardDictation()?.setHaptics?.(haptics) ?? false;

/** Syncs Stella's offered cloud dictation models and the active choice into the App Group. */
export const setKeyboardCloudModels = (
  models: readonly KeyboardCloudModel[],
  selectedModelId: string | null,
): boolean =>
  keyboardDictation()?.setCloudModels?.(models, selectedModelId) ?? false;

/** Selects whether keyboard dictation pins the built-in mic or follows system routing. */
export const setKeyboardMicrophone = (
  microphone: DictationMicrophone,
): boolean => keyboardDictation()?.setMicrophone?.(microphone) ?? false;

/** Opens Android's system keyboard settings; false on iOS. */
export const openKeyboardInputMethodSettings = (): boolean =>
  keyboardDictation()?.openInputMethodSettings?.() ?? false;

/** Opens Android's system keyboard picker; false on iOS. */
export const showKeyboardInputMethodPicker = (): boolean =>
  keyboardDictation()?.showInputMethodPicker?.() ?? false;

/** Calls `listener` on the session's event; returns the unsubscribe. */
export const onKeyboardDictation = (
  event: keyof KeyboardDictationEvents,
  listener: () => void,
): (() => void) => {
  const native = keyboardDictation();
  if (native === null) {
    return () => undefined;
  }
  const subscription = native.addListener(event, listener);
  return () => {
    subscription.remove();
  };
};

/** Android owns the tap, the signed-in host owns the request and credentials. */
export const onKeyboardTimer = (run: KeyboardTimerHost["run"]) => {
  const native = keyboardDictation();
  if (native === null) {
    return () => undefined;
  }
  if (
    native.takeTimerRequest === undefined ||
    native.finishTimerRequest === undefined
  ) {
    return () => undefined;
  }
  const finish = native.finishTimerRequest.bind(native);
  const host = keyboardTimerHost({
    take: native.takeTimerRequest.bind(native),
    finish: (id, notice) =>
      finish(
        id,
        notice,
        notice === "timerChoose" ? Linking.createURL("/timers") : null,
      ),
    run,
  });
  const unsubscribe = onKeyboardDictation("onTimerRequest", () => {
    void host.drain();
  });
  return () => {
    host.close();
    unsubscribe();
  };
};
