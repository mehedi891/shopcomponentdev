# Support Hub access

Support agents can open a store's EmbedUp from the eFoli Support Hub, without collaborator access to the store. They use
the app's own pages, outside Shopify admin, with a banner that says whose store it is. Everything they do is logged and
sent to the hub.

The contract between the hub and its apps is `INTEGRATION.md` in the `support-hub` repository. This page covers what is
specific to EmbedUp.

## Settings

| Setting | Value |
| --- | --- |
| `SUPPORT_HUB_URL` | The hub's address |
| `SUPPORT_HUB_APP_KEY` | The app's key in the hub |
| `SUPPORT_HUB_SECRET` | The secret the hub shows when the app is connected (**Apps → Connect app**) |

Without all three, support access is off and the app works as if it didn't exist. Replacing the secret ends every open
support session.

After setting them, deploy the migration (`prisma migrate deploy`, part of `npm run setup`), restart the app and press
**Test connection** in the hub.

## How a request is handled

`authenticate.admin` in `app/shopify.server.js` is the only way into support mode, so a route needs no support code:

1. A request from inside Shopify admin goes to Shopify's sign-in. The support cookie isn't even read.
2. Otherwise, a valid support cookie gives the route the store's offline `admin` and `session`.
3. Before that, `app/lib/support/access.server.js` checks the agent, the store and the rules below, and writes the log row.

## Rules to keep in mind when you change the app

- **Sign in first.** Call `authenticate.admin(request)` before reading the form in every admin loader and action. A route
  that doesn't sign in has no access check and no log.
- **Only the merchant may do some things.** Billing, coupons and anything that contacts someone as the merchant are
  refused for every agent. Add new ones to `RESERVED_ROUTES` in `access.server.js`. Today: plan changes, coupons, the
  purchase page, the AppThrive test page and deleting storefront tokens. Connecting and disconnecting Judge.me Email is
  refused in the action of `app.settings.jsx` instead, because agents may use the rest of that page.
- **A view-only agent can't send anything but GET.** Send new reads as GET. If a read must be a POST, and nothing in its
  action writes, add it to `READ_ONLY_POSTS`. Today: `/api/analytics`.
- **Loaders must not change the store for an agent.** Opening a page creates a storefront token, publishes products or
  saves a coupon in some cases. Wrap such a write in `if (!supportModeOf(auth))`.
- **`billing` and `scopes` act as the merchant.** In support mode only `billing.check()` works; the rest throws.
- **Import `useAppBridge`, `Modal` and `SaveBar` from `app/lib/appBridge.js`.** Lint enforces it. App Bridge isn't loaded
  in support mode, and this module falls back to a stand-in (`bridge.client.js`). If a page starts to use another part of
  App Bridge, add it there.
- **Don't send plain HTML forms** (or `reloadDocument`) from `/app` pages. They lack the header that says which store the
  page was drawn for, so support mode refuses them.
- **New secrets in forms** must match `SECRET_KEY` in `access.server.js`, so they are redacted in the log.

## The log

Each request is one row in `SupportAccessLog`, sent to the hub right after the request. While the hub is down the rows wait
and are sent later. Rows the hub has are deleted here after 30 days, rows it never took after 90 days, and a store's rows
when Shopify sends `shop/redact`.

## Tests

`npm test` runs the tests for support mode (`app/lib/support/*.test.js`). They need no database and no hub.
