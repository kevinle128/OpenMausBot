// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ForgeApp } from "@/lib/forge-apps";

const apiMock = vi.fn();
const openExternalMock = vi.fn();

vi.mock("@/state/store", () => ({
  api: (...args: unknown[]) => apiMock(...args),
}));
vi.mock("@/lib/app-links", () => ({
  openExternalLink: (...args: unknown[]) => openExternalMock(...args),
}));

import { EventConnectorCards } from "./EventConnectorCards";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  host?.remove();
  host = null;
  apiMock.mockReset();
  openExternalMock.mockReset();
});

async function renderCards(props: Parameters<typeof EventConnectorCards>[0]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(EventConnectorCards, props)); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

const GH: ForgeApp = {
  id: "github", title: "GitHub Event", description: "Pull requests, repositories, and automated workflows.",
  baseUrl: "https://api.github.com", connected: false, login: null,
};
const GL: ForgeApp = {
  id: "gitlab", title: "GitLab Event", description: "Self-hosted GitLab projects, merge requests, and CI events.",
  baseUrl: "", connected: false, login: null,
};

describe("Unified Forge App cards (GitHub Event & self-hosted GitLab Event)", () => {
  it("renders GitHub Event / GitLab Event with shared ServiceIcon, shows in Developer tools, and filters by Connected and search", async () => {
    apiMock.mockResolvedValue({ apps: [{ ...GH, connected: true, login: "kevinle128" }, GL] });

    const onCount = vi.fn();
    const el = await renderCards({
      filter: "all",
      category: "Developer tools",
      search: "",
      cards: [{ slug: "github", logo: "https://logos.example/github.svg" }],
      onCount,
    });
    expect(el.querySelectorAll("[data-event-source-tile]").length).toBe(2);
    expect(onCount).toHaveBeenLastCalledWith(1, 2);
    expect(el.textContent).toContain("GitHub Event");
    expect(el.textContent).toContain("GitLab Event");
    expect(el.textContent).toContain("@kevinle128");
    expect(el.textContent).toContain("Required PAT scopes");
    const imgs = [...el.querySelectorAll<HTMLImageElement>("img")].map((img) => img.src);
    expect(imgs).toContain("https://logos.example/github.svg");
    expect(imgs.some((src) => src.includes("domain=gitlab.com"))).toBe(true);
    expect(el.querySelector<HTMLInputElement>("input[type='url']")!.value).toBe("");

    await act(async () => { root!.render(createElement(EventConnectorCards, { filter: "all", category: "Social", search: "", onCount })); });
    expect(el.querySelectorAll("[data-event-source-tile]").length).toBe(0);

    await act(async () => { root!.render(createElement(EventConnectorCards, { filter: "connected", category: null, search: "", onCount })); });
    expect(el.querySelectorAll("[data-event-source-tile]").length).toBe(1);
    expect(el.querySelector("[data-event-source-tile='github']")).not.toBeNull();

    await act(async () => { root!.render(createElement(EventConnectorCards, { filter: "all", category: null, search: "gitlab", onCount })); });
    expect(el.querySelectorAll("[data-event-source-tile]").length).toBe(1);
    expect(el.querySelector("[data-event-source-tile='gitlab']")).not.toBeNull();
  });

  it("connects GitLab with server URL + PAT and disconnects via DELETE", async () => {
    apiMock
      .mockResolvedValueOnce({ apps: [GL] })
      .mockResolvedValueOnce({ ...GL, connected: true, login: "kevin.le", baseUrl: "https://git.example.com" })
      .mockResolvedValueOnce({ ...GL, connected: false, login: null });

    const el = await renderCards({ filter: "all", category: null, search: "" });
    const urlInput = el.querySelector<HTMLInputElement>("input[type='url']")!;
    const tokenInput = el.querySelector<HTMLInputElement>("input[type='password']")!;
    const setVal = (input: HTMLInputElement, val: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, val);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setVal(urlInput, "https://git.example.com");
      setVal(tokenInput, "glpat-secret-123");
    });

    const connectBtn = el.querySelector<HTMLButtonElement>("button[aria-label*='Connect']")!;
    expect(connectBtn.disabled).toBe(false);
    await act(async () => { connectBtn.click(); });

    expect(apiMock).toHaveBeenCalledWith("/api/apps/forge/gitlab", {
      method: "PUT",
      body: JSON.stringify({ token: "glpat-secret-123", baseUrl: "https://git.example.com" }),
    });
    expect(el.querySelector("input[type='password']")).toBeNull();

    const disconnectBtn = el.querySelector<HTMLButtonElement>("button[aria-label*='Disconnect']")!;
    await act(async () => { disconnectBtn.click(); });
    expect(apiMock).toHaveBeenCalledWith("/api/apps/forge/gitlab", { method: "DELETE" });
  });

  it("matches Developer Tools in any case and handles catalog-style plural/noise-word queries", async () => {
    apiMock.mockResolvedValue({ apps: [GH, GL] });

    const el = await renderCards({ filter: "all", category: "Developer Tools", search: "" });
    expect(el.querySelectorAll("[data-event-source-tile]").length).toBe(2);

    for (const search of ["connect github", "github app", "pull requests", "merge requests"]) {
      await act(async () => { root!.render(createElement(EventConnectorCards, { filter: "all", category: null, search })); });
      expect(el.querySelectorAll("[data-event-source-tile]").length).toBeGreaterThan(0);
    }
  });

  it("keeps the pasted PAT when saving fails and sanitizes the GitLab token link", async () => {
    apiMock
      .mockResolvedValueOnce({ apps: [GL] })
      .mockRejectedValueOnce(new Error("GitLab rejected this Personal Access Token"));

    const el = await renderCards({ filter: "all", category: null, search: "" });
    const urlInput = el.querySelector<HTMLInputElement>("input[type='url']")!;
    const tokenInput = el.querySelector<HTMLInputElement>("input[type='password']")!;
    const setVal = (input: HTMLInputElement, val: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, val);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setVal(urlInput, "javascript:alert(1)");
      setVal(tokenInput, "glpat-keep-me");
    });

    const getKeyBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Get a GitLab key"))!;
    expect(getKeyBtn.disabled).toBe(true);
    await act(async () => { getKeyBtn.click(); });
    expect(openExternalMock).not.toHaveBeenCalled();

    await act(async () => { setVal(urlInput, "gitlab.example.com"); });
    expect(getKeyBtn.disabled).toBe(false);
    await act(async () => { getKeyBtn.click(); });
    expect(openExternalMock).toHaveBeenCalledWith("https://gitlab.example.com/-/user_settings/personal_access_tokens");

    const connectBtn = el.querySelector<HTMLButtonElement>("button[aria-label*='Connect']")!;
    await act(async () => { connectBtn.click(); });
    await act(async () => { await Promise.resolve(); });

    expect(el.querySelector("[role='alert']")?.textContent).toContain("GitLab rejected");
    expect(el.querySelector<HTMLInputElement>("input[type='password']")!.value).toBe("glpat-keep-me");
  });
});
