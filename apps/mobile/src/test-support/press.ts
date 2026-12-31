import * as v from "valibot";

/** The web element a test draws knows no native handler; React still holds
 *  it. */
const handlersOf = (element: Element | undefined): unknown =>
  Object.entries(element ?? {}).find(([key]) =>
    key.startsWith("__reactProps$"),
  )?.[1];

export const press = (button: Element | undefined) => {
  v.parse(v.object({ onPress: v.function() }), handlersOf(button)).onPress();
};

export const typeInto = (field: Element | undefined, text: string) => {
  v.parse(
    v.object({ onChangeText: v.function() }),
    handlersOf(field),
  ).onChangeText(text);
};
