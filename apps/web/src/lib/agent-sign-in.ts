import type { ProviderId } from "@rigcode/contracts";
import { showToast } from "../store";
import { request } from "./connection";

/**
 * Opens Terminal on the computer Rig runs on and starts the agent's sign-in there. Goes through
 * the server (also from the phone or a browser), which also lets the next turn try again.
 */
export async function openSignIn(providerId: ProviderId): Promise<boolean> {
  try {
    await request({ type: "providers.runInTerminal", providerId, which: "signIn" });
    showToast("Opened Terminal. Finish signing in there, then try again.", "info");
    return true;
  } catch (err) {
    showToast((err as Error).message);
    return false;
  }
}
