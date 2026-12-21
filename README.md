# mysim-api

마이심복(을로운수 시내버스 운행 앱)용 무료 서버 (Vercel Serverless Functions).

- `GET/POST /api/visit` — 기사별 누적 방문 횟수 (Upstash Redis Hash `mysim:visits`)
- `GET /api/bis?ep=lineInfo|lineStationInfo|busLocationInfo&LINE_ID=...` — 광주 BIS 실시간 위치 중계 (인증키는 서버 환경변수 `GJ_BIS_SERVICE_KEY`)
- `GET/POST /api/msg` — 관리자(비밀번호 1234) → 기사 메시지 발송·조회·읽음 확인·삭제 (Upstash Redis `mysim:msgs`, 최신순 최대 50건)

## 환경변수 (Vercel 프로젝트 설정)

- `GJ_BIS_SERVICE_KEY` — 공공데이터포털 광주 BIS 인증키
- `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (또는 `KV_REST_API_URL`, `KV_REST_API_TOKEN`) — Vercel Storage(Upstash Redis) 연결 시 자동 등록
