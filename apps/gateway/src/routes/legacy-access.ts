import type { GatewayRoute } from "./context.js";
import { handleLegacyReview } from "../access/legacy-access-queue.js";

// Keep the review dependency out of the claimant route module.
export const legacyReviewRoute: GatewayRoute = { name: "legacy-access-review", handle: (ctx) =>
  handleLegacyReview(ctx.request, ctx.response, ctx.login?.access, ctx.login?.legacyReview, ctx.login?.web?.origin,
    (status, title, body) => ctx.writeHtml(ctx.response, status, ctx.pageDocument(title, body, undefined, true), {}, true)) };
