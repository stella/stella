import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { CLIPS_COPY_WINDOW_LABELS } from "../src/clipboard/clips-copy-routing";
import { NAMED_WINDOWS } from "../src/mainview/named-windows";

const DESKTOP_ROOT = path.join(import.meta.dir, "..");
const PAGES_DIRECTORY = "src/mainview";
const ENTRY_MODULE = `${PAGES_DIRECTORY}/main.tsx`;
const CAPABILITIES_DIRECTORY = "src-tauri/capabilities";
const COMMAND_MANIFEST = "src-tauri/src/command_manifest.rs";
/** The one constructor for windows, which `clippy.toml` enforces. */
const WINDOW_BUILDER = "app_window::builder(";
const WINDOW_BUILDER_OWNER = "src-tauri/src/app_window.rs";
/** The page every window without a static page of its own loads. */
const SHELL_PAGE = "index.html";
const SETTINGS_WINDOW = "main";

/**
 * Commands a module every window loads names, and calls only in the windows
 * the module itself lists. The list is the module's own, so the two cannot
 * differ; `clips-copy-routing.dom.test.ts` shows it does nothing elsewhere.
 */
const LABEL_GATED_COMMANDS: readonly {
  command: string;
  module: string;
  windows: ReadonlySet<string>;
}[] = [
  {
    command: "clipboard_copy_selection",
    module: "src/clipboard/clips-copy-routing.ts",
    windows: CLIPS_COPY_WINDOW_LABELS,
  },
];

/**
 * Files that name commands and that no window loads, each with its reason.
 * An entry fails as soon as a window loads its file.
 */
const FILES_OF_NO_WINDOW: ReadonlyMap<string, string> = new Map([
  [
    "src/mainview/LocalLinkedFoldersSection.tsx",
    "not shown yet: comes with its own change",
  ],
]);

/** Lets a page's drag strip move its window. */
const DRAG_PERMISSION = "core:window:allow-start-dragging";
const OVERLAY_TITLE_BAR = "TitleBarStyle::Overlay";

/**
 * The windows Rust opens with the macOS title bar under the page, keyed by
 * the module that builds each one. The page covers the native title bar, so
 * it draws the drag strip and its capability lets the strip move the window.
 */
const OVERLAY_TITLE_BAR_WINDOWS = {
  "src-tauri/src/activity_window.rs": {
    capability: "src-tauri/capabilities/activity.json",
    page: "src/activity/ActivityApp.tsx",
  },
  "src-tauri/src/clipboard_window.rs": {
    capability: "src-tauri/capabilities/clipboard-editor.json",
    page: "src/clipboard/ClipboardEditor.tsx",
  },
  "src-tauri/src/deep_link.rs": {
    capability: "src-tauri/capabilities/selfhost-connect-dialog.json",
    page: "src/mainview/selfhost-connect-dialog.html",
  },
  "src-tauri/src/lib.rs": {
    capability: "src-tauri/capabilities/default.json",
    page: "src/mainview/App.tsx",
  },
  "src-tauri/src/onboarding.rs": {
    capability: "src-tauri/capabilities/onboarding.json",
    page: "src/onboarding/OnboardingApp.tsx",
  },
  "src-tauri/src/pdf_signing.rs": {
    capability: "src-tauri/capabilities/pdf-sign-dialog.json",
    page: "src/mainview/pdf-sign-dialog.html",
  },
  "src-tauri/src/transcribe_window.rs": {
    capability: "src-tauri/capabilities/transcribe.json",
    page: "src/transcribe/TranscribeApp.tsx",
  },
} as const satisfies Record<string, { capability: string; page: string }>;

const overlayCapabilities: ReadonlySet<string> = new Set(
  Object.values(OVERLAY_TITLE_BAR_WINDOWS).map((window) => window.capability),
);

/** A page draws the shared strip, or, as a static page, the attribute. */
const DRAG_STRIP_PATTERN =
  /<WindowDragRegion \/>|\sdata-tauri-drag-region(?=[\s=>])/u;

/** Comments, which may mention `<main>` without drawing one. */
const COMMENT_PATTERN = /\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/[^\n]*/gu;
/** The window's height as a Tailwind class, and any other height. */
const FIXED_HEIGHT_PATTERN = /(?<![\w:-])h-dvh(?![\w-])/u;
const OTHER_HEIGHT_PATTERN = /(?<![\w-])(?:min-h-|max-h-|h-(?!dvh(?![\w-])))/u;

/** Each `<main ...>` opening tag in a page, braces and quotes balanced. */
const mainOpeningTags = (source: string) => {
  const code = source.replaceAll(COMMENT_PATTERN, "");
  const tags: string[] = [];
  for (const match of code.matchAll(/<main\b/gu)) {
    let depth = 0;
    let quote: string | null = null;
    let index = match.index + "<main".length;
    for (; index < code.length; index++) {
      const char = code.charAt(index);
      if (quote !== null) {
        if (char === quote) {
          quote = null;
        }
      } else if (char === '"' || char === "'" || char === "`") {
        quote = char;
      } else if (char === "{") {
        depth++;
      } else if (char === "}") {
        depth--;
      } else if (char === ">" && depth === 0) {
        break;
      }
    }
    tags.push(code.slice(match.index, index + 1));
  }
  return tags;
};

/**
 * The window buttons sit over the top of a page that covers its title bar,
 * so a page whose document scrolls slides its content, sticky headers
 * included, under them. Each `<main>` of such a page is a frame of the
 * window's height that never grows; what is long scrolls inside it, below
 * the strip. Any other height class anywhere in the tag, in any branch,
 * fails: the frame cannot depend on a condition.
 */
const fixedFrameViolations = (source: string) =>
  mainOpeningTags(source).filter(
    (tag) => !FIXED_HEIGHT_PATTERN.test(tag) || OTHER_HEIGHT_PATTERN.test(tag),
  );

const readSource = async (sourcePath: string, root = DESKTOP_ROOT) =>
  readFile(path.join(root, sourcePath), "utf-8");

const byName = (left: string, right: string) => left.localeCompare(right);

const permissionFor = (command: string) =>
  `allow-${command.replaceAll("_", "-")}`;

const COMMAND_REGISTRATION_PATTERN = /[=]>\s*"([a-z_]+)"/gu;
const COMMAND_LITERAL_PATTERN = /["'`]([a-z_]+)["'`]/gu;
const INVOKED_LITERAL_PATTERN = /\binvoke\(\s*["'`]([a-z_]+)["'`]/gu;

/** Every command name the native side registers. */
const registeredCommands = async (
  root = DESKTOP_ROOT,
): Promise<ReadonlySet<string>> =>
  new Set(
    [
      ...(await readSource(COMMAND_MANIFEST, root)).matchAll(
        COMMAND_REGISTRATION_PATTERN,
      ),
    ].flatMap(([, command]) => (command === undefined ? [] : [command])),
  );

/** Registered commands `source` names anywhere, also through a constant, and
 * any other name it invokes, which no capability can grant. */
const namedCommandsInSource = (
  source: string,
  registered: ReadonlySet<string>,
) => [
  ...new Set([
    ...[...source.matchAll(COMMAND_LITERAL_PATTERN)].flatMap(([, command]) =>
      command !== undefined && registered.has(command) ? [command] : [],
    ),
    ...[...source.matchAll(INVOKED_LITERAL_PATTERN)].flatMap(([, command]) =>
      command === undefined ? [] : [command],
    ),
  ]),
];

const INLINE_MODULE_PATTERN =
  /<script type="module">(?<source>[\s\S]*?)<\/script>/gu;

/** A page's inline module scripts, as modules beside the page. */
const inlineModules = (pagePath: string, page: string) =>
  [...page.matchAll(INLINE_MODULE_PATTERN)].map((match, index) => ({
    modulePath: `${pagePath}.${index}.js`,
    source: match.groups?.["source"] ?? "",
  }));

/** The commands a script or page names in code: comments and types, which
 * may mention one, are gone. */
const namedCommandsInFile = (
  filePath: string,
  source: string,
  registered: ReadonlySet<string>,
) => {
  const scripts = filePath.endsWith(".html")
    ? inlineModules(filePath, source)
    : [{ modulePath: filePath, source }];
  return scripts.flatMap(({ modulePath, source: script }) =>
    namedCommandsInSource(
      new Bun.Transpiler({
        loader: modulePath.endsWith("x") ? "tsx" : "ts",
      }).transformSync(script),
      registered,
    ),
  );
};

/** `modulePath`, which the bundler gives from the working directory, from the
 * root of the app. */
const pathInApp = (root: string, modulePath: string) => {
  const absolute = path.resolve(modulePath);
  const prefix = `${root}${path.sep}`;
  if (!absolute.startsWith(prefix)) {
    throw new TypeError(`${modulePath} is outside ${root}`);
  }
  return absolute.slice(prefix.length).replaceAll(path.sep, "/");
};

type WalkOptions = {
  root: string;
  /** Entry modules, absolute or from the root. */
  entries: readonly string[];
  /** Entries that are no files, by path: a page's inline scripts. */
  inline?: ReadonlyMap<string, string>;
  /** A module whose on-demand imports are other windows' screens. */
  branching?: string;
  registered: ReadonlySet<string>;
};

/**
 * What a window loads from `entries`: every static and dynamic import inside
 * the app, followed by the bundler and without the exports nothing uses. A
 * shared module therefore asks a window only for the commands of the parts
 * that window imports. Packages and assets call no command.
 */
const walk = async ({
  root,
  entries,
  inline = new Map(),
  branching,
  registered,
}: WalkOptions) => {
  const branchingPath =
    branching === undefined ? null : path.join(root, branching);
  const built = await Bun.build({
    entrypoints: entries.map((entry) => path.resolve(root, entry)),
    files: Object.fromEntries(
      [...inline].map(([entry, source]) => [path.join(root, entry), source]),
    ),
    metafile: true,
    packages: "external",
    plugins: [
      {
        name: "window-walk",
        setup: (build) => {
          build.onResolve({ filter: /./u }, ({ importer, kind, path: name }) =>
            (kind === "dynamic-import" && importer === branchingPath) ||
            (name.startsWith(".") &&
              /\.(?:css|json|png|svg|woff2)(?:\?.*)?$/u.test(name))
              ? { external: true, path: name }
              : undefined,
          );
        },
      },
    ],
    root,
    target: "browser",
  });
  if (built.metafile === undefined) {
    throw new TypeError("The bundler wrote no list of modules");
  }
  const texts = await Promise.all(
    built.outputs.map(async (output) => output.text()),
  );
  const modules = Object.values(built.metafile.outputs).flatMap(({ inputs }) =>
    Object.entries(inputs).flatMap(([modulePath, { bytesInOutput }]) =>
      bytesInOutput > 0 ? [pathInApp(root, modulePath)] : [],
    ),
  );
  return {
    commands: new Set(
      texts.flatMap((text) => namedCommandsInSource(text, registered)),
    ),
    modules: new Set(modules),
  };
};

type WindowWalk = Awaited<ReturnType<typeof walk>>;

const union = (walks: readonly WindowWalk[]): WindowWalk => ({
  commands: new Set(walks.flatMap(({ commands }) => [...commands])),
  modules: new Set(walks.flatMap(({ modules }) => [...modules])),
});

const SCREEN_PATTERN =
  /(?:^const (?<settings>SETTINGS_SCREEN)\b[^{]*|^ {2}"?(?<label>[\w-]+)"?: )\{\s*load: async \(\) => import\("(?<module>[^"]+)"\)/gmu;

/** The screen `main.tsx` loads for each window, by window label. */
const windowScreens = async (root: string) => {
  const source = await readSource(ENTRY_MODULE, root);
  const screens = new Map<string, string>();
  for (const { groups } of source.matchAll(SCREEN_PATTERN)) {
    const label =
      groups?.["settings"] === undefined ? groups?.["label"] : SETTINGS_WINDOW;
    const module = groups?.["module"];
    if (label !== undefined && module !== undefined) {
      screens.set(label, module);
    }
  }
  const onDemand = new Bun.Transpiler({ loader: "tsx" })
    .scanImports(source)
    .flatMap(({ kind, path: name }) =>
      kind === "dynamic-import" ? [name] : [],
    );
  const unread = onDemand.filter(
    (module) => ![...screens.values()].includes(module),
  );
  if (unread.length > 0) {
    throw new TypeError(
      `${ENTRY_MODULE} loads ${unread.join(", ")} for no window this test can name`,
    );
  }
  return screens;
};

type OpenedWindow = { label: string; openedBy: string; page: string };

/**
 * The windows Rust opens, read from every call of the one constructor:
 * manager, label (a literal or a constant) and page.
 */
const openedWindows = async (root: string): Promise<OpenedWindow[]> => {
  const sources = new Map<string, string>();
  for await (const file of new Bun.Glob("src-tauri/src/**/*.rs").scan(root)) {
    if (file !== WINDOW_BUILDER_OWNER) {
      sources.set(file, await readSource(file, root));
    }
  }
  const constants = new Map<string, Set<string>>();
  for (const source of sources.values()) {
    for (const [, name = "", value = ""] of source.matchAll(
      /\bconst (\w+): &str = "([^"]*)";/gu,
    )) {
      constants.set(name, (constants.get(name) ?? new Set()).add(value));
    }
  }
  return [...sources].flatMap(([openedBy, source]) =>
    source
      .split(WINDOW_BUILDER)
      .slice(1)
      .map((call) => {
        const [, name = "", page = ""] =
          /^\s*[^,]+,\s*([^,]+),\s*([\s\S]+?),\s*(?:crate::)?(?:app_window::)?WindowKind::/u.exec(
            call,
          ) ?? [];
        const literal = /^"([^"]+)"$/u.exec(name)?.[1];
        const values =
          literal === undefined
            ? [...(constants.get(name.split("::").at(-1) ?? "") ?? [])]
            : [literal];
        const [label] = values;
        if (label === undefined || values.length !== 1) {
          throw new TypeError(
            `${openedBy} opens a window whose label this test cannot read: ${name}`,
          );
        }
        // Settings asks its view for the page: the shell, at a fragment.
        const file =
          label === SETTINGS_WINDOW && page === "view.page()"
            ? SHELL_PAGE
            : /^(?:format!\()?"([\w-]+\.html)/u.exec(page)?.[1];
        if (file === undefined) {
          throw new TypeError(
            `${openedBy} opens ${label} at a page this test cannot read: ${page}`,
          );
        }
        return { label, openedBy, page: file };
      }),
  );
};

type SurveyedWindow = {
  /** Whether the page is static HTML, without the shell. */
  isStatic: boolean;
  label: string;
  /** Commands the window's page can call, with the modules naming each. */
  commands: ReadonlyMap<string, readonly string[]>;
  permissions: ReadonlySet<string>;
  capabilityPath: string;
};

type Survey = {
  windows: SurveyedWindow[];
  /** Windows, capabilities and files that do not belong together. */
  strays: string[];
};

/**
 * Every window of the app under `root` with what its page can call and what
 * its capability grants. The windows come from Rust, their capabilities from
 * the capability files, and their modules from the imports of their page.
 */
const surveyWindows = async (
  root = DESKTOP_ROOT,
  filesOfNoWindow = FILES_OF_NO_WINDOW,
): Promise<Survey> => {
  const registered = await registeredCommands(root);
  const [opened, screens, capabilityFiles] = await Promise.all([
    openedWindows(root),
    windowScreens(root),
    readdir(path.join(root, CAPABILITIES_DIRECTORY)),
  ]);
  const strays: string[] = [];
  const capabilities = new Map<
    string,
    { capabilityPath: string; permissions: ReadonlySet<string> }
  >();
  for (const file of capabilityFiles.toSorted(byName)) {
    const capabilityPath = `${CAPABILITIES_DIRECTORY}/${file}`;
    const capability: unknown = JSON.parse(
      await readSource(capabilityPath, root),
    );
    const permissions = capabilityPermissions(capability, capabilityPath);
    for (const label of capabilityWindows(capability, capabilityPath)) {
      if (capabilities.has(label)) {
        strays.push(`${capabilityPath}: ${label} has a second capability`);
      }
      capabilities.set(label, { capabilityPath, permissions });
      if (!opened.some((window) => window.label === label)) {
        strays.push(`${capabilityPath}: no window ${label} is opened`);
      }
    }
  }
  for (const label of screens.keys()) {
    if (!opened.some((window) => window.label === label)) {
      strays.push(`${ENTRY_MODULE}: no window ${label} is opened`);
    }
  }

  const shell = await walk({
    root,
    entries: [ENTRY_MODULE],
    branching: ENTRY_MODULE,
    registered,
  });
  const reached = new Set<string>();
  const windows: SurveyedWindow[] = [];
  for (const { label, openedBy, page } of opened) {
    const capability = capabilities.get(label);
    const screen = screens.get(label);
    if (capability === undefined) {
      strays.push(`${openedBy}: window ${label} has no capability`);
      continue;
    }
    if (page === SHELL_PAGE && screen === undefined) {
      strays.push(`${openedBy}: window ${label} has no screen`);
      continue;
    }
    if (page !== SHELL_PAGE && screen !== undefined) {
      strays.push(`${openedBy}: window ${label} never shows its screen`);
      continue;
    }
    let loaded: WindowWalk;
    if (screen === undefined) {
      const pagePath = `${PAGES_DIRECTORY}/${page}`;
      const inline = new Map(
        inlineModules(pagePath, await readSource(pagePath, root)).map(
          ({ modulePath, source }) => [modulePath, source],
        ),
      );
      loaded = await walk({
        root,
        entries: [...inline.keys()],
        inline,
        registered,
      });
      reached.add(pagePath);
    } else {
      const entry = Bun.resolveSync(
        screen,
        path.join(root, path.dirname(ENTRY_MODULE)),
      );
      loaded = union([
        shell,
        await walk({
          root,
          entries: [entry],
          registered,
        }),
      ]);
    }
    const naming = new Map<string, string[]>(
      [...loaded.commands].map((command) => [command, []]),
    );
    for (const modulePath of loaded.modules) {
      reached.add(modulePath);
      if (await Bun.file(path.join(root, modulePath)).exists()) {
        for (const command of namedCommandsInFile(
          modulePath,
          await readSource(modulePath, root),
          registered,
        )) {
          naming.get(command)?.push(modulePath);
        }
      }
    }
    for (const { command, module, windows: callers } of LABEL_GATED_COMMANDS) {
      // Named by any other module too, the command still needs its grant.
      if (!callers.has(label) && naming.get(command)?.join(",") === module) {
        naming.delete(command);
      }
    }
    windows.push({
      ...capability,
      commands: naming,
      isStatic: screen === undefined,
      label,
    });
  }

  const unloaded = new Set(filesOfNoWindow.keys());
  for await (const file of new Bun.Glob("src/**/*.{html,js,jsx,ts,tsx}").scan(
    root,
  )) {
    if (reached.has(file)) {
      if (filesOfNoWindow.has(file)) {
        strays.push(`${file}: a window loads it, yet it is listed as unloaded`);
      }
      continue;
    }
    const commands = namedCommandsInFile(
      file,
      await readSource(file, root),
      registered,
    );
    if (commands.length > 0 && !unloaded.delete(file)) {
      strays.push(
        `${file}: no window loads it, yet it names ${commands.join(", ")}`,
      );
    }
  }
  for (const file of unloaded) {
    if (!reached.has(file)) {
      strays.push(`${file}: listed as unloaded, yet it names no command`);
    }
  }
  return { windows, strays };
};

/** The commands a window's page can call and its capability lacks. */
const missingGrants = ({
  commands,
  permissions,
}: Pick<SurveyedWindow, "commands" | "permissions">) =>
  [...commands.keys()]
    .map(permissionFor)
    .filter((permission) => !permissions.has(permission))
    .toSorted(byName);

// Tauri takes a permission either as its identifier or as an object that
// carries the identifier with a scope.
const permissionIdentifier = (
  permission: unknown,
  capabilityPath: string,
): string => {
  if (typeof permission === "string") {
    return permission;
  }
  if (
    typeof permission === "object" &&
    permission !== null &&
    "identifier" in permission &&
    typeof permission.identifier === "string"
  ) {
    return permission.identifier;
  }
  throw new TypeError(
    `${capabilityPath} has a permission without an identifier: ${JSON.stringify(permission)}`,
  );
};

const capabilityPermissions = (
  capability: unknown,
  capabilityPath: string,
): Set<string> => {
  if (
    typeof capability !== "object" ||
    capability === null ||
    !("permissions" in capability) ||
    !Array.isArray(capability.permissions)
  ) {
    throw new TypeError(`Invalid Tauri capability: ${capabilityPath}`);
  }
  return new Set(
    capability.permissions.map((permission: unknown) =>
      permissionIdentifier(permission, capabilityPath),
    ),
  );
};

const capabilityWindows = (
  capability: unknown,
  capabilityPath: string,
): string[] => {
  if (
    typeof capability !== "object" ||
    capability === null ||
    !("windows" in capability) ||
    !Array.isArray(capability.windows)
  ) {
    throw new TypeError(`${capabilityPath} names no windows`);
  }
  return capability.windows.map(String);
};

const grantedCommands = async (capabilityPath: string) =>
  capabilityPermissions(
    JSON.parse(await readSource(capabilityPath)),
    capabilityPath,
  );

const pluginPermissions = (permissions: ReadonlySet<string>) =>
  [...permissions].filter(
    (permission) => permission.includes(":") && !permission.startsWith("core:"),
  );

/** A small app of two windows, each with its own screen. */
const FIXTURE_FILES = {
  [COMMAND_MANIFEST]:
    'a::get_a => "get_a",\nb::get_b => "get_b",\nc::get_c => "get_c",',
  "src-tauri/src/windows.rs": `
const PANEL_LABEL: &str = "panel";
app_window::builder(app, "main", "index.html", WindowKind::App);
app_window::builder(app, PANEL_LABEL, "index.html", WindowKind::Panel);`,
  [`${CAPABILITIES_DIRECTORY}/default.json`]:
    '{ "windows": ["main"], "permissions": ["allow-get-a"] }',
  [`${CAPABILITIES_DIRECTORY}/panel.json`]:
    '{ "windows": ["panel"], "permissions": ["allow-get-b"] }',
  [ENTRY_MODULE]: `
const SETTINGS_SCREEN: WindowScreen = {
  load: async () => import("./App"),
};
const NAMED_WINDOW_SCREENS = {
  panel: {
    load: async () => import("./Panel"),
  },
};
console.log(SETTINGS_SCREEN, NAMED_WINDOW_SCREENS);`,
  "src/mainview/App.tsx": `
import { getA } from "./shared";
export default () => getA();`,
  "src/mainview/Panel.tsx": `
import { getB } from "./shared";
export default () => getB();`,
  "src/mainview/shared.ts": `
import { invoke } from "@tauri-apps/api/core";
export const getA = () => invoke("get_a");
const COMMAND = "get_b";
export const getB = () => invoke(COMMAND);`,
} as const satisfies Record<string, string>;

const surveyFixture = async (
  changes: Readonly<Record<string, string>>,
  filesOfNoWindow: ReadonlyMap<string, string> = new Map(),
) => {
  // The bundler reports real paths, and macOS links its temporary directory.
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "window-capabilities-"),
  );
  try {
    for (const [file, source] of Object.entries({
      ...FIXTURE_FILES,
      ...changes,
    })) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await Bun.write(path.join(root, file), source);
    }
    const { strays, windows } = await surveyWindows(root, filesOfNoWindow);
    return {
      missing: Object.fromEntries(
        windows.map((window) => [window.label, missingGrants(window)]),
      ),
      strays,
    };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

describe("window Tauri capabilities", () => {
  test("the main webview has no plugin command authority", async () => {
    const permissions = await grantedCommands(
      "src-tauri/capabilities/default.json",
    );
    expect(pluginPermissions(permissions)).toEqual([]);
  });

  test("plugin authority counts in both permission entry shapes", () => {
    const capabilityPath = "fixture.json";
    expect(
      pluginPermissions(
        capabilityPermissions(
          {
            permissions: [
              "core:default",
              "allow-get-state",
              "updater:default",
              { identifier: "opener:allow-open-url", allow: [{ url: "*" }] },
              { identifier: "core:window:allow-close" },
            ],
          },
          capabilityPath,
        ),
      ),
    ).toEqual(["updater:default", "opener:allow-open-url"]);
    expect(() =>
      capabilityPermissions({ permissions: [{ allow: [] }] }, capabilityPath),
    ).toThrow(`${capabilityPath} has a permission without an identifier`);
  });

  test("every window, capability and command file belongs together", async () => {
    const { strays, windows } = await surveyWindows();
    expect(strays).toEqual([]);
    const labels = windows
      .filter(({ isStatic }) => !isStatic)
      .map(({ label }) => label);
    expect(labels.toSorted(byName)).toEqual(
      [SETTINGS_WINDOW, ...NAMED_WINDOWS].toSorted(byName),
    );
    // Each window's own code is reached, not the shell alone.
    for (const { commands, isStatic, label } of windows) {
      expect(commands.size, label).toBeGreaterThan(1);
      expect(commands.has("account_record_use"), label).toBe(!isStatic);
    }
  });

  test("every window is granted each command its page can call", async () => {
    const { windows } = await surveyWindows();
    expect(
      Object.fromEntries(
        windows.map((window) => [window.label, missingGrants(window)]),
      ),
    ).toEqual(Object.fromEntries(windows.map(({ label }) => [label, []])));
  });

  test("a static prompt is granted nothing its page does not call", async () => {
    const { windows } = await surveyWindows();
    const prompts = windows.filter(({ isStatic }) => isStatic);
    expect(prompts.length).toBeGreaterThan(0);
    for (const { capabilityPath, commands, permissions } of prompts) {
      // Equality, not containment: a prompt that reaches the user outside the
      // app's own window earns no permission it does not use.
      expect([...permissions].toSorted(byName), capabilityPath).toEqual(
        [
          ...[...commands.keys()].map(permissionFor),
          ...(overlayCapabilities.has(capabilityPath) ? [DRAG_PERMISSION] : []),
        ].toSorted(byName),
      );
    }
  });

  test("a label-gated command is granted to the windows its module lists", async () => {
    const { windows } = await surveyWindows();
    for (const { command, windows: callers } of LABEL_GATED_COMMANDS) {
      expect(
        windows
          .filter(({ permissions }) => permissions.has(permissionFor(command)))
          .map(({ label }) => label)
          .toSorted(byName),
      ).toEqual([...callers].toSorted(byName));
    }
  });

  test("a window asks only for the commands of what it imports", async () => {
    expect(await surveyFixture({})).toEqual({
      missing: { main: [], panel: [] },
      strays: [],
    });
  });

  test("a command deep in a window's imports needs its grant", async () => {
    const { missing } = await surveyFixture({
      "src/mainview/Panel.tsx":
        'export default async () => (await import("./deep")).getC();',
      "src/mainview/deep.ts": `
import { invoke } from "@tauri-apps/api/core";
const COMMANDS = ["get_c"] as const;
export const getC = () => invoke(COMMANDS[0]);`,
    });
    expect(missing).toEqual({ main: [], panel: ["allow-get-c"] });
  });

  test("a capability of a window nobody opens is caught", async () => {
    const { strays } = await surveyFixture({
      [`${CAPABILITIES_DIRECTORY}/extra.json`]:
        '{ "windows": ["extra"], "permissions": ["allow-get-c"] }',
    });
    expect(strays).toEqual([
      `${CAPABILITIES_DIRECTORY}/extra.json: no window extra is opened`,
    ]);
  });

  test("a new window without a capability or a screen is caught", async () => {
    const opened = {
      "src-tauri/src/extra.rs":
        'app_window::builder(app, "extra", "index.html", WindowKind::App);',
    };
    expect((await surveyFixture(opened)).strays).toEqual([
      "src-tauri/src/extra.rs: window extra has no capability",
    ]);
    expect(
      (
        await surveyFixture({
          ...opened,
          [`${CAPABILITIES_DIRECTORY}/extra.json`]:
            '{ "windows": ["extra"], "permissions": [] }',
        })
      ).strays,
    ).toEqual(["src-tauri/src/extra.rs: window extra has no screen"]);
  });

  test("a window whose label cannot be read is caught", async () => {
    expect(
      String(
        await rejectionOf(
          surveyFixture({
            "src-tauri/src/extra.rs":
              'app_window::builder(app, label(), "index.html", WindowKind::App);',
          }),
        ),
      ),
    ).toContain("opens a window whose label this test cannot read");
  });

  test("a new file that names a command and no window loads is caught", async () => {
    const { strays } = await surveyFixture({
      "src/mainview/Orphan.tsx": `
import { invoke } from "@tauri-apps/api/core";
export const Orphan = () => invoke("get_c");`,
      // A comment or a type mentions a command without calling it.
      "src/mainview/orphan-types.ts":
        '/** What "get_c" takes. */\nexport type Command = "get_c";',
    });
    expect(strays).toEqual([
      "src/mainview/Orphan.tsx: no window loads it, yet it names get_c",
    ]);
  });

  test("a file listed as unloaded is caught once a window loads it", async () => {
    const file = "src/mainview/Later.tsx";
    const listed = new Map([[file, "not shown yet"]]);
    const later = {
      [file]: `
import { invoke } from "@tauri-apps/api/core";
export const Later = () => invoke("get_a");`,
    };
    expect((await surveyFixture(later, listed)).strays).toEqual([]);
    expect(
      (
        await surveyFixture(
          {
            ...later,
            "src/mainview/App.tsx":
              'export { Later as default } from "./Later";',
          },
          listed,
        )
      ).strays,
    ).toEqual([`${file}: a window loads it, yet it is listed as unloaded`]);
    expect((await surveyFixture({}, listed)).strays).toEqual([
      `${file}: listed as unloaded, yet it names no command`,
    ]);
  });

  test("every window under its title bar is registered with its drag strip", async () => {
    const glob = new Bun.Glob("src-tauri/src/**/*.rs");
    const overlayModules: string[] = [];
    for await (const modulePath of glob.scan({ cwd: DESKTOP_ROOT })) {
      const source = await readSource(modulePath);
      const count = source.split(OVERLAY_TITLE_BAR).length - 1;
      if (count > 0) {
        // One registration per window: a second one in a module would need
        // its own entry.
        expect({ count, modulePath }).toEqual({ count: 1, modulePath });
        overlayModules.push(modulePath);
      }
    }
    expect(overlayModules.toSorted(byName)).toEqual(
      Object.keys(OVERLAY_TITLE_BAR_WINDOWS).toSorted(byName),
    );
  });

  test.each(Object.entries(OVERLAY_TITLE_BAR_WINDOWS))(
    "%s window can be dragged by its page",
    async (_modulePath, { capability, page }) => {
      const source = await readSource(page);
      expect(DRAG_STRIP_PATTERN.test(source)).toBe(true);
      const permissions = await grantedCommands(capability);
      expect(permissions.has(DRAG_PERMISSION)).toBe(true);
    },
  );

  test.each(
    Object.values(OVERLAY_TITLE_BAR_WINDOWS)
      .map(({ page }) => page)
      .filter((page) => page.endsWith(".tsx")),
  )("%s never scrolls under the window buttons", async (page) => {
    const source = await readSource(page);
    expect(mainOpeningTags(source).length).toBeGreaterThan(0);
    expect(fixedFrameViolations(source)).toEqual([]);
  });

  test("a page whose document can scroll is caught", () => {
    const fixed = [
      '<main className="bg-background flex h-dvh">',
      '<main\n  aria-label="Activity review"\n  className={cn(\n    "flex h-dvh flex-col",\n    mac ? "pt-10" : "pt-6",\n  )}\n>',
      '<main style={{ inset: 0 }} className="h-dvh" />',
      '{/* A <main> mentioned in a comment draws nothing. */}\n<main className="h-dvh">',
    ];
    for (const source of fixed) {
      expect(fixedFrameViolations(source)).toEqual([]);
    }
    for (const source of [
      '<main className="bg-background min-h-dvh">',
      '<main className="flex h-dvh min-h-dvh">',
      '<main className={cn("flex h-dvh", grows && "min-h-dvh")}>',
      '<main className={cn("h-dvh", "h-auto")}>',
      "<main className={shell}>",
      '<main className="flex flex-col">',
    ]) {
      expect(fixedFrameViolations(source)).toEqual([source]);
    }
    // A tag with nothing but a comment in front is still read.
    expect(mainOpeningTags('// <main>\n<main className="h-dvh">')).toEqual([
      '<main className="h-dvh">',
    ]);
  });

  test("a page without its drag strip or permission is caught", () => {
    expect(DRAG_STRIP_PATTERN.test('<main className="pt-10">')).toBe(false);
    expect(DRAG_STRIP_PATTERN.test("<div data-tauri-drag-region-x>")).toBe(
      false,
    );
    expect(
      capabilityPermissions(
        { permissions: ["allow-activity-get-day"] },
        "fixture.json",
      ).has(DRAG_PERMISSION),
    ).toBe(false);
  });
});
