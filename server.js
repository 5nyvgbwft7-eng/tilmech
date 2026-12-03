// Тилмеч + Лугат — Finik төлөм сервери
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Signer } from '@mancho.devs/authorizer';

const ENV = process.env;
const BASE = ENV.FINIK_BASE || 'https://api.acquiring.averspay.kg';
const PAY_PATH = ENV.FINIK_PATH || '/v1/payment';
const API_KEY = ENV.FINIK_API_KEY || '';
const ACCOUNT_ID = ENV.FINIK_ACCOUNT_ID || '';
function secret(envName, file) {
  const v = (ENV[envName] || '').replace(/\\n/g, '\n');
  if (v) return v;
  try { return fs.readFileSync('/etc/secrets/' + file, 'utf8'); } catch { return ''; }
}
const PRIVATE_KEY = secret('FINIK_PRIVATE_KEY', 'finik_private.pem');
const FINIK_PUBLIC_KEY = secret('FINIK_PUBLIC_KEY', 'finik_server_public.pem');
const SELF_URL = (ENV.SELF_URL || '').replace(/\/$/, '');           // https://tilmech-pay.onrender.com
const SITE_URL = (ENV.SITE_URL || 'https://tilmech.online').replace(/\/$/, '');
const ADMIN_TOKEN = ENV.ADMIN_TOKEN || '';
const DATA_DIR = ENV.DATA_DIR || './data';
const PORT = ENV.PORT || 10000;
const PLANS = { m: { amount: 599, days: 31, ky: '1 ай', ru: '1 месяц' }, h: { amount: 1999, days: 153, ky: '5 ай', ru: '5 месяцев' }, y: { amount: 3099, days: 366, ky: '12 ай', ru: '12 месяцев' } };

// ---------- tiny JSON store ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = { users: {}, pending: {}, done: {}, log: [], acc: {}, tok: {}, devAcc: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch {}
let saveT = null;
function save() { clearTimeout(saveT); saveT = setTimeout(() => { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); }, 200); }
function flush() { try { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error(e); } }
['SIGTERM', 'SIGINT'].forEach(sg => process.on(sg, () => { clearTimeout(saveT); flush(); process.exit(0); }));
function log(type, data) { db.log.push({ t: Date.now(), type, data }); if (db.log.length > 500) db.log.splice(0, db.log.length - 500); save(); console.log(type, JSON.stringify(data)); }

// ---------- helpers ----------
const DEV_RE = /^[A-Z2-9]{6}$/;
function send(res, code, obj, extra = {}) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS', ...extra });
  res.end(JSON.stringify(obj));
}
function readBody(req) { return new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); }); req.on('end', () => ok(b)); req.on('error', no); }); }

// ---------- create payment ----------
async function createPayment({ dev, plan, app, lang }) {
  const P = PLANS[plan];
  const pid = crypto.randomUUID();
  const host = new URL(BASE).host;
  const ts = Date.now().toString();
  const back = SITE_URL + (app === 'ar' ? '/arab.html' : '/') + '?paid=1';
  const body = {
    Amount: P.amount,
    CardType: 'FINIK_QR',
    PaymentId: pid,
    RedirectUrl: back,
    Lang: lang === 'ru' ? 'ru' : 'ky',
    Data: {
      accountId: ACCOUNT_ID,
      name_en: 'Tilmech Premium',
      webhookUrl: SELF_URL + '/api/webhook',
      description: (lang === 'ru' ? 'Премиум Тилмеч · ' + P.ru : 'Тилмеч Премиум · ' + P.ky) + ' · ID ' + dev
    }
  };
  const requestData = {
    httpMethod: 'POST',
    path: PAY_PATH,
    headers: { Host: host, 'x-api-key': API_KEY, 'x-api-timestamp': ts },
    queryStringParameters: undefined,
    body
  };
  const signature = await new Signer(requestData).sign(PRIVATE_KEY);
  const r = await fetch(BASE + PAY_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'x-api-timestamp': ts, signature },
    body: JSON.stringify(body),
    redirect: 'manual'
  });
  let url = r.headers.get('location');
  if (!url && r.status >= 200 && r.status < 300) { try { const j = await r.json(); url = j.url || j.paymentUrl || j.Location; } catch {} }
  if (!url) { const txt = await r.text().catch(() => ''); log('pay_error', { status: r.status, txt: txt.slice(0, 400) }); throw new Error('finik ' + r.status); }
  db.pending[pid] = { dev, plan, app, amount: P.amount, t: Date.now() };
  save();
  log('pay_created', { pid, dev, plan });
  return url;
}

// ---------- accounts ----------
const NAME_RE = /^[\p{L}\p{N} ._-]{2,30}$/u;
const lname = n => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const fails = {};
function accOf(token) { const k = db.tok[token]; return k ? db.acc[k] : null; }
function devPrem(dev) { return (db.users[dev] || {}).premUntil || 0; }
function linkDev(a, dev) {
  if (!DEV_RE.test(dev || '')) return;
  db.devAcc[dev] = lname(a.name);
  if (!a.devs.includes(dev)) a.devs.push(dev);
  a.premUntil = Math.max(a.premUntil || 0, devPrem(dev));
}
function newToken(a) { const t = crypto.randomBytes(24).toString('hex'); db.tok[t] = lname(a.name); a.tokens.push(t); if (a.tokens.length > 20) delete db.tok[a.tokens.shift()]; return t; }
function pub(a, t) { return { name: a.name, premUntil: a.premUntil || 0, photo: a.photo || null, prog: a.prog || {}, token: t }; }
function premOf(dev) { const k = db.devAcc[dev]; const a = k && db.acc[k]; return Math.max(devPrem(dev), a ? a.premUntil || 0 : 0); }

// ---------- grant premium ----------
function grant(dev, plan) {
  const u = db.users[dev] || (db.users[dev] = { premUntil: 0, pays: [] });
  const from = Math.max(Date.now(), u.premUntil || 0);
  u.premUntil = from + PLANS[plan].days * 864e5;
  u.pays.push({ plan, t: Date.now() });
  const k = db.devAcc[dev], a = k && db.acc[k];
  if (a) { a.premUntil = Math.max(Date.now(), a.premUntil || 0) + PLANS[plan].days * 864e5; }
  save();
}

// ---------- webhook ----------
async function webhook(req, raw) {
  let body = {};
  try { body = JSON.parse(raw || '{}'); } catch {}
  let verified = null;
  if (FINIK_PUBLIC_KEY) {
    try {
      const headers = { Host: req.headers.host };
      for (const [k, v] of Object.entries(req.headers)) if (k.startsWith('x-api-')) headers[k] = v;
      const u = new URL(req.url, 'http://x');
      const qs = u.search ? Object.fromEntries(u.searchParams) : null;
      const requestData = { httpMethod: 'POST', path: u.pathname, headers, queryStringParameters: qs, body };
      verified = await new Signer(requestData).verify(FINIK_PUBLIC_KEY, req.headers['signature'] || '');
    } catch (e) { verified = false; log('verify_error', { e: String(e) }); }
  }
  const status = String(body.status || '').toLowerCase();
  const tx = String(body.transactionId || body.id || '');
  const pid = String((body.fields && (body.fields.paymentId || body.fields.PaymentId)) || body.paymentId || '');
  log('webhook', { status, tx, pid, amount: body.amount, verified });
  if (verified === false) return;                       // signature present but wrong → ignore
  if (!/succe/.test(status)) return;
  if (tx && db.done[tx]) return;                        // duplicate delivery
  const p = db.pending[pid];
  if (!p) { log('webhook_unknown_pid', { pid }); return; }  // secret pid must match
  if (Number(body.amount) && Number(body.amount) + 0.01 < p.amount) { log('webhook_amount', { pid, amount: body.amount }); return; }
  grant(p.dev, p.plan);
  if (tx) db.done[tx] = pid;
  delete db.pending[pid];
  save();
  log('granted', { dev: p.dev, plan: p.plan });
}

// ---------- server ----------
http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (u.pathname === '/' || u.pathname === '/health') return send(res, 200, { ok: true, configured: !!(API_KEY && ACCOUNT_ID && PRIVATE_KEY && SELF_URL), verify: !!FINIK_PUBLIC_KEY });
    if (u.pathname === '/api/pay' && req.method === 'POST') {
      const j = JSON.parse(await readBody(req) || '{}');
      if (!DEV_RE.test(j.dev || '') || !PLANS[j.plan]) return send(res, 400, { error: 'bad request' });
      const url = await createPayment(j);
      return send(res, 200, { url });
    }
    if (u.pathname === '/api/status' && req.method === 'GET') {
      const dev = u.searchParams.get('dev') || '';
      if (!DEV_RE.test(dev)) return send(res, 400, { error: 'bad dev' });
      return send(res, 200, { premUntil: premOf(dev) });
    }
    if (u.pathname === '/api/register' && req.method === 'POST') {
      const j = JSON.parse(await readBody(req) || '{}');
      const name = String(j.name || '').trim().replace(/\s+/g, ' '), k = lname(name);
      if (!NAME_RE.test(name)) return send(res, 400, { error: 'name' });
      if (String(j.pw || '').length < 4) return send(res, 400, { error: 'pw' });
      if (db.acc[k]) return send(res, 409, { error: 'taken' });
      const salt = crypto.randomBytes(12).toString('hex');
      const a = db.acc[k] = { name, salt, hash: hashPw(j.pw, salt), premUntil: 0, devs: [], tokens: [], photo: null, prog: {}, t: Date.now() };
      linkDev(a, j.dev); const t = newToken(a); save(); log('register', { name, dev: j.dev });
      return send(res, 200, pub(a, t));
    }
    if (u.pathname === '/api/login' && req.method === 'POST') {
      const j = JSON.parse(await readBody(req) || '{}');
      const k = lname(j.name), a = db.acc[k], f = fails[k] || (fails[k] = { n: 0, t: 0 });
      if (f.n >= 5 && Date.now() - f.t < 60000) return send(res, 429, { error: 'wait' });
      if (!a || hashPw(j.pw || '', a.salt) !== a.hash) { f.n++; f.t = Date.now(); return send(res, 401, { error: 'bad' }); }
      f.n = 0; linkDev(a, j.dev); const t = newToken(a); save(); log('login', { name: a.name, dev: j.dev });
      return send(res, 200, pub(a, t));
    }
    if (u.pathname === '/api/me' && req.method === 'GET') {
      const a = accOf(u.searchParams.get('token') || ''); if (!a) return send(res, 401, { error: 'auth' });
      return send(res, 200, pub(a));
    }
    if (u.pathname === '/api/sync' && req.method === 'POST') {
      const j = JSON.parse(await readBody(req) || '{}'); const a = accOf(j.token || ''); if (!a) return send(res, 401, { error: 'auth' });
      if (j.app === 'en' || j.app === 'ar') { const st = JSON.stringify(j.prog || {}); if (st.length < 400000) { a.prog = a.prog || {}; a.prog[j.app] = j.prog; } }
      if (typeof j.photo === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(j.photo) && j.photo.length < 120000) a.photo = j.photo;
      if (j.photo === '') a.photo = null;
      linkDev(a, j.dev); save();
      return send(res, 200, { ok: true, premUntil: a.premUntil || 0 });
    }
    if (u.pathname === '/api/logout' && req.method === 'POST') {
      const j = JSON.parse(await readBody(req) || '{}'); const a = accOf(j.token || '');
      if (a) { delete db.tok[j.token]; a.tokens = a.tokens.filter(x => x !== j.token); if (db.devAcc[j.dev] === lname(a.name)) delete db.devAcc[j.dev]; save(); }
      return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/webhook' && req.method === 'POST') {
      const raw = await readBody(req);
      send(res, 200, { ok: true });               // Finik: answer 200 at once
      webhook(req, raw).catch(e => log('webhook_error', { e: String(e) }));
      return;
    }
    if (u.pathname === '/api/admin' && ADMIN_TOKEN && u.searchParams.get('token') === ADMIN_TOKEN) {
      const dev = u.searchParams.get('grant'), plan = u.searchParams.get('plan');
      if (dev && DEV_RE.test(dev) && PLANS[plan]) { grant(dev, plan); log('admin_grant', { dev, plan }); }
      const rn = u.searchParams.get('reset'), np = u.searchParams.get('pw');
      if (rn && np && np.length >= 4 && db.acc[lname(rn)]) { const a = db.acc[lname(rn)]; a.salt = crypto.randomBytes(12).toString('hex'); a.hash = hashPw(np, a.salt); a.tokens.forEach(t => delete db.tok[t]); a.tokens = []; save(); log('admin_reset', { name: a.name }); }
      const users = Object.entries(db.users).map(([d, v]) => ({ dev: d, until: new Date(v.premUntil).toISOString().slice(0, 10), pays: v.pays.length }));
      const accounts = Object.values(db.acc).map(a => ({ name: a.name, until: a.premUntil ? new Date(a.premUntil).toISOString().slice(0, 10) : '-', devs: a.devs.join(' ') }));
      return send(res, 200, { accounts, users, pending: Object.keys(db.pending).length, log: db.log.slice(-40).reverse() });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    log('error', { e: String(e) });
    send(res, 500, { error: 'server' });
  }
}).listen(PORT, () => console.log('tilmech-pay on', PORT));
