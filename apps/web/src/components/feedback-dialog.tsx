import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  FEEDBACK_AREAS,
  FEEDBACK_KINDS,
  FEEDBACK_LIMITS,
} from "@stll/api-contract/feedback";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { CopyControl } from "@/components/copy-control";
import { COMMUNITY_CHANNELS } from "@/components/feedback-community-items";
import {
  buildFeedbackRequestBody,
  FEEDBACK_AREA_LABEL_KEYS,
  FEEDBACK_CHANNELS,
  FEEDBACK_DEFAULT_KIND,
  FEEDBACK_KIND_LABEL_KEYS,
  feedbackReceiptSchema,
  resolveFeedbackArea,
} from "@/components/feedback-dialog.logic";
import type {
  FeedbackChannel,
  FeedbackReceiptView,
} from "@/components/feedback-dialog.logic";
import type { ErrorReference } from "@/lib/analytics/error-reference";
import { useAnalytics } from "@/lib/analytics/provider";
import type { FeedbackReportSource } from "@/lib/analytics/types";
import { api, apiClient } from "@/lib/api";
import {
  APIError,
  HTTP_TOO_MANY_REQUESTS,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

type FeedbackRequestBody = ReturnType<typeof buildFeedbackRequestBody>;

type SubmitFeedbackReportOptions = {
  channel: FeedbackChannel;
  body: FeedbackRequestBody;
};

const submitFeedbackReport = async ({
  channel,
  body,
}: SubmitFeedbackReportOptions): Promise<FeedbackReceiptView> => {
  switch (channel) {
    case FEEDBACK_CHANNELS.account:
      return unwrapApiResponse(await api.feedback.post(body));
    case FEEDBACK_CHANNELS.public: {
      // The intake parses the raw text itself so it can reject unknown keys.
      const data = unwrapApiResponse(
        await apiClient.public.feedback.post(JSON.stringify(body)),
      );
      const receipt = v.safeParse(feedbackReceiptSchema, data);
      if (!receipt.success) {
        // `unwrapApiResponse` has already turned every refusal into an `APIError`;
        // a success without a receipt breaks the intake's own contract.
        return panic(
          "Feedback intake answered without a receipt",
          receipt.issues,
        );
      }
      return receipt.output;
    }
    default:
      channel satisfies never;
      return panic(`Unhandled feedback channel: ${String(channel)}`);
  }
};

type FeedbackDialogProps = {
  finalFocus?: () => HTMLElement | null | false;
  popupRef?: (node: HTMLDivElement | null) => void;
  channel: FeedbackChannel;
  /** Set when the dialog is opened from the route error screen; travels with
   *  the report so support can join it to the captured exception. */
  errorReference?: ErrorReference | undefined;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  source: FeedbackReportSource;
};

/**
 * Collects a structured report and posts it through `channel`. The popup
 * unmounts on close, so each opening starts from a clean form and a clean
 * mutation; nothing typed here survives a dismissal.
 *
 * The opener records `feedback_dialog_opened`: a controlled dialog never
 * reports an open its parent caused, so the capture belongs with the trigger.
 */
export const FeedbackDialog = ({
  channel,
  errorReference,
  finalFocus,
  popupRef,
  onOpenChange,
  open,
  source,
}: FeedbackDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    <DialogPopup className="max-w-xl" finalFocus={finalFocus} ref={popupRef}>
      <FeedbackReport
        channel={channel}
        errorReference={errorReference}
        onClose={() => onOpenChange(false)}
        source={source}
      />
    </DialogPopup>
  </Dialog>
);

// Only signed-in members can report an error from the route error page.
export const RouteFeedbackDialog = (
  props: Pick<FeedbackDialogProps, "open" | "onOpenChange"> & {
    errorReference: ErrorReference;
  },
) => (
  <FeedbackDialog
    {...props}
    channel={FEEDBACK_CHANNELS.account}
    source="route_error"
  />
);

type FeedbackReportProps = {
  channel: FeedbackChannel;
  errorReference: ErrorReference | undefined;
  onClose: () => void;
  source: FeedbackReportSource;
};

const FeedbackReport = ({
  channel,
  errorReference,
  onClose,
  source,
}: FeedbackReportProps) => {
  const t = useTranslations();
  const hasAreaLabels = FEEDBACK_AREAS.every((area) =>
    t.has(FEEDBACK_AREA_LABEL_KEYS[area]),
  );
  const analytics = useAnalytics();
  const route = useLocation({ select: (location) => location.pathname });

  const schema = v.strictObject({
    kind: v.picklist(FEEDBACK_KINDS),
    area: v.picklist(FEEDBACK_AREAS),
    title: v.pipe(
      v.string(),
      v.trim(),
      v.nonEmpty(t("common.required")),
      v.maxLength(FEEDBACK_LIMITS.title),
    ),
    whatHappened: v.pipe(
      v.string(),
      v.trim(),
      v.nonEmpty(t("common.required")),
      v.maxLength(FEEDBACK_LIMITS.whatHappened),
    ),
    steps: v.pipe(v.string(), v.trim(), v.maxLength(FEEDBACK_LIMITS.steps)),
  });

  const submit = useMutation({
    mutationFn: async (report: v.InferOutput<typeof schema>) =>
      await submitFeedbackReport({
        channel,
        body: buildFeedbackRequestBody({
          clientVersion: __APP_VERSION__,
          errorReference,
          report,
          route,
        }),
      }),
    onSuccess: (_response, report) => {
      analytics.captureFeedbackReportSubmitted({
        area: report.area,
        kind: report.kind,
        source,
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "FeedbackReport:failure",
        scope: { type: "handler", handlerId: "FeedbackReport:failure" },
      });
      if (APIError.is(error) && error.status === HTTP_TOO_MANY_REQUESTS) {
        // Says more than the general sentence of a refusal for its rate.
        notifyUserProblem("expected", t("feedback.rateLimited"));
        return;
      }
      notifyUserError(
        error,
        userErrorFromThrown(error, t("errors.actionFailed")),
      );
    },
  });

  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        kind: FEEDBACK_DEFAULT_KIND,
        area: resolveFeedbackArea(route),
        title:
          errorReference === undefined
            ? ""
            : t("feedback.errorTitle", { reference: errorReference }),
        whatHappened: "",
        steps: "",
      },
      onSubmit: async ({ value }) => {
        await submit.mutateAsync(value);
      },
    }),
  );
  const { formErrors, dirty } = useSelector(form.store, (state) => ({
    formErrors: toFormErrors(state.fieldMeta),
    dirty: !state.isDefaultValue,
  }));

  const submission = useBlockingSubmission({
    busy: submit.isPending,
    onSubmit: async () => await form.handleSubmit(),
  });
  if (submit.status === "success") {
    return <FeedbackReceipt onClose={onClose} response={submit.data} />;
  }

  return (
    <Form
      dirty={dirty}
      onDiscard={() => form.reset()}
      layout="sections"
      errors={formErrors}
      aria-busy={submission.pending}
      onSubmit={submission.submit}
    >
      <BlockingFields pending={submission.pending}>
        <DialogHeader>
          <DialogTitle>{t("feedback.title")}</DialogTitle>
          <DialogDescription>{t("feedback.description")}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <form.Field name="kind">
              {(field) => (
                <Field name={field.name}>
                  <FieldLabel>{t("common.kind")}</FieldLabel>
                  <Select
                    {...submission.picker(field.name)}
                    onValueChange={(value) => {
                      if (value !== null) {
                        field.handleChange(value);
                      }
                    }}
                    value={field.state.value}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {FEEDBACK_KINDS.map((kind) => (
                        <SelectItem key={kind} value={kind}>
                          {t(FEEDBACK_KIND_LABEL_KEYS[kind])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <FieldError />
                </Field>
              )}
            </form.Field>

            {hasAreaLabels && (
              <form.Field name="area">
                {(field) => (
                  <Field name={field.name}>
                    <FieldLabel>{t("feedback.area")}</FieldLabel>
                    <Select
                      {...submission.picker(field.name)}
                      onValueChange={(value) => {
                        if (value !== null) {
                          field.handleChange(value);
                        }
                      }}
                      value={field.state.value}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {FEEDBACK_AREAS.map((area) => (
                          <SelectItem key={area} value={area}>
                            {t(FEEDBACK_AREA_LABEL_KEYS[area])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <FieldError />
                  </Field>
                )}
              </form.Field>
            )}
          </div>

          <form.Field name="title">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel>{t("feedback.subject")}</FieldLabel>
                <Input
                  autoFocus
                  maxLength={FEEDBACK_LIMITS.title}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                  placeholder={t("feedback.subjectPlaceholder")}
                  required
                  value={field.state.value}
                />
                <FieldError />
              </Field>
            )}
          </form.Field>

          <form.Field name="whatHappened">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel>{t("feedback.whatHappened")}</FieldLabel>
                <Textarea
                  maxLength={FEEDBACK_LIMITS.whatHappened}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                  placeholder={t("feedback.whatHappenedPlaceholder")}
                  required
                  value={field.state.value}
                />
                <FieldError />
              </Field>
            )}
          </form.Field>

          <form.Field name="steps">
            {(field) => (
              <Field name={field.name}>
                <FieldLabel>{t("feedback.steps")}</FieldLabel>
                <Textarea
                  maxLength={FEEDBACK_LIMITS.steps}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                  placeholder={t("feedback.stepsPlaceholder")}
                  value={field.state.value}
                />
                <FieldDescription>{t("feedback.stepsHint")}</FieldDescription>
                <FieldError />
              </Field>
            )}
          </form.Field>

          <div className="text-muted-foreground flex flex-col gap-1 text-xs">
            <p className="text-pretty">{t("feedback.privacyNote")}</p>
            <p>
              {t.rich("feedback.included", {
                bdi: (chunks) => (
                  <bdi className="font-mono" dir="ltr">
                    {chunks}
                  </bdi>
                ),
                route,
                version: __APP_VERSION__,
              })}
            </p>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            start={<CommunityLinks />}
            others={[
              <DialogClose key="cancel" render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>,
            ]}
            main={
              <Button loading={submit.isPending} type="submit">
                {t("feedback.send")}
              </Button>
            }
          />
        </DialogFooter>
      </BlockingFields>
    </Form>
  );
};

type FeedbackReceiptProps = {
  onClose: () => void;
  response: FeedbackReceiptView;
};

const FeedbackReceipt = ({ onClose, response }: FeedbackReceiptProps) => {
  const t = useTranslations();

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("feedback.receiptTitle")}</DialogTitle>
        <DialogDescription>
          {response.deduplicated
            ? t("feedback.receiptDeduplicated")
            : t("feedback.receiptDescription")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-3">
        <div className="border-border bg-muted-subtle flex items-center justify-between gap-3 rounded-xl border p-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-muted-foreground text-xs">
              {t("feedback.receiptLabel")}
            </span>
            <TruncatedText
              className="text-foreground font-mono text-sm"
              render={<bdi />}
            >
              {response.receipt}
            </TruncatedText>
          </div>
          <CopyControl
            iconClassName="size-4"
            iconOnly
            label={t("feedback.copyReceipt")}
            size="icon"
            text={response.receipt}
            variant="ghost"
          />
        </div>
        {response.warning !== undefined && (
          <p className="text-muted-foreground text-xs text-pretty">
            {response.warning}
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          start={<CommunityLinks />}
          main={
            <Button onClick={onClose} variant="outline">
              {t("common.close")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

const CommunityLinks = () => (
  <div className="flex items-center gap-1">
    {COMMUNITY_CHANNELS.map(({ href, icon: Icon, name }) => (
      <Button
        key={name}
        render={
          <a
            aria-label={name}
            href={sanitizeHref(href)}
            rel="noreferrer"
            target="_blank"
          />
        }
        size="sm"
        variant="ghost"
      >
        <Icon />
        <bdi>{name}</bdi>
      </Button>
    ))}
  </div>
);
