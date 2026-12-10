# meta-whatsapp

A TypeScript client for Meta's WhatsApp Cloud API. It sends messages, reads webhooks, manages numbers and templates, and runs Embedded Signup. It uses only `fetch` and Web Crypto, so it runs in Node 22+, Bun and the browser, with no dependencies.

```bash
npm install meta-whatsapp
```

## Read a webhook

```ts
import { parseMetaCloudWebhook } from "meta-whatsapp";

const { messages } = parseMetaCloudWebhook(requestBody);
// [{ from: "16505551234", type: "text", text: "Hi", messageId: "wamid.…", … }]
```

A message's `type` is `text`, `button` (a reply to a template or interactive button), `contacts`, `location`, a media type (`image`, `video`, `audio`, `document`, `sticker`) or `unsupported`. `metaType` keeps Meta's own type, so you can tell a `reaction` or a `system` notice (the customer changed number) from a message the customer wrote. A location carries `latitude` and `longitude`, plus `name` and `address` when the customer picked a place.

It never throws. A malformed entry is skipped, and a dropped message logs a warning. The result also holds `statuses`, `messageEchoes` (what the business sent from the WhatsApp Business app on its phone), `historyChunks`, `contactSyncs`, `templateStatusUpdates`, `qualityUpdates`, `nameUpdates`, `accountUpdates` and `businessCapabilityUpdates`.

Meta resends a webhook it didn't get a 200 for. The account, quality, name and template events carry `sentAt`, the time Meta sent them, and a resend repeats it. So `sentAt` plus the event tells a resend from a new event of the same kind.

Checking the `X-Hub-Signature-256` header and answering Meta's GET handshake are up to your server.

## Send a message

```ts
import { MetaCloudClient } from "meta-whatsapp";

const meta = new MetaCloudClient({ accessToken: "YOUR_TOKEN" });

const { wamid } = await meta.sendText({
  phoneNumberId: "106540352242922",
  to: "16505551234",
  text: "Hi",
});
```

`phoneNumberId` is the business number that sends. The token is a system user token or the business token from Embedded Signup. Pass `graphVersion` to pin a Graph version; the default is `v26.0`.

The client also covers:

- Messages: `sendTemplate`, `sendMedia`, `sendRequestContactInfo`, `markRead` (with an optional typing indicator).
- Media: `getMediaUrl`, then `downloadMedia`, which returns a `Uint8Array`.
- Numbers: `getPhoneNumber`, `getNumberPlatform`, `registerNumber`, `deregisterNumber`, `addPhoneNumber`, `requestVerificationCode`, `verifyCode`, `isPhoneNumberVerified`, `submitDisplayName`, `requestBusinessAppSync`.
- Accounts (WABAs): `subscribeAppToWaba`, `unsubscribeAppFromWaba`, `isAppSubscribedToWaba`, `listPhoneNumbers`, `getWaba`, `listOwnedWabas`.
- Templates: `createTemplate`, `updateTemplate`, `deleteTemplate`, `listTemplates`.
- Business profile: `getBusinessProfile`, `updateBusinessProfile`, `uploadProfilePhoto`.

## Customers who hide their phone

A customer can hide their phone number behind a WhatsApp username. Meta then sends only a business-scoped user id (BSUID), such as `US.13491208655302741918`. The parser files those customers under `<BSUID>@bsuid` and everyone else under `<phone>@s.whatsapp.net`. To answer either one:

```ts
import { metaAddressing, metaDestination } from "meta-whatsapp";

const destination = metaDestination({ remoteJid: "US.13491208655302741918@bsuid" });
if (destination) {
  await meta.sendText({ phoneNumberId, ...metaAddressing(destination), text: "Hi" });
}
```

`metaDestination` returns null when there is nothing to send to.

## Errors

A Graph error throws `MetaCloudApiError` with Meta's `code`, `subcode` and the HTTP status in `httpStatus`. When Meta sent no code, `code` is `NO_META_CODE` (-1), never the HTTP status, because 0 and 10 are real Meta auth codes.

`classifyMetaError(error)` turns any thrown error into one coarse kind: `OUTSIDE_WINDOW`, `INVALID_RECIPIENT`, `RATE_LIMITED`, `TEMPLATE_UNAVAILABLE`, `PAYMENT_ISSUE`, `AUTH`, `NUMBER_UNAVAILABLE`, `TRANSIENT` and a few more. `classifyMetaErrorCode(code)` does the same for a code from a failed status webhook. Anything it does not know is `UNKNOWN`.

## Connect a customer's number with Embedded Signup

In the browser, open Meta's window from a click:

```ts
import { loadEmbeddedSignup, runEmbeddedSignup } from "meta-whatsapp/embedded-signup";

const config = { appId: "123", configId: "456", graphVersion: "v26.0", locale: "en_US" };

loadEmbeddedSignup(config); // when your dialog opens, so the click is not blocked as a popup
const signup = await runEmbeddedSignup(config); // { code, wabaId, phoneNumberId }
```

It rejects with `EmbeddedSignupCancelled` (the person closed the window), `EmbeddedSignupBlocked` (the Facebook SDK did not load) or `EmbeddedSignupFailed` (Meta reported an error, in `metaMessage`). The number may stay on the WhatsApp Business app on the phone.

Send `signup` to your server and finish there. The code expires 5 minutes after Meta issues it.

```ts
import { completeEmbeddedSignup } from "meta-whatsapp";

const done = await completeEmbeddedSignup(
  { appId: "123", appSecret: "YOUR_APP_SECRET", graphVersion: "v26.0" },
  signup,
);
// { accessToken, wabaId, phoneNumberId, number, platform }
```

This trades the code for the business token, checks the number is on the account the person picked, reads it, subscribes your app to its webhooks, and registers it on Cloud API when Meta has not. A number that stays on the WhatsApp Business app is never registered.

To refuse a number before your app is subscribed to it (the customer's plan is full, the number belongs to another account), pass `beforeSubscribe`. It gets the same object the call returns. Throw to stop: your error comes back unchanged, and nothing is subscribed or registered.

```ts
await completeEmbeddedSignup(app, signup, {
  beforeSubscribe: async ({ number }) => {
    if (await planIsFull()) throw new PlanFullError(number.displayPhoneNumber);
  },
});
```

Store `done.accessToken`: it is the token that sends for this number. On failure it throws `EmbeddedSignupError` with a `step` (`exchange`, `number`, `subscribe`, `register`) and a `reason` (`meta_error`, `number_not_on_waba`, `waba_has_no_number`, `waba_has_several_numbers`), so you can write your own message for each. Every step is safe to repeat.

The registration PIN comes from `registrationPinFor(appSecret, phoneNumberId)`: the same number always gets the same 6 digits, so nothing needs storing. If you change the app secret, every PIN changes, and the business has to reset two-step verification in WhatsApp Manager.

The app secret is only needed here. The client itself takes a token, so a worker that only sends messages never needs the secret.

## Send through another provider

Some providers accept Meta's own message body on one URL of theirs and answer in Meta's format. Point the client at it:

```ts
const meta = new MetaCloudClient({
  accessToken: "",
  passthrough: { messagesUrl: "https://provider.example/v3/message", authorization: "app-token" },
});
```

Only the messages endpoint goes there (`sendText`, `sendTemplate`, `sendMedia`, `sendRequestContactInfo`, `markRead`). Every other method throws `PassthroughUnsupportedError` before any request, because the provider's token is not a Graph token. Pass `unsupportedMessage` to choose that error's message.

## Not in this package

Reading environment variables, the 24-hour customer service window rule, mapping error kinds to your own statuses, and any text your users read. Those belong to your app.

## License

MIT
