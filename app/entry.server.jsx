import { PassThrough } from "stream";
import { renderToPipeableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { isbot } from "isbot";
import { addDocumentResponseHeaders, unauthenticated } from "./shopify.server";
import { startJudgemeSender } from "./lib/judgeme/delivery.server";
import { finishSupportRequestLog, supportPageHeaders } from "./lib/support/access.server";
import { startSupportLogUpkeep } from "./lib/support/hubLogs.server";
import { hideStorePassInServerLog } from "./lib/support/serverLog.server";
import { supportRequestInstrumentation } from "./lib/support/scope.server";

export const streamTimeout = 5000;

// Every request runs in its own scope, which support mode uses to log each request once and send the log to the Support
// Hub afterwards (app/lib/support/scope.server.js). Outside support mode it does nothing.
export const instrumentations = [supportRequestInstrumentation];

// Support mode: send the log rows still waiting and delete old ones, now and once a day (nothing without a hub), and keep
// store passes out of the server's own request log.
startSupportLogUpkeep();
hideStorePassInServerLog();

// Judge.me Email: send waiting orders in the background (nothing unless the integration is set up).
startJudgemeSender((shop) => unauthenticated.admin(shop));

export default async function handleRequest(
  request,
  responseStatusCode,
  responseHeaders,
  reactRouterContext,
) {
  addDocumentResponseHeaders(request, responseHeaders);
  // Support mode pages are never framed or, for the page with the store pass in its address, cached.
  supportPageHeaders(request, responseHeaders);
  const userAgent = request.headers.get("user-agent");
  const callbackName = isbot(userAgent ?? "") ? "onAllReady" : "onShellReady";

  const response = await new Promise((resolve, reject) => {
    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={reactRouterContext} url={request.url} />,
      {
        [callbackName]: () => {
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );
          pipe(body);
        },
        onShellError(error) {
          reject(error);
        },
        onError(error) {
          responseStatusCode = 500;
          console.error(error);
        },
      },
    );

    // Automatically timeout the React renderer after 6 seconds, which ensures
    // React has enough time to flush down the rejected boundary contents
    setTimeout(abort, streamTimeout + 1000);
  });

  await finishSupportRequestLog(request, response.status);
  return response;
}

// Data requests (client navigations, form submissions, fetchers): the support mode log gets their status here.
export async function handleDataRequest(response, { request }) {
  await finishSupportRequestLog(request, response.status);
  return response;
}
