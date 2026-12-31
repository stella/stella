import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { LOCAL_ONLY_FEATURES } from "./local-only-features";

const NATIVE_ROOT = path.join(import.meta.dir, "../src-tauri");
const WINDOW_OWNER = "src/app_window.rs";
const CALLER_OWNER = "src/local_window.rs";

const featureCases = LOCAL_ONLY_FEATURES.map(
  (feature) => [feature.id, feature] as const,
);

const permissionPrefix = (commandPrefix: string) =>
  `allow-${commandPrefix.replaceAll("_", "-")}`;

const readNative = async (relativePath: string) =>
  readFile(path.join(NATIVE_ROOT, relativePath), "utf-8");

const parseJson = (source: string): unknown => JSON.parse(source);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringArray = (value: unknown, label: string) => {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new TypeError(`${label} must be a string array`);
  }
  return value;
};

const capabilities = async () => {
  const directory = path.join(NATIVE_ROOT, "capabilities");
  const files = (await readdir(directory)).filter((file) =>
    file.endsWith(".json"),
  );
  return Promise.all(
    files.map(async (file) => {
      const capability = parseJson(
        await readFile(path.join(directory, file), "utf-8"),
      );
      if (!isRecord(capability)) {
        throw new TypeError(`Invalid capability: ${file}`);
      }
      return { capability, file };
    }),
  );
};

const tauriConfig = async () => {
  const config = parseJson(await readNative("tauri.conf.json"));
  const app = isRecord(config) ? config["app"] : undefined;
  if (!isRecord(config) || !isRecord(app)) {
    throw new TypeError("Invalid tauri.conf.json");
  }
  return { app, plugins: config["plugins"] };
};

const cspDirectives = (csp: string) =>
  new Map(
    csp
      .split(";")
      .map((directive) => directive.trim().split(/\s+/u))
      .filter((tokens) => tokens.length > 0 && tokens[0] !== "")
      .map(([name = "", ...sources]) => [name, sources]),
  );

/** CSP fetch directives that fall back to `default-src` when absent. */
const effectiveSources = (
  directives: Map<string, string[]>,
  directive: string,
) => directives.get(directive) ?? directives.get("default-src") ?? [];

const commandFunctions = (source: string) =>
  [
    ...source.matchAll(
      /#\[tauri::command\]\s*pub (?:async )?fn (\w+)\(([\s\S]*?)\)\s*(?:->|\{)/gu,
    ),
  ].map((match) => ({ name: match[1] ?? "", parameters: match[2] ?? "" }));

const commandPermission = (command: string) =>
  `allow-${command.replaceAll("_", "-")}`;

/** Every command a feature's owner modules declare. */
const featureCommands = async (feature: (typeof LOCAL_ONLY_FEATURES)[number]) =>
  (
    await Promise.all(
      feature.commandOwners.map(async ({ module }) =>
        commandFunctions(await readNative(module)).map(({ name }) => name),
      ),
    )
  ).flat();

describe("local-only data stays in the feature's own windows", () => {
  test("activity clipboard access is confined to the explicit copy command", async () => {
    const files = (await readdir(path.join(NATIVE_ROOT, "src"))).filter(
      (file) =>
        file === "activity.rs" ||
        (file.startsWith("activity_") && file.endsWith(".rs")),
    );
    expect(files).toContain("activity_commands.rs");
    for (const file of files) {
      const source = await readNative(`src/${file}`);
      if (file !== "activity_commands.rs") {
        expect(source, file).not.toMatch(
          /\bclipboard::|\bwrite_plain_text\b|\buse[^;]*\bclipboard\b/u,
        );
        continue;
      }
      const copyCommand =
        /#\[tauri::command\]\s*pub fn activity_copy_text\([^)]*\)[^{]*\{[\s\S]*?\n\}/gu;
      const matches = [...source.matchAll(copyCommand)];
      expect(matches).toHaveLength(1);
      expect(matches.at(0)?.[0]).toContain(
        "crate::clipboard::write_plain_text(text)",
      );
      expect(source.replaceAll(copyCommand, ""), file).not.toMatch(
        /\bclipboard::|\bwrite_plain_text\b|\buse[^;]*\bclipboard\b/u,
      );
    }
  });

  test("confirmed draft entry modules cannot access the clipboard", async () => {
    for (const file of ["time_entry_commands.rs", "time_entry_submit.rs"]) {
      const source = await readNative(`src/${file}`);
      expect(source, file).not.toMatch(
        /\bclipboard\b|\bwrite_plain_text\b|\bClipboard\w*\b|\barboard\b|\bwrite_text\b|\bset_text\b/u,
      );
    }
  });

  test("no capability is granted to a remote origin", async () => {
    for (const { capability, file } of await capabilities()) {
      expect(capability, file).not.toHaveProperty("remote");
      expect(stringArray(capability["windows"], file).length).toBeGreaterThan(
        0,
      );
      expect(capability, file).not.toHaveProperty("webviews");
    }
  });

  test.each(featureCases)(
    "%s commands are granted only to its windows",
    async (_id, feature) => {
      const owned = new Set(
        (await featureCommands(feature)).map(commandPermission),
      );
      const windows = new Set<string>(feature.windows);
      let grants = 0;
      for (const { capability, file } of await capabilities()) {
        const permissions = stringArray(capability["permissions"], file);
        const granted = permissions.filter((permission) =>
          owned.has(permission),
        );
        if (granted.length === 0) {
          continue;
        }
        grants += granted.length;
        for (const window of stringArray(capability["windows"], file)) {
          expect(windows, file).toContain(window);
        }
      }
      expect(grants).toBeGreaterThan(0);
    },
  );

  test("every granted local-only command belongs to a feature's owner module", async () => {
    const prefixes = LOCAL_ONLY_FEATURES.flatMap((feature) =>
      feature.commandOwners.flatMap((owner) =>
        owner.prefixes.map(permissionPrefix),
      ),
    );
    const owned = new Set(
      (await Promise.all(LOCAL_ONLY_FEATURES.map(featureCommands)))
        .flat()
        .map(commandPermission),
    );
    for (const { capability, file } of await capabilities()) {
      for (const permission of stringArray(capability["permissions"], file)) {
        if (prefixes.some((prefix) => permission.startsWith(prefix))) {
          expect(owned, `${file}: ${permission}`).toContain(permission);
        }
      }
    }
  });

  test("the Settings window reaches activity settings, never the timeline", async () => {
    const featureById = (id: string) => {
      const feature = LOCAL_ONLY_FEATURES.find(
        (candidate) => candidate.id === id,
      );
      if (!feature) {
        throw new TypeError(`Missing local-only feature: ${id}`);
      }
      return feature;
    };
    const settings = await featureCommands(featureById("activity_settings"));
    const timeline = await featureCommands(featureById("activity"));
    const capability = parseJson(await readNative("capabilities/default.json"));
    if (!isRecord(capability)) {
      throw new TypeError("Invalid default capability");
    }
    expect(stringArray(capability["windows"], "default.json")).toEqual([
      "main",
    ]);
    const granted = new Set(
      stringArray(capability["permissions"], "default.json"),
    );
    expect(timeline).toContain("activity_get_day");
    for (const command of timeline) {
      expect(granted, command).not.toContain(commandPermission(command));
    }
    expect(granted).toContain(commandPermission("activity_get_settings"));
    expect(settings).toContain("activity_get_settings");
    for (const command of [
      "activity_get_matter_rule_preview_day",
      "activity_preview_scoped_exclusion",
      "activity_set_scoped_exclusion",
    ]) {
      expect(settings).toContain(command);
      expect(granted).toContain(commandPermission(command));
    }
    expect(settings).not.toContain("activity_get_day");
  });

  test("the Settings window reaches clipboard settings, never the history", async () => {
    const featureById = (id: string) => {
      const feature = LOCAL_ONLY_FEATURES.find(
        (candidate) => candidate.id === id,
      );
      if (!feature) {
        throw new TypeError(`Missing local-only feature: ${id}`);
      }
      return feature;
    };
    const settings = await featureCommands(featureById("clipboard_settings"));
    const history = await featureCommands(featureById("clipboard"));
    const capability = parseJson(await readNative("capabilities/default.json"));
    if (!isRecord(capability)) {
      throw new TypeError("Invalid default capability");
    }
    const granted = new Set(
      stringArray(capability["permissions"], "default.json"),
    );
    expect(history).toContain("clipboard_get_snapshot");
    for (const command of history) {
      expect(granted, command).not.toContain(commandPermission(command));
    }
    expect(settings).toContain("clipboard_get_settings");
    expect(settings).not.toContain("clipboard_get_snapshot");
    for (const command of settings) {
      expect(granted, command).toContain(commandPermission(command));
    }
  });

  test.each(featureCases)(
    "every %s command requires a verified caller",
    async (_id, feature) => {
      // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the desktop's native side is Rust and cannot run here
      const manifest = await readNative("src/command_manifest.rs");
      const caller = new RegExp(`\\b_?caller: ${feature.callerType}\\b`, "u");
      for (const owner of feature.commandOwners) {
        const module = path.basename(owner.module, ".rs");
        const manifestCommands = [
          ...manifest.matchAll(new RegExp(`${module}::(\\w+) =>`, "gu")),
        ].flatMap((match) => (match[1] ? [match[1]] : []));
        const commands = commandFunctions(await readNative(owner.module));

        expect(commands.length).toBeGreaterThan(0);
        expect(commands.map(({ name }) => name).toSorted()).toEqual(
          manifestCommands.toSorted(),
        );
        for (const { name, parameters } of commands) {
          expect(
            owner.prefixes.some((prefix) => name.startsWith(prefix)),
            name,
          ).toBe(true);
          expect(parameters, name).toMatch(caller);
        }
      }
    },
  );

  test("every local caller type is a listed local-only feature", async () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the desktop's native side is Rust and cannot run here
    const source = await readNative(CALLER_OWNER);
    const callers = [
      ...source.matchAll(/pub type (\w+Caller) = LocalCaller<\w+>;/gu),
    ].flatMap((match) => (match[1] ? [match[1]] : []));
    expect(callers.toSorted()).toEqual(
      LOCAL_ONLY_FEATURES.map((feature) => feature.callerType).toSorted(),
    );
  });

  test("the command scan sees a command without a caller", () => {
    const commands = commandFunctions(
      [
        "#[tauri::command]",
        "pub fn clipboard_a(caller: ClipboardCaller, id: String) -> Result<(), String> {}",
        "#[tauri::command]",
        "pub async fn clipboard_b(",
        "  id: String,",
        "  state: State<'_, ClipboardAppState>,",
        ") {}",
      ].join("\n"),
    );
    expect(commands.map(({ name }) => name)).toEqual([
      "clipboard_a",
      "clipboard_b",
    ]);
    expect(commands[1]?.parameters).not.toMatch(
      /\b_?caller: ClipboardCaller\b/u,
    );
  });

  test("windows load bundled pages through the one origin-locked builder", async () => {
    const sources = (await readdir(path.join(NATIVE_ROOT, "src"))).filter(
      (file) => file.endsWith(".rs"),
    );
    expect(sources).toContain(path.basename(WINDOW_OWNER));
    for (const file of sources) {
      const source = await readNative(`src/${file}`);
      expect(source, file).not.toMatch(
        /WebviewUrl::(?:External|CustomProtocol)/u,
      );
      if (`src/${file}` === WINDOW_OWNER) {
        expect(source).toContain(".on_navigation(");
        expect(source).toContain("NewWindowResponse::Deny");
        continue;
      }
      expect(source, file).not.toMatch(
        /\bWebview(?:Window)?Builder::(?:new|from_config)\b/u,
      );
    }
    const clippy = await readNative("clippy.toml");
    for (const constructor of [
      "tauri::webview::WebviewWindowBuilder::new",
      "tauri::webview::WebviewWindowBuilder::from_config",
      "tauri::webview::WebviewBuilder::new",
      "tauri::webview::WebviewBuilder::from_config",
    ]) {
      expect(clippy).toContain(`path = "${constructor}"`);
    }
  });

  test("the app config declares no window, global API or CSP relaxation", async () => {
    const { app } = await tauriConfig();
    expect(app["windows"]).toEqual([]);
    expect(app["withGlobalTauri"]).toBe(false);
    const security = app["security"];
    if (!isRecord(security)) {
      throw new TypeError("app.security is required");
    }
    expect(Object.keys(security).toSorted()).toEqual(["csp"]);
    const csp = security["csp"];
    if (typeof csp !== "string") {
      throw new TypeError("app.security.csp must be a string");
    }

    const directives = cspDirectives(csp);
    // The Markdown editor parses in WebAssembly, which needs its own token; it
    // does not let a page evaluate JavaScript strings.
    expect(effectiveSources(directives, "script-src")).toEqual([
      "'self'",
      "'wasm-unsafe-eval'",
    ]);
    // The app's own commands, and no other address. Without them Tauri falls
    // back to a text channel that turns every byte body into a list of numbers.
    expect(effectiveSources(directives, "connect-src")).toEqual([
      "'self'",
      "ipc:",
      "http://ipc.localhost",
    ]);
    for (const directive of [
      "font-src",
      "media-src",
      "worker-src",
      "manifest-src",
      "child-src",
    ]) {
      expect(effectiveSources(directives, directive), directive).toEqual([
        "'self'",
      ]);
    }
    expect(effectiveSources(directives, "img-src").toSorted()).toEqual(
      ["'self'", "data:"].toSorted(),
    );
    for (const directive of [
      "object-src",
      "base-uri",
      "form-action",
      "frame-src",
      "frame-ancestors",
    ]) {
      expect(directives.get(directive), directive).toEqual(["'none'"]);
    }
  });

  test("updates install only when signed by the pinned key over https", async () => {
    const { plugins } = await tauriConfig();
    const updater = isRecord(plugins) ? plugins["updater"] : undefined;
    if (!isRecord(updater)) {
      throw new TypeError("plugins.updater is required");
    }
    expect(Object.keys(updater).toSorted()).toEqual([
      "endpoints",
      "pubkey",
      "requireSignedVersion",
    ]);
    expect(typeof updater["pubkey"]).toBe("string");
    expect(String(updater["pubkey"]).length).toBeGreaterThan(0);
    expect(updater["requireSignedVersion"]).toBe(true);
    const endpoints = stringArray(updater["endpoints"], "endpoints");
    expect(endpoints.length).toBeGreaterThan(0);
    for (const endpoint of endpoints) {
      expect(new URL(endpoint).protocol).toBe("https:");
    }
  });
});
