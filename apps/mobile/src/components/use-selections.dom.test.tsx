import { afterAll, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/" });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useSelections } = await import("@/components/use-selections");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterAll(async () => {
  await unregisterDomEnvironment();
});

const Selected = ({ signInId }: { signInId: string | undefined }) => {
  const { select, selections } = useSelections(signInId);
  return (
    <button
      onClick={() => {
        select("matter", { name: "Confidential", workspaceId: "m1" });
      }}
      type="button"
    >
      {selections.matter?.name ?? "nothing"}
    </button>
  );
};

test("another sign-in starts with nothing selected", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const shownTo = async (signInId: string | undefined) => {
    await act(async () => {
      root.render(<Selected signInId={signInId} />);
    });
    return container.textContent;
  };
  expect(await shownTo("first")).toBe("nothing");
  await act(async () => {
    container.querySelector("button")?.click();
  });
  expect(await shownTo("first")).toBe("Confidential");
  expect(await shownTo(undefined)).toBe("nothing");
  expect(await shownTo("second")).toBe("nothing");
  await act(async () => {
    root.unmount();
  });
});
