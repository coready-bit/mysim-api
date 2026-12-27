// 마이심복 급여명세서 중계 API
// - POST /api/paycheck { id, pw, birth, month? }
// - 최심복(sbit.kr)에 대신 로그인해 급여명세서를 읽어온다.
// - 아이디/비밀번호/생년월일은 저장하지 않고 이 요청 안에서만 사용한다.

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

function cookieHeader(jar) {
  return Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ');
}

async function req(path, jar, options) {
  const opts = options || {};
  const headers = Object.assign({
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    Referer: 'http://sbit.kr/app/index.php',
    Host: 'sbit.kr',
  }, opts.headers || {});
  const ck = cookieHeader(jar);
  if (ck) headers.Cookie = ck;
  const r = await fetch(BASE + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
    redirect: 'manual',
  });
  Object.assign(jar, parseCookies(r.headers));
  const text = await r.text();
  return { status: r.status, location: r.headers.get('location') || '', text };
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
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// 표를 행/셀 텍스트 배열로 추출
function extractTables(html) {
  const tables = [];
  const tableRe = /<table[\s\S]*?<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(html)) !== null) {
    const rows = [];
    const rowRe = /<tr[\s\S]*?<\/tr>/gi;
    let rm;
    while ((rm = rowRe.exec(tm[0])) !== null) {
      const cells = [];
      const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cm;
      while ((cm = cellRe.exec(rm[0])) !== null) cells.push(stripTags(cm[1]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }
  return tables;
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') { cors(res); res.status(204).send(''); return; }
  if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'POST만 가능합니다.' }); return; }

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const id = String(body.id || '').trim();
  const pw = String(body.pw || '');
  const birth = String(body.birth || '').trim();
  const month = String(body.month || '').trim();
  if (!id || !pw || !/^\d{6}$/.test(birth)) {
    send(res, 400, { ok: false, error: '아이디, 비밀번호, 생년월일 6자리를 입력해 주세요.' });
    return;
  }

  const jar = {};
  const steps = [];
  try {
    // 1) 로그인 페이지 방문해 세션 쿠키 확보
    let r = await req('/app/index.php', jar);
    steps.push({ step: 'loginPage', status: r.status });

    // 2) 로그인 전송 후보들을 순서대로 시도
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
      steps.push({ step: 'loginPost', path, status: r.status, location: r.location, snippet: stripTags(r.text).slice(0, 120) });
      // 메뉴가 열리는지 확인
      const menu = await req('/app/menu.php', jar);
      const menuText = stripTags(menu.text);
      steps.push({ step: 'menuCheck', status: menu.status, hasMenu: menuText.indexOf('급여명세서') >= 0 });
      if (menuText.indexOf('급여명세서') >= 0) { loggedIn = true; break; }
    }
    if (!loggedIn) {
      send(res, 401, { ok: false, error: '최심복 로그인에 실패했습니다. 아이디와 비밀번호를 확인해 주세요.', steps });
      return;
    }

    // 3) 급여명세서 본인인증 (생년월일)
    r = await req('/app/paycheck_view.php', jar);
    steps.push({ step: 'paycheckView', status: r.status, location: r.location });
    if (r.text.indexOf('birth') >= 0 || r.location.indexOf('paycheck.php') >= 0) {
      const certPath = r.location && r.location.indexOf('paycheck.php') >= 0
        ? (r.location.startsWith('http') ? new URL(r.location).pathname + new URL(r.location).search : '/app/' + r.location.replace(/^\.?\//, ''))
        : '/app/paycheck.php?url=';
      r = await req(certPath, jar, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'http://sbit.kr/app/paycheck.php' },
        body: formBody({ birth }),
      });
      steps.push({ step: 'certPost', path: certPath, status: r.status, location: r.location, snippet: stripTags(r.text).slice(0, 120) });
    }

    // 4) 명세서 본문
    const viewPath = '/app/paycheck_view.php' + (month ? '?month=' + encodeURIComponent(month) : '');
    r = await req(viewPath, jar);
    steps.push({ step: 'paycheckBody', status: r.status, location: r.location });
    const tables = extractTables(r.text);
    const text = stripTags(r.text);
    if (!tables.length && text.indexOf('생년월일') >= 0) {
      send(res, 401, { ok: false, error: '생년월일 인증에 실패했습니다.', steps });
      return;
    }
    send(res, 200, { ok: true, tables, text: text.slice(0, 4000), steps });
  } catch (e) {
    send(res, 502, { ok: false, error: '최심복 서버 연결에 실패했습니다.', steps });
  }
};
