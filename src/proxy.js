// Local forward proxy the browser is forced through. It resolves every host
// itself and refuses private addresses, so a scanned site cannot make the
// server call its own network (also covers redirects and DNS rebinding).
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) blocked.addSubnet(ip, bits, 'ipv4');

export async function publicAddress(host) {
  // IPv4 only: keeps the private-range check simple and complete.
  const { address } = await dns.lookup(host, { family: 4 });
  if (blocked.check(address, 'ipv4')) throw new Error(`blocked private address for ${host}`);
  return address;
}

export async function startProxy(resolve = publicAddress) {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url);
      if (u.protocol !== 'http:') throw new Error('protocol');
      const address = await resolve(u.hostname);
      const up = http.request({ host: address, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers: req.headers },
        r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      up.on('error', () => res.destroy());
      req.pipe(up);
    } catch { res.writeHead(403).end('blocked'); }
  });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => {});
    try {
      const { hostname, port } = new URL(`http://${req.url}`);
      const address = await resolve(hostname);
      const up = net.connect(Number(port || 443), address, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.write(head); up.pipe(client); client.pipe(up);
      });
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
    } catch { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
