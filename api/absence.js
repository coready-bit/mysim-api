// 마이심복 결근계 신청 중계 API
// - POST /api/absence { id, pw, group, course, date, destination, reason }
// - 최심복(sbit.kr)에 대신 로그인해 결근계를 신청한다.
// - 아이디/비밀번호는 저장하지 않고 이 요청 안에서만 사용한다.
// - 신청기간(매월 22~25일 추정)이 아니면 최심복이 거부할 수 있다.

const BASE = 'http://211.254.214.65';

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function send(res, status, body) {
  cors(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(status).send(JSON.stringify(body));
}

function parseCookies(headers) {
  const jar = {};
  const raw = headers.getSetCookie ? headers.getSetCookie() : [];
  for (const line of raw) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return jar;
}

async function req(path, jar, options) {
  const opts = options || {};
  const headers = Object.assign({
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    Referer: 'http://sbit.kr/app/index.php',
    Host: 'sbit.kr',
  }, opts.headers || {});
  const ck = Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ');
  if (ck) headers.Cookie = ck;
  const r = await fetch(BASE + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
    redirect: 'manual',
  });
  Object.assign(jar, parseCookies(r.headers));
  return { status: r.status, location: r.headers.get('location') || '', text: await r.text() };
}

function formBody(obj) {
  return Object.keys(obj)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]))
    .join('&');
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') { cors(res); res.status(204).send(''); return; }
  if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'POST만 가능합니다.' }); return; }

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const id = String(body.id || '').trim();
  const pw = String(body.pw || '');
  const group = String(body.group || '0');
  const course = String(body.course || '').trim();
  const date = String(body.date || '').trim();
  const destination = String(body.destination || '').trim();
  const reason = String(body.reason || '개인사정').trim();
  if (!id || !pw || !course || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    send(res, 400, { ok: false, error: '아이디, 비밀번호, 노선, 휴무일을 입력해 주세요.' });
    return;
  }

  const jar = {};
  const steps = [];
  try {
    let r = await req('/app/index.php', jar);
    steps.push({ step: 'loginPage', status: r.status });

    const loginBody = formBody({ user_id: id, user_password: pw, agree: '1' });
    const candidates = [
      '/app/ajax/ajax.login_webview.php',
      '/app/index.php',
      '/app/ajax/ajax.login.php',
    ];
    let loggedIn = false;
    for (const path of candidates) {
      r = await req(path, jar, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: loginBody,
      });
      const menu = await req('/app/menu.php', jar);
      const ok = stripTags(menu.text).indexOf('급여명세서') >= 0;
      steps.push({ step: 'loginPost', path, status: r.status, menuOk: ok });
      if (ok) { loggedIn = true; break; }
    }
    if (!loggedIn) {
      send(res, 401, { ok: false, error: '최심복 로그인에 실패했습니다. 아이디와 비밀번호를 확인해 주세요.', steps });
      return;
    }

    r = await req('/app/user_work_test.php', jar);
    steps.push({ step: 'absencePage', status: r.status, snippet: stripTags(r.text).slice(0, 160) });

    r = await req('/app/user_work_test.php', jar, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'http://sbit.kr/app/user_work_test.php' },
      body: formBody({
        work_group: group,
        work_course: course,
        swork_date: date,
        work_etc: destination,
        memo: reason,
        act_button: '신청',
      }),
    });
    const text = stripTags(r.text);
    steps.push({ step: 'absencePost', status: r.status, location: r.location, snippet: text.slice(0, 200) });

    const notPeriod = text.indexOf('신청기간이 아닙니다') >= 0;
    send(res, 200, {
      ok: !notPeriod,
      error: notPeriod ? '신청기간이 아닙니다.' : undefined,
      message: text.slice(0, 300),
      steps,
    });
  } catch (e) {
    send(res, 502, { ok: false, error: '최심복 서버 연결에 실패했습니다.', steps });
  }
};
