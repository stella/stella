import { useState } from "react";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";

import { useTranslations } from "use-intl";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import type { SelectionCopyText } from "@stll/citations/quoted-copy";
import { Button } from "@stll/ui/button";
import { SparklesIcon } from "@stll/ui/icons";
import { OVERLAY_LAYER_CLASS_NAMES } from "@stll/ui/overlay-layer";
import { MenuPreviewLayout, PreviewPane } from "@stll/ui/preview-pane";
import { SplitButton } from "@stll/ui/split-button";
import { cn } from "@stll/ui/utils";

import type { CopyControlState } from "@/components/copy-control";
import {
  COPY_TRIGGER_SELECTOR,
  CopySplitButton,
} from "@/components/copy-split-button";
import { readerCopyMenuBox } from "@/components/legal-reader/annotations/reader-copy-menu.logic";
import type { ReaderCopyMenuBox } from "@/components/legal-reader/annotations/reader-copy-menu.logic";
import { previewQuotation } from "@/components/legal-reader/quotation-preview.logic";
import { detached } from "@/lib/detached";
import {
  CapabilityAction,
  CapabilityActionChrome,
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
  /** Receives the portalled menu, so the host can tell a press on it from a
   *  press on the text. */
  menuRef: RefObject<HTMLDivElement | null>;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  quote: string;
  /** The style the citation is written in, at the foot of the preview. */
  styleLine?: ReactNode;
  /** The copy each choice writes for these words. */
  textFor: (mode: ReaderCopyMode, quote: string) => SelectionCopyText;
};

/**
 * Copy in the first format, beside a menu of them all, each previewed as the
 * reader hovers or focuses it. Nothing in it moves focus on press, so the selection the
 * choices quote survives the click.
 */
export const SelectionCopyMenu = ({
  modes = READER_COPY_MODES,
  barRef,
  copy,
  doc,
  menuRef,
  onOpenChange,
  open,
  quote,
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
            ref={menuRef}
            style={menuBox ?? undefined}
          >
            <MenuPreviewLayout
              preview={
                // The menu's width is set from the toolbar, so the pane
                // gets what the options leave. A citation longer than the
                // box scrolls inside it rather than losing its last lines.
                <>
                  <PreviewPane className="w-full" overflow="scroll">
                    <p className="text-foreground text-2xs leading-snug whitespace-pre-wrap">
                      {textFor(previewMode, previewQuote).segments.map(
                        (segment) =>
                          segment.emphasis ? (
                            <em key={`emphasis:${segment.text}`}>
                              {segment.text}
                            </em>
                          ) : (
                            <span key={`plain:${segment.text}`}>
                              {segment.text}
                            </span>
                          ),
                      )}
                    </p>
                  </PreviewPane>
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

/**
 * A choice Explain's answer depends on (the language it is written in),
 * made before asking: it opens from Explain's own chevron, so the bar names
 * actions only.
 */
export type SelectionExplainMenu = {
  /** Why the menu cannot open now; undefined while it can. */
  disabledReason: string | undefined;
  /** Names the chevron: what the menu chooses. */
  label: string;
  /** The `MenuPopup` the chevron opens. */
  popup: ReactNode;
};

type SelectionAIActionsProps = {
  onAsk: () => void;
  onExplain?: (() => void) | undefined;
  /** Absent where Explain takes no choice before asking. */
  explainMenu?: SelectionExplainMenu | undefined;
  /** Why Explain cannot take this selection, or `undefined` when it can. */
  explainRefusal?: string | undefined;
};

const ExplainSplitButton = ({
  disabledReason,
  menu,
  onExplain,
}: {
  disabledReason?: string | undefined;
  menu: SelectionExplainMenu;
  onExplain: () => void;
}) => {
  const t = useTranslations();
  return (
    <SplitButton
      variant="ghost"
      menu={menu.popup}
      menuDisabledReason={menu.disabledReason}
      menuLabel={menu.label}
      onPrimaryClick={onExplain}
      primaryContent="text"
      primaryDisabledReason={disabledReason}
      primaryLabel={t("readerAnswers.explain")}
    >
      <SparklesIcon className="size-3.5" />
      {t("readerAnswers.explain")}
    </SplitButton>
  );
};

type ExplainActionProps = Omit<ComponentProps<typeof Button>, "children"> & {
  menu: SelectionExplainMenu | undefined;
  onExplain: () => void;
  /** Why Explain cannot take this selection, or `undefined` when it can. */
  refusal: string | undefined;
};

/**
 * Explain as the AI capability's control: the props after `refusal` are the
 * capability's admission overrides, and they reach the rendered button.
 */
const ExplainAction = ({
  menu,
  onExplain,
  refusal,
  ...capabilityProps
}: ExplainActionProps) => {
  const t = useTranslations();
  // Without the AI capability Explain only says why, and its menu has
  // nothing to choose for.
  if (capabilityProps["aria-disabled"] === true) {
    return (
      <Button size="sm" variant="ghost" {...capabilityProps}>
        <SparklesIcon className="size-3.5" />
        {t("readerAnswers.explain")}
      </Button>
    );
  }
  if (menu !== undefined) {
    return (
      <ExplainSplitButton
        disabledReason={refusal}
        menu={menu}
        onExplain={onExplain}
      />
    );
  }
  return (
    <Button
      {...(refusal === undefined
        ? { onClick: onExplain }
        : { disabled: true, disabledReason: refusal })}
      size="sm"
      variant="ghost"
    >
      <SparklesIcon className="size-3.5" />
      {t("readerAnswers.explain")}
    </Button>
  );
};

/** Ask AI and Explain over selected words, behind the AI capability. */
export const SelectionAIActions = ({
  onAsk,
  onExplain,
  explainMenu,
  explainRefusal,
}: SelectionAIActionsProps) => {
  const t = useTranslations();

  return (
    <>
      <CapabilityActionChrome action={{ capability: "ai" }}>
        <span className="bg-border mx-1 h-4 w-px" />
      </CapabilityActionChrome>
      <CapabilityAction action={{ capability: "ai" }} surface="control">
        {(capabilityProps) => (
          <Button
            onClick={onAsk}
            size="sm"
            variant="ghost"
            {...capabilityProps}
          >
            <SparklesIcon className="size-3.5" />
            {t("common.askAI")}
          </Button>
        )}
      </CapabilityAction>
      {onExplain !== undefined && (
        <>
          <CapabilityAction action={{ capability: "ai" }} surface="control">
            {(capabilityProps) => (
              <ExplainAction
                menu={explainMenu}
                onExplain={onExplain}
                refusal={explainRefusal}
                {...capabilityProps}
              />
            )}
          </CapabilityAction>
          {explainRefusal !== undefined && (
            <span className="text-muted-foreground px-2 text-xs">
              {explainRefusal}
            </span>
          )}
        </>
      )}
    </>
  );
};
