// 마이심복 조착레이더·시간준수 판정 핵심 로직 (서버용)
// - work/bus-template.html 의 earlyAnalyze / earlyCommitLog / sch* / bis* 함수를 그대로 옮긴 것
// - 서버는 UTC 로 돌기 때문에 시각 계산은 KST(+9h) 기준 nowK(Date) 로 처리한다
// - 외부 의존 없음(순수 함수) — 퀵JS 단위 테스트에서 그대로 실행할 수 있다

var EARLY_KEEP_DAYS = 60;
var EARLY_NEAR_PROG = 0.85;
var EARLY_NEAR_STOPS = 5;
var EARLY_EARLY_MIN = 8;     /* 종점 부근 조착 기준: 8분 이상 빠름 */
var EARLY_MAX_MIN = 40;      /* 조기도착 최대 상한: 40분 초과는 비정상(차고지 대기·단말기 미갱신 등)으로 판정 제외 */
var EARLY_LATE_MIN = -8;     /* 종점 부근 지연도착 기준: 8분 이상 늦음(diffMin <= -8) */
/* 출발 직후 오탐 방어: 종점 부근 판정은 출발 뒤 (소요시간 × 진행률 × 이 비율) 이상 지났을 때만 인정한다.
   BIS가 출발 순간 반대편 종점 정류장을 돌려줘 prog≈1이 되면 diff 40 같은 가짜 조기도착이 찍힌다. */
var EARLY_MIN_ELAPSED_RATIO = 0.5;
/* ── 종점 GPS 2.5km 검증(2026-12-31) ──
   광주 BIS busLocationInfo 레코드에는 위경도가 없다(CURR_STOP_ID·SEQ 만 온다).
   lineStationInfo 의 정류장 좌표(LATITUDE·LONGITUDE)로 현재 정류장 위치를 구해 종점 정류장과의
   Haversine 거리를 재고, 2.5km 를 넘으면 잘못된 정류장 순번·방향으로 보고 종점 도착 판정을 거부한다.
   레코드에 위경도(lat/lng 등)가 함께 오면 그 값을 정류장 좌표보다 우선한다. */
var EARLY_TERM_MAX_KM = 2.5;
/* ── 조발(조기출발) 탐지(2026-12-31) ──
   기점 출발 후 2~8번째 정류장에 있는 버스 위치로 출발 시각을 역산한다.
   · 시간표 평균 소요를 정류장 간 거리 비율로 배분해 추정 출발(estDep)을 구하고
   · 물리적 최소 소요(거리 ÷ 45km/h)와 BIS 갱신 여유 1분을 빼도 정시 출발로는 닿지 못할 때만 인정한다 */
var EARLY_DEP_MIN_ORD = 2;
var EARLY_DEP_MAX_ORD = 8;
var EARLY_DEP_MIN_MIN = 3;   /* 2027-01-02: 최소 3분 이상 빠름만 조발 후보(1~2분 오탐 방지) */
var EARLY_DEP_MAX_MIN = 15;
/* 조발 후보 2회 연속 확인(2027-01-02): 30초~240초 이내 같은 회차가 다시 조발(>=3분)로 잡혀야 확정 */
var EARLY_DEP_CONFIRM_MIN_MS = 30000;
var EARLY_DEP_CONFIRM_MAX_MS = 240000;
var EARLY_DEP_PENDING_CAP = 200;
/* 같은 회차의 조착↔정착↔지연 최종 판정 1건 교체는 2027-01-02 이후 버킷에만 적용(과거 버킷 items 재작성 금지) */
var EARLY_FAIR_FROM_DAY = '2027-01-02';
/* 노선별 실제 정체/지연 통계 자체 축적(2027-01-02) — 전역 키 1개에 경량 맵으로만 쌓는다(응답·items 무영향)
   entries: { "w|177|07": [count, sumDiffMin, sumAbsDiffMin] }
   applied: { "day|route|trip|round|dir|car4": { b: bucketKey, d: diffMin } } — 같은 회차 교체 시 옛 값 빼고 새 값 더함 */
var EARLY_DELAY_STATS_KEY = 'mysim:early:delayStats';
var EARLY_DEP_MAX_SPEED_KMH = 45;
var EARLY_DEP_LAG_MIN = 1;
var EARLY_DEP_CAP = 100;
var EARLY_ROUTES = ['13', '31', '40', '63', '64', '68', '69', '70', '70-1', '71', '74', '75', '77', '94', '170', '177'];

/* 시간준수(#ontime): 종점 부근에서 7분 빠름(diffMin<=7) ~ 7분 늦음(diffMin>=-7)
   조기도착 하한(EARLY_EARLY_MIN=8)과 빈틈 없이 맞물려 6~7분 빠름도 시간준수에 포함하고,
   지연도착 기준(EARLY_LATE_MIN=-8 · diffMin<=-8)과 겹치지 않게 -7분까지 — -8분 이하는 지연도착에만 넣는다 */
var PUNCTUAL_FAST_LIMIT = 7;
var PUNCTUAL_LATE_LIMIT = 7;

/* ── 대한민국 법정공휴일 ──
   「관공서의 공휴일에 관한 규정」(대통령령 제36290호, 2026-04-30 일부개정) 제2조·제3조 + 「공휴일에 관한 법률」 기준.
   - 2026년: 제헌절(7/17)·노동절(5/1) 공휴일 지정, 6/3 전국동시지방선거일 포함
   - 2027년: 대체공휴일 7일(설날 2/9, 노동절 5/3, 제헌절 7/19, 광복절 8/16, 개천절 10/4, 한글날 10/11, 기독탄신일 12/27) 포함
   - 토·일요일은 schDayType 에서 따로 공휴일로 본다. 임시공휴일은 정부가 지정하면 이 표에 추가한다.
   - work/bus-template.html 의 KR_HOLIDAYS 와 같은 목록을 유지한다. */
var KR_HOLIDAYS = {
  /* 2026 */
  '2026-01-01': '신정',
  '2026-02-16': '설날 전날',
  '2026-02-17': '설날',
  '2026-02-18': '설날 다음 날',
  '2026-03-01': '삼일절',
  '2026-03-02': '대체공휴일(삼일절)',
  '2026-05-01': '노동절',
  '2026-05-05': '어린이날',
  '2026-05-24': '부처님오신날',
  '2026-05-25': '대체공휴일(부처님오신날)',
  '2026-06-03': '전국동시지방선거일',
  '2026-06-06': '현충일',
  '2026-07-17': '제헌절',
  '2026-08-15': '광복절',
  '2026-08-17': '대체공휴일(광복절)',
  '2026-09-24': '추석 전날',
  '2026-09-25': '추석',
  '2026-09-26': '추석 다음 날',
  '2026-10-03': '개천절',
  '2026-10-05': '대체공휴일(개천절)',
  '2026-10-09': '한글날',
  '2026-12-25': '기독탄신일',
  /* 2027 */
  '2027-01-01': '신정',
  '2027-02-06': '설날 전날',
  '2027-02-07': '설날',
  '2027-02-08': '설날 다음 날',
  '2027-02-09': '대체공휴일(설날)',
  '2027-03-01': '삼일절',
  '2027-05-01': '노동절',
  '2027-05-03': '대체공휴일(노동절)',
  '2027-05-05': '어린이날',
  '2027-05-13': '부처님오신날',
  '2027-06-06': '현충일',
  '2027-07-17': '제헌절',
  '2027-07-19': '대체공휴일(제헌절)',
  '2027-08-15': '광복절',
  '2027-08-16': '대체공휴일(광복절)',
  '2027-09-14': '추석 전날',
  '2027-09-15': '추석',
  '2027-09-16': '추석 다음 날',
  '2027-10-03': '개천절',
  '2027-10-04': '대체공휴일(개천절)',
  '2027-10-09': '한글날',
  '2027-10-11': '대체공휴일(한글날)',
  '2027-12-25': '기독탄신일',
  '2027-12-27': '대체공휴일(기독탄신일)'
};
function krHolidayName(dateIso) {
  return KR_HOLIDAYS[String(dateIso || '')] || '';
}

/* 을로운수 운행 노선 (광주 BIS LINE_ID) — work/bus-template.html EUL_LINES 와 동일 */
var EUL_LINES = [
  { lineId: 124, route: '13', label: '13' },
  { lineId: 149, route: '31', label: '31' },
  { lineId: 157, route: '40', label: '40' },
  { lineId: 179, route: '63', label: '63' },
  { lineId: 180, route: '64', label: '64' },
  { lineId: 182, route: '68', label: '68' },
  { lineId: 183, route: '69', label: '69' },
  { lineId: 184, route: '70', label: '70' },
  { lineId: 185, route: '70-1', label: '70-1' },
  { lineId: 186, route: '71', label: '71', sub: '서창' },
  { lineId: 187, route: '71', label: '71', sub: '봉학' },
  { lineId: 190, route: '74', label: '74' },
  { lineId: 191, route: '75', label: '75' },
  { lineId: 193, route: '77', label: '77' },
  { lineId: 218, route: '94', label: '94' },
  { lineId: 226, route: '170', label: '170' },
  { lineId: 227, route: '177', label: '177' }
];

function earlyPad2(n) { return (n < 10 ? '0' : '') + n; }
function kstNowDate(nowMs) { return new Date(Number(nowMs) + 9 * 3600 * 1000); }
/* KST 기준 날짜 문자열 YYYY-MM-DD (nowK 는 kstNowDate 로 만든 Date) */
function kstIsoDate(nowK) {
  return nowK.getUTCFullYear() + '-' + earlyPad2(nowK.getUTCMonth() + 1) + '-' + earlyPad2(nowK.getUTCDate());
}
/* KST ISO 타임스탬프 (예: 2026-12-22T17:30:00+09:00) */
function kstIsoStamp(nowK) {
  return kstIsoDate(nowK) + 'T' + earlyPad2(nowK.getUTCHours()) + ':' + earlyPad2(nowK.getUTCMinutes()) + ':' + earlyPad2(nowK.getUTCSeconds()) + '+09:00';
}
function kstHm(nowK) { return earlyPad2(nowK.getUTCHours()) + ':' + earlyPad2(nowK.getUTCMinutes()); }
function earlyMinToHm(min) {
  if (min == null) return '--:--';
  min = ((Math.round(min) % 1440) + 1440) % 1440;
  return earlyPad2(Math.floor(min / 60)) + ':' + earlyPad2(min % 60);
}

function car4Of(v) {
  return String(v == null ? '' : v).replace(/[^0-9]/g, '').slice(-4);
}
function normDriverName(v) {
  return String(v == null ? '' : v).replace(/#/g, '').replace(/\s+/g, ' ').trim();
}
function dMapRows(rows) {
  return (rows || []).map(function (r) {
    var daemu = /#\s*$/.test(r.driver || '');
    var name = normDriverName(r.driver);
    return {
      route: r.route, trip: r.trip, car: r.car, origin: r.origin, time: r.time,
      note: r.note || '', driverRaw: r.driver, driver: name, daemu: daemu
    };
  });
}
function liveRouteMatch(lineName, route) {
  var rn = String(route || '');
  return String(lineName) === rn || String(lineName).indexOf(rn + '(') === 0;
}
function homeTodayIso(dispatch, history, nowK) {
  /* 조착레이더 기준일은 항상 실제 오늘(KST)이다.
     dispatch.json 이 내일 배차로 먼저 넘어가 있어도 오늘 날짜를 내일로 끌어올리지 않는다.
     (예전 코드는 dispatch.date 가 미래면 그 날짜를 오늘로 써서, 오늘 운행 차량을
      내일 배차표에 매칭해 오매칭·평균 조착 왜곡이 생겼다) */
  return kstIsoDate(nowK);
}
function liveRefDispatch(dispatch, history, iso) {
  var dates = (history && history.dates) ? history.dates : [];
  var i;
  /* 1순위: dispatch-history.json 의 오늘 날짜 항목 */
  for (i = 0; i < dates.length; i++) {
    if (dates[i].date === iso && dates[i].rows && dates[i].rows.length) {
      return { date: iso, rows: dMapRows(dates[i].rows), today: true };
    }
  }
  /* 2순위: dispatch.json 이 오늘 날짜일 때만 사용한다.
     내일 배차로 넘어간 dispatch.json 을 오늘 운행에 매칭하면 안 된다. */
  if (dispatch && dispatch.rows && dispatch.rows.length && dispatch.date === iso) {
    return { date: dispatch.date, rows: dMapRows(dispatch.rows), today: true };
  }
  var past = dates.filter(function (x) { return x.date <= iso; })
    .sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
  for (i = 0; i < past.length; i++) {
    if (past[i].rows && past[i].rows.length) return { date: past[i].date, rows: dMapRows(past[i].rows), today: false };
  }
  return { date: iso, rows: [], today: true };
}
function liveTodayDispRow(lineName, car4, ref) {
  var rows = (ref && ref.rows) ? ref.rows : [];
  var other = null;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (car4Of(r.car) !== car4) continue;
    if (liveRouteMatch(lineName, r.route)) return { row: r, sameRoute: true };
    if (!other) other = { row: r, sameRoute: false };
  }
  return other;
}

/* ── 시간표 ───────────────────────────── */
function schTmin(s) {
  var m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function schDayType(dateIso) {
  var p = String(dateIso || '').split('-');
  if (p.length < 3) return 'weekday';
  var d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  var w = d.getUTCDay();
  /* 토·일요일과 대한민국 법정공휴일(KR_HOLIDAYS)은 공휴일 시간표로 본다 */
  return (w === 0 || w === 6 || krHolidayName(dateIso)) ? 'holiday' : 'weekday';
}
function schLegByNoDir(legs, no, dir) {
  for (var i = 0; i < legs.length; i++) {
    if (String(legs[i].no) === String(no) && String(legs[i].dir) === String(dir)) return legs[i];
  }
  return null;
}
function schCarFor(timetable, route, trip, dayType) {
  var tt = timetable ? timetable[dayType] : null;
  var info = tt && tt.routes ? tt.routes[String(route)] : null;
  if (!info || !info.cars || !info.cars.length) return null;
  var want = String(trip), i, m;
  for (i = 0; i < info.cars.length; i++) {
    m = /^(\d+)/.exec(String(info.cars[i].l || ''));
    if (m && m[1] === want) return info.cars[i];
  }
  var idx = Number(trip) - 1;
  return (idx >= 0 && idx < info.cars.length) ? info.cars[idx] : null;
}
function schNormRows(car) {
  var rows = car.r || [];
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var v = (rows[i].v || []).slice();
    /* 도착시간 = 다음 출발시간 − 휴게시간 (도착이 비어 있을 때 계산) */
    for (var dir = 0; dir < 2; dir++) {
      if (!v[dir] && v[2 + dir] && v[4 + dir]) {
        var tm = schTmin(v[2 + dir]) - schTmin(v[4 + dir]);
        if (tm != null && tm >= 0) {
          var hh = Math.floor(tm / 60), mmm = tm % 60;
          v[dir] = (hh < 10 ? '0' : '') + hh + ':' + (mmm < 10 ? '0' : '') + mmm;
        }
      }
    }
    out.push({ r: String(rows[i].r), v: v });
  }
  return out;
}
function schLegs(car) {
  var d = car.d || ['기점', '종점'];
  var rows = schNormRows(car);
  var legs = [];
  var seq = 0;
  for (var i = 0; i < rows.length; i++) {
    var v = rows[i].v;
    var start = legs.length;
    for (var dir = 0; dir < 2; dir++) {
      var dep = v[2 + dir];
      if (!dep) continue;
      var arr = '', brk = '';
      if (dir === 0) {
        if (v[1]) { arr = v[1]; brk = v[5] || ''; }
        else {
          for (var j = i + 1; j < rows.length; j++) {
            var vv = rows[j].v;
            if (vv[1]) { arr = vv[1]; brk = vv[5] || ''; break; }
            if (vv[2] || vv[3]) break;
          }
        }
      } else {
        for (var k = i + 1; k < rows.length; k++) {
          var v2 = rows[k].v;
          if (v2[0]) { arr = v2[0]; brk = v2[4] || ''; break; }
          if (v2[2] || v2[3]) break;
        }
      }
      legs.push({ round: rows[i].r, no: 0, dir: dir, from: d[dir], to: d[1 - dir], dep: dep, arr: arr, brk: brk });
    }
    /* 실제 운행이 있는 행만 첫 운행부터 1회차, 2회차… 로 매긴다 */
    if (legs.length > start) {
      seq++;
      for (var n = start; n < legs.length; n++) legs[n].no = seq;
    }
  }
  return legs;
}

/* ── 좌표·거리·종점 GPS 검증 ──────────────────── */
function earlyNumField(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (var i = 0; i < keys.length; i++) {
    var v = obj[keys[i]];
    if (v === null || v === undefined || v === '') continue;
    var n = Number(v);
    if (isFinite(n)) return n;
  }
  return null;
}
/* 대한민국 범위(위도 33~39.5 · 경도 124~132) 안의 값만 좌표로 인정한다 — 0·픽셀 좌표 배제 */
function earlyCoord(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var lat = earlyNumField(obj, ['LATITUDE', 'latitude', 'LAT', 'lat', 'YPOS', 'ypos']);
  var lng = earlyNumField(obj, ['LONGITUDE', 'longitude', 'LNG', 'lng', 'lon', 'LON', 'XPOS', 'xpos']);
  if (lat == null || lng == null) return null;
  if (lat < 33 || lat > 39.5 || lng < 124 || lng > 132) return null;
  return { lat: lat, lng: lng };
}
function earlyHaversineKm(lat1, lng1, lat2, lng2) {
  var rad = Math.PI / 180;
  var dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}
/* 시간표 방향(seg)의 종점 정류장: seg 0 → 회차지(RETURN_FLAG 3, 없으면 마지막), seg 1 → 마지막 정류장 */
function earlyTermStop(stations, split, seg) {
  if (!stations || !stations.length) return null;
  if (seg === 1) return stations[stations.length - 1];
  if (split && split.hasReturn && split.turnIdx >= 0) return stations[split.turnIdx];
  return stations[stations.length - 1];
}
/* 버스 위치(레코드 위경도 우선 → 현재 정류장 좌표)와 종점 정류장 좌표의 거리(km). 좌표가 없으면 distKm=null */
function earlyTermGps(bus, info, stations, split, seg) {
  var busPos = earlyCoord(bus);
  var stopPos = (info && info.stopLat != null && info.stopLng != null) ? { lat: Number(info.stopLat), lng: Number(info.stopLng) } : null;
  var pos = busPos || stopPos;
  var src = busPos ? 'bus' : (stopPos ? 'stop' : '');
  var term = earlyCoord(earlyTermStop(stations, split, seg));
  if (!pos || !term || !isFinite(pos.lat) || !isFinite(pos.lng)) return { distKm: null, src: src };
  return { distKm: Math.round(earlyHaversineKm(pos.lat, pos.lng, term.lat, term.lng) * 100) / 100, src: src };
}
/* 구간별 기점→정류장 누적 거리(km) — segIdx(0=기점 정류장) 순서의 배열. 조발 탐지의 소요시간 계산용 */
function earlySegCumKm(stations) {
  if (!stations || !stations.length) return null;
  var split = earlyStopSplit(stations);
  var n = stations.length;
  var turnAt = (split && split.hasReturn && split.turnIdx >= 0) ? split.turnIdx : n - 1;
  var a0 = [], a1 = [];
  var i, acc, prev, pt;
  acc = 0; prev = null;
  for (i = 0; i <= turnAt; i++) {
    pt = earlyCoord(stations[i]);
    if (i === 0) { a0.push(0); }
    else {
      if (pt && prev) acc += earlyHaversineKm(prev.lat, prev.lng, pt.lat, pt.lng);
      a0.push(acc);
    }
    if (pt) prev = pt;
  }
  acc = 0; prev = null;
  for (i = turnAt; i < n; i++) {
    pt = earlyCoord(stations[i]);
    if (i === turnAt) { a1.push(0); }
    else {
      if (pt && prev) acc += earlyHaversineKm(prev.lat, prev.lng, pt.lat, pt.lng);
      a1.push(acc);
    }
    if (pt) prev = pt;
  }
  return { seg0: a0, seg1: a1, turnAt: turnAt };
}
/* 조발 판정 — 순수 함수.
   cumKm: 기점에서 relOrd 정류장까지 누적 거리(km) · totalKm: 그 구간 전체 거리(km)
   durMin: 그 구간 시간표 소요(분) · schedDepMin: 정시 출발(분) · nowMin: 현재(분, 소수 가능)
   반환: null 또는 { diffMin, estDepMin, travelEstMin, travelLbMin } */
function earlyDepJudge(cumKm, totalKm, durMin, relOrd, schedDepMin, nowMin) {
  if (!(durMin > 0) || !(totalKm > 0) || !(cumKm > 0)) return null;
  if (!(relOrd >= EARLY_DEP_MIN_ORD && relOrd <= EARLY_DEP_MAX_ORD)) return null;
  if (schedDepMin == null || nowMin == null || !isFinite(schedDepMin) || !isFinite(nowMin)) return null;
  var elapsed = nowMin - schedDepMin;
  if (elapsed < 0) return null;                     /* 정시 출발 시각 전에는 판정하지 않는다 */
  var travelEst = durMin * cumKm / totalKm;         /* 시간표 평균 소요를 거리 비율로 배분한 소요 추정 */
  var travelLb = cumKm / EARLY_DEP_MAX_SPEED_KMH * 60; /* 물리적 최소 소요(정차·신호 대기 무시) */
  if (!(elapsed < travelLb - EARLY_DEP_LAG_MIN)) return null; /* 정시 출발로도 닿는 시간이면 조발이 아니다 */
  var diffRaw = travelEst - elapsed;                /* = schedDep − (now − travelEst) */
  var diffMin = Math.round(diffRaw);
  if (diffMin < EARLY_DEP_MIN_MIN || diffMin > EARLY_DEP_MAX_MIN) return null;
  return { diffMin: diffMin, estDepMin: nowMin - travelEst, travelEstMin: travelEst, travelLbMin: travelLb };
}

/* ── BIS 정류장·위치 ──────────────────── */
function bisStopFor(stations, bus) {
  if (!stations || !stations.length) return null;
  var id = String(bus.CURR_STOP_ID);
  var i;
  var sq = Number(bus.SEQ);
  var hasSeq = (bus.SEQ !== undefined && bus.SEQ !== null && bus.SEQ !== '' && isFinite(sq));
  /* 같은 정류장 ID가 왕복 목록에 두 번 이상(상·하행 공용 등) 있으면 SEQ가 가장 가까운 쪽을 고른다 */
  var idFirst = null, idBest = null, idGap = Infinity;
  for (i = 0; i < stations.length; i++) {
    if (String(stations[i].BUSSTOP_ID) !== id) continue;
    if (!idFirst) idFirst = stations[i];
    if (!hasSeq) continue;
    var gap = Math.abs(Number(stations[i].SEQ) - sq);
    if (isFinite(gap) && gap < idGap) { idGap = gap; idBest = stations[i]; }
  }
  if (idBest) return idBest;
  if (idFirst) return idFirst;
  for (i = 0; i < stations.length; i++) if (Number(stations[i].SEQ) === sq) return stations[i];
  var best = null;
  for (i = 0; i < stations.length; i++) if (Number(stations[i].SEQ) <= sq) best = stations[i];
  return best || stations[0];
}
function bisBusInfo(bus, stations) {
  var st = bisStopFor(stations, bus);
  var total = stations ? stations.length : 0;
  var num = st ? Number(st.BUSSTOP_NUM) : 0;
  var pct = total ? Math.max(0, Math.min(100, Math.round(num / total * 100))) : 0;
  var stc = earlyCoord(st);
  return {
    carno: String(bus.CARNO || ''),
    car4: car4Of(bus.CARNO),
    stopName: st ? String(st.BUSSTOP_NAME || '') : '정류장 확인 중',
    stopNum: num,
    total: total,
    seq: Number(bus.SEQ) || (st ? Number(st.SEQ) : 0),
    pct: pct,
    low: String(bus.LOW_BUS) === '1',
    lineId: Number(bus.LINE_ID),
    stopLat: stc ? stc.lat : null,
    stopLng: stc ? stc.lng : null
  };
}

/* ── 종점 부근 진행률 판정 ────────────── */
function earlyNormTerm(s) {
  return String(s || '').replace(/\(.*?\)/g, '').replace(/[\s·ㆍ.]/g, '').replace(/종점/g, '');
}
function earlyTermMatch(a, b) {
  a = earlyNormTerm(a); b = earlyNormTerm(b);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 2 && b.length >= 2 && (a.indexOf(b) >= 0 || b.indexOf(a) >= 0);
}
/* BIS 정류장 목록은 왕복 전체(첫 구간 → RETURN_FLAG 3 회차점 → 마지막 구간) */
function earlyStopSplit(stations) {
  if (!stations || !stations.length) return null;
  var n = stations.length, turnIdx = -1, i;
  for (i = 0; i < n; i++) {
    if (String(stations[i].RETURN_FLAG) === '3') { turnIdx = i; break; }
  }
  var hasReturn = turnIdx >= 0 && turnIdx < n - 1;
  var turnAt = hasReturn ? turnIdx : n - 1;
  return {
    n: n, hasReturn: hasReturn, turnIdx: turnIdx,
    numStart: Number(stations[0].BUSSTOP_NUM) || 1,
    numTurn: Number(stations[turnAt].BUSSTOP_NUM) || n,
    numEnd: Number(stations[n - 1].BUSSTOP_NUM) || n,
    nameStart: String(stations[0].BUSSTOP_NAME || ''),
    nameTurn: String(stations[turnAt].BUSSTOP_NAME || ''),
    nameEnd: String(stations[n - 1].BUSSTOP_NAME || '')
  };
}
/* segIdx: 해당 구간 기점 정류장(0)에서 몇 정류장째인지. 기점 정차 중이면 0 */
function earlyProgress(split, stopNum) {
  var num = Number(stopNum) || 0;
  if (split.hasReturn) {
    if (num > split.numTurn) {
      var span1 = split.numEnd - split.numTurn;
      var p1 = span1 > 0 ? (num - split.numTurn) / span1 : 1;
      return { seg: 1, prog: Math.max(0, Math.min(1, p1)), remain: Math.max(0, split.numEnd - num), legTotal: span1 + 1, segIdx: Math.max(0, num - split.numTurn) };
    }
    var span0 = split.numTurn - split.numStart;
    var p0 = span0 > 0 ? (num - split.numStart) / span0 : 0;
    return { seg: 0, prog: Math.max(0, Math.min(1, p0)), remain: Math.max(0, split.numTurn - num), legTotal: span0 + 1, segIdx: Math.max(0, num - split.numStart) };
  }
  var span = split.numEnd - split.numStart;
  var p = span > 0 ? (num - split.numStart) / span : 0;
  return { seg: 0, prog: Math.max(0, Math.min(1, p)), remain: Math.max(0, split.numEnd - num), legTotal: span + 1, segIdx: Math.max(0, num - split.numStart) };
}
function earlyLegForDir(legs, dir) {
  for (var i = 0; i < legs.length; i++) if (legs[i].dir === dir) return legs[i];
  return null;
}
/* 시간표 방향(dir 0)이 BIS 왕복 목록의 어느 구간에 대응하는지 출발지 이름으로 판단 */
function earlyDir0Seg(legs, split, row) {
  if (!split.hasReturn) return 0;
  var cands = [];
  var l0 = earlyLegForDir(legs, 0), l1 = earlyLegForDir(legs, 1);
  if (l0) cands.push(l0.from);
  if (row && row.origin) cands.push(row.origin);
  if (l1) cands.push(l1.from);
  for (var i = 0; i < cands.length; i++) {
    if (earlyTermMatch(cands[i], split.nameStart)) return 0;
    if (earlyTermMatch(cands[i], split.nameTurn)) return 1;
  }
  return 0;
}
function earlySegForLeg(leg, legs, split, row) {
  if (!split || !split.hasReturn) return 0;
  var dir0Seg = earlyDir0Seg(legs, split, row);
  return (leg.dir === 0) ? dir0Seg : (1 - dir0Seg);
}
function earlyLegFind(legs, nowMin) {
  var cur = null, next = null, prev = null;
  for (var i = 0; i < legs.length; i++) {
    var lg = legs[i];
    var dp = schTmin(lg.dep), ar = schTmin(lg.arr);
    if (dp == null || ar == null) continue;
    if (nowMin >= dp && nowMin <= ar) { cur = lg; break; }
    if (dp > nowMin && !next) next = lg;
    if (ar < nowMin) prev = lg;
  }
  if (cur) return { kind: 'run', leg: cur };
  if (next) return { kind: prev ? 'break' : 'before', leg: next, prev: prev };
  if (prev) return { kind: 'end', leg: prev };
  return null;
}
/* 🔁 연쇄지연 — 같은 노선·같은 편수(차량)의 이 구간 다음에 이어지는 시간표 출발 시각(분)
   · 시간표 legs 는 실제 출발 순서이고, 한 회차(no) 안에 왕복 두 방향 구간(dir 0→1)이 들어 있다
   · 도착 추정 시각(estMin)이 이 다음 출발 시각을 넘기면(estMin > nextDepMin) 다음 출발이 밀린 연쇄지연
   · 시간표의 마지막 구간(마지막 회차)은 다음 출발이 없으므로 null */
function earlyNextDepMin(legs, lg) {
  if (!legs || !lg) return null;
  var i;
  for (i = 0; i < legs.length; i++) { if (legs[i] === lg) break; }
  if (i >= legs.length) {
    for (i = 0; i < legs.length; i++) {
      if (String(legs[i].no) === String(lg.no) && String(legs[i].dir) === String(lg.dir)) break;
    }
  }
  if (i >= legs.length || i + 1 >= legs.length) return null;
  return schTmin(legs[i + 1].dep);
}

/* ── 현재 시각에 운행 중인 회차가 있는 노선만 고른다 ── */
function activeLineEntries(ref, ctx) {
  var out = [];
  if (!ref || !ref.today) return out;
  var dayType = schDayType(ref.date);
  var nowMin = ctx.nowK.getUTCHours() * 60 + ctx.nowK.getUTCMinutes();
  var activeRoutes = {};
  var legsCache = {};
  (ref.rows || []).forEach(function (r) {
    var rk = String(r.route);
    if (activeRoutes[rk]) return;
    var ck = rk + '|' + r.trip + '|' + dayType;
    var legs = legsCache[ck];
    if (!legs) {
      var car = schCarFor(ctx.timetable, r.route, r.trip, dayType);
      legs = car ? schLegs(car) : [];
      legsCache[ck] = legs;
    }
    for (var i = 0; i < legs.length; i++) {
      var dp = schTmin(legs[i].dep), ar = schTmin(legs[i].arr);
      if (dp == null || ar == null) continue;
      if (nowMin >= dp && nowMin <= ar) { activeRoutes[rk] = true; return; }
    }
  });
  for (var i = 0; i < EUL_LINES.length; i++) {
    if (activeRoutes[String(EUL_LINES[i].route)]) out.push(EUL_LINES[i]);
  }
  return out;
}

/* 출발 직후 오탐 방어 — 경과 시간이 (소요시간 × 진행률 × EARLY_MIN_ELAPSED_RATIO) 보다 짧은데
   종점 부근(near)으로 잡히면 물리적으로 불가능한 진행률로 보고 판정을 보류한다.
   예: 77번 천교 12:40 출발(40분) 직후 BIS가 도동 종점(prog 1)을 돌려준 스캔 → 40분 조착 오탐 */
function earlyTooSoon(dur, prog, elapsedMin) {
  if (!(dur > 0) || !(prog > 0) || elapsedMin == null || !isFinite(elapsedMin)) return false;
  return elapsedMin < dur * prog * EARLY_MIN_ELAPSED_RATIO;
}

/* ── 판정 본체 (work/bus-template.html earlyAnalyze 와 동일) ──
   ctx = { dispatch, history, timetable, nowMs, nowK, todayIso } */
function earlyAnalyze(lines, ref, ctx) {
  var todayIso = ctx.todayIso;
  var refToday = !!(ref.today && ref.date === todayIso);
  var dayType = schDayType(ref.date);
  var nowMin = ctx.nowK.getUTCHours() * 60 + ctx.nowK.getUTCMinutes();
  var nowSec = nowMin + (ctx.nowK.getUTCSeconds() + (ctx.nowK.getUTCMilliseconds ? ctx.nowK.getUTCMilliseconds() / 1000 : 0)) / 60;
  var opDay = kstIsoDate(ctx.nowK);
  var items = [];
  var nextPrev = {};

  lines.forEach(function (ln) {
    if (!ln || !ln.ent) return;
    if (ln.error) { items.push({ error: true, route: ln.ent.route, message: '' }); return; }
    var stations = ln.stations || [];
    var split = earlyStopSplit(stations);
    var cumKm = earlySegCumKm(stations);
    var lineName = '';
    for (var si = 0; si < stations.length; si++) { lineName = String(stations[si].LINE_NAME || ''); if (lineName) break; }
    if (!lineName) lineName = ln.ent.label;
    (ln.locs || []).forEach(function (bus) {
      var info = bisBusInfo(bus, stations);
      info.lineId = ln.ent.lineId;
      var carKey = ln.ent.lineId + '|' + info.car4;
      var rec = {
        route: ln.ent.route, lineId: ln.ent.lineId, carKey: carKey,
        car4: info.car4, carno: info.carno,
        stopName: info.stopName, stopNum: info.stopNum, total: info.total, low: info.low,
        status: 'unknown', verdict: '', phase: '', roundKey: '',
        driver: '', daemu: false, trip: '', round: '', dir: 0, to: '', from: '', origin: '',
        dep: '', arr: '', diffMin: null, estMin: null, prog: null, remain: null, nextDep: '', note: '',
        chainDelay: false, nextDepTime: '',
        arrSrc: '', termDistKm: null, earlyDep: null
      };
      var hit = refToday ? liveTodayDispRow(lineName, info.car4, ref) : null;
      var dRow = (hit && hit.sameRoute) ? hit.row : null;
      if (!dRow) {
        rec.status = 'unmatched';
        rec.note = refToday ? '오늘 배차표 미매칭' : '오늘 배차표 없음';
        items.push(rec); return;
      }
      rec.driver = dRow.driver; rec.daemu = !!dRow.daemu; rec.trip = dRow.trip; rec.origin = dRow.origin || '';
      var car = schCarFor(ctx.timetable, dRow.route, dRow.trip, dayType);
      if (!car) { rec.status = 'no-tt'; rec.note = '시간표 미등록 노선'; items.push(rec); return; }
      var legs = schLegs(car);
      var found = earlyLegFind(legs, nowMin);
      if (!found) return;

      var lg = null;
      if (found.kind === 'run') {
        lg = found.leg;
      }
      if (!lg) {
        if (found.kind === 'break') {
          rec.status = 'break';
          rec.round = found.prev ? found.prev.no : '';
          rec.dir = found.prev ? found.prev.dir : 0;
          rec.to = found.leg.to;
          rec.nextDep = found.leg.dep;
          rec.from = found.leg.from;
          nextPrev[carKey] = { roundKey: '', state: 'waiting', ts: ctx.nowMs };
          items.push(rec); return;
        }
        if (found.kind === 'before') {
          rec.status = 'before';
          rec.to = found.leg.to;
          rec.from = found.leg.from;
          rec.nextDep = found.leg.dep;
          rec.round = found.leg.no;
          nextPrev[carKey] = { roundKey: '', state: 'waiting', ts: ctx.nowMs };
          items.push(rec); return;
        }
        /* kind === 'end' (막차 도착 후) 차량은 현황에서 생략 */
        return;
      }

      var dur = schTmin(lg.arr) - schTmin(lg.dep);
      rec.from = lg.from; rec.to = lg.to; rec.round = lg.no; rec.dir = lg.dir;
      rec.dep = lg.dep; rec.arr = lg.arr; rec.status = 'run';
      rec.roundKey = [opDay, rec.route, rec.trip, lg.no, lg.dir, rec.car4].join('|');
      var prevRec = (ctx.prevMap || {})[carKey] || null;
      var isNewRound = !prevRec || prevRec.roundKey !== rec.roundKey;

      if (split) {
        var pr = earlyProgress(split, info.stopNum);
        rec.prog = pr.prog; rec.remain = pr.remain;
        var seg = earlySegForLeg(lg, legs, split, dRow);
        if (pr.seg !== seg) {
          /* BIS 구간과 시간표 방향이 어긋나면 판정을 보류한다 */
          rec.phase = 'course'; rec.verdict = 'run'; rec.note = '방향 확인 필요';
        } else {
          /* ── 도착 판정 ── */
          rec.estMin = nowMin + Math.round(dur * (1 - pr.prog));
          rec.diffMin = schTmin(lg.arr) - rec.estMin;
          var near = pr.prog >= EARLY_NEAR_PROG || pr.remain <= EARLY_NEAR_STOPS;
          var elapsedMin = nowMin - schTmin(lg.dep);
          /* 종점 GPS 2.5km 검증 — 좌표가 없으면 distKm=null 로 기존 판정을 그대로 둔다 */
          var gps = earlyTermGps(bus, info, stations, split, seg);
          rec.termDistKm = gps.distKm;
          if (near && gps.distKm != null && gps.distKm > EARLY_TERM_MAX_KM) {
            /* 종점에서 2.5km 넘게 떨어진 정류장 — 잘못된 정류장 순번·방향이므로 종점 도착 판정을 거부한다 */
            rec.phase = 'course';
            rec.verdict = 'run';
            rec.note = '종점 위치 확인';
          } else if (near && earlyTooSoon(dur, pr.prog, elapsedMin)) {
            /* 출발 직후 BIS 위치가 반대편 종점으로 잘못 들어와 prog≈1 이 된 경우 — 가짜 조기도착을 찍지 않는다 */
            rec.phase = 'course';
            rec.verdict = 'run';
            rec.note = '출발 직후 위치 확인';
          } else if (near && rec.diffMin > EARLY_MAX_MIN) {
            /* 40분 초과는 차고지 대기·단말기 미갱신·회차 경계 등 비정상 값 — 어디에도 넣지 않는다 */
            rec.phase = 'course';
            rec.verdict = 'run';
            rec.note = '차고지·단말기 확인';
          } else if (near) {
            rec.phase = 'near';
            /* 실위치(actual) = 종점 정류장까지 실제로 도달(remain 0) · 추정(estimated) = 종점 부근 진행률로 역산 */
            rec.arrSrc = (pr.remain <= 0) ? 'actual' : 'estimated';
            if (rec.diffMin >= EARLY_EARLY_MIN && rec.diffMin <= EARLY_MAX_MIN) rec.verdict = 'early';
            else if (rec.diffMin <= EARLY_LATE_MIN) rec.verdict = 'late';
            else rec.verdict = 'ontime';
            /* 🔁 연쇄지연 — 추정 도착 시각이 이 차량의 다음 시간표 출발 시각을 넘기면 표시 (감점은 기존과 동일 0) */
            var nextDepMin = earlyNextDepMin(legs, lg);
            if (nextDepMin != null && rec.estMin > nextDepMin) {
              rec.chainDelay = true;
              rec.nextDepTime = earlyMinToHm(nextDepMin);
            }
          } else {
            /* 종점 부근에 들어오기 전에는 조기도착으로 판정하지 않는다 */
            rec.phase = 'course';
            rec.verdict = 'run';
          }
          /* ── 조발(조기출발) 탐지: 기점 출발 후 2~8번째 정류장 ── */
          var relOrd = pr.segIdx + 1;
          if (cumKm && relOrd >= EARLY_DEP_MIN_ORD && relOrd <= EARLY_DEP_MAX_ORD) {
            var cumArr = (seg === 0) ? cumKm.seg0 : cumKm.seg1;
            var totalKm = (cumArr && cumArr.length) ? cumArr[cumArr.length - 1] : 0;
            var cumNow = (cumArr && pr.segIdx >= 0 && pr.segIdx < cumArr.length) ? cumArr[pr.segIdx] : null;
            var jd = earlyDepJudge(cumNow, totalKm, dur, relOrd, schTmin(lg.dep), nowSec);
            if (jd) {
              rec.earlyDep = {
                key: [opDay, 'earlydep', rec.route, rec.trip, lg.no, lg.dir, lg.dep].join('|'),
                day: opDay, ts: ctx.nowMs, at: kstIsoStamp(ctx.nowK),
                route: rec.route, run: rec.trip, round: lg.no, vehicle: rec.car4, driver: rec.driver, daemu: !!rec.daemu,
                dir: lg.dir, schedDep: lg.dep, estDep: earlyMinToHm(jd.estDepMin), diffMin: jd.diffMin,
                stopName: rec.stopName, relOrd: relOrd
              };
            }
          }
        }
      }
      nextPrev[carKey] = {
        roundKey: rec.roundKey, round: lg.no, dir: lg.dir, dep: lg.dep,
        prog: rec.prog, ts: ctx.nowMs, state: 'run'
      };
      items.push(rec);
    });
  });
  return { items: items, prev: nextPrev };
}

function punctualEligible(it) {
  if (!it || it.error) return false;
  if (String(it.route) === '47') return false;
  if (it.phase !== 'near') return false;
  if (it.diffMin == null || it.diffMin === '') return false;
  var d = Number(it.diffMin);
  if (!isFinite(d)) return false;
  return d >= -PUNCTUAL_LATE_LIMIT && d <= PUNCTUAL_FAST_LIMIT;
}

/* ── 같은 회차 기본 키(day|route|trip|round|dir|car4)에서 type 토큰만 다른 맵 키 삭제 헬퍼 ── */
function earlyMapDelete(obj, key) {
  if (obj && Object.prototype.hasOwnProperty.call(obj, key)) { delete obj[key]; return true; }
  return false;
}
/* 조발 확정 diffMin — 후보들의 중간값(짝수면 가운데 두 값 평균 반올림) */
function earlyDepMedian(arr) {
  var a = (arr || []).filter(function (x) { return typeof x === 'number' && isFinite(x); })
    .sort(function (x, y) { return x - y; });
  if (!a.length) return 0;
  var mid = Math.floor(a.length / 2);
  var v = (a.length % 2) ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  return Math.round(v);
}

/* ── earlyCommitLog 를 서버용으로 옮긴 것: day 버킷(log)을 직접 갱신 ──
   items·ontimeMap·lateMap·punctualMap·earlyDep 에 중복 없이 누적하고, 바뀌었으면 true
   · 종점 부근 최종 판정이 바뀌면(조착→정착/지연 등) 같은 회차의 옛 판정은 삭제하고 최종 1건만 남긴다
   · 조발(조기출발)은 30~240초 뒤 같은 회차가 다시 감지돼야(연속 2회) 확정한다 — 후보는 earlyDepPending
   · 최신 스캔이 비정상(diffMin > EARLY_MAX_MIN 또는 null)이거나 종점 부근이 아니면 옛 판정을 지우지 않는다 */
function earlyCommitInto(log, items, ctx) {
  if (!log || typeof log !== 'object') return false;
  if (Object.prototype.toString.call(log.items) !== '[object Array]') log.items = [];
  if (!log.ontimeMap || typeof log.ontimeMap !== 'object') log.ontimeMap = {};
  if (!log.lateMap || typeof log.lateMap !== 'object') log.lateMap = {};
  if (!log.punctualMap || typeof log.punctualMap !== 'object') log.punctualMap = {};
  if (!log.earlyDep || typeof log.earlyDep !== 'object') log.earlyDep = {};
  if (!log.earlyDepPending || typeof log.earlyDepPending !== 'object') log.earlyDepPending = {};
  var day = kstIsoDate(ctx.nowK);
  var nowMs = ctx.nowMs;
  var hm = kstHm(ctx.nowK);
  var map = {};
  log.items.forEach(function (it) { if (it && it.key) map[it.key] = it; });
  var changed = false;
  var replaced = 0;
  /* 2027-01-02 이후 버킷에만: 같은 회차의 옛 확정 판정(조착↔정착↔지연)을 최종 1건으로 교체 */
  var reconcile = String(day) >= EARLY_FAIR_FROM_DAY;

  /* 조발 후보 정리 — 이번 스캔에서 운행 중(run)으로 보였는데 조발이 아니게 된 후보는 버린다.
     30초 지난 오래된(240초 초과) 후보도 함께 정리한다. */
  var seenRunKeys = {}, detectedEdKeys = {};
  (items || []).forEach(function (it) {
    if (!it || it.error) return;
    if (String(it.route) === '47') return;
    if (it.earlyDep && it.earlyDep.key) detectedEdKeys[it.earlyDep.key] = true;
    if (it.status === 'run' && it.dep) {
      seenRunKeys[[day, 'earlydep', it.route, it.trip, it.round, it.dir, it.dep].join('|')] = true;
    }
  });
  Object.keys(log.earlyDepPending).forEach(function (k) {
    var p = log.earlyDepPending[k];
    var age = nowMs - (Number(p && p.ts) || 0);
    if (detectedEdKeys[k]) return;
    if ((seenRunKeys[k] && age >= EARLY_DEP_CONFIRM_MIN_MS) || age > EARLY_DEP_CONFIRM_MAX_MS) {
      delete log.earlyDepPending[k]; changed = true;
    }
  });

  (items || []).forEach(function (it) {
    if (!it || it.error) return;
    if (String(it.route) === '47') return;

    /* ── 조발(조기출발): 같은 회차 키가 30~240초 뒤 다시 조발(>=3분)로 잡혀야 확정 ── */
    if (it.earlyDep && it.earlyDep.key) {
      var ed = it.earlyDep;
      var pend = log.earlyDepPending[ed.key];
      var gap = pend ? (nowMs - (Number(pend.ts) || 0)) : NaN;
      if (pend && gap >= EARLY_DEP_CONFIRM_MIN_MS && gap <= EARLY_DEP_CONFIRM_MAX_MS) {
        var diffs = (Array.isArray(pend.diffs) && pend.diffs.length) ? pend.diffs.slice() : [pend.diffMin];
        diffs.push(ed.diffMin);
        if (diffs.length > 20) diffs = diffs.slice(diffs.length - 20);
        var hits = (Number(pend.hits) || 1) + 1;
        var eold = log.earlyDep[ed.key];
        var relOrd = Math.max(Number(ed.relOrd) || 0, eold ? (Number(eold.relOrd) || 0) : 0);
        var baseRec = (eold && (Number(eold.relOrd) || 0) > (Number(ed.relOrd) || 0)) ? eold : ed;
        var confirmed = Object.assign({}, baseRec, {
          diffMin: earlyDepMedian(diffs), hits: hits, relOrd: relOrd,
          firstTs: Number(pend.firstTs) || Number(pend.ts) || nowMs, lastTs: nowMs
        });
        log.earlyDep[ed.key] = confirmed;
        log.earlyDepPending[ed.key] = {
          key: ed.key, ts: nowMs, diffMin: confirmed.diffMin, hits: hits, diffs: diffs,
          firstTs: confirmed.firstTs, relOrd: relOrd
        };
        changed = true;
      } else if (pend && gap >= 0 && gap < EARLY_DEP_CONFIRM_MIN_MS) {
        /* 30초 미만 재감지 — 같은 상태의 중복 스캔으로 보고 후보를 그대로 둔다 */
      } else {
        /* 첫 후보(또는 240초 초과로 연속이 끊김) — 아직 확정하지 않는다 */
        log.earlyDepPending[ed.key] = {
          key: ed.key, ts: nowMs, diffMin: ed.diffMin, hits: 1, diffs: [ed.diffMin],
          firstTs: nowMs, relOrd: Number(ed.relOrd) || 0
        };
        changed = true;
      }
      /* 후보 상한 200건 — 오래된 것부터 정리 */
      var pkeys = Object.keys(log.earlyDepPending);
      if (pkeys.length > EARLY_DEP_PENDING_CAP) {
        pkeys.sort(function (a, b) { return (Number(log.earlyDepPending[b].ts) || 0) - (Number(log.earlyDepPending[a].ts) || 0); });
        for (var pi = EARLY_DEP_PENDING_CAP; pi < pkeys.length; pi++) delete log.earlyDepPending[pkeys[pi]];
        changed = true;
      }
    }

    /* ── 종점 부근 최종 판정 — 최신 스캔이 near 이고 diffMin 이 정상 범위일 때만 옛 판정을 교체 ── */
    var near = (it.phase === 'near' && it.diffMin != null && it.diffMin !== '' && isFinite(Number(it.diffMin)));
    var dnum = near ? Number(it.diffMin) : null;
    if (near && dnum > EARLY_MAX_MIN) near = false;   /* 비정상 값(>40분)은 판정을 지우지 않는다 */
    var vEarly = near && it.verdict === 'early' && dnum >= EARLY_EARLY_MIN && dnum <= EARLY_MAX_MIN;
    var vLate = near && it.verdict === 'late' && dnum <= EARLY_LATE_MIN;
    var vOntime = near && it.verdict === 'ontime';
    var akey = [day, 'arrive', it.route, it.trip, it.round, it.dir, it.car4].join('|');
    var lkey = [day, 'late', it.route, it.trip, it.round, it.dir, it.car4].join('|');
    var mkey = [day, 'ontime', it.route, it.trip, it.round, it.dir, it.car4].join('|');
    var pkey = [day, 'punctual', it.route, it.trip, it.round, it.dir, it.car4].join('|');
    if (reconcile) {
      if (vEarly) {
        /* 조착 확정: 정착·지연·시간준수 옛 판정 삭제, arrive 유지 */
        if (earlyMapDelete(map, mkey)) replaced++;
        if (earlyMapDelete(map, lkey)) replaced++;
        if (earlyMapDelete(log.ontimeMap, mkey)) replaced++;
        if (earlyMapDelete(log.lateMap, lkey)) replaced++;
        if (earlyMapDelete(log.punctualMap, pkey)) replaced++;
      } else if (vLate) {
        /* 지연 확정: 조착·정착·시간준수 옛 판정 삭제, late·lateMap 유지 */
        if (earlyMapDelete(map, akey)) replaced++;
        if (earlyMapDelete(log.ontimeMap, mkey)) replaced++;
        if (earlyMapDelete(log.punctualMap, pkey)) replaced++;
      } else if (vOntime) {
        /* 정착 확정: 조착·지연 옛 판정 삭제, ontimeMap·punctualMap 유지 */
        if (earlyMapDelete(map, akey)) replaced++;
        if (earlyMapDelete(map, lkey)) replaced++;
        if (earlyMapDelete(log.lateMap, lkey)) replaced++;
      }
    }

    if (vEarly) {
      var anewSrc = (it.arrSrc === 'actual') ? 'actual' : 'estimated';
      var aold = map[akey];
      /* 실위치(actual)로 확정된 조기도착은 나중의 추정(estimated) 도착으로 덮어쓰지 않는다 */
      if (!(aold && aold.src === 'actual' && anewSrc !== 'actual')) {
        map[akey] = {
          key: akey, day: day, type: 'arrive', ts: nowMs, time: hm,
          route: it.route, trip: it.trip, round: it.round, dir: it.dir, car4: it.car4,
          driver: it.driver, daemu: it.daemu, to: it.to, stopName: it.stopName,
          schedArr: it.arr, estTime: earlyMinToHm(it.estMin), diffMin: it.diffMin,
          src: anewSrc, termDistKm: (it.termDistKm == null ? null : it.termDistKm)
        };
        changed = true;
      }
    }
    /* 종점 부근(phase near) 판정이 지연도착(8분 이상 늦음)이면 상세 레코드(type late) */
    if (vLate) {
      map[lkey] = {
        key: lkey, day: day, type: 'late', ts: nowMs, time: hm,
        route: it.route, trip: it.trip, round: it.round, dir: it.dir, car4: it.car4,
        driver: it.driver, daemu: it.daemu, to: it.to, stopName: it.stopName,
        schedArr: it.arr, estTime: earlyMinToHm(it.estMin), diffMin: it.diffMin,
        chainDelay: !!it.chainDelay, nextDepTime: it.chainDelay ? (it.nextDepTime || '') : ''
      };
      log.lateMap[lkey] = String(it.route);
      changed = true;
    }
    /* 종점 부근 정착이면 ontimeMap에 중복 없이 누적 */
    if (vOntime) {
      if (!log.ontimeMap[mkey]) { log.ontimeMap[mkey] = String(it.route); changed = true; }
    }
    /* 시간준수(#ontime): 종점 부근 7분 빠름 ~ 7분 늦음이면 회차별 1건으로 누적(최신 값으로 갱신) */
    if (punctualEligible(it)) {
      var pnew = {
        key: pkey, day: day, ts: nowMs, time: hm,
        route: it.route, trip: it.trip, round: it.round, dir: it.dir, car4: it.car4,
        driver: it.driver, daemu: it.daemu, to: it.to, stopName: it.stopName,
        schedArr: it.arr, estTime: earlyMinToHm(it.estMin), diffMin: it.diffMin
      };
      var pold = log.punctualMap[pkey];
      if (!pold || pold.day !== pnew.day || pold.driver !== pnew.driver || pold.daemu !== pnew.daemu ||
          pold.to !== pnew.to || pold.stopName !== pnew.stopName || pold.schedArr !== pnew.schedArr ||
          pold.estTime !== pnew.estTime || pold.diffMin !== pnew.diffMin) {
        log.punctualMap[pkey] = pnew;
        changed = true;
      }
    }
  });
  if (replaced) { log.replacedCount = (Number(log.replacedCount) || 0) + replaced; changed = true; }
  if (!changed) return false;
  var list = [];
  Object.keys(map).forEach(function (k) { list.push(map[k]); });
  list.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
  /* items 상한 1000건 — 하루 실제 최대(~300건)보다 넉넉해 이른 아침 기록이 밀려나지 않는다(2026-12-23·12-30·12-31 200건 잘림) */
  if (list.length > 1000) list = list.slice(0, 1000);
  log.items = list;
  /* lateMap도 상세 목록(type late)과 1:1 유지 — 1000건 상한으로 밀려난 지연도착 키는 함께 정리 */
  var lateMapSync = {};
  list.forEach(function (x) { if (x && x.type === 'late' && x.key) lateMapSync[x.key] = String(x.route); });
  log.lateMap = lateMapSync;
  /* earlyDep 상한 — 최근 것부터 EARLY_DEP_CAP 건만 남긴다 */
  var ekeys = Object.keys(log.earlyDep);
  if (ekeys.length > EARLY_DEP_CAP) {
    ekeys.sort(function (a, b) { return (Number(log.earlyDep[b].ts) || 0) - (Number(log.earlyDep[a].ts) || 0); });
    var ekeep = {};
    for (var ei = 0; ei < EARLY_DEP_CAP; ei++) ekeep[ekeys[ei]] = log.earlyDep[ekeys[ei]];
    log.earlyDep = ekeep;
  }
  return true;
}

/* ── 노선별 실제 정체/지연 통계 축적 (2027-01-02) ─────────────────────
   early-scan 이 이미 계산한 종점 부근(phase === 'near') 판정을 같은 회차당 1건으로만 누적한다.
   - 키: dayType|route|hourBucket (w|177|07 · h|68|18) — dayType 은 schDayType, hour 는 예정 도착시각(schArr)의 시
   - 값: [count, sumDiffMin, sumAbsDiffMin]
   - 비정상(|diffMin| > 40 · null) · 47번 · 정식 16개 노선 밖은 제외
   - 같은 회차가 다시 판정되면 applied 맵의 옛 값을 빼고 새 값을 더해 이중 집계를 막는다(delta update) */
function earlyDelayStatsKey(day, route, hour) {
  var wd = (schDayType(day) === 'holiday') ? 'h' : 'w';
  return wd + '|' + String(route) + '|' + String(hour);
}
function earlyDelayStatsApply(store, day, items) {
  if (!store || typeof store !== 'object') return false;
  if (!store.entries || typeof store.entries !== 'object') store.entries = {};
  if (!store.applied || typeof store.applied !== 'object') store.applied = {};
  var changed = false;
  (items || []).forEach(function (it) {
    if (!it || it.error) return;
    if (String(it.route) === '47') return;
    if (EARLY_ROUTES.indexOf(String(it.route)) < 0) return;
    if (it.phase !== 'near') return;
    if (it.verdict !== 'early' && it.verdict !== 'ontime' && it.verdict !== 'late') return;
    if (it.diffMin == null || it.diffMin === '' || !isFinite(Number(it.diffMin))) return;
    var d = Number(it.diffMin);
    if (Math.abs(d) > EARLY_MAX_MIN) return;
    var m = /^(\d{1,2}):/.exec(String(it.arr || ''));
    if (!m) return;
    var hh = Number(m[1]);
    if (!(hh >= 0 && hh <= 23)) return;
    var hour = (hh < 10 ? '0' : '') + hh;
    var bkey = earlyDelayStatsKey(day, it.route, hour);
    var rkey = [day, it.route, it.trip, it.round, it.dir, it.car4].join('|');
    var prev = store.applied[rkey];
    var pd = prev ? Number(prev.d) : null;
    var pb = prev ? String(prev.b) : '';
    if (prev && pd === d && pb === bkey) return;   /* 같은 회차 같은 값 — 변경 없음(쓰기 0) */
    if (prev && isFinite(pd) && pb && Array.isArray(store.entries[pb])) {
      var oe = store.entries[pb];
      oe[0] = (Number(oe[0]) || 0) - 1;
      oe[1] = Math.round(((Number(oe[1]) || 0) - pd) * 10) / 10;
      oe[2] = Math.round(((Number(oe[2]) || 0) - Math.abs(pd)) * 10) / 10;
      if (oe[0] <= 0) delete store.entries[pb];
    }
    var e = store.entries[bkey];
    if (!Array.isArray(e)) e = store.entries[bkey] = [0, 0, 0];
    e[0] = (Number(e[0]) || 0) + 1;
    e[1] = Math.round(((Number(e[1]) || 0) + d) * 10) / 10;
    e[2] = Math.round(((Number(e[2]) || 0) + Math.abs(d)) * 10) / 10;
    store.applied[rkey] = { b: bkey, d: d };
    changed = true;
  });
  return changed;
}
/* applied 맵에서 keepFromDay 이전 날짜 회차 기록 정리(전날 회차는 다시 갱신되지 않는다) */
function earlyDelayStatsPrune(store, keepFromDay) {
  if (!store || !store.applied || typeof store.applied !== 'object') return false;
  var removed = false;
  Object.keys(store.applied).forEach(function (k) {
    var d = String(k).split('|')[0];
    if (d < String(keepFromDay)) { delete store.applied[k]; removed = true; }
  });
  return removed;
}
/* 조회용 — entries 맵을 평탄한 배열로 (avg 포함) */
function earlyDelayStatsList(store) {
  var ent = (store && store.entries && typeof store.entries === 'object') ? store.entries : {};
  var out = [];
  Object.keys(ent).forEach(function (k) {
    var p = String(k).split('|');
    var v = ent[k];
    if (p.length < 3 || !Array.isArray(v)) return;
    var c = Number(v[0]) || 0;
    if (c <= 0) return;
    var sum = Math.round((Number(v[1]) || 0) * 10) / 10;
    var sumAbs = Math.round((Number(v[2]) || 0) * 10) / 10;
    out.push({
      key: k, dayType: p[0] === 'h' ? 'holiday' : 'weekday', route: p[1], hour: p[2],
      count: c, sumDiffMin: sum, sumAbsDiffMin: sumAbs,
      avgDiffMin: Math.round(sum / c * 10) / 10, avgAbsDiffMin: Math.round(sumAbs / c * 10) / 10
    });
  });
  out.sort(function (a, b) {
    if (a.dayType !== b.dayType) return a.dayType < b.dayType ? -1 : 1;
    if (a.route !== b.route) return a.route < b.route ? -1 : (a.route > b.route ? 1 : 0);
    return a.hour < b.hour ? -1 : (a.hour > b.hour ? 1 : 0);
  });
  return out;
}

/* 버킷의 earlyDep 맵 → 최신순 배열 */
function earlyDepList(bucket) {
  var m = (bucket && bucket.earlyDep && typeof bucket.earlyDep === 'object') ? bucket.earlyDep : {};
  var out = Object.keys(m).map(function (k) { return m[k]; });
  out.sort(function (a, b) { return (Number(b && b.ts) || 0) - (Number(a && a.ts) || 0); });
  return out;
}

/* ── 공휴일 시간표 기준 날짜 버킷 재계산 (관리자 일회성 정리용) ──
   2026-12-25 처럼 서버가 공휴일을 평일 시간표로 잘못 판정해 저장한 날의 버킷을
   각 레코드의 스캔 시각(time)에 맞는 공휴일 시간표 구간으로 다시 계산해 분류한다.
   - schedArr(구간 도착시각)·diffMin(=schedArr − estTime)·round·dir·to 를 공휴일 시간표 기준으로 다시 채운다
   - earlyAnalyze 와 같은 기준: 출발 직후 오탐(earlyTooSoon)·40분 초과 제외, 8~40 조기도착, 8분 이상 늦음 지연도착,
     -7~7 정착, -7~7 시간준수(지연도착 -8 이하와 겹치지 않게 -7분까지)
   - 상세 기록이 없던 ontimeMap 키는 평일·공휴일 시간표의 같은 회차·방향 구간이 같을 때만 유지한다 */
function earlyRecalcDay(bucket, timetable, day) {
  var out = { items: [], ontimeMap: {}, lateMap: {}, punctualMap: {} };
  if (!bucket || !timetable) return out;
  var arrMap = {}, pMap = {}, covered = {}, src = [];
  (bucket.items || []).forEach(function (x) { if (x && x.key) src.push(x); });
  Object.keys(bucket.punctualMap || {}).forEach(function (k) {
    var x = bucket.punctualMap[k];
    if (x && typeof x === 'object') src.push(x);
  });
  src.forEach(function (rec) {
    if (!rec || !rec.route || rec.trip == null || !rec.time || !rec.estTime || !rec.car4) return;
    covered[rec.route + '|' + rec.trip + '|' + rec.round + '|' + rec.dir + '|' + rec.car4] = true;
    var car = schCarFor(timetable, rec.route, rec.trip, 'holiday');
    if (!car) return;
    var legs = schLegs(car);
    var scanMin = schTmin(rec.time);
    if (scanMin == null) return;
    var found = earlyLegFind(legs, scanMin);
    if (!found || found.kind !== 'run' || !found.leg) return;
    var lg = found.leg;
    var arrMin = schTmin(lg.arr), depMin = schTmin(lg.dep), estMin = schTmin(rec.estTime);
    if (arrMin == null || depMin == null || estMin == null) return;
    var dur = arrMin - depMin;
    if (!(dur > 0)) return;
    var prog = 1 - (estMin - scanMin) / dur;
    if (prog > 1) prog = 1;
    if (prog < 0) prog = 0;
    if (earlyTooSoon(dur, prog, scanMin - depMin)) return;
    var diff = arrMin - estMin;
    if (diff > EARLY_MAX_MIN) return;
    var isEarly = diff >= EARLY_EARLY_MIN;
    var isLate = diff <= EARLY_LATE_MIN;
    var no47 = String(rec.route) !== '47';
    if ((isEarly || isLate) && no47) {
      var type = isLate ? 'late' : 'arrive';
      var key = [day, type, rec.route, rec.trip, lg.no, lg.dir, rec.car4].join('|');
      var rec2 = {
        key: key, day: day, type: type, ts: rec.ts, time: rec.time,
        route: rec.route, trip: rec.trip, round: lg.no, dir: lg.dir, car4: rec.car4,
        driver: rec.driver, daemu: rec.daemu, to: lg.to, stopName: rec.stopName,
        schedArr: lg.arr, estTime: rec.estTime, diffMin: diff,
        chainDelay: false, nextDepTime: ''
      };
      if (isLate) {
        var nextDepMin = earlyNextDepMin(legs, lg);
        if (nextDepMin != null && estMin > nextDepMin) { rec2.chainDelay = true; rec2.nextDepTime = earlyMinToHm(nextDepMin); }
      }
      if (!arrMap[key] || (rec2.ts || 0) >= (arrMap[key].ts || 0)) arrMap[key] = rec2;
    }
    if (no47 && diff >= -PUNCTUAL_LATE_LIMIT && diff <= PUNCTUAL_FAST_LIMIT) {
      var pkey = [day, 'punctual', rec.route, rec.trip, lg.no, lg.dir, rec.car4].join('|');
      var prec = {
        key: pkey, day: day, ts: rec.ts, time: rec.time,
        route: rec.route, trip: rec.trip, round: lg.no, dir: lg.dir, car4: rec.car4,
        driver: rec.driver, daemu: rec.daemu, to: lg.to, stopName: rec.stopName,
        schedArr: lg.arr, estTime: rec.estTime, diffMin: diff
      };
      if (!pMap[pkey] || (prec.ts || 0) >= (pMap[pkey].ts || 0)) pMap[pkey] = prec;
    }
    if (no47 && !isEarly && !isLate) {
      var okey = [day, 'ontime', rec.route, rec.trip, lg.no, lg.dir, rec.car4].join('|');
      out.ontimeMap[okey] = String(rec.route);
    }
  });
  Object.keys(arrMap).forEach(function (k) { out.items.push(arrMap[k]); });
  out.items.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
  /* items 상한 1000건 — 하루 실제 최대(~300건)보다 넉넉 · 200건 상한이면 이른 아침 기록이 잘린다 */
  if (out.items.length > 1000) out.items = out.items.slice(0, 1000);
  out.items.forEach(function (x) { if (x.type === 'late') out.lateMap[x.key] = String(x.route); });
  out.punctualMap = pMap;
  /* 상세 기록이 없던 ontimeMap 키: 평일·공휴일 시간표의 같은 회차·방향 구간이 같을 때만 유지한다 */
  Object.keys(bucket.ontimeMap || {}).forEach(function (k) {
    var p = String(k).split('|');
    if (p.length < 7) return;
    if (covered[p[2] + '|' + p[3] + '|' + p[4] + '|' + p[5] + '|' + p[6]]) return;
    var wc = schCarFor(timetable, p[2], p[3], 'weekday');
    var hc = schCarFor(timetable, p[2], p[3], 'holiday');
    if (!wc || !hc) return;
    var wl = schLegByNoDir(schLegs(wc), p[4], p[5]);
    var hl = schLegByNoDir(schLegs(hc), p[4], p[5]);
    if (!wl || !hl || wl.dep !== hl.dep || wl.arr !== hl.arr) return;
    out.ontimeMap[k] = bucket.ontimeMap[k];
  });
  return out;
}

/* ── 오매칭 잔재 읽기 필터 (일회성·응답 전용) ──────────────────────────
   스캔 당시 dispatch.json 이 다른 날짜 배차로 넘어가 있으면, 서버가 그 배차를
   오늘 배차로 잘못 읽어 타 날짜 차량·기사를 오늘 버킷에 저장했다.
   (2026-12-29 10:12 이전 = dispatch.json 12-30 A조,
    2026-12-27 18:15 이후 = 12-28 A조,
    2026-12-28 11:05~18:20 = 12-29 B조, 18:24 이후 = 12-30 A조)
   Redis 원장은 건드리지 않고 /api/early 응답에서만, 그 날짜·그 시간 창 안이면서
   그날 dispatch-history.json 배차 (route, trip, car4, driver)와 맞지 않는 행을 걷어 낸다.
   - 창 밖의 행과 다른 날짜 버킷은 절대 건드리지 않는다.
   - rows(그날 배차이력)가 없으면 창 안의 행을 모두 오매칭으로 본다.
   - 창 안이라도 그날 배차와 정확히 일치하는 행(정상 운행·겹침)은 그대로 둔다.
   - ontimeMap 키에는 시각·기사가 없으므로, 같은 회차(punctual 키 접미사)의
     오매칭 punctual 기록이 있는 키만 함께 걷어 낸다.
   - 창은 { from: 'HH:MM' }(그 시각 이상), { to: 'HH:MM' }(그 시각 미만), 둘 다(그 사이)다. */
var EARLY_MISMATCH_FILTER = {
  '2026-12-27': { from: '18:15' },
  '2026-12-28': { from: '11:05' },
  '2026-12-29': { to: '10:12' }
};

function earlyRosterKey(route, trip, car4, driver) {
  return String(route) + '|' + String(trip) + '|' + car4Of(car4) + '|' + normDriverName(driver);
}
function earlyMismatchWindow(day) {
  var w = EARLY_MISMATCH_FILTER[String(day || '')] || null;
  if (!w) return null;
  if (typeof w === 'string') return { to: w };
  return { from: w.from ? String(w.from) : '', to: w.to ? String(w.to) : '' };
}
function earlyMismatchRec(rec, roster, win) {
  if (!rec || typeof rec !== 'object' || !win) return false;
  var time = String(rec.time || '');
  if (!time) return false;
  if (win.from && time < win.from) return false;
  if (win.to && time >= win.to) return false;
  var key = earlyRosterKey(rec.route, rec.trip, rec.car4, rec.driver);
  return !roster[key];
}
function filterEarlyMismatch(day, source, rows) {
  var win = earlyMismatchWindow(day);
  if (!win || !source) {
    return {
      items: source && Array.isArray(source.items) ? source.items : [],
      ontimeMap: source && source.ontimeMap ? source.ontimeMap : {},
      lateMap: source && source.lateMap ? source.lateMap : {},
      punctualMap: source && source.punctualMap ? source.punctualMap : {},
      removed: null, window: win, rosterRows: 0
    };
  }
  var roster = {};
  (rows || []).forEach(function (r) {
    if (r) roster[earlyRosterKey(r.route, r.trip, r.car, r.driver)] = true;
  });
  var removed = { items: 0, ontimeMap: 0, lateMap: 0, punctualMap: 0 };
  var wrongSuffix = {};
  var punctualMap = {};
  Object.keys(source.punctualMap || {}).forEach(function (k) {
    var rec = source.punctualMap[k];
    if (earlyMismatchRec(rec, roster, win)) {
      removed.punctualMap++;
      wrongSuffix[String(k).split('|').slice(2).join('|')] = true;
    } else {
      punctualMap[k] = rec;
    }
  });
  var ontimeMap = {};
  Object.keys(source.ontimeMap || {}).forEach(function (k) {
    if (wrongSuffix[String(k).split('|').slice(2).join('|')]) { removed.ontimeMap++; return; }
    ontimeMap[k] = source.ontimeMap[k];
  });
  var removedKeys = {};
  var items = [];
  (source.items || []).forEach(function (it) {
    if (earlyMismatchRec(it, roster, win)) {
      removed.items++;
      if (it && it.key) removedKeys[it.key] = true;
      return;
    }
    items.push(it);
  });
  var lateMap = {};
  Object.keys(source.lateMap || {}).forEach(function (k) {
    if (removedKeys[k]) removed.lateMap++;
    else lateMap[k] = source.lateMap[k];
  });
  return { items: items, ontimeMap: ontimeMap, lateMap: lateMap, punctualMap: punctualMap, removed: removed, window: win, rosterRows: (rows || []).length };
}

/* 스캔 결과 요약 카운트 */
function summarizeLive(items) {
  var out = { activeBuses: 0, seenBuses: 0, nearCount: 0, earlyCount: 0, lateCount: 0, ontimeCount: 0, punctualCount: 0, earlyDepCount: 0 };
  (items || []).forEach(function (it) {
    if (!it || it.error) return;
    if (it.car4) out.seenBuses++;
    if (it.status === 'run') out.activeBuses++;
    if (it.earlyDep && it.earlyDep.key) out.earlyDepCount++;
    if (it.phase === 'near') {
      out.nearCount++;
      if (it.verdict === 'early') out.earlyCount++;
      else if (it.verdict === 'late') out.lateCount++;
      else if (it.verdict === 'ontime') out.ontimeCount++;
    }
    if (punctualEligible(it)) out.punctualCount++;
  });
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    EARLY_KEEP_DAYS: EARLY_KEEP_DAYS,
    EARLY_NEAR_PROG: EARLY_NEAR_PROG,
    EARLY_NEAR_STOPS: EARLY_NEAR_STOPS,
    EARLY_EARLY_MIN: EARLY_EARLY_MIN,
    EARLY_MAX_MIN: EARLY_MAX_MIN,
    EARLY_LATE_MIN: EARLY_LATE_MIN,
    EARLY_MIN_ELAPSED_RATIO: EARLY_MIN_ELAPSED_RATIO,
    EARLY_TERM_MAX_KM: EARLY_TERM_MAX_KM,
    EARLY_DEP_MIN_ORD: EARLY_DEP_MIN_ORD,
    EARLY_DEP_MAX_ORD: EARLY_DEP_MAX_ORD,
    EARLY_DEP_MIN_MIN: EARLY_DEP_MIN_MIN,
    EARLY_DEP_MAX_MIN: EARLY_DEP_MAX_MIN,
    EARLY_DEP_MAX_SPEED_KMH: EARLY_DEP_MAX_SPEED_KMH,
    EARLY_DEP_LAG_MIN: EARLY_DEP_LAG_MIN,
    EARLY_DEP_CAP: EARLY_DEP_CAP,
    EARLY_DEP_CONFIRM_MIN_MS: EARLY_DEP_CONFIRM_MIN_MS,
    EARLY_DEP_CONFIRM_MAX_MS: EARLY_DEP_CONFIRM_MAX_MS,
    EARLY_DEP_PENDING_CAP: EARLY_DEP_PENDING_CAP,
    EARLY_FAIR_FROM_DAY: EARLY_FAIR_FROM_DAY,
    earlyDepMedian: earlyDepMedian,
    EARLY_DELAY_STATS_KEY: EARLY_DELAY_STATS_KEY,
    earlyDelayStatsKey: earlyDelayStatsKey,
    earlyDelayStatsApply: earlyDelayStatsApply,
    earlyDelayStatsPrune: earlyDelayStatsPrune,
    earlyDelayStatsList: earlyDelayStatsList,
    earlyNumField: earlyNumField,
    earlyCoord: earlyCoord,
    earlyHaversineKm: earlyHaversineKm,
    earlyTermStop: earlyTermStop,
    earlyTermGps: earlyTermGps,
    earlySegCumKm: earlySegCumKm,
    earlyDepJudge: earlyDepJudge,
    earlyDepList: earlyDepList,
    EARLY_ROUTES: EARLY_ROUTES,
    PUNCTUAL_FAST_LIMIT: PUNCTUAL_FAST_LIMIT,
    PUNCTUAL_LATE_LIMIT: PUNCTUAL_LATE_LIMIT,
    KR_HOLIDAYS: KR_HOLIDAYS,
    krHolidayName: krHolidayName,
    EUL_LINES: EUL_LINES,
    earlyPad2: earlyPad2,
    kstNowDate: kstNowDate,
    kstIsoDate: kstIsoDate,
    kstIsoStamp: kstIsoStamp,
    kstHm: kstHm,
    earlyMinToHm: earlyMinToHm,
    car4Of: car4Of,
    normDriverName: normDriverName,
    dMapRows: dMapRows,
    liveRouteMatch: liveRouteMatch,
    homeTodayIso: homeTodayIso,
    liveRefDispatch: liveRefDispatch,
    liveTodayDispRow: liveTodayDispRow,
    schTmin: schTmin,
    schDayType: schDayType,
    schCarFor: schCarFor,
    schLegByNoDir: schLegByNoDir,
    schNormRows: schNormRows,
    schLegs: schLegs,
    bisStopFor: bisStopFor,
    bisBusInfo: bisBusInfo,
    earlyNormTerm: earlyNormTerm,
    earlyTermMatch: earlyTermMatch,
    earlyStopSplit: earlyStopSplit,
    earlyProgress: earlyProgress,
    earlyLegForDir: earlyLegForDir,
    earlyDir0Seg: earlyDir0Seg,
    earlySegForLeg: earlySegForLeg,
    earlyLegFind: earlyLegFind,
    earlyNextDepMin: earlyNextDepMin,
    earlyTooSoon: earlyTooSoon,
    activeLineEntries: activeLineEntries,
    earlyAnalyze: earlyAnalyze,
    punctualEligible: punctualEligible,
    earlyCommitInto: earlyCommitInto,
    earlyRecalcDay: earlyRecalcDay,
    EARLY_MISMATCH_FILTER: EARLY_MISMATCH_FILTER,
    filterEarlyMismatch: filterEarlyMismatch,
    summarizeLive: summarizeLive
  };
}
