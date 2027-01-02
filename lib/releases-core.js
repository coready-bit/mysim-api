// 마이심복 릴리스 노트 — 핵심 순수 로직
// api/releases.js 가 Redis 접근을 맡고, 이 파일은 검증·정렬·목록 가공을 순수 함수로 담는다.
// Redis 키 mysim:releases 에는 정렬된 목록 전체를 JSON 문자열 하나로 저장한다(목록이 작아 GET/SET 한 번이면 된다).

var RV_KEY = 'mysim:releases';
var RV_ADMIN_ACTIONS = ['create', 'update', 'delete'];
var RV_MAX = 100;
var RV_TITLE_MAX = 80;
var RV_BODY_MAX = 2000;

function rvCleanTitle(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rvCleanBody(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function rvValidId(raw) {
  return /^[A-Za-z0-9_-]{4,40}$/.test(String(raw == null ? '' : raw));
}

// 날짜(YYYY-MM-DD) — 실제 달력에 있는 날짜인지까지 확인한다
function rvCleanDate(raw) {
  var s = String(raw == null ? '' : raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  var p = s.split('-');
  var y = Number(p[0]), m = Number(p[1]), d = Number(p[2]);
  var dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  return s;
}

// nowIso 시각 기준 한국(KST) 오늘 날짜
function rvKstToday(nowIso) {
  var t = Date.parse(String(nowIso || ''));
  if (!isFinite(t)) t = Date.now();
  var k = new Date(t + 9 * 60 * 60 * 1000);
  var y = k.getUTCFullYear(), m = k.getUTCMonth() + 1, d = k.getUTCDate();
  return y + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
}

// 제목·내용·날짜 검증 (제목 1~80자 / 내용 1~2000자 / 날짜 생략 시 오늘 KST)
function rvValidateFields(raw, nowIso) {
  var src = raw || {};
  var title = rvCleanTitle(src.title);
  var body = rvCleanBody(src.body);
  if (!title) return { ok: false, error: 'NO_TITLE', status: 400, message: '제목을 입력해 주세요.' };
  if (title.length > RV_TITLE_MAX) return { ok: false, error: 'TITLE_TOO_LONG', status: 400, message: '제목은 80자까지 입력할 수 있습니다.' };
  if (!body) return { ok: false, error: 'NO_BODY', status: 400, message: '내용을 입력해 주세요.' };
  if (body.length > RV_BODY_MAX) return { ok: false, error: 'BODY_TOO_LONG', status: 400, message: '내용은 2000자까지 입력할 수 있습니다.' };
  var dRaw = src.date == null ? '' : String(src.date).trim();
  var date = dRaw ? rvCleanDate(dRaw) : rvKstToday(nowIso);
  if (!date) return { ok: false, error: 'BAD_DATE', status: 400, message: '날짜는 YYYY-MM-DD 형식으로 입력해 주세요.' };
  return { ok: true, date: date, title: title, body: body };
}

// 새 릴리스 노트 레코드
function rvBuildCreate(body, nowIso, id) {
  var v = rvValidateFields(body, nowIso);
  if (!v.ok) return v;
  var at = String(nowIso || new Date().toISOString());
  return {
    ok: true,
    item: {
      id: String(id || ''),
      date: v.date,
      title: v.title,
      body: v.body,
      createdAt: at,
      updatedAt: at
    }
  };
}

// 수정: 날짜·제목·내용 모두 새 값으로 바꾼다(날짜 생략 시 기존 날짜 유지)
function rvBuildUpdate(existing, body, nowIso) {
  var src = body || {};
  var cur = existing || {};
  var merged = { title: src.title, body: src.body, date: src.date };
  if (merged.date == null || String(merged.date).trim() === '') merged.date = cur.date;
  var v = rvValidateFields(merged, nowIso);
  if (!v.ok) return v;
  var at = String(nowIso || new Date().toISOString());
  return {
    ok: true,
    item: {
      id: String(cur.id || ''),
      date: v.date,
      title: v.title,
      body: v.body,
      createdAt: cur.createdAt || at,
      updatedAt: at
    }
  };
}

function rvNormalize(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var id = String(obj.id == null ? '' : obj.id);
  if (!rvValidId(id)) return null;
  var title = rvCleanTitle(obj.title);
  var body = rvCleanBody(obj.body);
  if (!title || !body) return null;
  var createdAt = String(obj.createdAt || '');
  var date = rvCleanDate(obj.date) || (createdAt ? rvKstToday(createdAt) : '');
  if (!date) return null;
  return {
    id: id,
    date: date,
    title: title,
    body: body,
    createdAt: createdAt,
    updatedAt: String(obj.updatedAt || createdAt)
  };
}

// 최신순: 날짜 내림차순 → createdAt 내림차순 → id 내림차순
function rvSort(list) {
  return (list || []).slice().sort(function (a, b) {
    var da = String((a && a.date) || ''), db = String((b && b.date) || '');
    if (da !== db) return da < db ? 1 : -1;
    var ta = String((a && a.createdAt) || ''), tb = String((b && b.createdAt) || '');
    if (ta !== tb) return ta < tb ? 1 : -1;
    var ia = String((a && a.id) || ''), ib = String((b && b.id) || '');
    if (ia !== ib) return ia < ib ? 1 : -1;
    return 0;
  });
}

// Redis GET 응답(JSON 문자열 · 배열 · 객체) → 정렬된 목록 (최대 RV_MAX, 깨진 항목은 건너뜀)
function rvParseList(raw) {
  var src = raw;
  if (typeof src === 'string') {
    if (!src.trim()) return [];
    try { src = JSON.parse(src); } catch (e) { return []; }
  }
  if (src && !Array.isArray(src) && typeof src === 'object') {
    // 예전 해시형 응답(객체)도 목록으로 받아 준다
    src = Object.keys(src).map(function (k) { return src[k]; });
  }
  if (!Array.isArray(src)) return [];
  var out = [];
  for (var i = 0; i < src.length; i++) {
    var it = src[i];
    if (typeof it === 'string') {
      try { it = JSON.parse(it); } catch (e) { continue; }
    }
    var n = rvNormalize(it);
    if (n) out.push(n);
  }
  return rvSort(out).slice(0, RV_MAX);
}

function rvFindIndex(list, id) {
  var arr = list || [];
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] && arr[i].id === id) return i;
  }
  return -1;
}

// 추가/수정 후 정렬된 목록(최대 RV_MAX — 넘치면 가장 오래된 것부터 버린다)
function rvUpsert(list, item) {
  var arr = (list || []).slice();
  var i = rvFindIndex(arr, item.id);
  if (i >= 0) arr[i] = item;
  else arr.push(item);
  return rvSort(arr).slice(0, RV_MAX);
}

function rvRemove(list, id) {
  var arr = (list || []).slice();
  var i = rvFindIndex(arr, id);
  if (i < 0) return { ok: false, error: 'NOT_FOUND', status: 404, message: '릴리스 노트를 찾을 수 없습니다.' };
  var removed = arr[i];
  var rest = arr.slice(0, i).concat(arr.slice(i + 1));
  return { ok: true, removed: removed, items: rvSort(rest) };
}

/* ── 읽음 기록 ─────────────────────────────────────────────────────
   Redis HASH mysim:releaseReads — field = releaseId, value = JSON 배열 [이름...] (읽은 순서, 중복 없음, 최대 RV_READS_MAX명)
   읽은 사람 이름 목록(readers)은 관리자(이대연)에게만 GET 응답으로 내보낸다. */
var RV_READS_KEY = 'mysim:releaseReads';
var RV_READ_ACTION = 'read';
var RV_READS_MAX = 200;
var RV_NAME_MAX = 20;
var RV_BLOCKED_READERS = ['admin', 'adin'];

// 읽은 사람 이름 정제: 공백·#·제어문자 제거, 최대 20자 (visit.js cleanName 과 같은 규칙)
function rvCleanReader(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\s#]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, RV_NAME_MAX);
}

// 접속수 집계에서 이미 차단한 이름(admin·adin)은 읽음 기록에서도 무시한다
function rvReaderBlocked(name) {
  return RV_BLOCKED_READERS.indexOf(String(name == null ? '' : name).trim().toLowerCase()) >= 0;
}

// HGETALL 응답(평면 배열 또는 객체) → { [releaseId]: [이름...] }
function rvParseReads(raw) {
  var out = {};
  var pairs = [];
  if (Array.isArray(raw)) {
    for (var i = 0; i + 1 < raw.length; i += 2) pairs.push([raw[i], raw[i + 1]]);
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (k) { pairs.push([k, raw[k]]); });
  }
  pairs.forEach(function (p) {
    var id = String(p[0] == null ? '' : p[0]);
    if (!rvValidId(id)) return;
    var v = p[1];
    if (typeof v === 'string') {
      if (!v.trim()) return;
      try { v = JSON.parse(v); } catch (e) { return; }
    }
    if (!Array.isArray(v)) return;
    var names = [];
    for (var j = 0; j < v.length && names.length < RV_READS_MAX; j++) {
      var n = rvCleanReader(v[j]);
      if (!n || rvReaderBlocked(n) || names.indexOf(n) >= 0) continue;
      names.push(n);
    }
    if (names.length) out[id] = names;
  });
  return out;
}

// 존재하는 릴리스 id 들에만 이름을 중복 없이 더한다(최대 RV_READS_MAX명).
// cur: rvParseReads 결과, existingIds: 지금 있는 릴리스 id 배열, ids: 요청 id 배열
// 반환 { updates: { id: [이름...] }, updated: <실제로 이름이 더해진 릴리스 개수> }
function rvMergeReads(cur, existingIds, ids, reader) {
  var name = rvCleanReader(reader);
  var updates = {};
  if (!name || rvReaderBlocked(name)) return { updates: updates, updated: 0 };
  var exist = existingIds || [];
  var seen = {};
  (ids || []).forEach(function (x) {
    var id = String(x == null ? '' : x);
    if (seen[id] || exist.indexOf(id) < 0) return;
    seen[id] = true;
    var before = (cur && cur[id]) || [];
    if (before.indexOf(name) >= 0) return;
    if (before.length >= RV_READS_MAX) return;
    updates[id] = before.concat([name]);
  });
  return { updates: updates, updated: Object.keys(updates).length };
}

module.exports = {
  RV_KEY: RV_KEY,
  RV_ADMIN_ACTIONS: RV_ADMIN_ACTIONS,
  RV_MAX: RV_MAX,
  RV_TITLE_MAX: RV_TITLE_MAX,
  RV_BODY_MAX: RV_BODY_MAX,
  RV_READS_KEY: RV_READS_KEY,
  RV_READ_ACTION: RV_READ_ACTION,
  RV_READS_MAX: RV_READS_MAX,
  RV_NAME_MAX: RV_NAME_MAX,
  RV_BLOCKED_READERS: RV_BLOCKED_READERS,
  rvCleanTitle: rvCleanTitle,
  rvCleanBody: rvCleanBody,
  rvCleanDate: rvCleanDate,
  rvKstToday: rvKstToday,
  rvValidId: rvValidId,
  rvValidateFields: rvValidateFields,
  rvBuildCreate: rvBuildCreate,
  rvBuildUpdate: rvBuildUpdate,
  rvNormalize: rvNormalize,
  rvSort: rvSort,
  rvParseList: rvParseList,
  rvFindIndex: rvFindIndex,
  rvUpsert: rvUpsert,
  rvRemove: rvRemove,
  rvCleanReader: rvCleanReader,
  rvReaderBlocked: rvReaderBlocked,
  rvParseReads: rvParseReads,
  rvMergeReads: rvMergeReads
};
