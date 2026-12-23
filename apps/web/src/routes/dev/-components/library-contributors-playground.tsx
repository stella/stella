import { useRef, useState } from "react";
import type { ReactNode } from "react";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type {
  LibraryContributor,
  LibraryContributorRole,
} from "@stll/api-contract/library-contributors";
import { citationStyleInUse } from "@stll/citations/citation-style";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { TextMark } from "@stll/ui/text-mark";

import { useSelectionCopyControl } from "@/components/copy-control";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import { copyTextFor } from "@/components/legal-reader/annotations/reader-copy-text.logic";
import { SelectionCopyMenu } from "@/components/selection-toolbar-actions";
import { BookCopyMenu } from "@/features/library/components/book-copy-menu";
import type { CopiedPassage } from "@/features/library/components/book-copy-menu";
import { ContributorsField } from "@/features/library/components/contributors-field";
import {
  BookDetailsFields,
  useBookDraft,
} from "@/features/library/components/edit-book-dialog";
import type { EditedBook } from "@/features/library/components/edit-book-dialog";
import { BookCitation } from "@/features/library/components/library-reader-inspector";
import { TitlePageDetailsCard } from "@/features/library/components/title-page-proposal";
import { rowsOf } from "@/features/library/contributors.logic";
import { OrganizationCitationStyleCardFrame } from "@/features/organization/components/citation-style-card.pending";
import { CitationStyleSelect } from "@/features/organization/components/citation-style-select";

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

const useBar = () => {
  const barRef = useRef<HTMLDivElement>(null);
  const copy = useSelectionCopyControl({
    ownsSelection: () => false,
    rootRef: barRef,
  });
  return { barRef, copy };
};

const BAR_CLASS_NAME =
  "bg-popover text-popover-foreground flex w-fit items-center gap-1 rounded-md border px-2 py-1.5 shadow-lg";

const QuotedWords = () => (
  <p className="text-pretty" dir="ltr" lang="cs">
    <TextMark tone="option-sky" variant="fill">
      {QUOTE}
    </TextMark>
  </p>
);

const BookBar = () => {
  const { barRef, copy } = useBar();
  return (
    <div className="flex flex-col gap-3">
      <QuotedWords />
      <div className={BAR_CLASS_NAME} ref={barRef}>
        <BookCopyMenu barRef={barRef} copy={copy} passage={PASSAGE} />
      </div>
    </div>
  );
};

const DecisionBar = () => {
  const { barRef, copy } = useBar();
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <QuotedWords />
      <div className={BAR_CLASS_NAME} ref={barRef}>
        <SelectionCopyMenu
          barRef={barRef}
          copy={copy}
          doc={document}
          menuRef={menuRef}
          onOpenChange={setOpen}
          open={open}
          quote={QUOTE}
          textFor={(mode, quote) =>
            copyTextFor({
              mode,
              selected: { cleanText: quote, locator: "12", spans: [] },
              target: DECISION,
            })
          }
        />
      </div>
    </div>
  );
};

const StyleSetting = () => {
  const t = useTranslations();
  const [chosen, setChosen] = useState<ReleasedCitationStyleId | null>(null);
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">
        {t("settings.organization.citationStyle.title")}
      </h2>
      <OrganizationCitationStyleCardFrame>
        <CitationStyleSelect
          disabled={false}
          disabledReason=""
          onChange={setChosen}
          style={citationStyleInUse({
            citationStyle: chosen,
            practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
          })}
        />
      </OrganizationCitationStyleCardFrame>
    </section>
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
    <Scene id="copy-book">
      <BookBar />
    </Scene>
    <Scene id="copy-decision">
      <DecisionBar />
    </Scene>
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
      <StyleSetting />
    </Scene>
  </div>
);
