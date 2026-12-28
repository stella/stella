import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { Dialog, DialogPopup, DialogTitle, DialogClose } =
  await import("@stll/ui/dialog");
const { Input } = await import("@stll/ui/input");
const { BlockingForm, BlockingSubmissionGroup } =
  await import("@/components/blocking-form");

const title = "Add item";

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("one submit owns the fields until settlement, including two submits before render", async () => {
  const write = Promise.withResolvers<undefined>();
  let attempts = 0;
  render(
    <BlockingForm
      aria-label={title}
      layout="stack"
      density="compact"
      onSubmit={async () => {
        attempts += 1;
        await write.promise;
      }}
    >
      <Input defaultValue="Pending name" />
    </BlockingForm>,
  );
  const field = screen.getByRole("textbox");
  const form = screen.getByRole("form");
  field.focus();
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  expect(attempts).toBe(1);
  expect(field.closest("fieldset")?.disabled).toBe(true);
  // happy-dom does not reproduce the native blur on disabled fieldsets.
  field.blur();
  await act(async () => {
    write.resolve(undefined);
    await write.promise;
  });
  expect(field.closest("fieldset")?.disabled).toBe(false);
  expect(document.activeElement === field).toBe(true);
  expect(screen.getByRole("textbox")).toBe(field);
  expect(screen.getByDisplayValue("Pending name")).toBe(field);
  await act(async () => {
    fireEvent.submit(form);
    await write.promise;
  });
  expect(attempts).toBe(2);
});

test("a form keeps to the shared flight it is given", async () => {
  let attempts = 0;
  render(
    <BlockingForm
      aria-label={title}
      layout="stack"
      onSubmit={async () => {
        attempts += 1;
        await Promise.resolve();
      }}
      sharedFlight={{ pending: true, run: async () => undefined }}
    >
      <Input aria-label="Name" />
    </BlockingForm>,
  );
  const form = screen.getByRole("form");
  expect(form.getAttribute("aria-busy")).toBe("true");
  await act(async () => {
    fireEvent.submit(form);
    await Promise.resolve();
  });
  expect(attempts).toBe(0);
});

test("settlement leaves focus on a different control", async () => {
  const write = Promise.withResolvers<undefined>();
  render(
    <>
      <BlockingForm
        aria-label={title}
        layout="stack"
        onSubmit={async () => await write.promise}
      >
        <Input aria-label="Name" />
      </BlockingForm>
      <Input aria-label="Other" />
    </>,
  );
  const other = screen.getByLabelText("Other");
  screen.getByLabelText("Name").focus();
  fireEvent.submit(screen.getByRole("form"));
  other.focus();
  await act(async () => {
    write.resolve(undefined);
    await write.promise;
  });
  expect(document.activeElement === other).toBe(true);
});

test("a dialog keeps its dirty guard after submission settles", async () => {
  const changes: boolean[] = [];
  const cancelLabel = "Cancel";
  const write = Promise.withResolvers<undefined>();
  render(
    <Dialog
      open
      onOpenChange={(open) => {
        changes.push(open);
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogTitle>{title}</DialogTitle>
        <BlockingForm
          aria-label={title}
          layout="stack"
          dirty
          onSubmit={async () => await write.promise}
        >
          <Input defaultValue="Draft" />
        </BlockingForm>
        <DialogClose>{cancelLabel}</DialogClose>
      </DialogPopup>
    </Dialog>,
  );
  const cancel = await screen.findByRole("button", { name: cancelLabel });
  fireEvent.submit(screen.getByRole("form"));
  fireEvent.click(cancel);
  expect(changes).toEqual([]);
  await act(async () => {
    write.resolve(undefined);
    await write.promise;
  });
  fireEvent.click(cancel);
  expect(changes).toEqual([]);
  fireEvent.click(cancel);
  expect(changes).toEqual([false]);
});

test("sibling forms share the lock before validation settles, independently of other groups", async () => {
  const backLabel = "Back";
  const validation = Promise.withResolvers<undefined>();
  const attempts: string[] = [];
  const editor = (name: string) => (
    <BlockingForm
      aria-label={name}
      onSubmit={async () => {
        attempts.push(name);
        await validation.promise;
      }}
    >
      <Input defaultValue={name} />
    </BlockingForm>
  );
  render(
    <>
      <BlockingSubmissionGroup>
        <button type="button">{backLabel}</button>
        {editor("A")}
        {editor("B")}
      </BlockingSubmissionGroup>
      <BlockingSubmissionGroup>{editor("C")}</BlockingSubmissionGroup>
    </>,
  );
  const submit = (name: string) =>
    fireEvent.submit(screen.getByRole("form", { name }));
  const back = screen.getByRole("button", { name: backLabel });
  act(() => {
    submit("A");
    submit("B");
    submit("C");
  });
  expect(attempts).toEqual(["A", "C"]);
  expect(back.closest("fieldset")?.disabled).toBe(true);
  await act(async () => {
    validation.resolve(undefined);
    await validation.promise;
  });
  expect(back.closest("fieldset")?.disabled).toBe(false);
  await act(async () => {
    submit("B");
    await validation.promise;
  });
  expect(attempts).toEqual(["A", "C", "B"]);
});
