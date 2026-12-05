import { describe, expect, it, vi } from "vitest";

import { buildSlackRecap, listSlackChannels } from "./slack-delivery";

describe("Slack recap delivery", () => {
  it("parses Slack channels and preserves private-channel state", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      Response.json({
        channels: [
          { id: "C1", name: "general", is_private: false },
          { id: "G1", name: "leadership", is_private: true },
        ],
      }),
    );

    await expect(
      listSlackChannels({
        apiBaseUrl: "https://api.anarlog.so",
        accessToken: "token",
        fetcher,
      }),
    ).resolves.toEqual([
      { id: "C1", name: "general", isPrivate: false },
      { id: "G1", name: "leadership", isPrivate: true },
    ]);
  });

  it("keeps Slack messages within the API limit", () => {
    const recap = buildSlackRecap({
      senderName: "Owner",
      noteTitle: "Planning",
      noteBody: "x".repeat(50_000),
    });

    expect(recap.length).toBeLessThanOrEqual(40_000);
    expect(recap).toContain("Sent by Owner via Anarlog");
  });
});
