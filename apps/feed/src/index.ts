// b2-feed: every 10 minutes, the pool transactions since the last run as one
// chunk of the delta feed (feed.ts). No public route; it logs nothing (an
// error could carry the RPC's URL). Without the FEED_RPC_URL secret it does
// nothing.

import { runFeed, type FeedEnv } from "./feed.ts";

export default {
  async scheduled(_controller: unknown, env: FeedEnv, context: { waitUntil(promise: Promise<unknown>): void }): Promise<void> {
    if (!env.FEED_RPC_URL?.trim()) return;
    context.waitUntil(runFeed(env, Date.now()).catch(() => undefined));
  },
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
};
