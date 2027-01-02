// 마이심복 조착레이더·시간준수 조회 API (읽기 전용 · BIS 호출 0회)
// - GET /api/early?day=YYYY-MM-DD
// - day 생략 시 오늘(KST) 버킷과 보관 중인 날짜 목록 days[] 를 함께 반환
// - 응답 스키마는 기존 #early/#ontime 의 날짜 버킷({ items, ontimeMap, lateMap, punctualMap })과 같다
// - POST /api/early { action: 'recalc-holiday-day', day, adminToken, force? } — 관리자(이대연) 전용
//   공휴일에 평일 시간표로 잘못 저장된 날짜 버킷을 공휴일 시간표 기준으로 다시 계산해 덮어쓴다(되돌릴 수 없음).
//   adminToken 은 /api/approvals·/api/notices 와 같은 해시(MYSIM_ADMIN_TOKEN_SHA256)로 검증한다.

const crypto = require('crypto');
const core = require('../lib/early-core.js');
const srv = require('../lib/early-server.js');

const DAYS_SET = 'mysim:early:days';
const DAY_PREFIX = 'mysim:early:day:';
const LATEST_KEY = 'mysim:early:latest';
const DELAY_STATS_KEY = 'mysim:early:delayStats';
const KEEP_DAYS = 60;

// 관리자 토큰 검증용 해시 — 토큰 원문은 저장하지 않는다.
// 기본값 = SHA-256(클라이언트가 로그인 후 함께 쓰는 OWNER_PW_SHA256 값)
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

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try { const j = JSON.parse(req.body); return (j && typeof j === 'object') ? j : {}; } catch (e) { return {}; }
  }
  return {};
}

function bucketCounts(b) {
  return {
    items: Array.isArray(b.items) ? b.items.length : 0,
    ontimeMap: b.ontimeMap && typeof b.ontimeMap === 'object' ? Object.keys(b.ontimeMap).length : 0,
    lateMap: b.lateMap && typeof b.lateMap === 'object' ? Object.keys(b.lateMap).length : 0,
    punctualMap: b.punctualMap && typeof b.punctualMap === 'object' ? Object.keys(b.punctualMap).length : 0,
    earlyDep: b.earlyDep && typeof b.earlyDep === 'object' ? Object.keys(b.earlyDep).length : 0,
  };
}

/* 관리자 전용: 공휴일에 평일 시간표로 잘못 저장된 날짜 버킷을 공휴일 시간표 기준으로 재계산해 덮어쓴다.
   같은 날 다시 실행하지 않도록 버킷에 earlyRecalc 표식을 남긴다(force:true 로만 재실행). */
async function handleRecalcHolidayDay(req, res) {
  const body = parseBody(req);
  const token = body.adminToken || (req.headers && req.headers['x-admin-token']);
  if (!adminTokenMatches(token)) {
    return srv.send(res, 401, { ok: false, error: 'BAD_ADMIN_TOKEN' });
  }
  const day = String(body.day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return srv.send(res, 400, { ok: false, error: 'BAD_DAY' });
  }
  if (core.schDayType(day) !== 'holiday') {
    return srv.send(res, 400, { ok: false, error: 'NOT_HOLIDAY', day: day, dayType: core.schDayType(day) });
  }
  const force = body.force === true || body.force === '1' || body.force === 'true';

  const data = await srv.loadSiteData();
  const timetable = data && data.timetable;
  if (!timetable || !timetable.holiday) {
    return srv.send(res, 502, { ok: false, error: 'NO_TIMETABLE' });
  }

  let before = null;
  let after = null;
  /* 조회→계산 사이에 스캔이 버킷을 갱신하면 다시 계산한다(최대 3회) */
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await srv.redis(['GET', DAY_PREFIX + day]);
    before = parseJson(raw, null);
    if (!before) return srv.send(res, 404, { ok: false, error: 'NO_DAY_BUCKET', day: day });
    if (before.earlyRecalc && before.earlyRecalc.dayType === 'holiday' && !force) {
      return srv.send(res, 200, { ok: true, day: day, alreadyRecalculated: true, recalc: before.earlyRecalc, counts: bucketCounts(before) });
    }
    after = core.earlyRecalcDay(before, timetable, day);
    const check = parseJson(await srv.redis(['GET', DAY_PREFIX + day]), null);
    if (check && Number(check.lastScan) === Number(before.lastScan)) break;
    before = check;
    after = null;
  }
  if (!after) return srv.send(res, 409, { ok: false, error: 'BUSY_RETRY', day: day });

  const recalc = { version: 1, dayType: 'holiday', at: new Date().toISOString(), before: bucketCounts(before), after: bucketCounts(after) };
  const next = Object.assign({}, before, {
    items: after.items,
    ontimeMap: after.ontimeMap,
    lateMap: after.lateMap,
    punctualMap: after.punctualMap,
    earlyRecalc: recalc,
  });
  const ttl = Number(await srv.redis(['TTL', DAY_PREFIX + day]));
  await srv.redis(['SET', DAY_PREFIX + day, JSON.stringify(next), 'EX', (ttl > 0 ? ttl : KEEP_DAYS * 86400)]);

  return srv.send(res, 200, { ok: true, day: day, saved: true, recalc: recalc });
}

module.exports = async function handler(req, res) {
  srv.cors(res, 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  try {
    if (req.method === 'POST') {
      const body = parseBody(req);
      if (String(body.action || '') === 'recalc-holiday-day') {
        return await handleRecalcHolidayDay(req, res);
      }
      return srv.send(res, 400, { ok: false, error: 'BAD_ACTION' });
    }
    if (req.method !== 'GET') {
      return srv.send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }

    const nowMs = Date.now();
    const nowK = core.kstNowDate(nowMs);
    const today = core.kstIsoDate(nowK);
    /* ── 정체/지연 통계 별도 조회(축적 전용) — GET /api/early?view=delay
       기본 day 버킷 응답과 분리해 대역폭을 늘리지 않는다. */
    const view = String((req.query && (req.query.view || req.query.action)) || '').toLowerCase();
    if (view === 'delay' || view === 'congestion') {
      const dsRaw = await srv.redis(['GET', DELAY_STATS_KEY]);
      const store = parseJson(dsRaw, null) || { entries: {}, applied: {}, updatedAt: null };
      const stats = core.earlyDelayStatsList(store);
      let totalSamples = 0;
      stats.forEach((x) => { totalSamples += (Number(x.count) || 0); });
      return srv.send(res, 200, {
        ok: true,
        view: 'delay',
        day: today,
        updatedAt: store.updatedAt || null,
        totalSamples: totalSamples,
        stats: stats,
        entries: (store.entries && typeof store.entries === 'object') ? store.entries : {},
      });
    }
    const qDay = String((req.query && req.query.day) || '').trim();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(qDay) ? qDay : today;

    const [dayRaw, daysRaw, latestRaw] = await srv.redis([
      ['GET', DAY_PREFIX + day],
      ['SMEMBERS', DAYS_SET],
      ['GET', LATEST_KEY],
    ]);
    const bucket = parseJson(dayRaw, null);
    const cutoff = core.kstIsoDate(new Date(nowK.getTime() - KEEP_DAYS * 86400000));
    const days = [];
    if (Array.isArray(daysRaw)) {
      daysRaw.forEach((d) => {
        if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= cutoff && days.indexOf(d) < 0) days.push(d);
      });
    }
    if (bucket && days.indexOf(day) < 0) days.push(day);
    days.sort().reverse();

    const b = bucket || {
      items: [], ontimeMap: {}, lateMap: {}, punctualMap: {}, earlyDep: {},
      lastScan: null, lastScanIso: null, scanCount: 0, live: null,
    };
    const latest = parseJson(latestRaw, null);

    let outItems = Array.isArray(b.items) ? b.items : [];
    let outOntime = (b.ontimeMap && typeof b.ontimeMap === 'object') ? b.ontimeMap : {};
    let outLate = (b.lateMap && typeof b.lateMap === 'object') ? b.lateMap : {};
    let outPunctual = (b.punctualMap && typeof b.punctualMap === 'object') ? b.punctualMap : {};
    let mismatchFix = null;
    /* 타 날짜 배차(dispatch.json) 오매칭 잔재는 읽을 때만 걷어 낸다(원장 유지).
       EARLY_MISMATCH_FILTER[day] 시간 창 안이면서 그날 dispatch-history.json 배차
       (route, trip, car4, driver)와 불일치하는 행만 제외(2026-12-27~29). */
    if (core.EARLY_MISMATCH_FILTER && core.EARLY_MISMATCH_FILTER[day]) {
      let rosterRows = null;
      try {
        /* 그날 rows 만 필요 — dispatch·timetable 은 읽지 않고, 배차이력 축약본(모듈 메모리 캐시)만 본다 */
        const hist = await srv.loadHistory();
        const hit = (hist && Array.isArray(hist.dates)) ? hist.dates.filter((x) => x && x.date === day)[0] : null;
        rosterRows = (hit && Array.isArray(hit.rows)) ? hit.rows : null;
      } catch (e) { rosterRows = null; }
      const filtered = core.filterEarlyMismatch(day, {
        items: outItems, ontimeMap: outOntime, lateMap: outLate, punctualMap: outPunctual,
      }, rosterRows);
      outItems = filtered.items;
      outOntime = filtered.ontimeMap;
      outLate = filtered.lateMap;
      outPunctual = filtered.punctualMap;
      mismatchFix = { window: filtered.window, rosterRows: filtered.rosterRows, removed: filtered.removed };
    }

    return srv.send(res, 200, {
      ok: true,
      day: day,
      today: today,
      dayType: core.schDayType(day),
      dayTypeLabel: core.schDayType(day) === 'holiday' ? '공휴일' : '평일',
      holidayName: core.krHolidayName(day) || '',
      requestedDay: qDay || null,
      days: days,
      items: outItems,
      ontimeMap: outOntime,
      lateMap: outLate,
      punctualMap: outPunctual,
      earlyDep: core.earlyDepList(b),
      lastScan: b.lastScan || null,
      lastScanIso: b.lastScanIso || null,
      scanCount: Number(b.scanCount) || 0,
      live: b.live || null,
      earlyRecalc: b.earlyRecalc || null,
      mismatchFix: mismatchFix,
      latest: latest,
      /* 마지막 스캔의 노선 수신 커버리지(선택 필드 — 예전 latest 에 없으면 null, 기존 스키마 불변) */
      routeCoverage: (latest && latest.routeCoverage) || null,
    });
  } catch (e) {
    const code = (e && e.code) || 'SERVER_ERROR';
    return srv.send(res, code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: code,
      message: (e && e.message) || '서버 오류',
    });
  }
};
