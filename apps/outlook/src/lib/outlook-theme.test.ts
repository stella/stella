import { afterEach, describe, expect, test } from "bun:test";

import { followOutlookTheme, isDarkBackground } from "@/lib/outlook-theme";

afterEach(() => {
  Reflect.deleteProperty(globalThis, "Office");
});

/** An Outlook in one theme, and a way to change it. */
const installOffice = ({
  background,
  version,
}: {
  background: string | undefined;
  version: string;
}) => {
  const handlers = new Map<string, (event: unknown) => void>();
  Reflect.set(globalThis, "Office", {
    context: {
      mailbox: {
        addHandlerAsync: (type: string, handler: (event: unknown) => void) => {
          handlers.set(type, handler);
        },
      },
      officeTheme:
        background === undefined
          ? undefined
          : { bodyBackgroundColor: background },
      requirements: {
        isSetSupported: (name: string, wanted: string) =>
          name === "Mailbox" && Number(wanted) <= Number(version),
      },
    },
    EventType: { OfficeThemeChanged: "officeThemeChanged" },
    onReady: async () => await Promise.resolve(),
  });
  return (next: string) =>
    handlers.get("officeThemeChanged")?.({
      officeTheme: { bodyBackgroundColor: next },
    });
};

describe("isDarkBackground", () => {
  test("tells Outlook's dark backgrounds from its light ones", () => {
    for (const dark of ["#000000", "#292929", "1f1f1f", "#262626"]) {
      expect(isDarkBackground(dark)).toBe(true);
    }
    for (const light of ["#FFFFFF", "#faf9f8", "E6E6E6"]) {
      expect(isDarkBackground(light)).toBe(false);
    }
  });

  test("takes an unreadable color for a light one", () => {
    for (const color of ["", "black", "#000", undefined, null, 0]) {
      expect(isDarkBackground(color)).toBe(false);
    }
  });
});

describe("followOutlookTheme", () => {
  test("starts in Outlook's theme and changes with it", () => {
    const change = installOffice({ background: "#292929", version: "1.14" });
    const reports: boolean[] = [];
    followOutlookTheme((isDark) => {
      reports.push(isDark);
    });
    change("#FFFFFF");
    change("#292929");
    expect(reports).toEqual([true, false, true]);
  });

  test("stays light where Outlook does not report its theme", () => {
    for (const host of [
      { background: "#292929", version: "1.13" },
      { background: undefined, version: "1.14" },
    ]) {
      installOffice(host);
      const reports: boolean[] = [];
      followOutlookTheme((isDark) => {
        reports.push(isDark);
      });
      expect(reports).not.toContain(true);
    }
  });
});
