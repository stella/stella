import { expect, test } from "bun:test";

import {
  libraryJurisdictionName,
  presentLibraryEditionStatus,
} from "@/features/library/library-presentation";
import { getFormatter, useI18nStore } from "@/i18n/i18n-store";

test("names any country, the Union and the Council of Europe, and keeps an unknown value", async () => {
  await useI18nStore.getState().loadMessages("cs");
  const nameOf = (jurisdiction: string) =>
    libraryJurisdictionName(getFormatter(), jurisdiction);
  expect(nameOf("CZE")).toBe("Česko");
  expect(nameOf("DEU")).toBe("Německo");
  expect(nameOf("FRA")).toBe("Francie");
  expect(nameOf("fra")).toBe("Francie");
  expect(nameOf("FR")).toBe("Francie");
  expect(nameOf("France")).toBe("Francie");
  expect(nameOf("EU")).toBe("Evropská unie");
  expect(nameOf("COE")).toBe("Rada Evropy");
  expect(nameOf("Lex Marina")).toBe("Lex Marina");
  expect(nameOf("QQQ")).toBe("QQQ");
});

test("a reading that did not finish names what people can still read", () => {
  const labelOf = (
    activeRevisionId: string | null,
    status: "failed" | "incomplete",
  ) => presentLibraryEditionStatus({ activeRevisionId, reading: { status } });
  expect(labelOf(null, "failed")).toEqual({
    markStatus: "failed",
    label: "internalLibrary.statusNotRead",
  });
  expect(labelOf(null, "incomplete")).toEqual({
    markStatus: "failed",
    label: "internalLibrary.statusPartlyRead",
  });
  const readAgainFailed = {
    markStatus: "failed",
    label: "internalLibrary.statusReadAgainFailed",
  } as const;
  expect(labelOf("active", "failed")).toEqual(readAgainFailed);
  expect(labelOf("active", "incomplete")).toEqual(readAgainFailed);
});
