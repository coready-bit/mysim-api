// 마이심복 early-scan / early 공용 서버 헬퍼
// - Upstash Redis REST (visit.js·msg.js 와 동일 방식)
// - GitHub Pages 의 data/*.json 을 10분 캐시로 읽어온다
// - 광주 BIS OpenAPI 호출 (인증키는 서버 환경변수 GJ_BIS_SERVICE_KEY)

const BIS_BASE = 'https://apis.data.go.kr/6290000/gj_bis/';
const DATA_BASE = 'https://coready-bit.github.io/coready/data/';
const CACHE_PREFIX = 'mysim:early:cache:';
const LAST_PREFIX = 'mysim:early:last:';

function cors(res, methods) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', methods || 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function send(res, status, body) {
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

function listOf(x) {
  if (!x) return [];
  if (Array.isArray(x)) return x;
  if (typeof x === 'object') return [x];
  return [];
}

async function fetchJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const r = await fetch(url, { method: 'GET', signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

/* 배차표·배차이력·시간표: Redis 10분 캐시 → 없으면 GitHub Pages 에서 받아오고
   실패 시 마지막 성공본(LAST_PREFIX)으로 버틴다 */
async function loadSiteData() {
  const names = [
    ['dispatch', 'dispatch.json'],
    ['history', 'dispatch-history.json'],
    ['timetable', 'timetable.json'],
  ];
  const cacheRes = await redis(names.map((n) => ['GET', CACHE_PREFIX + n[0]]));
  const out = {};
  const missing = [];
  names.forEach((n, i) => {
    const raw = cacheRes[i];
    if (raw) {
      try { out[n[0]] = JSON.parse(raw); return; } catch (e) { /* 깨진 캐시는 다시 받는다 */ }
    }
    missing.push(n);
  });
  if (missing.length) {
    const v = Math.floor(Date.now() / 600000);
    const fetched = await Promise.all(missing.map(async (n) => {
      try {
        const j = await fetchJson(DATA_BASE + n[1] + '?v=' + v, 8000);
        return { name: n[0], json: j };
      } catch (e) {
        try {
          const raw = await redis(['GET', LAST_PREFIX + n[0]]);
          if (raw) return { name: n[0], json: JSON.parse(raw), stale: true };
        } catch (e2) { /* ignore */ }
        return { name: n[0], error: e };
      }
    }));
    const cmds = [];
    for (const f of fetched) {
      if (f.error) { out[f.name] = null; continue; }
      out[f.name] = f.json;
      if (!f.stale) {
        const s = JSON.stringify(f.json);
        cmds.push(['SET', CACHE_PREFIX + f.name, s, 'EX', 600]);
        cmds.push(['SET', LAST_PREFIX + f.name, s]);
      }
    }
    if (cmds.length) await redis(cmds);
  }
  if (!out.dispatch || !out.timetable) {
    const err = new Error('배차·시간표 데이터를 불러오지 못했습니다.');
    err.code = 'DATA_UNAVAILABLE';
    throw err;
  }
  if (!out.history) out.history = { dates: [] };
  return out;
}

function bisLimitText(s) {
  s = String(s == null ? '' : s);
  return /LIMITED_NUMBER_OF_SERVICE_REQUESTS/i.test(s) || /SERVICE_REQUESTS_EXCEEDS_ERROR/i.test(s) || /일일\s*(조회\s*)?한도/.test(s);
}

async function bisCall(key, ep, lineId) {
  /* 공공데이터포털에서 URL 인코딩된 키(%2B 등)를 그대로 넣은 경우 이중 인코딩 방지 */
  const serviceKey = /%[0-9A-Fa-f]{2}/.test(key) ? key : encodeURIComponent(key);
  let q = 'serviceKey=' + serviceKey + '&type=json';
  if (lineId != null) {
    const lid = String(lineId).replace(/[^0-9]/g, '');
    if (lid) q += '&LINE_ID=' + encodeURIComponent(lid);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(BIS_BASE + ep + '?' + q, { method: 'GET', signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) {
      const err = new Error('BIS HTTP ' + r.status);
      if (r.status === 429 || bisLimitText(text)) err.limit = true;
      err.code = 'UPSTREAM_HTTP';
      throw err;
    }
    let j;
    try { j = JSON.parse(text); } catch (e) {
      const err = new Error('BIS 응답이 JSON이 아닙니다.');
      err.code = 'UPSTREAM_FORMAT';
      throw err;
    }
    const res = j && j.RESPONSE;
    if (!res) {
      if (bisLimitText(text) || (j && String(j.status) === '429')) {
        const err = new Error('일일 조회 한도 초과');
        err.limit = true;
        err.code = 'BIS_LIMIT';
        throw err;
      }
      const err = new Error('BIS 응답 형식 오류');
      err.code = 'UPSTREAM_FORMAT';
      throw err;
    }
    const rc = res.RESULT && res.RESULT.RESULT_CODE;
    if (rc && String(rc).trim() !== 'SUCCESS') {
      const msg = (res.RESULT && (res.RESULT.RESULT_MSG || res.RESULT.returnReasonMsg || res.RESULT.resultMsg)) || String(rc);
      if (String(rc).trim() === '429' || bisLimitText(msg)) {
        const err = new Error('일일 조회 한도 초과');
        err.limit = true;
        err.code = 'BIS_LIMIT';
        throw err;
      }
      const err = new Error('BIS API 오류: ' + msg);
      err.code = 'UPSTREAM_API';
      throw err;
    }
    return res;
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const err = new Error('BIS 응답 시간 초과');
      err.code = 'UPSTREAM_TIMEOUT';
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* 동시 N개 배치 처리 — 실패한 작업은 { __error: e } 로 담는다 */
function pool(tasks, limit) {
  return new Promise((resolve) => {
    const results = new Array(tasks.length);
    let next = 0, active = 0, done = 0;
    if (!tasks.length) { resolve(results); return; }
    function launch(idx) {
      active++;
      Promise.resolve().then(() => tasks[idx]()).then((r) => {
        results[idx] = r;
      }, (e) => {
        results[idx] = { __error: e };
      }).then(() => {
        active--; done++;
        if (done === tasks.length) resolve(results);
        else pump();
      });
    }
    function pump() {
      while (active < limit && next < tasks.length) launch(next++);
    }
    pump();
  });
}

module.exports = {
  BIS_BASE,
  DATA_BASE,
  CACHE_PREFIX,
  LAST_PREFIX,
  cors,
  send,
  redis,
  listOf,
  fetchJson,
  loadSiteData,
  bisCall,
  bisLimitText,
  pool,
};
