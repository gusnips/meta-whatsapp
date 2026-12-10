/**
 * Meta WhatsApp Cloud API types: client config, Graph API results and the
 * normalized shapes `parseMetaCloudWebhook` returns.
 *
 * Reference: https://developers.facebook.com/docs/whatsapp/cloud-api
 */

// ─── Config ───────────────────────────────────────────────────────────────────

/**
 * Sends a number's messages through another provider that accepts Meta's own
 * message body on one URL and answers in Meta's shape (a "passthrough"). Only
 * the messages endpoint goes there: every other call needs Graph, so the client
 * refuses it with {@link PassthroughUnsupportedError} before any request.
 */
export interface MessagesPassthrough {
  /** Where message bodies are posted, in place of Graph's `/{phone-number-id}/messages`. */
  messagesUrl: string;
  /** The `Authorization` header value, sent exactly as given. */
  authorization: string;
  /** Message of the error thrown for a Graph-only call. A default English one is used when absent. */
  unsupportedMessage?: string;
}

export interface MetaCloudClientConfig {
  /** A system user token or the business token Embedded Signup returned. Sent as `Bearer`. */
  accessToken: string;
  /** Graph API version, for example `v26.0`. Defaults to {@link DEFAULT_GRAPH_VERSION}. */
  graphVersion?: string;
  passthrough?: MessagesPassthrough;
}

/** What only the app's own credentials can do: trade an Embedded Signup code. */
export interface MetaAppCredentials {
  appId: string;
  appSecret: string;
  graphVersion?: string;
}

// ─── Client results ───────────────────────────────────────────────────────────

export interface MetaPhoneNumberInfo {
  verifiedName: string;
  displayPhoneNumber: string;
  qualityRating: string | null;
  messagingTier: string | null;
  /** Review status of the current name (`name_status`). */
  nameStatus: string | null;
  /** A later name change still in review or refused; null when none is in flight. */
  newDisplayName: string | null;
  newNameStatus: string | null;
}

/**
 * Where a number lives. `onBusinessApp`: it stays on the WhatsApp Business app
 * on a phone and answers by the API too (Meta calls this coexistence).
 * `registered`: it already sends through Cloud API, so `registerNumber` must
 * not run.
 */
export interface MetaNumberPlatform {
  registered: boolean;
  onBusinessApp: boolean;
}

export interface MetaWabaPhoneNumber {
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  nameStatus: string | null;
  status: string | null;
}

/** A template button, in Meta's vocabulary (uppercase, as Graph expects it). */
export interface MetaTemplateButton {
  type: "QUICK_REPLY" | "URL";
  text: string;
  /** URL buttons only. */
  url?: string;
  /** Quick replies only: echoed back in the click webhook. The text is sent when absent. */
  payload?: string;
}

/**
 * The reviewable content of a message template: everything Meta reviews again
 * on a submit. Shared by create (which adds the fixed `name` and `language`)
 * and edit, so both build the same `components` payload.
 */
export interface MetaTemplateContent {
  /** Meta category, uppercase (MARKETING | UTILITY | AUTHENTICATION). */
  category: string;
  /** Positional body ({{1}}..{{n}}). */
  bodyText: string;
  footerText?: string;
  buttons?: MetaTemplateButton[];
  /** example.body_text values, one per positional parameter. */
  bodyExamples: string[];
}

export interface MetaTemplateSummary {
  id: string;
  name: string;
  language: string;
  status: string;
  rejectedReason?: string | null;
}

export interface MetaBusinessProfile {
  about?: string;
  description?: string;
  email?: string;
  websites?: string[];
  address?: string;
  vertical?: string;
  profilePictureUrl?: string;
}

export interface MetaBusinessProfileUpdate {
  about?: string;
  description?: string;
  email?: string;
  websites?: string[];
  address?: string;
  vertical?: string;
  /** Resumable-upload handle from `MetaCloudClient.uploadProfilePhoto`. */
  profilePictureHandle?: string;
}

// ─── Embedded Signup ──────────────────────────────────────────────────────────

/** What Embedded Signup hands the browser: a 5-minute code and the account picked. */
export interface EmbeddedSignupResult {
  code: string;
  wabaId: string;
  /** Meta may leave it out for a number that stays on the WhatsApp Business app. */
  phoneNumberId?: string | null;
}

// ─── Normalized webhook events ────────────────────────────────────────────────

export type MetaInboundMediaType = "image" | "video" | "audio" | "document" | "sticker";

/** A shared location (type `location`). `name` and `address` come only when the
 * customer picked a place, not a bare pin. */
export interface MetaLocation {
  latitude: number;
  longitude: number;
  name: string | null;
  address: string | null;
}

/**
 * One message of a chat with a customer. Two webhooks produce it: `messages`
 * (the customer wrote) and `smb_message_echoes` (the business wrote from the
 * WhatsApp Business app on its phone). Either way `from`, `userId`, `username`
 * and `profileName` name the CUSTOMER: the sender of the first, the recipient
 * of the second.
 */
export interface NormalizedMetaMessage {
  /** The business number's Meta `phone_number_id`. */
  phoneNumberId: string;
  /** Customer wa_id (E.164 digits, no `+`). Meta omits it when the customer hides
   * their phone behind a username and the 30-day visibility window doesn't apply. */
  from: string | null;
  /** Customer BSUID (`from_user_id` / `to_user_id`, e.g. `BR.1349…`):
   * business-scoped, always present on current webhooks; the only identity for
   * phone-hidden customers.
   * Reference: https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids */
  userId: string | null;
  /** Customer WhatsApp username, when they adopted one. */
  username: string | null;
  /** Customer profile name, when Meta includes the contacts block. */
  profileName: string | null;
  /** Meta message id (wamid). */
  messageId: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** Meta's `errors[0].code`. 131060 on a number that stays on the WhatsApp
   * Business app: a first message Meta could not hand to the API, only to the phone. */
  errorCode: number | null;
  type: "text" | "button" | "contacts" | "location" | MetaInboundMediaType | "unsupported";
  /** Meta's own `type`, as sent (`text`, `reaction`, `system`, `request_welcome`, …).
   * Tells apart the messages `type` folds into "unsupported": a reaction or a
   * "customer changed number" notice is not the customer writing to you. */
  metaType: string;
  /** Body text (text) or the button reply title (button/interactive). */
  text: string | null;
  /** Contact cards (type contacts): first entry's formatted name. */
  contactName: string | null;
  /** Contact cards: first entry's phone numbers (`phone`, falling back to `wa_id`). */
  contactPhones: string[];
  /** Location messages: the point, plus the place's name and address when sent. */
  location: MetaLocation | null;
  /** Button payload id, for button/interactive replies. */
  buttonPayload: string | null;
  /** Media messages: the Meta media id (download via getMediaUrl + downloadMedia). */
  mediaId: string | null;
  mimeType: string | null;
  caption: string | null;
  filename: string | null;
}

/** What Meta billed for one outbound message: the status webhook's `pricing`. */
export interface MetaPricing {
  /** `marketing` | `utility` | `authentication` | `service` | … (Meta's string, kept as is). */
  category: string;
  /** `regular` = billed; `free_customer_service` / `free_entry_point` = free. */
  type: string;
}

export interface NormalizedMetaStatus {
  phoneNumberId: string;
  /** Meta message id (wamid) of the business's outbound message. */
  wamid: string;
  status: "sent" | "delivered" | "read" | "failed";
  /** Epoch milliseconds. */
  timestamp: number;
  /** Recipient wa_id. Omitted when the message was addressed by BSUID and the
   * phone isn't visible; `recipientUserId` is the stable fallback. */
  recipientId: string | null;
  /** Recipient BSUID (`recipient_user_id`). */
  recipientUserId: string | null;
  /** First error, present when status = failed. */
  errorCode: number | null;
  errorMessage: string | null;
  /** What Meta billed for the message. Rides on sent/delivered statuses. */
  pricing: MetaPricing | null;
}

export interface NormalizedMetaTemplateStatusUpdate {
  wabaId: string;
  /** When Meta sent the event (the entry's `time`, epoch ms), null when it sent none.
   * A redelivery repeats it, so it tells a resend from a new event of the same kind. */
  sentAt: number | null;
  event: string;
  templateId: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  reason: string | null;
}

/** `phone_number_quality_update`. Meta keys it by display phone number. */
export interface NormalizedMetaQualityUpdate {
  wabaId: string;
  /** When Meta sent the event (the entry's `time`, epoch ms), null when it sent none.
   * A redelivery repeats it, so it tells a resend from a new event of the same kind. */
  sentAt: number | null;
  displayPhoneNumber: string | null;
  event: string;
  /** New messaging-limit tier, when the event carries one. */
  currentLimit: string | null;
}

export interface NormalizedMetaNameUpdate {
  wabaId: string;
  /** When Meta sent the event (the entry's `time`, epoch ms), null when it sent none.
   * A redelivery repeats it, so it tells a resend from a new event of the same kind. */
  sentAt: number | null;
  displayPhoneNumber: string | null;
  decision: string;
  requestedName: string | null;
  rejectionReason: string | null;
}

export interface NormalizedMetaAccountUpdate {
  /** The WABA the event is about: `waba_info.waba_id` when Meta sends it (the
   * entry id is then the partner's business, not the WABA), else the entry id. */
  wabaId: string;
  /** When Meta sent the event (the entry's `time`, epoch ms), null when it sent none.
   * A redelivery repeats it, so it tells a resend from a new event of the same kind. */
  sentAt: number | null;
  event: string;
  displayPhoneNumber: string | null;
  banState: string | null;
  /** Why a `PARTNER_REMOVED` happened (`disconnection_info.reason`), e.g. `PRIMARY_INACTIVITY`. */
  disconnectionReason: string | null;
}

export interface NormalizedMetaBusinessCapabilityUpdate {
  wabaId: string;
  /** Epoch milliseconds from the webhook entry time, or receipt time fallback. */
  timestamp: number;
  maxDailyConversationPerPhone: number | null;
  maxPhoneNumbersPerWaba: number | null;
  maxDailyConversationsPerBusiness: string | null;
  raw: Record<string, unknown>;
}

/**
 * One chat of a history chunk, as evidence that it happened: how many messages
 * and between which dates. What was said is dropped by the parser.
 */
export interface MetaHistoryChat {
  /** `<phone>@s.whatsapp.net` or `<BSUID>@bsuid` (see `metaCustomerJid`). */
  remoteJid: string;
  messageCount: number;
  /** Unix seconds of the oldest and newest message seen in the chunk. */
  oldestTimestamp: number;
  newestTimestamp: number;
}

/**
 * One chunk of the chat history a number brings from the WhatsApp Business app
 * (`history`), reduced to per-chat evidence: the business's chats from before
 * it connected never leave the parser.
 */
export interface NormalizedMetaHistoryChunk {
  phoneNumberId: string;
  /** Each chat once per address the customer may write from. */
  chats: MetaHistoryChat[];
  /** Nothing more is coming: Meta's progress reached 100, or it sent an error. */
  finished: boolean;
  /** Why no history came. 2593109 = the business turned history sharing off. */
  errorCode: number | null;
}

/** Contacts saved in the WhatsApp Business app's address book (`smb_app_state_sync`). */
export interface NormalizedMetaContactSync {
  phoneNumberId: string;
  /** Added or edited contacts, once per address. A removed one is dropped.
   * `savedAt` is Meta's push time in Unix seconds. */
  contacts: Array<{ remoteJid: string; name: string | null; savedAt: number | null }>;
}

export interface ParsedMetaCloudWebhook {
  messages: NormalizedMetaMessage[];
  /** Sent by hand from the WhatsApp Business app, on a number that stays there. */
  messageEchoes: NormalizedMetaMessage[];
  historyChunks: NormalizedMetaHistoryChunk[];
  contactSyncs: NormalizedMetaContactSync[];
  statuses: NormalizedMetaStatus[];
  templateStatusUpdates: NormalizedMetaTemplateStatusUpdate[];
  qualityUpdates: NormalizedMetaQualityUpdate[];
  nameUpdates: NormalizedMetaNameUpdate[];
  accountUpdates: NormalizedMetaAccountUpdate[];
  businessCapabilityUpdates: NormalizedMetaBusinessCapabilityUpdate[];
}
