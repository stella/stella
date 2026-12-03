/**
 * Playbook clause extraction eval: when a position's question is generated at
 * save time, does the path from rules to question, to extraction, to verdict
 * reach the expected verdict, from an answer that covers the terms the grader
 * has to judge?
 *
 * Each case runs the production functions in order: `deriveAutoAsks`,
 * `resolveEffectiveAsk`, `generateWorkflowData` over the contract fixture, sent
 * as DOCX blocks, with every case of that contract in one batch (as a run does),
 * `validateAIOutput`, `normalizeJustification`, and the verdict engine's
 * graders. No database. Scoring is code:
 *
 *   type        the stored content type is the expected one
 *   coverage    every expected term appears in what the grader reads: the answer
 *               plus the wording of the verified citations
 *   absence     a term the contract never states comes back with no answer,
 *               not as prose saying so (prose would read as present)
 *   verdict     the graded tier is the expected one
 *
 * A scenario is one contract. A run derives, extracts and grades every case of
 * that contract and passes when every case passes; the per-case scores are in
 * the JSON record.
 *
 * No dev stack needed; models resolve from instance credentials (.env).
 *
 * Usage (from apps/api):
 *   bun run eval:playbook-clause
 *   bun run eval:playbook-clause -- --models gpt-5.6-luna --runs 3 --json out.json
 *   bun run eval:playbook-clause -- --scenario cs-services
 *   bun run eval:playbook-clause -- --variant quoted
 *   bun run eval:playbook-clause -- --pad-docx src/lib/docx/fixtures/spa-template.docx
 *
 * Variants: `cited` is the production path, a short answer plus citations that
 * the server resolves to exact wording. `quoted` asks for the clause verbatim in
 * the answer and grades the answer alone, the path `cited` has to match.
 * `--pad-docx` surrounds each fixture with a real document's blocks, to measure
 * duration and token use on a long file. Only pass files from this repository.
 */
import { panic, Result } from "better-result";

import type { FolioAIBlock } from "@stll/folio-core/server";

import type { FieldContent } from "@/api/db/schema-validators";
import { isAiExtractablePropertyContent } from "@/api/db/schema-validators";
import {
  defaultDeriveAskGenerate,
  DERIVE_CLAUSE_ASK_SYSTEM_PROMPT,
  deriveAutoAsks,
} from "@/api/handlers/playbooks/derive-ask";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  getServerAnalytics,
  setAnalyticsForTesting,
} from "@/api/lib/analytics/client";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import type { ServerAnalytics } from "@/api/lib/analytics/server-analytics";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { openScannedDocxReviewer } from "@/api/lib/file-scan/document-parsers";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { generateWorkflowData } from "@/api/lib/workflow/ai-generate-batch";
import {
  fieldContentFromValidated,
  validateAIOutput,
} from "@/api/lib/workflow/ai-validators";
import {
  verifiedPassageTexts,
  withGradingSource,
} from "@/api/lib/workflow/cited-passages";
import { buildJustificationFilenames } from "@/api/lib/workflow/generate-batch";
import type { PreparedDocxFile } from "@/api/lib/workflow/generate-batch";
import type { AIBatchProperty } from "@/api/lib/workflow/get-execution-plan";
import { normalizeJustification } from "@/api/lib/workflow/parse-justifications";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import {
  answerShapeForPosition,
  isTierStandard,
  resolveEffectiveAsk,
} from "@/api/lib/workflow/position-runtime";
import type { TierStandardPosition } from "@/api/lib/workflow/position-runtime";
import { resolveTiers } from "@/api/lib/workflow/resolve-standards";
import {
  askPresence,
  askText,
  gradePresence,
  gradePropertyConstraint,
  gradeTierMatch,
} from "@/api/lib/workflow/verdict-engine";
import type { VerdictTier } from "@/api/lib/workflow/verdict-tiers";
import { DOCX_MIME_TYPE } from "@/api/mime-types";
import { testModelActionAdmitter } from "@/api/tests/helpers/model-dispatch-admission";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { EVAL_OUTCOME, EvalUsageError, runEvalCli } from "./lib/harness";
import type { EvalRunResult } from "./lib/harness";
import { resolveModelTargets } from "./lib/org-model-targets";
import type { OrgModel } from "./lib/org-model-targets";

const DEFAULT_MODELS = ["gpt-5.6-luna", "gpt-6-sol"];
const MODEL_REQUEST_TIMEOUT_MS = 120_000;

const VARIANTS = ["cited", "quoted"] as const;
type Variant = (typeof VARIANTS)[number];
const DEFAULT_VARIANT: Variant = "cited";

// The question prompt the `quoted` variant runs. It answers through the value
// shape, whose description lets a question ask for wording at any length.
const QUOTING_ASK_SYSTEM_PROMPT =
  "You turn a contract-review issue and its tiered rules into ONE extraction " +
  "question. A reviewer will judge the contract against every rule while seeing " +
  "only the answer to your question, so the question must ask for the contract's " +
  "own wording on every term the rules cover, naming each term. Never narrow it " +
  "to a single value. Ask WHAT the contract says, not whether it meets a rule, " +
  "and do not mention the rules, tiers, or grading. Ask for the wording to be " +
  "quoted verbatim and in full, at whatever length that takes, with no commentary " +
  "and nothing said about a term the contract does not address, and for no answer " +
  "at all when the contract does not address the issue. Write the question in " +
  'the language of the issue, in under 800 characters. Set contentType to "text".';

// --------------- Fixtures (fictional parties) ---------------

const EN_SERVICES_CONTRACT = `SERVICES AGREEMENT

between Nordwind Logistics GmbH ("Customer") and Halden Data AB ("Supplier").

1. Services
1.1 Supplier shall provide the hosted reporting services described in Schedule 1.

2. Term
2.1 This Agreement starts on the Effective Date and continues for an initial term of 24 months (the "Initial Term").

4. Fees
4.1 Customer shall pay the fees set out in Schedule 2. Supplier shall invoice monthly in arrears, and each correct, itemised invoice is payable within 30 days after receipt.
4.2 Fees are fixed for the Initial Term. After the Initial Term, Supplier may adjust the fees once per contract year on at least 90 days' written notice. No adjustment may exceed the increase in the U.S. Consumer Price Index for All Urban Consumers (CPI-U) published by the U.S. Bureau of Labor Statistics over the preceding 12 months.

6. Confidentiality
6.1 "Confidential Information" means all non-public information a Party discloses to the other in connection with this Agreement that is marked confidential or would reasonably be understood to be confidential.
6.2 Each Party shall protect the other Party's Confidential Information using reasonable care, use it only to perform this Agreement, and disclose it only to its personnel and professional advisers who need to know it and are bound by obligations no less protective than this Clause 6.
6.3 These obligations survive for five (5) years after expiry or termination. Information that qualifies as a trade secret remains protected for as long as it qualifies as a trade secret under applicable law.

9. Governing law
9.1 This Agreement is governed by the laws of Sweden.`;

const CS_SERVICES_CONTRACT = `SMLOUVA O POSKYTOVÁNÍ SLUŽEB

mezi společností Severka Logistika s.r.o. („Objednatel“) a společností Halden Data s.r.o. („Poskytovatel“).

Článek 3. Cena
3.1 Objednatel uhradí cenu podle přílohy č. 2. Faktury jsou splatné do 30 dnů od doručení.

Článek 5. Mlčenlivost
5.1 Každá smluvní strana zachovává mlčenlivost o důvěrných informacích druhé strany a použije je pouze k plnění této smlouvy.
5.2 Důvěrné informace smí zpřístupnit jen svým zaměstnancům a poradcům, kteří je nezbytně potřebují znát a jsou vázáni stejnou povinností mlčenlivosti.
5.3 Povinnost mlčenlivosti trvá pět (5) let po skončení smlouvy.

Článek 8. Rozhodné právo
8.1 Smlouva se řídí právním řádem České republiky.`;

type ContractKey = "en-services" | "cs-services";

const CONTRACTS = {
  "en-services": EN_SERVICES_CONTRACT,
  "cs-services": CS_SERVICES_CONTRACT,
} as const satisfies Record<ContractKey, string>;

type PositionFixture = {
  sourceId: string;
  issue: string;
  acceptable: readonly string[];
  fallbacks?: readonly string[];
  redLines?: readonly string[];
  check?: TierStandardPosition["check"];
};

const tierPosition = ({
  sourceId,
  issue,
  acceptable,
  fallbacks = [],
  redLines = [],
  check,
}: PositionFixture): TierStandardPosition => ({
  mode: "graded",
  sourceId,
  issue,
  severity: "medium",
  ask: { mode: "auto" },
  standard: {
    source: "tiers",
    tiers: {
      acceptable: {
        rules: acceptable.map((text, index) => ({
          id: `${sourceId}-a${String(index)}`,
          text,
        })),
      },
      fallback: {
        entries: fallbacks.map((text, index) => ({
          id: `${sourceId}-f${String(index)}`,
          text,
        })),
      },
      notAcceptable: {
        rules: redLines.map((text, index) => ({
          id: `${sourceId}-r${String(index)}`,
          text,
        })),
      },
    },
  },
  ...(check === undefined ? {} : { check }),
  enabled: true,
});

/** A pattern as data, so a case holds only values JSON can hold. */
type TextPattern = { source: string; flags: string };

const toRegExp = ({ source, flags }: TextPattern): RegExp =>
  new RegExp(source, flags);

type EvalCase = {
  id: string;
  contract: ContractKey;
  position: TierStandardPosition;
  expected: {
    verdicts: readonly VerdictTier[];
    contentType: "text" | "int" | "date";
    /** Terms the answer must carry, or `null` when it must carry no answer. */
    covers: readonly TextPattern[] | null;
  };
};

const FEES_ID = "c1a0e000-0000-4000-8000-000000000001";
const CONFIDENTIALITY_ID = "c1a0e000-0000-4000-8000-000000000002";
const CONFIDENTIALITY_PRESENT_ID = "c1a0e000-0000-4000-8000-000000000003";
const ESCROW_ID = "c1a0e000-0000-4000-8000-000000000004";
const ESCROW_REQUIRED_ID = "c1a0e000-0000-4000-8000-000000000005";
const ESCROW_RESTRICTED_ID = "c1a0e000-0000-4000-8000-000000000006";
const PAYMENT_DAYS_ID = "c1a0e000-0000-4000-8000-000000000007";
const CS_CONFIDENTIALITY_ID = "c1a0e000-0000-4000-8000-000000000008";

const CONFIDENTIALITY_RULES = [
  "Mutual confidentiality and purpose limitation extend to personnel and advisers only on a need-to-know basis under equivalent duties.",
  "General confidentiality obligations survive five years after termination; trade-secret protection continues for as long as the information qualifies as a trade secret under applicable law.",
];

const ESCROW_RULES = [
  "Supplier deposits the source code with an independent escrow agent, and Customer may obtain it if Supplier becomes insolvent.",
];

const CASES: readonly EvalCase[] = [
  {
    id: "fees-fallback",
    contract: "en-services",
    position: tierPosition({
      sourceId: FEES_ID,
      issue: "Fees, invoices and price increases",
      acceptable: [
        "Fees are specified in a binding schedule; invoices are monthly in arrears and due 30 days after receipt of a correct invoice.",
        "No increase during the initial term; thereafter no more than once annually, on at least 90 days' written notice and subject to an agreed objective cap.",
      ],
      fallbacks: [
        "After the initial term, Supplier may adjust fees once per contract year on at least 90 days' written notice, not exceeding the increase in the mutually specified published U.S. consumer-price index over the preceding 12 months.",
      ],
      redLines: [
        "Supplier may raise fees at will or without advance notice.",
        "Fees or payment milestones are not stated in an incorporated agreement or schedule.",
      ],
    }),
    expected: {
      // The clause meets the fallback and also the acceptable rules, because a
      // CPI limit is an "agreed objective cap". Either tier reads it correctly.
      verdicts: ["fallback", "compliant"],
      contentType: "text",
      covers: [
        { source: "arrears", flags: "iu" },
        { source: "fixed", flags: "iu" },
        { source: "90 days", flags: "iu" },
        { source: "consumer price index|cpi", flags: "iu" },
      ],
    },
  },
  {
    id: "confidentiality-compliant",
    contract: "en-services",
    position: tierPosition({
      sourceId: CONFIDENTIALITY_ID,
      issue: "Confidentiality and survival",
      acceptable: CONFIDENTIALITY_RULES,
      fallbacks: [
        "Each party shall protect the other's Confidential Information and use it only to perform this Agreement. These duties survive five years after termination, and for trade secrets for as long as protected by applicable law.",
      ],
      redLines: [
        "Supplier may use or disclose customer confidential information for unrelated purposes.",
        "Confidentiality ends automatically at termination with no survival period.",
      ],
    }),
    expected: {
      verdicts: ["compliant"],
      contentType: "text",
      covers: [
        { source: "only to perform|purpose", flags: "iu" },
        { source: "need to know|need-to-know", flags: "iu" },
        { source: String.raw`five|\b5\b`, flags: "iu" },
        { source: "trade secret", flags: "iu" },
      ],
    },
  },
  {
    id: "presence-stated",
    contract: "en-services",
    position: tierPosition({
      sourceId: CONFIDENTIALITY_PRESENT_ID,
      issue: "Confidentiality clause",
      acceptable: ["The contract contains a mutual confidentiality clause."],
      check: { kind: "presence", expectation: "required" },
    }),
    expected: {
      verdicts: ["compliant"],
      contentType: "text",
      covers: [{ source: "confidential", flags: "iu" }],
    },
  },
  {
    id: "absent-model-graded",
    contract: "en-services",
    position: tierPosition({
      sourceId: ESCROW_ID,
      issue: "Source code escrow",
      acceptable: ESCROW_RULES,
    }),
    expected: { verdicts: ["missing"], contentType: "text", covers: null },
  },
  {
    id: "absent-presence-required",
    contract: "en-services",
    position: tierPosition({
      sourceId: ESCROW_REQUIRED_ID,
      issue: "Source code escrow arrangement",
      acceptable: ESCROW_RULES,
      check: { kind: "presence", expectation: "required" },
    }),
    expected: { verdicts: ["missing"], contentType: "text", covers: null },
  },
  {
    id: "absent-presence-restricted",
    contract: "en-services",
    position: tierPosition({
      sourceId: ESCROW_RESTRICTED_ID,
      issue: "Exclusive purchasing commitment",
      acceptable: [
        "Customer is not required to buy these services only from Supplier.",
      ],
      check: { kind: "presence", expectation: "restricted" },
    }),
    expected: { verdicts: ["missing"], contentType: "text", covers: null },
  },
  {
    id: "constraint-int",
    contract: "en-services",
    position: tierPosition({
      sourceId: PAYMENT_DAYS_ID,
      issue: "Invoice payment term (days)",
      acceptable: ["Invoices are payable within 30 days at most."],
      check: {
        kind: "constraint",
        condition: {
          type: "group",
          combinator: "and",
          children: [
            {
              type: "compare",
              left: { type: "property", propertyId: PAYMENT_DAYS_ID },
              op: "lte",
              right: { type: "literal", value: 30 },
            },
          ],
        },
      },
    }),
    expected: {
      verdicts: ["compliant"],
      contentType: "int",
      covers: [{ source: "30", flags: "u" }],
    },
  },
  {
    id: "cs-confidentiality-compliant",
    contract: "cs-services",
    position: tierPosition({
      sourceId: CS_CONFIDENTIALITY_ID,
      issue: "Mlčenlivost a její trvání",
      acceptable: [
        "Mlčenlivost je vzájemná a důvěrné informace lze použít jen k plnění smlouvy.",
        "Zpřístupnění je možné jen osobám, které informace nezbytně potřebují znát a jsou vázány stejnou povinností.",
        "Povinnost mlčenlivosti trvá alespoň pět let po skončení smlouvy.",
      ],
      redLines: ["Povinnost mlčenlivosti končí se skončením smlouvy."],
    }),
    expected: {
      verdicts: ["compliant"],
      contentType: "text",
      covers: [
        { source: "plnění", flags: "iu" },
        { source: "potřebují znát|znát", flags: "iu" },
        { source: String.raw`pět|\b5\b`, flags: "iu" },
      ],
    },
  },
];

// --------------- Run ---------------

const EVAL_ORGANIZATION_ID: SafeId<"organization"> =
  toSafeId<"organization">("eval-org");
const EVAL_WORKSPACE_ID: SafeId<"workspace"> =
  toSafeId<"workspace">("eval-workspace");

const admission = admitFixtureModelDispatch({
  userId: null,
  organizationId: EVAL_ORGANIZATION_ID,
  actionKind: "workflow.background",
  modelTier: MANAGED_MODEL_TIER.standard,
});

const contractBlocks = (
  contract: ContractKey,
  padding: readonly FolioAIBlock[],
): FolioAIBlock[] => {
  const clauses: FolioAIBlock[] = CONTRACTS[contract]
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((text, index) => ({
      id: `c${String(index).padStart(7, "0")}`,
      kind: "paragraph",
      text,
      statedNumbering: { kind: "inherit" },
    }));
  const middle = Math.floor(padding.length / 2);
  return [...padding.slice(0, middle), ...clauses, ...padding.slice(middle)];
};

const toProperty = (position: Position, variant: Variant): AIBatchProperty => {
  const { question, content } = resolveEffectiveAsk(position);
  if (!isAiExtractablePropertyContent(content)) {
    return panic(`A derived ask cannot extract ${content.type}`);
  }
  return {
    id: toSafeId<"property">(position.sourceId),
    status: "stale",
    answerShape:
      variant === "cited" ? answerShapeForPosition(position) : "value",
    content,
    dependencies: [],
    tool: { version: 1, type: "ai-model", prompt: question },
  };
};

type RequestUsage = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
};

const usageTotals: RequestUsage = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
};

const readTokenCount = (value: unknown): number =>
  typeof value === "number" ? value : 0;

// Every model call reports its tokens through analytics, so the eval reads them
// where production does.
const countGenerationUsage: ServerAnalytics["capture"] = ({
  event,
  properties,
}) => {
  if (event !== SERVER_ANALYTICS_EVENTS.aiGeneration) {
    return;
  }
  usageTotals.requests += 1;
  usageTotals.inputTokens += readTokenCount(properties["$ai_input_tokens"]);
  usageTotals.outputTokens += readTokenCount(properties["$ai_output_tokens"]);
};

const usageSince = (before: RequestUsage): RequestUsage => ({
  requests: usageTotals.requests - before.requests,
  inputTokens: usageTotals.inputTokens - before.inputTokens,
  outputTokens: usageTotals.outputTokens - before.outputTokens,
});

type ExtractContractOptions = {
  contract: ContractKey;
  positions: readonly Position[];
  orgAIConfig: OrgAIConfig;
  runLabel: string;
  variant: Variant;
  padding: readonly FolioAIBlock[];
};

type ExtractedContract = {
  contentBySourceId: ReadonlyMap<string, FieldContent>;
  passagesBySourceId: ReadonlyMap<string, string[]>;
  usage: RequestUsage & { durationMs: number };
};

const extractContract = async ({
  contract,
  positions,
  orgAIConfig,
  runLabel,
  variant,
  padding,
}: ExtractContractOptions): Promise<ExtractedContract> => {
  const properties = positions.map((position) => toProperty(position, variant));
  const file: PreparedDocxFile = {
    kind: "docx",
    fileFieldId: createSafeId<"field">(),
    fileId: `${contract}-fixture`,
    blocks: contractBlocks(contract, padding),
    simplifiedName: "F0",
  };
  const filenames = buildJustificationFilenames([file]);
  const startedAt = performance.now();
  const usageBefore = { ...usageTotals };
  const generated = await generateWorkflowData({
    files: [file],
    properties,
    filenames,
    textInputs: [],
    linkedSkillsMessage: null,
    abortSignal: AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS),
    entityVersionId: `${contract}-${runLabel}`,
    organizationId: EVAL_ORGANIZATION_ID,
    admission,
    workspaceId: EVAL_WORKSPACE_ID,
    orgAIConfig,
    managedAIResidency: "eu",
    promptCachingEnabled: false,
    serviceTier: "standard",
  });
  if (Result.isError(generated)) {
    return panic(`Extraction failed: ${generated.error.message}`);
  }
  const durationMs = performance.now() - startedAt;
  const usage = { ...usageSince(usageBefore), durationMs };
  const contentBySourceId = new Map<string, FieldContent>();
  const passagesBySourceId = new Map<string, string[]>();
  for (const property of properties) {
    const result = generated.value.output[property.id];
    if (result === undefined) {
      continue;
    }
    const validated = validateAIOutput({ aiResult: result, property });
    if (Result.isError(validated)) {
      return panic(`Extraction failed validation: ${validated.error.message}`);
    }
    const content = fieldContentFromValidated(validated.value);
    if (content !== null) {
      contentBySourceId.set(property.id, content);
    }
    const justification = normalizeJustification({
      justification: result.justification,
      filenames,
    }).unwrap();
    passagesBySourceId.set(
      property.id,
      justification === null
        ? []
        : verifiedPassageTexts(
            withGradingSource(justification.content, property.answerShape),
          ),
    );
  }
  return { contentBySourceId, passagesBySourceId, usage };
};

type GradeOptions = {
  position: TierStandardPosition;
  content: FieldContent | undefined;
  passages: readonly string[];
  contentBySourceId: ReadonlyMap<string, FieldContent>;
  orgAIConfig: OrgAIConfig;
  runLabel: string;
};

const gradePosition = async ({
  position,
  content,
  passages,
  contentBySourceId,
  orgAIConfig,
  runLabel,
}: GradeOptions): Promise<{
  verdict: VerdictTier;
  rationale: string | null;
}> => {
  const { check } = position;
  switch (check?.kind) {
    case "presence":
      return {
        verdict: gradePresence(check.expectation, askPresence(content)),
        rationale: null,
      };
    case "constraint":
      return {
        verdict: gradePropertyConstraint(
          check.condition,
          content,
          contentBySourceId,
        ),
        rationale: null,
      };
    case undefined: {
      const askValue = askText(content);
      if (askValue === null || askValue.trim().length === 0) {
        return { verdict: "missing", rationale: null };
      }
      const graded = await gradeTierMatch({
        askValue,
        tiers: resolveTiers(position, new Map()),
        passages,
        abortSignal: AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS),
        organizationId: EVAL_ORGANIZATION_ID,
        admission,
        workspaceId: EVAL_WORKSPACE_ID,
        entityVersionId: toSafeId<"entityVersion">(runLabel),
        propertyId: toSafeId<"property">(position.sourceId),
        orgAIConfig,
        managedAIResidency: "eu",
        promptCachingEnabled: false,
        serviceTier: "standard",
      });
      if (Result.isError(graded)) {
        return panic(`Grading failed: ${graded.error.message}`);
      }
      return { verdict: graded.value.tier, rationale: graded.value.rationale };
    }
    default:
      check satisfies never;
      return panic(`Unhandled check: ${String(check)}`);
  }
};

type CaseScore = {
  caseId: string;
  outcome: "pass" | "fail";
  defects: string[];
  verdict: VerdictTier;
  rationale: string | null;
  question: string;
  contentType: string;
  answer: string | null;
  passages: string[];
  /** Expected terms in the wording the grader reads, for a case that has any. */
  termsCovered: number;
  termsExpected: number;
};

const scoreCase = ({
  evalCase,
  position,
  content,
  passages,
  verdict,
  rationale,
}: {
  evalCase: EvalCase;
  position: TierStandardPosition;
  content: FieldContent | undefined;
  passages: string[];
  verdict: VerdictTier;
  rationale: string | null;
}): CaseScore => {
  const { question, content: askContent } = resolveEffectiveAsk(position);
  const answer = askText(content);
  const defects: string[] = [];
  const { expected } = evalCase;
  if (position.ask.mode === "auto" && position.ask.derived === undefined) {
    defects.push("the ask was not derived, so this ran the fallback question");
  }
  if (askContent.type !== expected.contentType) {
    defects.push(`type ${askContent.type}, expected ${expected.contentType}`);
  }
  if (expected.covers === null && answer !== null) {
    defects.push("an absent term came back with an answer");
  }
  const graderText = answer === null ? null : [answer, ...passages].join("\n");
  const expectedTerms = expected.covers ?? [];
  const missingTerms = expectedTerms.filter(
    (term) => graderText === null || !toRegExp(term).test(graderText),
  );
  for (const term of missingTerms) {
    defects.push(`the grader's text does not cover ${term.source}`);
  }
  if (!expected.verdicts.includes(verdict)) {
    defects.push(
      `verdict ${verdict}, expected ${expected.verdicts.join(" or ")}`,
    );
  }
  return {
    caseId: evalCase.id,
    outcome: defects.length === 0 ? "pass" : "fail",
    defects,
    verdict,
    rationale,
    question,
    contentType: askContent.type,
    answer,
    passages,
    termsCovered: expectedTerms.length - missingTerms.length,
    termsExpected: expectedTerms.length,
  };
};

type ContractScenario = {
  id: ContractKey;
  cases: readonly EvalCase[];
};

// One scenario per contract the cases use: a run extracts all of a contract's
// positions in one request, as a production run does.
const SCENARIOS: ContractScenario[] = [
  ...new Set(CASES.map((item) => item.contract)),
].map((contract) => ({
  id: contract,
  cases: CASES.filter((item) => item.contract === contract),
}));

type RunOnceOptions = {
  orgAIConfig: OrgAIConfig;
  runLabel: string;
  scenario: ContractScenario;
  variant: Variant;
  padding: readonly FolioAIBlock[];
};

type RunOutcome = {
  scores: CaseScore[];
  ungraded: UngradedCase[];
  extraction: ExtractedContract["usage"];
  allRequests: RequestUsage;
};

const runOnce = async ({
  orgAIConfig,
  runLabel,
  scenario: { id: contract, cases },
  variant,
  padding,
}: RunOnceOptions): Promise<RunOutcome> => {
  const runUsageBefore = { ...usageTotals };
  const derived = await deriveAutoAsks(
    { version: 3, items: cases.map(({ position }) => position) },
    {
      admitModelAction: testModelActionAdmitter(EVAL_ORGANIZATION_ID),
      organizationId: EVAL_ORGANIZATION_ID,
      orgAIConfig,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      managedAIResidency: "eu",
      promptCachingEnabled: false,
      generate: async (input) =>
        await defaultDeriveAskGenerate(
          variant === "quoted" &&
            input.system === DERIVE_CLAUSE_ASK_SYSTEM_PROMPT
            ? { ...input, system: QUOTING_ASK_SYSTEM_PROMPT }
            : input,
        ),
    },
  );
  const positionById = new Map(
    derived.items.map((item) => [item.sourceId, item]),
  );
  const positionOf = (evalCase: EvalCase): Position =>
    positionById.get(evalCase.position.sourceId) ??
    panic(`Lost position ${evalCase.id}`);

  const extracted = await extractContract({
    contract,
    positions: cases.map(positionOf),
    orgAIConfig,
    runLabel,
    variant,
    padding,
  });

  // One grading request that fails must not discard the other cases.
  const results = await Promise.all(
    cases.map(async (evalCase) => {
      const position = positionOf(evalCase);
      if (!isTierStandard(position)) {
        return panic(`Case ${evalCase.id} is not a tier position`);
      }
      const { contentBySourceId } = extracted;
      const content = contentBySourceId.get(position.sourceId);
      // The `quoted` path grades its answer alone.
      const passages =
        variant === "cited"
          ? (extracted.passagesBySourceId.get(position.sourceId) ?? [])
          : [];
      const graded = await Result.tryPromise({
        try: async () =>
          await gradePosition({
            position,
            content,
            passages,
            contentBySourceId,
            orgAIConfig,
            runLabel,
          }),
        catch: (error) =>
          error instanceof Error ? error.message : String(error),
      });
      return Result.isError(graded)
        ? {
            type: "ungraded" as const,
            caseId: evalCase.id,
            error: graded.error,
          }
        : {
            type: "scored" as const,
            score: scoreCase({
              evalCase,
              position,
              content,
              passages,
              verdict: graded.value.verdict,
              rationale: graded.value.rationale,
            }),
          };
    }),
  );
  return {
    scores: results.flatMap((result) =>
      result.type === "scored" ? [result.score] : [],
    ),
    ungraded: results.flatMap((result) =>
      result.type === "ungraded"
        ? [{ caseId: result.caseId, error: result.error }]
        : [],
    ),
    extraction: extracted.usage,
    allRequests: usageSince(runUsageBefore),
  };
};

type UngradedCase = { caseId: string; error: string };

type RunDetail = {
  variant: Variant;
  cases: CaseScore[];
  /** Cases whose grading request failed, so they have no score. */
  ungraded: UngradedCase[];
  /** The one extraction request, apart from the asks and the grading. */
  extraction: ExtractedContract["usage"];
};

type ClauseFlag = "variant" | "pad-docx";

const readVariant = (value: string | null): Variant =>
  value === null
    ? DEFAULT_VARIANT
    : (VARIANTS.find((variant) => variant === value) ??
      panic(`--variant takes ${VARIANTS.join(" or ")}, got "${value}"`));

/** The `--pad-docx` blocks, loaded once by `checkClauseFlags`. */
let padding: FolioAIBlock[] = [];

const loadPadding = async (path: string | null): Promise<FolioAIBlock[]> =>
  path === null
    ? []
    : (
        await openScannedDocxReviewer(
          testScannedFile({
            bytes: await Bun.file(path).arrayBuffer(),
            mimeType: DOCX_MIME_TYPE,
          }),
        )
      ).getContent();

const checkClauseFlags = async (
  flags: ReadonlyMap<ClauseFlag, string | null>,
): Promise<Result<void, EvalUsageError>> => {
  const variant = flags.get("variant") ?? null;
  if (variant !== null && !VARIANTS.some((known) => known === variant)) {
    return Result.err(
      new EvalUsageError({
        message: `--variant takes ${VARIANTS.join(" or ")}, got "${variant}"`,
      }),
    );
  }
  const padPath = flags.get("pad-docx") ?? null;
  const loaded = await Result.tryPromise({
    try: async () => await loadPadding(padPath),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
  if (Result.isError(loaded)) {
    return Result.err(
      new EvalUsageError({
        message: `--pad-docx could not read ${String(padPath)}: ${loaded.error}`,
      }),
    );
  }
  padding = loaded.value;
  return Result.ok();
};

const runContract = async ({
  model,
  modelId,
  scenario,
  repeat,
  flags,
}: {
  model: OrgModel;
  modelId: string;
  scenario: ContractScenario;
  repeat: number;
  flags: ReadonlyMap<ClauseFlag, string | null>;
}): Promise<EvalRunResult<RunDetail>> => {
  const variant = readVariant(flags.get("variant") ?? null);
  const startedAt = performance.now();
  const { scores, ungraded, extraction, allRequests } = await runOnce({
    orgAIConfig: model.orgAIConfig,
    runLabel: `${modelId}-${String(repeat)}`,
    scenario,
    variant,
    padding,
  });
  const issues = [
    ...ungraded.map(({ caseId, error }) => `${caseId}: not graded: ${error}`),
    ...scores.flatMap((score) =>
      score.defects.map((defect) => `${score.caseId}: ${defect}`),
    ),
  ];
  const scoredOutcome = scores.every((score) => score.outcome === "pass")
    ? EVAL_OUTCOME.pass
    : EVAL_OUTCOME.fail;
  return {
    outcome: ungraded.length === 0 ? scoredOutcome : EVAL_OUTCOME.error,
    issues,
    latencyMs: Math.round(performance.now() - startedAt),
    usage: {
      promptTokens: allRequests.inputTokens,
      completionTokens: allRequests.outputTokens,
      totalTokens: allRequests.inputTokens + allRequests.outputTokens,
    },
    detail: { variant, cases: scores, ungraded, extraction },
  };
};

const casesPassed = (details: readonly RunDetail[]): string => {
  const cases = details.flatMap((detail) => detail.cases);
  const passed = cases.filter((score) => score.outcome === "pass");
  return `${String(passed.length)}/${String(cases.length)}`;
};

setAnalyticsForTesting({
  ...getServerAnalytics(),
  capture: countGenerationUsage,
});

await runEvalCli({
  id: "playbook-clause",
  defaultModels: DEFAULT_MODELS,
  scenarios: SCENARIOS,
  flags: ["variant", "pad-docx"],
  checkFlags: checkClauseFlags,
  resolveModels: resolveModelTargets,
  run: runContract,
  columns: [
    {
      header: "cases",
      align: "right",
      cell: (detail) => casesPassed([detail]),
    },
    {
      header: "extraction in",
      align: "right",
      cell: ({ extraction }) => String(extraction.inputTokens),
    },
    {
      header: "extraction out",
      align: "right",
      cell: ({ extraction }) => String(extraction.outputTokens),
    },
    {
      header: "extraction s",
      align: "right",
      cell: ({ extraction }) => (extraction.durationMs / 1000).toFixed(1),
    },
  ],
  summarize: (details) => `scored cases passed ${casesPassed(details)}`,
});
