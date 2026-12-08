import { requireNativeView, requireOptionalNativeModule } from "expo";
import { StyleSheet, View } from "react-native";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

/** A hardware keyboard shortcut, named for the iPad's ⌘ overlay. */
export type KeyCommand = {
  readonly id: string;
  /** A key, or "escape", "up" or "down". */
  readonly input: string;
  readonly modifiers: readonly ("command" | "control" | "option" | "shift")[];
  /**
   * Held down, the key runs the command again and again, as an arrow moving
   * through a list does. Left out, a held key runs it once, as anything that
   * opens, closes or toggles must.
   */
  readonly repeats?: true;
  readonly title: string;
};

type KeyCommandsProps = ViewProps & {
  readonly commands: readonly KeyCommand[];
  readonly onCommand: (event: NativeSyntheticEvent<{ id: string }>) => void;
};

// Absent on Android, the web and a client built before the shortcuts.
const NativeKeyCommands =
  requireOptionalNativeModule("KeyCommands") === null
    ? null
    : requireNativeView<KeyCommandsProps>("KeyCommands");

/**
 * Wraps the app so a hardware keyboard's shortcuts reach it from anywhere,
 * a text field being typed in too. Without the native view, as on Android,
 * its children fill the same frame with no shortcuts.
 */
export const KeyCommands = ({
  children,
  commands,
  onCommand,
}: React.PropsWithChildren<{
  commands: readonly KeyCommand[];
  onCommand: (id: string) => void;
}>) =>
  NativeKeyCommands === null ? (
    <View style={StyleSheet.absoluteFill}>{children}</View>
  ) : (
    <NativeKeyCommands
      commands={commands}
      onCommand={(event) => {
        onCommand(event.nativeEvent.id);
      }}
      style={StyleSheet.absoluteFill}
    >
      {children}
    </NativeKeyCommands>
  );
