import type { ChatTurnBody, ServableBody } from "./chat-turn-body";

type Body = {
  readonly threadId: string;
  readonly forwardedProps: { readonly message: string };
};

/** What a send may hold is what `postChatTurn` takes. */
const post = <TBody extends ChatTurnBody>(body: ServableBody<TBody> & TBody) =>
  body;

export const onlyKnownFieldsAreSent = (body: Body, isNamed: boolean) => {
  const { forwardedProps } = body;
  post(body);
  post({
    ...body,
    forwardedProps: { ...forwardedProps, expectedThread: "new" },
  });
  post({
    ...body,
    forwardedProps: { ...forwardedProps, shownCallInputs: ["call-1"] },
  });

  const unannounced = { ...forwardedProps, ofANewerServer: true };
  // @ts-expect-error A field no server announced cannot be sent.
  post({ ...body, forwardedProps: unannounced });

  const sometimes = {
    ...forwardedProps,
    ...(isNamed ? { ofANewerServer: true } : {}),
  };
  // @ts-expect-error Nor can one that is only sometimes there.
  post({ ...body, forwardedProps: sometimes });

  const envelope = { ...body, ofANewerServer: true };
  // @ts-expect-error Nor one beside the fields, which older servers refuse too.
  post(envelope);

  const untyped: Record<string, unknown> = forwardedProps;
  // @ts-expect-error A body that does not name its fields hides them.
  post({ ...body, forwardedProps: untyped });
};
