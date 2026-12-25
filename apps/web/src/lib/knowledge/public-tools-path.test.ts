import { expect, test } from "bun:test";

import {
  isPublicToolDownloadPath,
  PUBLIC_TOOLS_CATALOGUE_PATH,
  PUBLIC_TOOLS_CONTRIBUTE_PATH,
  publicToolDownloadPath,
  publicToolInstallPath,
  publicToolPath,
} from "@/lib/knowledge/public-tools-path";

test("the published tools live under Knowledge", () => {
  // `/knowledge/tools` is an organization's own page; the list has its own.
  expect(PUBLIC_TOOLS_CATALOGUE_PATH).toBe("/knowledge/tools/catalogue");
  expect(PUBLIC_TOOLS_CONTRIBUTE_PATH).toBe("/knowledge/tools/contribute");
  expect(publicToolPath("sanctions")).toBe("/knowledge/tools/sanctions");
  expect(publicToolInstallPath("sanctions")).toBe(
    "/knowledge/tools/sanctions?install=1",
  );
  expect(publicToolDownloadPath("sanctions")).toBe(
    "/knowledge/tools/sanctions/download",
  );
});

test("only a tool's own download is a download address", () => {
  expect(isPublicToolDownloadPath(publicToolDownloadPath("sanctions"))).toBe(
    true,
  );
  for (const pathname of [
    "/download",
    "/tools/sanctions/download",
    "/knowledge/tools/download",
    "/knowledge/tools/sanctions",
    "/knowledge/tools/sanctions/more/download",
  ]) {
    expect(isPublicToolDownloadPath(pathname)).toBe(false);
  }
});
