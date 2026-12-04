// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PASEO_HOSTS_REFRESH_MS, PASEO_HOSTS_RELOAD_TIMEOUT_MS, type PaseoHost } from "@/lib/paseo-hosts";

const apiMock = vi.fn();

vi.mock("@/state/store", () => ({
  api: (...args: unknown[]) => apiMock(...args),
}));

import { PaseoHostCards } from "./PaseoHostCards";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  apiMock.mockReset();
});

type Props = Parameters<typeof PaseoHostCards>[0];

async function renderCards(props: Partial<Props> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(PaseoHostCards, { filter: "all", category: null, search: "", ...props })); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

const MACBOOK: PaseoHost = {
  id: "h1", label: "MacBook", connection: "ssh://dale@macbook.local?daemonPort=6767", enabled: true,
  serverId: "srv-1", passwordSaved: true, status: "connected", lastError: null,
};
const MINI: PaseoHost = {
  id: "h2", label: "Mac mini", connection: "127.0.0.1:6767", enabled: true,
  serverId: "srv-2", passwordSaved: true, status: "connected", lastError: null,
};

const setVal = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const byText = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
const field = (scope: ParentNode, name: string) => scope.querySelector<HTMLInputElement>(`input[name='${name}']`)!;
const row = (el: ParentNode, id: string) => el.querySelector<HTMLElement>(`[data-paseo-host='${id}']`)!;
const click = async (button: HTMLElement | undefined) => { await act(async () => { button!.click(); }); await act(async () => { await Promise.resolve(); }); };
const type = async (input: HTMLInputElement, value: string) => { await act(async () => { setVal(input, value); }); };
const bodyOf = (call: unknown[]) => JSON.parse(((call[1] as { body?: string }).body ?? "null") as string) as Record<string, unknown>;

describe("Paseo hosts in Apps → Developer tools", () => {
  it("shows the Paseo tile with every host to an admin, and nothing to a session the server refuses", async () => {
    apiMock.mockResolvedValue({ hosts: [MACBOOK, MINI] });
    const onCount = vi.fn();
    const el = await renderCards({ category: "Developer tools", onCount });
    expect(apiMock).toHaveBeenCalledWith("/api/paseo/hosts");
    expect(el.querySelector("[data-event-source-tile='paseo']")).not.toBeNull();
    expect(el.textContent).toContain("Paseo daemons OpenMausBot works with · 2 host");
    expect(row(el, "h1").textContent).toContain("MacBook");
    expect(row(el, "h1").textContent).toContain("ssh://dale@macbook.local?daemonPort=6767");
    expect(row(el, "h1").textContent).toContain("Password saved: yes");
    expect(onCount).toHaveBeenLastCalledWith(1, 1);
    expect(el.querySelector("[data-event-source-tile='paseo']")!.className).toContain("@xl:col-span-2");

    act(() => { root!.unmount(); });
    el.remove();
    apiMock.mockReset();
    apiMock.mockRejectedValue(Object.assign(new Error("Paseo hosts need the admin scope"), { status: 403 }));
    const refused = vi.fn();
    const none = await renderCards({ category: "Developer tools", onCount: refused });
    expect(none.querySelector("[data-event-source-tile]")).toBeNull();
    expect(none.textContent).toBe("");
    expect(refused).toHaveBeenLastCalledWith(0, 0);
  });

  it("is found by searching 'paseo', hidden outside Developer tools, and hidden from the MCP filter", async () => {
    apiMock.mockResolvedValue({ hosts: [MACBOOK] });
    const el = await renderCards({ search: "paseo" });
    expect(el.querySelector("[data-event-source-tile='paseo']")).not.toBeNull();
    await act(async () => { root!.render(createElement(PaseoHostCards, { filter: "all", category: null, search: "gitlab" })); });
    expect(el.querySelector("[data-event-source-tile]")).toBeNull();
    await act(async () => { root!.render(createElement(PaseoHostCards, { filter: "all", category: "Social", search: "" })); });
    expect(el.querySelector("[data-event-source-tile]")).toBeNull();
    await act(async () => { root!.render(createElement(PaseoHostCards, { filter: "mcp", category: null, search: "" })); });
    expect(el.querySelector("[data-event-source-tile]")).toBeNull();
  });

  it("lists every status with its fixed code, and the password flag as text only", async () => {
    apiMock.mockResolvedValue({
      hosts: [
        MACBOOK,
        { ...MINI, status: "connecting", lastError: null },
        { ...MINI, id: "h3", label: "VPS", status: "error", lastError: "incorrect_password" },
        { ...MINI, id: "h4", label: "Laptop", status: "connecting", lastError: "unreachable", passwordSaved: false },
        { ...MINI, id: "h5", label: "Mini 2", enabled: false, status: "disabled" },
      ],
    });
    const el = await renderCards();
    expect(row(el, "h1").textContent).toContain("Connected");
    expect(row(el, "h2").textContent).toContain("Connecting…");
    expect(row(el, "h3").textContent).toContain("Error");
    expect(row(el, "h3").querySelector("[data-error-code='incorrect_password']")!.textContent).toBe("incorrect_password");
    expect(row(el, "h4").textContent).toContain("Retrying");
    expect(row(el, "h4").querySelector("[data-error-code='unreachable']")).not.toBeNull();
    expect(row(el, "h4").textContent).toContain("Password saved: no");
    expect(row(el, "h5").textContent).toContain("Off");
    expect(row(el, "h5").querySelector("[role='switch']")!.getAttribute("aria-checked")).toBe("false");
  });

  it("shows the server's 400 under the form when a password is refused, and leaves the list alone", async () => {
    apiMock
      .mockResolvedValueOnce({ hosts: [MACBOOK] })
      .mockRejectedValueOnce(Object.assign(new Error("The daemon refused the connection: incorrect_password"), { status: 400 }));
    const el = await renderCards();
    await click(byText(el, "Add host"));
    await type(field(el, "label"), "VPS");
    await type(field(el, "connection"), "10.0.0.8:6767");
    await type(field(el, "password"), "wrong-secret");
    await click(byText(el, "Connect"));

    expect(apiMock).toHaveBeenNthCalledWith(2, "/api/paseo/hosts", { method: "POST", body: JSON.stringify({ label: "VPS", connection: "10.0.0.8:6767", password: "wrong-secret" }) });
    expect(el.querySelector("[role='alert']")!.textContent).toBe("The daemon refused the connection: incorrect_password");
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(el.querySelectorAll("[data-paseo-host]").length).toBe(1);
    expect(field(el, "label").value).toBe("VPS");
  });

  it("shows the server's 409 when the same daemon is added twice", async () => {
    apiMock
      .mockResolvedValueOnce({ hosts: [MACBOOK] })
      .mockRejectedValueOnce(Object.assign(new Error("Another saved host already uses this daemon"), { status: 409 }));
    const el = await renderCards();
    await click(byText(el, "Add host"));
    await type(field(el, "label"), "Copy");
    await type(field(el, "connection"), "127.0.0.1:6767");
    await click(byText(el, "Connect"));
    expect(el.querySelector("[role='alert']")!.textContent).toBe("Another saved host already uses this daemon");
    expect(bodyOf(apiMock.mock.calls[1]!)).toEqual({ label: "Copy", connection: "127.0.0.1:6767" });
  });

  it("shows a testing state while the daemon is tried, and sends the SSH form as one ssh:// connection", async () => {
    let finish!: (value: unknown) => void;
    apiMock
      .mockResolvedValueOnce({ hosts: [] })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ hosts: [MACBOOK] });
    const el = await renderCards();
    await click(byText(el, "Add host"));
    await click(byText(el, "SSH"));
    await type(field(el, "label"), "MacBook");
    await type(field(el, "sshTarget"), "dale@macbook.local");
    await type(field(el, "sshPort"), "2222");
    await type(field(el, "daemonPort"), "6767");
    await type(field(el, "password"), "s3cret-pass");
    await click(byText(el, "Connect"));

    expect(bodyOf(apiMock.mock.calls[1]!)).toEqual({ label: "MacBook", connection: "ssh://dale@macbook.local:2222?daemonPort=6767", password: "s3cret-pass" });
    expect(el.querySelector("[data-paseo-form] button[disabled] .animate-spin")).not.toBeNull();
    expect(byText(el, "Cancel")).toBeDefined();

    await act(async () => { finish({ ...MACBOOK }); });
    await act(async () => { await Promise.resolve(); });
    expect(el.querySelector("[data-paseo-form]")).toBeNull();
    expect(row(el, "h1")).not.toBeNull();
  });

  it("never renders the password, before or after saving: only that one is saved", async () => {
    apiMock
      .mockResolvedValueOnce({ hosts: [] })
      .mockResolvedValueOnce({ ...MACBOOK, connection: "127.0.0.1:6767" })
      .mockResolvedValueOnce({ hosts: [{ ...MACBOOK, connection: "127.0.0.1:6767" }] });
    const el = await renderCards();
    await click(byText(el, "Add host"));
    await type(field(el, "label"), "MacBook");
    await type(field(el, "connection"), "127.0.0.1:6767");
    await type(field(el, "password"), "s3cret-pass");
    await click(byText(el, "Connect"));

    expect(el.innerHTML).not.toContain("s3cret-pass");
    expect([...el.querySelectorAll("input")].some((input) => input.value === "s3cret-pass")).toBe(false);
    expect(row(el, "h1").textContent).toContain("Password saved: yes");

    await click(byText(row(el, "h1"), "Edit"));
    expect(field(el, "password").value).toBe("");
    expect(field(el, "password").placeholder).toBe("Saved · leave blank to keep it");
  });

  it("edits a host without a password field when the password is left empty, and sends one when typed", async () => {
    apiMock
      .mockResolvedValueOnce({ hosts: [MACBOOK, MINI] })
      .mockResolvedValueOnce({ ...MINI, label: "Mini" })
      .mockResolvedValueOnce({ hosts: [MACBOOK, { ...MINI, label: "Mini" }] })
      .mockResolvedValueOnce({ ...MINI, label: "Mini" })
      .mockResolvedValueOnce({ hosts: [MACBOOK, { ...MINI, label: "Mini" }] });
    const el = await renderCards();
    await click(byText(row(el, "h2"), "Edit"));
    expect(field(el, "label").value).toBe("Mac mini");
    expect(field(el, "connection").value).toBe("127.0.0.1:6767");
    expect(el.textContent).toContain("Leave the password empty to keep the saved one. Changing the address clears the saved password unless you enter a new one.");
    await type(field(el, "label"), "Mini");
    await click(byText(el, "Save"));
    expect(apiMock).toHaveBeenNthCalledWith(2, "/api/paseo/hosts/h2", { method: "PUT", body: JSON.stringify({ label: "Mini", connection: "127.0.0.1:6767" }) });
    expect("password" in bodyOf(apiMock.mock.calls[1]!)).toBe(false);
    expect(el.querySelector("[data-paseo-form='edit']")).toBeNull();

    await click(byText(row(el, "h2"), "Edit"));
    await type(field(el, "password"), "new-pass");
    await click(byText(el, "Save"));
    expect(bodyOf(apiMock.mock.calls[3]!)).toEqual({ label: "Mini", connection: "127.0.0.1:6767", password: "new-pass" });
  });

  it("asks before it removes a host, then sends DELETE", async () => {
    apiMock
      .mockResolvedValueOnce({ hosts: [MACBOOK, MINI] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ hosts: [MINI] });
    const el = await renderCards();
    await click(byText(row(el, "h1"), "Remove"));
    expect(apiMock).toHaveBeenCalledTimes(1);
    const dialog = document.body.querySelector<HTMLElement>("[role='alertdialog']")!;
    expect(dialog.textContent).toContain("MacBook");

    await click(byText(dialog, "Cancel"));
    expect(document.body.querySelector("[role='alertdialog']")).toBeNull();
    expect(apiMock).toHaveBeenCalledTimes(1);

    await click(byText(row(el, "h1"), "Remove"));
    await click(byText(document.body.querySelector<HTMLElement>("[role='alertdialog']")!, "Remove"));
    expect(apiMock).toHaveBeenNthCalledWith(2, "/api/paseo/hosts/h1", { method: "DELETE" });
    expect(el.querySelector("[data-paseo-host='h1']")).toBeNull();
    expect(el.querySelector("[data-paseo-host='h2']")).not.toBeNull();
  });

  it("turns a host off and on with its switch", async () => {
    apiMock
      .mockResolvedValueOnce({ hosts: [MACBOOK] })
      .mockResolvedValueOnce({ ...MACBOOK, enabled: false, status: "disabled" })
      .mockResolvedValueOnce({ hosts: [{ ...MACBOOK, enabled: false, status: "disabled" }] });
    const el = await renderCards();
    const toggle = row(el, "h1").querySelector<HTMLElement>("[role='switch']")!;
    expect(toggle.getAttribute("aria-label")).toBe("Enable host MacBook");
    await click(toggle);
    expect(apiMock).toHaveBeenNthCalledWith(2, "/api/paseo/hosts/h1", { method: "PUT", body: JSON.stringify({ enabled: false }) });
    expect(row(el, "h1").textContent).toContain("Off");
  });

  it("keeps at most one timed reload waiting while the page is hidden and sends none after the tile closes", async () => {
    vi.useFakeTimers();
    const { pageShown } = await import("@/lib/cloud-power");
    let waiting = 0;
    let mostWaiting = 0;
    let sent = 0;
    const visibility = (state: "hidden" | "visible") => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    try {
      apiMock.mockImplementation(async (_path: string, init?: { background?: boolean; signal?: AbortSignal }) => {
        if (init?.background) {
          waiting += 1;
          mostWaiting = Math.max(mostWaiting, waiting);
          try { await pageShown(init.signal); } finally { waiting -= 1; }
          sent += 1;
        }
        return { hosts: [MACBOOK] };
      });
      await renderCards();
      visibility("hidden");
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS * 5); });
      expect(mostWaiting).toBe(1);
      await act(async () => { root!.unmount(); });
      root = null;
      visibility("visible");
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS * 2); });
      expect(sent).toBe(0);
    } finally {
      visibility("visible");
      vi.useRealTimers();
    }
  });

  it("leaves the host list as it is when a timed reload is aborted and its late answer is empty", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      apiMock.mockResolvedValueOnce({ hosts: [MACBOOK] });
      apiMock.mockImplementationOnce(async () => { await gate; return {}; });
      const el = await renderCards();
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS + PASEO_HOSTS_RELOAD_TIMEOUT_MS); });
      expect((apiMock.mock.calls[1]![1] as { signal: AbortSignal }).signal.aborted).toBe(true);
      await act(async () => { release(); await Promise.resolve(); });
      expect(row(el, "h1")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a timed reload that never settles after the bound, so the next tick reloads", async () => {
    vi.useFakeTimers();
    try {
      apiMock.mockResolvedValueOnce({ hosts: [MACBOOK] });
      apiMock.mockImplementation((_path: string, init?: { signal?: AbortSignal }) => new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }));
      const el = await renderCards();
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS); });
      expect(apiMock).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_RELOAD_TIMEOUT_MS); });
      expect((apiMock.mock.calls[1]![1] as { signal: AbortSignal }).signal.aborted).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS - PASEO_HOSTS_RELOAD_TIMEOUT_MS); });
      expect(apiMock).toHaveBeenCalledTimes(3);
      expect(row(el, "h1")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reloads the hosts every 30 seconds while the tile is open and stops when it closes", async () => {
    vi.useFakeTimers();
    try {
      apiMock.mockResolvedValueOnce({ hosts: [MACBOOK] }).mockResolvedValueOnce({ hosts: [{ ...MACBOOK, status: "error", lastError: "unreachable" }] });
      const el = await renderCards();
      expect(row(el, "h1").textContent).not.toContain("unreachable");
      expect(PASEO_HOSTS_REFRESH_MS).toBe(30_000);
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS); });
      expect(apiMock).toHaveBeenCalledTimes(2);
      expect(apiMock).toHaveBeenNthCalledWith(1, "/api/paseo/hosts");
      expect(apiMock).toHaveBeenNthCalledWith(2, "/api/paseo/hosts", expect.objectContaining({ background: true }));
      expect(row(el, "h1").textContent).toContain("unreachable");
      await act(async () => { root!.unmount(); });
      root = null;
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS * 2); });
      expect(apiMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not discard a foreground refresh when a concurrent background poll fails", async () => {
    vi.useFakeTimers();
    try {
      let resolveForeground!: (value: { hosts: PaseoHost[] }) => void;
      apiMock
        .mockImplementationOnce(() => new Promise((resolve) => { resolveForeground = resolve; }))
        .mockRejectedValueOnce(new Error("503 My Cloud is asleep"));
      const el = await renderCards();
      await act(async () => { await vi.advanceTimersByTimeAsync(PASEO_HOSTS_REFRESH_MS); });
      await act(async () => {
        resolveForeground({ hosts: [MACBOOK] });
        await Promise.resolve();
      });
      expect(row(el, "h1")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the blank password label when editing a host with no saved password", async () => {
    apiMock.mockResolvedValueOnce({ hosts: [{ ...MACBOOK, passwordSaved: false }] });
    const el = await renderCards();
    await act(async () => {
      (el.querySelector('button[aria-label="Edit MacBook"]') as HTMLButtonElement).click();
    });
    const passwordInput = el.querySelector('input[name="password"]') as HTMLInputElement;
    expect(passwordInput.placeholder).not.toContain("Saved");
  });
});
