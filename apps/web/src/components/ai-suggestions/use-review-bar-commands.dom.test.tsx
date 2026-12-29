import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  type ReviewAction as Action,
  reviewKeys,
  reviewShortcut,
} from "@/__fixtures__/review-shortcut";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { cleanup, render, renderHook } = await import("@testing-library/react");
const { useLayoutSyncEffect } = await import("@stll/ui/effects");
const { useReviewBarCommands } =
  await import("@/components/ai-suggestions/use-review-bar-commands");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const press = (action: Action) =>
  document.dispatchEvent(reviewShortcut(action));
const actions = (disabled: boolean, record: (name: Action) => void) =>
  ({
    availability: disabled ? "inactive" : "ready",
    canDecide: true,
    bindings: {
      accept: "Alt+Enter",
      reject: "Alt+Shift+Enter",
      previous: "Alt+ArrowUp",
      next: "Alt+ArrowDown",
    },
    accept: async () => {
      record("accept");
    },
    reject: () => record("reject"),
    previous: () => record("previous"),
    next: () => record("next"),
  }) as const;

for (const { input } of [{ input: "click" }, { input: "shortcut" }]) {
  test.each(reviewKeys)(
    `${input} on %s sees the change and availability of this commit`,
    async (name) => {
      const seen: string[] = [];
      const Bar = ({
        disabled,
        change,
      }: {
        disabled: boolean;
        change: string;
      }) => {
        const commands = useReviewBarCommands(
          actions(disabled, (action) => {
            seen.push(`${change} ${action}`);
          }),
        );
        useLayoutSyncEffect(() => {
          // React has committed the controls. Passive effects have not run yet.
          if (input === "click") {
            document.querySelector("button")?.click();
          } else {
            press(name);
          }
        }, [change]);
        return (
          <button type="button" onClick={commands[name]}>
            {name}
          </button>
        );
      };
      const view = render(<Bar disabled change="loading" />);
      expect(seen).toEqual([]);
      view.rerender(<Bar disabled={false} change="first" />);
      expect(seen).toEqual([`first ${name}`]);
      await Promise.resolve();
      view.rerender(<Bar disabled change="replacement" />);
      expect(seen).toEqual([`first ${name}`]);
    },
  );
}

test.each([["accept"], ["accept all"]])(
  "%s blocks a second press before opening commits",
  async (name) => {
    const seen: string[] = [];
    const gate = Promise.withResolvers<undefined>();
    const { result } = renderHook(() =>
      useReviewBarCommands({
        ...actions(false, (action) => {
          seen.push(action);
        }),
        accept: async () => {
          seen.push("accept");
          await gate.promise;
        },
      }),
    );
    let pending: Promise<void> | undefined;
    if (name === "accept") {
      press("accept");
    } else {
      pending = result.current.runAcceptance(async () => {
        seen.push("accept all");
        await gate.promise;
      });
    }
    for (const action of reviewKeys) {
      expect(press(action)).toBeFalse();
      result.current[action]();
    }
    expect(seen).toEqual([name]);
    gate.resolve(undefined);
    await pending;
  },
);

test("an applying change claims all review keys without deciding or moving", () => {
  const seen: string[] = [];
  renderHook(() =>
    useReviewBarCommands({
      ...actions(false, (action) => {
        seen.push(action);
      }),
      availability: "busy",
      canDecide: false,
    }),
  );
  for (const action of reviewKeys) {
    expect(press(action)).toBeFalse();
    expect(document.dispatchEvent(reviewShortcut(action, true))).toBeFalse();
  }
  expect(seen).toEqual([]);
});
