import { describe, expect, it, vi } from "vitest";
import type { Offered } from "../api";
import { sendEach } from "./importing";

const file = (uri: string): Offered => ({ uri, name: `${uri}.jpg`, size: 1, mimeType: "image/jpeg" });

describe("sendEach", () => {
  it("sends a file only once when a retry follows a failure part way", async () => {
    let waiting = [file("a"), file("b"), file("c")];
    let failB = true;
    const send = vi.fn(async (f: Offered) => {
      if (f.uri === "b" && failB) throw new Error("offline");
    });
    const drop = (f: Offered) => {
      waiting = waiting.filter((w) => w.uri !== f.uri);
    };
    await expect(sendEach(waiting, send, drop)).rejects.toThrow("offline");
    expect(waiting.map((f) => f.uri)).toEqual(["b", "c"]);
    failB = false;
    await sendEach(waiting, send, drop);
    expect(waiting).toEqual([]);
    expect(send.mock.calls.map(([f]) => f.uri)).toEqual(["a", "b", "b", "c"]);
  });
});
