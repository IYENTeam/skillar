import * as zlib from 'node:zlib';

const maxZstdBodyBytes = 16 * 1024 * 1024;

// Observe only the initial SSE event, with a bounded buffer. Do not log wire data.
function watchStart(body, started, requireSsePrefix) {
  const decoder = new TextDecoder();
  let prefix = '';
  let data = [];
  let eventType;
  let remaining = 64 * 1024;
  let watching = true;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (watching) {
        const part = chunk.subarray(0, remaining);
        remaining -= part.byteLength;
        prefix += decoder.decode(part, { stream: true });
        let end;
        while (watching && (end = prefix.indexOf('\n')) !== -1) {
          const line = prefix.slice(0, end).replace(/\r$/, '');
          prefix = prefix.slice(end + 1);
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          else if (line.startsWith('event:')) eventType = line.slice(6).replace(/^ /, '');
          else if (line === '') {
            if (data.length === 0) { eventType = undefined; continue; }
            watching = false;
            let event;
            try { event = JSON.parse(data.join('\n')); } catch { /* Not a Responses event. */ }
            if ((!eventType || eventType === 'response.created') && event?.type === 'response.created' &&
              typeof event.response?.id === 'string' && event.response.id) started();
          } else if (requireSsePrefix && !/^(?::|(?:id|retry):)/.test(line)) {
            watching = false;
          }
        }
        if (!remaining) watching = false;
        if (!watching) { prefix = ''; data = []; }
      }
      controller.enqueue(chunk);
    },
  }));
}

function parsePostBody(body, headers) {
  try {
    const encoding = new Headers(headers).get('content-encoding')?.trim().toLowerCase();
    const binary = body instanceof ArrayBuffer || body instanceof Uint8Array;
    if (encoding && encoding !== 'identity') {
      if (encoding !== 'zstd' || !binary || body.byteLength > maxZstdBodyBytes) return;
      // Inspect decoded bytes without changing the request forwarded to fetch.
      body = zlib.zstdDecompressSync(body instanceof ArrayBuffer ? new Uint8Array(body) : body, {
        maxOutputLength: maxZstdBodyBytes,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 },
      });
    }
    if (binary) {
      body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    }
    if (typeof body === 'string') return JSON.parse(body);
  } catch { /* Unrecognized wire payload. */ }
}

// Opt in only in a dedicated, single-run profile. Each invocation owns its own
// evidence callback; HTTP retries and unrelated requests cannot replace it.
export function observeResponsesFetch(fetch, endpoint, observeAttempt) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Expected an exact HTTPS Responses endpoint');
  }
  return async function (input, init) {
    const destination = input instanceof URL ? input.href : input;
    let started;
    if (destination === url.href && init?.method === 'POST') {
      const payload = parsePostBody(init.body, init.headers);
      if (payload?.stream === true) started = observeAttempt(payload);
    }
    const response = await fetch.call(this, input, init);
    if (!started || !response.ok || response.redirected || response.url !== url.href || !response.body) return response;
    const contentType = response.headers.get('content-type');
    // Some transports omit the header. The first complete SSE event must still prove start.
    if (contentType !== null && !/^text\/event-stream\s*(?:;|$)/i.test(contentType)) return response;
    const observed = new Response(watchStart(response.body, started, contentType === null), response);
    // The Response constructor does not preserve network metadata.
    return Object.defineProperties(observed, {
      url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type },
    });
  };
}
