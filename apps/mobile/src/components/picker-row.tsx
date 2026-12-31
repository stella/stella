import { createContext, useContext } from "react";
import type { ComponentProps, PropsWithChildren } from "react";

import { useColorScheme, View } from "react-native";

import { Button } from "@stll/ui/button";
import { Separator } from "@stll/ui/separator";

type PickerRowProps = Pick<
  ComponentProps<typeof Button>,
  | "accessibilityRole"
  | "accessibilityState"
  | "children"
  | "disabled"
  | "onPress"
> & { last: boolean; leadingIcon?: boolean };

const SettingsContext = createContext(false);
const useSettingsCard = () => useContext(SettingsContext);

export const useSettingsBackground = () =>
  useColorScheme() === "dark" ? "bg-background" : "bg-muted";

const SettingsDivider = ({
  leadingIcon,
}: {
  leadingIcon?: boolean | undefined;
}) => (
  <Separator
    style={{
      position: "absolute",
      start: leadingIcon ? 48 : 16,
      end: 0,
      bottom: 0,
      height: 0.5,
      width: "auto",
    }}
  />
);

const SettingsSurface = ({ children }: PropsWithChildren) => {
  const dark = useColorScheme() === "dark";
  return (
    <SettingsContext value>
      <View
        className={
          dark
            ? "bg-muted overflow-hidden rounded-2xl"
            : "bg-card overflow-hidden rounded-2xl"
        }
      >
        {children}
      </View>
    </SettingsContext>
  );
};

export const SettingsLine = ({
  children,
  last,
  hasDetail,
}: PropsWithChildren<{ last: boolean; hasDetail?: boolean }>) => (
  <View
    className={
      hasDetail
        ? "min-h-[54px] flex-row items-center gap-3 px-4 py-1"
        : "min-h-[54px] flex-row items-center gap-3 px-4 py-2.5"
    }
  >
    {children}
    {last ? null : <SettingsDivider />}
  </View>
);

/**
 * The card around picker rows. It has no inset of its own and clips to its
 * corners, so a pressed or chosen row fills it from edge to edge.
 */
export const PickerCard = ({
  children,
  variant,
}: PropsWithChildren<{ variant?: "default" | "settings" }>) =>
  variant === "settings" ? (
    <SettingsSurface>{children}</SettingsSurface>
  ) : (
    <View className="border-border bg-card overflow-hidden rounded-xl border">
      {children}
    </View>
  );

/**
 * The button owns the padding, so its edge separates the rows and its fill
 * reaches the edges of the card. Outside a card, `-mx-3` around the rows
 * keeps their words on the screen's own edge.
 */
export const PickerRow = ({
  children,
  last,
  leadingIcon,
  ...props
}: PickerRowProps) =>
  useSettingsCard() ? (
    <Button
      {...props}
      className="active:bg-accent min-h-[54px] justify-center border-0 px-4 py-2.5"
      variant="plain"
    >
      <View className="flex-row items-center gap-3">{children}</View>
      {last ? null : <SettingsDivider leadingIcon={leadingIcon} />}
    </Button>
  ) : (
    <Button {...props} className="px-3" size="row" variant="ghost">
      {last ? null : <Separator className="absolute inset-x-3 bottom-0" />}
      <View className="flex-1 flex-row items-center gap-3">{children}</View>
    </Button>
  );
