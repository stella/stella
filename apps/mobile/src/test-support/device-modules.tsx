import { useImperativeHandle, useRef } from "react";
import type { ReactNode, Ref } from "react";

import { plugin } from "bun";
import { mock } from "bun:test";
import { fileURLToPath } from "node:url";

import { useExternalSyncEffect } from "@stll/ui/effects";

import type { StoredSession } from "@/connection/session";
import type { OpenAuthSession } from "@/connection/sign-in";
import { webCrypto } from "@/connection/test-support/web-crypto";

const unused = async (): Promise<never> =>
  await Promise.reject(new TypeError("unused"));

/**
 * The device's own modules, which only a phone has, for a test that renders
 * the app's real components: import this first, the components after it with
 * `await import`. What it holds is read when asked, so a test sets it before.
 */
export const device: {
  /** What the screen reader was asked to say, in order. */
  readonly announced: string[];
  /** Sets how the phone plays and records; at once by default. */
  audioMode: () => Promise<void>;
  /** What the app asked the person in a dialog, in order. */
  readonly asked: (string | undefined)[];
  /** Hears the app go to the background and come back. */
  readonly appStateListeners: Set<(state: string) => void>;
  /** Writes the clipboard; null in a build that cannot, decided at import. */
  copy: ((text: string) => Promise<void>) | null;
  /** What a screen that holds on to something does as the person leaves it; null when it lets them. */
  leaves: ((removal: { repeat: () => void }) => void) | null;
  /** What the person does on the server's sign-in page; closes it by default. */
  openAuthSession: OpenAuthSession;
  /** Whether the person says yes to a question that deletes nothing. */
  agrees: boolean;
  /** What the person's event stream answers. */
  openEventStream: () => Promise<Response>;
  /** The platform the app runs on. */
  os: "ios" | "android";
  /** What the player was told, in order: "pause", or the file it plays. */
  readonly played: string[];
  /** Hears the player finish a file. */
  readonly playerListeners: Set<(status: { didJustFinish: boolean }) => void>;
  /** The screens that took the place of the one before, in order. */
  readonly replaced: unknown[];
  /** How the person leaves the share sheet; only iOS tells the app. */
  share: "shared" | "dismissed";
  /** The sign-in the device kept, if any. */
  session: StoredSession | null;
  /** Types into the text field on the screen, whose whole text it becomes. */
  types: ((text: string) => void) | null;
  /** How tall any view says it is; the screen is 800 points tall. */
  viewHeight: number;
} = {
  agrees: false,
  announced: [],
  asked: [],
  audioMode: async () => await Promise.resolve(),
  appStateListeners: new Set(),
  copy: null,
  leaves: null,
  openAuthSession: async () => await Promise.resolve({ type: "cancel" }),
  openEventStream: async () => await unused(),
  os: "ios",
  played: [],
  playerListeners: new Set(),
  replaced: [],
  share: "shared",
  session: null,
  types: null,
  viewHeight: 400,
};

const Shown = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
const Nothing = () => null;
const Typed = ({ onChangeText }: { onChangeText?: (text: string) => void }) => {
  useExternalSyncEffect(() => {
    device.types = onChangeText ?? null;
    return () => {
      device.types = null;
    };
  }, [onChangeText]);
  return null;
};
type PressedProps = {
  accessibilityLabel?: string;
  accessibilityState?: { expanded?: boolean };
  children?: ReactNode;
  disabled?: boolean;
  onPress?: () => void;
};
const Pressed = ({
  accessibilityLabel,
  accessibilityState,
  children,
  disabled,
  onPress,
}: PressedProps) => (
  // oxlint-disable-next-line no-native-ui/no-native-button -- stands in for the platform's Pressable, which Button itself is built on
  <button
    aria-expanded={accessibilityState?.expanded}
    aria-label={accessibilityLabel}
    disabled={disabled}
    onClick={onPress}
    type="button"
  >
    {children}
  </button>
);
/** A line of text, which the platform lets a person press too. */
const Worded = (props: PressedProps) =>
  props.onPress === undefined ? (
    <div>{props.children}</div>
  ) : (
    <Pressed {...props} />
  );

// React Native defines it before any module runs.
Reflect.set(globalThis, "__DEV__", false);

// The phone's bundler picks the native file behind these names; bun, the web's.
plugin({
  name: "native-ui",
  setup: (build) => {
    build.onResolve({ filter: /^@stll\/ui\/(?:list|text)$/u }, ({ path }) => ({
      path: fileURLToPath(
        new URL(
          `../../../../packages/ui/src/components/${path.slice("@stll/ui/".length)}.native.tsx`,
          import.meta.url,
        ),
      ),
    }));
  },
});

type Measure = (
  told: (x: number, y: number, width: number, height: number) => void,
) => void;
const Measured = ({
  children,
  ref,
  style,
}: {
  children?: ReactNode;
  ref?: Ref<{ measure: Measure }>;
  style?: { opacity?: number };
}) => {
  useImperativeHandle(ref, () => ({
    measure: (told) => {
      told(0, 0, 400, device.viewHeight);
    },
  }));
  return <div hidden={style?.opacity === 0}>{children}</div>;
};

/** As on iOS: nothing once it is closed, and then it says that it has gone. */
const Modal = ({
  children,
  onDismiss,
  visible,
}: {
  children?: ReactNode;
  onDismiss?: () => void;
  visible?: boolean;
}) => {
  const wasVisible = useRef(visible);
  useExternalSyncEffect(() => {
    if (wasVisible.current === true && visible !== true) {
      onDismiss?.();
    }
    wasVisible.current = visible;
  }, [onDismiss, visible]);
  return visible === true ? <div>{children}</div> : null;
};

void mock.module("react-native", () => ({
  ActivityIndicator: Nothing,
  AccessibilityInfo: {
    announceForAccessibilityWithOptions: (announcement: string) => {
      device.announced.push(announcement);
    },
  },
  // Asked, the person here goes through with it.
  ActionSheetIOS: {
    showActionSheetWithOptions: (
      { destructiveButtonIndex = 0 }: { destructiveButtonIndex?: number },
      pick: (index: number) => void,
    ) => {
      pick(destructiveButtonIndex);
    },
  },
  Alert: {
    alert: (
      _title: string,
      message: string | undefined,
      buttons: readonly { style?: string; onPress?: () => void }[] = [],
    ) => {
      device.asked.push(message);
      const yes = device.agrees
        ? buttons.find(({ style }) => style !== "cancel")
        : undefined;
      (
        buttons.find(({ style }) => style === "destructive") ?? yes
      )?.onPress?.();
    },
  },
  Animated: { Value: Object, View: Shown },
  AppState: {
    addEventListener: (_type: string, listener: (state: string) => void) => {
      device.appStateListeners.add(listener);
      return { remove: () => device.appStateListeners.delete(listener) };
    },
    currentState: "active",
  },
  FlatList: Nothing,
  I18nManager: { isRTL: false },
  Image: Nothing,
  Keyboard: {
    addListener: () => ({ remove: () => undefined }),
    isVisible: () => false,
  },
  KeyboardAvoidingView: Shown,
  LayoutAnimation: {},
  Linking: {},
  Modal,
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Platform: {
    get OS() {
      return device.os;
    },
    select: (values: Record<string, unknown>) => values[device.os],
  },
  Pressable: Pressed,
  RefreshControl: Nothing,
  ScrollView: Shown,
  Share: {
    sharedAction: "sharedAction",
    share: async () =>
      await Promise.resolve({
        action:
          device.os === "android" || device.share === "shared"
            ? "sharedAction"
            : "dismissedAction",
      }),
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: Worded,
  TextInput: Typed,
  View: Measured,
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 400 }),
}));
void mock.module("@expo/ui/jetpack-compose", () => ({
  DateTimePicker: Nothing,
  Host: Shown,
}));
void mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
void mock.module("react-native-svg", () => ({
  default: Nothing,
  Circle: Nothing,
  ClipPath: Nothing,
  Defs: Nothing,
  Ellipse: Nothing,
  G: Nothing,
  Line: Nothing,
  LinearGradient: Nothing,
  Path: Nothing,
  Polygon: Nothing,
  Polyline: Nothing,
  RadialGradient: Nothing,
  Rect: Nothing,
  Stop: Nothing,
  Svg: Nothing,
}));
void mock.module("@expo/vector-icons/createIconSet", () => ({
  default: () => Nothing,
}));
void mock.module("expo", () => ({
  requireNativeView: () => Nothing,
  requireOptionalNativeModule: (name: string) =>
    name === "QuickDictation" && device.copy !== null
      ? { copy: async (text: string) => await device.copy?.(text) }
      : null,
}));
void mock.module("expo-asset", () => ({ Asset: {} }));
let loaded = "nothing";
const audioPlayer = {
  addListener: (
    _event: string,
    listener: (status: { didJustFinish: boolean }) => void,
  ) => {
    device.playerListeners.add(listener);
    return { remove: () => device.playerListeners.delete(listener) };
  },
  pause: () => {
    device.played.push("pause");
  },
  play: () => {
    device.played.push(loaded);
  },
  replace: (uri: string) => {
    loaded = uri;
  },
};
void mock.module("expo-audio", () => ({
  AudioQuality: {},
  IOSOutputFormat: {},
  requestRecordingPermissionsAsync: unused,
  setAudioModeAsync: async () => {
    await device.audioMode();
  },
  createAudioPlayer: () => ({
    addListener: () => ({ remove: () => undefined }),
    remove: () => undefined,
  }),
  useAudioPlayer: () => audioPlayer,
  useAudioPlayerStatus: () => ({ playing: false }),
  useAudioRecorder: () => ({}),
  useAudioRecorderState: () => ({ isRecording: false }),
}));
void mock.module("expo-constants", () => ({
  default: { expoConfig: { extra: { variant: "development" } } },
}));
void mock.module("expo-crypto", () => ({
  AESEncryptionKey: {},
  AESKeySize: {},
  AESSealedData: {},
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  aesDecryptAsync: unused,
  aesEncryptAsync: unused,
  digest: async (_algorithm: string, input: Uint8Array<ArrayBuffer>) =>
    (await webCrypto.sha256(input)).buffer,
  digestStringAsync: async (_algorithm: string, content: string) =>
    await Promise.resolve(content),
  getRandomBytes: (size: number) => new Uint8Array(size),
  randomUUID: () => crypto.randomUUID(),
}));
void mock.module("expo-document-picker", () => ({ getDocumentAsync: unused }));
/** The app's own mark beside a kept sign-in is the only file there is. */
class Entry {
  readonly #name: string | undefined;
  constructor(_parent?: unknown, name?: string) {
    this.#name = name;
  }
  get exists() {
    return this.#name === "stella.install" && device.session !== null;
  }
  async text() {
    return await Promise.resolve(device.session?.signInId ?? "");
  }
  delete() {
    return undefined;
  }
  create() {
    return undefined;
  }
  list() {
    return [];
  }
  write() {
    return undefined;
  }
  writeSync() {
    return undefined;
  }
  moveSync() {
    return undefined;
  }
}
void mock.module("expo-file-system", () => ({
  Directory: Entry,
  File: Entry,
  FileMode: {},
  Paths: { cache: "cache", document: "document" },
}));
void mock.module("expo-glass-effect", () => ({ GlassView: Shown }));
void mock.module("expo-linking", () => ({
  createURL: (path: string) => `stella://${path}`,
}));
void mock.module("expo-notifications", () => ({
  setNotificationHandler: () => undefined,
}));
void mock.module("expo-router", () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
  Stack: { Screen: Nothing },
  useFocusEffect: (onFocus: () => (() => void) | undefined) => {
    useExternalSyncEffect(onFocus, [onFocus]);
  },
  useGlobalSearchParams: () => ({}),
  useNavigation: () => ({ isFocused: () => true }),
  usePreventRemove: (
    prevented: boolean,
    asks: (removal: { repeat: () => void }) => void,
  ) => {
    useExternalSyncEffect(() => {
      device.leaves = prevented ? asks : null;
    }, [prevented, asks]);
  },
  useRouter: () => ({
    replace: (to: unknown) => {
      device.replaced.push(to);
    },
  }),
  useSegments: () => [],
}));
void mock.module("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  deleteItemAsync: async () => await Promise.resolve(),
  getItemAsync: async (key: string) =>
    await Promise.resolve(
      key === "stella.session" && device.session !== null
        ? JSON.stringify(device.session)
        : null,
    ),
  setItemAsync: async () => await Promise.resolve(),
}));
void mock.module("expo-web-browser", () => ({
  openAuthSessionAsync: async (authorizeUrl: string, redirectUri: string) =>
    await device.openAuthSession(authorizeUrl, redirectUri),
}));
void mock.module("expo/fetch", () => ({
  fetch: async () => await device.openEventStream(),
}));
