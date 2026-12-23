// 마이심복 조착레이더·시간준수 판정 핵심 로직 (서버용)
// - work/bus-template.html 의 earlyAnalyze / earlyCommitLog / sch* / bis* 함수를 그대로 옮긴 것
// - 서버는 UTC 로 돌기 때문에 시각 계산은 KST(+9h) 기준 nowK(Date) 로 처리한다
// - 외부 의존 없음(순수 함수) — 퀵JS 단위 테스트에서 그대로 실행할 수 있다

var EARLY_KEEP_DAYS = 60;
var EARLY_NEAR_PROG = 0.85;
var EARLY_NEAR_STOPS = 5;
var EARLY_EARLY_MIN = 10;    /* 종점 부근 조착 기준: 10분 이상 빠름 */
var EARLY_MAX_MIN = 40;      /* 조기도착 최대 상한: 40분 초과는 비정상(차고지 대기·단말기 미갱신 등)으로 판정 제외 */
var EARLY_LATE_MIN = -15;    /* 종점 부근 지연도착 기준: 15분 이상 늦음(diffMin <= -15) */
/* 출발 직후 오탐 방어: 종점 부근 판정은 출발 뒤 (소요시간 × 진행률 × 이 비율) 이상 지났을 때만 인정한다.
   BIS가 출발 순간 반대편 종점 정류장을 돌려줘 prog≈1이 되면 diff 40 같은 가짜 조기도착이 찍힌다. */
var EARLY_MIN_ELAPSED_RATIO = 0.5;
var EARLY_ROUTES = ['13', '31', '40', '63', '64', '68', '69', '70', '70-1', '71', '74', '75', '77', '94', '170', '177'];

/* 시간준수(#ontime): 종점 부근에서 5분 빠름(diffMin<=5) ~ 15분 늦음(diffMin>=-15) */
var PUNCTUAL_FAST_LIMIT = 5;
var PUNCTUAL_LATE_LIMIT = 15;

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
  var fallback = (dispatch && dispatch.date) || (history && history.defaultDate) || '';
  var iso = kstIsoDate(nowK);
  return iso > fallback ? iso : fallback;
}
function liveRefDispatch(dispatch, history, iso) {
  var dates = (history && history.dates) ? history.dates : [];
  var i;
  for (i = 0; i < dates.length; i++) {
    if (dates[i].date === iso && dates[i].rows && dates[i].rows.length) {
      return { date: iso, rows: dMapRows(dates[i].rows), today: true };
    }
  }
  if (dispatch && dispatch.rows && dispatch.rows.length && dispatch.date) {
    return { date: dispatch.date, rows: dMapRows(dispatch.rows), today: dispatch.date === iso };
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
  return (w === 0 || w === 6) ? 'holiday' : 'weekday';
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
  return {
    carno: String(bus.CARNO || ''),
    car4: car4Of(bus.CARNO),
    stopName: st ? String(st.BUSSTOP_NAME || '') : '정류장 확인 중',
    stopNum: num,
    total: total,
    seq: Number(bus.SEQ) || (st ? Number(st.SEQ) : 0),
    pct: pct,
    low: String(bus.LOW_BUS) === '1',
    lineId: Number(bus.LINE_ID)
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
  var opDay = kstIsoDate(ctx.nowK);
  var items = [];
  var nextPrev = {};

  lines.forEach(function (ln) {
    if (!ln || !ln.ent) return;
    if (ln.error) { items.push({ error: true, route: ln.ent.route, message: '' }); return; }
    var stations = ln.stations || [];
    var split = earlyStopSplit(stations);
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
        dep: '', arr: '', diffMin: null, estMin: null, prog: null, remain: null, nextDep: '', note: ''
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
          if (near && earlyTooSoon(dur, pr.prog, elapsedMin)) {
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
            if (rec.diffMin >= EARLY_EARLY_MIN && rec.diffMin <= EARLY_MAX_MIN) rec.verdict = 'early';
            else if (rec.diffMin <= EARLY_LATE_MIN) rec.verdict = 'late';
            else rec.verdict = 'ontime';
          } else {
            /* 종점 부근에 들어오기 전에는 조기도착으로 판정하지 않는다 */
            rec.phase = 'course';
            rec.verdict = 'run';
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

/* ── earlyCommitLog 를 서버용으로 옮긴 것: day 버킷(log)을 직접 갱신 ──
   items·ontimeMap·lateMap·punctualMap 에 중복 없이 누적하고, 바뀌었으면 true */
function earlyCommitInto(log, items, ctx) {
  if (!log || typeof log !== 'object') return false;
  if (Object.prototype.toString.call(log.items) !== '[object Array]') log.items = [];
  if (!log.ontimeMap || typeof log.ontimeMap !== 'object') log.ontimeMap = {};
  if (!log.lateMap || typeof log.lateMap !== 'object') log.lateMap = {};
  if (!log.punctualMap || typeof log.punctualMap !== 'object') log.punctualMap = {};
  var day = kstIsoDate(ctx.nowK);
  var nowMs = ctx.nowMs;
  var hm = kstHm(ctx.nowK);
  var map = {};
  log.items.forEach(function (it) { if (it && it.key) map[it.key] = it; });
  var changed = false;
  (items || []).forEach(function (it) {
    if (!it || it.error) return;
    if (String(it.route) === '47') return;
    if (it.phase === 'near' && it.verdict === 'early' && it.diffMin != null && it.diffMin >= EARLY_EARLY_MIN && it.diffMin <= EARLY_MAX_MIN) {
      var akey = [day, 'arrive', it.route, it.trip, it.round, it.dir, it.car4].join('|');
      map[akey] = {
        key: akey, day: day, type: 'arrive', ts: nowMs, time: hm,
        route: it.route, trip: it.trip, round: it.round, dir: it.dir, car4: it.car4,
        driver: it.driver, daemu: it.daemu, to: it.to, stopName: it.stopName,
        schedArr: it.arr, estTime: earlyMinToHm(it.estMin), diffMin: it.diffMin
      };
      changed = true;
    }
    /* 종점 부근(phase near) 판정이 지연도착(15분 이상 늦음)이면 상세 레코드(type late) */
    if (it.phase === 'near' && it.verdict === 'late' && it.diffMin != null && it.diffMin !== '' && isFinite(Number(it.diffMin)) && Number(it.diffMin) <= EARLY_LATE_MIN) {
      var lkey = [day, 'late', it.route, it.trip, it.round, it.dir, it.car4].join('|');
      map[lkey] = {
        key: lkey, day: day, type: 'late', ts: nowMs, time: hm,
        route: it.route, trip: it.trip, round: it.round, dir: it.dir, car4: it.car4,
        driver: it.driver, daemu: it.daemu, to: it.to, stopName: it.stopName,
        schedArr: it.arr, estTime: earlyMinToHm(it.estMin), diffMin: it.diffMin
      };
      log.lateMap[lkey] = String(it.route);
      changed = true;
    }
    /* 종점 부근 정착이면 ontimeMap에 중복 없이 누적 */
    if (it.phase === 'near' && it.verdict === 'ontime' && it.diffMin != null && it.diffMin <= EARLY_MAX_MIN) {
      var mkey = [day, 'ontime', it.route, it.trip, it.round, it.dir, it.car4].join('|');
      if (!log.ontimeMap[mkey]) { log.ontimeMap[mkey] = String(it.route); changed = true; }
    }
    /* 시간준수(#ontime): 종점 부근 5분 빠름 ~ 15분 늦음이면 회차별 1건으로 누적(최신 값으로 갱신) */
    if (punctualEligible(it)) {
      var pkey = [day, 'punctual', it.route, it.trip, it.round, it.dir, it.car4].join('|');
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
  if (!changed) return false;
  var list = [];
  Object.keys(map).forEach(function (k) { list.push(map[k]); });
  list.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
  if (list.length > 200) list = list.slice(0, 200);
  log.items = list;
  /* lateMap도 상세 목록(type late)과 1:1 유지 — 200건 상한으로 밀려난 지연도착 키는 함께 정리 */
  var lateMapSync = {};
  list.forEach(function (x) { if (x && x.type === 'late' && x.key) lateMapSync[x.key] = String(x.route); });
  log.lateMap = lateMapSync;
  return true;
}

/* 스캔 결과 요약 카운트 */
function summarizeLive(items) {
  var out = { activeBuses: 0, seenBuses: 0, nearCount: 0, earlyCount: 0, lateCount: 0, ontimeCount: 0, punctualCount: 0 };
  (items || []).forEach(function (it) {
    if (!it || it.error) return;
    if (it.car4) out.seenBuses++;
    if (it.status === 'run') out.activeBuses++;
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
    EARLY_ROUTES: EARLY_ROUTES,
    PUNCTUAL_FAST_LIMIT: PUNCTUAL_FAST_LIMIT,
    PUNCTUAL_LATE_LIMIT: PUNCTUAL_LATE_LIMIT,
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
    earlyTooSoon: earlyTooSoon,
    activeLineEntries: activeLineEntries,
    earlyAnalyze: earlyAnalyze,
    punctualEligible: punctualEligible,
    earlyCommitInto: earlyCommitInto,
    summarizeLive: summarizeLive
  };
}
