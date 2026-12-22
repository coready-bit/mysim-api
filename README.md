# mysim-api

마이심복(을로운수 시내버스 운행 앱)용 무료 서버 (Vercel Serverless Functions).

- `GET/POST /api/visit` — 기사별 누적 방문 횟수 (Upstash Redis Hash `mysim:visits`)
- `GET /api/bis?ep=lineInfo|lineStationInfo|busLocationInfo&LINE_ID=...` — 광주 BIS 실시간 위치 중계 (인증키는 서버 환경변수 `GJ_BIS_SERVICE_KEY`)
- `GET/POST /api/msg` — 관리자(비밀번호 1234) → 기사 메시지 발송·조회·읽음 확인·삭제 (Upstash Redis `mysim:msgs`, 최신순 최대 50건)
- `GET/POST /api/early-scan` — 조착레이더·시간준수 서버 수집 (55초 스로틀, 심야 05:00~23:55 밖 생략, `?force=1` 로 강제)
  - 배차표·배차이력·시간표는 `https://coready-bit.github.io/coready/data/*.json` 에서 10분 Redis 캐시로 읽는다
  - lineInfo(24h) · lineStationInfo(노선별 24h) · busLocationInfo(현재 운행 회차가 있는 노선만)
  - 판정 기준은 앱(`work/bus-template.html`)과 같다: 조기도착 10~40분 · 지연도착 15분 이상 늦음(diffMin ≤ -15) · 정착(-14~9) · 시간준수(-15~5)
  - Redis 저장: `mysim:early:day:<YYYY-MM-DD>`(60일, `{ items, ontimeMap, lateMap, punctualMap, lastScan, scanCount, live }`), `mysim:early:days`(Set), `mysim:early:latest`, `mysim:early:last_scan_ts`, 캐시 키 `mysim:early:cache:*` · `mysim:early:last:*` · `mysim:early:st:<LINE_ID>` · `mysim:early:lineinfo`
- `GET /api/early?day=YYYY-MM-DD` — 조착레이더·시간준수 조회 (읽기 전용 · BIS 호출 0회). day 생략 시 오늘(KST) + `days[]` 목록

## 자동 수집 스케줄

- 외부 무료 크론에서 `https://mysim-api.vercel.app/api/early-scan` 을 주기적으로 GET 호출하면 된다 (55초 스로틀이라 중복 호출이 와도 안전)
- 예: `cron-job.org` 에서 3분 간격 등록 / GitHub Actions 스케줄(`*/5 * * * *`) — 준비된 워크플로 파일은 `work/tmp/early-scan.github-workflow.yml` (GitHub App 에 `workflows` 권한이 생기면 `.github/workflows/early-scan.yml` 로 추가하면 된다)

## 환경변수 (Vercel 프로젝트 설정)

- `GJ_BIS_SERVICE_KEY` — 공공데이터포털 광주 BIS 인증키
- `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (또는 `KV_REST_API_URL`, `KV_REST_API_TOKEN`) — Vercel Storage(Upstash Redis) 연결 시 자동 등록
