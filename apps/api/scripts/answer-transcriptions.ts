// Dev-only preload the end-to-end stack adds to the API server for journeys
// that record or dictate: no speech model is reachable there, so
// `src/dev/mock-transcription.ts` answers in the provider's place. Everything
// up to the request and after the answer is the product's own code.
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Refuse before importing the environment-owning modules.
requireLocalDevOpen("Test transcription");

const { answerTranscriptions } = await import("@/api/dev/mock-transcription");

const answer = answerTranscriptions(globalThis.fetch);
globalThis.fetch = new Proxy(globalThis.fetch, {
  apply: async (_send, _receiver, request: Parameters<typeof fetch>) =>
    await answer(...request),
});
