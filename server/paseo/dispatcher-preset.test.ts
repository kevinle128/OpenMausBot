import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePackageDocument } from "../../shared/package-format.ts";
import { DISPATCHER_LABEL } from "./dispatcher-wake.ts";

describe("Dispatcher preset file", () => {
  const read = () => parsePackageDocument(JSON.parse(readFileSync(new URL("../../docs/presets/paseo-dispatcher.json", import.meta.url), "utf8")), { trust: "file" });

  it("is a valid preset package that switches the Paseo tools on", () => {
    const preset = read().package.presets![0]!;
    expect(preset.skills).toEqual(["paseo-dispatch"]);
    expect(preset.bot.paseoTools).toBe(true);
  });

  it("tells the bot to use the Paseo tools with a host, and neither to add an MCP server nor to answer a permission nor to set the label", () => {
    const document = read();
    const skill = document.package.skills!.entries[0]!.instructions;
    for (const tool of ["list_hosts", "create_agent", "wait_for_agent", "send_agent_prompt", "get_agent_status", "get_agent_activity", "list_skills"]) expect(skill).toContain(tool);
    expect(skill).toContain("`host`");
    const text = [skill, document.package.presets![0]!.bot.soul, document.package.summary].join("\n");
    expect(text).not.toMatch(/respond_to_permission|MCP|docs\/paseo-dispatcher|list_threads|thread id/i);
    expect(text).not.toContain(DISPATCHER_LABEL);
  });
});
