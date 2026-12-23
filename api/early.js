// 마이심복 조착레이더·시간준수 조회 API (읽기 전용 · BIS 호출 0회)
// - GET /api/early?day=YYYY-MM-DD
// - day 생략 시 오늘(KST) 버킷과 보관 중인 날짜 목록 days[] 를 함께 반환
// - 응답 스키마는 기존 #early/#ontime 의 날짜 버킷({ items, ontimeMap, lateMap, punctualMap })과 같다

const core = require('../lib/early-core.js');
const srv = require('../lib/early-server.js');

const DAYS_SET = 'mysim:early:days';
const DAY_PREFIX = 'mysim:early:day:';
const LATEST_KEY = 'mysim:early:latest';
const KEEP_DAYS = 60;

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

/* ── 임시 일회성 정리 목록 (확인 후 다음 커밋에서 제거) ──
   2026-12-23 77번 천교 출발 직후 BIS가 도동 종점을 돌려줘 찍힌 가짜 조기도착(40분·38분) 2건 */
const PURGE_ARRIVE_KEYS = {
  '2026-12-23|arrive|77|2|4|1|3550': true,
  '2026-12-23|arrive|77|1|4|1|3552': true,
};

module.exports = async function handler(req, res) {
  srv.cors(res, 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'GET') {
    return srv.send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }
  try {
    const nowMs = Date.now();
    const nowK = core.kstNowDate(nowMs);
    const today = core.kstIsoDate(nowK);
    const qDay = String((req.query && req.query.day) || '').trim();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(qDay) ? qDay : today;

    const [dayRaw, daysRaw, latestRaw] = await srv.redis([
      ['GET', DAY_PREFIX + day],
      ['SMEMBERS', DAYS_SET],
      ['GET', LATEST_KEY],
    ]);
    const bucket = parseJson(dayRaw, null);

    /* 임시 일회성 정리: 지정된 가짜 조기도착 키를 날짜 버킷에서 제거한다 (확인 후 제거) */
    if (bucket && Array.isArray(bucket.items)) {
      const kept = bucket.items.filter((it) => !(it && PURGE_ARRIVE_KEYS[it.key]));
      if (kept.length !== bucket.items.length) {
        bucket.items = kept;
        const ttl = Number(await srv.redis(['TTL', DAY_PREFIX + day]));
        await srv.redis(['SET', DAY_PREFIX + day, JSON.stringify(bucket), 'EX', (ttl > 0 ? ttl : KEEP_DAYS * 86400)]);
      }
    }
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
      items: [], ontimeMap: {}, lateMap: {}, punctualMap: {},
      lastScan: null, lastScanIso: null, scanCount: 0, live: null,
    };
    const latest = parseJson(latestRaw, null);

    return srv.send(res, 200, {
      ok: true,
      day: day,
      today: today,
      requestedDay: qDay || null,
      days: days,
      items: Array.isArray(b.items) ? b.items : [],
      ontimeMap: (b.ontimeMap && typeof b.ontimeMap === 'object') ? b.ontimeMap : {},
      lateMap: (b.lateMap && typeof b.lateMap === 'object') ? b.lateMap : {},
      punctualMap: (b.punctualMap && typeof b.punctualMap === 'object') ? b.punctualMap : {},
      lastScan: b.lastScan || null,
      lastScanIso: b.lastScanIso || null,
      scanCount: Number(b.scanCount) || 0,
      live: b.live || null,
      latest: latest,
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
