/**
 * The screens the Dictation step walks through, in order. The native flow
 * knows only the one Dictation step; these screens live inside it. What they
 * leave out (custom words, more context) waits in Settings → Dictation.
 */

import type { DictationCleanupRoute } from "../mainview/DictationCleanupPlace";
import type { DictationAccess } from "../shared/dictation-access";
import type { Permission } from "../shared/permissions";
import type { DesktopPlatform } from "../shared/shortcut-keys";

export const DICTATION_SETUP_SCREENS = [
  "microphone",
  "transcription",
  "cleanup",
] as const;

export type DictationSetupScreen = (typeof DICTATION_SETUP_SCREENS)[number];

/**
 * The screens that have something to decide now. A role that may not use AI
 * is refused cleanup on this computer and by stella AI alike; every other
 * reason only keeps cleanup off this computer.
 */
export const applicableDictationScreens = ({
  cleanupComputerMiss,
}: Pick<
  DictationCleanupRoute,
  "cleanupComputerMiss"
>): readonly DictationSetupScreen[] =>
  cleanupComputerMiss === "notPermitted" ||
  cleanupComputerMiss === "serverUpdate"
    ? DICTATION_SETUP_SCREENS.filter((screen) => screen !== "cleanup")
    : DICTATION_SETUP_SCREENS;

/** Where speech is transcribed, as the native destination names it. */
export type DictationDestinationChoice = "local" | "cloud";

/** The parts of the dictation state the transcription screen follows. */
export type DictationSetupState = {
  /** Whether stella AI transcription can be chosen at all. */
  cloudAccess: DictationAccess;
  destination: DictationDestinationChoice;
  /** The user picked the destination. */
  destinationChosen: boolean;
};

/**
 * The destination the transcription screen shows as chosen: the user's own,
 * or stella AI until they pick one where it can be suggested. Nothing is
 * sent anywhere before the screen's Continue saves the suggestion.
 */
export const shownDestination = (
  state: Pick<
    DictationSetupState,
    "cloudAccess" | "destination" | "destinationChosen"
  >,
  /** stella AI has a model that needs nothing said about it first. */
  cloudSuggested: boolean,
): DictationDestinationChoice =>
  !state.destinationChosen &&
  state.cloudAccess === "available" &&
  cloudSuggested
    ? "cloud"
    : state.destination;

/**
 * The permissions the microphone screen asks for: the microphone, then
 * Accessibility to type the text, which only macOS gates.
 */
export const microphoneScreenPermissions = (
  permissions: readonly Permission[],
  platform: DesktopPlatform,
): Permission[] =>
  (["microphone", "accessibility"] as const).filter(
    (permission) =>
      permissions.includes(permission) &&
      (permission !== "accessibility" || platform === "mac"),
  );
