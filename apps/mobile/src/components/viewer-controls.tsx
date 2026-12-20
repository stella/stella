import type { ComponentProps } from "react";

import { GlassView } from "expo-glass-effect";
import {
  ActionSheetIOS,
  Alert,
  Platform,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import type { DocumentMode } from "@/components/document-viewer/edit-transfer";
import {
  FIT_ZOOM,
  nextAppearance,
  ZOOM_STEPS,
  zoomedIn,
  zoomedOut,
} from "@/components/document-viewer/zoom";
import type { ViewerAppearance } from "@/components/document-viewer/zoom";
import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { useAppColors } from "@/theme";

type GlyphName = ComponentProps<typeof LucideGlyphs>["name"];

const MODE_GLYPHS = {
  viewing: "book-open",
  editing: "pencil-line",
  suggesting: "file-pen-line",
} as const satisfies Record<DocumentMode, GlyphName>;

const MODE_LABELS = {
  viewing: "edit.read",
  editing: "edit.start",
  suggesting: "edit.track",
} as const satisfies Record<DocumentMode, string>;
const MODES = ["viewing", "editing", "suggesting"] as const;

const BAR_HEIGHT = 44;
const BAR_GAP = 12;

/**
 * How far the bar reaches up from the screen's bottom edge, given the
 * safe area's bottom inset: what a document leaves free under its end.
 */
export const viewerBarClearance = (bottomInset: number): number =>
  bottomInset + BAR_GAP + BAR_HEIGHT + BAR_GAP;

/** The glyph that shows each appearance on its button. */
const APPEARANCE_GLYPHS = {
  system: "sun-moon",
  light: "sun",
  dark: "moon",
} as const satisfies Record<ViewerAppearance, GlyphName>;

/**
 * The bar floating over a document: − and + walk the zoom steps, the level
 * between them goes back to the fit, and the last button cycles the pages'
 * appearance between the app's, light and dark. A Liquid Glass capsule on
 * iOS, a bordered one elsewhere.
 */
export const ViewerControls = ({
  modePicker,
  appearance,
  onAppearance,
  onZoom,
  zoom,
}: {
  modePicker?:
    { mode: DocumentMode; select: (next: DocumentMode) => void } | undefined;
  appearance: ViewerAppearance;
  onAppearance: (appearance: ViewerAppearance) => void;
  onZoom: (zoom: number) => void;
  zoom: number;
}) => {
  const t = useTranslations("document");
  const format = useFormatter();
  const colors = useAppColors();
  const insets = useSafeAreaInsets();
  const glass = Platform.OS === "ios";
  const level =
    zoom === FIT_ZOOM ? t("fit") : format.number(zoom, { style: "percent" });

  const row = (
    <View style={styles.row}>
      {modePicker === undefined ? null : (
        <>
          <ControlButton
            testID={`reader-mode-${modePicker.mode}`}
            glyph={MODE_GLYPHS[modePicker.mode]}
            label={t("edit.mode")}
            value={t(MODE_LABELS[modePicker.mode])}
            onPress={() => {
              if (Platform.OS === "android") {
                Alert.alert(
                  t("edit.mode"),
                  undefined,
                  [
                    ...MODES.filter((choice) => choice !== modePicker.mode).map(
                      (choice) => ({
                        text: t(MODE_LABELS[choice]),
                        onPress: () => modePicker.select(choice),
                      }),
                    ),
                    { text: t("edit.cancel"), style: "cancel" },
                  ],
                  { cancelable: true },
                );
                return;
              }
              ActionSheetIOS.showActionSheetWithOptions(
                {
                  title: t("edit.mode"),
                  options: [
                    ...MODES.map((mode) => t(MODE_LABELS[mode])),
                    t("edit.cancel"),
                  ],
                  disabledButtonIndices: [MODES.indexOf(modePicker.mode)],
                  cancelButtonIndex: MODES.length,
                },
                (index) => {
                  const choice = MODES.at(index);
                  if (choice !== undefined) {
                    modePicker.select(choice);
                  }
                },
              );
            }}
          />
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
        </>
      )}
      <ControlButton
        disabled={zoom <= ZOOM_STEPS[0]}
        glyph="minus"
        label={t("zoomOut")}
        onPress={() => {
          onZoom(zoomedOut(zoom));
        }}
      />
      <Button
        accessibilityLabel={t("zoomFit")}
        accessibilityValue={{ text: level }}
        className="min-w-14"
        onPress={() => {
          onZoom(FIT_ZOOM);
        }}
        size="touch"
        variant="ghost"
      >
        <Text numberOfLines={1} variant="label">
          {level}
        </Text>
      </Button>
      <ControlButton
        disabled={zoom >= (ZOOM_STEPS.at(-1) ?? FIT_ZOOM)}
        glyph="plus"
        label={t("zoomIn")}
        onPress={() => {
          onZoom(zoomedIn(zoom));
        }}
      />
      <View style={[styles.divider, { backgroundColor: colors.border }]} />
      <ControlButton
        glyph={APPEARANCE_GLYPHS[appearance]}
        label={t(`appearance.${appearance}`)}
        onPress={() => {
          onAppearance(nextAppearance(appearance));
        }}
      />
    </View>
  );

  return (
    <View
      pointerEvents="box-none"
      style={[styles.dock, { bottom: insets.bottom + BAR_GAP }]}
    >
      {glass ? (
        <GlassView
          glassEffectStyle="regular"
          isInteractive
          style={styles.capsule}
        >
          {row}
        </GlassView>
      ) : (
        <View className="bg-card border-border border" style={styles.capsule}>
          {row}
        </View>
      )}
    </View>
  );
};

const ControlButton = ({
  testID,
  disabled = false,
  glyph,
  label,
  value,
  onPress,
}: {
  testID?: string;
  disabled?: boolean;
  glyph: GlyphName;
  label: string;
  value?: string;
  onPress: () => void;
}) => {
  const colors = useAppColors();
  return (
    <Button
      testID={testID}
      accessibilityLabel={label}
      {...(value === undefined ? {} : { accessibilityValue: { text: value } })}
      disabled={disabled}
      onPress={onPress}
      size="icon"
      variant="ghost"
    >
      <LucideGlyphs color={colors.text} name={glyph} size={20} />
    </Button>
  );
};

const styles = StyleSheet.create({
  dock: {
    alignItems: "center",
    left: 0,
    position: "absolute",
    right: 0,
  },
  capsule: {
    borderRadius: 24,
    overflow: "hidden",
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    paddingHorizontal: 4,
  },
  divider: {
    height: 20,
    marginHorizontal: 4,
    width: StyleSheet.hairlineWidth,
  },
});
