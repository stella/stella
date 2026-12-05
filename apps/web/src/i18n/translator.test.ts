import { expect, test } from "bun:test";
import { IntlErrorCode } from "use-intl/core";
import type { IntlError } from "use-intl/core";

import { createTranslators } from "@/i18n/translator";

const recordingHandlers = () => {
  const errors: IntlError[] = [];
  return {
    errors,
    handlers: {
      onError: (error: IntlError) => {
        errors.push(error);
      },
      getMessageFallback: ({ key }: { key: string }) => `fallback:${key}`,
    },
  };
};

test("on the shell the full translator resolves core keys from the core domain", () => {
  const { errors, handlers } = recordingHandlers();
  const { full } = createTranslators({ status: "shell" }, handlers);

  expect(full("common.deleteConfirmDescription", { name: "Lease" })).toBe(
    'Are you sure you want to delete "Lease"? This action cannot be undone.',
  );
  expect(
    full.markup("common.export.formatDocx", {
      docx: (chunks) => `[${chunks}]`,
    }),
  ).toBe("Word document ([.docx])");
  expect(full.has("common.createdAt")).toBe(true);
  expect(full.raw("common.createdAt")).toBe("Created at {date}");
  expect(errors).toEqual([]);
});

test("on the shell the full translator reports a key outside core as missing", () => {
  const { errors, handlers } = recordingHandlers();
  const { full } = createTranslators({ status: "shell" }, handlers);

  expect(full("billing.addEntry")).toBe("fallback:billing.addEntry");
  expect(errors.map((error) => error.code)).toEqual([
    IntlErrorCode.MISSING_MESSAGE,
  ]);
});
