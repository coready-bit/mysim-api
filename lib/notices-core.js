// 마이심복 공지사항 — 핵심 순수 로직
// api/notices.js 가 Redis 접근을 맡고, 이 파일은 검증·정렬·목록 가공을 순수 함수로 담는다.
// (quickjs 단위 테스트 work/tests/test_notices.py 에서 그대로 실행)

var NT_OWNER = '이대연';
var NT_KEY = 'mysim:notices';
var NT_ADMIN_ACTIONS = ['create', 'update', 'delete', 'pin'];
var NT_TITLE_MAX = 80;
var NT_BODY_MAX = 2000;
var NT_AUTHOR_MAX = 20;

function ntCleanTitle(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ntCleanBody(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function ntCleanAuthor(raw) {
  var a = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NT_AUTHOR_MAX);
  return a || NT_OWNER;
}

function ntBool(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

// 제목·내용 검증 (trim 후 1~80자 / 1~2000자)
function ntValidateFields(raw) {
  var src = raw || {};
  var title = ntCleanTitle(src.title);
  var body = ntCleanBody(src.body);
  if (!title) return { ok: false, error: 'NO_TITLE', status: 400, message: '공지 제목을 입력해 주세요.' };
  if (title.length > NT_TITLE_MAX) return { ok: false, error: 'TITLE_TOO_LONG', status: 400, message: '공지 제목은 80자까지 입력할 수 있습니다.' };
  if (!body) return { ok: false, error: 'NO_BODY', status: 400, message: '공지 내용을 입력해 주세요.' };
  if (body.length > NT_BODY_MAX) return { ok: false, error: 'BODY_TOO_LONG', status: 400, message: '공지 내용은 2000자까지 입력할 수 있습니다.' };
  return { ok: true, title: title, body: body };
}

function ntValidId(raw) {
  return /^[A-Za-z0-9_-]{4,40}$/.test(String(raw == null ? '' : raw));
}

// 새 공지 레코드
function ntBuildCreate(body, nowIso, id) {
  var v = ntValidateFields(body);
  if (!v.ok) return v;
  var src = body || {};
  var at = String(nowIso || new Date().toISOString());
  return {
    ok: true,
    notice: {
      id: String(id || ''),
      title: v.title,
      body: v.body,
      author: ntCleanAuthor(src.author),
      pinned: ntBool(src.pinned),
      createdAt: at,
      updatedAt: at
    }
  };
}

// 수정: 제목·내용 필수, pinned 는 값이 있을 때만 바꾼다
function ntBuildUpdate(existing, body, nowIso) {
  var v = ntValidateFields(body);
  if (!v.ok) return v;
  var src = body || {};
  var cur = existing || {};
  var at = String(nowIso || new Date().toISOString());
  var pinned = Object.prototype.hasOwnProperty.call(src, 'pinned') && src.pinned !== undefined && src.pinned !== null
    ? ntBool(src.pinned)
    : !!cur.pinned;
  return {
    ok: true,
    notice: {
      id: String(cur.id || ''),
      title: v.title,
      body: v.body,
      author: cur.author ? ntCleanAuthor(cur.author) : ntCleanAuthor(src.author),
      pinned: pinned,
      createdAt: cur.createdAt || at,
      updatedAt: at
    }
  };
}

function ntToMap(raw) {
  var map = {};
  if (Array.isArray(raw)) {
    for (var i = 0; i + 1 < raw.length; i += 2) map[String(raw[i])] = raw[i + 1];
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (k) { map[k] = raw[k]; });
  }
  return map;
}

function ntNormalize(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var id = String(obj.id == null ? '' : obj.id);
  if (!ntValidId(id)) return null;
  var createdAt = String(obj.createdAt || '');
  return {
    id: id,
    title: ntCleanTitle(obj.title),
    body: ntCleanBody(obj.body),
    author: ntCleanAuthor(obj.author),
    pinned: ntBool(obj.pinned),
    createdAt: createdAt,
    updatedAt: String(obj.updatedAt || createdAt)
  };
}

// 고정 우선 → 최신순(createdAt 내림차순) → id 내림차순
function ntSort(list) {
  return (list || []).slice().sort(function (a, b) {
    var pa = a && a.pinned ? 1 : 0, pb = b && b.pinned ? 1 : 0;
    if (pa !== pb) return pb - pa;
    var ta = String((a && a.createdAt) || ''), tb = String((b && b.createdAt) || '');
    if (ta !== tb) return ta < tb ? 1 : -1;
    var ia = String((a && a.id) || ''), ib = String((b && b.id) || '');
    if (ia !== ib) return ia < ib ? 1 : -1;
    return 0;
  });
}

// Redis HGETALL 응답(배열 또는 객체) → 정렬된 공지 목록 (깨진 JSON 은 건너뜀)
function ntParseList(raw) {
  var map = ntToMap(raw);
  var out = [];
  Object.keys(map).forEach(function (k) {
    var txt = map[k];
    if (txt && typeof txt === 'object') {
      var n0 = ntNormalize(txt);
      if (n0) out.push(n0);
      return;
    }
    if (typeof txt !== 'string' || !txt.trim()) return;
    try {
      var obj = JSON.parse(txt);
      var n = ntNormalize(obj);
      if (n) out.push(n);
    } catch (e) {}
  });
  return ntSort(out);
}

function ntFindIndex(list, id) {
  var arr = list || [];
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] && arr[i].id === id) return i;
  }
  return -1;
}

function ntSetPin(list, id, pinned, nowIso) {
  var arr = (list || []).slice();
  var i = ntFindIndex(arr, id);
  if (i < 0) return { ok: false, error: 'NOT_FOUND', status: 404, message: '공지를 찾을 수 없습니다.' };
  var cur = arr[i];
  arr[i] = {
    id: cur.id, title: cur.title, body: cur.body, author: cur.author,
    pinned: ntBool(pinned), createdAt: cur.createdAt,
    updatedAt: String(nowIso || cur.updatedAt || cur.createdAt)
  };
  return { ok: true, notice: arr[i], notices: ntSort(arr) };
}

function ntRemove(list, id) {
  var arr = list || [];
  var i = ntFindIndex(arr, id);
  if (i < 0) return { ok: false, error: 'NOT_FOUND', status: 404, message: '공지를 찾을 수 없습니다.' };
  var removed = arr[i];
  var rest = arr.slice(0, i).concat(arr.slice(i + 1));
  return { ok: true, removed: removed, notices: ntSort(rest) };
}

function ntUpsert(list, notice) {
  var arr = (list || []).slice();
  var i = ntFindIndex(arr, notice.id);
  if (i >= 0) arr[i] = notice;
  else arr.push(notice);
  return ntSort(arr);
}

module.exports = {
  NT_OWNER: NT_OWNER,
  NT_KEY: NT_KEY,
  NT_ADMIN_ACTIONS: NT_ADMIN_ACTIONS,
  NT_TITLE_MAX: NT_TITLE_MAX,
  NT_BODY_MAX: NT_BODY_MAX,
  NT_AUTHOR_MAX: NT_AUTHOR_MAX,
  ntCleanTitle: ntCleanTitle,
  ntCleanBody: ntCleanBody,
  ntCleanAuthor: ntCleanAuthor,
  ntBool: ntBool,
  ntValidateFields: ntValidateFields,
  ntValidId: ntValidId,
  ntBuildCreate: ntBuildCreate,
  ntBuildUpdate: ntBuildUpdate,
  ntToMap: ntToMap,
  ntNormalize: ntNormalize,
  ntSort: ntSort,
  ntParseList: ntParseList,
  ntFindIndex: ntFindIndex,
  ntSetPin: ntSetPin,
  ntRemove: ntRemove,
  ntUpsert: ntUpsert
};
