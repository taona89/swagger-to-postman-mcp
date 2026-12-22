/** API where clients name their records: PUT that creates, POST that is accepted without an id, optional sign-in. */
import http from 'node:http';

const json = schema => ({ content: { 'application/json': { schema } } });
const name = { name: 'boxName', in: 'path', required: true, schema: { type: 'string' } };
const uid = { name: 'queueUid', in: 'path', required: true, schema: { type: 'string' } };
export const namedSpec = {
  openapi: '3.0.3', info: { title: 'Named', version: '1' }, servers: [{ url: 'http://localhost' }],
  security: [{ key: [] }, {}],
  components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } },
  paths: {
    '/boxes': { get: { responses: { 200: { description: 'ok', ...json({ type: 'array', items: { type: 'object', properties: { boxName: { type: 'string' } } } }) } } } },
    '/boxes/{boxName}': {
      parameters: [name],
      put: { operationId: 'createBox', requestBody: json({ type: 'object', required: ['size'], properties: { size: { type: 'integer', minimum: 1 } } }), responses: { 200: { description: 'ok' }, 400: { description: 'bad' } } },
      get: { responses: { 200: { description: 'ok' }, 404: { description: 'none' } } },
      delete: { responses: { 204: { description: 'gone' }, 404: { description: 'none' } } },
    },
    '/queues': { post: { requestBody: json({ type: 'object', required: ['uid'], properties: { uid: { type: 'string', example: 'mine' } } }), responses: { 202: { description: 'accepted', ...json({ type: 'object', properties: { taskUid: { type: 'integer' } } }) }, 400: { description: 'bad' } } } },
    '/queues/{queueUid}': { parameters: [uid], delete: { responses: { 202: { description: 'accepted' }, 404: { description: 'none' } } } },
    '/locks': { post: { responses: { 200: { description: 'ok' } } } },
  },
};

export async function startNamedMock() {
  const boxes = new Map([['mine', { size: 1 }]]);
  const queues = new Set(['mine']);
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, key: req.headers['x-key'] });
      const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
      if (req.headers['x-key'] !== undefined && req.headers['x-key'] !== 'k') { send(401); return; }
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { send(400); return; }
      const [, kind, id] = req.url.split('/');
      if (kind === 'locks') { send(200); return; }
      if (kind === 'queues' && req.method === 'POST') { if (typeof body?.uid !== 'string') { send(400); return; } queues.add(body.uid); send(202, { taskUid: 1 }); return; }
      if (kind === 'queues') { send(queues.delete(id) ? 202 : 404); return; }
      if (!id) { send(200, [...boxes.keys()].map(boxName => ({ boxName }))); return; }
      if (req.method === 'PUT') { if (!Number.isInteger(body?.size) || body.size < 1) { send(400); return; } boxes.set(id, body); send(200); return; }
      if (!boxes.has(id)) { send(404); return; }
      if (req.method === 'DELETE') { boxes.delete(id); send(204); return; }
      send(200, boxes.get(id));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, boxes, queues, requests, close: () => new Promise(done => server.close(done)) };
}
