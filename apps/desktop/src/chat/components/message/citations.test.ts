import { describe, expect, it } from "vitest";

import { passageRef } from "~/chat/tools/search-passages";
import type { AnlgUIMessage } from "~/chat/types";

import { citedRefs, linkCitations, passagesOf } from "./citations";

describe("citations", () => {
  it("gives each passage a short ref that stays the same", () => {
    const ref = passageRef("b30f8927:transcript:12");
    expect(ref).toMatch(/^P[0-9a-z]{4}$/);
    expect(passageRef("b30f8927:transcript:12")).toBe(ref);
    expect(passageRef("b30f8927:transcript:13")).not.toBe(ref);
  });

  it("turns [P…] markers into links and lists them once, in order", () => {
    const text = "She explained it twice. [Pab12][Pcd34] And again [Pab12].";
    expect(citedRefs(text)).toEqual(["Pab12", "Pcd34"]);
    expect(linkCitations(text)).toBe(
      "She explained it twice. [Pab12](#cite-Pab12)[Pcd34](#cite-Pcd34) And again [Pab12](#cite-Pab12).",
    );
    // Ordinary brackets stay as they are.
    expect(linkCitations("[see notes]")).toBe("[see notes]");
  });

  it("reads the passages a message's searches found", () => {
    const message = {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "tool-search_passages", state: "output-available", output: { passages: [{ ref: "Pab12" }] } },
        { type: "tool-search_passages", state: "input-available" },
        { type: "text", text: "x" },
      ],
    } as unknown as AnlgUIMessage;
    expect(passagesOf(message).map((passage) => passage.ref)).toEqual(["Pab12"]);
  });
});
