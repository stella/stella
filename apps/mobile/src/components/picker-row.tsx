import type { ComponentProps, PropsWithChildren } from "react";

import { View } from "react-native";

import { Button } from "@stll/ui/button";
import { Separator } from "@stll/ui/separator";

type PickerRowProps = Pick<
  ComponentProps<typeof Button>,
  | "accessibilityRole"
  | "accessibilityState"
  | "children"
  | "disabled"
  | "onPress"
> & { last: boolean };

/**
 * The card around picker rows. It has no inset of its own and clips to its
 * corners, so a pressed or chosen row fills it from edge to edge.
 */
export const PickerCard = ({ children }: PropsWithChildren) => (
  <View className="border-border bg-card overflow-hidden rounded-xl border">
    {children}
  </View>
);

/**
 * The button owns the padding, so its edge separates the rows and its fill
 * reaches the edges of the card. Outside a card, `-mx-3` around the rows
 * keeps their words on the screen's own edge.
 */
export const PickerRow = ({ children, last, ...props }: PickerRowProps) => (
  <Button {...props} className="px-3" size="row" variant="ghost">
    {last ? null : <Separator className="absolute inset-x-3 bottom-0" />}
    <View className="flex-1 flex-row items-center gap-3">{children}</View>
  </Button>
);
