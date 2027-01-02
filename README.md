# mysim-api

마이심복(을로운수 시내버스 운행 앱)용 무료 서버 (Vercel Serverless Functions).

- `GET/POST /api/visit` — 기사별 누적 방문 횟수 (Upstash Redis Hash `mysim:visits`) + 마지막 접속 시각 (Hash `mysim:lastSeen`, epoch ms) — 2027-01-02 추가
  - `POST /api/visit?name=` — 같은 Redis pipeline 1회 요청으로 `HINCRBY mysim:visits <name> 1` · `HSET mysim:lastSeen <name> <Date.now()>` · 두 맵의 `HGETALL`
  - `GET /api/visit?name=` — 같은 pipeline 1회로 두 맵 조회. 응답은 기존 `ok, name, count, all` 그대로 + `lastSeen: { [name]: epochMs }` 추가(하위 호환 · `admin`/`adin` 차단 이름과 `mysim:visits` 에 없는 이름은 빠진다)
  - 관리자(이대연) 전용 `POST /api/visit { action: 'remove', name, adminToken }` (또는 `x-admin-token` 헤더) — 잘못 들어간 접속 기록 **1건 정리**. `/api/releases`·`/api/notices` 와 같은 `MYSIM_ADMIN_TOKEN_SHA256` 검증(timingSafeEqual), 토큰 없음/틀림 401 `BAD_ADMIN_TOKEN`. `HDEL mysim:visits <name>` + `HDEL mysim:lastSeen <name>` 후 남은 맵을 `200 { ok, action:'remove', name, removed:{ visits, lastSeen }, all, lastSeen }` 로 돌려준다. 지울 기록이 없으면 404 `NOT_FOUND`. `BLOCKED_NAMES`(영구 차단)와는 무관하며 이름을 차단하지 않는다(2027-01-02 `박종선2` 테스트 흔적 정리용으로 추가)
- `GET /api/bis?ep=lineInfo|lineStationInfo|busLocationInfo&LINE_ID=...` — 광주 BIS 실시간 위치 중계 (인증키는 서버 환경변수 `GJ_BIS_SERVICE_KEY`)
- `GET/POST /api/msg` — 관리자(비밀번호 1234) → 기사 메시지 발송·조회·읽음 확인·삭제 (Upstash Redis `mysim:msgs`, 최신순 최대 50건)
- `GET /api/early-scan` — 조착레이더·시간준수 서버 수집 (55초 스로틀, 심야 05:00~23:55 밖 생략, `?force=1` 로 강제)
  - 배차표·배차이력·시간표는 `https://coready-bit.github.io/coready/data/*.json` 에서 10분 Redis 캐시로 읽는다
  - lineInfo(24h) · lineStationInfo(노선별 24h) · busLocationInfo(현재 운행 회차가 있는 노선만)
  - 판정 기준은 앱(`work/bus-template.html`)과 같다: 조기도착 8~40분 · 지연도착 15분 이상 늦음(diffMin ≤ -15) · 정착(-14~7) · 시간준수(-14~7 — 지연도착 -15 이하와 겹치지 않게 -14분까지)
  - **평일/공휴일 시간표 판정(`schDayType`)**: 토·일요일 + `KR_HOLIDAYS`(대한민국 법정공휴일·대체공휴일, 2026년 22일·2027년 24일) → `holiday`. 응답에 `dayType`(`holiday`|`weekday`)을 포함한다. 앱(`work/bus-template.html`)의 `KR_HOLIDAYS`·`schDayType`과 같은 목록
  - Redis 저장: `mysim:early:day:<YYYY-MM-DD>`(60일, `{ items, ontimeMap, lateMap, punctualMap, earlyDep, lastScan, scanCount, live }`), `mysim:early:days`(Set), `mysim:early:latest`, `mysim:early:last_scan_ts`, 캐시 키 `mysim:early:cache:*` · `mysim:early:last:*` · `mysim:early:st:<LINE_ID>` · `mysim:early:lineinfo` — `items` 상한 1000건(이른 아침 기록이 밀려나지 않도록 200→1000)
  - **BIS 호출 재시도 · 노선 수신 커버리지(2027-01-02, 김경주님 피클 오탐 방지 규칙 ④)**: `lineInfo`·`lineStationInfo`·`busLocationInfo` 호출이 간헐적 빈 응답(`body: ""`)·네트워크 오류·일시적 5xx/타임아웃·JSON 파싱 실패면 **0.25초 대기 후 최대 2회 재시도**(총 3회 시도 · 시도당 타임아웃 5초 상한, 기존 8초 → 5초). 정상 응답(버스 0대인 빈 목록 포함)·`NODATA_ERROR`·429/한도 초과는 재시도하지 않는다(정상 응답은 재시도 0회 즉시 반환). 매 스캔 `locIds`(운행 노선)별 `busLocationInfo` 수신 결과를 `routeCoverage: { ok, total, failed, retried, retries }` 로 집계해 `mysim:early:latest` 와 `/api/early-scan` 응답에 저장하고 `/api/early` 응답에도 `routeCoverage` 로 노출한다(`failed`=수신 실패 노선 번호 배열, `retried`=한 번 이상 재시도한 노선 수, `retries`=재시도 횟수 합). Redis 쓰기 키는 늘지 않는다(기존 `latest` JSON 에 필드 추가만)
  - **종점 GPS 2.5km 검증(2026-12-31)**: 광주 BIS `busLocationInfo` 레코드에는 위경도가 없어(CURR_STOP_ID·SEQ 만 옴) `lineStationInfo` 정류장 좌표(`LATITUDE`/`LONGITUDE`)로 현재 정류장 위치를 구하고, 레코드에 위경도(`lat`/`lng` 등)가 오면 그 값을 우선한다. 종점 정류장(`seg 0` = 회차지 `RETURN_FLAG 3` · `seg 1` = 마지막 정류장)과의 Haversine 거리가 2.5km(`EARLY_TERM_MAX_KM`)를 넘으면 `phase='course'`, `note='종점 위치 확인'` 으로 종점 도착 판정을 거부한다(좌표가 없으면 `distKm=null` 로 기존 판정 유지). 종점 정류장까지 실제 도달(`remain 0`)한 조기도착은 `src:'actual'`, 진행률 역산은 `src:'estimated'` 로 저장하며 `actual` 기록은 나중의 `estimated` 로 덮어쓰지 않는다.
  - **조발(조기출발) 탐지(2026-12-31)**: 배차 매칭된 운행 차량이 기점 출발 후 2~8번째 정류장(`EARLY_DEP_MIN_ORD`~`EARLY_DEP_MAX_ORD`)에 있고 정시 출발 시각(`sched_dep <= now`)이 지난 뒤에만, 정류장 누적 거리 비율로 배분한 시간표 평균 소요로 출발 시각을 역산(`estDep`)한다. 물리적 최소 소요(누적 거리 ÷ 45km/h)에서 BIS 갱신 여유 1분을 뺀 시간 안에 도달한 경우에만 인정하고, `3~15분` 빠르고 30~240초 뒤 연속 재감지(2회)되면 버킷의 `earlyDep`(`{ key, day, ts, at, route, run, round, vehicle, driver, daemu, dir, schedDep, estDep, diffMin, stopName, relOrd }`)에 같은 구간 1건으로 저장한다(더 먼 정류장에서 잡은 읽기 우선, 최근 100건 상한). `items`·`ontimeMap`·`lateMap`·`punctualMap` 과 완전히 분리되어 조착레이더·시간준수 점수·순위·메달에는 관여하지 않는다. `/api/early` 응답에 `earlyDep` 배열(최신순)이 포함된다.
- **최종 판정 1건 교체(2027-01-02~)**: 종점 부근 스캔에서 같은 회차가 `early`→`ontime`/`late`, `ontime`→`early` 등으로 바뀌면 `items`의 옛 `arrive`/`late`와 `ontimeMap`·`lateMap`·`punctualMap`의 모순되는 옛 판정을 삭제하고 최종 1건만 남긴다(`earlyCommitInto`, `2027-01-02` 이후 버킷에만 적용 · 과거 버킷 재작성 없음 · 최신 `diffMin` 이 `>40` 또는 `null` 이거나 종점 부근 밖이면 기존 판정 유지 · 교체 시 `replacedCount` 증가). 앱 `earlyCommitLog` 도 같은 규칙
- **조발(조기출발) 확정 규칙(2027-01-02~)**: 최소 **3분** 이상(`EARLY_DEP_MIN_MIN=3`) 빠를 때만 후보로 보고, **30~240초 뒤 같은 회차가 다시 조발로 잡혀야** 확정한다(연속 2회 · 확정 `diffMin` 은 후보들의 중간값 · `hits` 기록 · 후보는 버킷 내부 `earlyDepPending` 상한 200건 · 응답 미노출 · 기존 `earlyDep` 확정 기록 유지)
- **노선별 정체/지연 통계 자체 축적(2027-01-02~, 축적 전용)**: 전역 키 `mysim:early:delayStats` 에 `{ entries: { "w|177|07": [count, sumDiffMin, sumAbsDiffMin] }, applied: { "day|route|trip|round|dir|car4": { b, d } } }` 를 쌓는다(`w`=평일·`h`=공휴일, 시(hour)는 예정 도착시각 `schArr` 기준). 같은 회차는 `applied` 로 옛 값 차감·새 값 합산(delta)해 이중 집계 없음 · `|diffMin|>40`·`null`·47번·16개 노선 밖 제외 · 값이 바뀐 스캔만 SET(변경 없으면 쓰기 0). 기본 `/api/early?day=` 응답에는 넣지 않고 **`GET /api/early?view=delay`** 로만 따로 조회한다(`{ ok, view:'delay', updatedAt, totalSamples, stats:[{ key, dayType, route, hour, count, sumDiffMin, sumAbsDiffMin, avgDiffMin, avgAbsDiffMin }], entries }`)
- `GET /api/early?day=YYYY-MM-DD` — 조착레이더·시간준수 조회 (읽기 전용 · BIS 호출 0회). day 생략 시 오늘(KST) + `days[]` 목록. 응답에 `dayType`·`dayTypeLabel`·`holidayName`·`earlyRecalc`·`mismatchFix` 포함
  - **타 날짜 배차 오매칭 잔재 읽기 필터(`EARLY_MISMATCH_FILTER`)** — 스캔 당시 `dispatch.json`이 다른 날짜 배차로 넘어가 있어 그 배차를 오늘 배차로 잘못 읽고 저장한 기록을 Redis 원장은 건드리지 않고 응답에서만 제외한다. 날짜별 시간 창은 `2026-12-27` `18:15` 이후(12-28 A조), `2026-12-28` `11:05` 이후(11:06~18:20 12-29 B조 · 18:24~ 12-30 A조), `2026-12-29` `10:12` 미만(12-30 A조)이다. 창 안이면서 그날 `dispatch-history.json` 배차 `(route, trip, car4, driver)`와 불일치하는 `items`·`punctualMap`(및 같은 회차 `ontimeMap`·`lateMap`)만 걷어 낸다. 창 안이라도 그날 배차와 일치하는 행과 창 밖 행·다른 날짜 버킷은 그대로다. 제외 건수는 응답 `mismatchFix`(`{ window: { from, to }, rosterRows, removed }`)에 담는다. `2026-12-22`~`12-26`은 전 기록이 그날 배차와 일치해 필터가 없다. 핵심 로직은 `lib/early-core.js` 의 `filterEarlyMismatch`
  - 관리자 전용 `POST /api/early { action: 'recalc-holiday-day', day: 'YYYY-MM-DD', adminToken, force? }` — 공휴일에 평일 시간표로 잘못 저장된 날짜 버킷을 **공휴일 시간표 기준으로 다시 계산해 덮어쓴다**(되돌릴 수 없음, 공휴일이 아니면 400 `NOT_HOLIDAY`). 각 레코드의 스캔 시각(`time`)에 맞는 공휴일 시간표 구간으로 `schedArr`·`diffMin`·`round`·`dir`·`to` 를 다시 채워 조기도착/지연도착/정착/시간준수로 재분류하고, 상세 기록 없는 `ontimeMap` 키는 평일·공휴일 구간이 같을 때만 남긴다. 버킷에 `earlyRecalc` 표식을 남기며, 이미 표식이 있으면 `alreadyRecalculated` 로 응답한다(`force:true` 로만 재실행). `adminToken` 은 `/api/approvals` 와 같은 해시(`MYSIM_ADMIN_TOKEN_SHA256`) 검증
- `GET/POST /api/messages` — 기사 간 1:1 쪽지 (Upstash Redis)
  - `GET ?user=<이름>` — 내 대화 상대 목록 최신순 `threads[{ partner, lastText, lastAt, lastFrom, unread }]` + `totalUnread`
  - `GET ?user=<이름>&with=<상대>&markRead=1` — 두 사람의 메시지 `[{ id, from, to, text, at }]` (오래된 순 → 최신, 최대 200건). `markRead=1` 이면 내 inbox 의 상대 항목 `unread` 를 0 으로
  - `POST { from, to, text }` — `text` trim 후 1~500자, 자기 자신에게 발송 차단. HTTP 201 `{ ok, message }`
  - `POST { action: 'cleanup', from, to }` — `__test…` 로 시작하는 임시 이름의 테스트 대화만 Redis 에서 정리 (실제 기사 대화 삭제 불가)
  - Redis 키: `mysim:dm:thread:<pairKey>` LIST(JSON, 최근 200건 · `pairKey = [a, b].sort().join('|')`), `mysim:dm:inbox:<user>` HASH(field=상대이름, value=JSON `{ lastText, lastAt, lastFrom, unread }`). 핵심 검증 로직은 `lib/dm-core.js`
- `GET/POST /api/approvals` — 최초 로그인 관리자(`이대연`) 승인제 (Upstash Redis)
  - `GET ?action=status&name=<이름>` → `{ ok, name, status: 'approved' | 'pending' | 'rejected' | 'none', requestedAt?, hasPhone? }` (이대연은 항상 `approved`; 전화번호 원문은 공개 응답에 싣지 않고 대기 건만 `hasPhone` 불린)
  - `POST { action: 'request', name, phone }` → approved/rejected 는 상태 그대로, none·pending 은 `pending` 등록(idempotent, `at` 유지). 신규 신청·전화번호 없는 기존 대기 건은 `phone` 필수 — `01` 로 시작하는 10~11자리 국내 번호를 숫자만 남겨 검증·정규화(`010-1234-5678`)하며 빈 값은 400 `NO_PHONE`, 형식 오류는 400 `BAD_PHONE`. 이미 번호가 있는 대기 건은 번호를 다시 보내면 교체, 번호 없이 다시 요청하면 그대로 유지
  - 관리자 전용 `POST { action: 'list' | 'approve' | 'reject' | 'revoke' | 'cleanup' | 'delete', name?, adminToken }` (또는 `x-admin-token` 헤더) → `{ ok, pending[], approved[], rejected[], counts }` — 각 항목에 `phone`(번호 미등록 기존 기록은 빈 문자열)이 실려 관리자 화면에서 이름 옆에 표시된다. approve/reject/revoke 는 전화번호를 다음 레코드로 그대로 옮긴다
    - `adminToken` 은 서버에서 SHA-256 해시로 비교(`MYSIM_ADMIN_TOKEN_SHA256`, 기본값 = SHA-256(`OWNER_PW_SHA256`)). 토큰 없음/틀림 → 401 `BAD_ADMIN_TOKEN`
    - `이대연` 은 `OWNER_PROTECTED`(항상 자동 승인 · 거절/해제/삭제 불가), `revoke` 는 approved → pending(재승인 대기), `cleanup` 은 `__test…` 이름만 제거
    - `delete` — 계정 삭제: 해당 이름을 `approved`/`pending`/`rejected` 와 접속수 `mysim:visits` 에서 함께 `HDEL`(되돌릴 수 없음). 지울 기록이 없으면 404 `NOT_FOUND`, 성공 시 `removed { name, approved, pending, rejected, visits }` 포함. 배차·대무 데이터와는 무관
  - 기존 접속자 자동 시딩: 1회성 플래그 `mysim:approvals:seeded_v1` 가 없을 때 `mysim:visits` 에 기록이 있는 기사(이대연·admin/adin·`__test…` 제외)를 `approved`(`source: 'seed'`)로 등록
  - Redis 키: `mysim:approvals:approved` / `:pending` / `:rejected` HASH(field=이름, value=JSON `{ at, by, source, phone? }`), `mysim:approvals:seeded_v1`. 핵심 로직은 `lib/approvals-core.js`
- `GET/POST /api/notices` — 마이심복 공지사항 게시판 (Upstash Redis `mysim:notices` HASH, field=공지 id, value=JSON `{ id, title, body, author, pinned, createdAt, updatedAt }`)
  - `GET /api/notices` → `{ ok, notices[] }` 고정(`pinned`) 우선 → 최신순(`createdAt` 내림차순). 로그인 기사 누구나 조회
  - 관리자 전용 `POST { action: 'create' | 'update' | 'delete' | 'pin', adminToken, ... }` (또는 `x-admin-token` 헤더) — `/api/approvals` 와 같은 `MYSIM_ADMIN_TOKEN_SHA256`(timingSafeEqual) 검증, 토큰 없음/틀림 401 `BAD_ADMIN_TOKEN`
    - `create`: `title`(1~80자)·`body`(1~2000자) 필수, `pinned`(bool, 기본 false), `author`(기본 `이대연`) → 201 `{ ok, notice, notices }`
    - `update`: `id` + `title`·`body`(필수)·`pinned`(선택) → 200 `{ ok, notice, notices }`
    - `pin`: `id`, `pinned`(bool) → 200 `{ ok, notice, notices }`
    - `delete`: `id` → 200 `{ ok, removed, notices }` (없으면 404 `NOT_FOUND`)
    - 모든 변경 응답에 갱신된 전체 `notices` 목록 포함. 핵심 검증·정렬 로직은 `lib/notices-core.js`
- `GET/POST /api/releases` — 마이심복 📋 릴리스 노트 게시판 (Upstash Redis `mysim:releases` STRING(JSON 배열), 최신순 최대 100건, 각 항목 `{ id, date, title, body, createdAt, updatedAt }`)
  - `GET /api/releases` → `{ ok, items[] }` 날짜 내림차순. 로그인 기사·게스트 누구나 조회 (앱은 탭을 열 때와 저장/수정/삭제 뒤에만 호출 — 폴링 없음)
    - `x-admin-token` 헤더(또는 `?adminToken=`)가 유효한 관리자(이대연)에게만 `reads: { [releaseId]: [읽은 사람 이름...] }` 를 함께 반환. 일반 GET 응답에는 읽은 사람 이름을 절대 넣지 않는다. 목록(`GET mysim:releases`)과 읽음 기록(`HGETALL mysim:releaseReads`)을 pipeline 1회로 읽는다.
  - 읽음 기록 `POST /api/releases { action: 'read', reader, ids: [releaseId...] }` — 로그인 기사 누구나(관리자 토큰 불필요). Redis HASH `mysim:releaseReads`(field = releaseId, value = JSON 배열 `[이름...]`, 읽은 순서·중복 없음·최대 200명)에 이름을 더한다.
    - `reader` 는 공백·`#`·제어문자 제거 후 최대 20자. `admin`·`adin` 은 200 `{ ok: true, skipped: true }` 로 무시. 없는 릴리스 id·잘못된 id 는 무시.
    - 응답은 `{ ok: true, updated: <새로 이름이 더해진 릴리스 개수> }` 만(items 미포함 — 대역폭 절약). 이미 읽은 사람이 다시 호출하면 `updated: 0` (쓰기 없음)
  - 관리자(이대연) 전용 `POST { action: 'create' | 'update' | 'delete', adminToken, ... }` (또는 `x-admin-token` 헤더) — `/api/notices` 와 같은 `MYSIM_ADMIN_TOKEN_SHA256`(timingSafeEqual) 검증, 토큰 없음/틀림 401 `BAD_ADMIN_TOKEN`
    - `create`: `date`(YYYY-MM-DD, 생략 시 오늘 KST)·`title`(1~80자)·`body`(1~2000자) → 201 `{ ok, item, items }`
    - `update`: `id` + `date`·`title`·`body`(날짜 생략 시 기존 날짜 유지) → 200 `{ ok, item, items }`
    - `delete`: `id` → 200 `{ ok, removed, items }` (없으면 404 `NOT_FOUND`) · 그 릴리스의 읽음 기록도 `HDEL mysim:releaseReads <id>`
    - 모든 변경 응답에 갱신된 전체 `items` 목록 포함. 핵심 검증·정렬 로직은 `lib/releases-core.js`

## 자동 수집 스케줄

- 외부 무료 크론에서 `https://mysim-api.vercel.app/api/early-scan` 을 주기적으로 GET 호출하면 된다 (55초 스로틀이라 중복 호출이 와도 안전)
- 예: `cron-job.org` 에서 3분 간격 등록 / GitHub Actions 스케줄(`*/5 * * * *`) — 준비된 워크플로 파일은 `work/tmp/early-scan.github-workflow.yml` (GitHub App 에 `workflows` 권한이 생기면 `.github/workflows/early-scan.yml` 로 추가하면 된다)

## 환경변수 (Vercel 프로젝트 설정)

- `GJ_BIS_SERVICE_KEY` — 공공데이터포털 광주 BIS 인증키
- `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (또는 `KV_REST_API_URL`, `KV_REST_API_TOKEN`) — Vercel Storage(Upstash Redis) 연결 시 자동 등록
- `MYSIM_ADMIN_TOKEN_SHA256` (선택) — `/api/approvals` 관리자 토큰 검증용 SHA-256 해시. 미설정 시 기본값(클라이언트가 함께 쓰는 `OWNER_PW_SHA256` 값의 SHA-256)을 사용한다. 다른 토큰으로 바꿀 때는 앱(`work/bus-template.html`)의 `adminToken` 도 같은 값으로 바꿔야 한다.
