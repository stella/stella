import type { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";

type Thing = { name: string };
type Answer = { data: { id: string }; error: null };

declare const submit: ReturnType<typeof useIdempotentSubmit>;
declare const mutation: typeof useIdempotentMutation;
declare const repeatable: (
  body: Thing,
  options?: { headers?: { "Idempotency-Key"?: string } },
) => Promise<Answer>;
declare const single: (
  body: Thing,
  options?: { headers?: { "Idempotency-Key"?: never } },
) => Promise<Answer>;

const body = { name: "Lease" };
const operation = "things.create";
const day = { type: "automatic", today: "2026-01-05" } as const;

const accepted = async () => {
  const sent = await submit.run({
    body,
    operation,
    send: async (thing, request) => await repeatable(thing, request),
  });
  sent.data.id satisfies string;
  const referenced = await submit.run({ body, operation, send: repeatable });
  referenced.data.id satisfies string;
  const dated = await submit.runDated({
    body,
    day,
    operation,
    send: async (thing, { day: sentDay, headers }) =>
      await repeatable({ name: `${thing.name} ${sentDay}` }, { headers }),
  });
  dated.data.id satisfies string;
  mutation({
    mutationFn: async (thing: Thing, request) =>
      await repeatable(thing, request),
    onSuccess: ({ data }) => {
      data.id satisfies string;
    },
  });
};

const refused = async () => {
  await submit.run({
    body,
    operation,
    // @ts-expect-error the send leaves out its request
    send: async (thing) => await repeatable(thing),
  });
  await submit.runDated({
    body,
    day,
    operation,
    // @ts-expect-error the dated send leaves out its request
    send: async (thing) => await repeatable(thing),
  });
  mutation({
    // @ts-expect-error the mutation leaves out its request
    mutationFn: async (thing: Thing) => await repeatable(thing),
  });
  await submit.run({
    body,
    operation,
    // @ts-expect-error the route does not repeat a request
    send: async (thing, request) => await single(thing, request),
  });
  await submit.run({
    body,
    operation,
    // @ts-expect-error the referenced route does not repeat a request
    send: single,
  });
};

export type SendContract = [typeof accepted, typeof refused];
