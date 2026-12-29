import { useState } from "react";

import { useWindowDimensions, View } from "react-native";

import { decisionActions, stackDecisions } from "./decision-bar.shared";
import type { DecisionBarProps } from "./decision-bar.shared";

const GAP = 8;
export const DecisionBar = (props: DecisionBarProps) => {
  const { width: screen, fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const [measurement, setMeasurement] = useState<{
    props: DecisionBarProps;
    fontScale: number;
    widths: Record<string, number>;
  }>({ props, fontScale, widths: {} });
  // A full-width button no longer tells us its natural width. When the
  // controls or text scale change, measure them in a row again.
  const current =
    measurement.fontScale === fontScale &&
    measurement.props.main === props.main &&
    measurement.props.cancel === props.cancel &&
    measurement.props.others === props.others &&
    measurement.props.destructive === props.destructive &&
    measurement.props.start === props.start;
  const actions = decisionActions(props, false);
  const required = actions.reduce(
    (sum, { id, control }) =>
      sum + (measurement.widths[control.key ?? id] ?? 0),
    GAP * (actions.length - 1),
  );
  const stacked = stackDecisions(
    width,
    current ? required : 0,
    actions.length,
    props.footer === true && screen <= 480,
  );
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{
        width: "100%",
        gap: GAP,
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
        justifyContent: "flex-end",
      }}
    >
      {decisionActions(props, stacked).map(({ id, control }) => (
        <View
          key={control.key ?? id}
          onLayout={(event) => {
            if (stacked) {
              return;
            }
            const key = control.key ?? id;
            const measured = event.nativeEvent.layout.width;
            setMeasurement((old) =>
              old.props === props &&
              old.fontScale === fontScale &&
              old.widths[key] === measured
                ? old
                : {
                    props,
                    fontScale,
                    widths: { ...old.widths, [key]: measured },
                  },
            );
          }}
          style={{
            maxWidth: "100%",
            marginEnd:
              (id === "destructive" || id === "start") && !stacked ? "auto" : 0,
            marginTop:
              (id === "destructive" || id === "start") && stacked ? GAP : 0,
          }}
        >
          {control}
        </View>
      ))}
    </View>
  );
};
