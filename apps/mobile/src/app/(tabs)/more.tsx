import type { ComponentType } from "react";

import { useRouter } from "expo-router";
import type { Href } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { Platform, ScrollView, View } from "react-native";
import {
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import {
  ListItem,
  ListItemContent,
  ListItemMedia,
  listPlace,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";

import { AppUpdateBanner } from "@/components/app-update-banner";
import { OnwardIcon } from "@/components/direction-icons";
import { screenStyles } from "@/components/empty-state-screen";
import { LIST_PADDING_TOP } from "@/components/screen-content";
import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { useUnreadNotifications } from "@/components/unread-notifications";
import { useScan } from "@/components/use-scan";
import { DictateIcon, KeyboardIcon } from "@/icons.gen";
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
  /** What waits there. */
  readonly description?: string | undefined;
  readonly glyph?: Glyph | undefined;
  readonly Icon?: ComponentType<{ color: string; size: number }> | undefined;
  /** Where the row goes, or what it does. */
  readonly href: Href | (() => void);
};

/**
 * Everything beyond the three tabs, in the same rows as every list:
 * notifications, the legal database, time, document scanning, the stella
 * keyboard and settings.
 */
const MoreScreen = () => {
  const t = useTranslations();
  const colors = useAppColors();
  const scan = useScan();
  const unread = useUnreadNotifications();
  const barHeight = useHeaderHeight();
  // The bar covers the page only where it is see-through.
  const headerHeight = Platform.OS === "ios" ? barHeight : 0;
  // Inside a tab the bottom inset includes the tab bar.
  const { bottom } = useSafeAreaInsets();

  const groups: readonly (readonly MoreRow[])[] = [
    [
      {
        glyph: "bell",
        href: "/notifications",
        label: t("notifications.title"),
        description:
          unread === 0
            ? undefined
            : t("notifications.unreadLabel", { count: unread }),
      },
      {
        glyph: "book-open",
        href: "/law",
        label: t("tabs.law"),
      },
      {
        glyph: "timer",
        href: "/timers",
        label: t("more.timers"),
      },
      ...(canScan()
        ? [
            {
              glyph: "scan-text",
              href: scan,
              label: t("scan.title"),
            } as const,
          ]
        : []),
      ...(QUICK_DICTATION_AVAILABLE
        ? [
            {
              Icon: DictateIcon,
              href: "/dictation",
              label: t("settings.dictationTitle"),
            } as const,
          ]
        : []),
      ...(keyboardPinsAvailable()
        ? [
            {
              glyph: "pin",
              href: "/pins",
              label: t("keyboard.pins"),
            } as const,
          ]
        : []),
      ...(keyboardDictationAvailable()
        ? [
            {
              Icon: KeyboardIcon,
              href: "/keyboard/setup",
              label: t("keyboardDictation.title"),
            } as const,
          ]
        : []),
    ],
    [
      {
        glyph: "cog",
        href: "/settings",
        label: t("tabs.settings"),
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
            paddingTop: headerHeight + LIST_PADDING_TOP,
          },
        ]}
        contentInsetAdjustmentBehavior="never"
        scrollIndicatorInsets={{ bottom, top: headerHeight }}
      >
        <AppUpdateBanner />
        {groups.map((rows) => (
          <View key={rows[0]?.label}>
            {rows.map((row, index) => (
              <MoreRowView
                key={row.label}
                place={listPlace(index, rows.length)}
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

const MoreRowView = ({ place, row }: { place: ListPlace; row: MoreRow }) => {
  const router = useRouter();
  const ui = useUiColors();
  const { glyph, href, Icon } = row;

  return (
    <ListSurface place={place}>
      <ListItem
        media={
          <ListItemMedia>
            {glyph !== undefined ? (
              <LucideGlyphs color={ui.mutedForeground} name={glyph} size={16} />
            ) : null}
            {glyph === undefined && Icon !== undefined ? (
              <Icon color={ui.mutedForeground} size={16} />
            ) : null}
          </ListItemMedia>
        }
        onPress={() => {
          if (typeof href === "function") {
            href();
          } else {
            router.push(href);
          }
        }}
      >
        <ListItemContent
          description={row.description}
          title={row.label}
          end={<OnwardIcon color={ui.mutedForeground} size={18} />}
        />
      </ListItem>
    </ListSurface>
  );
};
