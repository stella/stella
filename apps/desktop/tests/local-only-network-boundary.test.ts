import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  ACTIVITY_NETWORK_MODULES,
  isFeatureModule,
  LOCAL_ONLY_FEATURES,
  LOCAL_ONLY_GATE_MODULES,
  LOCAL_ONLY_SHARED_MODULES,
} from "./local-only-features";

const NATIVE_SOURCE = path.join(import.meta.dir, "../src-tauri/src");
const NETWORK_PATTERN =
  /\b(?:hyper|ureq|surf)::|\b(?:tokio|std)::net::|\b(?:TcpStream|UdpSocket|ToSocketAddrs)\b/u;

const featureDataReference = (id: string) =>
  new RegExp(
    `(?:\\b(?:use|mod)\\s+[^;]*\\b${id}(?:_\\w+)?\\b|\\b${id}(?:_\\w+)?::)`,
    "u",
  );

const readNative = async (file: string) =>
  readFile(path.join(NATIVE_SOURCE, file), "utf-8");

const nativeFiles = async () =>
  (await readdir(NATIVE_SOURCE)).filter((file) => file.endsWith(".rs"));

const expectNoNetwork = (file: string, source: string) => {
  // URL parsing is local; the rest of reqwest is outside this boundary.
  const withoutUrlImport = source.replaceAll("use reqwest::Url;", "");
  expect(withoutUrlImport, file).not.toMatch(/\breqwest\b/u);
  expect(source, file).not.toMatch(NETWORK_PATTERN);
};

const expectFixedMessageLogs = (file: string, source: string) => {
  expect(source, file).not.toMatch(
    /\buse\s+(?:tracing|log)\b|#\[[^\]]*\binstrument\b/u,
  );
  expect(source, file).not.toMatch(
    /(?<!::)\b(?:trace|debug|info|warn|error|println|eprintln|dbg)!/u,
  );
  for (const log of source.matchAll(
    /(?:tracing|log)::(?:trace|debug|info|warn|error)!\([\s\S]*?\);/gu,
  )) {
    expect(log[0], file).toMatch(
      /^(?:tracing|log)::(?:trace|debug|info|warn|error)!\(\s*"(?:\\.|[^"\\{}])*"\s*,?\s*\);$/u,
    );
  }
};

describe("local-only network boundary", () => {
  test("fixed-message logging rejects aliases and captured error payloads", () => {
    expectFixedMessageLogs(
      "fixed",
      'tracing::warn!("activity day is unreadable");',
    );
    for (const source of [
      'let payload = &segment.window_title; tracing::warn!(?payload, "debug");',
      'tracing::warn!("window: {title}");',
      'tracing::warn!(error = %error, "activity day is unreadable");',
      'use tracing::warn; warn!("{}", document);',
      'println!("{}", document);',
      "#[tracing::instrument] fn capture(document: String) {}",
    ]) {
      expect(() => expectFixedMessageLogs("captured", source)).toThrow(
        /Expected|expect|Received/u,
      );
    }
  });
  test.each(LOCAL_ONLY_FEATURES.map((feature) => [feature.id, feature]))(
    "%s modules do not construct network clients or reach the gate fetch",
    async (_id, feature) => {
      const files = [
        ...(await nativeFiles()).filter((file) =>
          isFeatureModule(feature, file),
        ),
        ...feature.nativeModules.map(({ file }) => file),
      ];
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const source = await readNative(file);
        expectNoNetwork(file, source);
        for (const gate of LOCAL_ONLY_GATE_MODULES) {
          expect(source, file).not.toContain(path.basename(gate, ".rs"));
        }
      }
    },
  );

  test("the shared local-only machinery has no network code", async () => {
    const files = await nativeFiles();
    for (const file of LOCAL_ONLY_SHARED_MODULES) {
      expect(files).toContain(file);
      expectNoNetwork(file, await readNative(file));
    }
  });

  test("the gate fetch never touches a local-only feature's data", async () => {
    for (const file of LOCAL_ONLY_GATE_MODULES) {
      const source = await readNative(file);
      for (const feature of LOCAL_ONLY_FEATURES) {
        expect(source, file).not.toMatch(featureDataReference(feature.id));
      }
      expect(source, file).not.toMatch(/\b(?:local_store|LocalCaller)\b/u);
    }
  });

  test("the data boundary detects qualified, grouped, and aliased imports", () => {
    for (const feature of LOCAL_ONLY_FEATURES) {
      for (const source of [
        `use crate::${feature.id} as private_data;`,
        `use crate::{account::StoredLinkedAccount, ${feature.id}_store::Store};`,
        `crate::${feature.id}::read();`,
      ]) {
        expect(source).toMatch(featureDataReference(feature.id));
      }
      expect("use crate::types::DesktopAccountCredential;").not.toMatch(
        featureDataReference(feature.id),
      );
    }
  });

  test("activity and pin network owners cannot access recorded data", async () => {
    for (const file of [...ACTIVITY_NETWORK_MODULES, "pin_transport.rs"]) {
      const source = await readNative(file);
      for (const feature of LOCAL_ONLY_FEATURES) {
        expect(source, file).not.toMatch(featureDataReference(feature.id));
      }
      expect(source, file).not.toMatch(
        /\b(?:Activity\w*|RawSegment|Segment|ProposedBlock|DayFile|local_store|foreground_app|idle_time|desktop_telemetry)\b/u,
      );
    }
  });

  test.each(
    LOCAL_ONLY_FEATURES.filter(
      (feature) => feature.telemetry === "fixedCodes",
    ).map((feature) => [feature.id, feature]),
  )(
    "%s reports fixed error codes only, never what it recorded",
    async (_id, feature) => {
      const featureFiles = [
        ...new Set([
          ...(await nativeFiles()).filter((name) =>
            isFeatureModule(feature, name),
          ),
          ...feature.nativeModules.map(({ file }) => file),
          ...feature.commandOwners.map(({ module }) => path.basename(module)),
        ]),
      ];
      expect(featureFiles.length).toBeGreaterThan(0);
      for (const file of featureFiles) {
        const source = await readNative(file);
        expect(source, file).not.toMatch(
          /\b(?:desktop_telemetry|DesktopTelemetry)\b/u,
        );
      }
      for (const file of featureFiles) {
        const source = await readNative(file);
        expectFixedMessageLogs(file, source);
        if (
          feature.nativeModules.some(
            (module) => module.file === file && module.logging === "none",
          )
        ) {
          expect(source, file).not.toMatch(
            /\b(?:println|eprintln|dbg)!|\b(?:tracing|log)::/u,
          );
        }
      }
      const frontendModules = Object.values(feature.windowModules).flat();
      expect(frontendModules.length).toBeGreaterThan(0);
      for (const module of frontendModules) {
        const source = await readFile(
          path.join(import.meta.dir, "..", module),
          "utf-8",
        );
        expect(source, module).not.toMatch(/\bdescribeError\b|\bdetail\s*:/u);
      }
    },
  );
});
