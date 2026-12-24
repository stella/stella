import { CheckIcon } from "lucide-react-native";
import { View } from "react-native";
import { useCSSVariable } from "uniwind";

import {
  SETUP_DONE_MARK_CLASS_NAME,
  SETUP_SURFACE_CLASS_NAME,
  type SetupDoneContract,
  type SetupSurfaceContract,
} from "./setup-stage.shared";
import { Text } from "./text.native";

/** A solid piece of the picture. */
export const SetupSurface = ({ children, className }: SetupSurfaceContract) => (
  <View className={`${SETUP_SURFACE_CLASS_NAME} ${className ?? ""}`}>
    {children}
  </View>
);

/** What the product just did, such as a scan it saved. */
export const SetupDone = ({ className, label }: SetupDoneContract) => {
  const check = useCSSVariable("--color-success-foreground");
  return (
    <SetupSurface
      className={`flex-row items-center gap-3 py-3 ps-3 pe-5 ${className ?? ""}`}
    >
      <View className={SETUP_DONE_MARK_CLASS_NAME}>
        <CheckIcon
          {...(typeof check === "string" ? { color: check } : {})}
          size={16}
        />
      </View>
      <Text className="shrink" numberOfLines={1} variant="label">
        {label}
      </Text>
    </SetupSurface>
  );
};
