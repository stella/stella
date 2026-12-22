import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import type { SkillBuildRelocation } from "@stll/api-contract/skill-build";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { SkillBuildFiles } = await import("./skill-build-files");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const paths = [
  { path: "references", type: "folder" },
  { path: "references/terms.md", type: "file" },
] as const;

type Use = Parameters<typeof SkillBuildFiles>[0]["use"];

const mount = (use: Use) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <SkillBuildFiles notes={new Map()} paths={paths} use={use} />
    </IntlProvider>,
  );

const row = (name: string) =>
  screen.getByRole("button", { name: new RegExp(`^${name}`, "u") });

test.each([{}, { metaKey: true }, { shiftKey: true }])(
  "a click with %j opens a saved file and selects nothing",
  (modifiers) => {
    const onOpen = mock(() => undefined);
    mount({ type: "saved", onOpen });
    fireEvent.click(row("terms.md"), modifiers);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(row("terms.md").hasAttribute("aria-pressed")).toBe(false);
    fireEvent.click(row("references"), modifiers);
    expect(screen.queryByText("terms.md")).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(1);
  },
);

test("a click on a proposed file renames it", async () => {
  const onRelocate = mock(async (_relocation: SkillBuildRelocation) => true);
  mount({ type: "proposal", onRelocate });
  fireEvent.click(row("terms.md"));
  const input = screen.getByRole("textbox", { name: messages.common.rename });
  fireEvent.change(input, { target: { value: "conditions.md" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() =>
    expect(onRelocate.mock.calls).toEqual([
      [{ from: "references/terms.md", to: "references/conditions.md" }],
    ]),
  );
  await waitFor(() =>
    expect(screen.queryByRole("textbox") === null).toBe(true),
  );
});
