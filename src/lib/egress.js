'use strict';
// Only this proxy has an external route. Chrome has only loopback inside its
// network namespace. Resolve once, validate every A record and dial a numeric IP.
const dns = require('node:dns').promises;
const http = require('node:http');
const net = require('node:net');
const ipaddr = require('ipaddr.js');
const { listen } = require('./http');

const list = s => (s || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const deny = ['168.63.129.16/32', ...list(process.env.EGRESS_DENY)].map(c => ipaddr.parseCIDR(c));
if (deny.some(([net]) => net.kind() !== 'ipv4')) throw Error('EGRESS_DENY requires IPv4 CIDRs');
const allow = list(process.env.EGRESS_ALLOW_HOSTS);
const dashboard = process.env.PUBLIC_ORIGIN && new URL(process.env.PUBLIC_ORIGIN).hostname;
function isPublic(ip) {
  if (!net.isIPv4(ip)) return false;
  const addr = ipaddr.parse(ip);
  return addr.range() === 'unicast' && !deny.some(range => addr.match(range));
}

async function resolveHost(name, lookup = dns.resolve4) {
  name = name.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9.-]{1,253}$/.test(name) || name === dashboard || name === 'localhost' ||
      name.endsWith('.localhost') || name.endsWith('.local') ||
      (allow.length && !allow.includes(name))) throw Error('blocked host');
  const addresses = net.isIPv4(name) ? [name] : await lookup(name);
  if (!addresses.length || !addresses.every(isPublic)) throw Error('blocked address');
  return addresses[0];
}

function relay(a, b) {
  for (const [s, peer] of [[a, b], [b, a]]) {
    s.on('error', () => s.destroy());
    s.on('close', () => peer.destroy());
    s.setTimeout(60000, () => s.destroy());
    s.pipe(peer);
  }
}

function proxy(file) {
  const server = http.createServer({ headersTimeout: 10000, requestTimeout: 30000 }, async (req, res) => {
    try {
      const u = new URL(req.url);
      if (u.protocol !== 'http:' || u.username || u.password || u.port || req.method === 'CONNECT')
        throw Error('unsupported destination');
      const ip = await resolveHost(u.hostname);
      if (res.destroyed) return;
      const headers = { ...req.headers, host: u.host, connection: 'close' };
      for (const key of ['proxy-authorization', 'proxy-connection', 'upgrade', 'forwarded', 'x-forwarded-for'])
        delete headers[key];
      const out = http.request({ host: ip, port: 80, method: req.method, agent: false,
        headers, path: u.pathname + u.search }, upstream => {
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.on('error', () => res.destroy()).pipe(res);
      });
      out.setTimeout(30000, () => out.destroy());
      out.on('error', () => res.destroy());
      res.on('close', () => out.destroy());
      req.pipe(out);
    } catch { res.writeHead(403).end(); }
  });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    try {
      if (!/^[a-zA-Z0-9.-]+:443$/.test(req.url)) throw Error('invalid tunnel');
      const host = new URL('https://' + req.url).hostname;
      const ip = await resolveHost(host);
      if (client.destroyed) return;
      const upstream = net.connect(443, ip);
      upstream.on('error', () => client.destroy());
      upstream.setTimeout(12000, () => { upstream.destroy(); client.destroy(); });
      client.on('close', () => upstream.destroy());
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        relay(client, upstream);
      });
    } catch { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  const clients = new Set();
  server.on('connection', client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
  });
  server.maxConnections = 128;
  return {
    ready: listen(server, file),
    close() {
      server.close();
      for (const client of clients) client.destroy();
    }
  };
}
module.exports = { isPublic, resolveHost, proxy, relay };
