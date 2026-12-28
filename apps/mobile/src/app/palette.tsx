import { useState } from "react";
import type { ComponentType } from "react";

import { useRouter } from "expo-router";
import { FlatList, View } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { getUiLocaleDirection, type UiLocale } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { MatterIcon, type MatterIdentity } from "@stll/ui/matter-icon";
import { Text } from "@stll/ui/text";

import { OnwardIcon } from "@/components/direction-icons";
import { useNewChat } from "@/components/new-chat";
import { useLayout, useSelection } from "@/components/selection";
import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { usePaletteEntities } from "@/components/use-palette-entities";
import { useScan } from "@/components/use-scan";
import {
  AlarmClockIcon,
  CaseLawIcon,
  CogIcon,
  LayersIcon,
  MessageSquareIcon,
  NewChatIcon,
  ScanTextIcon,
  SearchIcon,
  SquareCheckIcon,
} from "@/icons.gen";
import { canScan } from "@/native/document-scanner";
import { KeyCommands } from "@/native/key-commands";
import {
  filterPalette,
  initialPaletteIndex,
  nextPaletteIndex,
} from "@/state/palette";
import type { PaletteItem } from "@/state/palette";
import { useUiColors } from "@/theme";

type Glyph = ComponentType<{ color: string; size: number }>;

type Runnable = PaletteItem & { readonly run: () => void } & (
    | { kind: "action"; group: "create" | "go"; glyph: Glyph }
    | { kind: "chat"; glyph: Glyph }
    | { kind: "matter"; matter: MatterIdentity }
  );

const TimeGlyph: Glyph = ({ color, size }) => (
  <LucideGlyphs name="timer" color={color} size={size} />
);
const labelStyle = (locale: UiLocale) => ({
  textAlign:
    getUiLocaleDirection(locale) === "rtl"
      ? ("right" as const)
      : ("left" as const),
});
const PaletteRow = ({
  item,
  selected,
}: {
  item: Runnable;
  selected: boolean;
}) => {
  const locale = useLocale();
  const ui = useUiColors();
  return (
    <Button
      accessibilityState={{ selected }}
      onPress={item.run}
      size="row"
      className="min-h-12 rounded-xl px-3 py-2"
      variant="ghost"
    >
      <View className="flex-1 flex-row items-center gap-3">
        {item.kind === "matter" ? (
          <MatterIcon locale={locale} matter={item.matter} size={18} />
        ) : (
          <item.glyph color={ui.mutedForeground} size={18} />
        )}
        <View className="flex-1 items-start">
          <Text variant="rowTitle" style={labelStyle(locale)}>
            {item.title}
          </Text>
          {item.detail === undefined || item.detail === "" ? null : (
            <Text variant="caption" style={labelStyle(locale)}>
              {item.detail}
            </Text>
          )}
        </View>
        {item.kind === "action" && item.group === "go" ? (
          <OnwardIcon color={ui.mutedForeground} size={16} />
        ) : null}
      </View>
    </Button>
  );
};

/**
 * The command palette, as t3code opens one with ⌘K on an iPad: a field to
 * type in, and under it what the app can do and the matters and chats that
 * match. Typing selects the first result. The arrows move the choice and Return
 * runs it; Escape, or ⌘K again, closes the palette. A matter or chat opens
 * beside its tab's list where the window has two columns.
 */
const PaletteScreen = () => {
  const locale = useLocale();
  const t = useTranslations();
  const router = useRouter();
  const layout = useLayout();
  const selection = useSelection();
  const newChat = useNewChat();
  const scan = useScan(undefined, { replacing: true });
  const ui = useUiColors();
  const { chats, matters } = usePaletteEntities();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(initialPaletteIndex(""));

  // Leaves the palette first, so what opens next opens over the tabs.
  const closeThen = (next: () => void) => () => {
    router.back();
    next();
  };

  const actions: Runnable[] = [
    {
      glyph: NewChatIcon,
      key: "new-chat",
      kind: "action",
      group: "create",
      run: closeThen(() => {
        newChat();
        if (layout.usesSplitView) {
          router.navigate("/");
        }
      }),
      terms: [t("tabs.chat"), t("palette.chatSearchAlias")],
      title: t("chat.newChat"),
    },
    {
      glyph: SquareCheckIcon,
      key: "new-task",
      kind: "action",
      group: "create",
      run: closeThen(() => {
        router.push("/task/new");
      }),
      terms: [t("tabs.tasks")],
      title: t("tasks.newTask"),
    },
    {
      glyph: LayersIcon,
      key: "new-matter",
      kind: "action",
      group: "create",
      run: closeThen(() => {
        router.push("/matter/new");
      }),
      terms: [t("tabs.matters")],
      title: t("matters.newMatter"),
    },
    {
      glyph: AlarmClockIcon,
      key: "start-timer",
      kind: "action",
      group: "create",
      run: closeThen(() => {
        router.push("/timers/new");
      }),
      terms: [t("timers.title")],
      title: t("timers.startTimer"),
    },
    ...(canScan()
      ? [
          {
            glyph: ScanTextIcon,
            key: "scan",
            kind: "action",
            group: "create",
            // The camera opens over the palette, which the scan's sheet then replaces.
            run: scan,
            terms: [],
            title: t("scan.title"),
          } as const,
        ]
      : []),
    {
      glyph: TimeGlyph,
      key: "timers",
      kind: "action",
      group: "go",
      run: closeThen(() => {
        router.push("/timers");
      }),
      terms: [],
      title: t("more.timers"),
    },
    {
      glyph: CaseLawIcon,
      key: "law",
      kind: "action",
      group: "go",
      run: closeThen(() => {
        router.push("/law");
      }),
      terms: [],
      title: t("tabs.law"),
    },
    {
      glyph: CogIcon,
      key: "settings",
      kind: "action",
      group: "go",
      run: closeThen(() => {
        router.push("/settings");
      }),
      terms: [],
      title: t("tabs.settings"),
    },
  ];

  const matterItems: Runnable[] = matters.map((matter) => ({
    detail: matter.client?.displayName,
    matter: { id: matter.id, color: matter.color ?? null, name: matter.name },
    key: `matter:${matter.id}`,
    kind: "matter",
    run: closeThen(() => {
      if (layout.usesSplitView) {
        selection.select("matter", {
          name: matter.name,
          workspaceId: matter.id,
        });
        router.navigate("/matters");
        return;
      }
      router.push({
        pathname: "/matter/[workspaceId]",
        params: { name: matter.name, workspaceId: matter.id },
      });
    }),
    terms: [matter.reference ?? "", matter.client?.displayName ?? ""],
    title: matter.name,
  }));

  const chatItems: Runnable[] = chats.map((chat) => {
    const title = chat.title === "" ? t("chat.untitled") : chat.title;
    return {
      detail: chat.matterName,
      glyph: MessageSquareIcon,
      key: `chat:${chat.id}`,
      kind: "chat",
      run: closeThen(() => {
        if (layout.usesSplitView) {
          selection.select("thread", {
            matterId: chat.matterId,
            threadId: chat.id,
            title,
          });
          router.navigate("/");
          return;
        }
        router.push({
          pathname: "/thread/[threadId]",
          params: {
            threadId: chat.id,
            title,
            ...(chat.matterId === undefined ? {} : { matterId: chat.matterId }),
          },
        });
      }),
      terms: [chat.matterName ?? ""],
      title,
    };
  });

  const runnable = new Map(
    [...actions, ...matterItems, ...chatItems].map((item) => [item.key, item]),
  );
  const results = filterPalette([...runnable.values()], query).flatMap(
    (item) => runnable.get(item.key) ?? [],
  );
  const groupOf = (item: Runnable) =>
    item.kind === "action" ? item.group : item.kind;
  const titles = {
    create: t("matters.create"),
    go: t("palette.goTo"),
    chat:
      query.trim() === "" ? t("palette.recentChats") : t("search.type.chat"),
    matter: t("tabs.matters"),
  };
  const current = Math.min(chosen, results.length - 1);

  return (
    <KeyCommands
      commands={[
        {
          id: "next",
          input: "down",
          modifiers: [],
          repeats: true,
          title: t("shortcuts.next"),
        },
        {
          id: "previous",
          input: "up",
          modifiers: [],
          repeats: true,
          title: t("shortcuts.previous"),
        },
        { id: "close", input: "escape", modifiers: [], title: t("tabs.close") },
        {
          id: "close",
          input: "k",
          modifiers: ["command"],
          title: t("tabs.close"),
        },
      ]}
      onCommand={(id) => {
        if (id === "close") {
          router.back();
        } else {
          setChosen(
            nextPaletteIndex(
              current,
              id === "next" ? 1 : -1,
              results.length,
              query,
            ),
          );
        }
      }}
    >
      <View className="bg-background flex-1">
        <View className="px-5 pt-5">
          <View className="bg-secondary flex-row items-center gap-2 rounded-xl px-3">
            <SearchIcon size={17} color={ui.mutedForeground} />
            <Input
              style={labelStyle(locale)}
              unstyled
              className="min-h-11 flex-1"
              accessibilityLabel={t("palette.placeholder")}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              onChangeText={(text) => {
                setQuery(text);
                setChosen(initialPaletteIndex(text));
              }}
              submitBehavior="submit"
              onSubmitEditing={() => {
                results[current]?.run();
              }}
              placeholder={t("header.search")}
              returnKeyType="go"
              value={query}
              type="search"
            />
          </View>
        </View>
        <FlatList
          alwaysBounceVertical={false}
          contentContainerStyle={{ paddingVertical: 8 }}
          data={results}
          keyboardShouldPersistTaps="handled"
          keyExtractor={(item) => item.key}
          ListEmptyComponent={
            <View className="items-center p-8">
              <Text variant="caption">
                {t("palette.noResults", { query: query.trim() })}
              </Text>
            </View>
          }
          renderItem={({ index, item }) => {
            const group = groupOf(item);
            const prev = results[index - 1];
            const next = results[index + 1];
            const starts =
              (query.trim() === "" || item.kind !== "action") &&
              (!prev || groupOf(prev) !== group);
            const divider =
              group === "create" ||
              group === "go" ||
              (next && groupOf(next) === group);
            return (
              <View className="px-5">
                {starts ? (
                  <Text
                    accessibilityRole="header"
                    className="pt-4 pb-2"
                    variant="label"
                  >
                    {titles[group]}
                  </Text>
                ) : null}
                <View className={divider ? "border-border border-b" : ""}>
                  <View style={{ marginHorizontal: -12 }}>
                    <PaletteRow item={item} selected={index === current} />
                  </View>
                </View>
              </View>
            );
          }}
        />
      </View>
    </KeyCommands>
  );
};

export default PaletteScreen;
