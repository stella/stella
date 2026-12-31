import type { ReactNode } from "react";

import {
  Image,
  StyleSheet,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import {
  ListItem,
  ListItemContent,
  ListItemMedia,
  listPlace,
  ListSurface,
} from "@stll/ui/list";
import { Text } from "@stll/ui/text";

import { MatterTile } from "@/components/matter-tile";
import { MessageSquareIcon } from "@/icons.gen";
import { useUiColors } from "@/theme";

import flutedGlass from "../../modules/device-privacy/ios/Resources/fluted-glass.png";

/** From this text size on the page puts its action before the picture. */
const LARGE_TEXT = 1.3;

/**
 * A page before its first record, as the web's `EmptyScreen` has it: what the
 * page holds, what it looks like in use, and the one action that starts it.
 * The picture is marked as an example and answers no touch, since its rows
 * stand where the reader's own will.
 */
export const FirstUsePage = ({
  children,
  description,
  preview,
}: React.PropsWithChildren<{
  /** One sentence for someone who has never seen the page. */
  description: string;
  /** The page's own rows with made-up entries. */
  preview: ReactNode;
}>) => {
  const t = useTranslations("firstUse");
  const isDark = useColorScheme() === "dark";
  // Large text fills the screen before the picture ends, so the action goes
  // ahead of it there.
  const isLargeText = useWindowDimensions().fontScale >= LARGE_TEXT;
  const actions = <View className="items-center gap-3">{children}</View>;
  return (
    <View className="gap-6 py-4">
      <Text
        accessibilityRole="header"
        className="px-2 text-center"
        variant="title"
      >
        {description}
      </Text>
      {isLargeText ? actions : null}
      <View
        accessibilityElementsHidden
        className="bg-muted overflow-hidden rounded-2xl"
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
      >
        <Image
          resizeMode="cover"
          source={flutedGlass}
          style={[styles.glass, { opacity: isDark ? 0.5 : 0.72 }]}
        />
        <View className="gap-3 p-4">
          <View className="bg-background self-start rounded-full px-2.5 py-1">
            <Text variant="caption">{t("example")}</Text>
          </View>
          <View>{preview}</View>
        </View>
      </View>
      {isLargeText ? null : actions}
    </View>
  );
};

/*
 * Names are sample data and stay as they are in every language, as on the
 * web; questions are copy, and dates follow the reader's own format.
 */
const SAMPLE_MATTERS = [
  { client: "Northstar Robotics", day: "2026-12-10", name: "Meridian" },
  { client: "Vltava Estates", day: "2026-12-08", name: "Harbour" },
  { client: "Alder & Pine", day: "2026-11-27", name: "Atlas" },
] as const;

const useSampleDay = () => {
  const format = useFormatter();
  // A calendar day: read at noon so no time zone moves it.
  return (day: string) =>
    format.dateTime(new Date(`${day}T12:00:00`), {
      day: "numeric",
      month: "short",
    });
};

/** The matters list with three matters in it. */
export const MattersPreview = () => {
  const dayOf = useSampleDay();
  return SAMPLE_MATTERS.map(({ client, day, name }, index) => (
    <ListSurface key={name} place={listPlace(index, SAMPLE_MATTERS.length)}>
      <ListItem media={<MatterTile matter={{ color: null, id: name, name }} />}>
        <ListItemContent
          description={client}
          title={name}
          trailing={dayOf(day)}
        />
      </ListItem>
    </ListSurface>
  ));
};

const SAMPLE_CHATS = [
  { day: "2026-12-10", matter: "Meridian", question: "notice" },
  { day: "2026-12-09", matter: undefined, question: "judgment" },
  { day: "2026-12-08", matter: "Harbour", question: "reply" },
] as const;

/** The conversations list with three questions a lawyer asks. */
export const ChatsPreview = () => {
  const t = useTranslations("firstUse.chats");
  const ui = useUiColors();
  const dayOf = useSampleDay();
  return SAMPLE_CHATS.map(({ day, matter, question }, index) => (
    <ListSurface key={question} place={listPlace(index, SAMPLE_CHATS.length)}>
      <ListItem
        media={
          matter === undefined ? (
            <ListItemMedia>
              <MessageSquareIcon color={ui.mutedForeground} size={16} />
            </ListItemMedia>
          ) : (
            <MatterTile matter={{ color: null, id: matter, name: matter }} />
          )
        }
      >
        <ListItemContent
          description={matter}
          title={t(question)}
          trailing={dayOf(day)}
        />
      </ListItem>
    </ListSurface>
  ));
};

const styles = StyleSheet.create({
  glass: {
    height: "100%",
    left: 0,
    position: "absolute",
    top: 0,
    width: "100%",
  },
});
