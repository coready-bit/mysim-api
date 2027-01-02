// 마이심복 조착레이더·시간준수 서버 수집 API
// - GET/POST /api/early-scan [&force=1]
// - 55초 중복 호출 방지 스로틀 · 심야(05:00~23:55 밖) BIS 호출 생략
// - lineInfo(24h 캐시) · lineStationInfo(노선별 24h 캐시) · busLocationInfo(현재 운행 중인 회차가 있는 노선만) 호출
// - work/bus-template.html 의 earlyAnalyze 와 같은 기준으로 판정해 Upstash Redis 에 날짜별로 저장
//   · mysim:early:day:<YYYY-MM-DD>  (items, ontimeMap, lateMap, punctualMap, lastScan, scanCount, live)
//   · mysim:early:days (Set)        · mysim:early:latest (마지막 스캔 요약 + routeCoverage)
//   · mysim:early:last_scan_ts      · mysim:early:cache:* (데이터 10분 캐시)
//   · 노선별 busLocationInfo 는 srv.bisCall 재시도(0.25초 × 최대 2회) 후 결과를 routeCoverage { ok, total, failed, retried, retries } 로 남긴다

const core = require('../lib/early-core.js');
const srv = require('../lib/early-server.js');

const DAY_TTL = 5184000; /* 60일 */
const DAYS_SET = 'mysim:early:days';
const LATEST_KEY = 'mysim:early:latest';
const TS_KEY = 'mysim:early:last_scan_ts';
const LINEINFO_KEY = 'mysim:early:lineinfo';
const ST_PREFIX = 'mysim:early:st:';
const DAY_PREFIX = 'mysim:early:day:';
const DELAY_STATS_KEY = 'mysim:early:delayStats';
const THROTTLE_MS = 55000;
const KEEP_DAYS = 60;

function emptyBucket() {
  return { items: [], ontimeMap: {}, lateMap: {}, punctualMap: {}, earlyDep: {}, earlyDepPending: {}, lastScan: null, scanCount: 0, live: null };
}
function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}
function isForce(v) {
  const s = String(v == null ? '' : v).toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}
function cutoffDay(nowK) {
  return core.kstIsoDate(new Date(nowK.getTime() - KEEP_DAYS * 86400000));
}
async function getLatest() {
  try { return parseJson(await srv.redis(['GET', LATEST_KEY]), null); } catch (e) { return null; }
}

module.exports = async function handler(req, res) {
  srv.cors(res, 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return srv.send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }

  const key = (process.env.GJ_BIS_SERVICE_KEY || '').trim();
  if (!key) {
    return srv.send(res, 500, { ok: false, error: 'NO_SERVER_KEY', message: 'BIS 인증키가 서버에 설정되지 않았습니다.' });
  }

  const q = req.query || {};
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const force = isForce(q.force) || isForce(body.force);

  const nowMs = Date.now();
  const nowK = core.kstNowDate(nowMs);
  const day = core.kstIsoDate(nowK);
  const nowMin = nowK.getUTCHours() * 60 + nowK.getUTCMinutes();
  const lastScanIso = core.kstIsoStamp(nowK);

  try {
    /* ── 심야 비운행 시간(05:00~23:55 밖)은 BIS 호출 생략 ── */
    if (!force && (nowMin < 300 || nowMin > 1435)) {
      const latest = await getLatest();
      return srv.send(res, 200, Object.assign({
        ok: true, skipped: true, reason: 'night', day, dayType: core.schDayType(day), lastScan: latest ? latest.lastScan : null,
      }, latest ? {
        scannedRoutes: latest.scannedRoutes, bisCalls: 0, activeBuses: latest.activeBuses,
        nearCount: latest.nearCount, earlyCount: latest.earlyCount, lateCount: latest.lateCount,
        ontimeCount: latest.ontimeCount, punctualCount: latest.punctualCount,
        earlyDepCount: latest.earlyDepCount, earlyDepTotal: latest.earlyDepTotal,
        routeCoverage: latest.routeCoverage || null,
      } : {}));
    }

    /* ── 55초 중복 호출 방지 스로틀 ── */
    const lastRaw = await srv.redis(['GET', TS_KEY]);
    const lastTs = Number(lastRaw) || 0;
    if (!force && lastTs && (nowMs - lastTs) < THROTTLE_MS) {
      const latest = await getLatest();
      return srv.send(res, 200, Object.assign({
        ok: true, skipped: true, reason: 'throttle', day, dayType: core.schDayType(day), lastScan: lastTs,
      }, latest ? {
        scannedRoutes: latest.scannedRoutes, bisCalls: 0, activeBuses: latest.activeBuses,
        nearCount: latest.nearCount, earlyCount: latest.earlyCount, lateCount: latest.lateCount,
        ontimeCount: latest.ontimeCount, punctualCount: latest.punctualCount,
        earlyDepCount: latest.earlyDepCount, earlyDepTotal: latest.earlyDepTotal,
        routeCoverage: latest.routeCoverage || null,
      } : {}));
    }
    let lockRes;
    if (force) lockRes = await srv.redis(['SET', TS_KEY, String(nowMs), 'EX', 55]);
    else lockRes = await srv.redis(['SET', TS_KEY, String(nowMs), 'NX', 'EX', 55]);
    if (!force && lockRes !== 'OK') {
      return srv.send(res, 200, { ok: true, skipped: true, reason: 'throttle', day, dayType: core.schDayType(day), lastScan: lastTs || nowMs });
    }

    /* ── 배차표·시간표(작은 파일만 Redis 캐시) · 배차이력(CDN→모듈 메모리 10분, Redis 캐시 없음) ── */
    const data = await srv.loadSiteData();
    const ctx = {
      dispatch: data.dispatch,
      history: data.history,
      timetable: data.timetable,
      nowMs: nowMs,
      nowK: nowK,
      todayIso: core.homeTodayIso(data.dispatch, data.history, nowK),
      prevMap: {},
    };
    const ref = core.liveRefDispatch(data.dispatch, data.history, ctx.todayIso);
    const active = core.activeLineEntries(ref, ctx);
    const activeIds = [];
    const entById = {};
    active.forEach((e) => {
      if (!entById[e.lineId]) { entById[e.lineId] = e; activeIds.push(e.lineId); }
    });

    const errors = [];
    let bisCalls = 0;

    /* ── lineInfo (24시간 Redis 캐시) ── */
    const lineInfoRaw = await srv.redis(['GET', LINEINFO_KEY]);
    if (!lineInfoRaw) {
      try {
        bisCalls++;
        const resp = await srv.bisCall(key, 'lineInfo', null);
        const items = srv.listOf(resp.LINE_LIST && resp.LINE_LIST.ITEM);
        const want = {};
        core.EUL_LINES.forEach((e) => { want[e.lineId] = e; });
        const compact = items.filter((it) => want[Number(it.LINE_ID)]).map((it) => ({
          LINE_ID: Number(it.LINE_ID),
          LINE_NAME: String(it.LINE_NAME || ''),
          FIRST_RUN_TIME: it.FIRST_RUN_TIME || '',
          LAST_RUN_TIME: it.LAST_RUN_TIME || '',
          RUN_INTERVAL: it.RUN_INTERVAL || '',
        }));
        await srv.redis(['SET', LINEINFO_KEY, JSON.stringify({ ts: nowMs, count: items.length, eul: compact }), 'EX', 86400]);
      } catch (e) {
        errors.push('lineInfo: ' + ((e && e.message) || 'failed'));
      }
    }

    /* ── lineStationInfo: 노선별 24시간 캐시, 없는 노선만 호출 ── */
    const stByLine = {};
    if (activeIds.length) {
      const stRaws = await srv.redis(activeIds.map((id) => ['GET', ST_PREFIX + id]));
      const stMissing = [];
      activeIds.forEach((id, i) => {
        const raw = stRaws[i];
        if (raw) {
          const arr = parseJson(raw, null);
          if (Array.isArray(arr) && arr.length) { stByLine[id] = arr; return; }
        }
        stMissing.push(id);
      });
      if (stMissing.length) {
        const stResults = await srv.pool(stMissing.map((id) => async () => {
          bisCalls++;
          const resp = await srv.bisCall(key, 'lineStationInfo', id);
          const arr = srv.listOf(resp.BUSSTOP_LIST && resp.BUSSTOP_LIST.ITEM).slice();
          arr.sort((a, b) => Number(a.BUSSTOP_NUM) - Number(b.BUSSTOP_NUM));
          return { id, arr };
        }), 5);
        const stCmds = [];
        stResults.forEach((r, i) => {
          if (!r || r.__error) {
            errors.push('lineStationInfo ' + stMissing[i] + ': ' + ((r && r.__error && r.__error.message) || 'failed'));
            return;
          }
          stByLine[r.id] = r.arr;
          stCmds.push(['SET', ST_PREFIX + r.id, JSON.stringify(r.arr), 'EX', 86400]);
        });
        if (stCmds.length) await srv.redis(stCmds);
      }
    }

    /* ── busLocationInfo: 현재 운행 중인 회차가 있는 노선만 ── */
    const locIds = activeIds.filter((id) => !!stByLine[id]);
    const locStats = {};
    const locResults = await srv.pool(locIds.map((id) => async () => {
      bisCalls++;
      const st = { attempts: 1, retries: 0 };
      locStats[id] = st;
      const resp = await srv.bisCall(key, 'busLocationInfo', id, { stats: st });
      const arr = srv.listOf(resp.BUSLOCATION_LIST && resp.BUSLOCATION_LIST.ITEM);
      return { id, arr, retries: st.retries };
    }), 5);
    const locById = {};
    locResults.forEach((r, i) => {
      if (!r || r.__error) {
        locById[locIds[i]] = { __error: (r && r.__error) || new Error('failed') };
        errors.push('busLocationInfo ' + locIds[i] + ': ' + ((r && r.__error && r.__error.message) || 'failed'));
      } else {
        locById[r.id] = r.arr || [];
      }
    });
    /* 매 스캔 노선 수신 커버리지(김경주님 피클 오탐 방지 규칙 ④) — locIds(운행 노선)별 busLocationInfo 성공/실패·재시도 집계 */
    const routeCoverage = srv.summarizeRouteCoverage(locIds, locResults, (id) => (entById[id] ? entById[id].route : id));

    const lines = activeIds.map((id) => {
      const ent = entById[id];
      const stations = stByLine[id];
      if (!stations) return { ent, error: true };
      const lr = locById[id];
      if (lr && lr.__error) return { ent, error: lr.__error, stations };
      return { ent, stations, locs: lr || [] };
    });

    /* ── 판정 및 Redis 날짜별 누적 ── */
    const analyzed = core.earlyAnalyze(lines, ref, ctx);
    const liveItems = analyzed.items;

    let latestDelayStore = null;
    const dayKey = DAY_PREFIX + day;
    /* 날짜 버킷 + 전역 정체 통계 키를 한 파이프라인으로 읽는다(추가 왕복 0) */
    const bucketRes = await srv.redis([['GET', dayKey], ['GET', DELAY_STATS_KEY]]);
    const bucket = parseJson(bucketRes[0], null) || emptyBucket();
    if (!Array.isArray(bucket.items)) bucket.items = [];
    if (!bucket.ontimeMap || typeof bucket.ontimeMap !== 'object') bucket.ontimeMap = {};
    if (!bucket.lateMap || typeof bucket.lateMap !== 'object') bucket.lateMap = {};
    if (!bucket.punctualMap || typeof bucket.punctualMap !== 'object') bucket.punctualMap = {};
    if (!bucket.earlyDep || typeof bucket.earlyDep !== 'object') bucket.earlyDep = {};
    if (!bucket.earlyDepPending || typeof bucket.earlyDepPending !== 'object') bucket.earlyDepPending = {};

    core.earlyCommitInto(bucket, liveItems, ctx);

    /* 노선별 정체/지연 통계 자체 축적(2027-01-02~) — 값이 새로 추가·변경된 경우에만 SET */
    let delayStoreChanged = false;
    if (day >= core.EARLY_FAIR_FROM_DAY) {
      const delayStore = parseJson(bucketRes[1], null) || { entries: {}, applied: {} };
      if (!delayStore.entries || typeof delayStore.entries !== 'object') delayStore.entries = {};
      if (!delayStore.applied || typeof delayStore.applied !== 'object') delayStore.applied = {};
      const pruned = core.earlyDelayStatsPrune(delayStore, day);
      const applied = core.earlyDelayStatsApply(delayStore, day, liveItems);
      delayStoreChanged = applied || pruned;
      if (delayStoreChanged) delayStore.updatedAt = nowMs;
      if (delayStoreChanged) {
        latestDelayStore = delayStore;
      }
    }
    bucket.lastScan = nowMs;
    bucket.lastScanIso = lastScanIso;
    bucket.scanCount = (Number(bucket.scanCount) || 0) + 1;
    bucket.live = { ts: nowMs, items: liveItems, activeLines: activeIds.length };

    const counts = core.summarizeLive(liveItems);
    const latest = {
      ts: nowMs,
      lastScan: nowMs,
      lastScanIso: lastScanIso,
      day: day,
      dayType: core.schDayType(day),
      scannedRoutes: activeIds.length,
      scannedRouteNames: activeIds.map((id) => entById[id].route),
      bisCalls: bisCalls,
      activeBuses: counts.activeBuses,
      seenBuses: counts.seenBuses,
      nearCount: counts.nearCount,
      earlyCount: counts.earlyCount,
      lateCount: counts.lateCount,
      ontimeCount: counts.ontimeCount,
      punctualCount: counts.punctualCount,
      earlyDepCount: counts.earlyDepCount,
      earlyDepTotal: Object.keys(bucket.earlyDep).length,
      itemsTotal: bucket.items.length,
      ontimeTotal: Object.keys(bucket.ontimeMap).length,
      lateTotal: Object.keys(bucket.lateMap).length,
      punctualTotal: Object.keys(bucket.punctualMap).length,
      failures: errors.length,
      errors: errors.slice(0, 5),
      routeCoverage: routeCoverage,
    };

    const oldDays = await srv.redis(['SMEMBERS', DAYS_SET]);
    const cutoff = cutoffDay(nowK);
    const cmds = [
      ['SET', dayKey, JSON.stringify(bucket), 'EX', DAY_TTL],
      ['SADD', DAYS_SET, day],
      ['SET', LATEST_KEY, JSON.stringify(latest), 'EX', 604800],
    ];
    if (latestDelayStore) cmds.push(['SET', DELAY_STATS_KEY, JSON.stringify(latestDelayStore)]);
    if (Array.isArray(oldDays)) {
      oldDays.forEach((d) => {
        if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) cmds.push(['SREM', DAYS_SET, d]);
      });
    }
    await srv.redis(cmds);

    return srv.send(res, 200, Object.assign({ ok: true, skipped: false }, latest, {
      scanCount: bucket.scanCount,
      refDate: ref.date,
      refToday: !!ref.today,
    }));
  } catch (e) {
    const code = (e && e.code) || 'SERVER_ERROR';
    const status = (code === 'NO_REDIS' || code === 'NO_SERVER_KEY') ? 500 : 502;
    return srv.send(res, status, {
      ok: false,
      error: code,
      message: (e && e.message) || '서버 오류',
    });
  }
};
