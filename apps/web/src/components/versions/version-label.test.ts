import { expect, test } from "bun:test";
import { createTranslator } from "use-intl/core";

import cs from "@/i18n/namespaces/cs/workspaces.json";
import it from "@/i18n/namespaces/it/workspaces.json";

import { versionDisplayLabel } from "./version-label";

const czech = createTranslator({ locale: "cs", messages: cs });
const italian = createTranslator({ locale: "it", messages: it });

test("the same stored restoration is shown in each reader's language", () => {
  const version = { label: "Restored from v12", versionNumber: 14 };
  expect(versionDisplayLabel(version, italian)).toBe(
    "Ripristinata dalla versione 12",
  );
  expect(versionDisplayLabel(version, czech)).toBe("Obnoveno z verze 12");
  expect(version.label).toBe("Restored from v12");
});

test("only complete labels naming earlier versions are translated", () => {
  for (const label of [
    null,
    "Final version",
    "Restored from v1 (amended)",
    "Not Restored from v1",
    "Restored from v0",
    "Restored from v02",
    "Restored from v3",
    "Restored from v4",
    "Restored from v9007199254740992",
    `Restored from v${"9".repeat(400)}`,
  ]) {
    expect(versionDisplayLabel({ label, versionNumber: 3 }, italian)).toBe(
      label,
    );
  }
});
