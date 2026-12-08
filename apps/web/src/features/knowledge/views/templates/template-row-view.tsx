import { useId, useRef } from "react";
import type { CSSProperties, ReactNode, Ref } from "react";

import { useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { ContextMenu } from "@stll/ui/context-menu";
import type { ContextMenuAction } from "@stll/ui/context-menu";
import { MoreHorizontalIcon, PencilLineIcon } from "@stll/ui/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@stll/ui/menu";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { LibraryEditorAvatar } from "@/features/knowledge/views/library-editor-avatar";
import {
  LibraryUsageMark,
  useLibraryUsageLabel,
} from "@/features/knowledge/views/library-usage-mark";
import { TEMPLATE_ROW_SPACING } from "@/features/knowledge/views/templates/template-list-shape";
import type {
  KnowledgeTemplate,
  TemplateDensity,
  TemplateRowActions,
} from "@/features/knowledge/views/templates/templates-seam";
import { selectLang, useI18nStore } from "@/i18n/i18n-store";
import type { LibraryUsage } from "@/lib/knowledge/intelligence-library.logic";
import { formatRelativeTime } from "@/lib/relative-time";

type TemplateRowViewProps = {
  template: KnowledgeTemplate;
  categoryName: string | null;
  density: TemplateDensity;
  actions: TemplateRowActions;
  /** Row-scoped dialogs the route owns, kept inside the row's list item. */
  children?: ReactNode;
};

/** Renders a single `ContextMenuAction` inside the ⋯ dropdown, mirroring the
 *  right-click `ContextMenu` so both surfaces stay driven by one array. */
const DropdownActionItem = ({ action }: { action: ContextMenuAction }) => {
  const separator = action.separatorBefore ? <DropdownMenuSeparator /> : null;

  if (action.submenu) {
    return (
      <>
        {separator}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            {action.icon}
            {action.label}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {action.submenu.map((sub) => (
              <DropdownActionItem action={sub} key={sub.label} />
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </>
    );
  }

  return (
    <>
      {separator}
      <DropdownMenuItem
        className={cn(
          action.variant === "destructive" && "text-destructive-foreground",
        )}
        disabled={action.disabled === true}
        onClick={action.onClick}
      >
        {action.icon}
        {action.label}
      </DropdownMenuItem>
    </>
  );
};

/** Stable hue (0–359) from a category id, so each category gets a consistent
 *  low-chroma tint and otherwise-identical rows become scannable. */
const categoryHue = (categoryId: string): number => {
  let hue = 0;
  for (const char of categoryId) {
    hue = (hue * 31 + (char.codePointAt(0) ?? 0)) % 360;
  }
  return hue;
};

/** The template's initial in a rounded square, tinted by its category (the one
 *  accent per row). The hue rides in a CSS variable so the oklch classes can
 *  pick theme-appropriate lightness; uncategorized templates stay neutral. */
const TemplateMonogram = ({
  name,
  categoryId,
}: {
  name: string;
  categoryId: string | null;
}) => {
  const initial = (name.trim().at(0) ?? "?").toUpperCase();
  if (categoryId === null) {
    return (
      <div className="bg-muted text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-lg text-sm font-semibold">
        {initial}
      </div>
    );
  }
  // CSSProperties has no index signature for CSS custom properties, so widen
  // the binding rather than cast; --cat-hue feeds the `category-tile` utility.
  const style: CSSProperties & { "--cat-hue": string } = {
    "--cat-hue": String(categoryHue(categoryId)),
  };
  return (
    <div
      className="category-tile flex size-9 shrink-0 items-center justify-center rounded-lg text-sm font-semibold"
      style={style}
    >
      {initial}
    </div>
  );
};

export const TemplateRowView = ({
  template,
  categoryName,
  density,
  actions,
  children,
}: TemplateRowViewProps) => {
  const t = useTranslations();
  const lang = useI18nStore(selectLang);
  const nameId = useId();
  const usageId = useId();
  const usageLabel = useLibraryUsageLabel();
  // Compact rows draw no stats, so no use either.
  const usage =
    density === "compact" || template.usage === undefined
      ? undefined
      : { value: template.usage, label: usageLabel(template.usage) };
  // The cover button is the row's one keyboard stop and the use tooltip's
  // trigger: hovering or focusing the row shows the sentence beside the mark,
  // and the sentence describes the button.
  const usageRef = useRef<HTMLSpanElement>(null);
  // Who last changed it describes the button too: the avatar beside it has
  // no name or keyboard stop of its own.
  const editorId = useId();
  const describedBy = [
    usage === undefined ? null : usageId,
    template.updatedBy === undefined || template.updatedBy === null
      ? null
      : editorId,
  ].filter((id) => id !== null);

  // Trailing cluster — fixed width so it lines up across rows. `relative z-10`
  // keeps Use / ⋯ clickable above the row-wide open affordance (the cover
  // button laid over the row, earlier in the DOM). Opening the template is the whole-row click,
  // mirroring the clause list; Use (fill) stays an explicit CTA.
  const trailing = (
    <div className="relative z-10 flex shrink-0 items-center gap-2">
      {actions.use && (
        <Button
          className="max-sm:hidden"
          onClick={actions.use}
          size="xs"
          variant="outline"
        >
          {t("templates.useTemplate")}
        </Button>
      )}
      {template.updatedBy !== undefined && (
        <LibraryEditorAvatar
          descriptionId={editorId}
          editor={template.updatedBy}
        />
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={t("common.actions")}
              size="icon-xs"
              variant="ghost"
            />
          }
        >
          <MoreHorizontalIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          {actions.menu.map((action) => (
            <DropdownActionItem action={action} key={action.label} />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  return (
    <li className="group">
      <ContextMenu actions={actions.menu}>
        <div
          className={cn(
            "hover:bg-muted/50 relative flex cursor-pointer gap-3 px-4",
            TEMPLATE_ROW_SPACING[density],
          )}
          draggable={actions.dragStart !== undefined}
          onDragStart={actions.dragStart}
        >
          {/* Opening the template is the whole-row click: the button covers
              the row and takes its name from the visible title. */}
          <TooltipRoot>
            <TooltipTrigger
              render={
                <Button
                  aria-describedby={
                    describedBy.length === 0 ? undefined : describedBy.join(" ")
                  }
                  aria-labelledby={nameId}
                  className="absolute inset-0 z-10"
                  onClick={actions.open}
                  variant="plain"
                />
              }
            />
            {usage !== undefined && (
              <TooltipPopup anchor={usageRef} descriptionId={usageId}>
                {usage.label}
              </TooltipPopup>
            )}
          </TooltipRoot>
          <TemplateMonogram
            categoryId={template.categoryId}
            name={template.name}
          />

          {density === "compact" ? (
            <>
              <div className="flex min-w-0 flex-1 items-baseline gap-2 text-start">
                <TruncatedText
                  className="text-sm font-medium"
                  dir="auto"
                  id={nameId}
                >
                  {template.name}
                </TruncatedText>
                {categoryName !== null && (
                  <TruncatedText
                    className="text-muted-foreground shrink-0 text-xs"
                    dir="auto"
                  >
                    {categoryName}
                  </TruncatedText>
                )}
              </div>
              {trailing}
            </>
          ) : (
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex items-center gap-3">
                <div className="flex min-w-0 flex-1 text-start">
                  <TruncatedText
                    className="text-sm font-medium"
                    dir="auto"
                    id={nameId}
                  >
                    {template.name}
                  </TruncatedText>
                </div>
                {trailing}
              </div>
              <RowDescription
                categoryName={categoryName}
                onDescribe={actions.describe}
                template={template}
              />
              <RowStats
                lang={lang}
                template={template}
                usage={usage}
                usageRef={usageRef}
              />
            </div>
          )}
        </div>
      </ContextMenu>

      {children}
    </li>
  );
};

// ── Row metadata (muted, small) ──────────────────────

/** Endonym from the shared language list, with an Intl fallback localized to
 *  the UI language for tags outside the canonical list. */
export const languageDisplayName = (tag: string, uiLang: string): string =>
  displayLanguageName(tag, { displayLocale: uiLang });

type RowStatsProps = {
  template: KnowledgeTemplate;
  lang: string;
  /** The template's use and the sentence that names it. */
  usage: { value: LibraryUsage; label: string } | undefined;
  /** Where the row's use tooltip sits. */
  usageRef: Ref<HTMLSpanElement>;
};

// Always-visible secondary stats (comfortable density only): language chips,
// the field count and last-updated time, then the use over the last 90 days.
// Usage and times the source does not know are left out.
const RowStats = ({ template, lang, usage, usageRef }: RowStatsProps) => {
  const t = useTranslations();

  const segments: string[] = [
    t("templates.fieldCount", { count: template.fieldCount }),
  ];
  if (template.updatedAt !== undefined) {
    segments.push(
      t("templates.updatedAgo", {
        time: formatRelativeTime(template.updatedAt),
      }),
    );
  }

  return (
    <span className="text-muted-foreground flex items-center gap-2 text-xs tabular-nums">
      {template.languages.length > 0 && (
        <span className="flex items-center gap-1">
          {template.languages.map((tag) => (
            <span
              aria-label={languageDisplayName(tag, lang)}
              className="bg-muted text-3xs rounded-sm px-1.5 py-0.5 font-medium uppercase"
              key={tag}
              role="group"
            >
              {tag}
            </span>
          ))}
        </span>
      )}
      <TruncatedText>{segments.join(" · ")}</TruncatedText>
      {usage !== undefined && (
        <LibraryUsageMark
          label={usage.label}
          ref={usageRef}
          usage={usage.value}
        />
      )}
    </span>
  );
};

type RowDescriptionProps = {
  template: KnowledgeTemplate;
  categoryName: string | null;
  /** Present when the viewer may edit the guidance. */
  onDescribe: (() => void) | undefined;
};

// Category + "when to use" guidance (comfortable density only). Falls back to
// a quiet nudge to add guidance when none is set and the user can edit.
const RowDescription = ({
  template,
  categoryName,
  onDescribe,
}: RowDescriptionProps) => {
  const t = useTranslations();

  const guidance = template.whenToUse?.trim() ?? "";

  // Editable "when to use": a pencil-led button that opens the guidance dialog.
  // `relative z-10` keeps it clickable above the row-wide open affordance, so
  // editing guidance is distinct from opening the template. When the user can't
  // edit, show plain text (or nothing if there is no guidance).
  const detail = (() => {
    if (onDescribe) {
      return (
        <Button
          className="group/plain relative z-10 flex min-w-0"
          onClick={onDescribe}
          variant="plain"
        >
          <span className="group-hover/plain:text-foreground inline-flex min-w-0 items-center gap-1 underline-offset-2 group-hover/plain:underline">
            <PencilLineIcon className="size-3 shrink-0" />
            <TruncatedText>
              {guidance === "" ? t("templates.describeWhenToUse") : guidance}
            </TruncatedText>
          </span>
        </Button>
      );
    }
    if (guidance !== "") {
      return <TruncatedText>{guidance}</TruncatedText>;
    }
    return null;
  })();

  if (categoryName === null && detail === null) {
    return null;
  }

  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
      {categoryName !== null && (
        <span className="text-foreground shrink-0 font-medium">
          {categoryName}
        </span>
      )}
      {categoryName !== null && detail !== null && <span aria-hidden>·</span>}
      {detail}
    </span>
  );
};
