import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { expect, mock, test } from "bun:test";

type NativeProps = {
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessible?: boolean;
  children?: ReactNode;
};

const NativeView = ({
  accessibilityLabel,
  accessibilityRole,
  accessible,
  children,
}: NativeProps) => (
  <div
    data-accessible={accessible}
    data-name={accessibilityLabel}
    data-role={accessibilityRole}
  >
    {children}
  </div>
);

await mock.module("react-native", () => ({
  ActivityIndicator: () => null,
  Pressable: ({ children }: NativeProps) => (
    <button type="button">{children}</button>
  ),
  ScrollView: NativeView,
  Text: ({ children }: NativeProps) => <span>{children}</span>,
  View: NativeView,
}));

const { SetupCover } = await import("./setup-cover.native");

const REASON = "Read, scan and ask about any document.";

const renderCover = (notice?: ReactNode) =>
  renderToStaticMarkup(
    <SetupCover
      backdrop={null}
      header={null}
      insets={{ bottom: 0, top: 0 }}
      notice={notice}
      picture={null}
      primary={{ label: "Continue", onAct: () => undefined }}
      reason={REASON}
      title="Your matters, wherever you are"
    />,
  );

test("a phone's title is one heading, set clause by clause", () => {
  expect(renderCover()).toContain(
    '<div data-accessible="true" data-name="Your matters, wherever you are" data-role="header"><span>Your matters,</span><span>wherever you are</span></div>',
  );
});

test("a notice stands where the reason does, so the picture keeps its height", () => {
  expect(renderCover()).toContain(REASON);
  const noticed = renderCover("Your session ended.");
  expect(noticed).toContain("Your session ended.");
  expect(noticed).not.toContain(REASON);
});
