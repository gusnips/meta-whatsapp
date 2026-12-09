import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Just enough of a browser for the launcher: one script tag, window messages and Meta's SDK. */
function fakeBrowser() {
  const listeners = new Set<(event: { data: unknown; origin: string }) => void>();
  const scripts: Array<{ src?: string; onerror?: () => void; remove: () => void }> = [];
  const win: { FB?: unknown; fbAsyncInit?: () => void } & Record<string, unknown> = {
    addEventListener: (_type: string, fn: (event: { data: unknown; origin: string }) => void) =>
      listeners.add(fn),
    removeEventListener: (_type: string, fn: (event: { data: unknown; origin: string }) => void) =>
      listeners.delete(fn),
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", {
    createElement: () => {
      const script = { remove: () => {} };
      scripts.push(script);
      return script;
    },
    body: { appendChild: () => {} },
  });

  let loginCallback: ((response: { authResponse?: { code?: string } | null }) => void) | null =
    null;
  const sdk = {
    init: vi.fn(),
    login: vi.fn((callback: typeof loginCallback, options: Record<string, unknown>) => {
      loginCallback = callback;
      return options;
    }),
  };
  return {
    scripts,
    sdk,
    /** Meta's SDK finished loading. */
    loadSdk: () => {
      win.FB = sdk;
      win.fbAsyncInit?.();
    },
    post: (data: unknown, origin = "https://www.facebook.com") => {
      for (const fn of listeners) fn({ data: JSON.stringify(data), origin });
    },
    login: (code?: string) => loginCallback?.({ authResponse: code ? { code } : null }),
    listenerCount: () => listeners.size,
  };
}

const CONFIG = { appId: "app-1", configId: "cfg-1", graphVersion: "v23.0" };

beforeEach(() => {
  // The launcher keeps the loaded SDK per page; each test gets a new page.
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runEmbeddedSignup", () => {
  it("loads the SDK once, opens Meta's window and resolves with the code and the account", async () => {
    const browser = fakeBrowser();
    const { loadEmbeddedSignup, runEmbeddedSignup } = await import("./embedded-signup.ts");

    const loaded = loadEmbeddedSignup({ ...CONFIG, locale: "pt_BR" });
    expect(browser.scripts[0]?.src).toBe("https://connect.facebook.net/pt_BR/sdk.js");
    browser.loadSdk();
    await loaded;
    expect(browser.sdk.init).toHaveBeenCalledWith({
      appId: "app-1",
      autoLogAppEvents: true,
      xfbml: false,
      version: "v23.0",
    });

    const result = runEmbeddedSignup(CONFIG);
    expect(browser.sdk.login.mock.calls[0]?.[1]).toMatchObject({
      config_id: "cfg-1",
      response_type: "code",
      extras: { featureType: "whatsapp_business_app_onboarding" },
    });
    // A page that is not Facebook cannot pick the account.
    browser.post(
      { type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: { waba_id: "evil" } },
      "https://evil.example",
    );
    browser.post({
      type: "WA_EMBEDDED_SIGNUP",
      event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING",
      data: { waba_id: "waba-1", phone_number_id: "pn-1" },
    });
    browser.login("code-1");

    await expect(result).resolves.toEqual({
      code: "code-1",
      wabaId: "waba-1",
      phoneNumberId: "pn-1",
    });
    expect(browser.listenerCount()).toBe(0);
    expect(browser.scripts).toHaveLength(1);
  });

  it("rejects as cancelled when the person closes the window", async () => {
    const browser = fakeBrowser();
    const { EmbeddedSignupCancelled, loadEmbeddedSignup, runEmbeddedSignup } =
      await import("./embedded-signup.ts");
    const loaded = loadEmbeddedSignup(CONFIG);
    browser.loadSdk();
    await loaded;
    const result = runEmbeddedSignup(CONFIG);
    browser.login();
    await expect(result).rejects.toBeInstanceOf(EmbeddedSignupCancelled);
  });

  it("rejects with what Meta reported when the window ends in an error", async () => {
    const browser = fakeBrowser();
    const { EmbeddedSignupFailed, loadEmbeddedSignup, runEmbeddedSignup } =
      await import("./embedded-signup.ts");
    const loaded = loadEmbeddedSignup(CONFIG);
    browser.loadSdk();
    await loaded;
    const result = runEmbeddedSignup(CONFIG);
    browser.post({
      type: "WA_EMBEDDED_SIGNUP",
      event: "ERROR",
      data: { error_message: "Business verification required" },
    });
    browser.login("code-1");
    await expect(result).rejects.toBeInstanceOf(EmbeddedSignupFailed);
    await expect(result).rejects.toMatchObject({ metaMessage: "Business verification required" });
  });

  it("rejects as blocked when the SDK script cannot load, and tries again on the next call", async () => {
    const browser = fakeBrowser();
    const { EmbeddedSignupBlocked, loadEmbeddedSignup } = await import("./embedded-signup.ts");
    const first = loadEmbeddedSignup(CONFIG);
    browser.scripts[0]?.onerror?.();
    await expect(first).rejects.toBeInstanceOf(EmbeddedSignupBlocked);

    const second = loadEmbeddedSignup(CONFIG);
    expect(browser.scripts).toHaveLength(2);
    expect(browser.scripts[1]?.src).toBe("https://connect.facebook.net/en_US/sdk.js");
    browser.loadSdk();
    await expect(second).resolves.toBeUndefined();
  });
});
