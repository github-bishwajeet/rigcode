import type { ProviderId } from "@rigcode/contracts";
import { Card, CardContent } from "@/components/ui/card";
import { AddProject } from "./AddProject";
import { BetaBadge } from "./BetaBadge";
import { ProviderIcon } from "./ProviderIcon";

const AGENTS: ProviderId[] = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "cursor",
  "pi",
  "kiro",
  "fx",
  "grok",
  "muse",
  "agy",
];

export function Onboarding() {
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <div className="w-full max-w-md">
        <div className="mb-6 flex flex-col items-center text-center">
          <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" className="mb-5 size-14" />
          <h1 className="flex items-baseline justify-center gap-1.5 text-2xl font-semibold tracking-tight">
            Welcome to Rig <BetaBadge />
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Point Rig at a project folder. Your coding agent works inside it and runs edits and
            commands on its own. To approve each one first, pick Ask first in the mode menu under
            the message box, or make it the default in Settings, General, Approvals.
          </p>
          <div className="mt-4 flex items-center gap-3 opacity-80">
            {AGENTS.map((id) => (
              <ProviderIcon key={id} id={id} size={18} />
            ))}
          </div>
        </div>
        <Card>
          <CardContent>
            <AddProject autoFocus />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
