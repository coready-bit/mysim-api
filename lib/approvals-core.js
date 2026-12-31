// 마이심복 최초 로그인 관리자 승인제 — 핵심 순수 로직
// api/approvals.js 가 Redis 접근을 맡고, 이 파일은 이름 검증·시딩 대상·상태 판정·목록 정리를 순수 함수로 담는다.
// (quickjs 단위 테스트 work/tests/test_approvals.py 에서 그대로 실행)

var AP_OWNER = '이대연';
var AP_BLOCKED = ['admin', 'adin'];
var AP_KEYS = {
  approved: 'mysim:approvals:approved',
  pending: 'mysim:approvals:pending',
  rejected: 'mysim:approvals:rejected',
  seeded: 'mysim:approvals:seeded_v1',
  visits: 'mysim:visits'
};
var AP_ADMIN_ACTIONS = ['list', 'approve', 'reject', 'revoke', 'cleanup', 'delete'];

function apCleanName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\s#]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 20);
}

function apIsBlockedName(name) {
  return AP_BLOCKED.indexOf(String(name == null ? '' : name).trim().toLowerCase()) >= 0;
}

function apIsTestName(name) {
  return /^__test/.test(String(name == null ? '' : name));
}

function apIsOwner(name) {
  return apCleanName(name) === AP_OWNER;
}

// 이름으로 쓸 수 있는지 (빈 값·차단·제어문자 정리 후)
function apValidName(raw) {
  var name = apCleanName(raw);
  if (!name) return { ok: false, error: 'NO_NAME', status: 400, message: '이름이 필요합니다.' };
  if (apIsBlockedName(name)) return { ok: false, error: 'BLOCKED_NAME', status: 403, message: '사용할 수 없는 이름입니다.' };
  return { ok: true, name: name };
}

// ── 전화번호 (2026-12-31): 최초 계정 신청 때 최심복에 등록된 이름·전화번호로 본인 확인 ──
// 숫자만 남기고(010-1234-5678 · 01012345678 · +82 10-1234-5678) 01 로 시작하는 10~11자리 국내 번호만 허용한다.
function apPhoneDigits(raw) {
  var d = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  if (d.indexOf('82') === 0 && d.length >= 11 && d.length <= 13) d = '0' + d.slice(2);
  return d;
}
function apFormatPhone(digits) {
  var d = String(digits == null ? '' : digits).replace(/[^0-9]/g, '');
  if (d.length === 11) return d.slice(0, 3) + '-' + d.slice(3, 7) + '-' + d.slice(7);
  if (d.length === 10) return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6);
  return d;
}
function apIsValidPhone(raw) {
  return /^01[0-9]{8,9}$/.test(apPhoneDigits(raw));
}
// 빈 값 → NO_PHONE, 형식 오류 → BAD_PHONE, 정상 → { ok, phone: '010-1234-5678', digits }
function apValidPhone(raw) {
  var d = apPhoneDigits(raw);
  if (!d) return { ok: false, error: 'NO_PHONE', status: 400, message: '전화번호를 입력해 주세요.' };
  if (!/^01[0-9]{8,9}$/.test(d)) {
    return { ok: false, error: 'BAD_PHONE', status: 400, message: '전화번호 형식이 올바르지 않습니다. 예: 010-1234-5678' };
  }
  return { ok: true, phone: apFormatPhone(d), digits: d };
}

// Redis HGETALL 응답(배열 또는 객체) → { field: stringValue }
function apToMap(raw) {
  var map = {};
  if (Array.isArray(raw)) {
    for (var i = 0; i + 1 < raw.length; i += 2) {
      map[String(raw[i])] = raw[i + 1];
    }
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (k) { map[k] = raw[k]; });
  }
  return map;
}

function apParseEntry(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    var obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : null;
  } catch (e) {
    return null;
  }
}

// visits 해시(HGETALL 응답) → 자동 승인 시딩 대상 이름 목록
// - 이대연(항상 자동 승인) · 차단 이름 · __test… 테스트 이름 · 횟수 0 이하 제외
function apSeedNames(rawVisits) {
  var map = apToMap(rawVisits);
  var out = [];
  Object.keys(map).forEach(function (rawName) {
    var name = apCleanName(rawName);
    if (!name || name !== rawName) return;
    var count = Number(map[rawName]) || 0;
    if (count <= 0) return;
    if (apIsOwner(name) || apIsBlockedName(name) || apIsTestName(name)) return;
    if (out.indexOf(name) < 0) out.push(name);
  });
  out.sort(function (a, b) { return String(a).localeCompare(String(b), 'ko'); });
  return out;
}

function apStatusOf(name, maps) {
  var n = apCleanName(name);
  if (apIsOwner(n)) return { status: 'approved', owner: true };
  var m = maps || {};
  if (Object.prototype.hasOwnProperty.call(m.approved || {}, n)) return { status: 'approved' };
  if (Object.prototype.hasOwnProperty.call(m.rejected || {}, n)) return { status: 'rejected' };
  if (Object.prototype.hasOwnProperty.call(m.pending || {}, n)) {
    var pe = apParseEntry(m.pending[n]) || {};
    return { status: 'pending', requestedAt: pe.at || '', hasPhone: !!pe.phone };
  }
  return { status: 'none' };
}

function apSortByAtAsc(list) {
  return list.slice().sort(function (a, b) {
    var ta = String(a.at || '');
    var tb = String(b.at || '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), 'ko');
  });
}

// 승인/대기/거절 해시 3개(HGETALL) → 관리 화면 목록 (이대연 제외)
function apBuildList(approvedRaw, pendingRaw, rejectedRaw) {
  var approvedMap = apToMap(approvedRaw);
  var pendingMap = apToMap(pendingRaw);
  var rejectedMap = apToMap(rejectedRaw);
  var pending = [];
  var approved = [];
  var rejected = [];
  Object.keys(pendingMap).forEach(function (name) {
    if (apIsOwner(name)) return;
    var e = apParseEntry(pendingMap[name]) || {};
    pending.push({ name: name, at: e.at || '', revoked: !!e.revoked, phone: e.phone || '' });
  });
  Object.keys(approvedMap).forEach(function (name) {
    if (apIsOwner(name)) return;
    var e = apParseEntry(approvedMap[name]) || {};
    approved.push({ name: name, at: e.at || '', by: e.by || '', source: e.source || 'admin', phone: e.phone || '' });
  });
  Object.keys(rejectedMap).forEach(function (name) {
    if (apIsOwner(name)) return;
    var e = apParseEntry(rejectedMap[name]) || {};
    rejected.push({ name: name, at: e.at || '', by: e.by || '', phone: e.phone || '' });
  });
  pending = apSortByAtAsc(pending);
  approved.sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'ko'); });
  rejected.sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'ko'); });
  return { pending: pending, approved: approved, rejected: rejected };
}

// 승인/거절/해제/삭제 대상 이름 검증 (이대연은 항상 승인이라 변경 불가)
function apAdminTarget(action, rawName) {
  if (AP_ADMIN_ACTIONS.indexOf(action) < 0) {
    return { ok: false, error: 'BAD_ACTION', status: 400, message: '지원하지 않는 action 입니다.' };
  }
  if (action === 'list' || action === 'cleanup') return { ok: true };
  var v = apValidName(rawName);
  if (!v.ok) return v;
  if (apIsOwner(v.name)) {
    return { ok: false, error: 'OWNER_PROTECTED', status: 400, message: '이대연 계정은 항상 자동 승인이며 변경할 수 없습니다.' };
  }
  return { ok: true, name: v.name };
}

// cleanup 대상: __test… 로 시작하는 이름만
function apTestNamesFromMaps(maps) {
  var out = [];
  ['approved', 'pending', 'rejected'].forEach(function (k) {
    Object.keys((maps && maps[k]) || {}).forEach(function (name) {
      if (apIsTestName(name) && out.indexOf(name) < 0) out.push(name);
    });
  });
  return out;
}

module.exports = {
  AP_OWNER: AP_OWNER,
  AP_BLOCKED: AP_BLOCKED,
  AP_KEYS: AP_KEYS,
  AP_ADMIN_ACTIONS: AP_ADMIN_ACTIONS,
  apCleanName: apCleanName,
  apIsBlockedName: apIsBlockedName,
  apIsTestName: apIsTestName,
  apIsOwner: apIsOwner,
  apValidName: apValidName,
  apPhoneDigits: apPhoneDigits,
  apFormatPhone: apFormatPhone,
  apIsValidPhone: apIsValidPhone,
  apValidPhone: apValidPhone,
  apToMap: apToMap,
  apParseEntry: apParseEntry,
  apSeedNames: apSeedNames,
  apStatusOf: apStatusOf,
  apBuildList: apBuildList,
  apAdminTarget: apAdminTarget,
  apTestNamesFromMaps: apTestNamesFromMaps
};
