import { describe, expect, it } from "vitest";
import { isBsuidJid, metaAddressing, metaCustomerJid, metaDestination } from "./address.ts";

describe("metaDestination", () => {
  it("resolves a phone from raw digits", () => {
    expect(metaDestination({ phoneNumber: "5541 8888-8888" })).toEqual({
      kind: "phone",
      to: "554188888888",
      jid: "554188888888@s.whatsapp.net",
    });
  });

  it("extracts digits from a phone JID when no phoneNumber is given", () => {
    expect(metaDestination({ remoteJid: "5541888888888@s.whatsapp.net" })).toEqual({
      kind: "phone",
      to: "5541888888888",
      jid: "5541888888888@s.whatsapp.net",
    });
    expect(metaDestination({ remoteJid: "5541888888888:12@s.whatsapp.net" })?.jid).toBe(
      "5541888888888@s.whatsapp.net",
    );
  });

  it("prefers phoneNumber over remoteJid (Graph's own rule: `to` wins)", () => {
    expect(metaDestination({ phoneNumber: "111", remoteJid: "222@s.whatsapp.net" })).toEqual({
      kind: "phone",
      to: "111",
      jid: "111@s.whatsapp.net",
    });
  });

  it("addresses BSUID chats by recipient and keeps their jid stable", () => {
    expect(metaDestination({ remoteJid: "BR.13491208655302741918@bsuid" })).toEqual({
      kind: "bsuid",
      recipient: "BR.13491208655302741918",
      jid: "BR.13491208655302741918@bsuid",
    });
  });

  it("lets phoneNumber win even on a bsuid jid", () => {
    expect(metaDestination({ phoneNumber: "5541888888888", remoteJid: "BR.9@bsuid" })?.kind).toBe(
      "phone",
    );
  });

  it("returns null for garbage or absent destinations", () => {
    expect(metaDestination({})).toBeNull();
    expect(metaDestination({ remoteJid: "" })).toBeNull();
    expect(metaDestination({ phoneNumber: "abc" })).toBeNull();
    expect(metaDestination({ remoteJid: "@lid" })).toBeNull();
  });

  it.each([
    "5541999998888@s.whatsapp.net",
    "5541999998888:12@s.whatsapp.net",
    "5541999998888@c.us",
    "5541999998888",
  ])("reads the phone of %s", (remoteJid) => {
    expect(metaDestination({ remoteJid })).toMatchObject({ kind: "phone", to: "5541999998888" });
  });

  it.each([
    "123456789012345@lid",
    "120363025246125486@g.us",
    "status@broadcast",
    "ig:17841400000000",
    "123@newsletter",
  ])("never turns %s into a phone number", (remoteJid) => {
    expect(metaDestination({ remoteJid })).toBeNull();
  });
});

describe("metaAddressing", () => {
  it("emits Graph addressing fields per destination kind", () => {
    const phone = metaDestination({ phoneNumber: "5541888888888" });
    const bsuid = metaDestination({ remoteJid: "BR.9@bsuid" });
    if (!phone || !bsuid) throw new Error("both destinations should resolve");
    expect(metaAddressing(phone)).toEqual({ to: "5541888888888" });
    expect(metaAddressing(bsuid)).toEqual({ recipient: "BR.9" });
  });
});

describe("metaCustomerJid", () => {
  it("files a customer under the phone when Meta shares it, else under the BSUID", () => {
    expect(metaCustomerJid("5541888888888", "BR.9")).toBe("5541888888888@s.whatsapp.net");
    expect(metaCustomerJid(null, "BR.9")).toBe("BR.9@bsuid");
    expect(metaCustomerJid(null, null)).toBeNull();
  });
});

describe("isBsuidJid", () => {
  it("matches only the @bsuid suffix", () => {
    expect(isBsuidJid("BR.1@bsuid")).toBe(true);
    expect(isBsuidJid("5541888888888@s.whatsapp.net")).toBe(false);
    expect(isBsuidJid("123@lid")).toBe(false);
    expect(isBsuidJid(null)).toBe(false);
    expect(isBsuidJid(undefined)).toBe(false);
  });
});
