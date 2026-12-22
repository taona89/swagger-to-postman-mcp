/**
 * Hand-written, stateful API for orders.yaml. It shares no code with the
 * generator, so it can disagree with it. `faults` switches on deliberate bugs.
 */
import http from 'node:http';

function orderProblem(body, faults) {
  if (!body || typeof body !== 'object') return 'body';
  for (const field of ['sku', 'quantity', 'channel']) if (body[field] === undefined) return field;
  if (typeof body.sku !== 'string') return 'sku';
  if (!Number.isInteger(body.quantity)) return 'quantity';
  if (body.phone !== undefined && typeof body.phone !== 'string') return 'phone';
  if (body.price !== undefined && typeof body.price !== 'number') return 'price';
  if (body.ref !== undefined && typeof body.ref !== 'string' && !Number.isInteger(body.ref)) return 'ref';
  if (faults.has('ignoresLimits')) return null;
  if (body.sku.length < 3 || body.sku.length > 12) return 'sku';
  if (body.quantity < 1 || body.quantity > 99) return 'quantity';
  if (!['web', 'store'].includes(body.channel)) return 'channel';
  if (body.phone !== undefined && !/^\+[0-9]{8,12}$/.test(body.phone)) return 'phone';
  if (body.price !== undefined && body.price <= 0) return 'price';
  return null;
}

const match0 = url => /^\/orders\/2147483647$/.test(url.pathname);

export async function startOrdersMock({ faults = [] } = {}) {
  const on = new Set(faults);
  const orders = new Map();
  let nextId = 1;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost');
      const send = (code, body) => {
        res.writeHead(code, body === undefined ? {} : { 'Content-Type': 'application/json' });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      const bad = message => send(422, { message });
      if (on.has('crashes') && req.method === 'POST' && url.pathname === '/orders') { send(500, { message: 'boom', token: 'secret-value' }); return; }
      if (on.has('leaksDatabase') && req.method === 'GET' && match0(url)) { send(404, { message: 'SQLITE_ERROR: no such column: orders.ref' }); return; }
      if (on.has('hidesCrash') && req.method === 'POST' && url.pathname === '/orders') { send(raw.includes('"quantity": 0') ? 422 : 201, { statusCode: 500, error: 'Internal Server Error' }); return; }
      if (req.headers.authorization !== 'Bearer t') { send(401, { message: 'no token' }); return; }

      if (url.pathname === '/subscriptions' && req.method === 'POST') {
        const form = new URLSearchParams(raw);
        if (!/^\S+@\S+$/.test(form.get('email') || '') || !['free', 'pro'].includes(form.get('plan'))) { bad('form'); return; }
        if (form.has('tags') && form.getAll('tags').length !== 2) { bad('tags must be repeated fields'); return; }
        send(201);
        return;
      }
      let body;
      if (raw) { try { body = JSON.parse(raw); } catch { send(400, { message: 'malformed' }); return; } }

      if (url.pathname === '/orders' && req.method === 'GET') {
        const q = url.searchParams;
        if (!on.has('ignoresMissingQuery')) {
          if (!['za', 'uk'].includes(q.get('region'))) { bad('region'); return; }
          if (q.getAll('status').join() !== 'open,paid') { bad('status'); return; }
          if (!Number.isInteger(Number(q.get('filter[min]') ?? NaN))) { bad('filter'); return; }
          let since;
          try { since = JSON.parse(q.get('since')); } catch { /* handled below */ }
          if (since?.year !== 2026) { bad('since'); return; }
        }
        send(200, [...orders.values()]);
        return;
      }
      if (url.pathname === '/orders' && req.method === 'POST') {
        const problem = orderProblem(body, on);
        if (problem) { bad(problem); return; }
        const order = { ...body, id: nextId++ };
        orders.set(order.id, order);
        send(201, order);
        return;
      }
      const match = url.pathname.match(/^\/orders\/([^/]+)(\/cancel)?$/);
      if (!match) { send(404); return; }
      if (!/^\d+$/.test(match[1])) { bad('id'); return; }
      const id = Number(match[1]);
      if (!orders.has(id) && !(match[2] && on.has('cancelsAnything'))) { send(404); return; }
      if (match[2]) { send(200); return; }
      if (req.method === 'DELETE') {
        if (typeof body?.reason !== 'string') { bad('reason'); return; }
        orders.delete(id);
        send(204);
        return;
      }
      send(200, orders.get(id));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, orders, close: () => new Promise(done => server.close(done)) };
}
