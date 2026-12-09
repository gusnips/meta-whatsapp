/**
 * Meta WhatsApp Cloud API client: a `fetch`-based Graph client. One token per
 * client; `phoneNumberId` picks the sending number on each call.
 *
 * Reference: https://developers.facebook.com/docs/whatsapp/cloud-api
 */

import {
  MetaCloudApiError,
  NO_META_CODE,
  PassthroughUnsupportedError,
  toMetaCloudApiError,
} from "./errors.ts";
import type {
  MessagesPassthrough,
  MetaBusinessProfile,
  MetaBusinessProfileUpdate,
  MetaCloudClientConfig,
  MetaNumberPlatform,
  MetaPhoneNumberInfo,
  MetaTemplateButton,
  MetaTemplateContent,
  MetaTemplateSummary,
  MetaWabaPhoneNumber,
} from "./types.ts";
import { asString, isRecord, requireString } from "./util.ts";

export const GRAPH_BASE_URL = "https://graph.facebook.com";

/** The Graph version used when the config names none. Usernames and BSUIDs are
 * documented against it, and every endpoint here is unchanged back to v23. */
export const DEFAULT_GRAPH_VERSION = "v26.0";

/** Meta's rule for template names: lowercase letters, digits and `_`. */
export const META_TEMPLATE_NAME_REGEX = /^[a-z0-9_]+$/;
export const META_TEMPLATE_NAME_MAX_LENGTH = 512;

/**
 * Last stop before Graph: a template name Meta won't accept must fail here, not
 * as an opaque `(#100) Invalid parameter` on a live WABA.
 */
function assertTemplateName(name: string): void {
  if (!META_TEMPLATE_NAME_REGEX.test(name) || name.length > META_TEMPLATE_NAME_MAX_LENGTH) {
    throw new Error(
      `Invalid Meta template name "${name}", expected ≤${META_TEMPLATE_NAME_MAX_LENGTH} chars of [a-z0-9_].`,
    );
  }
}

/** The Graph `components` array for a template's reviewable content. */
function templateComponents(content: MetaTemplateContent): Array<Record<string, unknown>> {
  const components: Array<Record<string, unknown>> = [
    {
      type: "BODY",
      text: content.bodyText,
      ...(content.bodyExamples.length > 0
        ? { example: { body_text: [content.bodyExamples] } }
        : {}),
    },
  ];
  if (content.footerText) {
    components.push({ type: "FOOTER", text: content.footerText });
  }
  if (content.buttons && content.buttons.length > 0) {
    components.push({
      type: "BUTTONS",
      buttons: content.buttons.map((b) => ({
        type: b.type,
        text: b.text,
        ...(b.url ? { url: b.url } : {}),
      })),
    });
  }
  return components;
}

/**
 * Graph addressing for a message send: a BSUID (a customer who hides their
 * phone behind a username) goes out as `recipient`; otherwise the phone as
 * `to`. Exactly one. `metaDestination` resolves it from a stored address.
 */
function messageAddress(input: {
  to?: string | null;
  recipient?: string | null;
}): Record<string, unknown> {
  if (input.recipient) return { recipient: input.recipient };
  if (!input.to)
    throw new Error("Message destination required: `to` (phone) or `recipient` (BSUID)");
  return { to: input.to };
}

/** Throws unless Graph answered `{ success: true }`. */
function assertSuccess(result: Record<string, unknown>, what: string): void {
  if (result.success !== true) throw new Error(`Meta did not confirm ${what}.`);
}

export class MetaCloudClient {
  private readonly accessToken: string;
  private readonly graphVersion: string;
  private readonly passthrough: MessagesPassthrough | null;

  constructor(config: MetaCloudClientConfig) {
    this.accessToken = config.accessToken;
    this.graphVersion = config.graphVersion || DEFAULT_GRAPH_VERSION;
    this.passthrough = config.passthrough ?? null;
  }

  private refuseOnPassthrough(): void {
    if (this.passthrough)
      throw new PassthroughUnsupportedError(this.passthrough.unsupportedMessage);
  }

  /**
   * Every Graph URL is built here, so a passthrough client refuses all of Graph
   * in one place, before any request.
   */
  private graph(path: string): string {
    this.refuseOnPassthrough();
    return `${GRAPH_BASE_URL}/${this.graphVersion}/${path}`;
  }

  /** Where this number's messages are posted: Graph's `/{id}/messages`, or the passthrough. */
  private messagesUrl(phoneNumberId: string): string {
    return this.passthrough?.messagesUrl ?? this.graph(`${phoneNumberId}/messages`);
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: this.passthrough?.authorization ?? `Bearer ${this.accessToken}`,
    };
  }

  private async requestJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const res = await fetch(url, {
      ...init,
      headers: { ...this.authHeaders(), ...init?.headers },
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      throw toMetaCloudApiError(json, res.status, res.statusText);
    }
    return isRecord(json) ? json : {};
  }

  private postJson(url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** POST /{phoneNumberId}/messages and return the wamid Meta assigned. */
  private async sendMessagePayload(
    phoneNumberId: string,
    payload: Record<string, unknown>,
  ): Promise<{ wamid: string }> {
    const json = await this.postJson(this.messagesUrl(phoneNumberId), {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      ...payload,
    });
    const first =
      Array.isArray(json.messages) && isRecord(json.messages[0]) ? json.messages[0] : {};
    return { wamid: requireString(first, "id") };
  }

  // ── Messaging ────────────────────────────────────────────────────────────────

  /**
   * Send an approved template (business-initiated; the only send allowed
   * outside the 24h window). Body params fill `{{1}}..{{n}}` in order.
   * `buttons` is the template's own list, in its order (Meta addresses a button
   * by index): each quick reply carries its payload, or its text when it has
   * none, and Meta echoes it back in the click webhook. Without it the click
   * carries the label.
   * Address by phone (`to`) or, for a customer who hides their phone, by BSUID
   * (`recipient`; valid for templates too, except authentication templates,
   * which Meta restricts to phone numbers).
   */
  async sendTemplate(input: {
    phoneNumberId: string;
    to?: string;
    recipient?: string;
    templateName: string;
    language: string;
    bodyParams: string[];
    buttons: MetaTemplateButton[] | null;
  }): Promise<{ wamid: string }> {
    const components: Array<Record<string, unknown>> = [];
    if (input.bodyParams.length > 0) {
      components.push({
        type: "body",
        parameters: input.bodyParams.map((text) => ({ type: "text", text })),
      });
    }
    (input.buttons ?? []).forEach((button, index) => {
      if (button.type !== "QUICK_REPLY") return;
      components.push({
        type: "button",
        sub_type: "quick_reply",
        index: String(index),
        parameters: [{ type: "payload", payload: button.payload || button.text }],
      });
    });
    return this.sendMessagePayload(input.phoneNumberId, {
      ...messageAddress(input),
      type: "template",
      template: {
        name: input.templateName,
        language: { code: input.language },
        ...(components.length > 0 ? { components } : {}),
      },
    });
  }

  /** Free-form text. Only delivered inside the 24h customer service window. */
  async sendText(input: {
    phoneNumberId: string;
    to?: string;
    recipient?: string;
    text: string;
  }): Promise<{ wamid: string }> {
    return this.sendMessagePayload(input.phoneNumberId, {
      ...messageAddress(input),
      type: "text",
      text: { body: input.text },
    });
  }

  /**
   * Ask the customer to share their phone number (Meta's REQUEST_CONTACT_INFO,
   * a free-form interactive that needs no template). The reply arrives as an
   * inbound `contacts` message carrying the number. Only delivered inside the
   * 24h window; the natural fit is a customer known only by BSUID.
   */
  async sendRequestContactInfo(input: {
    phoneNumberId: string;
    to?: string;
    recipient?: string;
    bodyText: string;
  }): Promise<{ wamid: string }> {
    return this.sendMessagePayload(input.phoneNumberId, {
      ...messageAddress(input),
      type: "interactive",
      interactive: {
        type: "request_contact_info",
        body: { text: input.bodyText },
        action: { name: "request_contact_info" },
      },
    });
  }

  /**
   * Free-form media by link. Meta fetches `url`, so it must be publicly
   * reachable (a time-limited signed URL works). Audio can't carry a caption;
   * `filename` only applies to documents.
   */
  async sendMedia(input: {
    phoneNumberId: string;
    to?: string;
    recipient?: string;
    mediaType: "image" | "video" | "audio" | "document";
    url: string;
    caption?: string;
    filename?: string;
  }): Promise<{ wamid: string }> {
    const media: Record<string, unknown> = { link: input.url };
    if (input.caption && input.mediaType !== "audio") media.caption = input.caption;
    if (input.filename && input.mediaType === "document") media.filename = input.filename;
    return this.sendMessagePayload(input.phoneNumberId, {
      ...messageAddress(input),
      type: input.mediaType,
      [input.mediaType]: media,
    });
  }

  /**
   * Mark an inbound message read (blue ticks). `typing` also shows the typing
   * indicator, which Meta hides after about 25s or on the next send.
   */
  async markRead(
    phoneNumberId: string,
    wamid: string,
    options?: { typing?: boolean },
  ): Promise<void> {
    // ponytail: through a passthrough this assumes the provider also relays
    // Meta's read receipt and typing body on its messages URL. Treat a failed
    // mark-read as best-effort.
    await this.postJson(this.messagesUrl(phoneNumberId), {
      messaging_product: "whatsapp",
      status: "read",
      message_id: wamid,
      ...(options?.typing ? { typing_indicator: { type: "text" } } : {}),
    });
  }

  // ── Media (inbound) ──────────────────────────────────────────────────────────

  /** Resolve a webhook media id to its short-lived (about 5 min) download URL. */
  async getMediaUrl(mediaId: string): Promise<string> {
    const json = await this.requestJson(this.graph(mediaId));
    return requireString(json, "url");
  }

  /** Download media bytes from a {@link getMediaUrl} URL (bearer auth required). */
  async downloadMedia(url: string): Promise<Uint8Array> {
    // The URL is not built by graph(): never hand a passthrough credential to it.
    this.refuseOnPassthrough();
    const res = await fetch(url, { headers: this.authHeaders() });
    if (!res.ok) {
      // NO_META_CODE, not res.status: the status belongs in httpStatus, and
      // putting it in `code` lets HTTP 0/10 read as Meta's AUTH codes.
      throw new MetaCloudApiError(
        `Meta media download failed: HTTP ${res.status}`,
        NO_META_CODE,
        undefined,
        res.status,
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  // ── Numbers ──────────────────────────────────────────────────────────────────

  /** A number's verified name, display number, quality, tier and both name reviews. */
  async getPhoneNumber(phoneNumberId: string): Promise<MetaPhoneNumberInfo> {
    const params = new URLSearchParams({
      fields:
        "verified_name,display_phone_number,quality_rating,messaging_limit_tier,name_status,new_display_name,new_name_status",
    });
    const json = await this.requestJson(this.graph(`${phoneNumberId}?${params.toString()}`));
    // Meta answers new_name_status "NONE" (and an empty name) when no change is in flight.
    const newNameStatus = asString(json.new_name_status);
    const hasNameChange = !!newNameStatus && newNameStatus.toUpperCase() !== "NONE";
    return {
      verifiedName: requireString(json, "verified_name"),
      displayPhoneNumber: requireString(json, "display_phone_number"),
      qualityRating: asString(json.quality_rating),
      messagingTier: asString(json.messaging_limit_tier),
      nameStatus: asString(json.name_status),
      newDisplayName: hasNameChange ? asString(json.new_display_name) || null : null,
      newNameStatus: hasNameChange ? newNameStatus : null,
    };
  }

  /**
   * Where the number lives (see {@link MetaNumberPlatform}). Meta registers a
   * number on the Business app by itself; any other one needs
   * {@link registerNumber} first.
   */
  async getNumberPlatform(phoneNumberId: string): Promise<MetaNumberPlatform> {
    const json = await this.requestJson(
      this.graph(`${phoneNumberId}?fields=platform_type,is_on_biz_app`),
    );
    const onBusinessApp = json.is_on_biz_app === true;
    return {
      registered: onBusinessApp || asString(json.platform_type) === "CLOUD_API",
      onBusinessApp,
    };
  }

  /**
   * Ask Meta to send what a number on the WhatsApp Business app already holds:
   * its saved contacts (`smb_app_state_sync`) or its chats of the last 180 days
   * (`history`). The data arrives later, by webhook. Meta accepts each request
   * once, and only in the 24 hours after the number connects.
   */
  async requestBusinessAppSync(
    phoneNumberId: string,
    syncType: "smb_app_state_sync" | "history",
  ): Promise<void> {
    await this.postJson(this.graph(`${phoneNumberId}/smb_app_data`), {
      messaging_product: "whatsapp",
      sync_type: syncType,
    });
  }

  /** Whether the number proved ownership. Separate from the display name's review. */
  async isPhoneNumberVerified(phoneNumberId: string): Promise<boolean> {
    const params = new URLSearchParams({ fields: "code_verification_status" });
    const json = await this.requestJson(this.graph(`${phoneNumberId}?${params.toString()}`));
    const status = requireString(json, "code_verification_status");
    if (status === "VERIFIED") return true;
    if (status === "NOT_VERIFIED" || status === "EXPIRED") return false;
    throw new Error("Unknown Meta code verification status");
  }

  /**
   * Send a display name to Meta's review (`POST /<id>?new_display_name=`). Meta
   * allows 10 per 30 days; the decision arrives on the phone_number_name_update
   * webhook, and an approved change needs a re-register within 14 days.
   */
  async submitDisplayName(phoneNumberId: string, displayName: string): Promise<void> {
    const params = new URLSearchParams({ new_display_name: displayName });
    await this.requestJson(this.graph(`${phoneNumberId}?${params.toString()}`), {
      method: "POST",
    });
  }

  /** Register the number for Cloud API messaging with its two-step verification PIN. */
  async registerNumber(phoneNumberId: string, pin: string): Promise<void> {
    const result = await this.postJson(this.graph(`${phoneNumberId}/register`), {
      messaging_product: "whatsapp",
      pin,
    });
    assertSuccess(result, "the registration");
  }

  /** Deregister the number from Cloud API messaging. The number can stay in the WABA. */
  async deregisterNumber(phoneNumberId: string): Promise<void> {
    await this.postJson(this.graph(`${phoneNumberId}/deregister`), {});
  }

  /**
   * Add a new phone number to a WABA (submits the display name for Meta's name
   * review). The number must then prove ownership through
   * {@link requestVerificationCode} and {@link verifyCode}: Meta sends the code
   * TO THE NUMBER, so it must be able to receive one SMS or voice call.
   */
  async addPhoneNumber(
    wabaId: string,
    input: { countryCode: string; phoneNumber: string; verifiedName: string },
  ): Promise<{ phoneNumberId: string }> {
    // `phone_number` goes out as the full E.164 (cc + national), matching
    // Meta's doc example; cc + national-only is also accepted. When this call
    // fails with "(#200) Permissions error", Meta is refusing the NUMBER
    // (malformed, already on WhatsApp, VoIP), not the token.
    const json = await this.postJson(this.graph(`${wabaId}/phone_numbers`), {
      cc: input.countryCode,
      phone_number: `${input.countryCode}${input.phoneNumber}`,
      verified_name: input.verifiedName,
    });
    return { phoneNumberId: requireString(json, "id") };
  }

  /**
   * Ask Meta to send the ownership code to the number itself. `language` is
   * the code message's language, for example `en_US` or `pt_BR`.
   */
  async requestVerificationCode(
    phoneNumberId: string,
    input: { method: "SMS" | "VOICE"; language: string },
  ): Promise<void> {
    const result = await this.postJson(this.graph(`${phoneNumberId}/request_code`), {
      code_method: input.method,
      language: input.language,
    });
    assertSuccess(result, "sending the code");
  }

  /** Confirm the ownership code the number received. */
  async verifyCode(phoneNumberId: string, code: string): Promise<void> {
    const result = await this.postJson(this.graph(`${phoneNumberId}/verify_code`), { code });
    assertSuccess(result, "the code");
  }

  // ── WABAs ────────────────────────────────────────────────────────────────────

  /** Subscribe the token's app to a WABA's webhooks. Meta treats a repeat as a no-op. */
  async subscribeAppToWaba(wabaId: string): Promise<void> {
    await this.postJson(this.graph(`${wabaId}/subscribed_apps`), {});
  }

  /**
   * Stop the token's app from getting this WABA's webhooks
   * (`DELETE /{waba-id}/subscribed_apps`). Use it when a number is removed for
   * good, so its messages stop arriving.
   */
  async unsubscribeAppFromWaba(wabaId: string): Promise<void> {
    const result = await this.requestJson(
      this.graph(`${encodeURIComponent(wabaId)}/subscribed_apps`),
      { method: "DELETE" },
    );
    assertSuccess(result, "the unsubscribe");
  }

  /** Whether the app `appId` gets this WABA's webhooks. */
  async isAppSubscribedToWaba(wabaId: string, appId: string): Promise<boolean> {
    const json = await this.requestJson(
      this.graph(`${encodeURIComponent(wabaId)}/subscribed_apps`),
      { signal: AbortSignal.timeout(30_000) },
    );
    const apps = Array.isArray(json.data) ? json.data : [];
    return apps.some(
      (app) =>
        isRecord(app) &&
        isRecord(app.whatsapp_business_api_data) &&
        app.whatsapp_business_api_data.id === appId,
    );
  }

  /** Every item of a Graph list, page by page. */
  private async listAllPages(url: URL): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    const cursors = new Set<string>();
    for (;;) {
      const json = await this.requestJson(url.href, {
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
      if (!Array.isArray(json.data)) throw new Error(`Missing Meta list at ${url.pathname}`);
      for (const item of json.data) {
        if (!isRecord(item)) throw new Error(`Invalid Meta list item at ${url.pathname}`);
        items.push(item);
      }
      if (!isRecord(json.paging) || !json.paging.next) return items;
      // Never forward a bearer token to a pagination URL, or switch objects mid-list.
      const next = new URL(requireString(json.paging, "next"));
      const after = next.searchParams.get("after");
      if (
        next.origin !== url.origin ||
        next.pathname !== url.pathname ||
        !after ||
        cursors.has(after)
      ) {
        throw new Error(`Invalid Meta pagination at ${url.pathname}`);
      }
      cursors.add(after);
      url.searchParams.set("after", after);
    }
  }

  /** Every number of this WABA, every page, including numbers added in WhatsApp Manager. */
  async listPhoneNumbers(wabaId: string): Promise<MetaWabaPhoneNumber[]> {
    const url = new URL(this.graph(`${encodeURIComponent(wabaId)}/phone_numbers`));
    url.searchParams.set("fields", "id,display_phone_number,verified_name,name_status,status");
    url.searchParams.set("limit", "250");
    return (await this.listAllPages(url)).map((item) => ({
      phoneNumberId: requireString(item, "id"),
      displayPhoneNumber: asString(item.display_phone_number),
      verifiedName: asString(item.verified_name),
      nameStatus: asString(item.name_status),
      status: asString(item.status),
    }));
  }

  /** A WABA's name and the business that owns it. Throws when the token cannot read the WABA. */
  async getWaba(
    wabaId: string,
  ): Promise<{ wabaId: string; name: string; ownerBusinessId: string | null }> {
    const url = new URL(this.graph(encodeURIComponent(wabaId)));
    url.searchParams.set("fields", "id,name,owner_business_info");
    const json = await this.requestJson(url.href, { signal: AbortSignal.timeout(30_000) });
    const owner = isRecord(json.owner_business_info) ? json.owner_business_info : {};
    return {
      wabaId: requireString(json, "id"),
      name: asString(json.name) ?? wabaId,
      ownerBusinessId: asString(owner.id),
    };
  }

  /** The WABAs a business owns that the token was given. */
  async listOwnedWabas(businessId: string): Promise<Array<{ wabaId: string; name: string }>> {
    const url = new URL(
      this.graph(`${encodeURIComponent(businessId)}/owned_whatsapp_business_accounts`),
    );
    url.searchParams.set("fields", "id,name");
    url.searchParams.set("limit", "100");
    return (await this.listAllPages(url)).map((item) => {
      const wabaId = requireString(item, "id");
      return { wabaId, name: asString(item.name) ?? wabaId };
    });
  }

  // ── Templates ────────────────────────────────────────────────────────────────

  async createTemplate(
    wabaId: string,
    input: MetaTemplateContent & { name: string; language: string },
  ): Promise<{ id: string; status: string }> {
    assertTemplateName(input.name);
    const json = await this.postJson(this.graph(`${wabaId}/message_templates`), {
      name: input.name,
      language: input.language,
      category: input.category,
      components: templateComponents(input),
    });
    return { id: requireString(json, "id"), status: requireString(json, "status") };
  }

  /**
   * Edit an existing template in place: the ONLY correct way to submit one
   * again. Deleting and re-creating under the same name cannot work: the
   * delete is asynchronous on Meta's side and a create issued before it
   * settles is refused (error 100/2388023).
   *
   * Meta only accepts edits on APPROVED, REJECTED or PAUSED templates (a
   * PENDING one is refused with 100/2388003) and never lets `name` or
   * `language` change, so check the remote status first. `category` is only
   * accepted while the template is not APPROVED. A successful edit puts the
   * template back into review (PENDING).
   */
  async updateTemplate(
    templateId: string,
    input: MetaTemplateContent & { includeCategory: boolean },
  ): Promise<void> {
    await this.postJson(this.graph(templateId), {
      ...(input.includeCategory ? { category: input.category } : {}),
      components: templateComponents(input),
    });
  }

  /** Deletes every language variant of `name` under the WABA. */
  async deleteTemplate(wabaId: string, name: string): Promise<void> {
    assertTemplateName(name);
    const params = new URLSearchParams({ name });
    await this.requestJson(this.graph(`${wabaId}/message_templates?${params.toString()}`), {
      method: "DELETE",
    });
  }

  async listTemplates(wabaId: string, names?: string[]): Promise<MetaTemplateSummary[]> {
    const params = new URLSearchParams({
      fields: "id,name,language,status,rejected_reason",
      limit: "100",
    });
    const templates: MetaTemplateSummary[] = [];
    let url: string | null = this.graph(`${wabaId}/message_templates?${params.toString()}`);
    // ponytail: at most 10 pages (1000 templates) per WABA. Raise the cap if a
    // WABA ever holds more.
    for (let page = 0; url && page < 10; page++) {
      const json: Record<string, unknown> = await this.requestJson(url);
      const data = Array.isArray(json.data) ? json.data : [];
      for (const item of data) {
        if (!isRecord(item)) continue;
        templates.push({
          id: requireString(item, "id"),
          name: requireString(item, "name"),
          language: requireString(item, "language"),
          status: requireString(item, "status"),
          rejectedReason: asString(item.rejected_reason),
        });
      }
      const paging = isRecord(json.paging) ? json.paging : null;
      url = paging ? asString(paging.next) : null;
    }
    return names && names.length > 0 ? templates.filter((t) => names.includes(t.name)) : templates;
  }

  // ── Business profile ─────────────────────────────────────────────────────────

  async getBusinessProfile(phoneNumberId: string): Promise<MetaBusinessProfile> {
    const params = new URLSearchParams({
      fields: "about,address,description,email,profile_picture_url,websites,vertical",
    });
    const json = await this.requestJson(
      this.graph(`${phoneNumberId}/whatsapp_business_profile?${params.toString()}`),
    );
    const data = Array.isArray(json.data) && isRecord(json.data[0]) ? json.data[0] : {};
    return {
      about: asString(data.about) ?? undefined,
      description: asString(data.description) ?? undefined,
      email: asString(data.email) ?? undefined,
      websites: Array.isArray(data.websites)
        ? data.websites.filter((w): w is string => typeof w === "string")
        : undefined,
      address: asString(data.address) ?? undefined,
      vertical: asString(data.vertical) ?? undefined,
      profilePictureUrl: asString(data.profile_picture_url) ?? undefined,
    };
  }

  /** Only the provided fields are sent (Meta keeps the rest untouched). */
  async updateBusinessProfile(
    phoneNumberId: string,
    profile: MetaBusinessProfileUpdate,
  ): Promise<void> {
    const body: Record<string, unknown> = { messaging_product: "whatsapp" };
    if (profile.about !== undefined) body.about = profile.about;
    if (profile.description !== undefined) body.description = profile.description;
    if (profile.email !== undefined) body.email = profile.email;
    if (profile.websites !== undefined) body.websites = profile.websites;
    if (profile.address !== undefined) body.address = profile.address;
    if (profile.vertical !== undefined) body.vertical = profile.vertical;
    if (profile.profilePictureHandle !== undefined) {
      body.profile_picture_handle = profile.profilePictureHandle;
    }
    await this.postJson(this.graph(`${phoneNumberId}/whatsapp_business_profile`), body);
  }

  /**
   * Upload a profile photo through the Resumable Upload API and return the
   * handle to pass as `profilePictureHandle` in {@link updateBusinessProfile}.
   * The upload session belongs to the app `appId`, not to the number: the
   * number binds the handle when its profile is updated.
   */
  async uploadProfilePhoto(appId: string, data: Uint8Array, mimeType: string): Promise<string> {
    const sessionParams = new URLSearchParams({
      file_length: String(data.byteLength),
      file_type: mimeType,
    });
    const session = await this.postJson(
      this.graph(`${appId}/uploads?${sessionParams.toString()}`),
      {},
    );
    const sessionId = requireString(session, "id"); // "upload:<...>"

    // The data leg uses OAuth (not Bearer) auth and a file_offset header.
    const res = await fetch(this.graph(sessionId), {
      method: "POST",
      headers: {
        Authorization: `OAuth ${this.accessToken}`,
        file_offset: "0",
      },
      body: new Uint8Array(data),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      throw toMetaCloudApiError(json, res.status, res.statusText);
    }
    return requireString(isRecord(json) ? json : {}, "h");
  }
}
