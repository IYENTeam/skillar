// SPDX-License-Identifier: AGPL-3.0-only
// Run only on loopback with Wrangler dev; never deploy this bridge.
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname !== "127.0.0.1" || request.method !== "POST" || url.search ||
        request.headers.has("Origin") || request.headers.get("X-Skillar-Rehearsal") !== "iyen78") {
      return new Response(null, { status: 404 });
    }
    return env.TARGET.fetch(new Request(`https://do-rehearsal.internal${url.pathname}`, request));
  },
};
