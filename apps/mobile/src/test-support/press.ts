import * as v from "valibot";

/** The web button a test draws knows no `onPress`; React still holds it. */
export const press = (button: Element | undefined) => {
  const props: unknown = Object.entries(button ?? {}).find(([key]) =>
    key.startsWith("__reactProps$"),
  )?.[1];
  v.parse(v.object({ onPress: v.function() }), props).onPress();
};
