// mysim-api 조착스캔 BIS 재시도 · routeCoverage 단위 테스트
// 실행: node --test test/   (Node 18+ 내장 node:test, 외부 의존성 없음)

const test = require('node:test');
const assert = require('node:assert');
const srv = require('../lib/early-server.js');

const KEY = 'test-service-key';

function okRes(ep, items) {
  if (ep === 'busLocationInfo') {
    return { ok: true, status: 200, text: async () => JSON.stringify({ RESPONSE: { RESULT: { RESULT_CODE: 'SUCCESS' }, BUSLOCATION_LIST: items === undefined ? { ITEM: [] } : items } }) };
  }
  if (ep === 'lineInfo') {
    return { ok: true, status: 200, text: async () => JSON.stringify({ RESPONSE: { RESULT: { RESULT_CODE: 'SUCCESS' }, LINE_LIST: { ITEM: items || [] } } }) };
  }
  return { ok: true, status: 200, text: async () => JSON.stringify({ RESPONSE: { RESULT: { RESULT_CODE: 'SUCCESS' }, BUSSTOP_LIST: { ITEM: items || [] } } }) };
}

function textRes(text, status) {
  return { ok: status >= 200 && status < 300, status: status, text: async () => text };
}

function ndataRes() {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ RESPONSE: { RESULT: { RESULT_CODE: 'NODATA_ERROR', RESULT_MSG: '해당하는 데이터가 없습니다.' } } }),
  };
}

function withFetch(mock, fn) {
  const prev = global.fetch;
  global.fetch = mock;
  return Promise.resolve().then(fn).finally(() => { global.fetch = prev; });
}

function timeoutFetch(url, init) {
  return new Promise((resolve, reject) => {
    const signal = init && init.signal;
    if (!signal) return;
    signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted.');
      e.name = 'AbortError';
      reject(e);
    });
  });
}

test('정상 응답은 재시도 0회로 즉시 반환한다', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return okRes('busLocationInfo'); }, async () => {
    const stats = { attempts: 1, retries: 0 };
    const t0 = Date.now();
    const res = await srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 });
    const elapsed = Date.now() - t0;
    assert.strictEqual(calls, 1);
    assert.strictEqual(stats.attempts, 1);
    assert.strictEqual(stats.retries, 0);
    assert.strictEqual(res.RESULT.RESULT_CODE, 'SUCCESS');
    assert.ok(elapsed < 200, '정상 응답에 지연이 붙으면 안 된다: ' + elapsed + 'ms');
  });
});

test('정상 SUCCESS + 버스 0대 빈 목록은 재시도하지 않는다', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return okRes('busLocationInfo', { ITEM: [] }); }, async () => {
    const res = await srv.bisCall(KEY, 'busLocationInfo', 182, { delayMs: 0 });
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(res.BUSLOCATION_LIST.ITEM, []);
  });
});

test('빈 body 1회 → 재시도 1회 후 성공', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return calls === 1 ? textRes('', 200) : okRes('busLocationInfo');
  }, async () => {
    const stats = {};
    const res = await srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 });
    assert.strictEqual(calls, 2);
    assert.strictEqual(stats.attempts, 2);
    assert.strictEqual(stats.retries, 1);
    assert.strictEqual(res.RESULT.RESULT_CODE, 'SUCCESS');
  });
});

test('빈 body → 네트워크 오류 → 성공: 최대 2회 재시도(총 3회 시도)로 성공', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    if (calls === 1) return textRes('   \n', 200);
    if (calls === 2) throw new TypeError('fetch failed');
    return okRes('busLocationInfo');
  }, async () => {
    const stats = {};
    const res = await srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 });
    assert.strictEqual(calls, 3);
    assert.strictEqual(stats.attempts, 3);
    assert.strictEqual(stats.retries, 2);
    assert.strictEqual(res.RESULT.RESULT_CODE, 'SUCCESS');
  });
});

test('타임아웃 → 재시도 후 성공', async () => {
  let calls = 0;
  await withFetch(async (url, init) => {
    calls++;
    if (calls === 1) return timeoutFetch(url, init);
    return okRes('busLocationInfo');
  }, async () => {
    const stats = {};
    const res = await srv.bisCall(KEY, 'busLocationInfo', 182, { stats, timeoutMs: 30, delayMs: 0 });
    assert.strictEqual(calls, 2);
    assert.strictEqual(stats.retries, 1);
    assert.strictEqual(res.RESULT.RESULT_CODE, 'SUCCESS');
  });
});

test('5xx(503) → 재시도 2회 후 성공', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    if (calls <= 2) return textRes('Service Unavailable', 503);
    return okRes('busLocationInfo');
  }, async () => {
    const stats = {};
    const res = await srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 });
    assert.strictEqual(calls, 3);
    assert.strictEqual(stats.retries, 2);
    assert.strictEqual(res.RESULT.RESULT_CODE, 'SUCCESS');
  });
});

test('JSON 파싱 실패(XML/깨진 응답) → 재시도 후 성공', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    if (calls === 1) return textRes('<OpenAPI_ServiceResponse><cmmMsgHeader/></OpenAPI_ServiceResponse>', 200);
    return okRes('busLocationInfo');
  }, async () => {
    const stats = {};
    await srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 });
    assert.strictEqual(calls, 2);
    assert.strictEqual(stats.retries, 1);
  });
});

test('전원 실패: 3회 시도 후 오류에 attempts=3 · bisRetries=2 를 남기고 던진다', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return textRes('', 200); }, async () => {
    const stats = {};
    await assert.rejects(
      () => srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 }),
      (e) => {
        assert.strictEqual(e.code, 'UPSTREAM_EMPTY');
        assert.strictEqual(e.attempts, 3);
        assert.strictEqual(e.bisRetries, 2);
        return true;
      }
    );
    assert.strictEqual(calls, 3);
    assert.strictEqual(stats.attempts, 3);
    assert.strictEqual(stats.retries, 2);
  });
});

test('K3 NODATA_ERROR 는 정상 API 응답이므로 재시도하지 않는다', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return ndataRes(); }, async () => {
    const stats = {};
    await assert.rejects(
      () => srv.bisCall(KEY, 'busLocationInfo', 182, { stats, delayMs: 0 }),
      (e) => {
        assert.strictEqual(e.code, 'UPSTREAM_API');
        assert.strictEqual(e.retryable, false);
        assert.strictEqual(e.attempts, 1);
        return true;
      }
    );
    assert.strictEqual(calls, 1);
    assert.strictEqual(stats.retries, 0);
  });
});

test('429/일일 한도 초과는 재시도하지 않는다', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return textRes(JSON.stringify({ RESPONSE: { RESULT: { RESULT_CODE: 'ERROR', RESULT_MSG: 'LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR' } } }), 200);
  }, async () => {
    await assert.rejects(
      () => srv.bisCall(KEY, 'busLocationInfo', 182, { delayMs: 0 }),
      (e) => {
        assert.strictEqual(e.limit, true);
        assert.strictEqual(e.code, 'BIS_LIMIT');
        assert.strictEqual(e.attempts, 1);
        return true;
      }
    );
    assert.strictEqual(calls, 1);
  });
});

test('4xx(400) 는 재시도하지 않는다', async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return textRes('bad request', 400); }, async () => {
    await assert.rejects(
      () => srv.bisCall(KEY, 'lineStationInfo', 182, { delayMs: 0 }),
      (e) => {
        assert.strictEqual(e.code, 'UPSTREAM_HTTP');
        assert.strictEqual(e.attempts, 1);
        return true;
      }
    );
    assert.strictEqual(calls, 1);
  });
});

test('기본 재시도 정책 상수: 대기 250ms · 최대 2회 · 시도당 5초 상한', async () => {
  assert.strictEqual(srv.BIS_RETRY_DELAY_MS, 250);
  assert.strictEqual(srv.BIS_RETRY_MAX, 2);
  assert.strictEqual(srv.BIS_ATTEMPT_TIMEOUT_MS, 5000);

  /* 기본 delayMs(0.25초)로 1회 재시도 시 실제 대기가 붙는지 확인 */
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return calls === 1 ? textRes('', 200) : okRes('busLocationInfo');
  }, async () => {
    const t0 = Date.now();
    await srv.bisCall(KEY, 'busLocationInfo', 182);
    const elapsed = Date.now() - t0;
    assert.strictEqual(calls, 2);
    assert.ok(elapsed >= 220, '재시도 대기가 0.25초 이상이어야 한다: ' + elapsed + 'ms');
    assert.ok(elapsed < 2000, '재시도 대기가 과도하다: ' + elapsed + 'ms');
  });
});

test('시도당 타임아웃은 5초 상한으로 제한된다(요청 10초 → 5초에 abort)', async () => {
  let calls = 0;
  await withFetch(async (url, init) => { calls++; return timeoutFetch(url, init); }, async () => {
    const t0 = Date.now();
    await assert.rejects(
      () => srv.bisCall(KEY, 'busLocationInfo', 182, { timeoutMs: 10000, retries: 0 }),
      (e) => e.code === 'UPSTREAM_TIMEOUT'
    );
    const elapsed = Date.now() - t0;
    assert.strictEqual(calls, 1);
    assert.ok(elapsed >= 4800 && elapsed < 6000, '5초 상한에 abort 되어야 한다: ' + elapsed + 'ms');
  });
});

test('summarizeRouteCoverage: 전원 성공 · 재시도 집계', () => {
  const ids = [124, 182, 191];
  const results = [
    { id: 124, arr: [], retries: 0 },
    { id: 182, arr: [], retries: 2 },
    { id: 191, arr: [], retries: 1 },
  ];
  const names = { 124: '13', 182: '68', 191: '75' };
  const cov = srv.summarizeRouteCoverage(ids, results, (id) => names[id]);
  assert.deepStrictEqual(cov, { ok: 3, total: 3, failed: [], retried: 2, retries: 3 });
});

test('summarizeRouteCoverage: 전원 실패 → failed 목록·ok 0', () => {
  const ids = [124, 182];
  const errA = Object.assign(new Error('BIS 응답 시간 초과'), { code: 'UPSTREAM_TIMEOUT', bisRetries: 2 });
  const errB = Object.assign(new Error('BIS HTTP 503'), { code: 'UPSTREAM_HTTP', bisRetries: 2 });
  const results = [{ __error: errA }, { __error: errB }];
  const names = { 124: '13', 182: '68' };
  const cov = srv.summarizeRouteCoverage(ids, results, (id) => names[id]);
  assert.deepStrictEqual(cov, { ok: 0, total: 2, failed: ['13', '68'], retried: 2, retries: 4 });
});

test('summarizeRouteCoverage: 일부 실패(재시도 후 실패 포함) + 빈 대상', () => {
  const ids = [124, 182, 191, 218];
  const results = [
    { id: 124, arr: [], retries: 0 },
    { __error: Object.assign(new Error('fail'), { bisRetries: 2 }) },
    { id: 191, arr: [], retries: 1 },
    { __error: Object.assign(new Error('fail'), { bisRetries: 0 }) },
  ];
  const names = { 124: '13', 182: '68', 191: '75', 218: '94' };
  const cov = srv.summarizeRouteCoverage(ids, results, (id) => names[id]);
  assert.deepStrictEqual(cov, { ok: 2, total: 4, failed: ['68', '94'], retried: 2, retries: 3 });

  assert.deepStrictEqual(srv.summarizeRouteCoverage([], [], String), { ok: 0, total: 0, failed: [], retried: 0, retries: 0 });
});
