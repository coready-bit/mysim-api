// 마이심복 릴리스 노트 API
// - Upstash Redis REST (notices.js · approvals.js 와 동일 방식)
// - 키: mysim:releases  STRING(JSON 배열)  [{ id, date, title, body, createdAt, updatedAt }] 최신순(날짜 내림차순) 최대 100건
// - GET  /api/releases
//     -> { ok: true, items: [{ id, date, title, body, createdAt, updatedAt }] } (최신순). 로그인 기사·게스트 누구나 조회 가능.
// - POST /api/releases { action: 'create' | 'update' | 'delete', adminToken, ... }
//     -> 관리자(이대연) 전용. adminToken 은 SHA-256 해시를 서버에서 비교한다(timingSafeEqual) — /api/notices 와 같은 값.
//        create: { date?(YYYY-MM-DD, 생략 시 오늘 KST), title(1~80자), body(1~2000자) } -> 201 { ok, item, items }
//        update: { id, date?, title, body }                                         -> 200 { ok, item, items }
//        delete: { id }                                                             -> 200 { ok, removed, items }
//        모두 갱신된 전체 목록 items 를 함께 돌려준다.

const crypto = require('crypto');
const core = require('../lib/releases-core.js');

// 관리자 토큰 검증용 해시 — 토큰 원문은 저장하지 않는다.
// 기본값 = SHA-256(클라이언트가 로그인 후 함께 쓰는 OWNER_PW_SHA256 값) — approvals.js · notices.js 와 같은 값.
// Vercel 환경변수 MYSIM_ADMIN_TOKEN_SHA256 이 있으면 그 해시로 대체한다.
const DEFAULT_ADMIN_TOKEN_SHA256 = '2ef41e0191843abca682d11d838129618a0095e70ce97fd6bc6f22b7f3ba7d9f';

function adminTokenSha256() {
  const env = String(process.env.MYSIM_ADMIN_TOKEN_SHA256 || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(env) ? env : DEFAULT_ADMIN_TOKEN_SHA256;
}

function adminTokenMatches(provided) {
  if (typeof provided !== 'string') return false;
  const t = provided.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(t)) return false;
  const got = crypto.createHash('sha256').update(t).digest('hex');
  const a = Buffer.from(got, 'hex');
  const b = Buffer.from(adminTokenSha256(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-token');
  res.setHeader('Cache-Control', 'no-store');
}

function send(res, status, body) {
  cors(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(status).send(JSON.stringify(body));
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

function readBody(req) {
  let b;
  try { b = req.body; } catch (e) { return { __badJson: true }; }
  if (b != null && typeof b === 'object') return b;
  if (typeof b === 'string' && b.trim()) {
    try {
      const parsed = JSON.parse(b);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      const ct = String((req.headers && (req.headers['content-type'] || req.headers['Content-Type'])) || '');
      if (ct.indexOf('application/json') >= 0) return { __badJson: true };
      const out = {};
      new URLSearchParams(b).forEach((v, k) => { out[k] = v; });
      return out;
    }
  }
  return {};
}

function newReleaseId() {
  return 'r' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

async function readList() {
  const raw = await redis(['GET', core.RV_KEY]);
  return core.rvParseList(raw);
}

async function writeList(items) {
  await redis(['SET', core.RV_KEY, JSON.stringify(items)]);
}

async function handleGet(res) {
  const items = await readList();
  return send(res, 200, { ok: true, items });
}

async function handleAdmin(action, body, res) {
  const at = new Date().toISOString();
  const items = await readList();

  if (action === 'create') {
    const id = newReleaseId();
    const built = core.rvBuildCreate(body, at, id);
    if (!built.ok) return send(res, built.status, { ok: false, error: built.error, message: built.message });
    const next = core.rvUpsert(items, built.item);
    await writeList(next);
    return send(res, 201, { ok: true, item: built.item, items: next });
  }

  if (action === 'update') {
    const id = String(body.id == null ? '' : body.id);
    if (!core.rvValidId(id)) {
      return send(res, 400, { ok: false, error: 'NO_ID', message: '릴리스 노트 id 가 필요합니다.' });
    }
    const idx = core.rvFindIndex(items, id);
    if (idx < 0) return send(res, 404, { ok: false, error: 'NOT_FOUND', message: '릴리스 노트를 찾을 수 없습니다.' });
    const built = core.rvBuildUpdate(items[idx], body, at);
    if (!built.ok) return send(res, built.status, { ok: false, error: built.error, message: built.message });
    const next = core.rvUpsert(items, built.item);
    await writeList(next);
    return send(res, 200, { ok: true, item: built.item, items: next });
  }

  if (action === 'delete') {
    const id = String(body.id == null ? '' : body.id);
    if (!core.rvValidId(id)) {
      return send(res, 400, { ok: false, error: 'NO_ID', message: '릴리스 노트 id 가 필요합니다.' });
    }
    const r = core.rvRemove(items, id);
    if (!r.ok) return send(res, r.status || 404, { ok: false, error: r.error, message: r.message });
    await writeList(r.items);
    return send(res, 200, { ok: true, removed: id, items: r.items });
  }

  return send(res, 400, { ok: false, error: 'BAD_ACTION', message: '지원하지 않는 action 입니다.' });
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
    if (req.method === 'GET') return await handleGet(res);

    const body = readBody(req);
    if (body.__badJson) {
      return send(res, 400, { ok: false, error: 'BAD_JSON', message: '요청 본문(JSON)을 읽을 수 없습니다.' });
    }
    const action = String(body.action || 'create').trim() || 'create';
    if (core.RV_ADMIN_ACTIONS.indexOf(action) < 0) {
      return send(res, 400, { ok: false, error: 'BAD_ACTION', message: '지원하지 않는 action 입니다.' });
    }
    const headerToken = req.headers && (req.headers['x-admin-token'] || req.headers['X-Admin-Token']);
    const token = body.adminToken != null ? body.adminToken : headerToken;
    if (!adminTokenMatches(token)) {
      return send(res, 401, { ok: false, error: 'BAD_ADMIN_TOKEN', message: '관리자 인증에 실패했습니다.' });
    }
    return await handleAdmin(action, body, res);
  } catch (e) {
    return send(res, e && e.code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: (e && e.code) || 'SERVER_ERROR',
      message: (e && e.message) || '서버 오류',
    });
  }
};
