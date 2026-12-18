import { FieldApi, FormApi } from "@tanstack/react-form";
import { describe, expect, expectTypeOf, test } from "bun:test";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import { emailSchema, schemaFormOptions } from "@/lib/schema";

const INVALID_EMAIL = "not an email";
const VALID_EMAIL = "  User@Example.COM  ";
const PASSWORD = "  keep password whitespace  ";
const QUANTITY = " 42 ";

const credentialsSchema = v.object({
  email: emailSchema("Email must be valid"),
  password: v.string(),
  quantity: v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d+$/u, "Quantity must be numeric"),
    v.toNumber(),
  ),
});

const defaultValues = {
  email: INVALID_EMAIL,
  password: PASSWORD,
  quantity: QUANTITY,
};

type CredentialsOptions = Parameters<
  typeof schemaFormOptions<typeof credentialsSchema>
>[0];

type OptionsWithoutSubmissionMode = {
  defaultValues: v.InferInput<typeof credentialsSchema>;
  onSubmit: () => Promise<void>;
  schema: typeof credentialsSchema;
};

describe("schema-backed form options", () => {
  test("requires an explicit raw or schema-output submission choice", () => {
    expectTypeOf<CredentialsOptions["submitValues"]>().toEqualTypeOf<
      "raw" | "schema-output"
    >();
    expectTypeOf<OptionsWithoutSubmissionMode>().not.toExtend<CredentialsOptions>();
  });

  test.each([
    { submitValues: "raw" },
    { submitValues: "schema-output" },
  ] as const)(
    "$submitValues keeps a pending write in flight and propagates refusal before retry",
    async ({ submitValues }) => {
      type DetachedSubmit = Omit<OptionsWithoutSubmissionMode, "onSubmit"> & {
        submitValues: typeof submitValues;
        onSubmit: () => void;
      };
      expectTypeOf<DetachedSubmit>().not.toExtend<CredentialsOptions>();
      const started = Promise.withResolvers<undefined>();
      const response = Promise.withResolvers<undefined>();
      let attempts = 0;
      const onSubmit = async () => {
        attempts++;
        if (attempts === 1) {
          started.resolve(undefined);
          await response.promise;
        }
      };
      const options = {
        defaultValues: { ...defaultValues, email: VALID_EMAIL },
        schema: credentialsSchema,
        onSubmit,
      };
      const form = new FormApi(schemaFormOptions({ ...options, submitValues }));
      const unmount = form.mount();
      try {
        const first = form.handleSubmit();
        await started.promise;
        expect(form.state.isSubmitting).toBe(true);
        expect(form.state.isSubmitSuccessful).toBe(false);
        const refusal = new TypeError("Refused");
        response.reject(refusal);
        expect(await rejectionOf(first)).toBe(refusal);
        expect(form.state.isSubmitting).toBe(false);
        expect(form.state.isSubmitSuccessful).toBe(false);
        expect(form.state.values).toEqual(options.defaultValues);
        await form.handleSubmit();
        expect(attempts).toBe(2);
        expect(form.state.isSubmitSuccessful).toBe(true);
      } finally {
        unmount();
      }
    },
  );

  test("blocks invalid raw submissions and later submits original input", async () => {
    let submittedValues: v.InferInput<typeof credentialsSchema> | undefined;
    const form = new FormApi(
      schemaFormOptions({
        defaultValues,
        onSubmit: ({ formApi, value }) => {
          expectTypeOf(value).toEqualTypeOf<
            v.InferInput<typeof credentialsSchema>
          >();
          expectTypeOf(formApi.state.values).toEqualTypeOf<
            v.InferInput<typeof credentialsSchema>
          >();
          submittedValues = value;
          return "local";
        },
        schema: credentialsSchema,
        submitValues: "raw",
      }),
    );
    const field = new FieldApi({ form, name: "email" });
    const unmountForm = form.mount();
    const unmountField = field.mount();

    try {
      await form.handleSubmit();

      expect(submittedValues).toBeUndefined();
      expect(field.state.meta.errors).toEqual([
        expect.objectContaining({ message: expect.any(String) }),
      ]);

      field.handleChange(VALID_EMAIL);

      expect(field.state.meta.errors).toEqual([]);
      await form.handleSubmit();
      expect(submittedValues).toEqual({
        email: VALID_EMAIL,
        password: PASSWORD,
        quantity: QUANTITY,
      });
    } finally {
      unmountField();
      unmountForm();
    }
  });

  test("blocks invalid parsed submissions and later submits schema output", async () => {
    let submittedValues: v.InferOutput<typeof credentialsSchema> | undefined;
    const form = new FormApi(
      schemaFormOptions({
        defaultValues,
        onSubmit: ({ formApi, value }) => {
          expectTypeOf(value).toEqualTypeOf<
            v.InferOutput<typeof credentialsSchema>
          >();
          expectTypeOf(formApi.state.values).toEqualTypeOf<
            v.InferInput<typeof credentialsSchema>
          >();
          formApi.setErrorMap({
            onSubmit: { fields: { email: "Server rejected email" } },
          });
          formApi.reset({
            email: "reset@example.com",
            password: "reset password",
            quantity: "7",
          });
          submittedValues = value;
          return "local";
        },
        schema: credentialsSchema,
        submitValues: "schema-output",
      }),
    );
    const field = new FieldApi({ form, name: "email" });
    const unmountForm = form.mount();
    const unmountField = field.mount();

    try {
      await form.handleSubmit();

      expect(submittedValues).toBeUndefined();
      expect(field.state.meta.errors).toEqual([
        expect.objectContaining({ message: expect.any(String) }),
      ]);

      field.handleChange(VALID_EMAIL);

      expect(field.state.meta.errors).toEqual([]);
      await form.handleSubmit();
      expect(submittedValues).toEqual({
        email: "user@example.com",
        password: PASSWORD,
        quantity: 42,
      });
      expect(form.state.values).toEqual({
        email: "reset@example.com",
        password: "reset password",
        quantity: "7",
      });
    } finally {
      unmountField();
      unmountForm();
    }
  });
});
