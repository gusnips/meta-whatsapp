import { describe, expect, it, vi } from "vitest";
import { isMetaAccountBanEvent, parseMetaCloudWebhook } from "./webhook.ts";

describe("parseMetaCloudWebhook", () => {
  it("normalizes business capability updates", () => {
    const parsed = parseMetaCloudWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1",
          time: 1783146838,
          changes: [
            {
              field: "business_capability_update",
              value: {
                max_daily_conversation_per_phone: 250,
                max_phone_numbers_per_waba: 1,
                max_daily_conversations_per_business: "TIER_250",
              },
            },
          ],
        },
      ],
    });

    expect(parsed.businessCapabilityUpdates).toEqual([
      {
        wabaId: "waba-1",
        timestamp: 1783146838000,
        maxDailyConversationPerPhone: 250,
        maxPhoneNumbersPerWaba: 1,
        maxDailyConversationsPerBusiness: "TIER_250",
        raw: {
          max_daily_conversation_per_phone: 250,
          max_phone_numbers_per_waba: 1,
          max_daily_conversations_per_business: "TIER_250",
        },
      },
    ]);
  });

  describe("contacts messages", () => {
    function webhookWithMessage(message: Record<string, unknown>) {
      return {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "phone-number-id-1" },
                  messages: [
                    {
                      from: "5541888888888",
                      id: "wamid.inbound1",
                      timestamp: "1783146838",
                      ...message,
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
    }

    it("parses a contact card into contactName + contactPhones", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithMessage({
          type: "contacts",
          contacts: [
            {
              name: { formatted_name: "João Silva", first_name: "João" },
              phones: [
                { phone: "+55 41 99999-9999", wa_id: "5541999999999", type: "CELL" },
                { phone: "+55 41 3333-4444", type: "WORK" },
              ],
            },
          ],
        }),
      );

      expect(parsed.messages).toHaveLength(1);
      const msg = parsed.messages[0];
      expect(msg?.type).toBe("contacts");
      expect(msg?.contactName).toBe("João Silva");
      expect(msg?.contactPhones).toEqual(["+55 41 99999-9999", "+55 41 3333-4444"]);
    });

    it("falls back to wa_id when phone is absent", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithMessage({
          type: "contacts",
          contacts: [
            {
              name: { formatted_name: "Maria" },
              phones: [{ wa_id: "5541977777777" }],
            },
          ],
        }),
      );

      expect(parsed.messages[0]?.contactPhones).toEqual(["5541977777777"]);
    });

    it("uses only the first contact entry when several are shared", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithMessage({
          type: "contacts",
          contacts: [
            { name: { formatted_name: "Primeiro" }, phones: [{ phone: "5541111111111" }] },
            { name: { formatted_name: "Segundo" }, phones: [{ phone: "5541222222222" }] },
          ],
        }),
      );

      expect(parsed.messages[0]?.contactName).toBe("Primeiro");
      expect(parsed.messages[0]?.contactPhones).toEqual(["5541111111111"]);
    });

    it("marks a contacts message without phones as unsupported", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithMessage({
          type: "contacts",
          contacts: [{ name: { formatted_name: "Sem Telefone" }, phones: [] }],
        }),
      );

      expect(parsed.messages[0]?.type).toBe("unsupported");
      expect(parsed.messages[0]?.contactPhones).toEqual([]);
    });

    it("marks a contacts message with a malformed contacts array as unsupported", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithMessage({ type: "contacts", contacts: "not-an-array" }),
      );

      expect(parsed.messages[0]?.type).toBe("unsupported");
    });
  });

  describe("location messages", () => {
    function webhookWithLocation(location: unknown) {
      return {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "phone-number-id-1" },
                  messages: [
                    {
                      from: "5541888888888",
                      id: "wamid.location1",
                      timestamp: "1783146838",
                      type: "location",
                      location,
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
    }

    it("keeps a place's point, name and address", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithLocation({
          latitude: -25.4284,
          longitude: -49.2733,
          name: "Praça Tiradentes",
          address: "Centro, Curitiba - PR",
        }),
      );

      expect(parsed.messages[0]).toMatchObject({
        type: "location",
        location: {
          latitude: -25.4284,
          longitude: -49.2733,
          name: "Praça Tiradentes",
          address: "Centro, Curitiba - PR",
        },
      });
    });

    it("keeps a bare pin without name or address", () => {
      const parsed = parseMetaCloudWebhook(
        webhookWithLocation({ latitude: -25.4284, longitude: -49.2733 }),
      );

      expect(parsed.messages[0]?.location).toEqual({
        latitude: -25.4284,
        longitude: -49.2733,
        name: null,
        address: null,
      });
    });

    it("marks a location without coordinates as unsupported", () => {
      const parsed = parseMetaCloudWebhook(webhookWithLocation({ name: "Sem ponto" }));

      expect(parsed.messages[0]?.type).toBe("unsupported");
      expect(parsed.messages[0]?.location).toBeNull();
    });
  });

  describe("bsuid messages (phone-hidden username users)", () => {
    /** Like webhookWithMessage, but `from` is NOT defaulted (phone-hidden
     * senders omit it), and the contacts block is settable. */
    function bsuidWebhook(message: Record<string, unknown>, contacts?: unknown[]) {
      return {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "phone-number-id-1" },
                  ...(contacts ? { contacts } : {}),
                  messages: [{ id: "wamid.bsuid1", timestamp: "1783146838", ...message }],
                },
              },
            ],
          },
        ],
      };
    }

    it("parses a from-less message keyed by from_user_id, with username identity", () => {
      const parsed = parseMetaCloudWebhook(
        bsuidWebhook(
          { from_user_id: "BR.13491208655302741918", type: "text", text: { body: "oi" } },
          [
            {
              wa_id: "5541888888888",
              user_id: "BR.13491208655302741918",
              // Meta puts the username inside profile, next to the name.
              profile: { name: "João Silva", username: "joao.silva" },
            },
          ],
        ),
      );

      expect(parsed.messages).toHaveLength(1);
      expect(parsed.messages[0]).toMatchObject({
        phoneNumberId: "phone-number-id-1",
        from: null,
        userId: "BR.13491208655302741918",
        username: "joao.silva",
        profileName: "João Silva",
        type: "text",
        text: "oi",
      });
    });

    it("keeps both identities when Meta sends from and from_user_id together", () => {
      const parsed = parseMetaCloudWebhook(
        bsuidWebhook(
          {
            from: "5541888888888",
            from_user_id: "BR.13491208655302741918",
            type: "text",
            text: { body: "de novo com telefone visível" },
          },
          [{ wa_id: "5541888888888", user_id: "BR.13491208655302741918" }],
        ),
      );

      expect(parsed.messages[0]).toMatchObject({
        from: "5541888888888",
        userId: "BR.13491208655302741918",
        profileName: null,
        username: null,
      });
    });

    it("falls back to raw user_id when from_user_id is absent", () => {
      const parsed = parseMetaCloudWebhook(
        bsuidWebhook({ user_id: "BR.99", type: "text", text: { body: "hey" } }),
      );

      expect(parsed.messages[0]?.userId).toBe("BR.99");
      expect(parsed.messages[0]?.from).toBeNull();
    });

    it("warns (never silently drops) when no sender identity exists", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const parsed = parseMetaCloudWebhook(
          bsuidWebhook({ type: "text", text: { body: "ghost" } }),
        );
        expect(parsed.messages).toHaveLength(0);
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    });

    it("reads recipient_user_id on statuses as the BSUID fallback", () => {
      const parsed = parseMetaCloudWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "phone-number-id-1" },
                  statuses: [
                    {
                      id: "wamid.out1",
                      status: "delivered",
                      timestamp: "1783146840",
                      recipient_user_id: "BR.13491208655302741918",
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      expect(parsed.statuses).toHaveLength(1);
      expect(parsed.statuses[0]).toMatchObject({
        wamid: "wamid.out1",
        status: "delivered",
        recipientId: null,
        recipientUserId: "BR.13491208655302741918",
      });
    });
  });

  describe("status pricing and errors", () => {
    const statusWebhook = (status: Record<string, unknown>) =>
      parseMetaCloudWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "phone-number-id-1" },
                  statuses: [{ id: "wamid.out1", timestamp: "1783146840", ...status }],
                },
              },
            ],
          },
        ],
      });

    it("keeps what Meta billed (category + type) from a sent status", () => {
      const parsed = statusWebhook({
        status: "sent",
        pricing: {
          billable: false,
          pricing_model: "PMP",
          category: "service",
          type: "free_customer_service",
        },
      });
      expect(parsed.statuses[0]?.pricing).toEqual({
        category: "service",
        type: "free_customer_service",
      });
    });

    it("leaves pricing null when Meta sends none (failed statuses)", () => {
      const parsed = statusWebhook({
        status: "failed",
        errors: [{ code: 131047, title: "Re-engagement message" }],
      });
      expect(parsed.statuses[0]).toMatchObject({
        pricing: null,
        errorCode: 131047,
        errorMessage: "Re-engagement message",
      });
    });
  });

  // A number that stays on the WhatsApp Business app on a phone. The payloads
  // are Meta's own examples from the webhook reference of each field.
  describe("a number that stays on the WhatsApp Business app", () => {
    const metadata = { display_phone_number: "15550783881", phone_number_id: "106540352242922" };

    function webhook(field: string, value: Record<string, unknown>) {
      return {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "102290129340398",
            changes: [{ field, value: { messaging_product: "whatsapp", metadata, ...value } }],
          },
        ],
      };
    }

    it("reads a message sent from the phone as one of the thread of who it was sent to", () => {
      const parsed = parseMetaCloudWebhook(
        webhook("smb_message_echoes", {
          contacts: [{ wa_id: "16505551234", user_id: "US.13491208655302741918" }],
          message_echoes: [
            {
              from: "15550783881",
              to: "+16505551234",
              to_user_id: "US.13491208655302741918",
              id: "wamid.echo1",
              timestamp: "1739321024",
              type: "text",
              text: { body: "Here's the info you requested!" },
            },
          ],
        }),
      );

      expect(parsed.messages).toEqual([]);
      expect(parsed.messageEchoes).toHaveLength(1);
      expect(parsed.messageEchoes[0]).toMatchObject({
        phoneNumberId: "106540352242922",
        from: "16505551234",
        userId: "US.13491208655302741918",
        messageId: "wamid.echo1",
        timestamp: 1739321024000,
        type: "text",
        text: "Here's the info you requested!",
      });
    });

    it("keeps a phone message to someone who hides their phone, by their user id", () => {
      const parsed = parseMetaCloudWebhook(
        webhook("smb_message_echoes", {
          message_echoes: [
            {
              from: "15550783881",
              to_user_id: "US.13491208655302741918",
              id: "wamid.echo2",
              timestamp: "1739321024",
              type: "image",
              image: { id: "1234567890", mime_type: "image/jpeg", caption: "Olha" },
            },
          ],
        }),
      );

      expect(parsed.messageEchoes[0]).toMatchObject({
        from: null,
        userId: "US.13491208655302741918",
        type: "image",
        mediaId: "1234567890",
        caption: "Olha",
      });
    });

    it("reduces a history chunk to who and when, and drops what was said", () => {
      const parsed = parseMetaCloudWebhook(
        webhook("history", {
          history: [
            {
              metadata: { phase: 0, chunk_order: 1, progress: 55 },
              threads: [
                {
                  id: "16505551234",
                  context: { wa_id: "16505551234", user_id: "US.13491208655302741918" },
                  messages: [
                    {
                      from: "15550783881",
                      id: "wamid.h1",
                      timestamp: "1739230955",
                      type: "text",
                      text: { body: "a private chat" },
                      history_context: { status: "READ" },
                    },
                    {
                      from: "16505551234",
                      id: "wamid.h2",
                      timestamp: "1739230970",
                      type: "media_placeholder",
                      history_context: { status: "PLAYED" },
                    },
                  ],
                },
                {
                  context: { user_id: "US.10293847561029384756" },
                  messages: [{ from: "15550783881", id: "wamid.h3", timestamp: "1739230999" }],
                },
                { id: "12125557890", messages: [] },
              ],
            },
          ],
        }),
      );

      expect(parsed.historyChunks).toEqual([
        {
          phoneNumberId: "106540352242922",
          finished: false,
          errorCode: null,
          chats: [
            {
              remoteJid: "16505551234@s.whatsapp.net",
              messageCount: 2,
              oldestTimestamp: 1739230955,
              newestTimestamp: 1739230970,
            },
            // The same chat under the user id: once Meta stops sharing the
            // phone, that person writes from this address.
            {
              remoteJid: "US.13491208655302741918@bsuid",
              messageCount: 2,
              oldestTimestamp: 1739230955,
              newestTimestamp: 1739230970,
            },
            {
              remoteJid: "US.10293847561029384756@bsuid",
              messageCount: 1,
              oldestTimestamp: 1739230999,
              newestTimestamp: 1739230999,
            },
          ],
        },
      ]);
      expect(JSON.stringify(parsed)).not.toContain("a private chat");
    });

    it("knows the history ended: the last chunk, or the business declined to share it", () => {
      const last = parseMetaCloudWebhook(
        webhook("history", {
          history: [{ metadata: { phase: 2, chunk_order: 9, progress: 100 }, threads: [] }],
        }),
      );
      expect(last.historyChunks[0]).toMatchObject({ finished: true, errorCode: null, chats: [] });

      const declined = parseMetaCloudWebhook(
        webhook("history", {
          history: [
            {
              errors: [
                {
                  code: 2593109,
                  title:
                    "History sync is turned off by the business from the WhatsApp Business App",
                },
              ],
            },
          ],
        }),
      );
      expect(declined.historyChunks[0]).toMatchObject({ finished: true, errorCode: 2593109 });
    });

    it('never treats the old media Meta sends under "history" as a new message', () => {
      const parsed = parseMetaCloudWebhook(
        webhook("history", {
          messages: [
            {
              from: "16505551234",
              id: "wamid.old-media",
              timestamp: "1738796547",
              type: "image",
              image: { id: "24230790383178626", mime_type: "image/jpeg" },
            },
          ],
        }),
      );

      expect(parsed.messages).toEqual([]);
      expect(parsed.messageEchoes).toEqual([]);
      expect(parsed.historyChunks).toEqual([]);
    });

    it("reads the saved contacts, and skips the ones the business removed", () => {
      const parsed = parseMetaCloudWebhook(
        webhook("smb_app_state_sync", {
          state_sync: [
            {
              type: "contact",
              contact: {
                full_name: "Pablo Morales",
                first_name: "Pablo",
                phone_number: "16505551234",
                user_id: "US.13491208655302741918",
              },
              action: "add",
              metadata: { timestamp: "1739321024" },
            },
            {
              type: "contact",
              contact: { phone_number: "12125557890" },
              action: "remove",
              metadata: { timestamp: "1739321025" },
            },
          ],
        }),
      );

      expect(parsed.contactSyncs).toEqual([
        {
          phoneNumberId: "106540352242922",
          contacts: [
            { remoteJid: "16505551234@s.whatsapp.net", name: "Pablo Morales", savedAt: 1739321024 },
            {
              remoteJid: "US.13491208655302741918@bsuid",
              name: "Pablo Morales",
              savedAt: 1739321024,
            },
          ],
        },
      ]);
    });

    it("reads which account was unplugged from waba_info, not from the entry id", () => {
      const parsed = parseMetaCloudWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "2949482758682047",
            time: 1739212624,
            changes: [
              {
                field: "account_update",
                value: {
                  event: "PARTNER_REMOVED",
                  waba_info: { waba_id: "102290129340398", owner_business_id: "2329417887457253" },
                  disconnection_info: { reason: "PRIMARY_INACTIVITY", initiated_by: "SYSTEM" },
                },
              },
            ],
          },
        ],
      });

      expect(parsed.accountUpdates).toEqual([
        {
          wabaId: "102290129340398",
          sentAt: 1739212624000,
          event: "PARTNER_REMOVED",
          displayPhoneNumber: null,
          banState: null,
          disconnectionReason: "PRIMARY_INACTIVITY",
        },
      ]);
    });

    it("keeps no send time when Meta sent none", () => {
      const parsed = parseMetaCloudWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [{ field: "account_update", value: { event: "PARTNER_REMOVED" } }],
          },
        ],
      });

      expect(parsed.accountUpdates[0]?.sentAt).toBeNull();
    });

    it("keeps the error code of a message Meta handed only to the phone", () => {
      const parsed = parseMetaCloudWebhook(
        webhook("messages", {
          contacts: [{ wa_id: "16505551234", profile: { name: "Ana" } }],
          messages: [
            {
              from: "16505551234",
              id: "wamid.u1",
              timestamp: "1739321024",
              type: "unsupported",
              errors: [{ code: 131060, title: "Message unavailable" }],
            },
          ],
        }),
      );

      expect(parsed.messages[0]).toMatchObject({
        type: "unsupported",
        errorCode: 131060,
        profileName: "Ana",
      });
    });

    it.each(["reaction", "system", "request_welcome"])(
      "keeps Meta's own type of a %s message it can't normalize",
      (metaType) => {
        const parsed = parseMetaCloudWebhook(
          webhook("messages", {
            messages: [
              { from: "16505551234", id: "wamid.t1", timestamp: "1739321024", type: metaType },
            ],
          }),
        );

        expect(parsed.messages[0]).toMatchObject({ type: "unsupported", metaType });
      },
    );
  });

  describe("isMetaAccountBanEvent", () => {
    const update = (event: string, banState: string | null = null) => ({
      wabaId: "waba-1",
      sentAt: null,
      event,
      displayPhoneNumber: null,
      banState,
      disconnectionReason: null,
    });

    it("reads a disable, a violation and a deletion as a ban", () => {
      expect(isMetaAccountBanEvent(update("DISABLED_UPDATE", "DISABLE"))).toBe(true);
      expect(isMetaAccountBanEvent(update("DISABLED_UPDATE", "SCHEDULE_FOR_DISABLE"))).toBe(true);
      expect(isMetaAccountBanEvent(update("ACCOUNT_VIOLATION"))).toBe(true);
      expect(isMetaAccountBanEvent(update("ACCOUNT_DELETED"))).toBe(true);
    });

    it("does not read a lifted ban or a partner removal as a ban", () => {
      expect(isMetaAccountBanEvent(update("DISABLED_UPDATE", "REINSTATE"))).toBe(false);
      expect(isMetaAccountBanEvent(update("PARTNER_REMOVED"))).toBe(false);
    });
  });
});
