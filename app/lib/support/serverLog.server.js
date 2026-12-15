/**
 * `react-router-serve` prints the address of every request with morgan, and that can't be turned off. The address of
 * /support/enter holds the store pass, which carries the agent's name and email, so the pass is left out. Every other
 * line stays as it is.
 */
import morgan from "morgan";

/** @param {string} url */
export const withoutStorePass = (url) => (/^\/support\/enter/i.test(url) ? url.replace(/([?&]pass=)[^&]*/gi, "$1[hidden]") : url);

export function hideStorePassInServerLog() {
  morgan.token("url", (request) => withoutStorePass(request.originalUrl || request.url));
}
