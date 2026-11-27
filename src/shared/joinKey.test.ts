import { describe, expect, it } from "vitest";
import { keyMayWait } from "./joinKey";

describe("keyMayWait", () => {
  it("lets the phone key wait whenever the silo has a password", () => {
    const withPassword = { vault_id: "v", key_labels: [], has_password: true };
    expect(keyMayWait(true, withPassword)).toBe(true);
    // Joined with the recovery code or a security key: the password still
    // opens it, so "Not now" is there, as Back already allowed.
    expect(keyMayWait(false, withPassword)).toBe(true);
  });

  it("insists on the key for a silo nothing else opens here", () => {
    expect(keyMayWait(false, { vault_id: "v", key_labels: [] })).toBe(false);
  });
});
