// 마이심복 관리자 → 기사 메시지 API
// - Upstash Redis REST (visit.js 와 동일 방식) — 키: mysim:msgs (JSON 배열, 최신순 최대 50건)
// - 메시지 구조: { id, target, text, createdAt, readBy: [] }  (target: 'all' 또는 기사 이름)
// - GET  /api/msg?admin=1&pw=1234          -> 전체 메시지 목록(readBy 포함)
// - GET  /api/msg?driver=<이름>            -> 전체 공지 + 해당 기사 대상 메시지 (각 항목에 isRead)
// - POST /api/msg { pw, target, text }     -> 발송 (action: 'send' 또는 생략)
// - POST /api/msg { action: 'read', id, driver }
// - POST /api/msg { action: 'delete', pw, id }

const REDIS_KEY = 'mysim:msgs';
const ADMIN_PW = '1234';
const MAX_MSGS = 50;
const MAX_TEXT = 500;

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function send(res, status, body) {
  cors(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(status).send(JSON.stringify(body));
}

function cleanName(raw) {
  return String(raw == null ? '' : raw).replace(/#/g, '').replace(/\s+/g, ' ').trim()
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 20);
}

function cleanText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_TEXT);
}

function redisCfg() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  return { url: url.replace(/\/+$/, ''), token };
}

async function redis(commands) {
  const { url, token } = redisCfg();
  if (!url || !token) {
    const err = new Error('Redis 환경변수가 설정되지 않았습니다.');
    err.code = 'NO_REDIS';
    throw err;
  }
  const isPipeline = Array.isArray(commands[0]);
  const body = JSON.stringify(isPipeline ? commands : [commands]);
  const r = await fetch(url + '/pipeline', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body,
  });
  if (!r.ok) {
    const err = new Error('Redis HTTP ' + r.status);
    err.code = 'REDIS_HTTP';
    throw err;
  }
  const data = await r.json();
  if (!Array.isArray(data)) {
    const err = new Error((data && data.error) || 'Redis 응답 오류');
    err.code = 'REDIS_ERROR';
    throw err;
  }
  const out = data.map((d) => {
    if (d && typeof d === 'object' && d.error) {
      const err = new Error(d.error);
      err.code = 'REDIS_ERROR';
      throw err;
    }
    return d && typeof d === 'object' && 'result' in d ? d.result : d;
  });
  return isPipeline ? out : out[0];
}

async function loadMsgs() {
  const raw = await redis(['GET', REDIS_KEY]);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m) => m && typeof m === 'object' && m.id) : [];
  } catch (e) {
    return [];
  }
}

async function saveMsgs(list) {
  const cut = list.slice(0, MAX_MSGS);
  await redis(['SET', REDIS_KEY, JSON.stringify(cut)]);
  return cut;
}

function normalizeMsg(m) {
  return {
    id: String(m.id),
    target: String(m.target || 'all'),
    text: String(m.text || ''),
    createdAt: String(m.createdAt || ''),
    readBy: Array.isArray(m.readBy) ? m.readBy.map(String) : [],
  };
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function readBody(req) {
  if (req.body != null && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try { return JSON.parse(req.body); } catch (e) {
      const out = {};
      new URLSearchParams(req.body).forEach((v, k) => { out[k] = v; });
      return out;
    }
  }
  return {};
}

function q1(req, key) {
  const v = req.query && req.query[key];
  return Array.isArray(v) ? v[0] : v;
}

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    if (req.method === 'GET') {
      const isAdminReq = String(q1(req, 'admin') || '') === '1';
      const pw = String(q1(req, 'pw') || '');
      if (isAdminReq) {
        if (pw !== ADMIN_PW) return send(res, 403, { ok: false, error: 'BAD_PW', message: '비밀번호가 맞지 않습니다.' });
        const msgs = (await loadMsgs()).map(normalizeMsg);
        return send(res, 200, { ok: true, messages: msgs });
      }
      const driver = cleanName(q1(req, 'driver'));
      if (!driver) return send(res, 400, { ok: false, error: 'NO_DRIVER', message: '기사 이름이 필요합니다.' });
      const msgs = (await loadMsgs())
        .map(normalizeMsg)
        .filter((m) => m.target === 'all' || m.target === driver)
        .map((m) => Object.assign({}, m, { isRead: m.readBy.indexOf(driver) >= 0 }));
      return send(res, 200, { ok: true, driver, messages: msgs });
    }

    const body = readBody(req);
    const action = String(body.action || 'send').trim() || 'send';

    if (action === 'send') {
      if (String(body.pw || '') !== ADMIN_PW) return send(res, 403, { ok: false, error: 'BAD_PW', message: '비밀번호가 맞지 않습니다.' });
      const targetRaw = String(body.target == null ? 'all' : body.target).trim();
      const target = targetRaw === 'all' ? 'all' : cleanName(targetRaw);
      const text = cleanText(body.text);
      if (!target) return send(res, 400, { ok: false, error: 'NO_TARGET', message: '받을 대상을 선택해 주세요.' });
      if (!text) return send(res, 400, { ok: false, error: 'NO_TEXT', message: '메시지 내용을 입력해 주세요.' });
      const list = await loadMsgs();
      const msg = { id: genId(), target, text, createdAt: new Date().toISOString(), readBy: [] };
      list.unshift(msg);
      const saved = await saveMsgs(list);
      return send(res, 200, { ok: true, message: normalizeMsg(msg), messages: saved.map(normalizeMsg), count: saved.length });
    }

    if (action === 'read') {
      const id = String(body.id || '').trim();
      const driver = cleanName(body.driver);
      if (!id) return send(res, 400, { ok: false, error: 'NO_ID', message: '메시지 id가 필요합니다.' });
      if (!driver) return send(res, 400, { ok: false, error: 'NO_DRIVER', message: '기사 이름이 필요합니다.' });
      const list = (await loadMsgs()).map(normalizeMsg);
      const msg = list.find((m) => m.id === id);
      if (!msg) return send(res, 404, { ok: false, error: 'NOT_FOUND', message: '메시지를 찾을 수 없습니다.' });
      if (msg.readBy.indexOf(driver) < 0) msg.readBy.push(driver);
      await saveMsgs(list);
      return send(res, 200, { ok: true, id, readBy: msg.readBy });
    }

    if (action === 'delete') {
      if (String(body.pw || '') !== ADMIN_PW) return send(res, 403, { ok: false, error: 'BAD_PW', message: '비밀번호가 맞지 않습니다.' });
      const id = String(body.id || '').trim();
      if (!id) return send(res, 400, { ok: false, error: 'NO_ID', message: '메시지 id가 필요합니다.' });
      const list = (await loadMsgs()).map(normalizeMsg);
      const next = list.filter((m) => m.id !== id);
      if (next.length === list.length) return send(res, 404, { ok: false, error: 'NOT_FOUND', message: '메시지를 찾을 수 없습니다.' });
      await saveMsgs(next);
      return send(res, 200, { ok: true, id, messages: next, count: next.length });
    }

    return send(res, 400, { ok: false, error: 'BAD_ACTION', message: '지원하지 않는 action 입니다.' });
  } catch (e) {
    return send(res, e && e.code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: (e && e.code) || 'SERVER_ERROR',
      message: (e && e.message) || '서버 오류',
    });
  }
};
