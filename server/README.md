# 쎈스 디렉터 서버

쎈스드롭과 같은 구조입니다.

```
worker/      Cloudflare Worker — /api/*, /f/<파일>, R2 업로드·재생, 캔바 페이지, 정리(Cron)
server/migrations/   Supabase WSNS 프로젝트 표 (dr_folders, dr_projects, dr_requests, dr_files, dr_plans)
wrangler.jsonc
```

- 회원: WSNS 통합 계정(Supabase Auth, wsns.studio · 쎈스드롭 · 초크 · 스쿨과 같은 계정)
- 표: 브라우저는 직접 못 읽고(RLS + 권한 회수) Worker 가 secret 키로만 읽고 씁니다.
- 파일: R2 `sense-director-files` (`u/<회원>/<프로젝트>/<uuid>.<확장자>`). 64MB 넘는 파일은 32MB 조각(멀티파트).
  재생·내려받기는 6시간짜리 서명 주소 `/f/<키>?e=&s=` 라 `<video src>` 에 바로 넣습니다.
- 클라이언트: 로그인 없이 핀 번호 → 30일 입장 토큰(`X-Client-Token`). 핀을 바꾸면 예전 토큰은 닫힙니다.
- 요금제: `dr_plans` 에 직접 넣어 켭니다(결제 연동 전). 없으면 무료(프로젝트 2개, 업로드 없음).
- Cron(매시 17분): 30일 지난 최종본, 하루 넘게 끝나지 않은 업로드를 R2 와 표에서 지웁니다.

## 배포

`main` 푸시 → `.github/workflows/deploy.yml`. 저장소 Settings → Secrets and variables → Actions:

| 이름 | 값 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 쎈스드롭과 같은 토큰 (Workers 편집 + Workers R2 Storage: Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |
| `SUPABASE_SECRET_KEY` | Supabase WSNS 프로젝트 secret 키 (`sb_secret_…`) |

첫 배포 때 R2 버킷을 만들고 `director.wsns.studio` 를 Worker 커스텀 도메인으로 붙입니다.

## 개발

```bash
npm install
npm run dev     # http://localhost:8787  (.dev.vars 에 SUPABASE_SECRET_KEY)
npm run typecheck
```

예전 `server/canva-pages`(Supabase 함수)는 Worker 의 `/api/canva` 로 옮겼습니다. 화면이 Worker 주소로 옮겨 가기 전까지는 체험판이 함수를 계속 부릅니다.
