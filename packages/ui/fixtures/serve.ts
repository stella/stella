import { readdirSync } from "node:fs";
import path from "node:path";
import { panic } from "better-result";

import type { FixtureTitle } from "../src/components/fixtures/setup-heading.fixture";

const compileCss = (file: string): string => {
  const result = Bun.spawnSync(["bun", "--bun", "tailwindcss", "-i", file]);
  if (!result.success) {
    return panic(`Tailwind CSS failed for ${file}:\n${result.stderr.toString()}`);
  }
  return result.stdout.toString();
};

const fixtures = new Bun.Glob("src/**/*.fixture.html");
const { outputs } = await Bun.build({
  entrypoints: Array.from(fixtures.scanSync(".")),
  root: ".",
  target: "browser",
  splitting: true,
  plugins: [
    {
      name: "fixture-styles",
      setup(build) {
        build.onLoad({ filter: /\.fixture\.css$/u }, ({ path: file }) => ({
          contents: compileCss(file),
          loader: "css",
        }));
      },
    },
  ],
});

/** Where each app keeps the texts of its setup. */
const SETUP_TEXTS = [
  {
    file: (lang: string) => `apps/web/src/i18n/namespaces/${lang}/auth.json`,
    group: "onboarding",
  },
  {
    file: (lang: string) => `apps/desktop/src/i18n/langs/${lang}.json`,
    group: "onboarding",
  },
  {
    file: (lang: string) => `apps/mobile/src/i18n/langs/${lang}.json`,
    group: "signIn",
  },
] as const;

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const TITLE_KEY = /^title|Title$/u;

/** The texts under a node whose key names a title. */
const titlesIn = (node: unknown): string[] =>
  typeof node === "object" && node !== null
    ? Object.entries(node).flatMap(([key, value]) =>
        typeof value === "string" && TITLE_KEY.test(key)
          ? [value]
          : titlesIn(value),
      )
    : [];

/** Every title of the apps' setup, in every language. A spec that read these
 *  files itself would run on every change to a component. */
const setupTitles = async (): Promise<FixtureTitle[]> => {
  const languages = readdirSync(
    path.join(REPO_ROOT, "apps/web/src/i18n/namespaces"),
  );
  const titles = await Promise.all(
    languages.flatMap((lang) =>
      SETUP_TEXTS.map(async ({ file, group }) => {
        const texts: unknown = await Bun.file(
          path.join(REPO_ROOT, file(lang)),
        ).json();
        const setup =
          typeof texts === "object" && texts !== null
            ? new Map<string, unknown>(Object.entries(texts)).get(group)
            : undefined;
        const found = titlesIn(setup);
        return found.length > 0
          ? found.map((title) => ({ lang, title }))
          : panic(`${file(lang)} names no setup title`);
      }),
    ),
  );
  return titles.flat();
};

const message = (catalog: unknown, key: string): string => {
  let value = catalog;
  for (const part of key.split(".")) {
    if (typeof value !== "object" || value === null) {
      return panic(`Missing toast message: ${key}`);
    }
    value = new Map<string, unknown>(Object.entries(value)).get(part);
  }
  return typeof value === "string" ? value : panic(`Missing toast message: ${key}`);
};

// Exercise the longest desktop actions with the actual translated copy.
const toastSamples = async () => {
  const root = path.join(REPO_ROOT, "apps/web/src/i18n/namespaces");
  return Promise.all(
    readdirSync(root).map(async (lang) => {
      const files: unknown = await Bun.file(path.join(root, lang, "workspaces.json")).json();
      const settings: unknown = await Bun.file(path.join(root, lang, "settings.json")).json();
      const office = {
        title: message(files, "workspaces.files.desktopEdit.action"),
        description: message(files, "workspaces.files.desktopEdit.editLocallyPrompt"),
      };
      return {
        lang,
        samples: [
          // Keep the former full-sentence action as a long-label stress case.
          ...["editNone", "download", "connect", "update"].map((key) => ({
            ...office,
            label: message(files, `workspaces.files.desktopGate.${key}`),
          })),
          {
            title: message(settings, "settings.account.desktopAccountConflict"),
            label: message(settings, "settings.account.desktopSwitchAccount"),
          },
        ],
      };
    }),
  );
};

Bun.serve({
  hostname: "127.0.0.1",
  port: 4174,
  routes: {
    ...Object.fromEntries(
      outputs.map((file) => [
        path.posix.join("/", file.path),
        // Browser module scripts require a JavaScript MIME type. Bun.file
        // infers it from the output extension without opening a file.
        new Response(file, {
          headers: { "Content-Type": Bun.file(file.path).type },
        }),
      ]),
    ),
    "/toast-samples.json": async () => Response.json(await toastSamples()),
    "/setup-titles.json": async () => Response.json(await setupTitles()),
  },
  fetch: () => new Response("Not found", { status: 404 }),
});
