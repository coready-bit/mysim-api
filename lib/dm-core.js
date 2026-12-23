// 마이심복 기사 간 1:1 쪽지 핵심 로직 (서버용 · 순수 함수)
// - api/messages.js 가 사용하고, work/tests/test_messages.py 가 quickjs 로 그대로 실행한다
// - Redis 키 구조
//   mysim:dm:thread:<pairKey>  LIST(JSON 문자열 메시지) · pairKey = [a, b].sort().join('|') · 최근 200건
//   mysim:dm:inbox:<user>      HASH (field = 상대이름, value = JSON { lastText, lastAt, lastFrom, unread })

var DM_THREAD_PREFIX = 'mysim:dm:thread:';
var DM_INBOX_PREFIX = 'mysim:dm:inbox:';
var DM_MAX_THREAD = 200;
var DM_MAX_TEXT = 500;
var DM_MAX_NAME = 20;
var DM_BLOCKED_NAMES = ['admin', 'adin'];

function dmIsBlockedName(name) {
  var n = String(name == null ? '' : name).trim().toLowerCase();
  return DM_BLOCKED_NAMES.indexOf(n) >= 0;
}

// 테스트 정리(cleanup)는 __test 로 시작하는 임시 이름의 대화에만 허용한다 (실제 기사 대화 보호)
function dmIsTestName(name) {
  return /^__test/.test(String(name == null ? '' : name));
}

// 기사 이름: #·제어문자·파이프(|) 제거, 공백 정리, 최대 20자 (pairKey 구분자 보호)
function dmCleanName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/#/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\|/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DM_MAX_NAME);
}

// 쪽지 본문: 줄바꿈은 살리고 나머지 제어문자는 제거, 앞뒤 공백 제거
function dmCleanText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function dmPairKey(a, b) {
  return [String(a), String(b)].sort().join('|');
}

function dmThreadKey(a, b) {
  return DM_THREAD_PREFIX + dmPairKey(a, b);
}

function dmInboxKey(user) {
  return DM_INBOX_PREFIX + user;
}

function dmGenId(nowMs, rand) {
  var r = rand == null ? Math.random() : rand;
  return String(nowMs) + '-' + r.toString(36).slice(2, 8);
}

/* POST { from, to, text } 검증 + 저장할 메시지 객체 생성
   - from/to 비어 있지 않고 서로 달라야 한다
   - text 는 제어문자 정리 후 trim 1~500자 (500자 초과는 에러)
   - id 는 넘기지 않으면 Date.now() + '-' + random 으로 만든다 */
function dmValidateSend(body, nowMs, id) {
  var b = body && typeof body === 'object' ? body : {};
  var from = dmCleanName(b.from);
  var to = dmCleanName(b.to);
  if (!from) return { ok: false, status: 400, error: 'NO_FROM', message: '보내는 기사 이름이 필요합니다.' };
  if (!to) return { ok: false, status: 400, error: 'NO_TO', message: '받는 기사 이름이 필요합니다.' };
  if (dmIsBlockedName(from) || dmIsBlockedName(to)) {
    return { ok: false, status: 403, error: 'BLOCKED_NAME', message: '사용할 수 없는 이름입니다.' };
  }
  if (from === to) {
    return { ok: false, status: 400, error: 'SAME_USER', message: '자기 자신에게는 쪽지를 보낼 수 없습니다.' };
  }
  var text = dmCleanText(b.text);
  if (!text) return { ok: false, status: 400, error: 'NO_TEXT', message: '쪽지 내용을 입력해 주세요.' };
  if (text.length > DM_MAX_TEXT) {
    return { ok: false, status: 400, error: 'TOO_LONG', message: '쪽지는 500자까지 보낼 수 있습니다.' };
  }
  var ms = nowMs == null ? Date.now() : nowMs;
  return {
    ok: true,
    msg: { id: id == null ? dmGenId(ms) : String(id), from: from, to: to, text: text, at: new Date(ms).toISOString() }
  };
}

function dmNormMsg(m) {
  if (!m || typeof m !== 'object') return null;
  var id = String(m.id == null ? '' : m.id);
  var from = dmCleanName(m.from);
  var to = dmCleanName(m.to);
  if (!id || !from || !to) return null;
  return {
    id: id,
    from: from,
    to: to,
    text: String(m.text == null ? '' : m.text),
    at: String(m.at == null ? '' : m.at)
  };
}

/* LRANGE 결과(JSON 문자열 배열) → 오래된 순 메시지 배열 (최대 200건) */
function dmParseThread(rawList) {
  var out = [];
  if (!Array.isArray(rawList)) return out;
  rawList.forEach(function (raw) {
    var obj = raw;
    if (typeof raw === 'string') {
      try { obj = JSON.parse(raw); } catch (e) { obj = null; }
    }
    var m = dmNormMsg(obj);
    if (m) out.push(m);
  });
  return out.slice(-DM_MAX_THREAD);
}

function dmParseEntry(raw) {
  var obj = raw;
  if (typeof raw === 'string') {
    if (!raw) return null;
    try { obj = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  var unread = Math.floor(Number(obj.unread));
  if (!isFinite(unread) || unread < 0) unread = 0;
  return {
    lastText: String(obj.lastText == null ? '' : obj.lastText),
    lastAt: String(obj.lastAt == null ? '' : obj.lastAt),
    lastFrom: String(obj.lastFrom == null ? '' : obj.lastFrom),
    unread: unread
  };
}

/* HGETALL 응답(Upstash: [field, value, ...] 또는 객체) → { threads(최신순), totalUnread } */
function dmBuildThreads(rawHash) {
  var map = {};
  if (Array.isArray(rawHash)) {
    for (var i = 0; i + 1 < rawHash.length; i += 2) {
      map[String(rawHash[i])] = rawHash[i + 1];
    }
  } else if (rawHash && typeof rawHash === 'object') {
    Object.keys(rawHash).forEach(function (k) { map[k] = rawHash[k]; });
  }
  var threads = [];
  var totalUnread = 0;
  Object.keys(map).forEach(function (rawPartner) {
    var partner = dmCleanName(rawPartner);
    if (!partner) return;
    var e = dmParseEntry(map[rawPartner]);
    if (!e) return;
    totalUnread += e.unread;
    threads.push({
      partner: partner,
      lastText: e.lastText,
      lastAt: e.lastAt,
      lastFrom: e.lastFrom,
      unread: e.unread
    });
  });
  threads.sort(function (a, b) {
    if (a.lastAt !== b.lastAt) return a.lastAt < b.lastAt ? 1 : -1;
    return String(a.partner).localeCompare(String(b.partner), 'ko');
  });
  return { threads: threads, totalUnread: totalUnread };
}

/* 새 메시지 1건이 양쪽 inbox 요약에 반영될 값
   - rawToEntry   = to 의 inbox 에 있는 from 항목 (이전 값)
   - rawFromEntry = from 의 inbox 에 있는 to 항목 (이전 값)
   - to 쪽 unread +1, from 쪽 unread 는 유지(없으면 0) */
function dmNextInboxEntries(from, to, text, at, rawToEntry, rawFromEntry) {
  var prevTo = dmParseEntry(rawToEntry) || { unread: 0 };
  var prevFrom = dmParseEntry(rawFromEntry) || { unread: 0 };
  return {
    toEntry: { lastText: text, lastAt: at, lastFrom: from, unread: prevTo.unread + 1 },
    fromEntry: { lastText: text, lastAt: at, lastFrom: from, unread: prevFrom.unread }
  };
}

/* markRead=1: 내 inbox 에서 상대 항목의 unread 만 0 으로 (항목이 없으면 null) */
function dmMarkReadEntry(raw) {
  var e = dmParseEntry(raw);
  if (!e) return null;
  e.unread = 0;
  return e;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DM_THREAD_PREFIX: DM_THREAD_PREFIX,
    DM_INBOX_PREFIX: DM_INBOX_PREFIX,
    DM_MAX_THREAD: DM_MAX_THREAD,
    DM_MAX_TEXT: DM_MAX_TEXT,
    DM_MAX_NAME: DM_MAX_NAME,
    dmIsBlockedName: dmIsBlockedName,
    dmIsTestName: dmIsTestName,
    dmCleanName: dmCleanName,
    dmCleanText: dmCleanText,
    dmPairKey: dmPairKey,
    dmThreadKey: dmThreadKey,
    dmInboxKey: dmInboxKey,
    dmGenId: dmGenId,
    dmValidateSend: dmValidateSend,
    dmNormMsg: dmNormMsg,
    dmParseThread: dmParseThread,
    dmParseEntry: dmParseEntry,
    dmBuildThreads: dmBuildThreads,
    dmNextInboxEntries: dmNextInboxEntries,
    dmMarkReadEntry: dmMarkReadEntry
  };
}
