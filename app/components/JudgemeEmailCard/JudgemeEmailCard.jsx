/* eslint-disable react/prop-types */
import { useEffect } from "react";
import { useFetcher, useSearchParams } from "react-router";

const BADGE = {
  NOT_CONNECTED: { tone: "neutral", label: "Not connected" },
  ACTIVE: { tone: "success", label: "Connected" },
  DISABLED: { tone: "warning", label: "Paused" },
  REVOKED: { tone: "critical", label: "Reconnect needed" },
};

/** Why connecting didn't work, from the address Judge.me Email's approval page came back to. */
const CONNECT_PROBLEM = {
  denied: "Judge.me Email wasn't connected because access wasn't approved.",
  wrong_store: "A different store was approved in Judge.me Email. Open Judge.me Email in this store, then connect again.",
  failed: "Judge.me Email couldn't be connected. Please try again.",
};

/** What happened to the last order, by the result saved for it (app/lib/judgeme/delivery.server.js). */
const LAST_ORDER = {
  accepted: "Sent to your flow.",
  duplicate: "Sent to your flow.",
  no_flow: "Sent, but no flow is turned on for it.",
  no_contact: "Not sent to a flow: the customer isn't a contact in Judge.me Email.",
  cannot_receive: "Not sent to a flow: the customer doesn't accept marketing emails.",
  no_email: "Not sent: the order has no email address.",
  no_email_access: "Not sent: EmbedUp couldn't read the customer's email address. Please contact support.",
  refused: "Not sent: Judge.me Email didn't accept it. Please contact support.",
  failed: "Not sent: Judge.me Email or Shopify didn't answer after several tries.",
};

/** Connect or disconnect the store's Judge.me Email. `view` is JudgemeView (app/lib/judgeme/connection.server.js). */
const JudgemeEmailCard = ({ view, isSupportAgent }) => {
  const fetcher = useFetcher();
  const [searchParams] = useSearchParams();
  const answer = fetcher.data;
  const authorizeUrl = answer?.authorizeUrl;

  // The approval page can't be shown inside Shopify admin's frame, so it replaces the whole page.
  useEffect(() => {
    if (authorizeUrl) window.open(authorizeUrl, "_top");
  }, [authorizeUrl]);

  const isConnected = view.status === "ACTIVE" || view.status === "DISABLED";
  // Stays busy after the answer to Connect, until the approval page has replaced this one.
  const isBusy = fetcher.state !== "idle" || Boolean(authorizeUrl);

  let problem;
  if (answer) {
    if (!answer.success) problem = answer.intent === "judgeme-disconnect" ? "Judge.me Email couldn't be disconnected. Please try again." : CONNECT_PROBLEM.failed;
  } else if (!isConnected) {
    problem = CONNECT_PROBLEM[searchParams.get("judgeme_email")];
  }

  const send = (intent) => fetcher.submit({ intent }, { method: "post" });

  return (
    <s-section>
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-heading>Judge.me Email</s-heading>
          <s-badge tone={BADGE[view.status].tone}>{BADGE[view.status].label}</s-badge>
        </s-stack>

        {problem && <s-banner tone="critical">{problem}</s-banner>}
        {view.status === "DISABLED" && (
          <s-banner tone="warning">EmbedUp is turned off in Judge.me Email, so orders aren&apos;t sent. Turn it on again under Connected apps in Judge.me Email.</s-banner>
        )}
        {view.status === "REVOKED" && !problem && (
          <s-banner tone="warning">Judge.me Email no longer accepts this connection, so orders aren&apos;t sent. Connect again to continue.</s-banner>
        )}

        <s-paragraph>
          Email customers who order through your EmbedUp components on other websites, for example to welcome them to your store.
        </s-paragraph>
        {view.status === "ACTIVE" && (
          <s-paragraph>
            In Judge.me Email, create a flow and choose “Order from an embedded store” as its trigger. No emails are sent until the flow is on.
          </s-paragraph>
        )}
        {isConnected && LAST_ORDER[view.lastEventResult] && (
          <s-paragraph color="subdued">
            Last order, {new Date(view.lastEventAt).toLocaleString()}: {LAST_ORDER[view.lastEventResult]}
          </s-paragraph>
        )}
        <s-paragraph color="subdued">
          For each of these orders, EmbedUp sends Judge.me Email the customer&apos;s email address, the order number, total and items, and the component and affiliate names.
        </s-paragraph>

        {isSupportAgent ? (
          <s-paragraph color="subdued">Only the merchant can connect or disconnect Judge.me Email, from their Shopify admin.</s-paragraph>
        ) : (
          <s-stack direction="inline">
            {isConnected ? (
              <s-button onClick={() => send("judgeme-disconnect")} loading={isBusy || undefined}>
                Disconnect
              </s-button>
            ) : (
              <s-button variant="primary" onClick={() => send("judgeme-connect")} loading={isBusy || undefined}>
                {view.status === "REVOKED" ? "Connect again" : "Connect"}
              </s-button>
            )}
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
};

export default JudgemeEmailCard;
