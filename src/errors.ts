/**
 * Meta Cloud API errors: the typed Graph error and the coarse kind a send path
 * branches on.
 *
 * Error codes: https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
 */

import { isRecord } from "./util.ts";

/** A Graph API error response, preserving Meta's numeric code and subcode. */
export class MetaCloudApiError extends Error {
  readonly code: number;
  readonly subcode?: number;
  /**
   * The HTTP status Graph answered with, when it is known. Kept SEPARATE from
   * `code`: Meta's codes and HTTP statuses share no numbering, so filling one
   * with the other makes a bodyless 500 unreadable and lets an HTTP status land
   * on whatever Meta code shares that number. `code === NO_META_CODE` means
   * Meta sent none.
   */
  readonly httpStatus?: number;

  constructor(message: string, code: number, subcode?: number, httpStatus?: number) {
    super(message);
    this.name = "MetaCloudApiError";
    this.code = code;
    this.subcode = subcode;
    this.httpStatus = httpStatus;
  }
}

/**
 * A client built with a `passthrough` was asked for something only Meta's Graph
 * does (media, profile, name, registration, templates, number reads). Thrown
 * before any request: the passthrough's credential is no Graph token.
 */
export class PassthroughUnsupportedError extends Error {
  constructor(
    message = "This number sends through a passthrough route, which only carries messages.",
  ) {
    super(message);
    this.name = "PassthroughUnsupportedError";
  }
}

/**
 * `code` when Graph answered without one of its own. NOT 0: Meta really uses 0
 * (an auth error), and borrowing it would classify every bodyless failure as
 * AUTH, which a caller may treat as "take this number out of rotation".
 */
export const NO_META_CODE = -1;

export type MetaErrorKind =
  | "PER_USER_MARKETING_LIMIT"
  | "MARKETING_OPTED_OUT"
  | "OUTSIDE_WINDOW"
  | "INVALID_RECIPIENT"
  | "PARAM_MISMATCH"
  | "TEMPLATE_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PAYMENT_ISSUE"
  | "AUTH"
  | "NUMBER_UNAVAILABLE"
  | "TRANSIENT"
  | "UNKNOWN";

/** Meta error code to coarse kind. Codes not listed classify as UNKNOWN. */
const CODE_TO_KIND: Record<number, MetaErrorKind> = {
  // Recipient hit the per-user marketing template limit: skip, don't retry.
  131049: "PER_USER_MARKETING_LIMIT",
  // Recipient turned off marketing messages from this business: retrying never helps.
  131050: "MARKETING_OPTED_OUT",
  // Free-form message outside the 24h customer service window.
  131047: "OUTSIDE_WINDOW",
  // Recipient can't receive (no WhatsApp, blocked, invalid).
  131026: "INVALID_RECIPIENT",
  // Template parameter count or format mismatch.
  132000: "PARAM_MISMATCH",
  132012: "PARAM_MISMATCH",
  // Template missing, paused or disabled.
  132001: "TEMPLATE_UNAVAILABLE",
  132015: "TEMPLATE_UNAVAILABLE",
  132016: "TEMPLATE_UNAVAILABLE",
  // 131061: the template carries a max price (`optimization_spec`, formerly
  // `bid_spec`). The Cloud API refuses it outright; only Meta's
  // /marketing_messages endpoint can send it. It is permanent for that
  // template, so a bulk sender should stop instead of retrying every recipient
  // into the same wall.
  131061: "TEMPLATE_UNAVAILABLE",
  // Throughput, spam, pair, app or WABA rate limits: cool down and retry.
  130429: "RATE_LIMITED",
  131048: "RATE_LIMITED",
  131056: "RATE_LIMITED",
  80007: "RATE_LIMITED",
  4: "RATE_LIMITED",
  // The WhatsApp Business account's payment method failed: every send on the
  // WABA fails the same way until billing is fixed in WhatsApp Manager.
  131042: "PAYMENT_ISSUE",
  // Auth: expired or invalid token, or a missing permission.
  0: "AUTH",
  190: "AUTH",
  10: "AUTH",
  // The sending number is unavailable (deleted, not registered, suspended).
  131005: "NUMBER_UNAVAILABLE",
  131031: "NUMBER_UNAVAILABLE",
  // Generic transient Graph hiccups: safe to retry.
  1: "TRANSIENT",
  2: "TRANSIENT",
  131016: "TRANSIENT",
  // Meta's docs: "failed to send due to an unknown error. Try again." One
  // message failed, not the number: retry it, never take the number down.
  131000: "TRANSIENT",
};

/** Classify a raw numeric Meta error code (e.g. from a `statuses[].errors[]`). */
export function classifyMetaErrorCode(code: number): MetaErrorKind {
  return CODE_TO_KIND[code] ?? "UNKNOWN";
}

/**
 * Classify any thrown error. Errors that are not a {@link MetaCloudApiError}
 * are UNKNOWN, so callers keep their own categorization (timeouts,
 * disconnects) for those.
 */
export function classifyMetaError(error: unknown): MetaErrorKind {
  if (!(error instanceof MetaCloudApiError)) return "UNKNOWN";
  // Graph answered 5xx without a code of its own: that is Meta being briefly
  // broken, not this send being wrong. Say so rather than UNKNOWN.
  if (error.code === NO_META_CODE) {
    return error.httpStatus !== undefined && error.httpStatus >= 500 ? "TRANSIENT" : "UNKNOWN";
  }
  return classifyMetaErrorCode(error.code);
}

/** Build a MetaCloudApiError from a (possibly malformed) Graph error body. */
export function toMetaCloudApiError(
  body: unknown,
  httpStatus: number,
  statusText: string,
): MetaCloudApiError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  // NO_META_CODE, never the HTTP status: Meta's code space is not HTTP's, and
  // borrowing one for the other turns a bodyless failure into whatever Meta
  // code happens to share that number.
  const code = error && typeof error.code === "number" ? error.code : NO_META_CODE;
  const subcode =
    error && typeof error.error_subcode === "number" ? error.error_subcode : undefined;
  const details =
    error && isRecord(error.error_data) && typeof error.error_data.details === "string"
      ? `: ${error.error_data.details}`
      : "";
  // Management-API errors often carry the human-readable reason ONLY here
  // (e.g. add-number refusals whose `message` is just "Permissions error").
  const userMsg =
    error && typeof error.error_user_msg === "string" ? `: ${error.error_user_msg}` : "";
  // A passthrough provider may answer its own failures (auth, a bad app id) as
  // `{ status, message }` or a bare string in `error`, not in Meta's shape.
  const plain = isRecord(body)
    ? [body.message, body.error].find((value): value is string => typeof value === "string")
    : undefined;
  const message =
    error && typeof error.message === "string"
      ? `${error.message}${details}${userMsg}`
      : (plain ?? `HTTP ${httpStatus} ${statusText}`);
  return new MetaCloudApiError(
    `Meta Cloud API ${code === NO_META_CODE ? `HTTP ${httpStatus}` : code}: ${message}`,
    code,
    subcode,
    httpStatus,
  );
}
