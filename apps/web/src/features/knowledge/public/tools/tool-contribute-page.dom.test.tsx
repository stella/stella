import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/tools/contribute" });

const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ToolContributeContent } =
  await import("@/features/knowledge/public/tools/tool-contribute-page");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

test("every field of the proposal keeps what is typed into it, letter by letter", () => {
  render(
    <IntlProvider locale="en" messages={messages}>
      <ToolContributeContent />
    </IntlProvider>,
  );
  const typed = {
    "Skill name": "Lease review",
    Slug: "lease-check",
    Description: "Reviews a lease.",
    "Author name": "Irena Kalina",
    "Author URL (optional)": "https://author.example",
    [messages.publicTools.contribute.form.repoLabel]: "example/skills",
    [messages.publicTools.contribute.form.directoryLabel]: "lease",
    [messages.publicTools.contribute.form.revLabel]: "abc123",
  };
  for (const [name, text] of Object.entries(typed)) {
    const field = screen.getByRole("textbox", { name });
    for (let length = 1; length <= text.length; length += 1) {
      fireEvent.change(field, { target: { value: text.slice(0, length) } });
    }
  }
  for (const [name, text] of Object.entries(typed)) {
    expect(screen.getByRole("textbox", { name })).toHaveProperty("value", text);
  }
});
