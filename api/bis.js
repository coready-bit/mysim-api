// 광주 BIS 실시간 위치 중계 API
// - 서버 환경변수 GJ_BIS_SERVICE_KEY 를 사용해 apis.data.go.kr/6290000/gj_bis 를 대신 호출 (인증키는 브라우저에 노출되지 않음)
// - GET /api/bis?ep=lineInfo | lineStationInfo | busLocationInfo (&LINE_ID=...)

const BIS_BASE = 'https://apis.data.go.kr/6290000/gj_bis/';
const ALLOWED_EPS = ['lineInfo', 'lineStationInfo', 'busLocationInfo'];

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function send(res, status, body) {
  cors(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=10, stale-while-revalidate=30');
  res.status(status).send(JSON.stringify(body));
}

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET') {
    return send(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }

  const key = (process.env.GJ_BIS_SERVICE_KEY || '').trim();
  if (!key) {
    return send(res, 500, { ok: false, error: 'NO_SERVER_KEY', message: 'BIS 인증키가 서버에 설정되지 않았습니다.' });
  }

  const ep = String((req.query && (req.query.ep || req.query.endpoint)) || '').trim();
  if (ALLOWED_EPS.indexOf(ep) < 0) {
    return send(res, 400, { ok: false, error: 'BAD_ENDPOINT', message: '지원하지 않는 BIS 엔드포인트입니다.' });
  }

  // 공공데이터포털에서 URL 인코딩된 키(%2B 등)를 그대로 넣은 경우 이중 인코딩 방지
  const serviceKey = /%[0-9A-Fa-f]{2}/.test(key) ? key : encodeURIComponent(key);
  let q = 'serviceKey=' + serviceKey + '&type=json';
  if (req.query && req.query.LINE_ID != null) {
    const lineId = String(Array.isArray(req.query.LINE_ID) ? req.query.LINE_ID[0] : req.query.LINE_ID).replace(/[^0-9]/g, '');
    if (lineId) q += '&LINE_ID=' + encodeURIComponent(lineId);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(BIS_BASE + ep + '?' + q, { method: 'GET', signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) {
      return send(res, 502, { ok: false, error: 'UPSTREAM_HTTP', status: r.status, message: 'BIS 서버 오류 (HTTP ' + r.status + ')' });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return send(res, 502, { ok: false, error: 'UPSTREAM_FORMAT', message: 'BIS 응답이 JSON이 아닙니다.' });
    }
    return send(res, 200, data);
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    return send(res, aborted ? 504 : 502, {
      ok: false,
      error: aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR',
      message: aborted ? 'BIS 서버 응답 시간 초과' : 'BIS 서버 연결 실패',
    });
  } finally {
    clearTimeout(timer);
  }
};
