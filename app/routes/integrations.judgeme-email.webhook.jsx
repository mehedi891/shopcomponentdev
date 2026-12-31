import { handleJudgemeWebhook } from "../lib/judgeme/webhook.server";

export const loader = ({ request }) => handleJudgemeWebhook(request);
export const action = ({ request }) => handleJudgemeWebhook(request);
