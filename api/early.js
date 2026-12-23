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
