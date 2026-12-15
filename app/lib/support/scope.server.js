/**
 * One scope per incoming request, shared by everything that request runs. React Router hands each loader of a page load
 * its own copy of the Request, so the Request itself can't tie them together. The scope starts in the request
 * instrumentation exported from entry.server and lives in AsyncLocalStorage. Outside support mode it stays empty.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * @typedef {object} SupportRequestScope
 * @property {Promise<unknown>} [resolution] The support access of this request, worked out once.
 * @property {Promise<number | null>} [logRowId] This request's access log row.
 * @property {number} [responseStatus] The answer's status, when a route knows it (see noteSupportResponseStatus).
 * @property {boolean} [statusLogged] The row has its final status.
 * @property {() => unknown} [afterRequest] Runs when the request is done; set when a log row was written.
 */

const storage = new AsyncLocalStorage();

/** The scope of the request being handled, or undefined outside one. @returns {SupportRequestScope | undefined} */
export const currentSupportScope = () => storage.getStore();

/** Run `fn` in a new request scope. */
export const runInSupportScope = (fn, scope = {}) => storage.run(scope, fn);

/** Exported from entry.server in `instrumentations`: wraps every request (pages, data, API routes) in a scope. */
export const supportRequestInstrumentation = {
  handler(handler) {
    handler.instrument({
      async request(handleRequest) {
        const scope = {};
        await runInSupportScope(async () => {
          await handleRequest();
          // Not awaited: the agent's answer never waits for the log.
          if (scope.afterRequest)
            Promise.resolve()
              .then(scope.afterRequest)
              .catch(() => {});
        }, scope);
      },
    });
  },
};
