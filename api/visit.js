// 마이심복 방문 횟수 API
// - UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN (또는 Vercel KV: KV_REST_API_URL / KV_REST_API_TOKEN)
// - POST /api/visit  (name 파라미터 또는 JSON body) -> HINCRBY mysim:visits <name> 1 · HSET mysim:lastSeen <name> <epochMs>
// - GET  /api/visit?name=... -> 현재 누적 횟수와 전체 맵(+ 마지막 접속 시각 맵 lastSeen)
// - POST /api/visit { action: 'remove', name, adminToken } -> 관리자(이대연) 전용 1건 정리
//     관리자 토큰은 /api/releases · /api/notices 와 같은 SHA-256 해시 검증(timingSafeEqual).
//     HDEL mysim:visits <name> + HDEL mysim:lastSeen <name> 후 남은 맵을 돌려준다.
//     BLOCKED_NAMES 영구 차단 목록과는 무관하다(이름을 차단하지 않고 기록만 지운다).

const crypto = require('crypto');

// 관리자 토큰 검증용 해시 — 토큰 원문은 저장하지 않는다(notices.js · releases.js 와 같은 값).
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

const REDIS_KEY = 'mysim:visits';
const LAST_SEEN_KEY = 'mysim:lastSeen';
// 접속수 집계에서 영구 제외하는 이름 (관리자 모드 삭제로 쓸 수 없게 됨)
const BLOCKED_NAMES = ['admin', 'adin'];

function isBlockedName(name) {
  return BLOCKED_NAMES.indexOf(String(name == null ? '' : name).trim().toLowerCase()) >= 0;
}

// 저장된 맵에서 차단 이름을 지우고(1회성 정리 포함) 응답 맵에서도 뺀다
async function dropBlockedFromMap(all, key) {
  const stale = Object.keys(all).filter(isBlockedName);
  if (stale.length) {
    await redis(['HDEL', key || REDIS_KEY].concat(stale));
    stale.forEach((k) => { delete all[k]; });
  }
  return all;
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

function cleanName(raw) {
  return String(raw == null ? '' : raw).replace(/[\s#]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 20);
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

function toAllMap(raw) {
  const all = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      all[String(raw[i])] = Number(raw[i + 1]) || 0;
    }
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach((k) => { all[k] = Number(raw[k]) || 0; });
  }
  return all;
}

function toLastSeenMap(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const ms = Number(raw[i + 1]);
      if (Number.isFinite(ms) && ms > 0) out[String(raw[i])] = ms;
    }
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach((k) => {
      const ms = Number(raw[k]);
      if (Number.isFinite(ms) && ms > 0) out[k] = ms;
    });
  }
  return out;
}

// 누적 횟수 맵에 있는 이름만 lastSeen 으로 내보낸다(삭제된 계정·차단 이름 제외)
function pickLastSeen(lastSeen, all) {
  const out = {};
  Object.keys(lastSeen).forEach((k) => {
    if (Object.prototype.hasOwnProperty.call(all, k)) out[k] = lastSeen[k];
  });
  return out;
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
    const body = req.method === 'POST' ? readBody(req) : {};
    const rawName = req.query && req.query.name != null ? req.query.name : body.name;
    const name = cleanName(Array.isArray(rawName) ? rawName[0] : rawName);

    if (req.method === 'POST') {
      const action = String(body.action == null ? '' : body.action).trim();
      if (action === 'remove') {
        const headerToken = req.headers && (req.headers['x-admin-token'] || req.headers['X-Admin-Token']);
        const token = body.adminToken != null ? body.adminToken : headerToken;
        if (!adminTokenMatches(token)) {
          return send(res, 401, { ok: false, error: 'BAD_ADMIN_TOKEN', message: '관리자 인증에 실패했습니다.' });
        }
        if (!name) return send(res, 400, { ok: false, error: 'NO_NAME', message: '이름이 필요합니다.' });
        const [removedVisits, removedLast, rawAll, rawLast] = await redis([
          ['HDEL', REDIS_KEY, name],
          ['HDEL', LAST_SEEN_KEY, name],
          ['HGETALL', REDIS_KEY],
          ['HGETALL', LAST_SEEN_KEY],
        ]);
        const all = await dropBlockedFromMap(toAllMap(rawAll));
        const last = await dropBlockedFromMap(toLastSeenMap(rawLast), LAST_SEEN_KEY);
        const lastSeen = pickLastSeen(last, all);
        const removed = { visits: Number(removedVisits) || 0, lastSeen: Number(removedLast) || 0 };
        if (!removed.visits && !removed.lastSeen) {
          return send(res, 404, { ok: false, error: 'NOT_FOUND', message: '해당 이름의 접속 기록이 없습니다.', name, all, lastSeen });
        }
        return send(res, 200, { ok: true, action: 'remove', name, removed, all, lastSeen });
      }
      if (action) return send(res, 400, { ok: false, error: 'BAD_ACTION', message: '지원하지 않는 action 입니다.' });
      if (!name) return send(res, 400, { ok: false, error: 'NO_NAME', message: '이름이 필요합니다.' });
      if (isBlockedName(name)) return send(res, 403, { ok: false, error: 'BLOCKED_NAME', message: '사용할 수 없는 이름입니다.' });
      const now = Date.now();
      const [count, , rawAll, rawLast] = await redis([
        ['HINCRBY', REDIS_KEY, name, 1],
        ['HSET', LAST_SEEN_KEY, name, String(now)],
        ['HGETALL', REDIS_KEY],
        ['HGETALL', LAST_SEEN_KEY],
      ]);
      const all = await dropBlockedFromMap(toAllMap(rawAll));
      all[name] = Number(count) || all[name] || 1;
      const last = await dropBlockedFromMap(toLastSeenMap(rawLast), LAST_SEEN_KEY);
      const lastSeen = pickLastSeen(last, all);
      if (!lastSeen[name]) lastSeen[name] = now;
      return send(res, 200, { ok: true, name, count: all[name], all, lastSeen });
    }

    const [rawAll, rawLast] = await redis([
      ['HGETALL', REDIS_KEY],
      ['HGETALL', LAST_SEEN_KEY],
    ]);
    const all = await dropBlockedFromMap(toAllMap(rawAll));
    const last = await dropBlockedFromMap(toLastSeenMap(rawLast), LAST_SEEN_KEY);
    const lastSeen = pickLastSeen(last, all);
    const count = name ? (all[name] || 0) : 0;
    return send(res, 200, { ok: true, name: name || null, count, all, lastSeen });
  } catch (e) {
    return send(res, e && e.code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: (e && e.code) || 'SERVER_ERROR',
      message: (e && e.message) || '서버 오류',
    });
  }
};
