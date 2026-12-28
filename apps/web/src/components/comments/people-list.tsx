import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { MenuSection } from "@stll/ui/menu-section";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { UserIdentity } from "@/components/user-avatar";
import type { QueryView } from "@/lib/query-view.logic";

export type CommentPerson = {
  userId: string;
  name: string;
  email: string;
  image: string | null;
  /** What naming them entails, said quietly beside the name. */
  note?: string | undefined;
};

/** The people a comment can name, as far as they have been read. */
export type CommentPeople = QueryView<
  { people: readonly CommentPerson[] },
  unknown
>;

type PeopleListProps = {
  view: CommentPeople;
  /** Everyone, so two people of one name are told apart while filtering. */
  people: readonly CommentPerson[];
  shown: readonly CommentPerson[];
  activeId: string | undefined;
  onChoose: (person: CommentPerson) => void;
};

/** The email only where two people share the name, then the person's note. */
const secondaryText = (
  person: CommentPerson,
  people: readonly CommentPerson[],
): string | null => {
  const sameName = people.some(
    ({ name, userId }) => name === person.name && userId !== person.userId,
  );
  const said = [
    ...(sameName ? [person.email] : []),
    ...(person.note === undefined ? [] : [person.note]),
  ];
  return said.length === 0 ? null : said.join(" · ");
};

export const PeopleList = ({
  view,
  people,
  shown,
  activeId,
  onChoose,
}: PeopleListProps) => {
  const t = useTranslations();
  return (
    <MenuSection title={t("internalLibrary.contributors.people")}>
      {view.type !== "items" && (
        <div className="px-2 py-1.5">
          <QueryViewFeedback
            message={t("tasks.peopleLoadFailed")}
            view={view}
          />
        </div>
      )}
      {view.type === "items" && shown.length === 0 && (
        <p className="text-muted-foreground px-2 py-1.5 text-xs">
          {t("tasks.noPersonByName")}
        </p>
      )}
      {shown.map((person) => (
        <Button
          aria-current={activeId === person.userId}
          key={person.userId}
          onClick={() => onChoose(person)}
          // The words being written keep the focus.
          onMouseDown={(event) => event.preventDefault()}
          selected={activeId === person.userId}
          size="row"
          variant="ghost"
        >
          <UserIdentity
            avatarClassName="size-6 shrink-0"
            image={person.image}
            name={person.name}
            nameClassName="font-normal"
            secondaryText={secondaryText(person, people)}
          />
        </Button>
      ))}
    </MenuSection>
  );
};
