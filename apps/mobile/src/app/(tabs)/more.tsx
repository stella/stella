import type { ComponentType } from "react";

import { useRouter } from "expo-router";
import type { Href } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { ScrollView, View } from "react-native";
import {
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { AppUpdateBanner } from "@/components/app-update-banner";
import { screenStyles } from "@/components/empty-state-screen";
import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { useUnreadNotifications } from "@/components/unread-notifications";
import { useScan } from "@/components/use-scan";
import { ChevronRightIcon, DictateIcon, KeyboardIcon } from "@/icons.gen";
import { canScan } from "@/native/document-scanner";
import {
  keyboardDictationAvailable,
  keyboardPinsAvailable,
} from "@/native/keyboard-dictation";
import { QUICK_DICTATION_AVAILABLE } from "@/native/quick-dictation";
import { useAppColors, useUiColors } from "@/theme";

type Glyph = Parameters<typeof LucideGlyphs.getImageSource>[0];

type MoreRow = {
  readonly label: string;
  readonly subtitle?: string | undefined;
  readonly glyph?: Glyph | undefined;
  readonly Icon?: ComponentType<{ color: string; size: number }> | undefined;
  /** The tile's colour, one of the web's option colour pairs. */
  readonly tile: "Amber" | "Blue" | "Gray" | "Purple" | "Teal";
  /** Where the row goes, or what it does. */
  readonly href: Href | (() => void);
};

/**
 * Everything beyond the three tabs, as GitHub's app lists its sections: a
 * coloured tile, the name and a chevron, in grouped cards. Notifications, case law, timers,
 * document scanning, the stella keyboard and settings open from here.
 */
const MoreScreen = () => {
  const t = useTranslations();
  const colors = useAppColors();
  const scan = useScan();
  const unread = useUnreadNotifications();
  const headerHeight = useHeaderHeight();
  // Inside a tab the bottom inset includes the tab bar.
  const { bottom } = useSafeAreaInsets();

  const groups: readonly (readonly MoreRow[])[] = [
    [
      {
        glyph: "bell",
        href: "/notifications",
        label: t("notifications.title"),
        subtitle:
          unread === 0
            ? undefined
            : t("notifications.unreadLabel", { count: unread }),
        tile: "Purple",
      },
      {
        glyph: "book-open",
        href: "/law",
        label: t("tabs.law"),
        subtitle: t("law.newest"),
        tile: "Blue",
      },
      {
        glyph: "timer",
        href: "/timers",
        label: t("more.timers"),
        tile: "Amber",
      },
      ...(canScan()
        ? [
            {
              glyph: "scan-text",
              href: scan,
              label: t("scan.title"),
              tile: "Teal",
            } as const,
          ]
        : []),
      ...(QUICK_DICTATION_AVAILABLE
        ? [
            {
              Icon: DictateIcon,
              href: "/dictation",
              label: t("settings.dictationTitle"),
              tile: "Blue",
            } as const,
          ]
        : []),
      ...(keyboardPinsAvailable()
        ? [
            {
              glyph: "pin",
              href: "/pins",
              label: t("keyboard.pins"),
              tile: "Teal",
            } as const,
          ]
        : []),
      ...(keyboardDictationAvailable()
        ? [
            {
              Icon: KeyboardIcon,
              href: "/keyboard/setup",
              label: t("keyboardDictation.title"),
              subtitle: t("keyboardDictation.settingsHint"),
              tile: "Purple",
            } as const,
          ]
        : []),
    ],
    [
      {
        glyph: "cog",
        href: "/settings",
        label: t("tabs.settings"),
        tile: "Gray",
      },
    ],
  ];

  return (
    // Left and right: an iPhone Duo docks the tab bar as a rail at the side.
    <SafeAreaView
      edges={["left", "right"]}
      style={{ backgroundColor: colors.background, flex: 1 }}
    >
      <ScrollView
        alwaysBounceVertical={false}
        // The tab turns the system's automatic insets off (see the tab
        // layout), so the list clears the translucent header and the tab bar
        // itself. Left to the system, a list too short to scroll kept its
        // first offset and sat under the header.
        contentContainerStyle={[
          screenStyles.content,
          {
            paddingBottom: bottom + screenStyles.content.padding,
            paddingTop: headerHeight + 12,
          },
        ]}
        contentInsetAdjustmentBehavior="never"
        scrollIndicatorInsets={{ bottom, top: headerHeight }}
      >
        <AppUpdateBanner />
        {groups.map((rows) => (
          <View
            className="border-border bg-card overflow-hidden rounded-2xl border"
            key={rows[0]?.label}
          >
            {rows.map((row, index) => (
              <MoreRowView
                key={row.label}
                last={index === rows.length - 1}
                row={row}
              />
            ))}
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
};

export default MoreScreen;

const MoreRowView = ({ last, row }: { last: boolean; row: MoreRow }) => {
  const router = useRouter();
  const colors = useAppColors();
  const ui = useUiColors();
  const { glyph, href, Icon } = row;
  const tileFg = ui[`option${row.tile}Fg`];

  return (
    <Button
      className="active:bg-accent/60 w-full rounded-none border-0"
      onPress={() => {
        if (typeof href === "function") {
          href();
        } else {
          router.push(href);
        }
      }}
      variant="plain"
    >
      <View className="flex-row items-center gap-3.5 pl-4">
        <View
          className="size-9 items-center justify-center rounded-xl"
          style={{ backgroundColor: ui[`option${row.tile}Bg`] }}
        >
          {glyph !== undefined ? (
            <LucideGlyphs color={tileFg} name={glyph} size={19} />
          ) : null}
          {glyph === undefined && Icon !== undefined ? (
            <Icon color={tileFg} size={19} />
          ) : null}
        </View>
        <View
          className={`min-h-14 flex-1 flex-row items-center gap-2 py-3 pr-4 ${last ? "" : "border-border/70 border-b"}`}
        >
          <View className="flex-1 gap-0.5">
            <Text variant="rowTitle">{row.label}</Text>
            {row.subtitle === undefined ? null : (
              <Text numberOfLines={1} variant="caption">
                {row.subtitle}
              </Text>
            )}
          </View>
          <ChevronRightIcon color={colors.muted} size={18} />
        </View>
      </View>
    </Button>
  );
};
