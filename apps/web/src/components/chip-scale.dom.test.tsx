import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { LandmarkIcon } = await import("@stll/ui/icons");
const { SkillMark } = await import("@stll/ui/skill-mark");
const { AttachmentChip } = await import("@/components/chat/attachment-chip");
const { ChatAttachmentChip, ChatCommandChip } =
  await import("@/components/chat/chat-draft-attachment-chips");
const { InlinePill } = await import("@/components/inline-pill");
const { UnscannedContentMark } =
  await import("@/components/inspector/unscanned-content-notice");
const {
  CHIP_ATTACHMENT_ACTION_CLASS,
  CHIP_HEIGHT_CLASS,
  CHIP_ICON_CLASS,
  CHIP_TILE_CLASS,
  CHIP_TOUCH_TARGET_CLASS,
  CHIP_WRAP_HEIGHT_CLASS,
} = await import("@/components/chip-scale");
const { AnonymizedSpan } = await import("@/components/chat/anonymized-span");
const { UserIdentityAvatar } = await import("@/components/user-avatar");
const en = (await import("@/i18n/langs/en.json")).default;

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const draft = {
  type: "draft",
  onExpand: () => undefined,
  onRemove: () => undefined,
} as const;

const CASE_NUMBER = "28 Co 91/2025";
const SKILL_LABEL = "Analyse a statute";
const PERSON_NAME = "Eva Novotná";
const LONG_ADDRESS =
  "Václavské náměstí 846/1, Nové Město, 110 00 Praha 1, Česká republika";
const QUOTE =
  "Z obsahu spisu odvolací soud zjistil, že žalobce se domáhal zaplacení částky 43 240 Kč.";

const ROW_CHIP_KINDS = {
  "quoted text in a composer tray": (
    <ChatAttachmentChip
      behavior={draft}
      item={{ type: "pasted_text", id: "quote", text: QUOTE }}
    />
  ),
  "quoted text in a sent message": (
    <ChatAttachmentChip
      behavior={{ type: "sent" }}
      item={{ type: "pasted_text", id: "quote", text: QUOTE }}
    />
  ),
  "pasted screenshot": (
    <ChatAttachmentChip
      behavior={draft}
      item={{
        type: "file",
        id: "screenshot",
        filename: "Snímek obrazovky 2026-10-22.png",
        mimeType: "image/png",
      }}
    />
  ),
  "attached file": (
    <ChatAttachmentChip
      behavior={draft}
      item={{
        type: "file",
        id: "file",
        filename: "Rozsudek 28 Co 91/2025.pdf",
        mimeType: "application/pdf",
      }}
    />
  ),
  "file in a sent message": (
    <AttachmentChip
      icon={({ className }) => <LandmarkIcon className={className} />}
      kind="file"
      open={{ type: "link", href: "https://example.test/rozsudek.pdf" }}
      title="Rozsudek 28 Co 91/2025.pdf"
    />
  ),
  "file part of which was not scanned in a sent message": (
    <AttachmentChip
      icon={({ className }) => <LandmarkIcon className={className} />}
      kind="file"
      notice={<UnscannedContentMark reasons={["encrypted"]} />}
      open={{ type: "link", href: "https://example.test/spis.asice" }}
      title="Spis 28 Co 91/2025.asice"
    />
  ),
  "slash command in a row": <ChatCommandChip label="/new" />,
  "row case reference with an explicit hint": (
    <InlinePill size="row" tooltip={<strong>{CASE_NUMBER}</strong>} truncate>
      {CASE_NUMBER}
    </InlinePill>
  ),
  "clickable row case reference": (
    <InlinePill onActivate={() => undefined} size="row" truncate>
      {CASE_NUMBER}
    </InlinePill>
  ),
  "row case reference with a title hint": (
    <InlinePill size="row" title="Full matter name from title" truncate>
      {CASE_NUMBER}
    </InlinePill>
  ),
  "row case reference": (
    <InlinePill
      leadingIcon={<LandmarkIcon className={CHIP_ICON_CLASS.row} />}
      size="row"
      truncate
    >
      {CASE_NUMBER}
    </InlinePill>
  ),
  "row skill reference": (
    <InlinePill
      leadingIcon={<SkillMark icon="cap" size={16} />}
      size="row"
      truncate
    >
      {SKILL_LABEL}
    </InlinePill>
  ),
};

const TEXT_CHIP_KINDS = {
  "case reference in text": (
    <InlinePill
      leadingIcon={<LandmarkIcon className={CHIP_ICON_CLASS.text} />}
      truncate
    >
      {CASE_NUMBER}
    </InlinePill>
  ),
  "clickable case reference in text": (
    <InlinePill onActivate={() => undefined} truncate>
      {CASE_NUMBER}
    </InlinePill>
  ),
  "linked case reference in text": (
    <InlinePill
      href="/law/cz/28-co-91-2025"
      leadingIcon={<LandmarkIcon className={CHIP_ICON_CLASS.text} />}
      truncate
    >
      {CASE_NUMBER}
    </InlinePill>
  ),
  "case reference with an explicit hint in text": (
    <InlinePill tooltip={<strong>{CASE_NUMBER}</strong>} truncate>
      {CASE_NUMBER}
    </InlinePill>
  ),
  "case reference with a title hint in text": (
    <InlinePill title="Full matter name from title" truncate>
      {CASE_NUMBER}
    </InlinePill>
  ),
  "skill reference in text": (
    <InlinePill
      leadingIcon={
        <SkillMark className={CHIP_TILE_CLASS.text} icon="cap" size="prose" />
      }
      truncate
    >
      {SKILL_LABEL}
    </InlinePill>
  ),
  "person reference with photo in text": (
    <InlinePill
      leadingIcon={
        <UserIdentityAvatar
          className={CHIP_TILE_CLASS.text}
          image="https://example.test/eva.png"
          name={PERSON_NAME}
          size="prose"
        />
      }
      truncate
    >
      {PERSON_NAME}
    </InlinePill>
  ),
  "anonymized span in text": (
    <AnonymizedSpan ph="[ADDRESS_1]">{LONG_ADDRESS}</AnonymizedSpan>
  ),
  "quoted text inline in a composer": (
    <ChatAttachmentChip
      behavior={draft}
      item={{ type: "pasted_text", id: "quote", text: QUOTE }}
      size="text"
    />
  ),
  "slash command inline in a composer": (
    <ChatCommandChip label="/new" size="text" />
  ),
};

// Classes that set an element's block size or text size. A chip draws its
// height from its scale alone; anything else inside it would let one kind
// outgrow another.
const SIZING_CLASS =
  /^(?:[a-z-]+:)*(?:(?:h|min-h|size|py|pt|pb|p|leading)-|text-(?:3xs|2xs|xs|sm|base|lg|[2-9]?xl)$)/u;

// Classes that depend on the surrounding text (em units, text-scale CSS vars,
// or inherited-text classes). Row chips stay fixed and must never carry these.
const SURROUNDING_TEXT_CLASS =
  /\[[^\]]*em\]|\(--chip-text-|^(?:text|font|leading)-\[inherit\]$/u;

// Fixed font sizes, heights, or icon sizes that an in-text chip must never
// carry so it always scales from the surrounding sentence.
const FIXED_TEXT_SCALE_VIOLATION =
  /^(?:[a-z-]+:)*(?:text-(?:3xs|2xs|xs|sm|base|lg|[2-9]?xl)|text-\[\d+(?:\.\d+)?(?:px|rem)\]|(?:h|min-h|size)-(?:\d|\[\d+(?:\.\d+)?(?:px|rem)\])|leading-none)$/u;

const ROW_SCALE_CLASSES = new Set([
  ...CHIP_HEIGHT_CLASS.row.split(" "),
  ...CHIP_ICON_CLASS.row.split(" "),
  ...CHIP_TILE_CLASS.row.split(" "),
  ...CHIP_ATTACHMENT_ACTION_CLASS.row.split(" "),
  "size-full",
  "text-xs",
]);

const TEXT_SCALE_CLASSES = new Set([
  ...CHIP_HEIGHT_CLASS.text.split(" "),
  ...CHIP_WRAP_HEIGHT_CLASS.split(" "),
  ...CHIP_ICON_CLASS.text.split(" "),
  ...CHIP_TILE_CLASS.text.split(" "),
  ...CHIP_ATTACHMENT_ACTION_CLASS.text.split(" "),
  "leading-normal",
  "size-full",
]);

const renderChip = (chip: ReactNode) =>
  render(
    <IntlProvider locale="en" messages={en}>
      <TooltipProvider>{chip}</TooltipProvider>
    </IntlProvider>,
  );

const assertSharedTouchContract = (shell: HTMLElement) => {
  // Every control carries the shared touch reach and the painted surface
  // never does, so the hit area grows around the chip, not the chip.
  for (const control of [shell, ...shell.querySelectorAll("button, a")]) {
    if (!control.matches("button, a")) {
      continue;
    }
    for (const targetClass of CHIP_TOUCH_TARGET_CLASS.split(" ")) {
      expect(control.classList.contains(targetClass)).toBe(true);
    }
  }
  const drawnAtFingerSize = [shell, ...shell.querySelectorAll("*")].flatMap(
    (element) =>
      [...element.classList].filter((name) =>
        /^pointer-coarse:(?:min-[hw]|[hw]|size)-/u.test(name),
      ),
  );
  expect(drawnAtFingerSize).toEqual([]);
};

for (const [kind, chip] of Object.entries(ROW_CHIP_KINDS)) {
  test(`a ${kind} chip draws its fixed height from the row scale only`, () => {
    const view = renderChip(chip);
    const shell = view.container.querySelector<HTMLElement>("[data-chip-kind]");
    expect(shell).not.toBeNull();
    if (shell === null) {
      return;
    }
    expect(shell.dataset["chipScale"]).toBe("row");
    const surface =
      shell.querySelector('[data-slot="inline-pill-surface"]') ?? shell;
    for (const heightClass of CHIP_HEIGHT_CLASS.row.split(" ")) {
      expect(surface.classList.contains(heightClass)).toBe(true);
    }
    assertSharedTouchContract(shell);
    const elements = [shell, ...shell.querySelectorAll("*")];
    const offending = elements.flatMap((element) =>
      [...element.classList].filter(
        (name) => SIZING_CLASS.test(name) && !ROW_SCALE_CLASSES.has(name),
      ),
    );
    expect(offending).toEqual([]);
    const surroundingDependent = elements.flatMap((element) =>
      [...element.classList].filter((name) =>
        SURROUNDING_TEXT_CLASS.test(name),
      ),
    );
    expect(surroundingDependent).toEqual([]);
  });
}

for (const [kind, chip] of Object.entries(TEXT_CHIP_KINDS)) {
  test(`a ${kind} chip scales from its surrounding text with no fixed font, height or icon size`, () => {
    const view = renderChip(chip);
    const shell = view.container.querySelector<HTMLElement>("[data-chip-kind]");
    expect(shell).not.toBeNull();
    if (shell === null) {
      return;
    }
    expect(shell.dataset["chipScale"]).toBe("text");
    const surface =
      shell.querySelector('[data-slot="inline-pill-surface"]') ?? shell;
    const wraps = shell.dataset["chipWrap"] === "true";
    const expectedHeightClass = wraps
      ? CHIP_WRAP_HEIGHT_CLASS
      : CHIP_HEIGHT_CLASS.text;
    for (const heightClass of expectedHeightClass.split(" ")) {
      expect(surface.classList.contains(heightClass)).toBe(true);
    }
    if (wraps) {
      expect(surface.classList.contains(CHIP_HEIGHT_CLASS.text)).toBe(false);
    }
    expect(shell.classList.contains("align-baseline")).toBe(true);
    expect(surface.classList.contains("align-baseline")).toBe(true);
    assertSharedTouchContract(shell);
    const elements = [shell, ...shell.querySelectorAll("*")];
    const offending = elements.flatMap((element) =>
      [...element.classList].filter(
        (name) => SIZING_CLASS.test(name) && !TEXT_SCALE_CLASSES.has(name),
      ),
    );
    expect(offending).toEqual([]);
    const fixedSizes = elements.flatMap((element) =>
      [...element.classList].filter((name) =>
        FIXED_TEXT_SCALE_VIOLATION.test(name),
      ),
    );
    expect(fixedSizes).toEqual([]);
    const inlinePxSizes = elements.flatMap((element) => {
      if (!(element instanceof HTMLElement || element instanceof SVGElement)) {
        return [];
      }
      const violations: string[] = [];
      if (element.style.height.endsWith("px")) {
        violations.push(`height:${element.style.height}`);
      }
      if (element.style.width.endsWith("px")) {
        violations.push(`width:${element.style.width}`);
      }
      if (element.style.fontSize.endsWith("px")) {
        violations.push(`fontSize:${element.style.fontSize}`);
      }
      return violations;
    });
    expect(inlinePxSizes).toEqual([]);
  });
}

test("a non-truncating anonymized pill wraps without a fixed height and sits on the baseline", () => {
  const view = renderChip(
    <AnonymizedSpan ph="[ADDRESS_1]">{LONG_ADDRESS}</AnonymizedSpan>,
  );
  const button = view.getByRole("button");
  const surface = button.querySelector('[data-slot="inline-pill-surface"]');
  expect(surface).not.toBeNull();
  if (surface === null) {
    return;
  }
  expect(button.dataset["chipScale"]).toBe("text");
  expect(button.dataset["chipWrap"]).toBe("true");
  expect(button.classList.contains("align-baseline")).toBe(true);
  expect(surface.classList.contains("align-baseline")).toBe(true);
  expect(surface.classList.contains(CHIP_WRAP_HEIGHT_CLASS)).toBe(true);
  expect(
    [...surface.classList].filter((name) => name.startsWith("h-")),
  ).toEqual([]);
  expect(surface.textContent).toBe(LONG_ADDRESS);
});

test.each([undefined, null, "", false])(
  "a pill without hint or activation stays outside the tab order for %s",
  (tooltip) => {
    const view = renderChip(
      <InlinePill tooltip={tooltip}>{CASE_NUMBER}</InlinePill>,
    );
    expect(view.queryByRole("button")).toBeNull();
    expect(view.getByRole("group").getAttribute("tabindex")).toBeNull();
    expect(view.container.querySelector("[title]")).toBeNull();
  },
);
