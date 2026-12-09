import { describe, expect, it } from "vitest";
import {
  MetaCloudApiError,
  NO_META_CODE,
  classifyMetaError,
  classifyMetaErrorCode,
  toMetaCloudApiError,
} from "./errors.ts";

describe("classifyMetaError", () => {
  it.each([
    [131047, "OUTSIDE_WINDOW"],
    [131026, "INVALID_RECIPIENT"],
    [131048, "RATE_LIMITED"],
    [131056, "RATE_LIMITED"],
    [131050, "MARKETING_OPTED_OUT"],
    [131042, "PAYMENT_ISSUE"],
    // A max-price template the Cloud API refuses: permanent for that template.
    [131061, "TEMPLATE_UNAVAILABLE"],
    [190, "AUTH"],
    [131005, "NUMBER_UNAVAILABLE"],
  ])("reads Meta code %i as %s", (code, kind) => {
    expect(classifyMetaError(new MetaCloudApiError("x", code))).toBe(kind);
    expect(classifyMetaErrorCode(code)).toBe(kind);
  });

  // NUMBER_UNAVAILABLE may take the sending number down. 131000 is one failed
  // message, so it must stay TRANSIENT.
  it("reads Meta's unknown error (131000) as TRANSIENT, never as the number being down", () => {
    expect(classifyMetaError(new MetaCloudApiError("Something went wrong", 131000))).toBe(
      "TRANSIENT",
    );
  });

  it("reads a code it does not know, and any non-Meta error, as UNKNOWN", () => {
    expect(classifyMetaErrorCode(999999)).toBe("UNKNOWN");
    expect(classifyMetaError(new Error("ECONNRESET"))).toBe("UNKNOWN");
  });
});

/**
 * Graph can fail without a code of its own (5xx with no body, a gateway page).
 * Filling `code` with the HTTP status would put HTTP numbers into Meta's code
 * space: 0 and 10 are real Meta AUTH codes.
 */
describe("a Graph failure with no Meta code", () => {
  it("never classifies as AUTH, whatever the HTTP status was", () => {
    for (const httpStatus of [0, 10, 190, 400, 500]) {
      const error = toMetaCloudApiError(null, httpStatus, "Bad Gateway");
      expect(error.code).toBe(NO_META_CODE);
      expect(error.httpStatus).toBe(httpStatus);
      expect(classifyMetaError(error)).not.toBe("AUTH");
    }
  });

  it("reads a 5xx as TRANSIENT: Meta is briefly broken, the send is not wrong", () => {
    expect(classifyMetaError(toMetaCloudApiError(null, 503, "Service Unavailable"))).toBe(
      "TRANSIENT",
    );
  });

  it("keeps a bodyless 4xx as UNKNOWN rather than guessing", () => {
    expect(classifyMetaError(toMetaCloudApiError(null, 404, "Not Found"))).toBe("UNKNOWN");
  });

  it("still trusts a real Meta code over the HTTP status", () => {
    const error = toMetaCloudApiError({ error: { code: 131047, message: "closed" } }, 500, "Err");
    expect(error.code).toBe(131047);
    expect(classifyMetaError(error)).toBe("OUTSIDE_WINDOW");
  });
});

describe("toMetaCloudApiError", () => {
  it("keeps the subcode and the reason Meta put in error_data and error_user_msg", () => {
    const error = toMetaCloudApiError(
      {
        error: {
          code: 100,
          error_subcode: 2388023,
          message: "Invalid parameter",
          error_data: { details: "content is being deleted" },
          error_user_msg: "Try again later",
        },
      },
      400,
      "Bad Request",
    );
    expect(error.subcode).toBe(2388023);
    expect(error.message).toBe(
      "Meta Cloud API 100: Invalid parameter: content is being deleted: Try again later",
    );
  });

  it("reads a passthrough provider's own error shape", () => {
    expect(toMetaCloudApiError({ status: "error", message: "Invalid app" }, 401, "").message).toBe(
      "Meta Cloud API HTTP 401: Invalid app",
    );
    expect(toMetaCloudApiError({ error: "Bad token" }, 401, "").message).toBe(
      "Meta Cloud API HTTP 401: Bad token",
    );
  });
});
