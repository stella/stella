import type { ReactNode } from "react";

import { ButtonFace, InputFace } from "@stll/ui/control-face";
import { Label } from "@stll/ui/label";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";

import {
  SIGN_IN_CREDENTIAL_INPUT_SIZE,
  SignInHeading,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

export const AGENT_CLAIM_CODE_ID = "agent-claim-code-input";

/** The step that approves an agent's code: what it will get, then the code. */
export const AgentClaimStep = ({
  code,
  permissions,
  submit,
}: {
  code: ReactNode;
  permissions: ReactNode;
  submit: ReactNode;
}) => (
  <SignInStepShell
    heading={
      <SignInHeading
        line={<PendingText barClassName="w-72" id="agentClaim.description" />}
        lineState="visible-reserved"
        title={<PendingText barClassName="w-36" id="agentClaim.title" />}
      />
    }
  >
    <List>{permissions}</List>
    <div className="mt-3 flex flex-col gap-2">
      <Label htmlFor={AGENT_CLAIM_CODE_ID}>
        <PendingText barClassName="w-52 max-w-full" id="agentClaim.codeLabel" />
      </Label>
      {code}
    </div>
    {submit}
  </SignInStepShell>
);

export const AgentClaimPending = framePendingView(() => (
  <AgentClaimStep
    code={
      <InputFace size={SIGN_IN_CREDENTIAL_INPUT_SIZE}>
        <PendingText barClassName="w-20" id="agentClaim.codePlaceholder" />
      </InputFace>
    }
    permissions={
      <>
        <ListItemSkeleton index={0} media />
        <ListItemSkeleton index={1} media />
      </>
    }
    submit={
      <ButtonFace className="w-full" size="lg" variant="default">
        <PendingText barClassName="w-16" id="agentClaim.approve" />
      </ButtonFace>
    }
  />
));
