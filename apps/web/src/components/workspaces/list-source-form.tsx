import { useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH } from "@stll/api-contract/limits";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Textarea } from "@stll/ui/textarea";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { MatterDocumentPicker } from "@/components/workspaces/matter-document-picker";
import { useFormatter } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  entityOptions,
  workspaceFilesOptions,
} from "@/lib/workspaces/queries/entities";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type ListSourceFormProps = {
  workspaceId: string;
  listId: string;
  itemEntityId: string;
  onCreated?: () => void;
  onClose: () => void;
};

export const ListSourceForm = ({
  workspaceId,
  listId,
  itemEntityId,
  onClose,
  onCreated,
}: ListSourceFormProps) => {
  const submit = useIdempotentSubmit();
  const [preparedSources] = useState(
    () => new Map<string, Promise<CreateSourceBody>>(),
  );
  const t = useTranslations();
  const analytics = useAnalytics();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const filesView = queryView(useQuery(workspaceFilesOptions(workspaceId)));
  useQueryViewError(filesView, "ListSourceForm:query");
  const files = filesView.type === "items" ? filesView.items : [];
  const schema = v.object({
    sourceEntityId: v.pipe(
      v.string(),
      v.nonEmpty(t("lists.sources.documentRequired")),
    ),
    page: v.pipe(
      v.string(),
      v.check(
        (page) =>
          page === "" ||
          (Number.isSafeInteger(Number(page)) && Number(page) >= 1),
        t("lists.sources.invalidPage"),
      ),
    ),
    quote: v.pipe(
      v.string(),
      v.maxLength(
        LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH,
        t("lists.sources.quoteTooLong", {
          limit: format.number(LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH),
        }),
      ),
    ),
  });
  const createSource = resourceMutation({
    mutation: "createListItemSource",
    queryClient,
    mutationFn: async ({
      input: { sourceEntityId, page, quote },
    }: {
      workspaceId: string;
      input: v.InferOutput<typeof schema>;
    }) => {
      const operation = `list-source-create:${workspaceId}`;
      const request = submit.prepare({
        operation,
        body: { listId, itemEntityId, sourceEntityId, page, quote },
      });
      const key = request.headers["Idempotency-Key"];
      let preparation = preparedSources.get(key);
      if (preparation === undefined) {
        let prepared = false;
        const isPdf =
          files.find((file) => file.entityId === sourceEntityId)?.mimeType ===
          PDF_MIME_TYPE;
        // Resolve the version once per intent; an ambiguous retry replays this body.
        const documentRequest = queryClient.query(
          resourceQueryOptions(
            {
              ...entityOptions(workspaceId, sourceEntityId),
              staleTime: 0,
            },
            {
              resources: [RESOURCE_TYPE.ENTITY],
              scope: { type: "workspace", workspaceId },
            },
          ),
        );
        preparation = documentRequest
          .then((document) => {
            const body: CreateSourceBody = {
              listId: toSafeId<"legalList">(listId),
              itemEntityId: toSafeId<"entity">(itemEntityId),
              sourceEntityId: document.entityId,
              sourceEntityVersionId: document.currentVersionId,
              locator:
                isPdf && page !== ""
                  ? { type: "pdf-page", pageNumber: Number(page) }
                  : { type: "document" },
              quote: quote === "" ? null : quote,
            };
            prepared = true;
            return body;
          })
          .finally(() => {
            if (!prepared) {
              preparedSources.delete(key);
            }
          });
        preparedSources.set(key, preparation);
      }
      const body = await preparation;
      const listApi = api.lists({
        workspaceId: toSafeId<"workspace">(workspaceId),
      });
      const result = unwrapApiResponse(
        await submit.run({
          operation,
          request,
          body,
          send: async (creationPayload, replay) =>
            listApi["item-sources"].post(creationPayload, replay),
        }),
      );
      preparedSources.delete(key);
      return result;
    },
  });
  const create = useMutation({
    mutationFn: async (input: v.InferOutput<typeof schema>) =>
      await createSource({ workspaceId, input }),
    onSuccess: () => {
      onCreated?.();
      onClose();
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "ListSourceForm:failure",
        scope: { type: "handler", handlerId: "ListSourceForm:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  const form = useForm(
    schemaFormOptions({
      schema,
      defaultValues: { sourceEntityId: "", page: "", quote: "" },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        await create.mutateAsync(value);
      },
    }),
  );
  const { sourceEntityId, formErrors, dirty } = useSelector(
    form.store,
    (state) => ({
      sourceEntityId: state.values.sourceEntityId,
      formErrors: toFormErrors(state.fieldMeta),
      dirty: !state.isDefaultValue,
    }),
  );
  const submission = useBlockingSubmission({
    busy: create.isPending,
    onSubmit: async () => await form.handleSubmit(),
  });
  const isPdf =
    files.find((file) => file.entityId === sourceEntityId)?.mimeType ===
    PDF_MIME_TYPE;
  return (
    <Form
      noValidate
      errors={formErrors}
      dirty={dirty}
      onDiscard={() => form.reset()}
      aria-busy={submission.pending}
      onSubmit={submission.submit}
    >
      <BlockingFields pending={submission.pending}>
        <form.Field name="sourceEntityId">
          {(field) => (
            <Field
              name={field.name}
              invalid={field.state.meta.errors.length > 0}
            >
              <MatterDocumentPicker
                workspaceId={workspaceId}
                pickedEntityIds={
                  field.state.value === "" ? [] : [field.state.value]
                }
                maxPicked={1}
                disabled={submission.pending}
                label={t("common.document")}
                onChange={(ids) => {
                  field.handleChange(ids.at(0) ?? "");
                  form.setFieldValue("page", "");
                }}
              />
              <FieldError
                role="alert"
                match={field.state.meta.errors.length > 0}
              >
                {formErrors?.["sourceEntityId"]}
              </FieldError>
            </Field>
          )}
        </form.Field>
        {isPdf && (
          <form.Field name="page">
            {(field) => (
              <Field
                name={field.name}
                invalid={field.state.meta.errors.length > 0}
              >
                <FieldLabel>{t("lists.sources.page")}</FieldLabel>
                <Input
                  inputMode="numeric"
                  dir="ltr"
                  value={field.state.value}
                  disabled={submission.pending}
                  onChange={(event) => field.handleChange(event.target.value)}
                  onBlur={field.handleBlur}
                />
                <FieldError
                  role="alert"
                  match={field.state.meta.errors.length > 0}
                >
                  {formErrors?.["page"]}
                </FieldError>
              </Field>
            )}
          </form.Field>
        )}
        <form.Field name="quote">
          {(field) => (
            <Field
              name={field.name}
              invalid={field.state.meta.errors.length > 0}
            >
              <FieldLabel>{t("lists.sources.quote")}</FieldLabel>
              <Textarea
                value={field.state.value}
                disabled={submission.pending}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
              />
              <FieldError
                role="alert"
                match={field.state.meta.errors.length > 0}
              >
                {formErrors?.["quote"]}
              </FieldError>
            </Field>
          )}
        </form.Field>
        <div className="flex gap-2">
          <Button
            className="min-h-11"
            type="submit"
            size="sm"
            loading={create.isPending}
          >
            {t("common.save")}
          </Button>
          <Button
            className="min-h-11"
            type="button"
            size="sm"
            variant="ghost"
            disabled={submission.pending}
            disabledReason={t("common.creating")}
            onClick={onClose}
          >
            {t("common.cancel")}
          </Button>
        </div>
      </BlockingFields>
    </Form>
  );
};

type CreateSourceBody = Parameters<
  ReturnType<typeof api.lists>["item-sources"]["post"]
>[0];
