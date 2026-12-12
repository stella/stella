import { describe, expect, test } from "bun:test";

import { messageLongPressProps } from "./message-long-press";

describe("a message's long press", () => {
  test("the screen reader's long press action opens what the touch one does", () => {
    const opened: string[] = [];
    const onLongPress = () => {
      opened.push("actions");
    };
    const props = messageLongPressProps(onLongPress, "Edit");

    expect(props.onLongPress).toBe(onLongPress);
    expect(props.accessibilityActions).toEqual([
      { name: "longpress", label: "Edit" },
    ]);
    props.onAccessibilityAction?.({ nativeEvent: { actionName: "activate" } });
    expect(opened).toEqual([]);
    props.onAccessibilityAction?.({ nativeEvent: { actionName: "longpress" } });
    expect(opened).toEqual(["actions"]);
  });

  test("a control without one offers neither", () => {
    expect(messageLongPressProps(undefined, "Edit")).toEqual({});
  });
});
