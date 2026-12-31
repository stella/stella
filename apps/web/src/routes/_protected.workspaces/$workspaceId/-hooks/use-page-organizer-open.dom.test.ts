import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000" });

const { cleanup, renderHook } = await import("@testing-library/react");
const { usePageOrganizerOpen } = await import("./use-page-organizer-open");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const CURRENT = {
  fieldId: "field-1",
  isAskedFor: true,
  isCurrentVersion: true,
};
const show = (initialProps: typeof CURRENT) =>
  renderHook(usePageOrganizerOpen, { initialProps });

test("a link to an older version opens no organizer", () => {
  expect(show({ ...CURRENT, isCurrentVersion: false }).result.current).toBe(
    false,
  );
});

test("arranged pages stay when someone else saves a version", () => {
  const { result, rerender } = show(CURRENT);
  rerender({ ...CURRENT, isCurrentVersion: false });
  expect(result.current).toBe(true);
});

test("a closed organizer does not open again on the older version", () => {
  const { result, rerender } = show(CURRENT);
  rerender({ ...CURRENT, isAskedFor: false });
  rerender({ ...CURRENT, isCurrentVersion: false });
  expect(result.current).toBe(false);
});

test("an organizer open on one file does not open on an older one", () => {
  const { result, rerender } = show(CURRENT);
  rerender({ ...CURRENT, fieldId: "field-0", isCurrentVersion: false });
  expect(result.current).toBe(false);
});
