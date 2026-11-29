import { describe, expect, it } from "vitest";

import { oneLine, summaryText } from "./brief";

describe("summaryText", () => {
  it("reads editor JSON as lines", () => {
    const body = JSON.stringify({
      type: "doc",
      content: [
        { type: "heading", content: [{ type: "text", text: "Summary" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Practised ordering dumplings and noodles." }] }] },
          ],
        },
      ],
    });
    const text = summaryText(body);
    expect(text).toContain("Practised ordering dumplings and noodles.");
    expect(oneLine(text)).toBe("Practised ordering dumplings and noodles.");
  });

  it("keeps Markdown as it is", () => {
    expect(summaryText("# Decisions\n- Record in January")).toBe("# Decisions\n- Record in January");
  });
});
