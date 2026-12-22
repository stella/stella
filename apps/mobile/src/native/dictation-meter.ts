import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ViewProps } from "react-native";

type MeterProps = ViewProps & { readonly level: number };

export const DictationMeter =
  requireOptionalNativeModule("DictationMeter") === null
    ? null
    : requireNativeView<MeterProps>("DictationMeter");
