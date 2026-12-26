import { useId, useRef, useState } from "react";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { createPortal, flushSync } from "react-dom";

import { useTranslations } from "use-intl";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import type { SelectionCopyText } from "@stll/citations/quoted-copy";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { MessageSquareTextIcon, SparklesIcon } from "@stll/ui/icons";
import { MenuItem, MenuPopup, MenuSeparator } from "@stll/ui/menu";
import { OVERLAY_LAYER_CLASS_NAMES } from "@stll/ui/overlay-layer";
import { MenuPreviewLayout } from "@stll/ui/preview-pane";
import { SplitButton } from "@stll/ui/split-button";
import { cn } from "@stll/ui/utils";

import type { CopyControlState } from "@/components/copy-control";
import {
  COPY_MENU_TRIGGER_SELECTOR,
  COPY_TRIGGER_SELECTOR,
  CopySplitButton,
} from "@/components/copy-split-button";
import { readerCopyMenuBox } from "@/components/legal-reader/annotations/reader-copy-menu.logic";
import type { ReaderCopyMenuBox } from "@/components/legal-reader/annotations/reader-copy-menu.logic";
import { CopiedTextPreview } from "@/components/legal-reader/copied-text-preview";
import { previewQuotation } from "@/components/legal-reader/quotation-preview.logic";
import { isPageEscape } from "@/components/page-escape";
import { detached } from "@/lib/detached";
import {
  CapabilityAction,
  CapabilityActionChrome,
  useActionCapabilities,
} from "@/lib/organization/feature-access/capability-actions";

const MENU_ESTIMATED_HEIGHT_PX = 200;
// The style line with its list open.
const STYLE_LINE_HEIGHT_PX = 150;
// Room for the options and a readable preview beside them.
const MENU_MIN_WIDTH_PX = 416;

type SelectionCopyMenuProps = {
  /** What the surface offers, the format Copy itself writes first. */
  modes?: readonly [ReaderCopyMode, ...ReaderCopyMode[]];
  /** The bar the menu opens from, for placement and the focus return. */
  barRef: RefObject<HTMLDivElement | null>;
  /** The bar's Copy, which also confirms the reader's own copy. */
  copy: CopyControlState<"selection">;
  doc: Document | null;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  quote: string;
  /** What the bar is about, for a bar portalled away from it: a dialog that
   *  holds this leaves the menu its Escape. The bar itself by default. */
  surfaceRef?: RefObject<Element | null>;
  /** The style the citation is written in, at the foot of the preview. */
  styleLine?: ReactNode;
  /** The copy each choice writes for these words. */
  textFor: (mode: ReaderCopyMode, quote: string) => SelectionCopyText;
};

/**
 * Copy in the first format, beside a menu of them all, each previewed as the
 * reader hovers or focuses it. Nothing in it moves focus on press, so the selection the
 * choices quote survives the click. The menu closes itself: on a press
 * outside it and its bar, and on Escape, which it keeps from its host.
 */
export const SelectionCopyMenu = ({
  modes = READER_COPY_MODES,
  barRef,
  copy,
  doc,
  onOpenChange,
  open,
  quote,
  surfaceRef = barRef,
  styleLine,
  textFor,
}: SelectionCopyMenuProps) => {
  const t = useTranslations();
  // What Copy itself writes, until another format is pointed at.
  const [first] = modes;
  const [previewMode, setPreviewMode] = useState<ReaderCopyMode>(first);
  // Preserve the text selection while positioning the portaled menu in the
  // viewport; open upward when the space below the trigger cannot fit it.
  const [menuBox, setMenuBox] = useState<ReaderCopyMenuBox | null>(null);
  const previewQuote = previewQuotation(quote);
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useLatestCallback(() => onOpenChange(false));
  useExternalSyncEffect(() => {
    if (!open || doc === null) {
      return undefined;
    }
    const isInMenu = ({ target }: Event) =>
      target instanceof Node && menuRef.current?.contains(target) === true;
    const onPointerDown = (event: PointerEvent) => {
      const { target } = event;
      const isOnBar =
        target instanceof Node && barRef.current?.contains(target) === true;
      if (!isOnBar && !isInMenu(event)) {
        close();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPageEscape(event, surfaceRef.current)) {
        return;
      }
      event.stopPropagation();
      const heldFocus = menuRef.current?.contains(doc.activeElement) === true;
      // Closed before the focus returns: the chevron's tooltip stays shut only
      // for a menu that is gone, and an open one would take the next Escape.
      flushSync(close);
      if (heldFocus) {
        barRef.current
          ?.querySelector<HTMLElement>(COPY_MENU_TRIGGER_SELECTOR)
          ?.focus();
      }
    };
    // Pressing a choice must not collapse the selected words.
    const onMouseDown = (event: MouseEvent) => {
      if (isInMenu(event)) {
        event.preventDefault();
      }
    };
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("keydown", onKeyDown, true);
    doc.addEventListener("mousedown", onMouseDown, true);
    return () => {
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [barRef, close, doc, open, surfaceRef]);
  const copyIn = (mode: ReaderCopyMode) => {
    detached(copy.copy(textFor(mode, quote)), "selection-toolbar.copy");
    onOpenChange(false);
  };

  return (
    <CopySplitButton
      control={copy}
      menu={
        open &&
        doc !== null &&
        createPortal(
          <div
            className={cn(
              "bg-popover text-popover-foreground fixed rounded-md border p-1 shadow-md",
              OVERLAY_LAYER_CLASS_NAMES.popup,
            )}
            id={menuId}
            ref={menuRef}
            style={menuBox ?? undefined}
          >
            <MenuPreviewLayout
              preview={
                // The menu's width is set from the toolbar, so the pane
                // gets what the options leave. A citation longer than the
                // box scrolls inside it rather than losing its last lines.
                <>
                  <CopiedTextPreview
                    segments={textFor(previewMode, previewQuote).segments}
                  />
                  {styleLine}
                </>
              }
              previewWidth="remaining"
            >
              {modes.map((copyMode) => (
                <Button
                  className="block w-full"
                  focusRing="inside"
                  variant="plain"
                  key={copyMode}
                  onClick={() => {
                    copyIn(copyMode);
                    // The option unmounts with the menu; keep keyboard
                    // focus on the button that now shows the confirmation.
                    barRef.current
                      ?.querySelector<HTMLElement>(COPY_TRIGGER_SELECTOR)
                      ?.focus();
                  }}
                  onFocus={() => setPreviewMode(copyMode)}
                  onMouseEnter={() => setPreviewMode(copyMode)}
                >
                  <span className="hover:bg-accent block rounded-sm px-2 py-1.5 text-xs whitespace-nowrap">
                    {t(`legalReader.copyMenu.${copyMode}`)}
                  </span>
                </Button>
              ))}
            </MenuPreviewLayout>
          </div>,
          doc.body,
        )
      }
      menuId={open ? menuId : undefined}
      modes={modes}
      onCopy={copyIn}
      onOpenChange={(next) => {
        const barRect = barRef.current?.getBoundingClientRect();
        const view = doc?.defaultView;
        if (barRect !== undefined && view) {
          setMenuBox(
            readerCopyMenuBox({
              bar: barRect,
              menuHeight:
                MENU_ESTIMATED_HEIGHT_PX +
                (styleLine === undefined ? 0 : STYLE_LINE_HEIGHT_PX),
              menuWidth: MENU_MIN_WIDTH_PX,
              viewport: { height: view.innerHeight, width: view.innerWidth },
            }),
          );
        }
        setPreviewMode(first);
        onOpenChange(next);
      }}
      open={open}
      surface="hosted"
    />
  );
};

type SelectionAIButtonProps = {
  /** Hands the passage to the chat; the reader types the question. */
  onAsk: () => void;
  /** Explains the passage at once. */
  onExplain: () => void;
  /**
   * What Explain's answer depends on (the language it is written in), chosen
   * before asking: a `MenuGroup` under the menu's own items.
   */
  explainOptions?: ReactNode;
  /** Why Explain cannot take this selection, or `undefined` when it can. */
  explainRefusal?: string | undefined;
};

type SelectionAIActionsProps = SelectionAIButtonProps & {
  /** What the chat `onAsk` hands the passage to needs for a turn. */
  askCapability: "chat" | "cloudChat";
  /** What `onExplain`'s own answer needs. */
  explainCapability: "chat" | "cloudChat";
};

/**
 * The one AI button over selected words, behind the AI capability: a press
 * explains the passage, and its chevron opens the other ways to put it to the
 * AI. Every selection surface draws it from here and adds none beside it; a
 * passage that cannot be explained can still be asked about, so a refusal
 * stops the press and never the menu. While only the chat can take a turn,
 * asking is all the button does.
 */
export const SelectionAIActions = ({
  askCapability,
  explainCapability,
  explainOptions,
  explainRefusal,
  onAsk,
  onExplain,
}: SelectionAIActionsProps) => {
  const { capabilities } = useActionCapabilities({
    capability: explainCapability,
  });
  const isAskOnly =
    capabilities[askCapability].type === "available" &&
    capabilities[explainCapability].type !== "available";
  return (
    <>
      <CapabilityActionChrome action={{ capability: askCapability }}>
        <span className="bg-border mx-1 h-4 w-px first:hidden" />
      </CapabilityActionChrome>
      <CapabilityAction
        action={{ capability: askCapability }}
        surface="control"
      >
        {(capabilityProps) => (
          <SelectionAIButton
            explainOptions={explainOptions}
            explainRefusal={explainRefusal}
            isAskOnly={isAskOnly}
            onAsk={onAsk}
            onExplain={onExplain}
            {...capabilityProps}
          />
        )}
      </CapabilityAction>
      {!isAskOnly && explainRefusal !== undefined && (
        <CapabilityActionChrome action={{ capability: askCapability }}>
          <span className="text-muted-foreground px-2 text-xs">
            {explainRefusal}
          </span>
        </CapabilityActionChrome>
      )}
    </>
  );
};

type CapabilityProps = Parameters<
  ComponentProps<typeof CapabilityAction>["children"]
>[0];

/**
 * The button itself, holding whatever the capability puts on its control.
 * Without the capability it only says why, so it has no menu to offer, and
 * the popover that says it anchors to this button: every prop it adds,
 * its ref included, is passed on. With it, the same props go to both ways in.
 */
const SelectionAIButton = ({
  explainOptions,
  explainRefusal,
  isAskOnly,
  onAsk,
  onExplain,
  ...capabilityProps
}: SelectionAIButtonProps & { isAskOnly: boolean } & CapabilityProps) => {
  const t = useTranslations();
  if (isAskOnly) {
    return (
      <Button size="sm" variant="ghost" onClick={onAsk} {...capabilityProps}>
        <MessageSquareTextIcon aria-hidden="true" className="size-3.5" />
        {t("common.askInChat")}
      </Button>
    );
  }
  const face = (
    <>
      <SparklesIcon className="size-3.5" />
      {t("readerAnswers.explain")}
    </>
  );
  if (
    capabilityProps.disabled === true ||
    capabilityProps["aria-disabled"] === true
  ) {
    return (
      <Button size="sm" variant="ghost" {...capabilityProps}>
        {face}
      </Button>
    );
  }
  const { "aria-describedby": descriptionId, onClick } = capabilityProps;
  return (
    <SplitButton
      variant="ghost"
      menu={
        <MenuPopup
          align="start"
          // A press in the menu must not collapse the selected words.
          onMouseDown={(event) => event.preventDefault()}
        >
          <MenuItem onClick={onAsk} {...capabilityProps}>
            <MessageSquareTextIcon aria-hidden="true" />
            {t("common.askInChat")}
          </MenuItem>
          {explainOptions !== undefined && (
            <>
              <MenuSeparator />
              {explainOptions}
            </>
          )}
        </MenuPopup>
      }
      menuLabel={t("common.showOptions")}
      onPrimaryClick={onClick ?? onExplain}
      primaryContent="text"
      {...(descriptionId === undefined
        ? {}
        : { primaryDescriptionId: descriptionId })}
      primaryDisabledReason={explainRefusal}
      primaryLabel={t("readerAnswers.explain")}
    >
      {face}
    </SplitButton>
  );
};
