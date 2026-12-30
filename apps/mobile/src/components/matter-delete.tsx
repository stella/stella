import { Suspense, use, useState } from "react";

import { Result } from "better-result";
import { useWindowDimensions, View } from "react-native";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { ApiError } from "@/state/api-request";
import type { MatterEndingText } from "@/state/matter-detail";

/** Two buttons share a line; with large text each word keeps whole on its own. */
const HALF_OR_OWN_LINE = "min-w-[48%] grow";

/** The longest label of any language stays on one line of a narrow phone. */
const MAX_LABEL_SCALE = 1.8;

/**
 * A line hardly higher than its words: iOS puts a line's spare room above the
 * text, which cuts the lower edge of enlarged words.
 */
const ENLARGED_FIELD = "py-2 text-base leading-snug";

type EndingTextRead = Promise<Result<MatterEndingText | null, ApiError>>;

type MatterDeleteProps = {
  matterName: string;
  onCancel: () => void;
  /** `askAgain` is for a refusal: other changes were saved meanwhile. */
  onConfirm: (confirmation: string | undefined, askAgain: () => void) => void;
  /** Asks the server whose unpublished changes would go with the matter. */
  readEndingText: () => EndingTextRead;
  saving: boolean;
  source: AccessTokenSource;
};

/**
 * Deleting the matter: whose unpublished changes go with it, then its name
 * typed to confirm. Nothing comes back, so the action stays off until the
 * server has answered.
 */
export const MatterDelete = ({
  matterName,
  onCancel,
  onConfirm,
  readEndingText,
  saving,
  source,
}: MatterDeleteProps) => {
  const t = useTranslations("matterInfo");
  const [question, setQuestion] = useState(() => ({
    askedAgain: false,
    read: readEndingText(),
  }));
  const [typed, setTyped] = useState("");
  const { fontScale } = useWindowDimensions();
  const named = typed.trim() === matterName;
  return (
    <View className="gap-2">
      <View className="gap-1 px-1">
        {question.askedAgain ? (
          <Text accessibilityLiveRegion="polite" variant="caption">
            {t("deleteQuestionChanged")}
          </Text>
        ) : null}
        <Text variant="caption">{t("deleteMessage")}</Text>
        <Suspense fallback={<Loader />}>
          <EndingTextAnswer
            onRetry={() => {
              setQuestion(({ askedAgain }) => ({
                askedAgain,
                read: readEndingText(),
              }));
            }}
            read={question.read}
            source={source}
          />
        </Suspense>
      </View>
      <Input
        accessibilityLabel={t("typeName")}
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        className={fontScale > 1 ? ENLARGED_FIELD : ""}
        disabled={saving}
        onChangeText={setTyped}
        placeholder={matterName}
        value={typed}
      />
      <View className="flex-row flex-wrap gap-2">
        <Button
          className={HALF_OR_OWN_LINE}
          disabled={saving}
          maxLabelScale={MAX_LABEL_SCALE}
          onPress={onCancel}
          variant="outline"
        >
          {t("cancel")}
        </Button>
        <Suspense
          fallback={
            <Button
              className={HALF_OR_OWN_LINE}
              disabled
              loading
              maxLabelScale={MAX_LABEL_SCALE}
              variant="destructive"
            >
              {t("delete")}
            </Button>
          }
        >
          <DeleteButton
            named={named}
            onConfirm={(confirmation) => {
              onConfirm(confirmation, () => {
                setQuestion({ askedAgain: true, read: readEndingText() });
              });
            }}
            read={question.read}
            saving={saving}
          />
        </Suspense>
      </View>
    </View>
  );
};

const AUTHOR_LINES = 3;

const EndingTextAnswer = ({
  onRetry,
  read,
  source,
}: {
  onRetry: () => void;
  read: EndingTextRead;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterInfo");
  const { end } = useSession();
  const answer = use(read);
  if (Result.isError(answer)) {
    if (answer.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return (
      <View accessibilityLiveRegion="polite" className="items-start gap-2">
        <Text variant="error">{t("deleteCheckFailed")}</Text>
        <Button
          accessibilityHint={t("deleteCheckFailed")}
          onPress={onRetry}
          size="sm"
          variant="outline"
        >
          {t("retry")}
        </Button>
      </View>
    );
  }
  if (answer.value === null) {
    return null;
  }
  const { documents, lost } = answer.value;
  const people = lost.own ? [t("you"), ...lost.names] : lost.names;
  // Two people may share a name, so a line is known by its place.
  const lines = people
    .slice(0, AUTHOR_LINES)
    .map((name, place) => ({ name, place }));
  const more = people.length - lines.length + lost.others;
  return (
    <View accessibilityLiveRegion="polite" className="gap-0.5">
      <Text variant="caption">{t("deleteEnds", { count: documents })}</Text>
      {lines.map(({ name, place }) => (
        <Text key={place} variant="label">
          {isolatedText(name)}
        </Text>
      ))}
      {more > 0 ? (
        <Text variant="label">
          {lines.length === 0
            ? t("deleteEndsUnnamed", { count: more })
            : t("deleteEndsMore", { count: more })}
        </Text>
      ) : null}
    </View>
  );
};

const DeleteButton = ({
  named,
  onConfirm,
  read,
  saving,
}: {
  named: boolean;
  onConfirm: (confirmation: string | undefined) => void;
  read: EndingTextRead;
  saving: boolean;
}) => {
  const t = useTranslations("matterInfo");
  const answer = use(read);
  const checkFailed = Result.isError(answer);
  return (
    <Button
      accessibilityHint={checkFailed ? t("deleteCheckFailed") : undefined}
      className={HALF_OR_OWN_LINE}
      disabled={saving || checkFailed || !named}
      loading={saving}
      maxLabelScale={MAX_LABEL_SCALE}
      onPress={() => {
        if (Result.isOk(answer)) {
          onConfirm(answer.value?.confirmation);
        }
      }}
      variant="destructive"
    >
      {t("delete")}
    </Button>
  );
};
