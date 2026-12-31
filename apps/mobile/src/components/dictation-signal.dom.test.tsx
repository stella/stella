import type { PropsWithChildren } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { plugin } from "bun";
import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

plugin({
  name: "dictation-status",
  setup: (build) => {
    build.onResolve(
      { filter: /^@stll\/ui\/(?:text|composer-frame)$/u },
      ({ path }) => ({
        path: fileURLToPath(
          new URL(
            `../../../../packages/ui/src/components/${path.slice("@stll/ui/".length)}.native.tsx`,
            import.meta.url,
          ),
        ),
      }),
    );
  },
});
void mock.module("react-native", () => ({
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
  View: ({
    children,
    className,
    onLayout,
  }: PropsWithChildren<{ className: string; onLayout?: unknown }>) => (
    <div className={className} data-measured={onLayout ? "draft" : undefined}>
      {children}
    </div>
  ),
  Text: ({
    children,
    accessibilityLiveRegion,
  }: PropsWithChildren<{ accessibilityLiveRegion: string }>) => (
    <span data-live={accessibilityLiveRegion}>{children}</span>
  ),
  StyleSheet: { absoluteFill: {} },
}));
void mock.module("expo", () => ({
  requireOptionalNativeModule: () => ({}),
  requireNativeView:
    () =>
    ({ level }: { level: number }) => <span data-meter={level} />,
}));
const { ComposerFrame } = await import("@stll/ui/composer-frame");
const { DictationSignal } = await import("./dictation-signal");

test("the meter stays above one live caption and disappears during transcription", () => {
  const active = renderToStaticMarkup(
    <DictationSignal status="0:14" warning={false} level={0.75} />,
  );
  expect(active).toContain('data-meter="0.75"');
  expect(active.indexOf("data-meter")).toBeLessThan(active.indexOf("0:14"));
  expect(active.match(/data-live="polite"/gu)).toHaveLength(1);
  const quiet = renderToStaticMarkup(
    <DictationSignal status="No sound" warning level={0} />,
  );
  expect(quiet).toContain("No sound");
  expect(quiet).toContain('data-meter="0"');
  const pending = renderToStaticMarkup(
    <DictationSignal status="Transcribing" warning={false} level={undefined} />,
  );
  expect(pending).not.toContain("data-meter");
  expect(pending).toContain("Transcribing");
});

test("the recording caption cannot be mistaken for a second line of draft text", () => {
  const render = (recording: boolean) =>
    renderToStaticMarkup(
      <ComposerFrame
        empty
        inlineStatus={recording}
        stature="compact"
        ring="none"
        leading="Cancel"
        trailing="Finish"
        text={
          recording ? (
            <DictationSignal status="Listening" warning={false} level={0.5} />
          ) : (
            "Draft"
          )
        }
      />,
    );
  const recording = render(true);
  expect(recording).not.toContain('data-measured="draft"');
  expect(recording.indexOf("Cancel")).toBeLessThan(
    recording.indexOf("Listening"),
  );
  expect(recording.indexOf("Listening")).toBeLessThan(
    recording.indexOf("Finish"),
  );
  expect(render(false)).toContain('data-measured="draft"');
});
