// queue_config_review, resolved for every reader of the committed config.
//
// queue_config_review.self_land (service/card-queue-land.mjs) is checked here,
// not by workspace-scope.mjs: that file is a person's install
// (service/card-install.mjs OWNER_ONLY_PATHS), and its key check does not know
// self_land. Every reader resolves the policy through this module, so a config
// with self_land on still reviews, slots and lands as one with it off.
import { resolveQueueConfigReview as resolveScopedQueueConfigReview } from "./workspace-scope.mjs";

export function resolveQueueConfigReview(config = {}) {
  const policy = config?.queue_config_review;
  if (policy === null || typeof policy !== "object" || Array.isArray(policy) || !Object.hasOwn(policy, "self_land")) {
    return resolveScopedQueueConfigReview(config);
  }
  if (typeof policy.self_land !== "boolean") throw new Error("queue_config_review.self_land must be true or false");
  const { self_land: _selfLand, ...scoped } = policy;
  return resolveScopedQueueConfigReview({ ...config, queue_config_review: scoped });
}
