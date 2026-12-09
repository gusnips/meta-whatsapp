/**
 * The server half of Embedded Signup: trade the browser's code for the
 * business token, check the number against the account picked, read it,
 * subscribe the app to its webhooks and register it when Meta has not.
 *
 * Reference: https://developers.facebook.com/docs/whatsapp/embedded-signup
 */

import { DEFAULT_GRAPH_VERSION, GRAPH_BASE_URL, MetaCloudClient } from "./client.ts";
import { toMetaCloudApiError } from "./errors.ts";
import type {
  EmbeddedSignupResult,
  MetaAppCredentials,
  MetaNumberPlatform,
  MetaPhoneNumberInfo,
} from "./types.ts";
import { isRecord, requireString } from "./util.ts";

/**
 * A two-step verification PIN derived from the app secret and the number, so a
 * retried connection sets the same PIN without storing it: the first 4 bytes of
 * HMAC-SHA256(appSecret, "register-pin:<phoneNumberId>"), big-endian, mod
 * 1,000,000, padded to 6 digits. Rotating the app secret changes every PIN; the
 * business then resets two-step verification in WhatsApp Manager.
 */
export async function registrationPinFor(
  appSecret: string,
  phoneNumberId: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`register-pin:${phoneNumberId}`),
  );
  return String(new DataView(digest).getUint32(0) % 1_000_000).padStart(6, "0");
}

/** Which step of {@link completeEmbeddedSignup} failed. */
export type EmbeddedSignupStep = "exchange" | "number" | "subscribe" | "register";

/**
 * Why it failed. `meta_error`: Meta refused or could not be reached (the
 * original error is the `cause`). The other three: the account picked and the
 * number do not match, so the person has to run Embedded Signup again.
 */
export type EmbeddedSignupFailure =
  | "meta_error"
  | "number_not_on_waba"
  | "waba_has_no_number"
  | "waba_has_several_numbers";

export class EmbeddedSignupError extends Error {
  readonly step: EmbeddedSignupStep;
  readonly reason: EmbeddedSignupFailure;

  constructor(step: EmbeddedSignupStep, reason: EmbeddedSignupFailure, cause?: unknown) {
    const detail = cause instanceof Error ? `: ${cause.message}` : "";
    super(`Embedded Signup failed at ${step} (${reason})${detail}`, { cause });
    this.name = "EmbeddedSignupError";
    this.step = step;
    this.reason = reason;
  }
}

export interface CompletedEmbeddedSignup {
  /** The business token for this WABA. Store it: it sends for the number. */
  accessToken: string;
  wabaId: string;
  phoneNumberId: string;
  number: MetaPhoneNumberInfo;
  /** Where the number was before this call. When `registered` was false, this call registered it. */
  platform: MetaNumberPlatform;
}

export interface CompleteEmbeddedSignupOptions {
  /**
   * Runs once the number is read and before the app is subscribed to the WABA,
   * so you can refuse it (the customer's plan is full, the number belongs to
   * another account) without leaving the app subscribed. Throw to stop: the
   * error passes through unchanged and nothing is subscribed or registered.
   */
  beforeSubscribe?: (signup: CompletedEmbeddedSignup) => void | Promise<void>;
}

/** Trade the 5-minute code for the business token. Server to server, signed with the app's secret. */
async function exchangeCode(app: MetaAppCredentials, code: string): Promise<string> {
  const url = new URL(
    `${GRAPH_BASE_URL}/${app.graphVersion || DEFAULT_GRAPH_VERSION}/oauth/access_token`,
  );
  url.searchParams.set("client_id", app.appId);
  url.searchParams.set("client_secret", app.appSecret);
  url.searchParams.set("code", code);
  const res = await fetch(url);
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw toMetaCloudApiError(json, res.status, res.statusText);
  return requireString(isRecord(json) ? json : {}, "access_token");
}

/** The number Embedded Signup connected, checked against the account picked. */
async function pickNumber(
  meta: MetaCloudClient,
  wabaId: string,
  requested: string | null,
): Promise<string> {
  const numbers = await meta.listPhoneNumbers(wabaId);
  if (requested) {
    if (numbers.some((n) => n.phoneNumberId === requested)) return requested;
    throw new EmbeddedSignupError("number", "number_not_on_waba");
  }
  const [only, ...others] = numbers;
  if (only && others.length === 0) return only.phoneNumberId;
  throw new EmbeddedSignupError("number", only ? "waba_has_several_numbers" : "waba_has_no_number");
}

/**
 * Finish an Embedded Signup on the server with what the browser got back
 * (`runEmbeddedSignup` from `meta-whatsapp/embedded-signup`). Every step is
 * safe to repeat, so after any failure the person can simply try again.
 *
 * A number that stays on the WhatsApp Business app is never registered: Meta
 * already did it, and registering would take it off the phone. Any other number
 * not yet on Cloud API is registered with {@link registrationPinFor}.
 *
 * Throws {@link EmbeddedSignupError}; map its `step` and `reason` to your own copy.
 * An error thrown by `options.beforeSubscribe` passes through as it is.
 */
export async function completeEmbeddedSignup(
  app: MetaAppCredentials,
  input: EmbeddedSignupResult,
  options: CompleteEmbeddedSignupOptions = {},
): Promise<CompletedEmbeddedSignup> {
  const { wabaId } = input;
  const accessToken = await exchangeCode(app, input.code).catch((error: unknown) => {
    throw new EmbeddedSignupError("exchange", "meta_error", error);
  });
  const meta = new MetaCloudClient({ accessToken, graphVersion: app.graphVersion });

  const { phoneNumberId, number, platform } = await pickNumber(
    meta,
    wabaId,
    input.phoneNumberId || null,
  )
    .then(async (id) => ({
      phoneNumberId: id,
      number: await meta.getPhoneNumber(id),
      platform: await meta.getNumberPlatform(id),
    }))
    .catch((error: unknown) => {
      if (error instanceof EmbeddedSignupError) throw error;
      throw new EmbeddedSignupError("number", "meta_error", error);
    });

  const signup: CompletedEmbeddedSignup = { accessToken, wabaId, phoneNumberId, number, platform };
  await options.beforeSubscribe?.(signup);

  await meta.subscribeAppToWaba(wabaId).catch((error: unknown) => {
    throw new EmbeddedSignupError("subscribe", "meta_error", error);
  });

  if (!platform.registered) {
    const pin = await registrationPinFor(app.appSecret, phoneNumberId);
    await meta.registerNumber(phoneNumberId, pin).catch((error: unknown) => {
      throw new EmbeddedSignupError("register", "meta_error", error);
    });
  }

  return signup;
}
