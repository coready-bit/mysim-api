// mysim-api 방문 기록 1건 정리(POST /api/visit { action: 'remove' }) 단위 테스트
// 실행: node --test test/   (Node 18+ 내장 node:test, 외부 의존성 없음)

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
delete process.env.MYSIM_ADMIN_TOKEN_SHA256;

const handler = require('../api/visit.js');

// 서버 기본 해시(DEFAULT_ADMIN_TOKEN_SHA256)와 맞는 토큰을 만든다: sha256(token) === 기본 해시
// 테스트에서는 환경변수로 대체 해시를 넣어 임의 토큰을 쓴다.
const TOKEN = 'a'.repeat(64);
process.env.MYSIM_ADMIN_TOKEN_SHA256 = crypto.createHash('sha256').update(TOKEN).digest('hex');

function mockRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
  };
}

function mockRedis(state) {
  const calls = [];
  const fn = async (url, init) => {
    const cmds = JSON.parse(init.body);
    calls.push(cmds);
    const out = cmds.map((c) => {
      const op = String(c[0]).toUpperCase();
      if (op === 'HDEL') {
        const key = c[1];
        let n = 0;
        for (const name of c.slice(2)) {
          if (state[key] && Object.prototype.hasOwnProperty.call(state[key], name)) { delete state[key][name]; n++; }
        }
        return { result: n };
      }
      if (op === 'HGETALL') {
        const flat = [];
        Object.keys(state[c[1]] || {}).forEach((k) => { flat.push(k, state[c[1]][k]); });
        return { result: flat };
      }
      return { result: null };
    });
    return { ok: true, status: 200, json: async () => out };
  };
  fn.calls = calls;
  return fn;
}

function withFetch(mock, fn) {
  const prev = global.fetch;
  global.fetch = mock;
  return Promise.resolve().then(fn).finally(() => { global.fetch = prev; });
}

test('관리자 토큰 없으면 401, Redis 는 건드리지 않는다', async () => {
  const state = { 'mysim:visits': { '박종선2': 3 }, 'mysim:lastSeen': { '박종선2': 1 } };
  const fetchMock = mockRedis(state);
  await withFetch(fetchMock, async () => {
    const res = mockRes();
    await handler({ method: 'POST', headers: {}, query: {}, body: { action: 'remove', name: '박종선2' } }, res);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(JSON.parse(res.body).error, 'BAD_ADMIN_TOKEN');
  });
  assert.strictEqual(fetchMock.calls.length, 0);
  assert.strictEqual(state['mysim:visits']['박종선2'], 3);
});

test('관리자 토큰이 맞으면 그 이름 1건만 두 해시에서 지우고 나머지는 보존한다', async () => {
  const state = {
    'mysim:visits': { '박종선2': 3, '이대연': 848, '곽상우': 126 },
    'mysim:lastSeen': { '박종선2': 111, '이대연': 222 },
  };
  const fetchMock = mockRedis(state);
  await withFetch(fetchMock, async () => {
    const res = mockRes();
    await handler({ method: 'POST', headers: {}, query: {}, body: { action: 'remove', name: '박종선2', adminToken: TOKEN } }, res);
    assert.strictEqual(res.statusCode, 200);
    const out = JSON.parse(res.body);
    assert.deepStrictEqual(out.removed, { visits: 1, lastSeen: 1 });
    assert.deepStrictEqual(out.all, { '이대연': 848, '곽상우': 126 });
    assert.deepStrictEqual(out.lastSeen, { '이대연': 222 });
  });
  assert.strictEqual(state['mysim:visits']['박종선2'], undefined);
  assert.strictEqual(state['mysim:lastSeen']['박종선2'], undefined);
  assert.strictEqual(state['mysim:visits']['이대연'], 848);
  assert.strictEqual(state['mysim:lastSeen']['이대연'], 222);
});

test('없는 이름은 404 NOT_FOUND', async () => {
  const state = { 'mysim:visits': { '이대연': 848 }, 'mysim:lastSeen': { '이대연': 222 } };
  const fetchMock = mockRedis(state);
  await withFetch(fetchMock, async () => {
    const res = mockRes();
    await handler({ method: 'POST', headers: { 'x-admin-token': TOKEN }, query: {}, body: { action: 'remove', name: '없는사람' } }, res);
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(JSON.parse(res.body).error, 'NOT_FOUND');
  });
});

test('action 없는 일반 POST 는 기존처럼 방문수 +1', async () => {
  const state = { 'mysim:visits': { '이대연': 848 }, 'mysim:lastSeen': {} };
  const fetchMock = mockRedis(state);
  await withFetch(fetchMock, async () => {
    const res = mockRes();
    await handler({ method: 'POST', headers: {}, query: {}, body: { name: '이대연' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(JSON.parse(res.body).ok, true);
  });
  assert.ok(fetchMock.calls.length > 0);
  assert.strictEqual(String(fetchMock.calls[0][0][0]).toUpperCase(), 'HINCRBY');
});
