import { useId, useRef, useState } from "react";
import type { ClipboardEvent, KeyboardEvent, ReactNode } from "react";
import { flushSync } from "react-dom";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { preserveOffsetOnSource } from "@atlaskit/pragmatic-drag-and-drop/utils/preserve-offset-on-source";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { LIBRARY_WORK_AUTHOR_MAX_LENGTH } from "@stll/api-contract/library";
import { LIBRARY_CONTRIBUTOR_ROLES } from "@stll/api-contract/library-contributors";
import type {
  LibraryContributorName,
  LibraryContributorRole,
} from "@stll/api-contract/library-contributors";
import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import {
  ChevronDownIcon,
  EllipsisIcon,
  GripVerticalIcon,
  PlusIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";
import { cn } from "@stll/ui/utils";

import {
  displayName,
  EMPTY_PERSON,
  isEmptyName,
  newRow,
  pastedNames,
  proposedSplit,
} from "@/features/library/contributors.logic";
import type { ContributorRow } from "@/features/library/contributors.logic";
import type { TranslationKey } from "@/i18n/types";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";

const DRAG_TYPE = "stella/library-contributor";

/** What each part in a book is called. */
export const CONTRIBUTOR_ROLE_NAMES = {
  author: "common.author",
  contributor: "internalLibrary.contributors.roles.contributor",
  editor: "internalLibrary.contributors.roles.editor",
  translator: "internalLibrary.contributors.roles.translator",
} as const satisfies Record<LibraryContributorRole, TranslationKey>;

type RowProps = {
  contributor: ContributorRow;
  index: number;
  /** One person has no order to change. */
  isOnly: boolean;
  onChange: (next: ContributorRow) => void;
  onDropRow: (id: string, index: number) => void;
  /** Focus went elsewhere; an empty row does not outlive it. */
  onLeave: () => void;
  onEnter: () => void;
  onPaste: (names: readonly LibraryContributorName[]) => void;
  onRemove: () => void;
  onStep: (delta: -1 | 1) => void;
};

const switchedKind = (name: LibraryContributorName): LibraryContributorName => {
  if (name.type === "person") {
    return { type: "organization", name: displayName(name) };
  }
  const split = proposedSplit(name.name);
  return split === null
    ? { type: "person", family: name.name, given: "" }
    : { type: "person", family: split.family, given: split.given };
};

/** An action's name, with the person it acts on once the row names one. */
const labelFor = (action: string, name: LibraryContributorName): string =>
  isEmptyName(name) ? action : `${action}: ${displayName(name)}`;

const RoleMenu = ({
  onChange,
  role,
}: {
  onChange: (role: LibraryContributorRole) => void;
  role: LibraryContributorRole;
}) => {
  const t = useTranslations();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={`${t("common.role")}: ${t(CONTRIBUTOR_ROLE_NAMES[role])}`}
            className="w-30 justify-between"
            size="sm"
            variant="muted"
          />
        }
      >
        {t(CONTRIBUTOR_ROLE_NAMES[role])}
        <ChevronDownIcon className="size-3" />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup
          onValueChange={(next) => {
            const chosen = LIBRARY_CONTRIBUTOR_ROLES.find(
              (known) => known === next,
            );
            if (chosen !== undefined) {
              onChange(chosen);
            }
          }}
          value={role}
        >
          {LIBRARY_CONTRIBUTOR_ROLES.map((known) => (
            <MenuRadioItem key={known} value={known}>
              {t(CONTRIBUTOR_ROLE_NAMES[known])}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
};

/**
 * A field with its caption: beside it on a phone, where each field has a line
 * of its own; on a wide screen the column headings name it.
 */
const CaptionedField = ({
  caption,
  children,
  className,
}: {
  caption: string;
  children: ReactNode;
  className?: string;
}) => (
  <Label className={cn("flex min-w-0 font-normal", className)} variant="muted">
    <span className="w-24 shrink-0 sm:sr-only">{caption}</span>
    {children}
  </Label>
);

const NameFields = ({
  contributor,
  onChange,
  onEnter,
  onPaste,
}: Pick<RowProps, "contributor" | "onChange" | "onEnter" | "onPaste">) => {
  const t = useTranslations();
  const { name } = contributor;
  const shared = {
    maxLength: LIBRARY_WORK_AUTHOR_MAX_LENGTH,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        event.preventDefault();
        onEnter();
      }
    },
    onPaste: (event: ClipboardEvent) => {
      const names = pastedNames(
        event.clipboardData.getData(PLAIN_TEXT_MIME_TYPE),
      );
      if (names.length > 0) {
        event.preventDefault();
        onPaste(names);
      }
    },
    size: "sm",
  } as const;
  if (name.type !== "person") {
    const caption =
      name.type === "organization"
        ? t("common.organization")
        : t("common.name");
    return (
      <CaptionedField caption={caption} className="sm:col-span-2">
        <Input
          {...shared}
          data-contributor-name=""
          onChange={(event) =>
            onChange({
              ...contributor,
              name: { type: name.type, name: event.target.value },
            })
          }
          placeholder={caption}
          value={name.name}
        />
      </CaptionedField>
    );
  }
  return (
    <>
      <CaptionedField caption={t("internalLibrary.contributors.surname")}>
        <Input
          {...shared}
          data-contributor-name=""
          onChange={(event) =>
            onChange({
              ...contributor,
              name: {
                type: "person",
                family: event.target.value,
                given: name.given,
              },
            })
          }
          value={name.family}
        />
      </CaptionedField>
      <CaptionedField caption={t("internalLibrary.contributors.firstName")}>
        <Input
          {...shared}
          onChange={(event) =>
            onChange({
              ...contributor,
              name: {
                type: "person",
                family: name.family,
                given: event.target.value,
              },
            })
          }
          value={name.given}
        />
      </CaptionedField>
    </>
  );
};

/** The headings of the rows' columns, on a screen wide enough for them. */
const ColumnHeadings = ({ hasHandles }: { hasHandles: boolean }) => {
  const t = useTranslations();
  return (
    <div
      aria-hidden="true"
      className="text-muted-foreground hidden gap-x-1 px-2 pt-2 text-xs sm:flex"
    >
      {hasHandles ? <span className="w-7 shrink-0" /> : null}
      <span className="w-30 shrink-0 px-2">{t("common.role")}</span>
      <span className="grid flex-1 grid-cols-2 gap-1.5">
        <span className="px-1">
          {t("internalLibrary.contributors.surname")}
        </span>
        <span className="px-1">
          {t("internalLibrary.contributors.firstName")}
        </span>
      </span>
      <span className="w-15 shrink-0" />
    </div>
  );
};

/** The split of a name that came as one string, shown before it is used. */
const SplitProposal = ({
  contributor,
  onChange,
}: Pick<RowProps, "contributor" | "onChange">) => {
  const t = useTranslations();
  const { name } = contributor;
  const split = name.type === "unsplit" ? proposedSplit(name.name) : null;
  if (name.type !== "unsplit" || split === null) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-muted-foreground text-xs">
        {t("internalLibrary.contributors.splitProposal", {
          family: split.family,
          given: split.given,
        })}
        {split.titles.length > 0
          ? ` ${t("internalLibrary.contributors.titlesLeftOut", { titles: split.titles.join(", ") })}`
          : null}
      </span>
      <span className="flex gap-1">
        <Button
          onClick={() =>
            onChange({
              ...contributor,
              name: {
                type: "person",
                family: split.family,
                given: split.given,
              },
            })
          }
          size="xs"
          variant="outline"
        >
          {t("internalLibrary.contributors.split")}
        </Button>
        <Button
          onClick={() =>
            onChange({
              ...contributor,
              name: { type: "organization", name: name.name },
            })
          }
          size="xs"
          variant="ghost"
        >
          {t("internalLibrary.contributors.keepWhole")}
        </Button>
      </span>
    </div>
  );
};

/** The row of the import dialog's parts: handle, fields, removal. */
const PersonRow = (props: RowProps) => {
  const { contributor, index, isOnly, onChange, onDropRow, onLeave, onStep } =
    props;
  const t = useTranslations();
  const [row, setRow] = useState<HTMLLIElement | null>(null);
  const [handle, setHandle] = useState<HTMLButtonElement | null>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const { id, name } = contributor;
  const handleDrop = useLatestCallback((dragged: string) =>
    onDropRow(dragged, index),
  );
  const leaveRow = useLatestCallback(onLeave);
  useExternalSyncEffect(() => {
    if (!row || !handle) {
      return undefined;
    }
    return combine(
      draggable({
        element: row,
        dragHandle: handle,
        getInitialData: () => ({ type: DRAG_TYPE, id }),
        onGenerateDragPreview: ({ location, nativeSetDragImage }) => {
          setCustomNativeDragPreview({
            nativeSetDragImage,
            getOffset: preserveOffsetOnSource({
              element: row,
              input: location.current.input,
            }),
            render: ({ container }) => {
              const clone = row.cloneNode(true);
              if (!(clone instanceof HTMLElement)) {
                return;
              }
              clone.style.width = `${row.getBoundingClientRect().width}px`;
              container.append(clone);
            },
          });
        },
      }),
      dropTargetForElements({
        element: row,
        canDrop: ({ source }) =>
          source.data["type"] === DRAG_TYPE && source.data["id"] !== id,
        onDragEnter: () => setIsDropTarget(true),
        onDragLeave: () => setIsDropTarget(false),
        onDrop: ({ source }) => {
          setIsDropTarget(false);
          const dragged = source.data["id"];
          if (typeof dragged === "string") {
            handleDrop(dragged);
          }
        },
      }),
    );
  }, [row, handle, id, handleDrop]);
  // The focus leaves the row by pointer or keyboard alike.
  useExternalSyncEffect(() => {
    if (!row) {
      return undefined;
    }
    const onFocusOut = ({ relatedTarget }: FocusEvent) => {
      if (!(relatedTarget instanceof Node && row.contains(relatedTarget))) {
        leaveRow();
      }
    };
    row.addEventListener("focusout", onFocusOut);
    return () => row.removeEventListener("focusout", onFocusOut);
  }, [row, leaveRow]);

  return (
    <li
      className={cn(
        "bg-popover flex flex-wrap items-start gap-x-1 gap-y-1.5 px-2 py-2 text-xs first:rounded-t-md last:rounded-b-md",
        isDropTarget && "ring-primary ring-2 ring-inset",
      )}
      ref={setRow}
    >
      {isOnly ? null : (
        <Button
          aria-label={labelFor(t("internalLibrary.contributors.reorder"), name)}
          className="cursor-grab touch-none"
          data-contributor-handle=""
          onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              onStep(event.key === "ArrowUp" ? -1 : 1);
            }
          }}
          ref={setHandle}
          size="icon-sm"
          variant="ghost"
        >
          <GripVerticalIcon />
        </Button>
      )}
      <div className="flex-1 sm:w-30 sm:flex-none">
        <RoleMenu
          onChange={(role) => onChange({ ...contributor, role })}
          role={contributor.role}
        />
      </div>
      {/* On a phone the name takes the whole width under the row's controls. */}
      <div className="order-last grid min-w-0 basis-full grid-cols-1 items-center gap-1.5 sm:order-0 sm:flex-1 sm:basis-0 sm:grid-cols-2">
        <NameFields {...props} />
        <div className="empty:hidden sm:col-span-2">
          <SplitProposal {...props} />
        </div>
      </div>
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-label={labelFor(
                t("internalLibrary.contributors.nameActions"),
                name,
              )}
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          {name.type === "person" ? (
            <MenuItem
              onClick={() =>
                onChange({
                  ...contributor,
                  name: {
                    type: "person",
                    family: name.given,
                    given: name.family,
                  },
                })
              }
            >
              {t("internalLibrary.contributors.swap")}
            </MenuItem>
          ) : null}
          <MenuItem
            onClick={() =>
              onChange({ ...contributor, name: switchedKind(name) })
            }
          >
            {name.type === "person"
              ? t("internalLibrary.contributors.makeOrganization")
              : t("internalLibrary.contributors.makePerson")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Button
        aria-label={labelFor(t("common.remove"), name)}
        data-contributor-remove=""
        disabled={isOnly && isEmptyName(name)}
        disabledReason={t("internalLibrary.contributors.nothingToRemove")}
        onClick={props.onRemove}
        size="icon-sm"
        variant="ghost"
      >
        <XIcon />
      </Button>
    </li>
  );
};

/** A long list folds behind its first people; one or two more never do. */
const SHOWN_WHEN_FOLDED = 5;
const FOLDED_FROM = 8;

/**
 * Runs a change of the layout once no press is under way: a row that went
 * while the pointer is down would move the button being pressed.
 */
const usePointerRelease = () => {
  const isDown = useRef(false);
  const waiting = useRef<(() => void)[]>([]);
  useExternalSyncEffect(() => {
    const onDown = () => {
      isDown.current = true;
    };
    const flush = () => {
      isDown.current = false;
      for (const run of waiting.current.splice(0)) {
        run();
      }
    };
    // A press ends with its click; one that became a scroll has none.
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("click", flush);
    document.addEventListener("pointercancel", flush);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("click", flush);
      document.removeEventListener("pointercancel", flush);
    };
  }, []);
  return {
    afterRelease: (run: () => void) => {
      waiting.current.push(run);
      if (!isDown.current) {
        // The focus has not reached its next place yet.
        requestAnimationFrame(() => {
          for (const pending of waiting.current.splice(0)) {
            pending();
          }
        });
      }
    },
  };
};

/** What the last action took or added, while it can still be undone. */
type Undoable =
  | { type: "pasted"; count: number; before: readonly ContributorRow[] }
  | { type: "removed"; index: number; row: ContributorRow };

const isRowInUse = (row: Element | null): boolean =>
  row !== null &&
  // Its open menu holds the focus outside the row.
  (row.contains(document.activeElement) ||
    row.querySelector('[aria-expanded="true"]') !== null);

type ContributorsFieldProps = {
  people: readonly ContributorRow[];
  onPeopleChange: (next: readonly ContributorRow[]) => void;
};

/** The people and organizations behind a book, in the order it names them. */
export const ContributorsField = ({
  onPeopleChange,
  people,
}: ContributorsFieldProps) => {
  const t = useTranslations();
  const headingId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const [undoable, setUndoable] = useState<Undoable | null>(null);
  const [isFolded, setIsFolded] = useState(people.length >= FOLDED_FROM);

  const change = (
    next: readonly ContributorRow[],
    undo: Undoable | null = null,
  ) => {
    setUndoable(undo);
    onPeopleChange(next);
  };
  const focusIn = (index: number, selector: string) =>
    listRef.current?.children
      .item(index)
      ?.querySelector<HTMLElement>(selector)
      ?.focus();
  const move = (from: number, to: number) => {
    const moved = people.at(from);
    if (moved !== undefined && from >= 0 && to >= 0 && to < people.length) {
      flushSync(() =>
        change(people.toSpliced(from, 1).toSpliced(to, 0, moved)),
      );
      focusIn(to, "[data-contributor-handle]");
    }
  };
  /** Adds a row to fill in, in place of any left empty before it. */
  const add = (after: number, name: LibraryContributorName) => {
    const kept = people.slice(0, after).filter((row) => !isEmptyName(row.name));
    const rest = people.slice(after).filter((row) => !isEmptyName(row.name));
    // A new row takes the role of the one before it.
    const role = kept.at(-1)?.role ?? "author";
    flushSync(() => {
      setIsFolded(false);
      change([...kept, newRow({ name, role }), ...rest]);
    });
    focusIn(kept.length, "[data-contributor-name]");
  };
  const paste = (index: number, names: readonly LibraryContributorName[]) => {
    const target = people.at(index);
    if (target === undefined) {
      return;
    }
    const rows = names.map((name) => newRow({ name, role: target.role }));
    change(
      [
        ...people.slice(0, isEmptyName(target.name) ? index : index + 1),
        ...rows,
        ...people.slice(index + 1),
      ],
      { type: "pasted", before: people, count: names.length },
    );
  };
  const remove = (index: number) => {
    const row = people.at(index);
    if (row === undefined) {
      return;
    }
    const left = people.toSpliced(index, 1);
    flushSync(() =>
      change(
        left.length === 0
          ? [newRow({ role: "author", name: EMPTY_PERSON })]
          : left,
        isEmptyName(row.name) ? null : { type: "removed", index, row },
      ),
    );
    focusIn(Math.max(index - 1, 0), "[data-contributor-name]");
  };
  const undo = (taken: Undoable) => {
    switch (taken.type) {
      case "pasted":
        change(taken.before);
        return;
      case "removed":
        change(
          people
            .filter(({ name }) => !isEmptyName(name))
            .toSpliced(taken.index, 0, taken.row),
        );
        return;
      default:
        taken satisfies never;
        panic("Unhandled undo of the people field");
    }
  };
  const dropIfEmpty = useLatestCallback((id: string) => {
    const index = people.findIndex((row) => row.id === id);
    const row = people.at(index);
    if (
      index !== -1 &&
      row !== undefined &&
      isEmptyName(row.name) &&
      people.length > 1 &&
      !isRowInUse(listRef.current?.children.item(index) ?? null)
    ) {
      onPeopleChange(people.toSpliced(index, 1));
    }
  });
  const pointer = usePointerRelease();

  const shown = isFolded ? people.slice(0, SHOWN_WHEN_FOLDED) : people;
  const isEmpty = people.every(({ name }) => isEmptyName(name));
  return (
    <section
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-2"
    >
      <Heading level={3} variant="label" id={headingId}>
        {t("internalLibrary.contributors.people")}
      </Heading>
      <div className="rounded-md border">
        {shown.some(({ name }) => name.type === "person") ? (
          <ColumnHeadings hasHandles={people.length > 1} />
        ) : null}
        <ul className="divide-y" ref={listRef}>
          {shown.map((contributor, index) => (
            <PersonRow
              contributor={contributor}
              index={index}
              isOnly={people.length === 1}
              key={contributor.id}
              onChange={(next) => change(people.with(index, next))}
              onDropRow={(id, to) =>
                move(
                  people.findIndex((person) => person.id === id),
                  to,
                )
              }
              onEnter={() => {
                if (index + 1 < people.length) {
                  focusIn(index + 1, "[data-contributor-name]");
                } else if (!isEmptyName(contributor.name)) {
                  add(index + 1, EMPTY_PERSON);
                }
              }}
              onLeave={() =>
                pointer.afterRelease(() => dropIfEmpty(contributor.id))
              }
              onPaste={(names) => paste(index, names)}
              onRemove={() => remove(index)}
              onStep={(delta) => move(index, index + delta)}
            />
          ))}
        </ul>
        {isFolded ? (
          <div className="border-t p-1">
            <Button
              onClick={() => setIsFolded(false)}
              size="sm"
              variant="muted"
            >
              {t("internalLibrary.contributors.more", {
                count: people.length - SHOWN_WHEN_FOLDED,
              })}
              <ChevronDownIcon className="size-3" />
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
        <Button
          onClick={() => add(people.length, EMPTY_PERSON)}
          size="sm"
          variant="ghost"
        >
          <PlusIcon />
          {t("internalLibrary.contributors.addPerson")}
        </Button>
        <Button
          onClick={() => add(people.length, { type: "organization", name: "" })}
          size="sm"
          variant="ghost"
        >
          <PlusIcon />
          {t("internalLibrary.contributors.addOrganization")}
        </Button>
      </div>
      {isEmpty && undoable === null ? (
        <p className="text-muted-foreground text-xs">
          {t("internalLibrary.contributors.pasteHint")}
        </p>
      ) : null}
      {undoable === null ? null : (
        <p
          className="text-muted-foreground flex items-center gap-2 text-xs"
          role="status"
        >
          {undoable.type === "pasted"
            ? t("internalLibrary.contributors.pasted", {
                count: undoable.count,
              })
            : t("internalLibrary.contributors.removed", {
                name: displayName(undoable.row.name),
              })}
          <Button onClick={() => undo(undoable)} size="xs" variant="outline">
            {t("common.undo")}
          </Button>
        </p>
      )}
    </section>
  );
};
