import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import {
  personQuery,
  settledDraft,
  withBody,
  withPerson,
} from "@stll/api-contract/comment-draft";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { PickerCard, PickerRow } from "@/components/picker-row";
import { useTextStart } from "@/components/use-text-start";
import { UserAvatar } from "@/components/user-avatar";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { ApiError } from "@/state/api-request";
import type { CommentPerson } from "@/state/comments";

export type CommentConsequence = {
  heading: string;
  explanation: string;
  submitLabel: string;
};

export type PeopleLoad<TPerson extends CommentPerson = CommentPerson> = Promise<
  Result<TPerson[], ApiError>
>;

/** Whom a comment can name, and the way to read them again. */
export type PeopleSource<TPerson extends CommentPerson = CommentPerson> = {
  load: PeopleLoad<TPerson>;
  reload: () => void;
};

/**
 * How the `@` list offers a person: with a quiet `note` of what naming them
 * entails, or null for one it leaves out. Without it everyone is offered.
 */
export type OffersPerson<TPerson extends CommentPerson> =
  ((person: TPerson) => { note?: string } | null) | undefined;

const NEW_DRAFT: CommentContent = { body: "", mentions: [] };

/**
 * The box a comment is written in. `@` lists people under the words, inside
 * the page, so what is being answered stays in view above the keyboard. The
 * words stay until they are saved.
 */
export const CommentForm = <TPerson extends CommentPerson>({
  explain,
  footnote,
  consequence: consequenceOf,
  initial = NEW_DRAFT,
  label,
  onCancel,
  offers,
  onSaved,
  people,
  save,
  source,
  submitLabel,
}: {
  /** The words for a refusal particular to this place, if it has them. */
  explain?: ((error: ApiError) => string | null) | undefined;
  /** A quiet line under the words: who sees what is written. */
  footnote?: string | undefined;
  /** What sending `content` also does, when it does more than comment. */
  consequence?:
    ((content: CommentContent) => CommentConsequence | null) | undefined;
  initial?: CommentContent;
  label: string;
  onCancel?: () => void;
  offers?: OffersPerson<TPerson>;
  onSaved: () => void;
  people: PeopleSource<TPerson>;
  save: (content: CommentContent) => Promise<Result<unknown, ApiError>>;
  source: AccessTokenSource;
  submitLabel: string;
}) => {
  const textAlign = useTextStart();
  const t = useTranslations("tasks");
  const { end } = useSession();
  const [draft, setDraft] = useState(initial);
  const [caret, setCaret] = useState(initial.body.length);
  const [failure, setFailure] = useState<
    WriteFailure | { kind: "explained"; text: string } | null
  >(null);
  const [saving, startSaving] = useTransition();
  const asked = personQuery(draft, caret);
  const content = settledDraft(draft);
  const consequence = consequenceOf?.(content) ?? null;

  const submit = () => {
    startSaving(async () => {
      setFailure(null);
      const saved = await save(content);
      if (Result.isOk(saved)) {
        setDraft(NEW_DRAFT);
        onSaved();
      } else if (saved.error._tag === "SignedOutError") {
        end(source);
      } else {
        const text = explain?.(saved.error) ?? null;
        setFailure(
          text === null
            ? writeFailure(saved.error)
            : { kind: "explained", text },
        );
      }
    });
  };

  return (
    <View className="gap-2">
      <Textarea
        style={{ textAlign }}
        accessibilityLabel={label}
        autoFocus={onCancel !== undefined}
        editable={!saving}
        onChange={({ nativeEvent: { selection, text } }) => {
          setDraft((current) => withBody(current, text, selection?.end));
        }}
        onSelectionChange={({ nativeEvent }) => {
          setCaret(nativeEvent.selection.end);
        }}
        placeholder={label}
        value={draft.body}
      />
      {asked === null || saving ? null : (
        <Suspense fallback={<Loader />}>
          <PeopleRows
            offers={offers}
            onChoose={(person) => {
              const next = withPerson(draft, asked, person);
              setDraft(next.draft);
              setCaret(next.caret);
            }}
            people={people}
            query={asked.query}
            source={source}
          />
        </Suspense>
      )}
      {consequence === null ? null : (
        <View accessibilityLiveRegion="polite" className="gap-0.5">
          <Text variant="label">{consequence.heading}</Text>
          <Text variant="caption">{consequence.explanation}</Text>
        </View>
      )}
      {failure?.kind === "explained" ? (
        <Text variant="error">{failure.text}</Text>
      ) : (
        <WriteFailureNotice
          failure={failure}
          message={t("comments.saveFailed")}
        />
      )}
      {footnote === undefined ? null : (
        <Text variant="caption">{footnote}</Text>
      )}
      <View className="flex-row justify-end gap-2">
        {onCancel === undefined ? null : (
          <Button
            disabled={saving}
            onPress={onCancel}
            size="sm"
            variant="ghost"
          >
            {t("cancel")}
          </Button>
        )}
        <Button
          disabled={content.body === "" || saving}
          loading={saving}
          onPress={submit}
          size="sm"
        >
          {consequence?.submitLabel ?? submitLabel}
        </Button>
      </View>
    </View>
  );
};

const PeopleRows = <TPerson extends CommentPerson>({
  offers,
  onChoose,
  people,
  query,
  source,
}: {
  offers: OffersPerson<TPerson>;
  onChoose: (person: TPerson) => void;
  people: PeopleSource<TPerson>;
  query: string;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  // A transition, so the box and its words stay while the people are read.
  const [retrying, startRetry] = useTransition();
  const loaded = use(people.load);
  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return (
      <View className="items-start gap-2">
        <Text variant="error">{t("comments.peopleFailed")}</Text>
        <Button
          loading={retrying}
          onPress={() => {
            startRetry(people.reload);
          }}
          size="sm"
          variant="outline"
        >
          {t("retry")}
        </Button>
      </View>
    );
  }
  const shown = peopleMatching(
    loaded.value.filter(
      (person) => offers === undefined || offers(person) !== null,
    ),
    query,
  );
  if (shown.length === 0) {
    return <Text variant="caption">{t("comments.noPerson")}</Text>;
  }
  return (
    <PickerCard>
      {shown.map((person, index) => (
        <PickerRow
          key={person.userId}
          last={index === shown.length - 1}
          onPress={() => {
            onChoose(person);
          }}
        >
          <UserAvatar
            user={{
              email: person.email,
              image: person.image ?? null,
              name: person.name,
            }}
          />
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1}>{person.name}</Text>
            <PersonNote
              note={offers?.(person)?.note}
              people={loaded.value}
              person={person}
            />
          </View>
        </PickerRow>
      ))}
    </PickerCard>
  );
};

/** The email only where two people share the name, then the person's note. */
const PersonNote = ({
  note,
  people,
  person,
}: {
  note: string | undefined;
  people: readonly CommentPerson[];
  person: CommentPerson;
}) => {
  const sameName = people.some(
    ({ name, userId }) => name === person.name && userId !== person.userId,
  );
  const said = [
    ...(sameName ? [person.email] : []),
    ...(note === undefined ? [] : [note]),
  ];
  return said.length === 0 ? null : (
    <Text numberOfLines={1} variant="caption">
      {said.join(" · ")}
    </Text>
  );
};
