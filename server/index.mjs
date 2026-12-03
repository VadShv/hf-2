#!/usr/bin/env node
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const ROUTE_MAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'route-map.json'), 'utf8'));
const WEB_DIR = path.join(ROOT, 'web');
const PORT = process.env.PORT || 3360;
const ORG = 'gk51295';

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── In-memory data store for write operations ───────────────────────────
const memStore = {
  applicants: new Map(),
  vacancies: new Map(),
  tags: new Map(),
  nextId: { applicant: 90000000, vacancy: 500000, tag: 70000 },
};

// ── Session cookie (SPA expects auth) ───────────────────────────────────
app.use((req, res, next) => {
  if (!req.headers.cookie?.includes('session')) {
    res.setHeader('Set-Cookie', 'session=hf-clone-demo-token; Path=/; HttpOnly');
  }
  next();
});

// ── Auth ─────────────────────────────────────────────────────────────────
const TOKEN = 'hf-clone-demo-token';
app.post('/app/api/account/session', (req, res) => {
  const { email, password } = req.body;
  if (email && password) {
    res.json({ token: TOKEN, account: { id: 212636, email, org: ORG } });
  } else {
    res.status(401).json({ error: 'Invalid credentials' });
  }
});
app.get('/app/api/account/session', (req, res) => {
  res.json({ account: { id: 212636, email: 'demo@huntflow-clone.local', org: ORG } });
});

// ── Analytics stub (SPA telemetry) ──────────────────────────────────────
app.all('/analytics/event/*', (req, res) => res.status(200).json({ ok: true }));
app.all('/analytics/*', (req, res) => res.status(200).json({ ok: true }));

// ── Sentry stub (error tracking) ────────────────────────────────────────
app.all('/api/:version/envelope/', (req, res) => res.status(200).type('text/plain').send(''));

// ── Elixir widget (local) ───────────────────────────────────────────────
app.use('/elixir/api', express.static(path.join(WEB_DIR, 'api', 'uploads'), {
  setHeaders: (res, p) => {
    if (p.endsWith('.js')) res.set('Content-Type', 'application/javascript');
  }
}));
app.get('/elixir/api/uploads/:id', (req, res) => {
  const f = path.join(WEB_DIR, 'api', 'uploads', req.params.id);
  if (fs.existsSync(f)) return res.sendFile(f);
  res.status(404).json({ error: 'upload not found' });
});
app.all('/elixir/api/*', (req, res) => res.json({}));

// ── Enhance list responses: merge in-memory data, paginate, search ───────
function enhanceListResponse(req, data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return data;

  let items = [...data.items];
  const reqPath = req.path;

  // Merge in-memory created entities into list responses
  if (reqPath.includes('/applicants') && !reqPath.match(/\/applicant\/\d/)) {
    for (const [id, applicant] of memStore.applicants) {
      if (!items.find(i => i.id === id)) items.unshift(applicant);
    }
  } else if (reqPath.includes('/vacancies') && !reqPath.match(/\/vacancies\/\d/)) {
    for (const [id, vacancy] of memStore.vacancies) {
      if (!items.find(i => i.id === id)) items.unshift(vacancy);
    }
  } else if (reqPath.match(/\/tag[s]?$/) && !reqPath.match(/\/tag\/\d/)) {
    for (const [id, tag] of memStore.tags) {
      if (!items.find(i => i.id === id)) items.unshift(tag);
    }
  }

  // Apply search filtering
  const q = req.query.q || req.query.query || req.query.search || req.query.name;
  if (q && q.length > 0) {
    const ql = q.toLowerCase();
    items = items.filter(i => {
      const name = `${i.first_name || ''} ${i.last_name || ''} ${i.middle_name || ''} ${i.position || ''} ${i.name || ''} ${i.company || ''}`.toLowerCase();
      return name.includes(ql);
    });
  }

  // Apply status/state filtering
  const state = req.query.state || req.query.status || req.query.filter;
  if (state && state !== 'all') {
    items = items.filter(i => {
      const s = (i.state || i.status || i.workflow_state || '').toLowerCase();
      return s === state.toLowerCase();
    });
  }

  // Apply pagination
  const page = parseInt(req.query.page) || 1;
  const perPage = parseInt(req.query.per_page) || parseInt(req.query.perPage) || parseInt(req.query.limit) || 0;
  const total = items.length;
  if (perPage > 0 && (page > 1 || perPage < total)) {
    const start = (page - 1) * perPage;
    items = items.slice(start, start + perPage);
    return { ...data, items, total, page, per_page: perPage };
  }

  return { ...data, items, total };
}

// ── API routes from recorded data ───────────────────────────────────────
let apiCount = 0;
for (const [key, route] of Object.entries(ROUTE_MAP)) {
  const { method, path: apiPath, body, mimeType } = route;
  if (apiPath.includes('/account/session')) continue;

  const expressPath = '/app/api' + apiPath
    .replace(/\{id0\}/g, ':id0')
    .replace(/\{id1\}/g, ':id1')
    .replace(/\{id\}/g, ':id');

  const rewriteUrls = (str) => str
    .replace(/https:\/\/wss\.huntflow\.ru/g, 'ws://localhost:' + PORT)
    .replace(/https:\/\/huntflow\.ru/g, 'http://localhost:' + PORT)
    .replace(/wss:\/\/huntflow\.ru/g, 'ws://localhost:' + PORT)
    .replace(/https:\/\/elixir-widget\.huntflow\.ru/g, 'http://localhost:' + PORT + '/elixir')
    .replace(/wss:\/\/elixir-widget\.huntflow\.ru/g, 'ws://localhost:' + PORT + '/elixir')
    .replace(/https:\/\/sentry-new\.huntflow\.ru/g, 'http://localhost:' + PORT)
    .replace(/https:\/\/store\.huntflow\.ru/g, 'http://localhost:' + PORT);

  let responseData;
  if (body && (mimeType || '').includes('json')) {
    try {
      const parsed = JSON.parse(body);
      responseData = JSON.parse(rewriteUrls(JSON.stringify(parsed)));
    } catch { responseData = body; }
  } else if (body && (mimeType || '').includes('javascript')) {
    responseData = rewriteUrls(body);
  } else {
    responseData = body || {};
  }

  const handler = (req, res) => {
    if (mimeType?.includes('javascript')) {
      res.set('Content-Type', 'application/javascript');
      res.send(responseData);
    } else {
      const finalData = (method === 'GET') ? enhanceListResponse(req, responseData) : responseData;
      res.json(finalData);
    }
  };

  // Skip POST routes that have custom write handlers (registered later)
  const skipPost = method === 'POST' && (
    apiPath.match(/\/my\/[^/]+\/applicants$/) ||
    apiPath.match(/\/my\/[^/]+\/vacancies$/) ||
    apiPath.match(/\/my\/[^/]+\/tag$/) ||
    apiPath.match(/\/my\/[^/]+\/tag\/\{id\}$/)
  );
  if (skipPost) { apiCount++; continue; }

  if (method === 'GET') app.get(expressPath, handler);
  else if (method === 'POST') app.post(expressPath, handler);
  apiCount++;
}

// ── Stub endpoints the SPA expects but we don't have ────────────────────
app.get('/app/api/my/:org/permissions.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__permissions = {};');
});
app.get('/app/api/my/:org/feature-flags.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__featureFlags = {};');
});
app.get('/app/api/my/:org/app_init_data.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__appInitData = {};');
});
app.get('/app/api/my/:org/settings.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__settings = {};');
});
app.get('/app/api/my/:org/license-info.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__licenseInfo = {};');
});
app.get('/app/api/my/:org/account-events.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__accountEvents = {};');
});
app.get('/app/api/account/tariffs.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send('window.__tariffs = {};');
});

// ── Ay-client endpoints (baseURL /my/:org without /app/api) ─────────────
app.get('/my/:org/member_settings', (req, res) => {
  res.json({ items: [
    { id: 'dashboard', value: true },
    { id: 'extension-number', value: null },
  ]});
});
app.get('/my/:org/member_applicants_view_settings', (req, res) => {
  res.json({ items: [] });
});
app.get('/my/:org/exceeded_users', (req, res) => {
  res.json({ items: [] });
});
app.get('/my/:org/settings/invites/count', (req, res) => {
  res.json({ count: 0, items: [] });
});
app.get('/my/:org/vacancy_close_reason', (req, res) => {
  res.json({ items: [] });
});
app.get('/my/:org/vacancy_hold_reason', (req, res) => {
  res.json({ items: [] });
});

// ── WebSocket broadcast helper ───────────────────────────────────────────
function broadcastWS(type, payload) {
  const msg = JSON.stringify({ type, ...payload, ts: Date.now() });
  wss.clients.forEach(client => {
    if (client.readyState === 1) client.send(msg);
  });
}

// ── Write operations (in-memory CRUD with WebSocket broadcast) ──────────
// POST: create applicant
app.post('/app/api/my/:org/applicants', (req, res) => {
  const id = memStore.nextId.applicant++;
  const applicant = { id, ...req.body, created: new Date().toISOString() };
  memStore.applicants.set(id, applicant);
  broadcastWS('entity_created', { entity: 'applicant', id });
  res.json(applicant);
});
// POST: create vacancy
app.post('/app/api/my/:org/vacancies', (req, res) => {
  const id = memStore.nextId.vacancy++;
  const vacancy = { id, ...req.body, created: new Date().toISOString() };
  memStore.vacancies.set(id, vacancy);
  broadcastWS('entity_created', { entity: 'vacancy', id });
  res.json(vacancy);
});
// POST: create tag
app.post('/app/api/my/:org/tag', (req, res) => {
  const id = memStore.nextId.tag++;
  const tag = { id, ...req.body };
  memStore.tags.set(id, tag);
  broadcastWS('entity_created', { entity: 'tag', id });
  res.json(tag);
});
// PUT/PATCH: update applicant
app.put('/app/api/my/:org/applicant/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const existing = memStore.applicants.get(id) || {};
  const updated = { ...existing, ...req.body, id };
  memStore.applicants.set(id, updated);
  broadcastWS('entity_updated', { entity: 'applicant', id });
  res.json(updated);
});
app.patch('/app/api/my/:org/applicant/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const existing = memStore.applicants.get(id) || {};
  const updated = { ...existing, ...req.body, id };
  memStore.applicants.set(id, updated);
  broadcastWS('entity_updated', { entity: 'applicant', id });
  res.json(updated);
});
// DELETE: delete applicant
app.delete('/app/api/my/:org/applicant/:id', (req, res) => {
  const id = parseInt(req.params.id);
  memStore.applicants.delete(id);
  broadcastWS('entity_deleted', { entity: 'applicant', id });
  res.json({ ok: true, id });
});
// PUT/PATCH: update vacancy
app.put('/app/api/my/:org/vacancies/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const existing = memStore.vacancies.get(id) || {};
  const updated = { ...existing, ...req.body, id };
  memStore.vacancies.set(id, updated);
  broadcastWS('entity_updated', { entity: 'vacancy', id });
  res.json(updated);
});
app.patch('/app/api/my/:org/vacancies/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const existing = memStore.vacancies.get(id) || {};
  const updated = { ...existing, ...req.body, id };
  memStore.vacancies.set(id, updated);
  broadcastWS('entity_updated', { entity: 'vacancy', id });
  res.json(updated);
});
// Generic write: POST/PUT/PATCH/DELETE for any unmatched API path
app.post('/app/api/my/:org/*', (req, res) => {
  res.json({ ok: true, ...req.body });
});
app.put('/app/api/my/:org/*', (req, res) => {
  res.json({ ok: true, ...req.body });
});
app.patch('/app/api/my/:org/*', (req, res) => {
  res.json({ ok: true, ...req.body });
});
app.delete('/app/api/my/:org/*', (req, res) => {
  res.json({ ok: true });
});

// ── Static assets (real Huntflow CSS/JS/fonts/images) ───────────────────
app.use('/static', express.static(path.join(WEB_DIR, 'static'), {
  maxAge: '1d',
  setHeaders: (res, p) => {
    if (p.endsWith('.js')) res.set('Content-Type', 'application/javascript');
    if (p.endsWith('.css')) res.set('Content-Type', 'text/css');
  }
}));

// ── Photo service stub (placeholder avatar) ─────────────────────────────
const PLACEHOLDER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" fill="#e0e0e0"/><text x="40" y="45" font-size="28" text-anchor="middle" fill="#999">?</text></svg>';
app.get('/photo_service/*', (req, res) => {
  res.set('Content-Type', 'image/svg+xml');
  res.send(PLACEHOLDER_SVG);
});

// ── File upload handling (save to disk) ─────────────────────────────────
const UPLOAD_DIR = path.join(ROOT, 'web', 'api', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.post('/photo_service/applicant/:id/photos', (req, res) => {
  const fileId = `photo_${req.params.id}_${Date.now()}.svg`;
  const filePath = path.join(UPLOAD_DIR, fileId);
  fs.writeFileSync(filePath, PLACEHOLDER_SVG);
  res.json({ ok: true, url: `/elixir/api/uploads/${fileId}`, id: fileId });
});
app.post('/app/api/my/:org/applicant/:id/external/:eid/file', (req, res) => {
  const fileId = `file_${Date.now()}`;
  res.json({ ok: true, id: fileId, url: `/elixir/api/uploads/${fileId}` });
});
app.post('/app/api/my/:org/applicant/:id/files', (req, res) => {
  const fileId = `file_${Date.now()}`;
  res.json({ ok: true, id: fileId, url: `/elixir/api/uploads/${fileId}` });
});

// ── API catch-all: return empty JSON for unmatched API requests ──────────
app.all('/app/api/*', (req, res) => {
  console.log(`[API MISS] ${req.method} ${req.originalUrl}`);
  res.json({ items: [] });
});
app.all('/my/:org/*', (req, res) => {
  console.log(`[API MISS] ${req.method} ${req.originalUrl}`);
  res.json({ items: [] });
});

// ── SPA fallback: serve index.html for all non-API routes ───────────────
app.get('*', (req, res) => {
  if (req.path === '/' || req.path === '/app' || req.path === '/app/') {
    return res.redirect(302, `/app/my/${ORG}/applicants`);
  }
  // Return 404 for missing static files (JS/CSS chunks) instead of HTML
  if (req.path.startsWith('/static/') && (req.path.endsWith('.js') || req.path.endsWith('.css'))) {
    return res.status(404).type('text/plain').send('Not found');
  }
  const idx = path.join(WEB_DIR, 'index.html');
  if (fs.existsSync(idx)) {
    res.sendFile(idx);
  } else {
    res.status(404).json({ error: 'Not found' });
  }
});

// ── HTTP + WebSocket server on same port ────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/' });

wss.on('connection', (ws, req) => {
  console.log(`[WS] client connected from ${req?.socket?.remoteAddress}`);
  const url = req?.url || '';
  
  // Main WebSocket (wss.huntflow.ru/websocket)
  if (url.includes('/websocket')) {
    ws.send(JSON.stringify({ seq: 0, messages: [] }));
  }
  // Elixir widget WebSocket (elixir-widget.huntflow.ru/api/socket/websocket)
  else if (url.includes('/socket/websocket') || url.includes('/elixir')) {
    // Wait for phx_join messages and respond with phx_reply ok
  }
  // Generic WebSocket
  else {
    ws.send(JSON.stringify({ type: 'connected', ts: Date.now() }));
  }
  
  // Heartbeat every 30s
  const heartbeat = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      if (url.includes('/websocket')) {
        ws.send(JSON.stringify({ seq: 0, messages: [] }));
      } else {
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      }
    }
  }, 30000);
  
  ws.on('message', (msg) => {
    const text = msg.toString();
    // Handle Phoenix/Absinthe protocol messages
    if (text.startsWith('[')) {
      try {
        const data = JSON.parse(text);
        if (Array.isArray(data) && data.length >= 4) {
          const [joinRef, ref, topic, event, payload] = data;
          // Respond to phx_join with phx_reply ok
          if (event === 'phx_join') {
            ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]));
          }
          // Respond to doc (subscription) with phx_reply ok
          else if (event === 'doc') {
            ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: { data: {} } }]));
          }
          // Respond to heartbeat
          else if (event === 'heartbeat') {
            ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]));
          }
        }
      } catch {}
    }
  });
  
  ws.on('close', () => clearInterval(heartbeat));
  ws.on('error', () => clearInterval(heartbeat));
});

server.listen(PORT, () => {
  console.log(`\n  Huntflow Clone (1:1) → http://localhost:${PORT}`);
  console.log(`  API: ${apiCount} endpoints + write ops`);
  console.log(`  WebSocket: ws://localhost:${PORT}`);
  console.log(`  Static: ${WEB_DIR}/static/`);
  console.log(`  SPA: real Huntflow frontend\n`);
});
