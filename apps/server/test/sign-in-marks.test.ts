import { describe, expect, it } from "vitest";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";

describe("signed-out marks", () => {
  it("offers sign-in once a turn says the agent isn't signed in, until it's cleared", async () => {
    // Detection can't see Antigravity's keyring login, so it reports the agent ready.
    const registry = new ProviderRegistry({ agy: fakeProvider }, []);
    await registry.refresh();
    expect(registry.status("agy")).toMatchObject({ ready: true, signIn: "agy" });

    expect(registry.markSignedOut("agy")).toBe(true);
    expect(registry.status("agy")).toMatchObject({
      ready: false,
      signedIn: false,
      fix: "agy",
    });
    expect(registry.list()[0]).toMatchObject({ ready: false, signedIn: false });

    // A fresh detection still says ready; the mark holds until something clears it.
    await registry.refresh();
    expect(registry.status("agy")?.ready).toBe(false);

    expect(registry.clearSignedOut("agy")).toBe(true);
    expect(registry.status("agy")).toMatchObject({ ready: true });
    expect(registry.clearSignedOut("agy")).toBe(false);
  });
});
