// Where a new bot works when nothing names a place: the route takes the place newBotComputer gives (This computer on the
// desktop app), while a request, the New bot defaults, Approve for me, or a server without it keep their own.
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { WireBot } from "../../shared/wire.ts";
import { OwnedFile } from "../atomic.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { BOTS_FILE } from "../registry-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord } from "../store.ts";
import { createBotCreateRoutes, type BotCreateRouteDeps } from "./bots-create.ts";
import { PASS, type RouteContext } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function fixture(options: { newBotComputer?: BotCreateRouteDeps["newBotComputer"]; cfg?: Partial<AppConfig>; presetStore?: BotCreateRouteDeps["presetStore"] } = {}) {
  const store = new Store(() => sonnet);
  const asked: ModelSelection[] = [];
  const deps = {
    store,
    cfg: { ...options.cfg } as AppConfig,
    presetStore: options.presetStore ?? { resolve: () => null },
    orgInstallStatuses: () => new Map(),
    hostedWorkspace: false,
    hostedFullAccessRefusal: "",
    desktopManaged: true,
    maxWorkspaceBots: 100,
    paused: () => false,
    cloudOwnerKey: null,
    hostedModels: null,
    cloudRoutineAuthors: null,
    routines: () => null,
    storedAvatarExists: () => false,
    defaultSelection: async () => sonnet,
    checkedModelSelection: (raw: unknown) => ({ ok: true, selection: raw as ModelSelection }),
    cloudOwnerSession: () => false,
    wireBot: (record: BotRecord) => record as unknown as WireBot,
    ...(options.newBotComputer ? { newBotComputer: (selection: ModelSelection) => { asked.push(selection); return options.newBotComputer!(selection); } } : {}),
  } as unknown as BotCreateRouteDeps;
  const handler = createBotCreateRoutes(deps);
  const attempt = async (body: Record<string, unknown>, as: { auth?: RequestAuth; headers?: Record<string, string> } = {}) => {
    const sent: Array<{ status: number; body: any }> = [];
    const out = await handler({
      req: { headers: as.headers ?? {} } as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/bots"),
      path: "/api/bots",
      method: "POST",
      auth: as.auth ?? ({ kind: "loopback", scopes: ["admin"] } as RequestAuth),
      json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    expect(out).not.toBe(PASS);
    expect(sent).toHaveLength(1);
    return sent[0]!;
  };
  const create = async (body: Record<string, unknown>) => {
    const sent = await attempt(body);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return store.bot(sent.body.bot.id)!;
  };
  return { create, attempt, asked, store };
}

describe("where a new bot works", () => {
  it("is This computer on the desktop app when nothing names a place, asked for the bot's own model", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada" })).computer).toBe("local");
    const other: ModelSelection = { instanceId: "openai-compat", model: "fixture-model" };
    expect((await fx.create({ name: "Bea", modelSelection: other })).computer).toBe("local");
    expect(fx.asked).toEqual([sonnet, other]);
  });

  it("keeps the place a request or the New bot defaults name, Auto included", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { computer: "vm" } })).computer).toBe("vm");
    expect((await fx.create({ name: "Bea", useDefaults: false, settings: { computer: null } })).computer).toBeUndefined();
    const saved = fixture({ newBotComputer: () => "local", cfg: { newBotDefaults: { profile: { computer: "browser" }, memory: {}, skills: [], routines: [] } } as Partial<AppConfig> });
    expect((await saved.create({ name: "Cy" })).computer).toBe("browser");
  });

  it("stays Auto with Approve for me, and wherever newBotComputer names no place (a Cloud, a server, Linux)", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { approvalMode: "auto" } })).computer).toBeUndefined();
    expect((await fixture({ newBotComputer: () => undefined }).create({ name: "Bea" })).computer).toBeUndefined();
    expect((await fixture().create({ name: "Cy" })).computer).toBeUndefined();
  });
});

describe("a bot made from a preset that switches the Paseo tools on", () => {
  const dispatcher = {
    row: { id: "p1", source: "file", installId: "i1", packageId: "paseo-dispatcher", packageName: "Paseo Dispatcher", release: "1.0.0", key: "paseo-dispatcher", name: "Dispatcher", bot: {}, addedAt: 0 },
    preset: { key: "paseo-dispatcher", name: "Dispatcher", bot: { name: "Dispatcher", paseoTools: true } },
    skills: [],
    playbooks: [],
  };
  const presetStore = { resolve: (id: string) => (id === "p1" ? dispatcher : null) } as unknown as BotCreateRouteDeps["presetStore"];

  it("has the switch on when an admin creates it, and is off without the preset", async () => {
    const fx = fixture({ presetStore });
    expect((await fx.create({ name: "Dispatcher", preset: "p1" })).paseoTools).toBe(true);
    expect((await fx.create({ name: "Plain" })).paseoTools).toBeUndefined();
  });

  it("is never made for a paired device or a member without the admin scope, which cannot name a preset", async () => {
    const fx = fixture({ presetStore });
    const paired = await fx.attempt({ name: "Dispatcher", preset: "p1" }, { headers: { "x-openmausbot-companion": "1" } });
    const member = await fx.attempt({ name: "Dispatcher", preset: "p1" }, { auth: { kind: "session", via: "bearer", scopes: ["client"], session: { id: "s1", email: "m@example.com", label: "Desk" } } as unknown as RequestAuth });
    expect([paired.status, member.status]).toEqual([403, 403]);
    expect(fx.store.bots.some((bot) => bot.paseoTools === true)).toBe(false);
  });
});

describe("a new bot's MCP servers", () => {
  const names = (count: number) => Array.from({ length: count }, (_, i) => `server${i}`);

  it("keeps more than 20, up to as many as the install holds", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { mcpServers: names(30) } })).mcpServers).toHaveLength(30);
    await expect(fx.attempt({ name: "Bea", useDefaults: false, settings: { mcpServers: names(101) } })).rejects.toThrow("mcpServers is not valid");
  });
});

describe("saving a new bot", () => {
  const botsFileWrites = async (run: () => unknown) => {
    const write = vi.spyOn(OwnedFile.prototype, "write");
    try {
      await run();
      return write.mock.results.filter((result, call) => result.value === true && (write.mock.contexts[call] as OwnedFile).path === BOTS_FILE).length;
    } finally {
      write.mockRestore();
    }
  };

  it("writes bots.json once for the POST and not again for a PATCH that changes nothing", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    await fx.create({ name: "Warm" });
    let bot = await fx.create({ name: "Other" });
    expect(await botsFileWrites(async () => { bot = await fx.create({ name: "Ada", modelSelection: sonnet, requireAvailableModel: true, useDefaults: false }); })).toBe(1);
    expect(await botsFileWrites(() => fx.store.patchBot(bot.id, { name: bot.name, notifications: bot.notifications }))).toBe(0);
    expect(new Store(() => sonnet).bot(bot.id)!.tasks).toEqual(fx.store.bot(bot.id)!.tasks!.map(({ busy: _busy, activity: _activity, ...task }) => expect.objectContaining(task)));
  });


  it("writes bots.json once, with the request's settings already in it", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    await fx.create({ name: "Warm" });
    const write = vi.spyOn(OwnedFile.prototype, "write");
    try {
      const bot = await fx.create({ name: "Ada", useDefaults: false, settings: { soul: "Be brief.", approvalMode: "auto", browser: false } });
      const written = write.mock.results.flatMap((result, call) => result.value === true && (write.mock.contexts[call] as OwnedFile).path === BOTS_FILE ? [write.mock.calls[call]![0]] : []);
      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)[0]).toMatchObject({ id: bot.id, name: "Ada", soul: "Be brief.", autoApprove: true, browser: false });
    } finally {
      write.mockRestore();
    }
  });
});

describe("a new bot's finish", () => {
  it("is Matte when neither the request nor the New bot defaults name one", async () => {
    expect((await fixture().create({ name: "Ada" })).mascotMaterial).toBe("matte");
  });

  it("keeps the finish a request or the New bot defaults name, Flat included", async () => {
    const fx = fixture();
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { mascotMaterial: "fluffy" } })).mascotMaterial).toBe("fluffy");
    expect((await fx.create({ name: "Bea", useDefaults: false, settings: { mascotMaterial: null } })).mascotMaterial ?? null).toBeNull();
    const flatTemplate = fixture({ cfg: { newBotDefaults: { profile: { mascotMaterial: null }, memory: {}, skills: [], routines: [] } } });
    expect((await flatTemplate.create({ name: "Cy" })).mascotMaterial ?? null).toBeNull();
  });
});
