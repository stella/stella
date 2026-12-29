import type { ComponentProps, PropsWithChildren, ReactNode } from "react";

import type { ViewProps } from "react-native";
import { useWindowDimensions, View } from "react-native";

import { cn } from "../lib/utils";
import { Button } from "./button.native";
import { LIST_ITEM_MEDIA_SIZE, type ListPlace } from "./list.shared";
import { Text } from "./text.native";

export { LIST_ITEM_MEDIA_SIZE, listPlace } from "./list.shared";
export type { ListPlace } from "./list.shared";

/** Below this width, counted in text of the usual size, a row's facts wrap. */
const WRAPPED_ROW_WIDTH = 340;

/** Whether the text is so large for the screen that a line has to wrap. */
export const useWrapsLines = (): boolean => {
  const { fontScale, width } = useWindowDimensions();
  return width / fontScale < WRAPPED_ROW_WIDTH;
};

const PLACE_CLASS_NAMES = {
  only: {
    edge: "rounded-xl border",
    content: "rounded-[calc(var(--radius-xl)-1px)]",
  },
  first: {
    edge: "rounded-t-xl border",
    content: "rounded-t-[calc(var(--radius-xl)-1px)]",
  },
  middle: { edge: "border-x border-b", content: "" },
  last: {
    edge: "rounded-b-xl border-x border-b",
    content: "rounded-b-[calc(var(--radius-xl)-1px)]",
  },
} as const satisfies Record<ListPlace, { edge: string; content: string }>;

/**
 * One row's part of the surface the web's `List` (./list.tsx) draws around
 * all of them. A phone's list draws only the rows on screen, so each row
 * brings the edges of its own place: the hairline under it, and the corners
 * where the group begins and ends. What slides or presses inside is clipped
 * just within them, by a view of its own: iOS clips to the outside of an edge
 * and draws an uneven edge under the content, so a filled row would cover the
 * corners.
 */
export const ListSurface = ({
  children,
  place,
}: PropsWithChildren<{ place: ListPlace }>) => (
  <View
    className={cn("border-border bg-background", PLACE_CLASS_NAMES[place].edge)}
  >
    <View className={cn("overflow-hidden", PLACE_CLASS_NAMES[place].content)}>
      {children}
    </View>
  </View>
);

/**
 * The name over a group of rows, on the rows' own edge, with the control that
 * changes the group at its end. `first` is the group the screen opens with.
 */
export const ListGroupHeader = ({
  action,
  children,
  first = false,
}: PropsWithChildren<{
  action?: ReactNode;
  first?: boolean;
}>) => {
  const wraps = useWrapsLines();
  return (
    <View
      className={cn(
        "min-h-11 flex-row items-end justify-between gap-3 px-1 pb-2",
        // Large text puts the control on a line of its own.
        wraps && "flex-wrap",
        first ? "" : "pt-4",
      )}
    >
      <View className="shrink flex-row items-center gap-1.5">
        {typeof children === "string" ? (
          <Text accessibilityRole="header" className="shrink" variant="section">
            {children}
          </Text>
        ) : (
          children
        )}
      </View>
      {action}
    </View>
  );
};

type ListGroupActionProps = Omit<
  ComponentProps<typeof Button>,
  "children" | "className" | "hitSlop" | "icon" | "loading" | "size" | "variant"
> & { children: string | undefined; mark?: ReactNode };

/**
 * What stands at the end of a group's heading, on the heading's own line: a
 * word that opens or changes something, with an optional mark after it.
 */
export const ListGroupAction = ({
  children,
  mark,
  ...props
}: ListGroupActionProps) => (
  <Button
    {...props}
    className=""
    hitSlop={12}
    icon={undefined}
    loading={false}
    size="inline"
    variant="ghost"
  >
    <View className="flex-row items-center gap-1">
      <Text variant="label">{children}</Text>
      {mark}
    </View>
  </Button>
);

type ListItemProps = Omit<
  ComponentProps<typeof Button>,
  "className" | "icon" | "loading" | "size" | "variant"
> & { media?: ReactNode };

/**
 * One row that opens something: the tile, then what the row says
 * (`ListItemContent`). The whole row answers the finger. It takes a
 * `Button`'s own props, so a platform link can hold it. The tile reaches a
 * little into the row's inset, so a row of one line stays 48 points high.
 */
export const ListItem = ({ children, media, ...props }: ListItemProps) => (
  <Button
    {...props}
    className="min-h-12 px-4"
    icon={undefined}
    loading={false}
    size="row"
    variant="ghost"
  >
    <View className="flex-1 flex-row items-center gap-3">
      {isBlank(media) ? null : <View className="-my-1">{media}</View>}
      {children}
    </View>
  </Button>
);

/** A 32px tile for a glyph; a matter's own tile takes its place at this size. */
export const ListItemMedia = ({ children }: ViewProps) => (
  <View
    accessibilityElementsHidden
    className="bg-muted items-center justify-center rounded-lg"
    importantForAccessibility="no-hide-descendants"
    style={{ height: LIST_ITEM_MEDIA_SIZE, width: LIST_ITEM_MEDIA_SIZE }}
  >
    {children}
  </View>
);

/**
 * What a row says: its name and, on one quiet line under it, what it belongs
 * to and a date or a state at the end (`trailing`). The name has the row's
 * whole width and takes a second line before it is cut. Without a
 * description the trailing words stand beside the name. With large text the
 * line of facts wraps, so none is squeezed. A glyph at the row's edge (`end`)
 * stays there. `unread` puts a dot beside the name's first line, in the gap
 * before it, so the name keeps its edge.
 */
export const ListItemContent = ({
  children,
  description,
  end,
  title,
  trailing,
  unread = false,
}: PropsWithChildren<{
  description?: ReactNode;
  end?: ReactNode;
  /** The name, or an element that draws one with marks of its own. */
  title: ReactNode;
  trailing?: ReactNode;
  unread?: boolean;
}>) => {
  const wraps = useWrapsLines();
  const named = !isBlank(description);
  const name =
    typeof title === "string" ? (
      <Text numberOfLines={2} variant="rowTitle">
        {title}
      </Text>
    ) : (
      title
    );
  const last =
    typeof trailing === "string" ? (
      <Text variant="caption">{trailing}</Text>
    ) : (
      trailing
    );
  const words = (
    <View className="flex-1 gap-0.5">
      {unread ? <UnreadDot /> : null}
      {named || isBlank(trailing) ? (
        name
      ) : (
        // On the name's first line, also when the name takes a second one.
        <View className={cn(wraps ? "gap-0.5" : "flex-row items-start gap-3")}>
          <View className={wraps ? "" : "flex-1"}>{name}</View>
          <View className={wraps ? "" : "pt-0.5"}>{last}</View>
        </View>
      )}
      {named ? (
        <View
          className={cn(
            "flex-row items-center justify-between gap-x-3 gap-y-0.5",
            wraps && "flex-wrap",
          )}
        >
          <View className={wraps ? "max-w-full" : "flex-1"}>
            {typeof description === "string" ? (
              <Text numberOfLines={1} variant="caption">
                {description}
              </Text>
            ) : (
              description
            )}
          </View>
          {last}
        </View>
      ) : null}
      {children}
    </View>
  );
  return end === undefined ? (
    words
  ) : (
    <View className="flex-1 flex-row items-center gap-3">
      {words}
      {end}
    </View>
  );
};

/**
 * In the gap between the tile and the words, clear of both. The blank text is
 * one line of the name at the reader's text size, so the dot stands at the
 * middle of the first line however large that is.
 */
const UnreadDot = () => (
  <View
    accessibilityElementsHidden
    className="absolute -start-2.5 top-0 flex-row items-center"
    importantForAccessibility="no-hide-descendants"
  >
    <View className="bg-info size-1.5 rounded-full" />
    <Text variant="rowTitle"> </Text>
  </View>
);

/** Nothing to draw: a row leaves no line for it. */
const isBlank = (part: ReactNode): boolean =>
  part === undefined || part === null || part === "";

/**
 * The one item a screen opens with, above its lists: a `ListItem` with no
 * surface of its own, whose name is the screen's large line.
 */
export const ListLead = ({
  children,
  description,
  media,
  title,
  ...props
}: Omit<ListItemProps, "children"> &
  PropsWithChildren<{ description?: ReactNode; title: ReactNode }>) => (
  <Button
    {...props}
    className="px-1 py-3"
    icon={undefined}
    loading={false}
    size="row"
    variant="ghost"
  >
    <View className="flex-1 flex-row items-start gap-3">
      {media}
      <View className="flex-1 gap-1">
        {typeof title === "string" ? (
          <Text accessibilityRole="header" variant="title">
            {title}
          </Text>
        ) : (
          title
        )}
        {typeof description === "string" ? (
          <Text variant="caption">{description}</Text>
        ) : (
          description
        )}
        {children}
      </View>
    </View>
  </Button>
);
