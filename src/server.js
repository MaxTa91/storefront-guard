import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan, normalizeDomain } from './scanner.js';

const PORT = process.env.PORT || 3000;
const CODES = (process.env.ACCESS_CODES || '').split(',').map(s => s.trim()).filter(Boolean);
const PER_HOUR = Number(process.env.SCANS_PER_HOUR || 6);
const MAX_QUEUE = 5;

export function createApp({ runScan = scan, codes = CODES } = {}) {
  const app = express();
  const jobs = new Map();
  const hits = new Map();
  let chain = Promise.resolve();
  let waiting = 0;
  if (process.env.TRUST_PROXY) app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use(express.json({ limit: '2kb' }));
  app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')));

  app.post('/api/scan', (req, res) => {
    const fail = (code, error) => res.status(code).json({ error });
    const now = Date.now();
    const recent = (hits.get(req.ip) || []).filter(t => now - t < 3600_000);
    // Counts wrong access codes too, so codes cannot be guessed quickly.
    if (recent.length >= PER_HOUR) return fail(429, 'Too many tries. Please try again in an hour.');
    hits.set(req.ip, [...recent, now]);
    if (codes.length && !codes.includes(String(req.body?.code || ''))) return fail(403, 'Wrong access code.');
    let domain;
    try { domain = normalizeDomain(req.body?.domain); } catch (e) { return fail(400, e.message); }
    if (waiting >= MAX_QUEUE) return fail(503, 'The scanner is busy. Please try again in a few minutes.');

    const id = crypto.randomUUID();
    const job = { status: 'queued', step: 'Waiting for the scanner', result: null, error: null };
    jobs.set(id, job);
    setTimeout(() => jobs.delete(id), 3600_000).unref();
    waiting++;
    chain = chain.then(async () => {
      job.status = 'running';
      try {
        job.result = await runScan(domain, {}, s => { job.step = s; });
        job.status = 'done';
      } catch (e) {
        console.error(domain, e);
        job.status = 'failed';
        // Only our own short messages reach the visitor.
        job.error = /^(Could not|This )/.test(e.message) ? e.message : 'The scan did not finish. Please try again.';
      } finally { waiting--; }
    });
    res.status(202).json({ id });
  });

  app.get('/api/scan/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    return job ? res.json(job) : res.status(404).json({ error: 'This result has expired.' });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!CODES.length && process.env.NODE_ENV === 'production') { console.error('Set ACCESS_CODES before running in production.'); process.exit(1); }
  createApp().listen(PORT, () => console.log(`Storefront Guard on http://localhost:${PORT}`));
}
