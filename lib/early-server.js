// 마이심복 early-scan / early 공용 서버 헬퍼
// - Upstash Redis REST (visit.js·msg.js 와 동일 방식)
// - GitHub Pages 의 data/*.json 을 캐시로 읽어온다(작은 dispatch·timetable 만 Redis, 배차이력은 모듈 메모리)
// - 광주 BIS OpenAPI 호출 (인증키는 서버 환경변수 GJ_BIS_SERVICE_KEY)

const core = require('./early-core.js');

const BIS_BASE = 'https://apis.data.go.kr/6290000/gj_bis/';
const DATA_BASE = 'https://coready-bit.github.io/coready/data/';
const CACHE_PREFIX = 'mysim:early:cache:';
const LAST_PREFIX = 'mysim:early:last:';
/* 작은 파일(dispatch ~7.8KB · timetable ~68KB)만 Redis 캐시에 둔다. TTL 은 파일마다 다르다. */
const SITE_CACHE_TTL = { dispatch: 600, timetable: 1800 };
/* 배차이력(dispatch-history.json ~2.88MB)은 Redis 에 넣지 않는다 — 대역폭 절감(2026-12-31).
   GitHub Pages CDN 에서 직접 받아 모듈 메모리에만 10분 버킷으로 두고, CDN 실패 대비로는
   최근 날짜 + EARLY_MISMATCH_FILTER 날짜의 { date, rows } 만 추린 축약본(수십 KB)을 Redis 에 둔다. */
const HISTORY_BUCKET_MS = 600000;
const HISTORY_FALLBACK_KEY = 'mysim:early:fallback:history:v1';
const HISTORY_KEEP_BACK_DAYS = 7;
const HISTORY_KEEP_AHEAD_DAYS = 1;
let siteMem = {};
let historyMem = { bucket: -1, data: null, writtenRaw: '' };
let legacyHistoryCleanupDone = false;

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

function shiftIsoDate(iso, days) {
  const p = String(iso).split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  d.setUTCDate(d.getUTCDate() + days);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

/* dispatch-history.json 전체 → 필요한 날짜의 { date, rows } 만 남긴 축약본.
   - liveRefDispatch(오늘 배차 판정): 오늘 또는 가장 최근 과거 날짜의 rows
   - filterEarlyMismatch(12-27~29 읽기 필터): 그 날짜의 rows */
function trimHistory(full) {
  const dates = (full && Array.isArray(full.dates)) ? full.dates : [];
  const today = core.kstIsoDate(core.kstNowDate(Date.now()));
  const from = shiftIsoDate(today, -HISTORY_KEEP_BACK_DAYS);
  const to = shiftIsoDate(today, HISTORY_KEEP_AHEAD_DAYS);
  const mismatch = core.EARLY_MISMATCH_FILTER || {};
  const keep = [];
  dates.forEach((d) => {
    if (!d || typeof d.date !== 'string') return;
    const inWindow = d.date >= from && d.date <= to;
    const isMismatch = Object.prototype.hasOwnProperty.call(mismatch, d.date);
    if (!inWindow && !isMismatch) return;
    keep.push({ date: d.date, rows: Array.isArray(d.rows) ? d.rows : [] });
  });
  return { dates: keep };
}

/* 예전 대용량 키(2.88MB dispatch-history 캐시 사본)는 더 이상 읽지 않는다 — 인스턴스당 1회 정리 */
async function cleanupLegacyHistoryKeys() {
  if (legacyHistoryCleanupDone) return;
  legacyHistoryCleanupDone = true;
  try {
    await redis([
      ['DEL', CACHE_PREFIX + 'history'],
      ['DEL', LAST_PREFIX + 'history'],
    ]);
  } catch (e) { /* 정리 실패는 무시 */ }
}

/* 배차이력(축약본) — Redis 에서 읽지 않는다. CDN → 모듈 메모리(10분 버킷) → 실패 시 메모리 이전 값 → Redis 축약본 */
async function loadHistory() {
  const v = Math.floor(Date.now() / HISTORY_BUCKET_MS);
  if (historyMem.data && historyMem.bucket === v) return historyMem.data;
  await cleanupLegacyHistoryKeys();
  try {
    const full = await fetchJson(DATA_BASE + 'dispatch-history.json?v=' + v, 8000);
    if (!full || !Array.isArray(full.dates)) throw new Error('dispatch-history.json 형식 오류');
    const trimmed = trimHistory(full);
    historyMem.bucket = v;
    historyMem.data = trimmed;
    const raw = JSON.stringify(trimmed);
    if (raw !== historyMem.writtenRaw) {
      try {
        await redis(['SET', HISTORY_FALLBACK_KEY, raw]);
        historyMem.writtenRaw = raw;
      } catch (e) { /* 축약본 저장 실패는 무시(다음 성공 때 다시 시도) */ }
    }
    return trimmed;
  } catch (e) {
    if (historyMem.data) return historyMem.data; /* 메모리의 이전 버킷 값으로 버틴다 */
    try {
      const fb = await redis(['GET', HISTORY_FALLBACK_KEY]);
      if (fb) {
        const j = JSON.parse(fb);
        if (j && Array.isArray(j.dates)) {
          historyMem = { bucket: v, data: j, writtenRaw: fb };
          return j;
        }
      }
    } catch (e2) { /* 무시 */ }
    return { dates: [] };
  }
}

/* 배차표·시간표: 모듈 메모리(TTL 버킷) → Redis 캐시(TTL) → GitHub Pages 순으로 읽고
   CDN 에서 새로 받았으면 마지막 성공본(LAST_PREFIX)도 함께 저장해 CDN 장애 시 버틴다.
   배차이력은 loadHistory() 로 따로 읽는다(Redis 캐시 없음). */
async function loadSiteData() {
  const names = [
    ['dispatch', 'dispatch.json'],
    ['timetable', 'timetable.json'],
  ];
  const historyP = loadHistory();
  const nowMs = Date.now();
  const out = {};
  const missing = [];
  names.forEach((n) => {
    const ttlMs = SITE_CACHE_TTL[n[0]] * 1000;
    const m = siteMem[n[0]];
    if (m && m.bucket === Math.floor(nowMs / ttlMs)) { out[n[0]] = m.data; return; }
    missing.push(n);
  });
  if (missing.length) {
    const cacheRes = await redis(missing.map((n) => ['GET', CACHE_PREFIX + n[0]]));
    const needFetch = [];
    missing.forEach((n, i) => {
      const raw = cacheRes[i];
      if (raw) {
        try {
          const j = JSON.parse(raw);
          out[n[0]] = j;
          siteMem[n[0]] = { bucket: Math.floor(nowMs / (SITE_CACHE_TTL[n[0]] * 1000)), data: j };
          return;
        } catch (e) { /* 깨진 캐시는 다시 받는다 */ }
      }
      needFetch.push(n);
    });
    if (needFetch.length) {
      const v = Math.floor(nowMs / 600000);
      const fetched = await Promise.all(needFetch.map(async (n) => {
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
        siteMem[f.name] = { bucket: Math.floor(nowMs / (SITE_CACHE_TTL[f.name] * 1000)), data: f.json };
        if (!f.stale) {
          const s = JSON.stringify(f.json);
          cmds.push(['SET', CACHE_PREFIX + f.name, s, 'EX', SITE_CACHE_TTL[f.name]]);
          cmds.push(['SET', LAST_PREFIX + f.name, s]);
        }
      }
      if (cmds.length) await redis(cmds);
    }
  }
  out.history = await historyP;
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
  loadHistory,
  trimHistory,
  SITE_CACHE_TTL,
  HISTORY_FALLBACK_KEY,
  bisCall,
  bisLimitText,
  pool,
};
