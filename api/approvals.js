// 마이심복 최초 로그인 관리자 승인제 API
// - Upstash Redis REST (visit.js · messages.js 와 동일 방식)
// - 키 구조
//   mysim:approvals:approved   HASH  field=기사 이름, value=JSON { at, by, source: 'seed' | 'admin' }
//   mysim:approvals:pending    HASH  field=기사 이름, value=JSON { at, revoked? }
//   mysim:approvals:rejected   HASH  field=기사 이름, value=JSON { at, by }
//   mysim:approvals:seeded_v1  STRING(1회성 플래그) — 기존 접속수(mysim:visits) 기사를 자동 승인으로 시딩
// - 이대연: 항상 자동 승인 (거절·해제 불가)
// - GET  /api/approvals?action=status&name=<이름>
//     -> { ok, name, status: 'approved' | 'pending' | 'rejected' | 'none', requestedAt? }
// - POST /api/approvals { action: 'request', name }
//     -> { ok, name, status, requestedAt? }  (approved/rejected 는 상태 그대로, pending 은 at 유지)
// - POST /api/approvals { action: 'list' | 'approve' | 'reject' | 'revoke' | 'cleanup' | 'delete', name?, adminToken }
//     -> 관리자(이대연) 전용. adminToken 은 SHA-256 해시를 서버에서 비교한다.
//        list/approve/reject/revoke/cleanup/delete 모두 갱신된 목록 { ok, pending, approved, rejected, counts } 반환
// - cleanup: __test… 테스트 이름만 Redis 에서 제거
// - delete: 계정 삭제 — 승인/대기/거절 레코드와 접속수(mysim:visits) 항목을 함께 HDEL (되돌릴 수 없음).
//           지울 기록이 없으면 404 NOT_FOUND, 성공 시 removed { name, approved, pending, rejected, visits } 포함

const crypto = require('crypto');
const core = require('../lib/approvals-core.js');

// 관리자 토큰 검증용 해시 — 토큰 원문은 저장하지 않는다.
// 기본값 = SHA-256(클라이언트가 로그인 후 함께 쓰는 OWNER_PW_SHA256 값)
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

function q1(req, key) {
  const v = req.query && req.query[key];
  return Array.isArray(v) ? v[0] : v;
}

async function readAllRaw() {
  return redis([
    ['HGETALL', core.AP_KEYS.approved],
    ['HGETALL', core.AP_KEYS.pending],
    ['HGETALL', core.AP_KEYS.rejected],
  ]);
}

function listPayload(raw) {
  const list = core.apBuildList(raw[0], raw[1], raw[2]);
  return {
    ok: true,
    pending: list.pending,
    approved: list.approved,
    rejected: list.rejected,
    counts: {
      pending: list.pending.length,
      approved: list.approved.length,
      rejected: list.rejected.length,
    },
  };
}

// 1회성 시딩: mysim:visits 에 실제로 기록이 있는 기존 기사만 자동 승인(source:'seed')
// 이대연 · admin/adin · __test… 이름은 시딩하지 않는다.
async function ensureSeeded() {
  const flag = await redis(['GET', core.AP_KEYS.seeded]);
  if (flag) return { seeded: false, names: [] };
  const raw = await redis([
    ['HGETALL', core.AP_KEYS.visits],
    ['HGETALL', core.AP_KEYS.approved],
    ['HGETALL', core.AP_KEYS.pending],
    ['HGETALL', core.AP_KEYS.rejected],
  ]);
  const names = core.apSeedNames(raw[0]);
  const approved = core.apToMap(raw[1]);
  const pending = core.apToMap(raw[2]);
  const rejected = core.apToMap(raw[3]);
  const at = new Date().toISOString();
  const cmds = [];
  names.forEach((n) => {
    if (!approved[n] && !pending[n] && !rejected[n]) {
      cmds.push(['HSETNX', core.AP_KEYS.approved, n, JSON.stringify({ at: at, by: 'seed', source: 'seed' })]);
    }
  });
  cmds.push(['SET', core.AP_KEYS.seeded, at, 'NX']);
  await redis(cmds);
  return { seeded: true, names: names };
}

async function handleStatus(req, res) {
  const v = core.apValidName(q1(req, 'name'));
  if (!v.ok) return send(res, v.status, { ok: false, error: v.error, message: v.message });
  const name = v.name;
  if (core.apIsOwner(name)) return send(res, 200, { ok: true, name: name, status: 'approved', owner: true });
  await ensureSeeded();
  const [ap, pe, rj] = await redis([
    ['HGET', core.AP_KEYS.approved, name],
    ['HGET', core.AP_KEYS.pending, name],
    ['HGET', core.AP_KEYS.rejected, name],
  ]);
  const maps = {
    approved: ap != null ? { [name]: ap } : {},
    pending: pe != null ? { [name]: pe } : {},
    rejected: rj != null ? { [name]: rj } : {},
  };
  const st = core.apStatusOf(name, maps);
  const out = { ok: true, name: name, status: st.status };
  if (st.requestedAt) out.requestedAt = st.requestedAt;
  return send(res, 200, out);
}

async function handleRequest(body, res) {
  const v = core.apValidName(body.name);
  if (!v.ok) return send(res, v.status, { ok: false, error: v.error, message: v.message });
  const name = v.name;
  if (core.apIsOwner(name)) return send(res, 200, { ok: true, name: name, status: 'approved', owner: true });
  await ensureSeeded();
  const [ap, pe, rj] = await redis([
    ['HGET', core.AP_KEYS.approved, name],
    ['HGET', core.AP_KEYS.pending, name],
    ['HGET', core.AP_KEYS.rejected, name],
  ]);
  if (ap != null) return send(res, 200, { ok: true, name: name, status: 'approved' });
  if (rj != null) return send(res, 200, { ok: true, name: name, status: 'rejected' });
  let requestedAt = '';
  if (pe != null) {
    const e = core.apParseEntry(pe) || {};
    requestedAt = e.at || '';
    // 이미 대기 중 — at 유지(idempotent)
    const out = { ok: true, name: name, status: 'pending' };
    if (requestedAt) out.requestedAt = requestedAt;
    return send(res, 200, out);
  }
  requestedAt = new Date().toISOString();
  await redis(['HSET', core.AP_KEYS.pending, name, JSON.stringify({ at: requestedAt })]);
  return send(res, 200, { ok: true, name: name, status: 'pending', requestedAt: requestedAt });
}

async function handleAdmin(action, body, res) {
  const target = core.apAdminTarget(action, body.name);
  if (!target.ok) return send(res, target.status, { ok: false, error: target.error, message: target.message });
  await ensureSeeded();
  const at = new Date().toISOString();
  const by = core.AP_OWNER;

  if (action === 'list') {
    return send(res, 200, listPayload(await readAllRaw()));
  }

  if (action === 'approve') {
    const name = target.name;
    await redis([
      ['HSET', core.AP_KEYS.approved, name, JSON.stringify({ at: at, by: by, source: 'admin' })],
      ['HDEL', core.AP_KEYS.pending, name],
      ['HDEL', core.AP_KEYS.rejected, name],
    ]);
    return send(res, 200, listPayload(await readAllRaw()));
  }

  if (action === 'reject') {
    const name = target.name;
    await redis([
      ['HSET', core.AP_KEYS.rejected, name, JSON.stringify({ at: at, by: by })],
      ['HDEL', core.AP_KEYS.pending, name],
      ['HDEL', core.AP_KEYS.approved, name],
    ]);
    return send(res, 200, listPayload(await readAllRaw()));
  }

  if (action === 'revoke') {
    const name = target.name;
    const cur = await redis(['HGET', core.AP_KEYS.approved, name]);
    if (cur == null) {
      return send(res, 404, { ok: false, error: 'NOT_APPROVED', message: '승인 완료된 기사가 아닙니다.' });
    }
    await redis([
      ['HDEL', core.AP_KEYS.approved, name],
      ['HSET', core.AP_KEYS.pending, name, JSON.stringify({ at: at, revoked: true, revokedBy: by })],
    ]);
    return send(res, 200, listPayload(await readAllRaw()));
  }

  if (action === 'delete') {
    const name = target.name;
    const [ap, pe, rj, vc] = await redis([
      ['HGET', core.AP_KEYS.approved, name],
      ['HGET', core.AP_KEYS.pending, name],
      ['HGET', core.AP_KEYS.rejected, name],
      ['HGET', core.AP_KEYS.visits, name],
    ]);
    if (ap == null && pe == null && rj == null && vc == null) {
      return send(res, 404, { ok: false, error: 'NOT_FOUND', message: '삭제할 계정 기록이 없습니다.' });
    }
    await redis([
      ['HDEL', core.AP_KEYS.approved, name],
      ['HDEL', core.AP_KEYS.pending, name],
      ['HDEL', core.AP_KEYS.rejected, name],
      ['HDEL', core.AP_KEYS.visits, name],
    ]);
    const payload = listPayload(await readAllRaw());
    payload.removed = {
      name: name,
      approved: ap != null,
      pending: pe != null,
      rejected: rj != null,
      visits: vc != null ? (Number(vc) || 0) : 0,
    };
    return send(res, 200, payload);
  }

  if (action === 'cleanup') {
    const raw = await readAllRaw();
    const maps = {
      approved: core.apToMap(raw[0]),
      pending: core.apToMap(raw[1]),
      rejected: core.apToMap(raw[2]),
    };
    const names = core.apTestNamesFromMaps(maps);
    if (names.length) {
      await redis([
        ['HDEL', core.AP_KEYS.approved].concat(names),
        ['HDEL', core.AP_KEYS.pending].concat(names),
        ['HDEL', core.AP_KEYS.rejected].concat(names),
      ]);
    }
    const payload = listPayload(await readAllRaw());
    payload.removed = names;
    return send(res, 200, payload);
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
    if (req.method === 'GET') {
      const action = String(q1(req, 'action') || 'status').trim() || 'status';
      if (action !== 'status') {
        return send(res, 400, { ok: false, error: 'BAD_ACTION', message: 'GET 에서는 action=status 만 지원합니다.' });
      }
      return await handleStatus(req, res);
    }

    const body = readBody(req);
    if (body.__badJson) {
      return send(res, 400, { ok: false, error: 'BAD_JSON', message: '요청 본문(JSON)을 읽을 수 없습니다.' });
    }
    const action = String(body.action || 'request').trim() || 'request';

    if (core.AP_ADMIN_ACTIONS.indexOf(action) >= 0) {
      const headerToken = req.headers && (req.headers['x-admin-token'] || req.headers['X-Admin-Token']);
      const token = body.adminToken != null ? body.adminToken : headerToken;
      if (!adminTokenMatches(token)) {
        return send(res, 401, { ok: false, error: 'BAD_ADMIN_TOKEN', message: '관리자 인증에 실패했습니다.' });
      }
      return await handleAdmin(action, body, res);
    }

    if (action === 'request') return await handleRequest(body, res);

    return send(res, 400, { ok: false, error: 'BAD_ACTION', message: '지원하지 않는 action 입니다.' });
  } catch (e) {
    return send(res, e && e.code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: (e && e.code) || 'SERVER_ERROR',
      message: (e && e.message) || '서버 오류',
    });
  }
};
