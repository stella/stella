import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildCatalogs,
  checkNamespaces,
  LOADER_MODULE_FILE,
  renderLoaderModule,
  splitCatalogs,
} from "./i18n-namespaces";

const withTempI18n = async (fn: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(path.join(tmpdir(), "i18n-namespaces-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("i18n-namespaces", () => {
  test("splits and rebuilds catalogs losslessly", async () => {
    await withTempI18n(async (dir) => {
      await mkdir(path.join(dir, "langs"), { recursive: true });
      await Bun.write(
        path.join(dir, "namespaces.json"),
        JSON.stringify(
          { billing: "billing", chat: "chat", common: "core" },
          null,
          2,
        ),
      );
      const en = {
        billing: { title: "Billing" },
        chat: { send: "Send" },
        common: { ok: "OK" },
      };
      const cs = {
        billing: { title: "Fakturace" },
        chat: { send: "Odeslat" },
        common: { ok: "OK" },
      };
      await Bun.write(
        path.join(dir, "langs/en.json"),
        `${JSON.stringify(en, null, 2)}\n`,
      );
      await Bun.write(
        path.join(dir, "langs/cs.json"),
        `${JSON.stringify(cs, null, 2)}\n`,
      );

      const splitResult = await splitCatalogs(dir);
      expect(splitResult).toEqual({ locales: 2, written: 6 });
      expect(await checkNamespaces(dir)).toEqual([]);

      // The first build adds only the loader module; the catalogs match
      expect(await buildCatalogs(dir)).toEqual({ locales: 2, written: 1 });
      // Rebuild is idempotent when content already matches
      const buildResult = await buildCatalogs(dir);
      expect(buildResult).toEqual({ locales: 2, written: 0 });

      // Remove built langs and verify full rebuild
      await rm(path.join(dir, "langs"), { recursive: true, force: true });
      const rebuilt = await buildCatalogs(dir);
      expect(rebuilt).toEqual({ locales: 2, written: 3 });
      expect(await Bun.file(path.join(dir, "langs/en.json")).json()).toEqual(
        en,
      );
      expect(await Bun.file(path.join(dir, "langs/cs.json")).json()).toEqual(
        cs,
      );
    });
  });

  test("checkNamespaces flags misplaced and duplicate namespaces", async () => {
    await withTempI18n(async (dir) => {
      await mkdir(path.join(dir, "namespaces/en"), { recursive: true });
      await Bun.write(
        path.join(dir, "namespaces.json"),
        JSON.stringify({ chat: "chat", common: "core" }, null, 2),
      );
      await Bun.write(
        path.join(dir, "namespaces/en/chat.json"),
        JSON.stringify({ chat: { a: "A" }, common: { b: "B" } }, null, 2),
      );
      await Bun.write(
        path.join(dir, "namespaces/en/core.json"),
        JSON.stringify({ common: { b: "B" } }, null, 2),
      );

      const errors = await checkNamespaces(dir);
      expect(errors.some((e) => e.includes("belongs in core.json"))).toBe(true);
      expect(
        errors.some((e) =>
          e.includes('duplicate top-level namespace "common"'),
        ),
      ).toBe(true);
    });
  });

  test("the loader module imports every locale and domain the manifest names", () => {
    const source = renderLoaderModule(
      { billing: "billing", common: "core", errors: "core", aiChat: "ai-chat" },
      ["cs", "en"],
    );
    const imports = [...source.matchAll(/import\("([^"]+)"\)/gu)].map(
      (match) => match[1],
    );
    expect(imports).toEqual(
      ["cs", "en"].flatMap((locale) =>
        ["ai-chat", "billing", "core"].map(
          (domain) => `../namespaces/${locale}/${domain}.json`,
        ),
      ),
    );
    expect(source).toContain(
      'export const MESSAGE_DOMAINS = ["ai-chat", "billing", "core"] as const;',
    );
    expect(source).toContain('  "errors": "core",');
    expect(source).toContain("return { ...aiChat, ...billing, ...core };");
  });

  test("the loader module needs the source locale that types it", () => {
    expect(() => renderLoaderModule({ common: "core" }, ["cs"])).toThrow(
      'Expected a "en" namespace directory',
    );
  });

  test("build writes the loader module beside the catalogs", async () => {
    await withTempI18n(async (dir) => {
      await mkdir(path.join(dir, "namespaces/en"), { recursive: true });
      await Bun.write(
        path.join(dir, "namespaces.json"),
        JSON.stringify({ common: "core" }),
      );
      await Bun.write(
        path.join(dir, "namespaces/en/core.json"),
        JSON.stringify({ common: { ok: "OK" } }),
      );
      await buildCatalogs(dir);
      expect(
        await Bun.file(path.join(dir, "langs", LOADER_MODULE_FILE)).text(),
      ).toBe(renderLoaderModule({ common: "core" }, ["en"]));
    });
  });
});
