import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  AzureFoundryProviderDraft,
  OpenAICompatibleProviderDraft,
  ProviderCredentialDraft,
} from "@/components/ai-config-role-models.logic";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({
  url: "http://localhost:3000/admin",
});
const { useState } = await import("react");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const {
  createProviderCredentialDraft,
  hasUsableProviderDrafts,
  serializeProviderDrafts,
} = await import("@/components/ai-config-role-models.logic");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AIProviderRows } = await import("./ai-provider-rows");
const labels = messages.organization.aiConfig;
const VALID_KEY = `sk-or-v1-${"a".repeat(32)}1234`;
const MASKED_KEY = "sk-or-v1****1234";
afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await act(async () => await Promise.resolve());
  await unregisterDomEnvironment();
});

type MountOptions = {
  initial?: ProviderCredentialDraft[];
  disabled?: boolean;
  refusals?: Parameters<typeof AIProviderRows>[0]["refusals"];
  keyNeed?: Parameters<typeof AIProviderRows>[0]["keyNeed"];
  roleSelections?: Parameters<typeof AIProviderRows>[0]["roleSelections"];
};
const mount = ({
  initial = [createProviderCredentialDraft("openrouter")],
  disabled = false,
  refusals,
  keyNeed = "unknown",
  roleSelections = null,
}: MountOptions = {}) => {
  const changes: ProviderCredentialDraft[][] = [];
  const removed: ProviderCredentialDraft[] = [];
  const Harness = () => {
    const [providers, setProviders] = useState(initial);
    return (
      <AIProviderRows
        providers={providers}
        storedProviders={initial}
        disabled={disabled}
        keyNeed={keyNeed}
        roleSelections={roleSelections}
        formId="settings"
        refusals={refusals}
        onChange={(next) => {
          changes.push(next);
          setProviders(next);
        }}
        onRemove={(draft) => {
          removed.push(draft);
          setProviders((current) =>
            current.filter(
              (candidate) => candidate.provider !== draft.provider,
            ),
          );
        }}
      />
    );
  };
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <Harness />
      </FormattingProvider>
    </IntlProvider>,
  );
  return { changes, removed, view };
};
const workspaceIdOf = (draft: ProviderCredentialDraft | undefined) =>
  draft?.provider === "anthropic" ? draft.anthropicWorkspaceId : undefined;
const enterKey = (value = VALID_KEY) =>
  fireEvent.change(screen.getByLabelText(labels.apiKey), { target: { value } });
describe("BYOK provider rows", () => {
  test("editing stages the supplied key without a row Save action", () => {
    const { changes } = mount();
    enterKey();
    expect(changes.at(-1)?.at(0)?.apiKey).toBe(VALID_KEY);
    expect(screen.getByLabelText(labels.apiKey)).toHaveProperty(
      "value",
      VALID_KEY,
    );
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
    expect(screen.getByText(messages.common.unsavedChanges)).toBeDefined();
    fireEvent.keyDown(screen.getByLabelText(labels.apiKey), {
      key: "Enter",
      code: "Enter",
    });
    expect(changes).toHaveLength(1);
    expect(screen.queryByRole("status")).toBeNull();
  });
  test("unusual key format remains advisory while staging the key", () => {
    const { changes } = mount();
    enterKey("invalid-key");
    expect(screen.getByRole("note").textContent).toContain(
      "Save to check it with the provider",
    );
    expect(changes.at(-1)?.at(0)?.apiKey).toBe("invalid-key");
  });
  test("a firm on its own keys sees no unconfirmed alternative", () => {
    mount({ keyNeed: "ownKeys" });
    expect(screen.queryByText(labels.fromStella)).toBeNull();
    expect(screen.getByText(labels.ownProvider)).toBeDefined();
  });
  test("adding a provider focuses its key and emits a draft change", () => {
    const { changes } = mount();
    fireEvent.click(screen.getByRole("button", { name: labels.addProvider }));
    expect(changes).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
    expect(changes.at(-1)?.at(1)?.provider).toBe("openai");
    expect(changes.at(-1)).toHaveLength(2);
    expect(changes.at(-1)?.at(0)?.provider).toBe("openrouter");
    expect(screen.getAllByLabelText(labels.apiKey)).toHaveLength(2);
    expect(document.activeElement).toBe(
      screen.getAllByLabelText(labels.apiKey)[1] ?? null,
    );
  });
  test("removing an unsaved provider stages removal immediately", () => {
    const { removed } = mount();
    fireEvent.click(
      screen.getByRole("button", { name: labels.removeProvider }),
    );
    expect(removed.at(0)?.provider).toBe("openrouter");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
  test("pending persistence disables draft controls", () => {
    const { changes, removed } = mount({ disabled: true });
    expect(screen.getByLabelText(labels.apiKey)).toHaveProperty(
      "disabled",
      true,
    );
    const add = screen.getByRole("button", { name: labels.addProvider });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(add);
    fireEvent.keyDown(add, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(add, { key: " ", code: "Space" });
    expect(add.getAttribute("aria-expanded")).toBe("false");
    const remove = screen.getByRole("button", { name: labels.removeProvider });
    expect(remove.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(remove);
    fireEvent.keyDown(remove, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(remove, { key: " ", code: "Space" });
    expect(changes).toEqual([]);
    expect(removed).toEqual([]);
  });
  test("Replace reopens a saved row with an empty concealed input", () => {
    const { changes } = mount({
      initial: [
        {
          ...createProviderCredentialDraft("openrouter"),
          apiKeyMasked: MASKED_KEY,
          replacingKey: false,
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: labels.replaceKey }));
    const input = screen.getByLabelText(labels.apiKey);
    expect(input).toHaveProperty("value", "");
    expect(input).toHaveProperty("type", "password");
    expect(changes.at(-1)?.at(0)?.replacingKey).toBe(true);
    expect(
      screen.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  });
  test("Remove stages removal after confirmation", async () => {
    const { removed } = mount({
      initial: [
        {
          ...createProviderCredentialDraft("openrouter"),
          apiKeyMasked: MASKED_KEY,
          replacingKey: false,
        },
      ],
    });
    fireEvent.click(
      screen.getByRole("button", { name: labels.removeProvider }),
    );
    expect(removed).toEqual([]);
    fireEvent.click(
      within(
        await screen.findByRole("alertdialog", { name: labels.removeProvider }),
      ).getByRole("button", { name: labels.removeProvider }),
    );
    await waitFor(() =>
      expect(screen.queryByText(MASKED_KEY) === null).toBe(true),
    );
    expect(removed.at(0)?.provider).toBe("openrouter");
    expect(removed).toHaveLength(1);
  });
  test("removing every provider before the save warns at the last one", async () => {
    const saved = (provider: "openrouter" | "anthropic") => ({
      ...createProviderCredentialDraft(provider),
      apiKeyMasked: MASKED_KEY,
      replacingKey: false,
    });
    mount({ initial: [saved("openrouter"), saved("anthropic")] });
    const askToRemoveFirst = async () => {
      fireEvent.click(
        screen.getAllByRole("button", { name: labels.removeProvider })[0] ??
          panic("Missing remove button"),
      );
      return await screen.findByRole("alertdialog");
    };
    const lastWarning = labels.removeLastProviderConfirm.slice(
      labels.removeLastProviderConfirm.indexOf("?") + 2,
    );
    const first = await askToRemoveFirst();
    expect(first.textContent).not.toContain(lastWarning);
    fireEvent.click(
      within(first).getByRole("button", { name: labels.removeProvider }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
    expect((await askToRemoveFirst()).textContent).toContain(lastWarning);
  });
  test("cancelling a key replacement brings the saved key back", () => {
    const initial = [
      {
        ...createProviderCredentialDraft("anthropic"),
        apiKeyMasked: "sk-ant-usr-****1234",
        anthropicWorkspaceId: "wrkspc_old",
        replacingKey: false,
      },
    ];
    const { changes } = mount({ initial });
    fireEvent.click(screen.getByRole("button", { name: labels.replaceKey }));
    enterKey("sk-ant-usr-recordedfixture1234567890");
    fireEvent.change(screen.getByLabelText(labels.anthropicWorkspaceId), {
      target: { value: "wrkspc_new" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );
    expect(changes.at(-1)).toEqual(initial);
    expect(screen.getByText("sk-ant-usr-****1234")).toBeDefined();
    expect(screen.queryByText(messages.common.unsavedChanges)).toBeNull();
  });
  test("a provider that is not saved yet offers no key to go back to", () => {
    mount();
    enterKey();
    expect(
      screen.queryByRole("button", { name: messages.common.cancel }),
    ).toBeNull();
  });
  test("typing reports unsaved changes and clearing removes that status", () => {
    mount();
    expect(screen.queryByText(messages.common.unsavedChanges)).toBeNull();
    enterKey();
    expect(screen.getByText(messages.common.unsavedChanges)).toBeDefined();
    enterKey("");
    expect(screen.queryByText(messages.common.unsavedChanges)).toBeNull();
  });
  test("a saved workspace ID can be edited while keeping the stored key", () => {
    const { changes } = mount({
      initial: [
        {
          ...createProviderCredentialDraft("anthropic"),
          apiKeyMasked: "sk-ant-usr-****1234",
          anthropicWorkspaceId: "wrkspc_old",
          replacingKey: false,
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: labels.replaceKey }));
    fireEvent.change(screen.getByLabelText(labels.anthropicWorkspaceId), {
      target: { value: "wrkspc_new" },
    });
    expect(screen.getByText(messages.common.unsavedChanges)).toBeDefined();
    expect(changes.at(-1)?.at(0)?.apiKey).toBe("");
    expect(workspaceIdOf(changes.at(-1)?.at(0))).toBe("wrkspc_new");
  });
  test("canceling removal preserves the saved row", async () => {
    const { removed } = mount({
      initial: [
        {
          ...createProviderCredentialDraft("openrouter"),
          apiKeyMasked: MASKED_KEY,
          replacingKey: false,
        },
      ],
    });
    fireEvent.click(
      screen.getByRole("button", { name: labels.removeProvider }),
    );
    await screen.findByRole("alertdialog");
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );
    expect(removed).toEqual([]);
    expect(screen.getByText(MASKED_KEY)).toBeDefined();
  });
  test("parent setup error exposes the Anthropic workspace recovery field", () => {
    const { changes } = mount({
      initial: [createProviderCredentialDraft("anthropic")],
      refusals: [
        {
          provider: "anthropic",
          code: "ai_config_anthropic_workspace_required",
          message: null,
        },
      ],
    });
    fireEvent.change(screen.getByLabelText(labels.anthropicWorkspaceId), {
      target: { value: "wrkspc_fixture" },
    });
    expect(workspaceIdOf(changes.at(-1)?.at(0))).toBe("wrkspc_fixture");
  });
  test("user-scoped Anthropic keys expose the workspace field", () => {
    mount({ initial: [createProviderCredentialDraft("anthropic")] });
    expect(screen.queryByLabelText(labels.anthropicWorkspaceId)).toBeNull();
    enterKey("sk-ant-usr-recordedfixture1234567890");
    expect(screen.getByLabelText(labels.anthropicWorkspaceId)).toBeDefined();
  });
  test("an organization without keys shows no blank row, only how AI runs without one", () => {
    mount({ initial: [], keyNeed: "builtIn" });
    expect(screen.queryByLabelText(labels.apiKey)).toBeNull();
    expect(screen.queryByLabelText(labels.provider)).toBeNull();
    expect(screen.getByText(labels.fromStella)).toBeDefined();
    const own = screen.getByRole("button", { name: labels.ownProvider });
    expect(own.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(own);
    expect(own.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen
        .getAllByRole("button")
        .slice(2, 5)
        .map((button) => button.textContent),
    ).toEqual(["OpenAI", "Anthropic", "Google"]);
    expect(screen.getByText(messages.common.selected)).toBeDefined();
    expect(screen.queryByLabelText(labels.apiKey)).toBeNull();
  });
  test("an organization that needs a key says so", () => {
    mount({ initial: [], keyNeed: "keyRequired" });
    expect(screen.getByText(labels.keyNeed.keyRequired)).toBeDefined();
  });
  test.each([{ keyNeed: "reading" }, { keyNeed: "unknown" }] as const)(
    "nothing is claimed about the need for a key while it is $keyNeed",
    ({ keyNeed }) => {
      mount({ initial: [], keyNeed });
      expect(screen.queryByText(messages.common.selected)).toBeNull();
      for (const line of Object.values(labels.keyNeed)) {
        expect(screen.queryByText(line)).toBeNull();
      }
    },
  );
  test("each saved key names the modes it serves", () => {
    const saved = (provider: "openrouter" | "anthropic") => ({
      ...createProviderCredentialDraft(provider),
      apiKeyMasked: MASKED_KEY,
      replacingKey: false,
    });
    mount({
      initial: [saved("openrouter"), saved("anthropic")],
      keyNeed: "ownKeys",
      roleSelections: {
        chat: { provider: "openrouter", modelId: "chat-model" },
        fast: null,
        reasoning: null,
        pdf: { provider: "openrouter", modelId: "pdf-model" },
        browse: null,
      },
    });
    expect(
      screen.getByRole("button", { name: labels.ownProvider }),
    ).toBeDefined();
    expect(
      screen.getByText(
        labels.providerModes.replace("{modes}", () =>
          new Intl.ListFormat("en").format([
            labels.roles.chat,
            labels.roles.pdf,
          ]),
        ),
      ),
    ).toBeDefined();
    expect(screen.getByText(labels.providerModesNone)).toBeDefined();
  });
  test("a row being edited does not claim modes", () => {
    mount({
      roleSelections: {
        chat: { provider: "openrouter", modelId: "chat-model" },
        fast: null,
        reasoning: null,
        pdf: null,
        browse: null,
      },
    });
    expect(screen.queryByText(/Used for/u)).toBeNull();
  });
});

describe("Azure AI Foundry row", () => {
  const ENDPOINT = "https://fixture.openai.azure.com/openai";
  const GPT = { name: "contracts-gpt", family: "openai" } as const;
  const MINI = { name: "contracts-mini", family: "openai" } as const;
  const storedAzure = (
    overrides: Partial<Omit<AzureFoundryProviderDraft, "provider">> = {},
  ): AzureFoundryProviderDraft => ({
    provider: "azure_foundry",
    apiKey: "",
    apiKeyMasked: "abcd****wxyz",
    endpoint: ENDPOINT,
    savedEndpoint: ENDPOINT,
    deployments: [GPT],
    savedDeployments: "validated",
    region: "global",
    replacingKey: false,
    ...overrides,
  });
  const azureDraftOf = (draft: ProviderCredentialDraft | undefined) =>
    draft?.provider === "azure_foundry" ? draft : undefined;
  const chooseFamily = async (trigger: string, family: "OpenAI" | "Claude") => {
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: trigger }));
    });
    await act(async () => {
      const option = screen.getByRole("option", { name: family });
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
    });
  };
  const addDeployment = async (
    name: string,
    family: "OpenAI" | "Claude" = "OpenAI",
  ) => {
    fireEvent.change(screen.getByLabelText(labels.deploymentNamePlaceholder), {
      target: { value: name },
    });
    await chooseFamily(labels.azure.family, family);
    fireEvent.click(
      screen.getByRole("button", { name: labels.azure.addDeployment }),
    );
  };

  test("a configuration saved before validation asks for its deployments and validates them without a new key", async () => {
    const { changes } = mount({
      initial: [
        storedAzure({ deployments: [], savedDeployments: "needs-validation" }),
      ],
    });
    expect(screen.getByRole("status").textContent).toBe(
      labels.azure.needsValidation,
    );
    expect(screen.getByText(labels.azure.noDeployments)).toBeDefined();
    await addDeployment("  contracts-gpt  ");
    const next = azureDraftOf(changes.at(-1)?.at(0));
    expect(next?.deployments).toEqual([GPT]);
    expect(next?.apiKey).toBe("");
    expect(next?.replacingKey).toBe(false);
    expect(screen.getByText("contracts-gpt")).toBeDefined();
    expect(screen.getByText(messages.common.unsavedChanges)).toBeDefined();
  });

  test("a validated resource shows no notice and keeps its endpoint editable", () => {
    const { changes } = mount({ initial: [storedAzure()] });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(labels.azure.scope)).toBeDefined();
    fireEvent.change(screen.getByLabelText(labels.endpoint), {
      target: { value: "https://other.openai.azure.com/openai/v1" },
    });
    expect(azureDraftOf(changes.at(-1)?.at(0))?.endpoint).toBe(
      "https://other.openai.azure.com/openai/v1",
    );
  });

  test("another address asks for its own key, and the saved one returns with its address", () => {
    mount({ initial: [storedAzure()] });
    const moveTo = (value: string) =>
      fireEvent.change(screen.getByLabelText(labels.endpoint), {
        target: { value },
      });
    expect(screen.queryByLabelText(labels.apiKey)).toBeNull();
    moveTo("https://other.openai.azure.com/openai");
    expect(
      screen.getByLabelText(labels.apiKey).getAttribute("aria-invalid"),
    ).toBe("true");
    moveTo(ENDPOINT);
    expect(screen.queryByLabelText(labels.apiKey)).toBeNull();
    expect(screen.getByText("abcd****wxyz")).toBeDefined();
  });

  test("a saved key asked for anew can be kept after all", () => {
    const { changes } = mount({ initial: [storedAzure()] });
    fireEvent.click(screen.getByRole("button", { name: labels.replaceKey }));
    enterKey("half-typed");
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );
    expect(changes.at(-1)?.at(0)).toMatchObject({
      apiKey: "",
      replacingKey: false,
    });
    expect(screen.getByText("abcd****wxyz")).toBeDefined();
    expect(screen.queryByText(messages.common.unsavedChanges)).toBeNull();
  });

  test("a deployment name Azure would reject, or one already listed, is not added", async () => {
    const { changes } = mount({ initial: [storedAzure()] });
    await addDeployment("-leading");
    expect(screen.getByRole("alert").textContent).toBe(
      labels.azure.deploymentInvalid,
    );
    await addDeployment("contracts-gpt");
    expect(screen.getByRole("alert").textContent).toBe(
      "contracts-gpt is already listed.",
    );
    expect(changes).toEqual([]);
  });

  test("removing a deployment stages the shorter list", () => {
    const { changes } = mount({
      initial: [storedAzure({ deployments: [GPT, MINI] })],
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove contracts-mini",
      }),
    );
    expect(azureDraftOf(changes.at(-1)?.at(0))?.deployments).toEqual([GPT]);
  });

  test("a deployment is added with the model family the admin chooses, and its family can change", async () => {
    const { changes } = mount({ initial: [storedAzure()] });
    fireEvent.change(screen.getByLabelText(labels.deploymentNamePlaceholder), {
      target: { value: "contracts-claude" },
    });
    // No family is assumed from the name: nothing is added until one is chosen.
    fireEvent.click(
      screen.getByRole("button", { name: labels.azure.addDeployment }),
    );
    expect(changes).toEqual([]);
    await chooseFamily(labels.azure.family, "Claude");
    fireEvent.click(
      screen.getByRole("button", { name: labels.azure.addDeployment }),
    );
    expect(azureDraftOf(changes.at(-1)?.at(0))?.deployments).toEqual([
      GPT,
      { name: "contracts-claude", family: "anthropic" },
    ]);

    await chooseFamily(
      labels.azure.familyFor.replace("{deployment}", "contracts-gpt"),
      "Claude",
    );
    expect(azureDraftOf(changes.at(-1)?.at(0))?.deployments).toEqual([
      { name: "contracts-gpt", family: "anthropic" },
      { name: "contracts-claude", family: "anthropic" },
    ]);
  });

  test("a new Azure row offers its endpoint and deployment fields beside the key", () => {
    mount({ initial: [createProviderCredentialDraft("azure_foundry")] });
    expect(screen.getByLabelText(labels.apiKey)).toBeDefined();
    expect(screen.getByLabelText(labels.endpoint)).toBeDefined();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("OpenAI-compatible server row", () => {
  const ENDPOINT = "https://llm.internal.test/v1";
  const QWEN = {
    id: "qwen3:32b",
    toolCalling: "supported",
    replyStart: "reasoning",
    contextWindowTokens: 40_960,
  } as const;
  const LLAMA = {
    id: "meta-llama/Llama-3.1-8B-Instruct",
    toolCalling: "supported",
    replyStart: "answer",
    contextWindowTokens: 131_072,
  } as const;
  const oac = labels.openAICompatible;
  const storedServer = (
    overrides: Partial<Omit<OpenAICompatibleProviderDraft, "provider">> = {},
  ): OpenAICompatibleProviderDraft => ({
    provider: "openai_compatible",
    apiKey: "",
    endpoint: ENDPOINT,
    savedEndpoint: ENDPOINT,
    models: [QWEN],
    savedModels: "validated",
    region: "global",
    replacingKey: false,
    ...overrides,
  });
  const serverDraftOf = (draft: ProviderCredentialDraft | undefined) =>
    draft?.provider === "openai_compatible" ? draft : undefined;
  const addModel = (id: string) => {
    fireEvent.change(screen.getByLabelText(oac.modelIdPlaceholder), {
      target: { value: id },
    });
    fireEvent.click(screen.getByRole("button", { name: oac.addModel }));
  };

  test("a new server offers its address and models beside an optional key", () => {
    mount({ initial: [createProviderCredentialDraft("openai_compatible")] });
    expect(screen.getByLabelText(labels.apiKey)).toBeDefined();
    expect(screen.getByLabelText(labels.baseUrl)).toBeDefined();
    expect(screen.getByText(oac.keyOptional)).toBeDefined();
    expect(screen.getByText(oac.noModels)).toBeDefined();
    expect(screen.queryByRole("status")).toBeNull();
  });

  test("a model is added with the server's id, defaults to calling tools and waits for its context window", () => {
    const { changes } = mount({ initial: [storedServer()] });
    addModel("  meta-llama/Llama-3.1-8B-Instruct  ");
    expect(serverDraftOf(changes.at(-1)?.at(0))?.models).toEqual([
      QWEN,
      {
        id: LLAMA.id,
        toolCalling: "supported",
        replyStart: "answer",
        contextWindowTokens: null,
      },
    ]);
    expect(
      screen.getByText(
        oac.contextWindowInvalid
          .replace("{model}", () => LLAMA.id)
          .replace("{min}", "2,048")
          .replace("{max}", "10,000,000"),
      ),
    ).toBeDefined();
    expect(screen.getByText(messages.common.unsavedChanges)).toBeDefined();
  });

  test("a model id the server could not serve, or one already listed, is not added", () => {
    const { changes } = mount({ initial: [storedServer()] });
    addModel("with space");
    expect(screen.getByRole("alert").textContent).toBe(oac.modelInvalid);
    addModel(QWEN.id);
    expect(screen.getByRole("alert").textContent).toBe(
      oac.modelDuplicate.replace("{model}", () => QWEN.id),
    );
    expect(changes).toEqual([]);
  });

  test("a declared tool calling answer can change", async () => {
    const { changes } = mount({ initial: [storedServer()] });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("combobox", {
          name: oac.toolCallingFor.replace("{model}", () => QWEN.id),
        }),
      );
    });
    await act(async () => {
      const option = screen.getByRole("option", {
        name: oac.toolCalling.unsupported,
      });
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
    });
    expect(serverDraftOf(changes.at(-1)?.at(0))?.models).toEqual([
      { ...QWEN, toolCalling: "unsupported" },
    ]);
  });

  test("removing a model stages the shorter list", () => {
    const { changes } = mount({
      initial: [storedServer({ models: [QWEN, LLAMA] })],
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.common.removeNamed.replace("{name}", () => LLAMA.id),
      }),
    );
    expect(serverDraftOf(changes.at(-1)?.at(0))?.models).toEqual([QWEN]);
  });

  test("a server saved without a key is a saved provider: its provider is fixed and removal asks first", async () => {
    const { removed } = mount({ initial: [storedServer()] });
    expect(
      screen.getByRole("combobox", { name: labels.provider }),
    ).toHaveProperty("disabled", true);
    fireEvent.click(
      screen.getByRole("button", { name: labels.removeProvider }),
    );
    expect(removed).toEqual([]);
    expect(await screen.findByRole("alertdialog")).toBeDefined();
  });

  test("replacing a stored key with an empty field says the key is removed on save", () => {
    const { changes } = mount({
      initial: [storedServer({ apiKeyMasked: "sk-l****9f2c" })],
    });
    expect(screen.queryByText(oac.keyRemovedOnSave)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: labels.replaceKey }));
    expect(screen.getByText(oac.keyRemovedOnSave)).toBeDefined();
    expect(screen.getByText(messages.common.unsavedChanges)).toBeDefined();
    enterKey("sk-local-2");
    expect(screen.queryByText(oac.keyRemovedOnSave)).toBeNull();
    expect(serverDraftOf(changes.at(-1)?.at(0))?.apiKey).toBe("sk-local-2");
  });

  test("a server moved to a new address can be told to take no key", () => {
    const { changes } = mount({
      initial: [storedServer({ apiKeyMasked: "sk-l****9f2c" })],
    });
    const field = () => screen.getByLabelText(labels.apiKey);
    fireEvent.change(screen.getByLabelText(labels.baseUrl), {
      target: { value: "https://keyless.internal.test/v1" },
    });
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(oac.keyOptional)).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.remove }),
    );
    expect(field().getAttribute("aria-invalid")).not.toBe("true");
    expect(screen.getByText(oac.keyRemovedOnSave)).toBeDefined();
    const [draft] = changes.at(-1) ?? [];
    expect(draft && hasUsableProviderDrafts([draft])).toBe(true);
    expect(draft && serializeProviderDrafts([draft])).toMatchObject([
      { apiKey: null, endpoint: "https://keyless.internal.test/v1" },
    ]);
  });

  test("a server whose address is no longer allowed says so", () => {
    mount({ initial: [storedServer({ savedModels: "needs-validation" })] });
    expect(screen.getByRole("status").textContent).toBe(oac.needsValidation);
  });
});
