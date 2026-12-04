import { describe, expect, it } from "vitest";
import { dropBlankArguments } from "./agents-blank-arguments.ts";
import { callPaseoTool } from "./agents-paseo-tools.ts";

describe("callPaseoTool and create_workspace blank arguments", () => {
  it("strips null optional arguments and keeps trusted context ids authoritative", async () => {
    let sentBody: Record<string, unknown> | null = null;
    const result = await callPaseoTool(
      "create_workspace",
      { host: "Home", isolation: "local", path: "/repo", title: null, branchName: null, baseBranch: null, fromBotId: "spoofed", fromThreadId: "spoofed-thread" },
      {
        botId: "bot-real",
        threadId: "thread-real",
        client: {
          apiResponse: async (_path, init) => {
            sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            return { ok: true, status: 200, body: { text: "ok" } };
          },
        } as never,
      } as never,
    );
    expect(result).toEqual({ text: "ok" });
    expect(sentBody).toEqual({ host: "Home", isolation: "local", path: "/repo", fromBotId: "bot-real", fromThreadId: "thread-real" });
  });

  it("drops blank optional create_workspace fields before schema validation", () => {
    expect(dropBlankArguments("create_workspace", { host: "Home", isolation: "local", path: "/repo", title: "", branchName: "   ", baseBranch: "" }))
      .toEqual({ host: "Home", isolation: "local", path: "/repo" });
  });
});
