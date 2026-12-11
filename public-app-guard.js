// Public-app guard (ANA Hub P2, contract H8): in a sandbox whose app is published through the Hub's port 8812,
// this ANA server (8809) must never be what a public request reaches — e.g. an app that proxies or fetches
// whatever it is given (SSRF). The Hub marks every public request with X-ANA-Public-App: 1, and public apps live
// on their own domain (*.bommtori.com by default), so this server refuses both. Deliberate rewriting of the
// header and Host is not stopped here (that is the app's responsibility).
//
// On only in a sandbox with an app port (ANA_APP_PORT, set by the k8s template). Always let through:
//   - kubelet probes: Host <pod IP>:8809, /api/health, no header
//   - calls inside the container: localhost / 127.0.0.1 (the agent's tools, the app supervisor)
//   - the Hub relay: Host <name>.<sandbox domain> or the pod IP
'use strict';

function hostnameOf(host) {
  const h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') > 0 ? h.indexOf(']') : undefined);   // [v6]:port
  const i = h.lastIndexOf(':');
  return i > 0 && h.indexOf(':') === i ? h.slice(0, i) : h;                                     // name:port (not bare v6)
}

function createPublicAppGuard(env = process.env) {
  if (!env.ANA_APP_PORT) return null;
  const domain = String(env.ANA_PUBLIC_APP_DOMAIN || 'bommtori.com').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  // true = refuse this request
  return function refuse(req) {
    if (req.headers['x-ana-public-app'] != null) return true;
    const name = hostnameOf(req.headers.host).replace(/\.+$/, '');
    return !!domain && (name === domain || name.endsWith('.' + domain));
  };
}

module.exports = { createPublicAppGuard, hostnameOf };
