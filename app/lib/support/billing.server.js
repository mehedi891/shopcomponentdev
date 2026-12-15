/**
 * `billing.check()` for support mode. The dashboard, component list and plans page look up the current subscription when
 * they load, and Shopify's own helper only comes with the merchant's sign-in. This asks the same question with the
 * store's offline session. It only reads: buying, changing and cancelling a plan stay with the merchant.
 */
const ACTIVE_SUBSCRIPTIONS = `#graphql
  query SupportActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        test
        status
        trialDays
        createdAt
        currentPeriodEnd
      }
    }
  }`;

/** @param {{ plans?: string[], isTest?: boolean }} [options] the same options as Shopify's `billing.check` */
export async function checkBillingReadOnly(admin, { plans, isTest = true } = {}) {
  const response = await admin.graphql(ACTIVE_SUBSCRIPTIONS);
  const { data } = await response.json();
  const appSubscriptions = (data?.currentAppInstallation?.activeSubscriptions ?? []).filter(
    (subscription) => (!plans || plans.includes(subscription.name)) && (isTest || !subscription.test),
  );
  return { hasActivePayment: appSubscriptions.length > 0, oneTimePurchases: [], appSubscriptions };
}
