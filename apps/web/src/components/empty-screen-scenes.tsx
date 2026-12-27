import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DocumentMark } from "@stll/ui/document-mark";
import type { DocumentMarkKind } from "@stll/ui/document-mark";
import { FlutedGlass } from "@stll/ui/fluted-glass";
import { CheckIcon, SearchIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  SetupDocument,
  SetupFocus,
  SetupScene,
  SetupSurface,
} from "@stll/ui/setup-stage";
import { TextMark } from "@stll/ui/text-mark";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { UserIdentityAvatar } from "@/components/user-avatar";
import { useFormatter } from "@/i18n/formatting-context";
import { keysOf } from "@/lib/arrays";
import { DAY_AND_MONTH_FORMAT } from "@/lib/relative-time";

/*
 * What a first-use screen shows of the page it stands on: the one thing the
 * page does, at work on one made-up matter, and answering a press. Each scene
 * has a composition of its own, so no two pages open on the same picture.
 * Names are sample data and stay as they are in every language; sentences are
 * copy, and dates and amounts follow the reader's own format.
 */

const SAMPLE_CURRENCY = "EUR";
const MATTER = "Meridian";
const CLIENT = "Northstar Robotics";

/** Where each scene's glass is cut, so no two pages share their light. */
const GLASS_PLACEMENT = {
  clauses: 7,
  contacts: 6,
  documents: 3,
  expenses: 8,
  invoices: 4,
  mail: 10,
  matters: 1,
  skills: 10,
  templates: 2,
  time: 9,
  workflows: 5,
} as const;

const SCENE_COUNT = Object.keys(GLASS_PLACEMENT).length;

const Stage = ({
  answer,
  children,
  name,
}: {
  /** Which of its answers the scene shows, from 0. The glass rests while an
   *  answer stands and glides once to the next one's place. */
  answer: number;
  children: ReactNode;
  name: keyof typeof GLASS_PLACEMENT;
}) => (
  <>
    <FlutedGlass
      placement={GLASS_PLACEMENT[name] + answer * SCENE_COUNT}
      variant="heavy"
    />
    <SetupScene name={name}>{children}</SetupScene>
  </>
);

const useSceneText = () => useTranslations("common.emptyScreen.scenes");

const useSampleFormat = () => {
  const format = useFormatter();
  const day = (isoDate: string) =>
    Temporal.PlainDate.from(isoDate).toZonedDateTime("UTC").epochMilliseconds;
  return {
    amount: (value: number) =>
      format.number(value, {
        currency: SAMPLE_CURRENCY,
        maximumFractionDigits: 0,
        style: "currency",
      }),
    date: (isoDate: string) =>
      format.dateTime(day(isoDate), {
        ...DAY_AND_MONTH_FORMAT,
        timeZone: "UTC",
      }),
    hours: (value: number) =>
      format.number(value, {
        minimumFractionDigits: 1,
        style: "unit",
        unit: "hour",
      }),
    number: (value: number) =>
      format.number(value, { minimumFractionDigits: 1 }),
  };
};

const PictureText = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <TruncatedText className={className} hint={false}>
    {children}
  </TruncatedText>
);

/** What a choice changes, one version over the other: the box keeps the
 *  largest one's size and only the chosen version is in focus. The others are
 *  inert, since they lie over it and would take its presses. */
const Swap = <Choice extends string>({
  chosen,
  className,
  versions,
}: {
  chosen: Choice;
  className?: string;
  versions: readonly { content: ReactNode; id: Choice }[];
}) => (
  <span className={cn("grid min-w-0", className)}>
    {versions.map(({ content, id }) => (
      <span
        className="col-start-1 row-start-1 min-w-0"
        data-slot="swap-version"
        inert={id !== chosen}
        key={id}
      >
        <SetupFocus className="block" focus={id === chosen ? "shown" : "gone"}>
          {content}
        </SetupFocus>
      </span>
    ))}
  </span>
);

/** The one question a scene lets the reader answer. */
const Choice = <Value extends string>({
  isOneRow = false,
  label,
  onChange,
  options,
  value,
}: {
  /** Labels short enough to stand side by side on a phone too. */
  isOneRow?: boolean;
  label: string;
  onChange: (value: Value) => void;
  options: readonly { label: ReactNode; value: Value }[];
  value: Value;
}) => (
  <ToggleGroup<Value>
    aria-label={label}
    className={cn(
      "h-auto max-w-full",
      !isOneRow && "max-sm:grid max-sm:grid-cols-2",
    )}
    onValueChange={([next]) => {
      if (next !== undefined) {
        onChange(next);
      }
    }}
    size="sm"
    value={[value]}
  >
    {options.map((option) => (
      <ToggleGroupItem<Value> key={option.value} value={option.value}>
        {option.label}
      </ToggleGroupItem>
    ))}
  </ToggleGroup>
);

const File = ({
  className,
  kind,
  name,
}: {
  className?: string;
  kind: DocumentMarkKind;
  name: string;
}) => (
  <span className={cn("flex min-w-0 items-center gap-2.5", className)}>
    <DocumentMark className="size-5 shrink-0" kind={kind} />
    <PictureText>
      <bdi>{name}</bdi>
    </PictureText>
  </span>
);

/** One of a scene's choices: its look is what it holds, not a button's box. */
const SceneChoice = ({
  children,
  className,
  label,
  onPick,
  picked,
  shape,
}: {
  children: ReactNode;
  className?: string;
  /** Names a choice that shows no text. */
  label?: string;
  onPick: () => void;
  picked: boolean;
  shape?: "round";
}) => (
  <Button
    aria-label={label}
    aria-pressed={picked}
    className={className}
    onClick={onPick}
    shape={shape}
    variant="plain"
  >
    {children}
  </Button>
);

/** The blue outline of the card a scene has picked, drawn over the card so
 *  nothing in it moves. */
const PickedOutline = ({ picked }: { picked: boolean }) => (
  <span
    aria-hidden="true"
    className={cn(
      "pointer-events-none absolute inset-0 rounded-xl border-2 border-(--option-blue) transition-opacity duration-300 ease-out motion-reduce:transition-none",
      picked ? "opacity-100" : "opacity-0",
    )}
  />
);

const BIG_CLASS = "block text-2xl leading-tight font-light tracking-tight";

/** Each part of a matter, with its place in the row of words. */
const MATTER_PART_ORDER = {
  documents: 0,
  deadlines: 1,
  time: 2,
  invoices: 3,
} as const;
type MatterPart = keyof typeof MATTER_PART_ORDER;

/** One matter, and everything about the case behind its four words. */
export const MattersPreview = () => {
  const t = useSceneText();
  const words = useTranslations();
  const { amount, date, hours } = useSampleFormat();
  const [part, setPart] = useState<MatterPart>("documents");
  const fact = (big: ReactNode, small: string) => (
    <>
      <span className={BIG_CLASS}>{big}</span>
      <span className="text-muted-foreground mt-1.5 block text-sm">
        {small}
      </span>
    </>
  );
  return (
    <Stage answer={MATTER_PART_ORDER[part]} name="matters">
      <div className="absolute inset-x-3 top-14 sm:inset-x-20">
        <SetupSurface>
          <div className="flex flex-col gap-6 p-4 sm:p-6">
            <span className="flex items-center gap-3">
              <MatterIcon
                className="size-10 shrink-0"
                matter={{ color: null, id: MATTER, name: MATTER }}
              />
              <span className="flex min-w-0 flex-col">
                <PictureText className="text-lg font-medium">
                  {MATTER}
                </PictureText>
                <PictureText className="text-muted-foreground text-sm">
                  {CLIENT}
                </PictureText>
              </span>
            </span>
            <Choice
              label={MATTER}
              onChange={setPart}
              options={[
                { label: words("common.documents"), value: "documents" },
                { label: words("tasks.deadlines"), value: "deadlines" },
                { label: t("matters.time"), value: "time" },
                { label: t("matters.invoices"), value: "invoices" },
              ]}
              value={part}
            />
            <Swap
              chosen={part}
              versions={[
                {
                  content: fact(
                    <File
                      className="[&_svg]:size-7"
                      kind="word"
                      name="Supply agreement.docx"
                    />,
                    t("matters.documentsMore", { count: 11 }),
                  ),
                  id: "documents",
                },
                {
                  content: fact(
                    t("matters.deadline"),
                    t("matters.deadlineWhen", { date: date("2026-02-12") }),
                  ),
                  id: "deadlines",
                },
                {
                  content: fact(hours(12.4), t("matters.timeThisMonth")),
                  id: "time",
                },
                {
                  content: fact(
                    amount(4820),
                    t("matters.invoicePaid", { date: date("2026-01-31") }),
                  ),
                  id: "invoices",
                },
              ]}
            />
          </div>
        </SetupSurface>
      </div>
    </Stage>
  );
};

type Client = "greenleaf" | "northstar";
type Fee = "fixed" | "hourly";

const CLIENT_NAME = {
  greenleaf: "Greenleaf",
  northstar: CLIENT,
} as const satisfies Record<Client, string>;

/** Two answers on the left, and the finished contract that follows them. */
export const TemplatesPreview = () => {
  const t = useSceneText();
  const { amount } = useSampleFormat();
  const [client, setClient] = useState<Client>("northstar");
  const [fee, setFee] = useState<Fee>("hourly");
  const filled = (content: ReactNode) => (
    <TextMark tone="option-sky" variant="fill">
      {content}
    </TextMark>
  );
  const question = (label: string, answers: ReactNode) => (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium">{label}</span>
      {answers}
    </div>
  );
  return (
    <Stage
      answer={(client === "northstar" ? 0 : 1) + (fee === "hourly" ? 0 : 2)}
      name="templates"
    >
      <SetupSurface className="absolute start-1/3 -end-6 top-8 -bottom-10 max-sm:start-10 max-sm:top-56 sm:start-64">
        <div className="ps-12 pe-12 pt-8 max-sm:ps-6 max-sm:pt-12">
          <File
            className="text-muted-foreground text-sm max-sm:hidden"
            kind="word"
            name="Services agreement.docx"
          />
          <p className="mt-6 text-3xl font-light tracking-tight max-sm:hidden">
            {t("templates.title")}
          </p>
          <p className="mt-6 text-lg leading-relaxed font-light">
            <Swap
              chosen={client}
              versions={keysOf(CLIENT_NAME).map((id) => ({
                content: t.rich("templates.parties", {
                  client: () => filled(CLIENT_NAME[id]),
                }),
                id,
              }))}
            />
          </p>
          <p className="mt-4 text-lg leading-relaxed font-light">
            <Swap
              chosen={fee}
              versions={[
                {
                  content: t.rich("templates.hourly", {
                    amount: () => filled(amount(180)),
                  }),
                  id: "hourly",
                },
                {
                  content: t.rich("templates.fixed", {
                    amount: () => filled(amount(4000)),
                  }),
                  id: "fixed",
                },
              ]}
            />
          </p>
        </div>
      </SetupSurface>
      <SetupSurface className="absolute start-4 top-14 sm:start-8 sm:top-20">
        <div className="flex flex-col gap-5 p-5">
          {question(
            t("templates.client"),
            <Choice
              label={t("templates.client")}
              onChange={setClient}
              options={[
                { label: "Northstar", value: "northstar" },
                { label: "Greenleaf", value: "greenleaf" },
              ]}
              value={client}
            />,
          )}
          {question(
            t("templates.fee"),
            <Choice
              label={t("templates.fee")}
              onChange={setFee}
              options={[
                { label: t("templates.feeHourly"), value: "hourly" },
                { label: t("templates.feeFixed"), value: "fixed" },
              ]}
              value={fee}
            />,
          )}
        </div>
      </SetupSurface>
    </Stage>
  );
};

/** What the search looks for, with its place in the row of answers. */
const TERM_ORDER = { cap: 0, notice: 1 } as const;
type Term = keyof typeof TERM_ORDER;

const Passage = ({
  children,
  className,
  kind,
  name,
}: {
  children: ReactNode;
  className: string;
  kind: DocumentMarkKind;
  name: string;
}) => (
  <SetupSurface className={cn("absolute", className)}>
    <div className="flex flex-col gap-4 p-5">
      <File className="text-sm font-medium" kind={kind} name={name} />
      <span className="text-xl leading-relaxed font-light">{children}</span>
    </div>
  </SetupSurface>
);

/** One search over the matter: the passage lights up in every document. */
export const DocumentsPreview = () => {
  const t = useSceneText();
  const [term, setTerm] = useState<Term>("cap");
  const passage = (id: "agreement" | "nda") => (
    <Swap
      chosen={term}
      versions={keysOf(TERM_ORDER).map((version) => ({
        content: t.rich(`documents.${id}.${version}`, {
          hit: (chunks) => (
            <TextMark tone="option-yellow" variant="fill">
              {chunks}
            </TextMark>
          ),
        }),
        id: version,
      }))}
    />
  );
  return (
    <Stage answer={TERM_ORDER[term]} name="documents">
      <Passage
        className="start-4 end-8 top-28 -bottom-6 sm:start-10 sm:end-auto sm:top-32 sm:w-1/2"
        kind="word"
        name="Supply agreement.docx"
      >
        {passage("agreement")}
      </Passage>
      <Passage
        className="start-8 end-4 top-66 -bottom-6 sm:start-auto sm:end-10 sm:top-44 sm:w-5/12"
        kind="pdf"
        name="Northstar NDA.pdf"
      >
        {passage("nda")}
      </Passage>
      <div className="absolute inset-x-0 top-12 flex justify-center px-4">
        <SetupSurface className="max-w-full">
          <div className="flex items-center gap-3 py-2 ps-4 pe-2">
            <SearchIcon className="text-muted-foreground size-5 shrink-0" />
            <Choice
              label={t("documents.search")}
              onChange={setTerm}
              options={[
                { label: t("documents.cap"), value: "cap" },
                { label: t("documents.notice"), value: "notice" },
              ]}
              value={term}
            />
          </div>
        </SetupSurface>
      </div>
    </Stage>
  );
};

const RATE = 180;
/** One invoice line and the space under it: `text-sm` and `gap-3`. */
const INVOICE_LINE_REM = 2;
const SAMPLE_ENTRIES = [
  { hours: 2.5, id: "review" },
  { hours: 1.2, id: "call" },
  { hours: 4, id: "draft" },
] as const;
type EntryId = (typeof SAMPLE_ENTRIES)[number]["id"];

/** Recorded work on one side, the invoice it adds up to on the other. */
export const InvoicesPreview = () => {
  const t = useSceneText();
  const { amount, number } = useSampleFormat();
  const [billed, setBilled] = useState<readonly EntryId[]>(["review", "draft"]);
  const lines = SAMPLE_ENTRIES.filter(({ id }) => billed.includes(id));
  const total = lines.reduce((sum, { hours }) => sum + hours * RATE, 0);
  return (
    <Stage answer={billed.length} name="invoices">
      <SetupSurface className="absolute inset-x-4 top-12 -bottom-8 sm:inset-x-auto sm:end-12 sm:top-10 sm:w-80">
        <div className="flex flex-col px-6 pt-5 sm:px-8 sm:pt-6">
          <span className="text-muted-foreground text-sm">
            {t("invoices.number", { number: "2026-014" })}
          </span>
          <span
            aria-live="polite"
            className="mt-1 text-4xl font-light tracking-tight tabular-nums"
          >
            {amount(total)}
          </span>
          <span className="mt-6 flex flex-col gap-3 border-t pt-4 text-sm max-sm:hidden">
            {/* A line left out leaves focus, and the ones after it move up. */}
            {SAMPLE_ENTRIES.map(({ hours, id }, index) => (
              <span
                className="transition-[translate] duration-300 ease-out motion-reduce:transition-none"
                inert={!billed.includes(id)}
                key={id}
                style={{
                  translate: `0 ${
                    -INVOICE_LINE_REM *
                    SAMPLE_ENTRIES.slice(0, index).filter(
                      (entry) => !billed.includes(entry.id),
                    ).length
                  }rem`,
                }}
              >
                <SetupFocus focus={billed.includes(id) ? "shown" : "gone"}>
                  <span className="flex justify-between gap-3">
                    <PictureText>{t(`invoices.${id}`)}</PictureText>
                    <span className="tabular-nums">{amount(hours * RATE)}</span>
                  </span>
                </SetupFocus>
              </span>
            ))}
          </span>
        </div>
      </SetupSurface>
      <SetupSurface className="absolute inset-x-8 top-44 sm:inset-x-auto sm:start-12 sm:top-28 sm:w-72">
        <div className="flex flex-col p-2">
          {SAMPLE_ENTRIES.map(({ hours, id }) => (
            <Label key={id} variant="choice">
              <Checkbox
                checked={billed.includes(id)}
                onCheckedChange={(checked) =>
                  setBilled((current) =>
                    checked
                      ? [...current, id]
                      : current.filter((entry) => entry !== id),
                  )
                }
              />
              <PictureText className="flex-1 font-medium">
                {t(`invoices.${id}`)}
              </PictureText>
              <span className="text-muted-foreground tabular-nums">
                {number(hours)}
              </span>
            </Label>
          ))}
        </div>
      </SetupSurface>
    </Stage>
  );
};

const CALL_HOURS = { half: 0.5, one: 1, two: 2 } as const;
type CallLength = keyof typeof CALL_HOURS;
const CALL_LENGTHS = keysOf(CALL_HOURS);
/** Everything else logged in the sample month. */
const OTHER_HOURS = SAMPLE_ENTRIES.filter(({ id }) => id !== "call");

/** A month of work on one matter, as one call is added to it. */
export const TimePreview = () => {
  const t = useSceneText();
  const words = useTranslations("billing");
  const { hours } = useSampleFormat();
  const [length, setLength] = useState<CallLength>("one");
  const call = CALL_HOURS[length];
  let total = call;
  for (const entry of OTHER_HOURS) {
    total += entry.hours;
  }
  const line = (id: EntryId, entryHours: number) => (
    <span className="flex justify-between gap-3" key={id}>
      <PictureText>{t(`invoices.${id}`)}</PictureText>
      <span className="shrink-0 tabular-nums">{hours(entryHours)}</span>
    </span>
  );
  return (
    <Stage answer={CALL_LENGTHS.indexOf(length)} name="time">
      <SetupSurface className="absolute inset-x-4 top-12 sm:inset-x-auto sm:start-12 sm:top-14 sm:w-96">
        <div className="flex flex-col px-6 py-5 sm:px-8 sm:py-6">
          <span className="text-muted-foreground text-sm">
            {t("matters.timeThisMonth")}
          </span>
          <span
            aria-live="polite"
            className="mt-1 text-4xl font-light tracking-tight tabular-nums"
          >
            {hours(total)}
          </span>
          <span className="mt-6 flex flex-col gap-3 border-t pt-4 text-sm">
            {line("call", call)}
            {OTHER_HOURS.map((entry) => line(entry.id, entry.hours))}
          </span>
        </div>
      </SetupSurface>
      <SetupSurface className="absolute inset-x-8 bottom-8 sm:inset-x-auto sm:end-10 sm:bottom-10 sm:w-64">
        <div className="flex flex-col gap-3 p-4">
          <PictureText className="text-sm font-medium">
            {t("invoices.call")}
          </PictureText>
          <Choice
            isOneRow
            label={words("duration")}
            onChange={setLength}
            options={CALL_LENGTHS.map((value) => ({
              label: hours(CALL_HOURS[value]),
              value,
            }))}
            value={length}
          />
        </div>
      </SetupSurface>
    </Stage>
  );
};

const SAMPLE_EXPENSES = [
  { amount: 200, id: "filing_fee" },
  { amount: 64, id: "travel" },
  { amount: 18, id: "courier" },
] as const;
type ExpenseId = (typeof SAMPLE_EXPENSES)[number]["id"];

/** What was paid for a matter, and how much of it the client is charged. */
export const ExpensesPreview = () => {
  const words = useTranslations("billing");
  const { amount } = useSampleFormat();
  const [charged, setCharged] = useState<readonly ExpenseId[]>([
    "filing_fee",
    "travel",
  ]);
  let total = 0;
  for (const expense of SAMPLE_EXPENSES) {
    total += charged.includes(expense.id) ? expense.amount : 0;
  }
  return (
    <Stage answer={charged.length} name="expenses">
      <SetupSurface className="absolute inset-x-4 top-14 sm:inset-x-24 sm:top-16">
        <div className="flex flex-col p-4 sm:p-6">
          <span className="flex flex-col px-2">
            <span className="text-muted-foreground text-sm">
              {words("billable")}
            </span>
            <span
              aria-live="polite"
              className="mt-1 text-4xl font-light tracking-tight tabular-nums"
            >
              {amount(total)}
            </span>
          </span>
          <span className="mt-5 flex flex-col border-t pt-3">
            {SAMPLE_EXPENSES.map((expense) => (
              <Label key={expense.id} variant="choice">
                <Checkbox
                  checked={charged.includes(expense.id)}
                  onCheckedChange={(checked) =>
                    setCharged((current) =>
                      checked
                        ? [...current, expense.id]
                        : current.filter((id) => id !== expense.id),
                    )
                  }
                />
                <PictureText className="flex-1 font-medium">
                  {words(`expenses.categories.${expense.id}`)}
                </PictureText>
                <span className="text-muted-foreground tabular-nums">
                  {amount(expense.amount)}
                </span>
              </Label>
            ))}
          </span>
        </div>
      </SetupSurface>
    </Stage>
  );
};

type WorkflowState = "approved" | "waiting";
const WORKFLOW_STEPS = [{ id: "read" }, { id: "compare" }] as const;

const StepMark = ({ done }: { done: boolean }) => (
  <span
    className={cn(
      "bg-background relative grid size-8 shrink-0 place-items-center rounded-full border shadow-xs",
      done && "border-success/40",
    )}
  >
    <SetupFocus className="size-full" focus={done ? "shown" : "gone"}>
      <span className="bg-success/16 text-success-foreground grid size-full place-items-center rounded-full">
        <CheckIcon className="size-4" />
      </span>
    </SetupFocus>
  </span>
);

/** A document goes in at the top; the steps run down to the one that is the
 *  reader's: the approval. */
export const WorkflowsPreview = () => {
  const t = useSceneText();
  const words = useTranslations();
  const [state, setState] = useState<WorkflowState>("waiting");
  const approved = state === "approved";
  return (
    <Stage answer={approved ? 1 : 0} name="workflows">
      <SetupSurface className="absolute inset-x-0 top-10 mx-auto w-fit">
        <File
          className="px-5 py-3.5 text-sm font-medium"
          kind="pdf"
          name="Incoming NDA.pdf"
        />
      </SetupSurface>
      <div className="absolute inset-x-4 top-28 mx-auto flex max-w-sm flex-col">
        <ol className="before:bg-border relative flex flex-col gap-5 before:absolute before:inset-y-4 before:start-4 before:w-px">
          {WORKFLOW_STEPS.map(({ id }) => (
            <li className="flex items-center gap-4" key={id}>
              <StepMark done />
              <SetupSurface className="min-w-0 flex-1">
                <span className="block px-4 py-2.5 text-sm">
                  {t(`workflows.${id}`)}
                </span>
              </SetupSurface>
            </li>
          ))}
          <li className="flex items-center gap-4">
            <StepMark done={approved} />
            <SetupSurface className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-3 py-3 ps-4 pe-3">
                <span aria-hidden="true">
                  <Swap
                    chosen={state}
                    className="text-base font-medium"
                    versions={[
                      { content: t("workflows.yourTurn"), id: "waiting" },
                      { content: t("workflows.saved"), id: "approved" },
                    ]}
                  />
                </span>
                {/* The focus stays on the button, so the answer is spoken. */}
                <span className="sr-only" role="status">
                  {approved ? t("workflows.saved") : t("workflows.yourTurn")}
                </span>
                <Button
                  onClick={() => setState(approved ? "waiting" : "approved")}
                  size="sm"
                  variant={approved ? "ghost" : "outline"}
                >
                  {approved
                    ? words("guides.action.replay")
                    : t("workflows.approve")}
                </Button>
              </div>
            </SetupSurface>
          </li>
        </ol>
      </div>
    </Stage>
  );
};

/** A lease goes in, and the skill finds what the firm would have found. */
export const SkillsPreview = () => {
  const t = useTranslations("knowledge.agentSkills.overview");
  return (
    <Stage answer={0} name="skills">
      <SetupSurface className="absolute end-4 top-14 w-fit max-w-[80%] sm:end-16">
        <span className="flex flex-col gap-2.5 px-5 py-3.5 text-sm">
          <File kind="word" name="Commercial lease.docx" />
          {t("sceneAsk")}
        </span>
      </SetupSurface>
      <SetupSurface className="absolute start-4 top-48 w-[calc(100%-2rem)] max-w-sm sm:start-16">
        <div className="flex flex-col gap-2 px-5 py-4">
          <span className="text-base font-medium">{t("sceneFound")}</span>
          <span className="text-muted-foreground text-sm">
            {t("sceneClause")}
          </span>
        </div>
      </SetupSurface>
    </Stage>
  );
};

const SAMPLE_CONTACTS = [
  { email: "eva@northstar.example", id: "eva", name: "Eva Svobodová" },
  { email: "lukas@crown.example", id: "lukas", name: "Lukas Weber" },
  { email: "amira@dunaj.example", id: "amira", name: "Amira Haddad" },
] as const;
type ContactId = (typeof SAMPLE_CONTACTS)[number]["id"];

/** Three people, and where the one picked is used. */
export const ContactsPreview = () => {
  const t = useSceneText();
  const [chosen, setChosen] = useState<ContactId>("eva");
  return (
    <Stage
      answer={SAMPLE_CONTACTS.findIndex(({ id }) => id === chosen)}
      name="contacts"
    >
      <div className="absolute inset-x-0 top-12 flex justify-center gap-6">
        {SAMPLE_CONTACTS.map(({ id, name }) => (
          <SceneChoice
            key={id}
            label={name}
            onPick={() => setChosen(id)}
            picked={id === chosen}
            shape="round"
          >
            <UserIdentityAvatar
              className={cn(
                "size-16 text-lg shadow-lg ring-3 transition-[scale] duration-300 ease-out motion-reduce:transition-none",
                id === chosen
                  ? "scale-110 ring-(--option-blue)"
                  : "scale-90 ring-transparent",
              )}
              image={null}
              name={name}
            />
          </SceneChoice>
        ))}
      </div>
      <SetupSurface className="absolute inset-x-4 top-36 mx-auto max-w-md">
        <Swap
          chosen={chosen}
          versions={SAMPLE_CONTACTS.map(({ email, id, name }) => ({
            content: (
              <span className="flex flex-col p-6">
                <span className={BIG_CLASS}>{name}</span>
                <span className="text-muted-foreground mt-1 text-sm">
                  <bdi>{email}</bdi>
                </span>
                <span className="mt-5 border-t pt-4 text-sm">
                  {t(`contacts.${id}`)}
                </span>
              </span>
            ),
            id,
          }))}
        />
      </SetupSurface>
    </Stage>
  );
};

const SAMPLE_MAIL = [
  { id: "court", date: "2027-02-03" },
  { id: "client", date: "2027-02-01" },
] as const;
type MailId = (typeof SAMPLE_MAIL)[number]["id"];

/** Two messages of one matter, and the text of the one picked. */
export const MailPreview = () => {
  const t = useSceneText();
  const { date } = useSampleFormat();
  const [open, setOpen] = useState<MailId>("court");
  const sender = {
    client: "Eva Svobodová",
    court: t("mail.court.name"),
  } as const satisfies Record<MailId, string>;
  return (
    <Stage answer={SAMPLE_MAIL.findIndex(({ id }) => id === open)} name="mail">
      <SetupSurface className="absolute inset-x-4 top-14 flex flex-col overflow-hidden sm:inset-x-20">
        {SAMPLE_MAIL.map(({ date: day, id }) => (
          <SceneChoice
            className="block w-full"
            key={id}
            onPick={() => setOpen(id)}
            picked={id === open}
          >
            <span className="relative flex w-full items-center gap-4 border-b px-5 py-4 text-start text-sm">
              <PictureText className="flex-1 font-medium">
                <bdi>{sender[id]}</bdi>
              </PictureText>
              <span className="text-muted-foreground tabular-nums">
                {date(day)}
              </span>
              <PickedOutline picked={id === open} />
            </span>
          </SceneChoice>
        ))}
        <Swap
          chosen={open}
          className="p-6"
          versions={SAMPLE_MAIL.map(({ id }) => ({
            content: <span className={BIG_CLASS}>{t(`mail.${id}.text`)}</span>,
            id,
          }))}
        />
      </SetupSurface>
    </Stage>
  );
};

const SAMPLE_CLAUSES = [
  {
    id: "liability",
    nameKey: "publicTools.discovery.review.liabilityCap",
  },
  { id: "secrecy", nameKey: "common.emptyScreen.scenes.clauses.secrecy.name" },
  { id: "courts", nameKey: "common.emptyScreen.scenes.clauses.courts.name" },
] as const;
type ClauseId = (typeof SAMPLE_CLAUSES)[number]["id"];

/** Clauses kept as cards; the one picked lands in the document. */
export const ClausesPreview = () => {
  const t = useSceneText();
  const words = useTranslations();
  const [chosen, setChosen] = useState<ClauseId>("liability");
  return (
    <Stage
      answer={SAMPLE_CLAUSES.findIndex(({ id }) => id === chosen)}
      name="clauses"
    >
      <SetupDocument
        className="absolute start-6 -end-10 top-8 -bottom-16 sm:start-24"
        clause={t(`clauses.${chosen}.text`)}
        clauseBefore={t("clauses.before")}
        matter="Supply agreement"
      />
      <div className="absolute inset-x-3 bottom-5 flex justify-center gap-2 sm:inset-x-4 sm:gap-3">
        {SAMPLE_CLAUSES.map(({ id, nameKey }) => (
          <div
            className={cn(
              "relative w-40 transition-[translate] duration-300 ease-out motion-reduce:transition-none",
              id === chosen && "-translate-y-2",
            )}
            key={id}
          >
            <SetupSurface className="h-full">
              <SceneChoice
                className="size-full"
                onPick={() => setChosen(id)}
                picked={id === chosen}
              >
                <span className="block w-full p-3 text-start text-xs font-medium sm:p-4 sm:text-sm">
                  {words(nameKey)}
                </span>
              </SceneChoice>
            </SetupSurface>
            {/* The card lies on white paper, so it keeps an edge at rest. */}
            <span
              aria-hidden="true"
              className="border-border pointer-events-none absolute inset-0 rounded-xl border"
            />
            <PickedOutline picked={id === chosen} />
          </div>
        ))}
      </div>
    </Stage>
  );
};
