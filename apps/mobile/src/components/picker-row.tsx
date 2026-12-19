import type { ComponentProps } from "react";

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

/** The button owns the vertical padding, so its edge separates the rows. */
export const PickerRow = ({ children, last, ...props }: PickerRowProps) => (
  <Button {...props} size="row" variant="ghost">
    {last ? null : <Separator className="absolute inset-x-0 bottom-0" />}
    <View className="flex-1 flex-row items-center gap-3">{children}</View>
  </Button>
);
