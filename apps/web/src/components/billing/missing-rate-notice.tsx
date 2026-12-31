import { useId, useState } from "react";
import type { ReactElement } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import {
  EMPTY_LOCALE_INPUT_TEXT,
  type LocaleInputText,
  localeInputText,
  parseLocaleMinorUnits,
} from "@stll/money";
import { RATE_CARD_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DialogFormState } from "@stll/ui/dialog";
import {
  useIsMounted,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";
import { CheckIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import { majorUnitInput } from "@/components/billing/amount-input.logic";
import {
  formatCurrencyAmount,
  formatSuggestedRate,
} from "@/components/billing/format-currency";
import { inlinePlainDate } from "@/components/billing/format-plain-date";
import { useReadForPerson } from "@/components/billing/use-read-again";
import {
  useMissingRateFieldMessage,
  type useTimeEntryRate,
} from "@/components/billing/use-time-entry-rate";
import type { useBlockingSubmission } from "@/components/blocking-form";
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { RateCardReadGrant } from "@/lib/organization/permissions/permission-grant";
import { organizationOptions } from "@/lib/organization/queries";
import { sellerProfilesOptions } from "@/lib/organization/seller-profiles";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import {
  rateEntriesOptions,
  rateSuggestionsOptions,
  rateTablesOptions,
} from "@/lib/workspaces/queries/rates";

type DraftRate = {
  workspaceId: string;
  userId: string;
  currency: string;
  hourlyRate: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  tableId: string | null;
  name: string;
};

const useRateWrite = () => {
  const queryClient = useQueryClient();
  return useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createTimeEntryRate",
      queryClient,
      mutationFn: async (draft: DraftRate, replay: IdempotentRequest) => {
        const {
          workspaceId,
          userId,
          currency,
          hourlyRate,
          effectiveFrom,
          effectiveTo,
          tableId,
          name,
        } = draft;
        const matter = api.rates({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });
        const body = {
          userId: toSafeId<"user">(userId),
          currency,
          hourlyRate,
          effectiveFrom,
        };
        if (tableId === null) {
          return await invokeCapability("rates.first.create", async (request) =>
            unwrapApiResponse(
              await matter.first.put(
                { ...body, name },
                {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                },
              ),
            ),
          );
        }
        return await invokeCapability("rates.entries.create", async (request) =>
          unwrapApiResponse(
            await matter({
              rateTableId: toSafeId<"rateTable">(tableId),
            }).entries.put(
              { ...body, effectiveTo },
              {
                ...request,
                headers: {
                  "Idempotency-Key": replay.headers["Idempotency-Key"],
                  ...request.headers,
                },
              },
            ),
          ),
        );
      },
    }),
  });
};

type Props = {
  id: string;
  rate: ReturnType<typeof useTimeEntryRate>;
  onCancel: () => void;
  input: ReturnType<typeof useRateInput>;
  saveLabel: string;
  picker: ReturnType<typeof useBlockingSubmission>["picker"];
  action: ReturnType<typeof useBlockingSubmission>["action"];
  write: (
    draft: DraftRate,
    create: () => Promise<unknown>,
    reloadTable: () => Promise<void>,
    failed: (error: unknown) => void,
  ) => Promise<void>;
  complete: boolean;
  editing?: boolean;
  reason?: string | undefined;
};
const Footer = ({
  onCancel,
  children,
}: Pick<Props, "onCancel"> & { children: ReactElement | null }) => {
  const t = useTranslations();
  const cancel = (
    <Button variant="outline" type="button" onClick={onCancel}>
      {t("common.cancel")}
    </Button>
  );
  return (
    <DecisionBar footer main={children ?? cancel} cancel={children && cancel} />
  );
};
const Retry = ({
  form,
  message,
  retry,
}: {
  form: Props;
  message: string;
  retry: () => Promise<void>;
}) => {
  const t = useTranslations();
  const readForPerson = useReadForPerson();
  return (
    <div className="flex flex-col gap-6">
      <p role="alert" id={form.id} className="text-muted-foreground text-sm">
        {message}
      </p>
      <Footer {...form}>
        <Button
          variant="outline"

          type="button"
          onClick={() =>
            detached(readForPerson(retry), "missing-rate-notice.retry")
          }
        >
          {t("common.tryAgain")}
        </Button>
      </Footer>
    </div>
  );
};
type EditorProps = {
  form: Props;
  grant: RateCardReadGrant;
  workspaceId: string;
};
const useFirstCurrency = (first: boolean) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const profiles = useInfiniteQuery({
    ...sellerProfilesOptions(activeOrganizationId),
    enabled: first,
  });
  return {
    loading: first && profiles.isLoading,
    currency: profiles.isError
      ? ""
      : (profiles.data?.pages
          .flatMap((page) => page.items)
          .find((profile) => profile.isDefault)?.defaultCurrency ?? ""),
  };
};
const beforeNextRate = (
  rates: readonly { effectiveFrom: string }[] | undefined,
  date: string,
) => {
  const next = rates?.find((line) => line.effectiveFrom > date);
  return next
    ? Temporal.PlainDate.from(next.effectiveFrom)
        .subtract({ days: 1 })
        .toString()
    : null;
};
const Editor = ({ form, grant, workspaceId }: EditorProps) => {
  const t = useTranslations();
  const { rate } = form;
  const { userId, date } = rate.target;
  const owner = { scope: RATE_OWNER_SCOPE.MATTER, workspaceId } as const;
  const { activeOrganizationId } = useAuthenticatedUser();
  const org = useQuery(organizationOptions(activeOrganizationId));
  const tables = useQuery(rateTablesOptions(grant, { owner }));
  const table = tables.data?.find((row) => row.isDefault);
  const lines = useQuery({
    ...rateEntriesOptions(grant, {
      owner,
      rateTableId: table?.id ?? "",
      period: { userId, date },
    }),
    enabled: !!table,
  });
  const first = tables.data?.length === 0;
  const profiles = useFirstCurrency(first);
  const person = org.data?.members.find((row) => row.userId === userId)?.user;
  const retry = async () => {
    await Promise.all([
      org.refetch(),
      tables.refetch(),
      table ? lines.refetch() : undefined,
    ]);
  };
  if (org.isError || tables.isError || (table && lines.isError)) {
    return (
      <Retry
        form={form}
        message={t("common.somethingWentWrong")}
        retry={retry}
      />
    );
  }
  if (!tables.data || !org.data || (table && !lines.data) || profiles.loading) {
    return (
      <div role="status">
        {t("common.loading")}
        <Footer {...form}>{null}</Footer>
      </div>
    );
  }
  if (!person || (!first && !table)) {
    return (
      <Retry form={form} message={t("common.unavailable")} retry={retry} />
    );
  }
  const general = lines.data?.filter(
    (line) => line.userId === userId && line.activityCodeId === null,
  );
  if (
    general?.some(
      (line) =>
        line.effectiveFrom <= date &&
        (!line.effectiveTo || line.effectiveTo >= date),
    )
  ) {
    return (
      <Retry
        form={form}
        message={t("billing.rates.rateSavedCheckEntry")}
        retry={rate.refresh}
      />
    );
  }
  const end = beforeNextRate(general, date);
  const currency = table?.currency ?? profiles.currency;
  return (
    <Price
      grant={grant}
      form={form}
      workspaceId={workspaceId}
      key={JSON.stringify([table?.id, table?.currency])}
      tableId={table?.id ?? null}
      reloadTable={async () => {
        await tables.refetch();
      }}
      initialCurrency={currency}
      name={person.name || person.email}
      end={end}
    />
  );
};
type PriceProps = {
  grant: RateCardReadGrant;
  reloadTable: () => Promise<void>;
  form: Props;
  workspaceId: string;
  tableId: string | null;
  initialCurrency: string;
  name: string;
  end: string | null;
};
type RateSuggestionsProps = {
  grant: RateCardReadGrant;
  workspaceId: string;
  userId: string;
  date: string;
  hourlyRate: number | null;
  currency: string;
  fixedCurrency: boolean;
  pick: (
    value: Omit<ReturnType<typeof useRateInput>["draft"], "currencyChanged">,
  ) => void;
};

const RateSuggestions = ({
  grant,
  workspaceId,
  userId,
  date,
  hourlyRate,
  currency,
  fixedCurrency,
  pick,
}: RateSuggestionsProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const viewer = useAuthenticatedUser();
  const suggestions = useQuery(
    rateSuggestionsOptions(grant, viewer.id, { workspaceId, userId, date }),
  );
  if (!suggestions.isSuccess || !suggestions.data.length) {
    return null;
  }
  return (
    <div className="grid min-w-0 gap-1.5">
      {suggestions.data.map((item) => {
        if (fixedCurrency && item.currency !== currency) {
          return null;
        }
        const picked =
          hourlyRate === item.hourlyRate && currency === item.currency;
        const display = formatSuggestedRate(
          item.hourlyRate,
          item.currency,
          locale,
        );
        return (
          <Button
            key={item.currency + item.hourlyRate}
            type="button"
            variant="outline"
            size="sm"
            className="h-11 w-full min-w-0 justify-start sm:h-9"
            aria-pressed={picked}
            onClick={() => {
              pick({
                amount: majorUnitInput(item.hourlyRate, item.currency, locale),
                currency: item.currency,
              });
            }}
          >
            <span className="flex min-w-0 items-center gap-1">
              <bdi className="shrink-0 font-semibold tabular-nums">
                {display}
              </bdi>
              <TruncatedText className="text-muted-foreground font-normal">
                · <bdi>{item.name}</bdi> ·{" "}
                {item.usual
                  ? t("billing.rates.usualRate")
                  : t("billing.rates.inThisMatter")}
              </TruncatedText>
            </span>
            {picked && <CheckIcon aria-hidden="true" className="ms-auto" />}
          </Button>
        );
      })}
    </div>
  );
};

const Price = ({
  grant,
  reloadTable,
  form,
  workspaceId,
  tableId,
  initialCurrency,
  name,
  end,
}: PriceProps) => {
  const { rate, editing, complete, reason, action } = form;
  const { userId, date } = rate.target;
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const { draft: entered, setDraft } = form.input;
  const currency = tableId
    ? initialCurrency
    : entered.currency || initialCurrency;
  const previous =
    rate.competing?.currency === currency
      ? majorUnitInput(rate.competing.hourlyRate, currency, locale)
      : EMPTY_LOCALE_INPUT_TEXT;
  const amount = entered.currency === currency ? entered.amount : previous;
  const [failure, setFailure] = useState<string | null>(null);
  const id = useId();
  const from = inlinePlainDate(format, date);
  const parsed =
    v.is(currencyCodeSchema, currency) && amount.trim()
      ? parseLocaleMinorUnits({ amount, locale, currency })
      : null;
  const hourlyRate = parsed?.isOk() && parsed.value >= 0 ? parsed.value : null;
  const mutation = useRateWrite();
  const submit = async () => {
    if (hourlyRate === null || !complete) {
      return;
    }
    const draft = {
      tableId,
      workspaceId,
      currency,
      userId,
      hourlyRate,
      effectiveFrom: date,
      effectiveTo: end,
      name: t("billing.rates.rates"),
    };
    await form.write(
      draft,
      async () => await mutation.mutateAsync(draft),
      reloadTable,
      (error) => {
        if (tableId === null && APIError.is(error) && error.status === 404) {
          setFailure(
            error.code === "not_found"
              ? t("errors.matterNotFound")
              : t("billing.rates.rateUnavailable"),
          );
          return;
        }
        setFailure(t("common.somethingWentWrong"));
      },
    );
  };
  return (
    <div className="flex flex-col gap-3">
      <DialogFormState
        dirty={form.input.dirty}
        onDiscard={form.input.discard}
      />
      <div className="flex items-end gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Label htmlFor={id}>
            {tableId
              ? `${t("billing.rates.hourlyRate")} (${currency})`
              : t("billing.rates.hourlyRate")}
          </Label>
          <Input
            id={id}
            dir="ltr"
            inputMode="decimal"
            aria-describedby={form.id}
            value={amount}
            autoFocus={rate.refused}
            onChange={(event) => {
              setFailure(null);
              setDraft({
                amount: localeInputText(event.currentTarget),
                currency,
                currencyChanged: entered.currencyChanged,
              });
            }}
          />
        </div>
        {!tableId && (
          <div className="flex w-36 flex-col gap-1.5">
            <Label htmlFor={`${id}-currency`}>{t("common.currency")}</Label>
            <Select
              {...form.picker("currency")}
              value={currency || null}
              onValueChange={(value) => {
                if (value) {
                  setFailure(null);
                  setDraft({
                    amount,
                    currency: value,
                    currencyChanged: value !== initialCurrency,
                  });
                }
              }}
            >
              <SelectTrigger className="w-full min-w-0" id={`${id}-currency`}>
                <SelectValue placeholder={t("common.choose")} />
              </SelectTrigger>
              <SelectPopup>
                {Intl.supportedValuesOf("currency").map((code) => (
                  <SelectItem key={code} value={code}>
                    {code}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        )}
      </div>
      <RateSuggestions
        grant={grant}
        workspaceId={workspaceId}
        userId={userId}
        date={date}
        hourlyRate={hourlyRate}
        currency={currency}
        fixedCurrency={!!tableId}
        pick={(value) => {
          setDraft({
            ...value,
            currencyChanged: value.currency !== initialCurrency,
          });
          setFailure(null);
        }}
      />
      <p className="text-muted-foreground text-sm" id={form.id}>
        {end
          ? t("billing.rates.inlineUntil", {
              name,
              from,
              to: inlinePlainDate(format, end),
            })
          : t("billing.rates.inlineFrom", { name, from })}
      </p>
      {failure && (
        <p role="alert" className="text-destructive text-sm">
          {failure}
        </p>
      )}
      <div className="mt-3">
        <Footer {...form}>
          <Button
            type="button"
            disabled={!complete || hourlyRate === null}
            disabledReason={!complete ? reason : t("billing.rates.hourlyRate")}
            onClick={action(async () => await submit())}
          >
            {failure
              ? t("common.tryAgain")
              : t(
                  editing
                    ? "billing.rates.saveRateAndUpdateTime"
                    : "billing.rates.saveRateAndLogTime",
                )}
          </Button>
        </Footer>
      </div>
    </div>
  );
};
export type HourlyRateInput = {
  amount: LocaleInputText;
  currency: string;
  currencyChanged: boolean;
};
type RateMemory = {
  read: (key: string) => HourlyRateInput | undefined;
  write: (key: string, value: HourlyRateInput) => void;
};
// Toggling Billable hides the field without changing who or what it prices.
const useRateInput = (
  { workspaceId, userId, date, activityCode }: Props["rate"]["target"],
  memory?: RateMemory,
) => {
  const empty = {
    amount: EMPTY_LOCALE_INPUT_TEXT,
    currency: "",
    currencyChanged: false,
  };
  const key = JSON.stringify([workspaceId, userId, date, activityCode]);
  const [draft, update] = useKeyedState(key, () => memory?.read(key) ?? empty);
  const setDraft = (next: HourlyRateInput) => {
    update(next);
    memory?.write(key, next);
  };
  const dirty =
    draft.amount !== EMPTY_LOCALE_INPUT_TEXT || draft.currencyChanged;
  return { draft, setDraft, dirty, discard: () => setDraft(empty) };
};
const focusNotice = (node: HTMLParagraphElement | null) => {
  node?.focus();
};
const rateAmount = (value: { hourlyRate: number; currency: string }) =>
  formatCurrencyAmount(value.hourlyRate, value.currency).replaceAll(
    " ",
    "\u00a0",
  );
type Continuation = {
  rateMemory?: RateMemory;
  pending: boolean;
  rate: Props["rate"];
  entryKey: string;
  complete: boolean;
  saveTime: () => Promise<void>;
};
export const useTimeRateSave = ({
  rateMemory,
  pending,
  rate,
  entryKey,
  complete,
  saveTime,
}: Continuation) => {
  const t = useTranslations();
  const allowed = usePermissions({ rate: ["create"] });
  const mounted = useIsMounted();
  const readForPerson = useReadForPerson();
  const key = JSON.stringify([rate.target, entryKey]);
  const [message, setMessage] = useKeyedState<string | null>(key, null);
  const current = useLatestCallback(() => ({
    key,
    complete,
    allowed,
    saveTime,
  }));
  const write = async (
    draft: DraftRate,
    create: () => Promise<unknown>,
    reloadTable: () => Promise<void>,
    failed: (error: unknown) => void,
  ) => {
    if (!complete || !allowed || rate.status !== "missing") {
      return;
    }
    setMessage(null);
    rate.setCompeting(null);
    const result = await Result.tryPromise(create);
    if (!mounted() || current().key !== key) {
      return;
    }
    if (result.isErr()) {
      const error = result.error.cause;
      if (
        draft.tableId === null &&
        APIError.is(error) &&
        error.status === 409
      ) {
        rate.setCompeting({
          hourlyRate: draft.hourlyRate,
          currency: draft.currency,
        });
        await readForPerson(
          async () => await Promise.all([reloadTable(), rate.refresh()]),
        );
        return;
      }
      failed(error);
      return;
    }
    const verified = await rate.verify(draft);
    const latest = current();
    if (!mounted() || latest.key !== key) {
      return;
    }
    if (!verified || !latest.complete || !latest.allowed) {
      setMessage(t("billing.rates.rateSavedCheckEntry"));
      return;
    }
    await latest.saveTime();
  };
  const { competing, resolvedRate } = rate;
  const notice =
    competing && resolvedRate
      ? t("billing.rates.competingRate", {
          current: rateAmount(resolvedRate),
          entered: rateAmount(competing),
        })
      : message;
  return {
    input: useRateInput(rate.target, rateMemory),
    write,
    message: !pending && notice && (
      <p role="alert" tabIndex={-1} ref={focusNotice} className="text-sm">
        {notice}
      </p>
    ),
  };
};
export const MissingRateNotice = (form: Props) => {
  const t = useTranslations();
  const allowed = usePermissions({ rate: ["create"] });
  const access = usePermissionGrant(RATE_CARD_READ_PERMISSION);
  const { workspaceId } = form.rate.target;
  const message = useMissingRateFieldMessage();
  const readForPerson = useReadForPerson();
  const retry = form.rate.retry;
  if (!allowed || access.type !== "granted" || !workspaceId) {
    return (
      <div className="flex flex-col gap-6">
        <p role="alert" id={form.id} className="text-muted-foreground text-sm">
          {message}
        </p>
        <DecisionBar
          footer
          cancel={
            <Button variant="outline" type="button" onClick={form.onCancel}>
              {t("common.cancel")}
            </Button>
          }
          others={[
            retry && (
              <Button
                key="retry"
                variant="outline"
                type="button"
                onClick={() =>
                  detached(readForPerson(retry), "missing-rate-notice.retry")
                }
              >
                {t("common.tryAgain")}
              </Button>
            ),
          ]}
          main={
            <Button type="submit" disabled disabledReason={message}>
              {form.saveLabel}
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <Editor
      form={form}
      key={JSON.stringify(form.rate.target)}
      workspaceId={workspaceId}
      grant={access.grant}
    />
  );
};
