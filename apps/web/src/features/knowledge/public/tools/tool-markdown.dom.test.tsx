import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/tools/example" });

const { cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ToolMarkdown } =
  await import("@/features/knowledge/public/tools/tool-markdown");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const BODY = "# Lease review\n\nCheck the term first.";

test.each([
  [
    "Unix lines",
    `---\nname: lease-review\nlicense: Apache-2.0\n---\n\n${BODY}`,
  ],
  [
    "Windows lines",
    `---\r\nname: lease-review\r\nlicense: Apache-2.0\r\n---\r\n\r\n${BODY}`,
  ],
  ["no frontmatter", BODY],
])(
  "a tool's page shows its text without the metadata (%s)",
  async (_, file) => {
    render(
      <IntlProvider locale="en" messages={messages}>
        <ToolMarkdown markdown={file} />
      </IntlProvider>,
    );
    expect(await screen.findByText("Check the term first.")).toBeTruthy();
    expect(
      screen.getAllByRole("heading").map(({ textContent }) => textContent),
    ).toEqual([messages.publicTools.content, "Lease review"]);
    expect(screen.queryByText(/Apache-2\.0/u)).toBeNull();
  },
);
