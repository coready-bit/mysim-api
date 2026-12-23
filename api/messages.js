// 마이심복 기사 간 1:1 쪽지 API
// - Upstash Redis REST (visit.js · msg.js 와 동일 방식)
// - 키 구조
//   mysim:dm:thread:<pairKey>  LIST(JSON 문자열) · pairKey = [a, b].sort().join('|') · 최근 200건
//   mysim:dm:inbox:<user>      HASH (field=상대이름, value=JSON { lastText, lastAt, lastFrom, unread })
// - GET  /api/messages?user=<이름>
//     -> { ok, user, threads:[{ partner, lastText, lastAt, lastFrom, unread }], totalUnread }  (최신순)
// - GET  /api/messages?user=<이름>&with=<상대>&markRead=1
//     -> { ok, user, partner, messages:[{ id, from, to, text, at }] }  (오래된 순 → 최신, 최대 200건)
//        markRead=1 이면 내 inbox 의 상대 항목 unread 를 0 으로 초기화
// - POST /api/messages { from, to, text }  -> HTTP 201 { ok, message }
// - POST /api/messages { action: 'cleanup', from, to }  -> __test… 테스트 대화만 정리

const core = require('../lib/dm-core.js');

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function send(res, status, body) {
  cors(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(status).send(JSON.stringify(body));
}

function redisCfg() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  return { url: url.replace(/\/+$/, ''), token };
}

async function redis(commands) {
  const { url, token } = redisCfg();
  if (!url || !token) {
    const err = new Error('Redis 환경변수가 설정되지 않았습니다.');
    err.code = 'NO_REDIS';
    throw err;
  }
  const isPipeline = Array.isArray(commands[0]);
  const body = JSON.stringify(isPipeline ? commands : [commands]);
  const r = await fetch(url + '/pipeline', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body,
  });
  if (!r.ok) {
    const err = new Error('Redis HTTP ' + r.status);
    err.code = 'REDIS_HTTP';
    throw err;
  }
  const data = await r.json();
  if (!Array.isArray(data)) {
    const err = new Error((data && data.error) || 'Redis 응답 오류');
    err.code = 'REDIS_ERROR';
    throw err;
  }
  const out = data.map((d) => {
    if (d && typeof d === 'object' && d.error) {
      const err = new Error(d.error);
      err.code = 'REDIS_ERROR';
      throw err;
    }
    return d && typeof d === 'object' && 'result' in d ? d.result : d;
  });
  return isPipeline ? out : out[0];
}

function readBody(req) {
  let b;
  try { b = req.body; } catch (e) { return { __badJson: true }; }
  if (b != null && typeof b === 'object') return b;
  if (typeof b === 'string' && b.trim()) {
    try {
      const parsed = JSON.parse(b);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      const ct = String((req.headers && (req.headers['content-type'] || req.headers['Content-Type'])) || '');
      if (ct.indexOf('application/json') >= 0) return { __badJson: true };
      const out = {};
      new URLSearchParams(b).forEach((v, k) => { out[k] = v; });
      return out;
    }
  }
  return {};
}

function q1(req, key) {
  const v = req.query && req.query[key];
  return Array.isArray(v) ? v[0] : v;
}

async function handleGet(req, res) {
  const user = core.dmCleanName(q1(req, 'user'));
  if (!user) return send(res, 400, { ok: false, error: 'NO_USER', message: '기사 이름이 필요합니다.' });
  if (core.dmIsBlockedName(user)) {
    return send(res, 403, { ok: false, error: 'BLOCKED_NAME', message: '사용할 수 없는 이름입니다.' });
  }

  const rawWith = q1(req, 'with');
  if (rawWith != null && String(rawWith).trim() !== '') {
    const partner = core.dmCleanName(rawWith);
    if (!partner) return send(res, 400, { ok: false, error: 'NO_PARTNER', message: '상대 기사 이름이 필요합니다.' });
    if (partner === user) {
      return send(res, 400, { ok: false, error: 'SAME_USER', message: '자기 자신과는 대화할 수 없습니다.' });
    }
    const markRead = String(q1(req, 'markRead') || '') === '1';
    const cmds = [['LRANGE', core.dmThreadKey(user, partner), -core.DM_MAX_THREAD, -1]];
    if (markRead) cmds.push(['HGET', core.dmInboxKey(user), partner]);
    const resArr = await redis(cmds);
    const messages = core.dmParseThread(resArr[0]);
    if (markRead) {
      const next = core.dmMarkReadEntry(resArr[1]);
      if (next) await redis(['HSET', core.dmInboxKey(user), partner, JSON.stringify(next)]);
    }
    return send(res, 200, { ok: true, user, partner, messages });
  }

  const rawHash = await redis(['HGETALL', core.dmInboxKey(user)]);
  const built = core.dmBuildThreads(rawHash);
  return send(res, 200, { ok: true, user, threads: built.threads, totalUnread: built.totalUnread });
}

async function handleCleanup(body, res) {
  const from = core.dmCleanName(body.from);
  const to = core.dmCleanName(body.to);
  if (!from || !to || from === to) {
    return send(res, 400, { ok: false, error: 'NO_PAIR', message: '정리할 테스트 대화의 두 이름이 필요합니다.' });
  }
  if (!core.dmIsTestName(from) || !core.dmIsTestName(to)) {
    return send(res, 403, { ok: false, error: 'TEST_ONLY', message: '테스트(__test…) 이름의 대화만 정리할 수 있습니다.' });
  }
  const tKey = core.dmThreadKey(from, to);
  const fromInbox = core.dmInboxKey(from);
  const toInbox = core.dmInboxKey(to);
  const out = await redis([
    ['DEL', tKey],
    ['HDEL', fromInbox, to],
    ['HDEL', toInbox, from],
    ['HLEN', fromInbox],
    ['HLEN', toInbox],
  ]);
  const delCmds = [];
  if (Number(out[3]) === 0) delCmds.push(['DEL', fromInbox]);
  if (Number(out[4]) === 0) delCmds.push(['DEL', toInbox]);
  if (delCmds.length) await redis(delCmds);
  return send(res, 200, {
    ok: true, cleaned: true, from, to,
    threadKey: tKey, deletedInboxes: delCmds.length,
  });
}

async function handlePost(req, res) {
  const body = readBody(req);
  if (body.__badJson) {
    return send(res, 400, { ok: false, error: 'BAD_JSON', message: '요청 본문(JSON)을 읽을 수 없습니다.' });
  }
  const action = String(body.action || 'send').trim() || 'send';
  if (action === 'cleanup') return handleCleanup(body, res);
  if (action !== 'send') {
    return send(res, 400, { ok: false, error: 'BAD_ACTION', message: '지원하지 않는 action 입니다.' });
  }

  const v = core.dmValidateSend(body, Date.now());
  if (!v.ok) return send(res, v.status, { ok: false, error: v.error, message: v.message });
  const msg = v.msg;
  const fromInbox = core.dmInboxKey(msg.from);
  const toInbox = core.dmInboxKey(msg.to);
  const [rawToEntry, rawFromEntry] = await redis([
    ['HGET', toInbox, msg.from],
    ['HGET', fromInbox, msg.to],
  ]);
  const next = core.dmNextInboxEntries(msg.from, msg.to, msg.text, msg.at, rawToEntry, rawFromEntry);
  const tKey = core.dmThreadKey(msg.from, msg.to);
  await redis([
    ['RPUSH', tKey, JSON.stringify(msg)],
    ['LTRIM', tKey, -core.DM_MAX_THREAD, -1],
    ['HSET', toInbox, msg.from, JSON.stringify(next.toEntry)],
    ['HSET', fromInbox, msg.to, JSON.stringify(next.fromEntry)],
  ]);
  return send(res, 201, { ok: true, message: msg });
}

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }

  try {
    if (req.method === 'GET') return await handleGet(req, res);
    return await handlePost(req, res);
  } catch (e) {
    return send(res, e && e.code === 'NO_REDIS' ? 500 : 502, {
      ok: false,
      error: (e && e.code) || 'SERVER_ERROR',
      message: (e && e.message) || '서버 오류',
    });
  }
};
