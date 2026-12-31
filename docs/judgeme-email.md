# Judge.me Email integration

A merchant connects their Judge.me Email account on the Settings page. After that, every order placed through an EmbedUp
component on another website is sent to Judge.me Email as an event, which can start one of the merchant's email flows.

Judge.me's API reference is at <https://emails.judge.me/docs/app/v1>, and the machine-readable version at
<https://api.emails.judge.me/api/app/v1/openapi.json>.

## Settings

| Setting | Value |
| --- | --- |
| `JUDGEME_EMAIL_CLIENT_ID` | From the app created at emails.judge.me |
| `JUDGEME_EMAIL_CLIENT_SECRET` | From the same place. It also signs Judge.me's webhooks |
| `INTEGRATION_TOKEN_KEY` | Encrypts the saved tokens: 64 hex characters, from `openssl rand -hex 32` |
| `JUDGEME_EMAIL_SHOPS` | Optional. Comma-separated `*.myshopify.com` stores that may connect. Empty means every store |

Without the first three, the integration is off and the card isn't shown. Use a different key and a different Judge.me app
on each server. Changing `INTEGRATION_TOKEN_KEY` makes the saved tokens unreadable, and every store has to connect again.

## Setting up a server

1. In the app at emails.judge.me, tick only the `write_events` scope and add the callback address
   `<SHOPIFY_APP_URL>/integrations/judgeme-email/callback`.
2. In Shopify's Dev Dashboard, open **API access → Protected customer data** and check that the **Email** field is approved.
   Without it Shopify refuses to give the customer's address and nothing can be sent. No new access scope is needed.
   Apps installed only on development stores don't need the approval.
3. Add the settings, deploy the migration (`prisma migrate deploy`, part of `npm run setup`) and restart the app.

To try it on one store first, set `JUDGEME_EMAIL_SHOPS` to that store.

## How it works

1. **Connect.** Settings sends the merchant to Judge.me's approval page (OAuth with PKCE). The callback checks that the
   approved store is the store that asked, saves the encrypted token, declares the event and registers the webhooks.
2. **An order arrives.** The `orders/create` webhook saves the order as before, then adds a row to `JudgemeEmailEvent`. A
   problem here never affects the order.
3. **Sending.** A timer in the server looks for due rows every 30 seconds. The first try is one minute after the order, so
   a new customer has time to reach Judge.me's contacts. Later tries follow after 5 minutes, 30 minutes, 2 hours and
   6 hours. The row is then deleted, and the result is shown on the card.
4. **Disconnect.** The button, or uninstalling EmbedUp, ends the connection at Judge.me and deletes it here. When the
   merchant pauses or deletes EmbedUp in Judge.me Email, a webhook updates the card.

The code is in `app/lib/judgeme/`: `api` (Judge.me's API), `connection` (connect and disconnect), `delivery` (sending),
`events` (the event and its details), `webhook` and `secretBox` (encryption).

## Rules to keep in mind when you change it

- **Never rename an event key or a detail key.** Merchants' live flows and emails use them. Names and examples may change.
- **Increase `EVENTS_VERSION`** whenever `EVENT_DEFINITIONS` changes, so connected stores get the new list.
- **Never save or log the customer's email address.** It is read from Shopify at the moment of sending.
- **Ask Judge.me only for `write_events`.** Asking for a scope that isn't ticked in their portal fails with `invalid_scope`.
- **No old orders.** Only orders placed after connecting, and less than 24 hours old, are sent.
- **Only the merchant connects or disconnects.** Support Hub agents see the card without its button, and the server
  refuses the action too.

## When a merchant says no email was sent

The card shows what happened to the last order:

| The card says | Meaning |
| --- | --- |
| Sent to your flow | Judge.me accepted it. The rest is in Judge.me Email |
| No flow is turned on for it | The merchant has no active flow with this trigger |
| The customer isn't a contact | Judge.me doesn't know this address. Events never add contacts |
| The customer doesn't accept marketing emails | Judge.me may not email this customer |
| Couldn't read the customer's email address | The **Email** field isn't approved in Shopify. See step 2 above |

Server log lines start with `[judgeme-email]`. If the card is missing although the settings are there, look for a line that
says the connection can't be read: the migration wasn't deployed. Run `npm run setup` and restart the app.

## Tests

`npm test` includes `app/lib/judgeme/judgeme.test.js`. It needs no database and never contacts Judge.me.
