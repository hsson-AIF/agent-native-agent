'use strict';
// ANA machine — local forwarder to a Hub that the machine cannot reach directly.
// Listens on 127.0.0.1:<port> and, for each connection, opens an SSH session to the Hub's
// server whose key is locked to a forced command (`nc -N 127.0.0.1 <hub port>`): the session's
// stdin/stdout is the Hub connection. No SSH port forwarding is used, so the key cannot be
// used for a shell, TCP or Unix-socket forwarding (see docs §8.3). One SSH master connection
// is shared by all sessions to keep requests fast.
//   env: TUNNEL_USER TUNNEL_HOST TUNNEL_PORT LOCAL_PORT TUNNEL_KEY KNOWN_HOSTS
const net = require('net');
const fs = require('fs');
const { spawn } = require('child_process');

const e = process.env;
const LOCAL_PORT = Number(e.LOCAL_PORT);
const RUN_DIR = '/run/ana-machine';
fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
const knownHosts = e.KNOWN_HOSTS && fs.existsSync(e.KNOWN_HOSTS) && fs.statSync(e.KNOWN_HOSTS).size > 0;
const sshArgs = [
  '-T', '-i', e.TUNNEL_KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
  '-o', `StrictHostKeyChecking=${knownHosts ? 'yes' : 'accept-new'}`, '-o', `UserKnownHostsFile=${e.KNOWN_HOSTS}`,
  '-o', 'ControlMaster=auto', '-o', `ControlPath=${RUN_DIR}/cm-%C`, '-o', 'ControlPersist=10m',
  '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=15',
  '-p', String(e.TUNNEL_PORT), `${e.TUNNEL_USER}@${e.TUNNEL_HOST}`,
];

const server = net.createServer((sock) => {
  const ssh = spawn('ssh', sshArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  ssh.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  sock.pipe(ssh.stdin);
  ssh.stdout.pipe(sock);
  const done = () => { sock.destroy(); if (ssh.exitCode == null) ssh.kill(); };
  sock.on('error', done);
  sock.on('close', done);
  ssh.stdin.on('error', () => {});
  ssh.on('error', (x) => { console.error('[tunnel] ssh failed to start:', x.message); done(); });
  ssh.on('exit', (code) => {
    if (code) console.error(`[tunnel] ssh exited ${code}: ${err.trim().split('\n').slice(-2).join(' | ')}`);
    sock.end();
  });
});
server.on('error', (x) => { console.error('[tunnel]', x.message); process.exit(1); });
server.listen(LOCAL_PORT, '127.0.0.1', () =>
  console.log(`[tunnel] 127.0.0.1:${LOCAL_PORT} → ssh ${e.TUNNEL_USER}@${e.TUNNEL_HOST}:${e.TUNNEL_PORT} (forced command)`));
