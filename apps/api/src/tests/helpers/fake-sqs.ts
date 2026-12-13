import { panic } from "better-result";
import * as v from "valibot";

import { AwsRequestError } from "@/api/lib/aws/sigv4";
import type { SqsClient } from "@/api/lib/email/sns-queue-drain";

// An in-memory queue behind the `SqsClient` wire contract: answers the AWS JSON
// protocol for receive, delete and visibility changes.
// Leases are explicit: a received message stays invisible until the test
// calls `expireLeases`, which models its visibility timeout ending.

type FakeSqsMessage = {
  id: string;
  body: string;
  receiveCount: number;
  receiptHandle: string | null;
};

type FakeSqsQueue = {
  readonly client: SqsClient;
  readonly enqueue: (body: string) => string;
  readonly expireLeases: () => void;
  /** Make the next `count` DeleteMessage requests fail with a server error. */
  readonly failDeletes: (count: number) => void;
  /** Make the next `count` visibility release entries fail. */
  readonly failReleases: (count: number) => void;
  readonly deletedMessageIds: readonly string[];
  readonly releasedMessageIds: readonly string[];
  /** Messages still on the queue, leased or not. */
  readonly remaining: () => readonly { id: string; receiveCount: number }[];
  readonly receiveRequests: readonly ReceiveRequest[];
};

const receiveRequestSchema = v.object({
  QueueUrl: v.string(),
  MaxNumberOfMessages: v.number(),
  WaitTimeSeconds: v.optional(v.number()),
  VisibilityTimeout: v.optional(v.number()),
});
type ReceiveRequest = v.InferOutput<typeof receiveRequestSchema>;
const deleteRequestSchema = v.object({
  QueueUrl: v.string(),
  ReceiptHandle: v.string(),
});
const visibilityRequestSchema = v.object({
  QueueUrl: v.string(),
  Entries: v.array(
    v.object({
      Id: v.string(),
      ReceiptHandle: v.string(),
      VisibilityTimeout: v.literal(0),
    }),
  ),
});

const jsonResponse = (statusCode: number, payload: unknown) => ({
  statusCode,
  payload,
});

export const createFakeSqsQueue = (): FakeSqsQueue => {
  const messages: FakeSqsMessage[] = [];
  const receiveRequests: ReceiveRequest[] = [];
  let deleteFailures = 0;
  let releaseFailures = 0;
  let sequence = 0;
  const deletedMessageIds: string[] = [];
  const releasedMessageIds: string[] = [];

  const receive = (body: string) => {
    const request = v.parse(receiveRequestSchema, JSON.parse(body));
    receiveRequests.push(request);
    const leased = messages
      .filter(({ receiptHandle }) => receiptHandle === null)
      .slice(0, request.MaxNumberOfMessages);
    for (const message of leased) {
      message.receiveCount += 1;
      sequence += 1;
      message.receiptHandle = `${message.id}:${sequence}`;
    }
    return jsonResponse(200, {
      Messages: leased.map((message) => ({
        MessageId: message.id,
        ReceiptHandle: message.receiptHandle,
        MD5OfBody: new Bun.CryptoHasher("md5")
          .update(message.body)
          .digest("hex"),
        Body: message.body,
        Attributes: { ApproximateReceiveCount: String(message.receiveCount) },
      })),
    });
  };

  const remove = (body: string) => {
    const request = v.parse(deleteRequestSchema, JSON.parse(body));
    if (deleteFailures > 0) {
      deleteFailures -= 1;
      return jsonResponse(500, {
        __type: "com.amazonaws.sqs#InternalError",
        message: "Injected delete failure",
      });
    }
    // A stale receipt handle deletes nothing, as after a lease expired.
    const index = messages.findIndex(
      ({ receiptHandle }) => receiptHandle === request.ReceiptHandle,
    );
    if (index !== -1) {
      const [deleted] = messages.splice(index, 1);
      if (deleted !== undefined) {
        deletedMessageIds.push(deleted.id);
      }
    }
    return jsonResponse(200, undefined);
  };

  const release = (body: string) => {
    const request = v.parse(visibilityRequestSchema, JSON.parse(body));
    const failed = [];
    for (const entry of request.Entries) {
      if (releaseFailures > 0) {
        releaseFailures -= 1;
        failed.push({ Id: entry.Id, Code: "InternalError" });
        continue;
      }
      const message = messages.find(
        ({ receiptHandle }) => receiptHandle === entry.ReceiptHandle,
      );
      if (message !== undefined) {
        message.receiptHandle = null;
        releasedMessageIds.push(message.id);
      }
    }
    return jsonResponse(200, { Successful: [], Failed: failed });
  };

  const client: SqsClient = {
    region: "eu-west-1",
    request: async ({ target, body, signal }) => {
      if (signal.aborted) {
        throw new DOMException("The request was aborted", "AbortError");
      }
      const dispatch = () => {
        switch (target) {
          case "AmazonSQS.ReceiveMessage":
            return receive(body);
          case "AmazonSQS.DeleteMessage":
            return remove(body);
          case "AmazonSQS.ChangeMessageVisibilityBatch":
            return release(body);
          case "AmazonSQS.GetQueueAttributes":
            return jsonResponse(200, {
              Attributes: {
                ApproximateNumberOfMessages: String(messages.length),
              },
            });
          default:
            return panic(`Fake SQS does not implement ${String(target)}`);
        }
      };
      const outcome = await Promise.resolve(dispatch());
      if (outcome.statusCode >= 400) {
        throw new AwsRequestError({
          reason: "http-error",
          serviceCode: "InternalError",
          status: outcome.statusCode,
          message: `AWS sqs request failed with HTTP ${outcome.statusCode}`,
        });
      }
      return outcome.payload;
    },
  };

  return {
    client,
    enqueue: (body) => {
      sequence += 1;
      const id = `message-${sequence}`;
      messages.push({ id, body, receiveCount: 0, receiptHandle: null });
      return id;
    },
    expireLeases: () => {
      for (const message of messages) {
        message.receiptHandle = null;
      }
    },
    failDeletes: (count) => {
      deleteFailures += count;
    },
    failReleases: (count) => {
      releaseFailures += count;
    },
    deletedMessageIds,
    releasedMessageIds,
    remaining: () =>
      messages.map(({ id, receiveCount }) => ({ id, receiveCount })),
    receiveRequests,
  };
};
