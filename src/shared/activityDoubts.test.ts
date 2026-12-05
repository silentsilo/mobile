import { describe, expect, it } from "vitest";
import { doubtNotices } from "./activityDoubts";

describe("what the activity log cannot vouch for", () => {
  it("says nothing over a log every part of which is proven", () => {
    expect(doubtNotices(0, 0)).toEqual([]);
  });

  it("names parts left out and parts nothing proves", () => {
    const said = doubtNotices(2, 1);
    expect(said).toHaveLength(2);
    expect(said[0]).toContain("2 parts of the log");
    expect(said[1]).toContain("Nothing proves");
  });
});
