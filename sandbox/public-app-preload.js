// Public-app guard, loaded from the image (Hub P2, H8): the entrypoint starts the ANA server as
//   node --require /usr/local/lib/ana/public-app-preload.js server.js
// so the guard holds whatever copy of server.js the ANA folder has — folders made from an older image, or
// moved in from elsewhere, have no guard of their own. It sits in front of every HTTP server in the process but
// acts only on connections to the ANA server's port 8809 (the k8s template fixes PORT=8809). The app on 3000 is
// never touched, even if this file reaches its process: there the Hub's X-ANA-Public-App mark is normal.
// Covers 'request', 'checkContinue', 'checkExpectation', 'upgrade' and 'connect' — every way a request comes in.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Next to this file in the image; one level up in the repository (tests).
const near = path.join(__dirname, 'public-app-guard.js');
const { createPublicAppGuard } = require(fs.existsSync(near) ? near : path.join(__dirname, '..', 'public-app-guard.js'));

const refuse = createPublicAppGuard(process.env);
const GUARD_PORT = Number(process.env.ANA_GUARD_PORT || 8809);   // a fixed port, not $PORT: the app gets PORT=3000

if (refuse && !http.Server.prototype.__anaPublicAppGuard) {
  const emit = http.Server.prototype.emit;
  const BODY = 'forbidden\n';
  http.Server.prototype.emit = function (ev, req, resOrSocket) {
    if ((ev === 'request' || ev === 'checkContinue' || ev === 'checkExpectation' || ev === 'upgrade' || ev === 'connect')
      && req && req.socket && req.socket.localPort === GUARD_PORT && refuse(req)) {
      if (ev === 'upgrade' || ev === 'connect') {
        resOrSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${BODY.length}\r\nConnection: close\r\n\r\n${BODY}`);
      } else {
        resOrSocket.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
        resOrSocket.end(BODY);
      }
      return true;
    }
    return emit.apply(this, arguments);
  };
  Object.defineProperty(http.Server.prototype, '__anaPublicAppGuard', { value: true });
}
