/**
 * Normalizes the `object: "whatsapp_business_account"` webhook body. Checking
 * the `X-Hub-Signature-256` header and the GET verification handshake stay
 * with the app that receives the webhook.
 *
 * Reference: https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks
 */

import { metaCustomerJids } from "./address.ts";
import type {
  MetaHistoryChat,
  MetaInboundMediaType,
  NormalizedMetaAccountUpdate,
  NormalizedMetaContactSync,
  NormalizedMetaHistoryChunk,
  NormalizedMetaMessage,
  NormalizedMetaStatus,
  ParsedMetaCloudWebhook,
} from "./types.ts";
import { asString, isRecord } from "./util.ts";

const MEDIA_TYPES: readonly MetaInboundMediaType[] = [
  "image",
  "video",
  "audio",
  "document",
  "sticker",
];

function isMediaType(type: string): type is MetaInboundMediaType {
  return (MEDIA_TYPES as readonly string[]).includes(type);
}

function emptyResult(): ParsedMetaCloudWebhook {
  return {
    messages: [],
    messageEchoes: [],
    historyChunks: [],
    contactSyncs: [],
    statuses: [],
    templateStatusUpdates: [],
    qualityUpdates: [],
    nameUpdates: [],
    accountUpdates: [],
    businessCapabilityUpdates: [],
  };
}

/** Meta timestamps are epoch-second strings; fall back to "now" when absent. */
function toMillis(value: unknown): number {
  const seconds = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(seconds) ? seconds * 1000 : Date.now();
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Per-customer identity from the webhook `contacts` block, indexed by both
 * `wa_id` (phone) and `user_id` (BSUID). */
type ContactMeta = { profileName: string | null; username: string | null };

function contactMetaFrom(value: Record<string, unknown>): Map<string, ContactMeta> {
  const contactMetaById = new Map<string, ContactMeta>();
  if (!Array.isArray(value.contacts)) return contactMetaById;
  for (const contact of value.contacts) {
    if (!isRecord(contact)) continue;
    const profile = isRecord(contact.profile) ? contact.profile : null;
    const profileName = profile ? asString(profile.name) : null;
    const username = profile ? asString(profile.username) : null;
    if (!profileName && !username) continue;
    const meta: ContactMeta = { profileName, username };
    // Index under both identities: phone-hidden customers only match by BSUID.
    const waId = asString(contact.wa_id);
    const userId = asString(contact.user_id);
    if (waId) contactMetaById.set(waId, meta);
    if (userId) contactMetaById.set(userId, meta);
  }
  return contactMetaById;
}

function phoneNumberIdOf(value: Record<string, unknown>): string | null {
  return isRecord(value.metadata) ? asString(value.metadata.phone_number_id) : null;
}

/** A phone as Meta writes it in these webhooks, with or without the "+". */
function digitsOrNull(value: string | null): string | null {
  return value?.replace(/\D/g, "") || null;
}

/** Meta's `errors[0]` on a message, status or history item, when it sent one. */
function firstErrorOf(raw: Record<string, unknown>): Record<string, unknown> | null {
  return Array.isArray(raw.errors) && isRecord(raw.errors[0]) ? raw.errors[0] : null;
}

/**
 * @param echo the business wrote it from its phone (`smb_message_echoes`), so
 *   the customer is the recipient (`to`), not the sender.
 */
function parseMessage(
  phoneNumberId: string,
  raw: Record<string, unknown>,
  contactMetaById: Map<string, ContactMeta>,
  echo = false,
): NormalizedMetaMessage | null {
  // Phone-hidden customers (WhatsApp usernames) omit the phone; the BSUID is the
  // stable fallback Meta guarantees on current webhooks.
  const from = echo ? digitsOrNull(asString(raw.to)) : asString(raw.from);
  const userId = echo
    ? asString(raw.to_user_id)
    : (asString(raw.from_user_id) ?? asString(raw.user_id));
  const messageId = asString(raw.id);
  const type = asString(raw.type);
  if ((!from && !userId) || !messageId || !type) {
    // Never silent: a dropped inbound message is a lost customer. Webhooks must
    // still answer fast, so this warns and skips instead of throwing.
    console.warn("[meta-whatsapp] dropping malformed message", {
      echo,
      phoneNumberId,
      hasFrom: Boolean(from),
      hasUserId: Boolean(userId),
      hasId: Boolean(messageId),
      hasType: Boolean(type),
    });
    return null;
  }

  const meta = contactMetaById.get(from ?? userId ?? "");
  const firstError = firstErrorOf(raw);
  const base: NormalizedMetaMessage = {
    phoneNumberId,
    from,
    userId,
    username: meta?.username ?? null,
    profileName: meta?.profileName ?? null,
    messageId,
    timestamp: toMillis(raw.timestamp),
    errorCode: firstError ? asNumber(firstError.code) : null,
    type: "unsupported",
    metaType: type,
    text: null,
    buttonPayload: null,
    mediaId: null,
    mimeType: null,
    caption: null,
    filename: null,
    contactName: null,
    contactPhones: [],
    location: null,
  };

  if (type === "text") {
    const text = isRecord(raw.text) ? asString(raw.text.body) : null;
    return { ...base, type: "text", text };
  }

  // Template quick-reply click.
  if (type === "button") {
    const button = isRecord(raw.button) ? raw.button : {};
    return {
      ...base,
      type: "button",
      text: asString(button.text),
      buttonPayload: asString(button.payload),
    };
  }

  // Interactive replies (button_reply / list_reply): same normalized shape.
  if (type === "interactive") {
    const interactive = isRecord(raw.interactive) ? raw.interactive : {};
    const reply = isRecord(interactive.button_reply)
      ? interactive.button_reply
      : isRecord(interactive.list_reply)
        ? interactive.list_reply
        : null;
    if (!reply) return { ...base, type: "unsupported" };
    return {
      ...base,
      type: "button",
      text: asString(reply.title),
      buttonPayload: asString(reply.id),
    };
  }

  // Contact card. Meta delivers structured contacts, not a raw vCard; the
  // first entry is the one that counts.
  if (type === "contacts") {
    const contact = Array.isArray(raw.contacts) ? raw.contacts[0] : undefined;
    if (!isRecord(contact)) return { ...base, type: "unsupported" };
    const name = isRecord(contact.name) ? asString(contact.name.formatted_name) : null;
    const phones: string[] = [];
    if (Array.isArray(contact.phones)) {
      for (const phone of contact.phones) {
        if (!isRecord(phone)) continue;
        const number = asString(phone.phone) ?? asString(phone.wa_id);
        if (number) phones.push(number);
      }
    }
    if (phones.length === 0) return { ...base, type: "unsupported" };
    return { ...base, type: "contacts", contactName: name, contactPhones: phones };
  }

  if (type === "location") {
    const location = isRecord(raw.location) ? raw.location : {};
    const latitude = asNumber(location.latitude);
    const longitude = asNumber(location.longitude);
    if (latitude === null || longitude === null) return { ...base, type: "unsupported" };
    return {
      ...base,
      type: "location",
      location: {
        latitude,
        longitude,
        name: asString(location.name),
        address: asString(location.address),
      },
    };
  }

  if (isMediaType(type)) {
    const media = isRecord(raw[type]) ? raw[type] : {};
    return {
      ...base,
      type,
      mediaId: asString(media.id),
      mimeType: asString(media.mime_type),
      caption: asString(media.caption),
      filename: asString(media.filename),
    };
  }

  return { ...base, type: "unsupported" };
}

function parseStatus(
  phoneNumberId: string,
  raw: Record<string, unknown>,
): NormalizedMetaStatus | null {
  const wamid = asString(raw.id);
  const status = asString(raw.status);
  if (!wamid || !status) return null;
  if (status !== "sent" && status !== "delivered" && status !== "read" && status !== "failed") {
    return null;
  }
  const firstError = firstErrorOf(raw);
  const pricing = isRecord(raw.pricing) ? raw.pricing : null;
  const pricingCategory = pricing ? asString(pricing.category) : null;
  const pricingType = pricing ? asString(pricing.type) : null;
  return {
    phoneNumberId,
    wamid,
    status,
    timestamp: toMillis(raw.timestamp),
    recipientId: asString(raw.recipient_id),
    errorCode: firstError && typeof firstError.code === "number" ? firstError.code : null,
    errorMessage: firstError ? (asString(firstError.message) ?? asString(firstError.title)) : null,
    recipientUserId: asString(raw.recipient_user_id),
    pricing:
      pricingCategory && pricingType ? { category: pricingCategory, type: pricingType } : null,
  };
}

/**
 * One chat of a history chunk as evidence that it happened: how many messages,
 * between which dates, once per address the customer may write from. The
 * messages themselves stop here.
 */
function summarizeHistoryThread(thread: Record<string, unknown>): MetaHistoryChat[] {
  const context = isRecord(thread.context) ? thread.context : {};
  const jids = metaCustomerJids(
    digitsOrNull(asString(thread.id) ?? asString(context.wa_id)),
    asString(context.user_id),
  );
  if (jids.length === 0 || !Array.isArray(thread.messages)) return [];

  let messageCount = 0;
  let oldestTimestamp = Infinity;
  let newestTimestamp = 0;
  for (const message of thread.messages) {
    const seconds = isRecord(message) ? Number(message.timestamp) : NaN;
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    messageCount++;
    oldestTimestamp = Math.min(oldestTimestamp, seconds);
    newestTimestamp = Math.max(newestTimestamp, seconds);
  }
  if (messageCount === 0) return [];
  return jids.map((remoteJid) => ({ remoteJid, messageCount, oldestTimestamp, newestTimestamp }));
}

function parseHistoryChunk(
  phoneNumberId: string,
  raw: Record<string, unknown>,
): NormalizedMetaHistoryChunk {
  const firstError = firstErrorOf(raw);
  const metadata = isRecord(raw.metadata) ? raw.metadata : {};
  const chats: MetaHistoryChat[] = [];
  if (Array.isArray(raw.threads)) {
    for (const thread of raw.threads) {
      if (isRecord(thread)) chats.push(...summarizeHistoryThread(thread));
    }
  }
  return {
    phoneNumberId,
    chats,
    // Meta: "A value of 100 indicates that synchronization is complete."
    finished: firstError !== null || Number(metadata.progress) === 100,
    errorCode: firstError ? (asNumber(firstError.code) ?? 0) : null,
  };
}

/**
 * Normalize a raw Cloud API webhook body. Malformed entries are skipped rather
 * than thrown, so the webhook can always answer 200 quickly.
 */
export function parseMetaCloudWebhook(body: unknown): ParsedMetaCloudWebhook {
  const result = emptyResult();
  if (!isRecord(body) || !Array.isArray(body.entry)) return result;

  for (const entry of body.entry) {
    if (!isRecord(entry)) continue;
    const wabaId = asString(entry.id);
    if (!wabaId || !Array.isArray(entry.changes)) continue;
    // When Meta sent the entry. A redelivery repeats it; a new event of the same kind does not.
    const entryTime = asNumber(entry.time);
    const sentAt = entryTime === null ? null : entryTime * 1000;

    for (const change of entry.changes) {
      if (!isRecord(change)) continue;
      const value = isRecord(change.value) ? change.value : null;
      if (!value) continue;

      switch (change.field) {
        case "messages": {
          const phoneNumberId = phoneNumberIdOf(value);
          if (!phoneNumberId) break;

          const contactMetaById = contactMetaFrom(value);

          if (Array.isArray(value.messages)) {
            for (const raw of value.messages) {
              if (!isRecord(raw)) continue;
              const message = parseMessage(phoneNumberId, raw, contactMetaById);
              if (message) result.messages.push(message);
            }
          }
          if (Array.isArray(value.statuses)) {
            for (const raw of value.statuses) {
              if (!isRecord(raw)) continue;
              const status = parseStatus(phoneNumberId, raw);
              if (status) result.statuses.push(status);
            }
          }
          break;
        }

        // A number that stays on the WhatsApp Business app: what the business
        // sends from its phone comes back here.
        case "smb_message_echoes": {
          const phoneNumberId = phoneNumberIdOf(value);
          if (!phoneNumberId || !Array.isArray(value.message_echoes)) break;
          const contactMetaById = contactMetaFrom(value);
          for (const raw of value.message_echoes) {
            if (!isRecord(raw)) continue;
            const echo = parseMessage(phoneNumberId, raw, contactMetaById, true);
            if (echo) result.messageEchoes.push(echo);
          }
          break;
        }

        // That number's chats from before it connected. Meta also sends recent
        // media under this field, in `messages` / `message_echoes` instead of
        // `history`: those are old messages too, and they stop here.
        case "history": {
          const phoneNumberId = phoneNumberIdOf(value);
          if (!phoneNumberId || !Array.isArray(value.history)) break;
          for (const raw of value.history) {
            if (isRecord(raw)) result.historyChunks.push(parseHistoryChunk(phoneNumberId, raw));
          }
          break;
        }

        case "smb_app_state_sync": {
          const phoneNumberId = phoneNumberIdOf(value);
          if (!phoneNumberId || !Array.isArray(value.state_sync)) break;
          const contacts: NormalizedMetaContactSync["contacts"] = [];
          for (const raw of value.state_sync) {
            if (!isRecord(raw) || raw.type !== "contact" || raw.action !== "add") continue;
            const contact = isRecord(raw.contact) ? raw.contact : {};
            const name = asString(contact.full_name) ?? asString(contact.first_name);
            const pushedAt = isRecord(raw.metadata) ? Number(raw.metadata.timestamp) : NaN;
            const savedAt = Number.isFinite(pushedAt) && pushedAt > 0 ? pushedAt : null;
            const jids = metaCustomerJids(
              digitsOrNull(asString(contact.phone_number)),
              asString(contact.user_id),
            );
            for (const remoteJid of jids) contacts.push({ remoteJid, name, savedAt });
          }
          if (contacts.length > 0) result.contactSyncs.push({ phoneNumberId, contacts });
          break;
        }

        case "message_template_status_update": {
          const event = asString(value.event);
          if (!event) break;
          result.templateStatusUpdates.push({
            wabaId,
            sentAt,
            event,
            templateId:
              asString(value.message_template_id) ??
              (typeof value.message_template_id === "number"
                ? String(value.message_template_id)
                : null),
            templateName: asString(value.message_template_name),
            templateLanguage: asString(value.message_template_language),
            reason: asString(value.reason),
          });
          break;
        }

        case "phone_number_quality_update": {
          const event = asString(value.event);
          if (!event) break;
          result.qualityUpdates.push({
            wabaId,
            sentAt,
            displayPhoneNumber: asString(value.display_phone_number),
            event,
            currentLimit: asString(value.current_limit),
          });
          break;
        }

        case "phone_number_name_update": {
          const decision = asString(value.decision);
          if (!decision) break;
          result.nameUpdates.push({
            wabaId,
            sentAt,
            displayPhoneNumber: asString(value.display_phone_number),
            decision,
            requestedName: asString(value.requested_verified_name),
            rejectionReason: asString(value.rejection_reason),
          });
          break;
        }

        case "account_update": {
          const event = asString(value.event);
          if (!event) break;
          const banInfo = isRecord(value.ban_info) ? value.ban_info : null;
          const wabaInfo = isRecord(value.waba_info) ? value.waba_info : null;
          const disconnection = isRecord(value.disconnection_info)
            ? value.disconnection_info
            : null;
          result.accountUpdates.push({
            wabaId: (wabaInfo ? asString(wabaInfo.waba_id) : null) ?? wabaId,
            event,
            sentAt,
            displayPhoneNumber: asString(value.display_phone_number),
            banState: banInfo ? asString(banInfo.waba_ban_state) : null,
            disconnectionReason: disconnection ? asString(disconnection.reason) : null,
          });
          break;
        }

        case "business_capability_update": {
          result.businessCapabilityUpdates.push({
            wabaId,
            timestamp: toMillis(entry.time),
            maxDailyConversationPerPhone: asNumber(value.max_daily_conversation_per_phone),
            maxPhoneNumbersPerWaba: asNumber(value.max_phone_numbers_per_waba),
            maxDailyConversationsPerBusiness: asString(value.max_daily_conversations_per_business),
            raw: value,
          });
          break;
        }

        default:
          // A field this parser does not read yet: ignore it.
          break;
      }
    }
  }

  return result;
}

/**
 * Whether an `account_update` event means the WABA can no longer send, which a
 * caller should treat as a ban of every number under it.
 */
export function isMetaAccountBanEvent(update: NormalizedMetaAccountUpdate): boolean {
  if (update.event === "DISABLED_UPDATE") {
    return update.banState === "DISABLE" || update.banState === "SCHEDULE_FOR_DISABLE";
  }
  return update.event === "ACCOUNT_VIOLATION" || update.event === "ACCOUNT_DELETED";
}
