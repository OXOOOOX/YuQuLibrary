// Only proxy this tab's transient audio stream. Never cache an authenticated
// response, forward a media URL, or handle other navigations and API calls.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function serve(event) {
  const client = event.clientId && await self.clients.get(event.clientId);
  if (!client) return new Response(null, { status: 404 });
  const { port1, port2 } = new MessageChannel();
  try {
    const { status, headers, stream } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Audio tab unavailable')), 5000);
      port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
      client.postMessage({
        kind: 'yuqu-audio-v1', path: new URL(event.request.url).pathname,
        method: event.request.method, range: event.request.headers.get('range')
      }, [port2]);
    });
    return new Response(stream, { status, headers });
  } catch {
    return new Response(null, { status: 503 });
  } finally { port1.close(); }
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && /^\/__yuqu_audio\/v1\/[0-9a-f-]{36}$/.test(url.pathname) &&
      (event.request.method === 'GET' || event.request.method === 'HEAD')) {
    event.respondWith(serve(event));
  }
});
