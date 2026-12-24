// 마이심복 방문 횟수 API
// - UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN (또는 Vercel KV: KV_REST_API_URL / KV_REST_API_TOKEN)
// - POST /api/visit  (name 파라미터 또는 JSON body) -> HINCRBY mysim:visits <name> 1
// - GET  /api/visit?name=... -> 현재 누적 횟수와 전체 맵

const crypto = require('crypto');
const REDIS_KEY = 'mysim:visits';
// TEMP(2026-12-24): 4위 미만 접속기록 정리용 일회성 prune_v1 — 실행 직후 제거
const TEMP_ADMIN_TOKEN_SHA256 = '2ef41e0191843abca682d11d838129618a0095e70ce97fd6bc6f22b7f3ba7d9f';
function tempAdminTokenMatches(provided) {
  if (typeof provided !== 'string') return false;
  const t = provided.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(t)) return false;
  const got = crypto.createHash('sha256').update(t).digest('hex');
  const a = Buffer.from(got, 'hex');
  const b = Buffer.from(TEMP_ADMIN_TOKEN_SHA256, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// 접속수 집계에서 영구 제외하는 이름 (관리자 모드 삭제로 쓸 수 없게 됨)
const BLOCKED_NAMES = ['admin', 'adin'];

function isBlockedName(name) {
  return BLOCKED_NAMES.indexOf(String(name == null ? '' : name).trim().toLowerCase()) >= 0;
}

// 저장된 맵에서 차단 이름을 지우고(1회성 정리 포함) 응답 맵에서도 뺀다
async function dropBlockedFromMap(all) {
  const stale = Object.keys(all).filter(isBlockedName);
  if (stale.length) {
    await redis(['HDEL', REDIS_KEY].concat(stale));
    stale.forEach((k) => { delete all[k]; });
  }
  return all;
}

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
      // TEMP(2026-12-24): 4위 미만 접속기록 정리 — 관리자 토큰 확인 후에만 동작, 실행 직후 제거
      if (body.action === 'prune_v1') {
        if (!tempAdminTokenMatches(body.adminToken)) return send(res, 401, { ok: false, error: 'BAD_ADMIN_TOKEN' });
        const rawAll0 = await redis(['HGETALL', REDIS_KEY]);
        const before = toAllMap(rawAll0);
        const candidates = Object.keys(before).filter((n) => n !== '이대연' && !isBlockedName(n) && !/^__test/.test(n));
        candidates.sort((a, b) => (before[b] - before[a]) || a.localeCompare(b, 'ko'));
        const keep = candidates.slice(0, 3);
        const del = Object.keys(before).filter((n) => n !== '이대연' && keep.indexOf(n) < 0);
        if (del.length) await redis(['HDEL', REDIS_KEY].concat(del));
        const after = toAllMap(await redis(['HGETALL', REDIS_KEY]));
        return send(res, 200, { ok: true, kept: keep.concat(['이대연']), deleted: del, before, after });
      }
      if (!name) return send(res, 400, { ok: false, error: 'NO_NAME', message: '이름이 필요합니다.' });
      if (isBlockedName(name)) return send(res, 403, { ok: false, error: 'BLOCKED_NAME', message: '사용할 수 없는 이름입니다.' });
      const [count, rawAll] = await redis([
        ['HINCRBY', REDIS_KEY, name, 1],
        ['HGETALL', REDIS_KEY],
      ]);
      const all = await dropBlockedFromMap(toAllMap(rawAll));
      all[name] = Number(count) || all[name] || 1;
      return send(res, 200, { ok: true, name, count: all[name], all });
    }

    const rawAll = await redis(['HGETALL', REDIS_KEY]);
    const all = await dropBlockedFromMap(toAllMap(rawAll));
    const count = name ? (all[name] || 0) : 0;
    return send(res, 200, { ok: true, name: name || null, count, all });
  } catch (e) {
    return send(res, e && e.code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: (e && e.code) || 'SERVER_ERROR',
      message: (e && e.message) || '서버 오류',
    });
  }
};
