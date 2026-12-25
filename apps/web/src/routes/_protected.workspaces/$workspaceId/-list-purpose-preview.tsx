import type { ReactNode } from "react";

import type { ListPurpose } from "@stll/api-contract/list-purposes";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";
import { CircleCheckIcon, CircleIcon } from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import {
  List,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";

import { DocumentIcon } from "@/components/document-icon";
import { useFormatter } from "@/i18n/formatting-context";
import { DAY_AND_MONTH_FORMAT } from "@/lib/relative-time";
import { PURPOSE_ICON } from "@/routes/_protected.workspaces/$workspaceId/-list-purposes.logic";

/*
 * What a first-use screen shows of the page it stands on. The rows are the
 * product's own, holding the records of one made-up matter: sample data, not
 * interface copy, so names stay as they are in every language while dates and
 * amounts follow the reader's own format.
 */

const SAMPLE_CURRENCY = "EUR";

const useSampleDate = () => {
  const format = useFormatter();
  return (isoDate: string) =>
    format.dateTime(
      Temporal.PlainDate.from(isoDate).toZonedDateTime("UTC").epochMilliseconds,
      { ...DAY_AND_MONTH_FORMAT, timeZone: "UTC" },
    );
};

/** The list lifted off the glass behind it. */
const PreviewList = ({ children }: { children: ReactNode }) => (
  <div className="rounded-xl shadow-lg">
    <List>{children}</List>
  </div>
);

type PreviewRowProps = {
  description: string;
  media: ReactNode;
  title: string;
  trailing?: ReactNode;
};

const PreviewRow = ({
  description,
  media,
  title,
  trailing,
}: PreviewRowProps) => (
  <ListItem>
    {media}
    <ListItemContent>
      <ListItemTitle>{title}</ListItemTitle>
      <ListItemDescription>{description}</ListItemDescription>
    </ListItemContent>
    {trailing !== undefined && (
      <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
        {trailing}
      </span>
    )}
  </ListItem>
);

const SPA_FILE = "Meridian SPA v3.docx";
const NDA_FILE = "Northstar NDA.pdf";

const SAMPLE_FACTS = {
  price: {
    file: SPA_FILE,
    name: "Purchase price",
    source: `${SPA_FILE}, p. 4`,
  },
  closing: { file: SPA_FILE, name: "Closing", source: `${SPA_FILE}, p. 9` },
  cap: { file: SPA_FILE, name: "Liability cap", source: `${SPA_FILE}, p. 17` },
  notice: {
    file: NDA_FILE,
    name: "End of the NDA",
    source: `${NDA_FILE}, p. 3`,
  },
  interest: {
    file: SPA_FILE,
    name: "Interest on late payment",
    source: `${SPA_FILE}, p. 6`,
  },
  law: {
    file: SPA_FILE,
    name: "Czech law applies",
    source: `${SPA_FILE}, p. 22`,
  },
} as const;

/** Facts, each checked against the document it comes from. */
const FactsPreview = () => {
  const format = useFormatter();
  const date = useSampleDate();
  const facts = [
    {
      ...SAMPLE_FACTS.price,
      value: format.number(4_820_000, {
        currency: SAMPLE_CURRENCY,
        maximumFractionDigits: 0,
        style: "currency",
      }),
    },
    { ...SAMPLE_FACTS.closing, value: date("2026-02-27") },
    {
      ...SAMPLE_FACTS.cap,
      value: format.number(0.15, { style: "percent" }),
    },
    { ...SAMPLE_FACTS.notice, value: date("2026-03-31") },
    {
      ...SAMPLE_FACTS.interest,
      value: format.number(0.08, { style: "percent" }),
    },
    { ...SAMPLE_FACTS.law, value: "" },
  ];
  return (
    <PreviewList>
      {facts.map(({ file, name, source, value }) => (
        <PreviewRow
          description={source}
          key={source}
          media={<SampleFileMedia name={file} />}
          title={name}
          trailing={value}
        />
      ))}
    </PreviewList>
  );
};

const SampleFileMedia = ({ name }: { name: string }) => (
  <ListItemMedia>
    <DocumentIcon
      className="size-4"
      fileName={name}
      mimeType={name.endsWith(".pdf") ? PDF_MIME_TYPE : DOCX_MIME_TYPE}
    />
  </ListItemMedia>
);

const SAMPLE_EVENTS = [
  {
    date: "2026-03-03",
    name: "The supply agreement is signed",
    source: "Meridian supply agreement.docx, p. 12",
  },
  {
    date: "2026-04-14",
    name: "The first delivery arrives nine days late",
    source: "Delivery note 0414.pdf, p. 1",
  },
  {
    date: "2026-04-16",
    name: "Northstar complains in writing",
    source: "Northstar letter.pdf, p. 2",
  },
  {
    date: "2026-05-02",
    name: "Northstar holds back the second payment",
    source: "Bank statement May.pdf, p. 3",
  },
  {
    date: "2026-05-20",
    name: "Meridian sends a final notice",
    source: "Final notice.docx, p. 1",
  },
  {
    date: "2026-06-04",
    name: "The parties meet in Brno and do not agree",
    source: "Meeting minutes.docx, p. 4",
  },
] as const;

const TimelinePreview = () => {
  const date = useSampleDate();
  return (
    <PreviewList>
      {SAMPLE_EVENTS.map((event) => (
        <PreviewRow
          description={event.source}
          key={event.date}
          media={
            <span className="w-16 shrink-0 text-sm font-medium tabular-nums">
              {date(event.date)}
            </span>
          }
          title={event.name}
        />
      ))}
    </PreviewList>
  );
};

const SAMPLE_QUESTIONS = [
  { answered: true, name: "Who signed for the supplier?" },
  { answered: true, name: "Was the notice sent by registered post?" },
  { answered: false, name: "Did Northstar accept the late delivery?" },
  { answered: false, name: "Who approved the lower price?" },
  { answered: false, name: "Is the penalty still within the time limit?" },
  { answered: false, name: "Did anyone promise a new delivery date?" },
] as const;

const SAMPLE_REQUIREMENTS = [
  { answered: true, name: "Extract from the commercial register" },
  { answered: true, name: "Consent of the lender" },
  { answered: true, name: "Board approval of the sale" },
  { answered: false, name: "Release of the pledge over the shares" },
  { answered: false, name: "Consent of the landlord in Ostrava" },
  { answered: false, name: "Confirmation that no tax is owed" },
] as const;

const SAMPLE_MIX = [
  { answered: true, name: "Send the draft to the client" },
  { answered: true, name: "The client wants to close before summer" },
  { answered: false, name: "Who pays the notary?" },
  { answered: false, name: "Book the meeting room for signing" },
  { answered: false, name: "The seller has moved to Vienna" },
  { answered: false, name: "Ask for the missing annex 4" },
] as const;

const CheckedPreview = ({
  entries,
  icon: Icon,
}: {
  entries: readonly { answered: boolean; name: string }[];
  icon: LucideIcon;
}) => (
  <PreviewList>
    {entries.map(({ answered, name }) => (
      <ListItem key={name}>
        <ListItemMedia>
          <Icon />
        </ListItemMedia>
        <ListItemContent>
          <ListItemTitle variant="statement">{name}</ListItemTitle>
        </ListItemContent>
        {answered ? (
          <CircleCheckIcon className="text-success size-4 shrink-0" />
        ) : (
          <CircleIcon className="text-muted-foreground size-4 shrink-0" />
        )}
      </ListItem>
    ))}
  </PreviewList>
);

const LIST_PURPOSE_PREVIEW = {
  timeline: <TimelinePreview />,
  facts: <FactsPreview />,
  questions: (
    <CheckedPreview entries={SAMPLE_QUESTIONS} icon={PURPOSE_ICON.questions} />
  ),
  requirements: (
    <CheckedPreview
      entries={SAMPLE_REQUIREMENTS}
      icon={PURPOSE_ICON.requirements}
    />
  ),
  open: <CheckedPreview entries={SAMPLE_MIX} icon={PURPOSE_ICON.open} />,
} as const satisfies Record<ListPurpose, ReactNode>;

/** A list in use, for each thing a person may keep one for. */
export const ListPurposePreview = ({ purpose }: { purpose: ListPurpose }) =>
  LIST_PURPOSE_PREVIEW[purpose];
