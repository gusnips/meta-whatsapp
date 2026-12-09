/**
 * Customer addresses. A chat is filed either under the phone
 * (`<digits>@s.whatsapp.net`) or, for someone who hides their phone behind a
 * WhatsApp username, under a synthetic `<BSUID>@bsuid`. Graph addresses the
 * first with `to` and the second with `recipient`; the `jid` a destination
 * carries round-trips exactly to the address the chat is filed under.
 */

/** Suffix of the synthetic address for a customer known only by BSUID. */
export const BSUID_JID_SUFFIX = "@bsuid";

export function isBsuidJid(jid: string | null | undefined): boolean {
  return typeof jid === "string" && jid.endsWith(BSUID_JID_SUFFIX);
}

/**
 * The address a customer's chat is filed under: the phone JID, or
 * `<BSUID>@bsuid` for someone who hides their phone. Null when Meta sent
 * neither.
 */
export function metaCustomerJid(phone: string | null, userId: string | null): string | null {
  return metaCustomerJids(phone, userId)[0] ?? null;
}

/**
 * Every address a customer may write from later: the phone while Meta shares
 * it, the BSUID once it stops (30 days without contact). Evidence about a
 * customer is filed under both, so either one finds it.
 */
export function metaCustomerJids(phone: string | null, userId: string | null): string[] {
  const jids: string[] = [];
  if (phone) jids.push(`${phone}@s.whatsapp.net`);
  if (userId) jids.push(`${userId}${BSUID_JID_SUFFIX}`);
  return jids;
}

export type MetaDestination =
  | { kind: "phone"; to: string; jid: string }
  | { kind: "bsuid"; recipient: string; jid: string };

/** Servers a phone JID is filed under. A LID, a group or a broadcast list is not a phone. */
const PHONE_JID_SERVERS = new Set(["s.whatsapp.net", "c.us"]);

/**
 * The phone part of a JID: drops `@server` and a `:device` suffix. Empty for
 * anything that is not a phone (`123@lid`, a group, `ig:<id>`), because its
 * digits would send to whoever owns that number.
 */
function phoneOfJid(jid: string): string {
  const at = jid.indexOf("@");
  if (at !== -1 && !PHONE_JID_SERVERS.has(jid.slice(at + 1))) return "";
  const user = (at === -1 ? jid : jid.slice(0, at)).split(":")[0] ?? "";
  return /^\+?\d+$/.test(user) ? user : "";
}

/**
 * Where an outbound message goes and under which JID it must be recorded.
 * `phoneNumber` wins over `remoteJid` (Graph's own rule: `to` takes
 * precedence). Null when neither yields an address, so a caller skips instead
 * of sending to a made-up JID.
 */
export function metaDestination(input: {
  phoneNumber?: string | null;
  remoteJid?: string | null;
}): MetaDestination | null {
  const { phoneNumber, remoteJid } = input;

  if (remoteJid && !phoneNumber && isBsuidJid(remoteJid)) {
    return {
      kind: "bsuid",
      recipient: remoteJid.slice(0, -BSUID_JID_SUFFIX.length),
      jid: remoteJid,
    };
  }

  const digits = (phoneNumber ?? phoneOfJid(remoteJid ?? "")).replace(/\D/g, "");
  if (digits) {
    return { kind: "phone", to: digits, jid: `${digits}@s.whatsapp.net` };
  }
  return null;
}

/** Graph addressing fields for a destination, to spread into a `MetaCloudClient` send. */
export function metaAddressing(
  destination: MetaDestination,
): { to: string } | { recipient: string } {
  return destination.kind === "phone"
    ? { to: destination.to }
    : { recipient: destination.recipient };
}
