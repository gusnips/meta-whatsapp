/**
 * The browser half of Embedded Signup: Meta's Facebook window where a business
 * picks its WhatsApp Business number. The SDK hands back a 5-minute code (the
 * login callback) and the account picked (a `WA_EMBEDDED_SIGNUP` window
 * message). Send both to your server, which passes them to
 * `completeEmbeddedSignup`.
 *
 * Needs `window` and `document`: import it only in browser code.
 */

import type { EmbeddedSignupResult } from "./types.ts";
import { isRecord } from "./util.ts";

export interface EmbeddedSignupConfig {
  /** Your Meta app id. */
  appId: string;
  /** The Embedded Signup configuration id from your app's Facebook Login for Business settings. */
  configId: string;
  /** The Graph version your server calls, so the SDK speaks the same one. */
  graphVersion: string;
  /** Language of Meta's window, for example `en_US` or `pt_BR`. Defaults to `en_US`. */
  locale?: string;
}

interface FacebookSdk {
  init(options: {
    appId: string;
    autoLogAppEvents: boolean;
    xfbml: boolean;
    version: string;
  }): void;
  login(
    callback: (response: { authResponse?: { code?: string } | null }) => void,
    options: Record<string, unknown>,
  ): void;
}

/** Read through this type, not a global declaration, so the app's own `window.FB` typings stay its own. */
type FacebookWindow = Window & { FB?: FacebookSdk; fbAsyncInit?: () => void };

/** The person closed Meta's window before the end. Nothing changed. */
export class EmbeddedSignupCancelled extends Error {
  constructor() {
    super("The person closed the Embedded Signup window.");
    this.name = "EmbeddedSignupCancelled";
  }
}

/** The browser or an ad blocker kept the Facebook SDK from loading. */
export class EmbeddedSignupBlocked extends Error {
  constructor() {
    super("The Facebook SDK did not load. A browser setting or an ad blocker may be blocking it.");
    this.name = "EmbeddedSignupBlocked";
  }
}

/**
 * Meta's window ended without an account. `metaMessage` is what Meta reported,
 * or null when it sent no detail or never said which account was picked.
 */
export class EmbeddedSignupFailed extends Error {
  readonly metaMessage: string | null;

  constructor(metaMessage: string | null) {
    super(
      metaMessage === null
        ? "Embedded Signup ended without saying which account was picked."
        : `Embedded Signup failed: ${metaMessage}`,
    );
    this.name = "EmbeddedSignupFailed";
    this.metaMessage = metaMessage;
  }
}

/** The account message usually lands before the login callback; this is how long to wait when it doesn't. */
const ACCOUNT_MESSAGE_GRACE_MS = 2000;

let ready: FacebookSdk | null = null;
let loading: Promise<void> | null = null;

/**
 * Load and start the Facebook SDK once per page. Call it when your dialog
 * opens, so the click that runs {@link runEmbeddedSignup} opens the window at
 * once and the browser does not block it as a popup.
 */
export function loadEmbeddedSignup(
  config: Pick<EmbeddedSignupConfig, "appId" | "graphVersion" | "locale">,
): Promise<void> {
  if (ready) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const fbWindow: FacebookWindow = window;
    fbWindow.fbAsyncInit = () => {
      const sdk = fbWindow.FB;
      if (!sdk) return reject(new EmbeddedSignupBlocked());
      sdk.init({
        appId: config.appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: config.graphVersion,
      });
      ready = sdk;
      resolve();
    };
    const script = document.createElement("script");
    script.src = `https://connect.facebook.net/${config.locale || "en_US"}/sdk.js`;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.onerror = () => {
      loading = null;
      script.remove();
      reject(new EmbeddedSignupBlocked());
    };
    document.body.appendChild(script);
  });
  return loading;
}

function isFacebookOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === "facebook.com" || hostname.endsWith(".facebook.com");
  } catch {
    return false;
  }
}

type SignupMessage =
  | { kind: "finish"; wabaId: string; phoneNumberId: string | null }
  | { kind: "error"; message: string | null }
  | null;

function readSignupMessage(raw: unknown): SignupMessage {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.type !== "WA_EMBEDDED_SIGNUP") return null;
  const { event } = parsed;
  if (typeof event !== "string") return null;
  const fields = isRecord(parsed.data) ? parsed.data : {};
  if (event.startsWith("FINISH") && typeof fields.waba_id === "string") {
    return {
      kind: "finish",
      wabaId: fields.waba_id,
      phoneNumberId: typeof fields.phone_number_id === "string" ? fields.phone_number_id : null,
    };
  }
  if (event === "ERROR") {
    return {
      kind: "error",
      message: typeof fields.error_message === "string" ? fields.error_message : null,
    };
  }
  return null;
}

/**
 * Open Meta's window and resolve with what your server needs. Rejects with
 * {@link EmbeddedSignupCancelled} when the person closes it,
 * {@link EmbeddedSignupBlocked} when the SDK cannot load, or
 * {@link EmbeddedSignupFailed} with what Meta reported. Call it from the click:
 * with the SDK already loaded the window opens in the same tick.
 *
 * The number may stay on the WhatsApp Business app on the phone
 * (`whatsapp_business_app_onboarding`). No `version` is sent, so Meta serves v4.
 */
export function runEmbeddedSignup(config: EmbeddedSignupConfig): Promise<EmbeddedSignupResult> {
  if (!ready) return loadEmbeddedSignup(config).then(() => runEmbeddedSignup(config));
  const sdk = ready;

  return new Promise((resolve, reject) => {
    let account: { wabaId: string; phoneNumberId: string | null } | null = null;
    let failure: { message: string | null } | null = null;
    const onMessage = (event: MessageEvent) => {
      if (!isFacebookOrigin(event.origin)) return;
      const message = readSignupMessage(event.data);
      if (message?.kind === "finish") account = message;
      if (message?.kind === "error") failure = message;
    };
    window.addEventListener("message", onMessage);

    const settle = (code: string | undefined) => {
      window.removeEventListener("message", onMessage);
      if (failure) reject(new EmbeddedSignupFailed(failure.message));
      else if (!code) reject(new EmbeddedSignupCancelled());
      else if (!account) reject(new EmbeddedSignupFailed(null));
      else resolve({ code, wabaId: account.wabaId, phoneNumberId: account.phoneNumberId });
    };

    // The SDK refuses an async callback.
    sdk.login(
      (response) => {
        const code = response.authResponse?.code;
        if (account || failure || !code) settle(code);
        else setTimeout(() => settle(code), ACCOUNT_MESSAGE_GRACE_MS);
      },
      {
        config_id: config.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: {
          setup: {},
          // Lets the number stay on the WhatsApp Business app on the phone.
          featureType: "whatsapp_business_app_onboarding",
          sessionInfoVersion: "3",
        },
      },
    );
  });
}
