import { useState } from "react";
import type { ReactNode } from "react";

import type {
  LibraryContributor,
  LibraryContributorRole,
} from "@stll/api-contract/library-contributors";

import { ContributorsField } from "@/features/library/components/contributors-field";
import {
  BookDetailsFields,
  useBookDraft,
} from "@/features/library/components/edit-book-dialog";
import type { EditedBook } from "@/features/library/components/edit-book-dialog";
import { TitlePageDetailsCard } from "@/features/library/components/title-page-proposal";
import { rowsOf } from "@/features/library/contributors.logic";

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
  </div>
);
