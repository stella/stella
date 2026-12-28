import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { ClientOnly } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import type {
  LibraryContributor,
  LibraryContributorRole,
} from "@stll/api-contract/library-contributors";
import { organizationStyleChoices } from "@stll/citations/citation-style";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { SettingsSection } from "@stll/ui/settings";
import { TextMark } from "@stll/ui/text-mark";

import { useCopyControl } from "@/components/copy-control";
import { AnnotationToolbar } from "@/components/legal-reader/annotations/annotation-toolbar";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import {
  PDF_SELECTION_CHAT,
  PdfSelectionToolbar,
} from "@/components/pdf/pdf-selection-toolbar";
import { useExplainLanguageOptions } from "@/features/case-law/components/case-viewer/reader-answer-language-picker";
import type { CopiedPassage } from "@/features/library/components/book-copy-menu";
import { ContributorsField } from "@/features/library/components/contributors-field";
import {
  BookDetailsFields,
  useBookDraft,
} from "@/features/library/components/edit-book-dialog";
import type { EditedBook } from "@/features/library/components/edit-book-dialog";
import { BookCitation } from "@/features/library/components/library-reader-inspector";
import { LibrarySelectionBar } from "@/features/library/components/library-selection-bar";
import { TitlePageDetailsCard } from "@/features/library/components/title-page-proposal";
import { rowsOf } from "@/features/library/contributors.logic";
import {
  CITATION_STYLE_LABEL_ID,
  OrganizationCitationStyleRow,
} from "@/features/organization/components/citation-style-card.pending";
import { citationStyleExample } from "@/features/organization/components/citation-style-example.logic";
import {
  CitationStyleExampleLine,
  CitationStyleSelect,
} from "@/features/organization/components/citation-style-select";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { resolveActionCapabilities } from "@/lib/organization/feature-access/action-capabilities.logic";
import { ActionCapabilitiesProvider } from "@/lib/organization/feature-access/capability-actions";

// Every person, institution, court and book here is invented.

const person = (
  family: string,
  given: string,
  role: LibraryContributorRole = "author",
): LibraryContributor => ({ name: { type: "person", family, given }, role });

const organization = (
  name: string,
  role: LibraryContributorRole = "author",
): LibraryContributor => ({ name: { type: "organization", name }, role });

const SEVERAL = [
  person("Vzorová", "Jana"),
  person("Ukázka", "Petr"),
  person("van der Příklad", "Marie Alžběta"),
  person("Zkušební", "Tomáš", "editor"),
];

const FROM_A_FILE: LibraryContributor = {
  name: { type: "unsplit", name: "JUDr. Jana Vzorová, Ph.D." },
  role: "author",
};

const LONG = [
  person("Vzorová-Dlouhopříjmenná", "Anna Marie Terezie"),
  person("Ukázka", "Petr"),
  person("van der Příklad", "Marie Alžběta"),
  person("Placeholder", "Joan Q."),
  organization("Ústav fiktivního práva a srovnávacích ukázek"),
  person("Specimen", "Jane"),
  person("Template", "Paul"),
  person("Zkušební", "Tomáš", "editor"),
  person("Příkladná", "Eva", "translator"),
];

const ARABIC_NAMES = [
  person("المثالي", "سلمى"),
  person("النموذجي", "كريم"),
  organization("معهد القانون الافتراضي", "editor"),
];

const QUOTE =
  "Kdo z fiktivní smlouvy plní, může od druhé strany žádat jen to, co si obě strany vymyslely společně.";

const EDITED: EditedBook = {
  work: { title: "Fiktivní smlouva", contributors: SEVERAL },
  edition: {
    id: "00000000-0000-4000-8000-000000000112",
    editionLabel: "2. vydání",
    publicationYear: 2024,
    publisher: "Nakladatelství Příklad",
    publicationPlace: "Praha",
    isbn: null,
  },
};

const BOOK: CopiedPassage["book"] = {
  work: {
    title: EDITED.work.title,
    contributors: SEVERAL.slice(0, 2),
    jurisdiction: "CZE",
    language: "cs",
  },
  edition: EDITED.edition,
};

const PASSAGE: CopiedPassage = {
  book: BOOK,
  pages: { type: "printed", range: { first: "112", last: "112" } },
  quote: QUOTE,
  style: "cz",
};

const DECISION = {
  type: "decision",
  id: "00000000-0000-4000-8000-000000000113",
  country: "CZE",
  court: "Vzorový soud",
  caseNumber: "99 Xxx 112/2024",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  decisionDate: "2024-03-21",
  decisionType: "rozsudek",
  ecli: null,
  name: null,
  paragraphNumberByAnchorId: new Map(),
} satisfies ReaderAnnotationTarget;

const STATUTE = {
  type: "statute",
  id: "00000000-0000-4000-8000-000000000116",
  country: "CZE",
  documentType: "zákon",
  eli: "eli/cz/sb/2024/9999",
  officialTitle: "9999/2024 Sb., o fiktivních smlouvách",
  provisionByAnchorId: new Map([["quoted", "§ 112"]]),
  title: "Zákon č. 9999/2024 Sb., o fiktivních smlouvách",
  versionValidFrom: "2024-07-01",
} satisfies ReaderAnnotationTarget;

/** Whose settings the readers' bars read their citation style from. */
const READER: AuthenticatedUser = {
  activeOrganizationId: "00000000-0000-4000-8000-000000000114",
  email: "reader@example.test",
  id: "00000000-0000-4000-8000-000000000115",
  image: null,
  name: "Jana Vzorová",
  preferredName: null,
  timezoneId: "Europe/Prague",
  wordEditShortcut: null,
};

const Scene = ({ children, id }: { children: ReactNode; id: string }) => (
  <div
    className="bg-background mx-auto w-full max-w-2xl p-4 sm:p-6"
    data-scene={id}
  >
    {children}
  </div>
);

const PeopleScene = ({
  initial,
}: {
  initial: readonly LibraryContributor[];
}) => {
  const [people, setPeople] = useState(() => rowsOf(initial));
  return (
    <ContributorsField
      onPeopleChange={(next) => setPeople([...next])}
      people={people}
    />
  );
};

const BookDetailsScene = () => {
  const { change, draft } = useBookDraft(EDITED);
  return (
    <div className="bg-popover rounded-lg border p-4">
      <BookDetailsFields draft={draft} onChange={change} />
    </div>
  );
};

const QUOTED_ANCHOR = "quoted";

const QuotedWords = () => (
  <p className="text-pretty" dir="ltr" lang="cs">
    <TextMark tone="option-sky" variant="fill">
      {QUOTE}
    </TextMark>
  </p>
);

/** The book reader's own bar, held under the words it is for. */
const BookBar = () => {
  const articleRef = useRef<HTMLDivElement>(null);
  const copyControl = useCopyControl({ confirmation: "toast" });
  const [style, setStyle] = useState(PASSAGE.style);
  return (
    <div className="min-h-40" ref={articleRef}>
      <QuotedWords />
      <LibrarySelectionBar
        annotations={{
          createComment: async () =>
            await Promise.resolve(Result.ok(undefined)),
          createHighlight: () => undefined,
          isCreating: false,
        }}
        articleRef={articleRef}
        copyControl={copyControl}
        href="/dev?visual=library-contributors"
        onAskAi={() => undefined}
        onExplain={() => undefined}
        onChooseStyle={setStyle}
        onCompose={() => undefined}
        onDismiss={() => undefined}
        passage={{ ...PASSAGE, style }}
        selection={{
          anchors: [],
          mode: "selection",
          rect: new DOMRect(240, 200, 0, 0),
        }}
      />
    </div>
  );
};

/** The bar of the decision and statute readers: it opens over words selected here. */
const ReaderBar = ({
  refusal,
  target,
}: {
  /** Why the passage cannot be explained. */
  refusal?: string | undefined;
  target: ReaderAnnotationTarget;
}) => {
  const root = useRef<HTMLDivElement>(null);
  const [language, setLanguage] = useState("en");
  const languageOptions = useExplainLanguageOptions({
    disabled: false,
    documentLanguage: "cs",
    onChange: setLanguage,
    value: language,
  });
  return (
    <div className="min-h-40 pt-16">
      <div className="reader-body" ref={root}>
        <p data-anchor={QUOTED_ANCHOR} dir="ltr" lang="cs">
          {QUOTE}
        </p>
      </div>
      <AnnotationToolbar
        activeAnnotation={null}
        activeSpans={[]}
        controller={{
          create: async () => await Promise.resolve(Result.ok(undefined)),
          redo: async () => await Promise.resolve(),
          remove: async () => await Promise.resolve(Result.ok(undefined)),
          undo: async () => await Promise.resolve(),
          update: async () => await Promise.resolve(Result.ok(undefined)),
        }}
        explainOptions={
          target.type === "decision" ? languageOptions : undefined
        }
        explainRefusal={() => refusal}
        mode="authenticated"
        onActivateAnnotation={() => undefined}
        onClearActive={() => undefined}
        onExplain={target.type === "decision" ? () => undefined : undefined}
        scrollContainerRef={root}
        target={target}
      />
    </div>
  );
};

const PDF_PAGE_ID = "page-1";

/** The bar of a matter's PDF, over words of its text layer. */
const PdfBar = () => {
  const root = useRef<HTMLDivElement>(null);
  return (
    <div className="min-h-40 pt-16">
      <div data-page-id={PDF_PAGE_ID} ref={root}>
        <div data-text-layer={PDF_PAGE_ID}>
          <span data-anchor={QUOTED_ANCHOR} dir="ltr" lang="cs">
            {QUOTE}
          </span>
        </div>
      </div>
      <PdfSelectionToolbar
        chat={PDF_SELECTION_CHAT.fileChat}
        citedDocument={{
          fileFieldId: "00000000-0000-4000-8000-000000000117",
          name: "Fiktivní smlouva.pdf",
          reference: "2024/112",
        }}
        marking={{ onComment: () => undefined, onHighlight: () => undefined }}
        pageNumberOf={() => 1}
        rootRef={root}
      />
    </div>
  );
};

const RefusedBar = () => {
  const t = useTranslations();
  return (
    <ReaderBar refusal={t("readerAnswers.selectionError")} target={DECISION} />
  );
};

/** An administrator, who is told why an action is off; a member sees none. */
const capabilitiesWith = (ai: boolean) =>
  resolveActionCapabilities({
    role: "admin",
    ai,
    deepl: false,
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });

/** A member whose organization has AI on, so the bars show every action. */
const CAPABILITIES = capabilitiesWith(true);
const WITHOUT_AI = capabilitiesWith(false);

const StyleSetting = ({ country }: { country: string }) => {
  const [stored, setStored] = useState<ReleasedCitationStyleId | null>(null);
  const exampleId = useId();
  const {
    choices,
    country: shownCountry,
    style,
  } = organizationStyleChoices({
    organization: stored,
    practiceJurisdictions: [{ countryCode: country, isPrimary: true }],
  });
  const example = citationStyleExample({ country: shownCountry, style });
  return (
    <SettingsSection>
      <OrganizationCitationStyleRow
        example={
          example && (
            <CitationStyleExampleLine example={example} id={exampleId} />
          )
        }
      >
        <CitationStyleSelect
          choices={choices}
          country={shownCountry}
          disabled={false}
          disabledReason=""
          exampleId={example === null ? undefined : exampleId}
          labelledBy={CITATION_STYLE_LABEL_ID}
          onChange={setStored}
          style={style}
        />
      </OrganizationCitationStyleRow>
    </SettingsSection>
  );
};

export const LibraryContributorsPlayground = () => (
  <div className="flex flex-col gap-2">
    <Scene id="empty">
      <PeopleScene initial={[]} />
    </Scene>
    <Scene id="one">
      <PeopleScene initial={SEVERAL.slice(0, 1)} />
    </Scene>
    <Scene id="details">
      <BookDetailsScene />
    </Scene>
    <Scene id="organization">
      <PeopleScene
        initial={[
          organization("Ústav fiktivního práva"),
          person("Zkušební", "Tomáš", "editor"),
        ]}
      />
    </Scene>
    <Scene id="file">
      <PeopleScene initial={[FROM_A_FILE, person("Ukázka", "Petr")]} />
    </Scene>
    <Scene id="long">
      <PeopleScene initial={LONG} />
    </Scene>
    <Scene id="arabic-names">
      <PeopleScene initial={ARABIC_NAMES} />
    </Scene>
    <Scene id="title-page">
      <TitlePageDetailsCard
        details={{ contributors: SEVERAL, publicationPlace: "Praha" }}
        onDismiss={() => undefined}
        onUse={() => undefined}
      />
    </Scene>
    <ActionCapabilitiesProvider value={CAPABILITIES}>
      <Scene id="copy-book">
        <ClientOnly>
          <BookBar />
        </ClientOnly>
      </Scene>
      <Scene id="copy-decision">
        <AuthenticatedUserProvider user={READER}>
          <ReaderBar target={DECISION} />
        </AuthenticatedUserProvider>
      </Scene>
      <Scene id="copy-statute">
        <AuthenticatedUserProvider user={READER}>
          <ReaderBar target={STATUTE} />
        </AuthenticatedUserProvider>
      </Scene>
      <Scene id="copy-pdf">
        <PdfBar />
      </Scene>
      <Scene id="explain-refused">
        <AuthenticatedUserProvider user={READER}>
          <RefusedBar />
        </AuthenticatedUserProvider>
      </Scene>
    </ActionCapabilitiesProvider>
    <ActionCapabilitiesProvider value={WITHOUT_AI}>
      <Scene id="without-ai">
        <AuthenticatedUserProvider user={READER}>
          <ReaderBar target={DECISION} />
        </AuthenticatedUserProvider>
      </Scene>
    </ActionCapabilitiesProvider>
    <Scene id="copy-book-alone">
      <BookCitation book={BOOK} citationStyle="cz" />
    </Scene>
    <Scene id="copy-book-gap">
      <BookCitation
        book={{ ...BOOK, edition: { ...BOOK.edition, publicationPlace: null } }}
        citationStyle="cz"
      />
    </Scene>
    <Scene id="style-setting">
      <StyleSetting country="CZ" />
    </Scene>
    <Scene id="style-setting-national">
      <StyleSetting country="DE" />
    </Scene>
  </div>
);
