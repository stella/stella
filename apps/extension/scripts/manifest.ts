import { panic } from "better-result";
import { readFileSync } from "node:fs";

import {
  buildTrustsLoopback,
  createStellaOriginTrust,
  parseTrustedOriginList,
} from "../src/lib/trusted-origin";

export type ExtensionBuildMode =
  "development" | "e2e" | "production" | "staging";

export const EXTENSION_ICONS = {
  16: "icon/16.png",
  32: "icon/32.png",
  48: "icon/48.png",
  128: "icon/128.png",
} as const;

export const EXTENSION_OUTPUT_DIRS: Record<ExtensionBuildMode, string> = {
  development: "chrome-mv3-dev",
  e2e: "chrome-mv3-e2e",
  production: "chrome-mv3",
  staging: "chrome-mv3-staging",
};

type ExtensionVersion = {
  /** Numeric version accepted by Chrome (`X.Y.Z`). */
  readonly chromeVersion: string;
  /** Full product release version including any prerelease suffix. */
  readonly releaseVersion: string;
};

export const readExtensionVersion = (): ExtensionVersion => {
  const releaseVersion = readFileSync(
    new URL("../../../VERSION", import.meta.url),
    "utf-8",
  ).trim();
  if (!/^\d+\.\d+\.\d+(?:-(?:rc|beta|alpha)\.\d+)?$/u.test(releaseVersion)) {
    panic("Extension version must come from a valid product release VERSION");
  }
  // Chrome accepts only numeric versions; prerelease builds retain their label.
  const chromeVersion = releaseVersion.replace(/-.*$/u, "");
  return { chromeVersion, releaseVersion };
};

export type ExtensionManifest = {
  readonly manifest_version: 3;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly version_name?: string;
  readonly default_locale: string;
  readonly minimum_chrome_version: string;
  readonly icons: typeof EXTENSION_ICONS;
  readonly permissions: readonly string[];
  readonly optional_permissions: readonly string[];
  readonly optional_host_permissions: readonly string[];
  readonly content_security_policy: {
    readonly extension_pages: string;
  };
  readonly action: {
    readonly default_popup: string;
    readonly default_title: string;
  };
  readonly background: {
    readonly service_worker: string;
  };
  readonly content_scripts: readonly [
    {
      readonly matches: readonly string[];
      readonly js: readonly [string];
    },
  ];
};

type BuildManifestOptions = {
  readonly mode: ExtensionBuildMode;
  readonly rawOrigins: string | undefined;
  readonly version?: ExtensionVersion;
};

export const buildExtensionManifest = ({
  mode,
  rawOrigins,
  version = readExtensionVersion(),
}: BuildManifestOptions): ExtensionManifest => {
  const trust = createStellaOriginTrust({
    hostedOrigins: parseTrustedOriginList(rawOrigins, mode),
    trustLoopback: buildTrustsLoopback(mode),
  });

  return {
    manifest_version: 3,
    name: "__MSG_extensionName__",
    description: "__MSG_extensionDescription__",
    version: version.chromeVersion,
    ...(version.releaseVersion === version.chromeVersion
      ? {}
      : { version_name: version.releaseVersion }),
    default_locale: "en",
    // Response-header conditions for the download block need Chrome 128.
    minimum_chrome_version: "128",
    icons: EXTENSION_ICONS,
    // `alarms` wakes the worker to reconnect to stella desktop.
    // `offscreen` keeps a shown PDF's bytes as a blob address for its save.
    permissions: [
      "activeTab",
      "alarms",
      "declarativeNetRequest",
      "offscreen",
      "scripting",
      "storage",
    ],
    // Granted with website access in one prompt: cancelling downloads a
    // controlled page starts from script, and tracing which page opened a
    // new tab or which frame started a download. `nativeMessaging` is asked
    // for on its own, by members who run coding agents with stella desktop.
    optional_permissions: ["downloads", "nativeMessaging", "webNavigation"],
    optional_host_permissions: ["https://*/*"],
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'",
    },
    action: {
      default_popup: "popup.html",
      default_title: "__MSG_extensionName__",
    },
    background: {
      service_worker: "background.js",
    },
    content_scripts: [
      {
        matches: [...trust.contentScriptMatches],
        js: ["content-scripts/bridge.js"],
      },
    ],
  };
};
