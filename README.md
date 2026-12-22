# DMW (Device Manager Web)

로컬 네트워크의 장치를 관리하는 웹 애플리케이션입니다. Wake-on-LAN으로 장치를 깨우고, 장치에 설치한 에이전트가 보내는 CPU·메모리·디스크 상태를 보여줍니다. 등록된 장치에는 SSH로 원격 명령을 실행할 수도 있습니다.

## 주요 기능

- 장치 등록·수정·삭제 (MAC/IP 기준)
- Wake-on-LAN 깨우기 (UDP 9번 포트 브로드캐스트)
- 에이전트 기반 모니터링: CPU·메모리·디스크 사용률, 온도·클럭 지표 선택, 대시보드, 이력 조회
- 임계치 알림 (`ALERT_*`, 기본 CPU 85 / 메모리 80 / 디스크 90 %)과 외부 알림 (Discord 또는 Slack 웹훅, Telegram)
- WebSocket 기반 실시간 갱신
- 에이전트 페어링 코드 발급, 에이전트 원격 업데이트 요청
- SSH: 호스트 키 스캔·고정, 원격 명령 실행 (설정 변경·명령 실행 시 관리자 비밀번호 재확인, 명령 타임아웃 30초)

## 구조

```
server/                 Fastify API(3001), WebSocket(3002), SQLite, 모니터링·WOL·SSH 서비스
web/                    React + Vite 프런트엔드 (Docker에서는 nginx가 제공)
agent/                  의존성 없는 Node.js CLI 에이전트 (Linux, macOS, Windows)
docker-compose*.yml     Compose 구성 (base, dev, https, prod)
start.sh / start.ps1 / start.cmd   로컬·Docker 실행 스크립트
dmw.conf                포트 설정 (실제 환경 변수가 우선)
```

- 웹은 `/api` 경로로 서버 REST API(3001)를, `/ws` 경로로 WebSocket(3002)을 호출합니다. 개발 서버(Vite)와 nginx 모두 이 프록시를 제공합니다.
- 에이전트는 웹을 거치지 않고 서버의 `/agent/pair`, `/agent/heartbeat`, `/agent/unpair`를 직접 호출합니다.
- 서버 REST 라우트는 `server/src/routes/`, 도메인 로직은 `server/src/services/`에 있습니다.

## 요구 사항

- Node.js 22 (CI와 Docker 이미지 기준)
- Docker로 실행하려면 Docker Compose v2. Compose 스택은 `network_mode: host`를 사용하므로 Linux 호스트에서만 동작합니다.
- 에이전트: Node.js (`agent/package.json`의 `engines` 기준 18 이상)

## 빠른 시작

### 로컬 개발 실행

```bash
npm ci
./start.sh dev            # Windows: .\start.ps1 dev 또는 start.cmd dev
```

백엔드(`npm run dev:server`, tsx watch)와 프런트엔드(`npm run dev:web`, Vite)가 함께 뜹니다. 브라우저에서 http://localhost:5173 을 엽니다.

개발 모드(`NODE_ENV=development`)에서는 `ADMIN_PASSWORD`를 지정하지 않으면 `admin123`이 기본값이며, 계정은 `admin@dmw.local`입니다.

### 로컬 운영 실행 (빌드 후 실행)

```bash
cp server/.env.production.example server/.env    # Windows: copy server\.env.production.example server\.env
# server/.env 의 JWT_SECRET, ADMIN_PASSWORD, CORS_ORIGIN 을 수정
./start.sh prod
```

`npm ci` → `npm run build` 후 서버(3001)와 Vite preview(4173)를 실행합니다. http://localhost:4173 을 엽니다.

### Docker 실행

```bash
cp .env.example .env      # JWT_SECRET, ADMIN_PASSWORD 설정 (필수)
./start.sh dev docker     # 핫 리로드, 포그라운드
./start.sh prod docker    # 빌드 후 백그라운드 실행
```

http://localhost:5173 을 엽니다. 직접 실행할 때는 `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build` 또는 `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`를 사용합니다.

`docker-compose.yml`은 `JWT_SECRET`과 `ADMIN_PASSWORD`가 없으면 기동을 거부합니다.

## 설정

설정은 실제 환경 변수 > 실행 디렉터리의 `.env` > 저장소 루트 `dmw.conf` 순으로 적용됩니다. `DMW_CONFIG`로 다른 설정 파일을 지정할 수 있습니다. 예시는 `.env.example`(Compose용), `server/.env.example`(로컬 개발), `server/.env.production.example`(로컬 운영)에 있습니다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `NODE_ENV` | 미설정 시 production 취급 | `development`·`test`에서만 개발 기본값(`dev-secret`, `admin123`) 허용 |
| `SERVER_PORT` (또는 `PORT`) | `3001` | API 포트. `PORT`가 우선 |
| `WS_PORT` | `PORT + 1` (`3002`) | WebSocket 포트 |
| `WEB_DEV_PORT` | `5173` | 웹 HTTP 포트 (Vite dev, Docker nginx) |
| `WEB_PREVIEW_PORT` | `4173` | 로컬 운영 실행 시 Vite preview 포트 |
| `WEB_HTTPS_PORT` | `8443` | HTTPS 포트 (`docker-compose.https.yml`) |
| `BIND_HOST` | `0.0.0.0` | 서버 바인드 주소 |
| `JWT_SECRET` | production 필수 | 32자 이상, 플레이스홀더 값 불가 |
| `ADMIN_EMAIL` | `admin@dmw.local` | 관리자 계정 이메일 |
| `ADMIN_PASSWORD` | production 필수 | 12자 이상, 플레이스홀더 값 불가 |
| `CORS_ORIGIN` (또는 `FRONTEND_ORIGIN`) | production 필수 | 허용 origin, 쉼표로 구분 |
| `COOKIE_SECURE` | production에서 `true` | refresh 쿠키의 Secure 플래그. 평문 HTTP 운영 시에만 `false` |
| `DB_PATH` | `<실행 디렉터리>/data/dmw.db` | SQLite 파일 경로 |
| `SSH_KEY_PATH` | DB 파일 옆 `ssh/dmw_ed25519` | 서버의 SSH 개인키 (없으면 생성, 권한 600) |
| `WOL_BROADCAST_ADDRESS` | 빈 값 | 비워 두면 장치 IP의 /24 대역으로 가정 |
| `ALERT_CPU_THRESHOLD` / `ALERT_MEMORY_THRESHOLD` / `ALERT_DISK_THRESHOLD` | `85` / `80` / `90` | 알림 임계치(%) |
| `DISCORD_WEBHOOK_URL` / `SLACK_WEBHOOK_URL` | 빈 값 | 웹훅 URL (둘 다 설정되면 Discord 사용) |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | 빈 값 | 텔레그램 알림 |
| `DMW_CONFIG` | `dmw.conf` | 설정 파일 경로 |
| `VITE_API_BASE` / `VITE_WS_BASE` | 빈 값 | 웹 빌드 시 API/WS 베이스 URL 강제 (보통 비워 둠) |
| `DMW_DOCKER` | `0` | `1`이면 `start.*`가 Docker 모드로 실행 |

Compose 스택에서는 `PORT=3001`, `BIND_HOST=127.0.0.1`, `NODE_ENV=production`, `DB_PATH=/app/data/dmw.db`가 compose 파일에 고정되어 있고, DB는 `dmw_data` 볼륨에 저장됩니다(개발용 override는 `dmw_dev_data`).

## 에이전트 설치·페어링

1. 서버를 실행하고 관리자 계정으로 웹에 로그인해 페어링 코드를 발급합니다. 코드는 10분 동안 유효하며 한 번만 사용할 수 있습니다.
2. 모니터링할 PC에서 에이전트를 실행합니다. 설치 과정은 없고 저장소에서 바로 실행합니다.

   ```bash
   npm run agent -- --server <서버-주소>:3001 --code <페어링-코드> --name "내 PC"
   ```

   인자를 생략하면 TTY에서 서버 주소와 코드를 묻습니다. `node agent/src/index.js`로 직접 실행해도 됩니다.

3. 페어링이 끝나면 자격 증명이 `agent/data/credentials.json`에 저장되고 이후에는 코드 없이 heartbeat를 보냅니다 (기본 10초, `--interval`로 변경).

주요 옵션 (`agent/src/config.js` 기준):

| 옵션 | 설명 |
|---|---|
| `--server <주소>` | 서버 주소 (스킴 생략 가능) |
| `--code <코드>` | 페어링 코드 |
| `--name <이름>` | 장치 표시 이름 |
| `--interval <ms>` | heartbeat 주기 |
| `--unpair` | 서버에서 페어링 해제하고 로컬 자격 증명 삭제 |
| `--repair` (`--reset`) | 해제 후 `--server`·`--code`로 다시 페어링 |
| `--force` | 서버에 연결할 수 없을 때 로컬 해제만 진행 |
| `--enable-autostart` / `--disable-autostart` | 사용자 로그인 시 자동 실행 등록·해제 |
| `--update` / `--no-update` | 최신 릴리스 즉시 설치 / 이번 실행의 자동 업데이트 생략 |

환경 변수: `DMW_SERVER_URL`, `DMW_PAIRING_CODE`, `DMW_AGENT_NAME`, `DMW_HEARTBEAT_INTERVAL_MS`, `DMW_STATE_DIR` (자격 증명 디렉터리, 기본 `agent/data`). `agent/.env.example`을 참고해 `node --env-file .env agent/src/index.js`로 실행할 수도 있습니다.

서버가 장치를 삭제했거나 키가 무효화되어 heartbeat가 401/403을 받으면, 에이전트는 자격 증명을 비우고 전송을 멈춘 뒤 새 페어링을 기다립니다. 이때는 새 코드로 `--repair`를 실행합니다. 플랫폼별 수집 항목 차이는 `agent/README.md`에 있습니다.

## 개발

```bash
npm ci
npm run dev:server                      # 서버만 실행 (tsx watch)
npm run dev:web                         # 웹만 실행 (Vite)
npm run build                           # 서버 tsc 빌드 + 웹 vite build
npm test                                # 서버 빌드 후 서버 테스트 + 에이전트 테스트
npm --workspace server test             # 서버 테스트만
node --test agent/test/*.test.js        # 에이전트 테스트만
npx tsc --noEmit -p web/tsconfig.json   # 웹 타입 검사
```

CI (`.github/workflows/ci.yml`, `main` push와 PR)는 서버·에이전트 테스트, 웹 타입 검사와 빌드를 실행합니다. `docker` 잡은 Compose 스택을 띄워 헬스체크, 장치 생성, 서버 재시작 후 장치 유지를 확인합니다.

### 에이전트 릴리스

1. `agent/package.json`의 `version`을 `x.y.z` 형식으로 올립니다.
2. `agent-v<version>` 태그를 푸시합니다.
3. `.github/workflows/agent-release.yml`이 에이전트 테스트를 돌리고 `agent/scripts/build-release.js`로 릴리스 JSON과 SHA256 파일을 만든 뒤, 태그와 버전이 같을 때만 GitHub 릴리스(latest)로 게시합니다. 실행 중인 에이전트는 이 최신 릴리스를 자동 업데이트에 사용합니다.

## 배포

### Docker (단일 Linux 호스트)

```bash
cp .env.example .env                    # JWT_SECRET, ADMIN_PASSWORD, CORS_ORIGIN 등 설정
./start.sh prod docker
```

`docker-compose.yml`은 `server`(3001, 3002)와 `web`(5173, nginx)을 host network로 띄웁니다. 두 컨테이너 모두 헬스체크를 가집니다. 중지는 `docker compose -f docker-compose.yml -f docker-compose.prod.yml down`입니다.

### HTTPS

저장소 루트에 `certs/fullchain.pem`과 `certs/privkey.pem`을 준비한 뒤 다음처럼 실행합니다.

```bash
docker compose -f docker-compose.yml -f docker-compose.https.yml up -d --build
```

- HTTPS는 `WEB_HTTPS_PORT`(기본 8443)에서 제공되며, `WEB_DEV_PORT`의 HTTP 요청은 HTTPS로 301 리다이렉트됩니다. 이 HTTP 포트에서는 `/api`와 `/ws` 요청이 403으로 차단됩니다.
- 이 override는 서버의 `COOKIE_SECURE`를 `true`로 설정합니다.

### 운영 설정 점검

운영 모드(`NODE_ENV`가 `development`·`test`가 아님)에서 서버는 다음 조건을 만족하지 않으면 기동하지 않습니다 (`server/src/config.ts`의 `validateRuntimeConfig`).

- `JWT_SECRET`: 32자 이상, 플레이스홀더(`change-me-in-production` 등) 아님
- `ADMIN_PASSWORD`: 12자 이상, 플레이스홀더(`admin123` 등) 아님
- `CORS_ORIGIN`: 설정됨
- SSH 개인키(`SSH_KEY_PATH`): 그룹·기타 사용자 권한 없음 (Windows 제외)

## 보안 참고

- 로그인하면 액세스 토큰(JWT, 1일)이 발급되고, refresh 토큰은 httpOnly 쿠키(7일)로 저장됩니다. 갱신할 때 refresh 토큰이 교체됩니다. `token_version`이 일치하지 않는 토큰은 거부됩니다.
- 로그인은 IP 기준 분당 10회로 제한되며, 계정별 연속 실패 시 잠금 시간이 늘어납니다 (5회부터).
- 관리자 권한(`requireAdmin`)이 필요한 작업: 장치 생성·수정·삭제, 장치 깨우기, 에이전트 업데이트 요청, 페어링 코드 발급, SSH 설정·명령 실행·공개키 조회. 장치 조회와 대시보드·알림 조회는 로그인만 하면 됩니다.
- 로그인 없이 접근 가능한 경로는 `/auth/*`, `/health`, `/agent/pair`, `/agent/heartbeat`, `/agent/unpair`뿐입니다. 에이전트의 heartbeat는 페어링 때 발급된 API 키로 인증합니다.
- SSH 설정 변경과 명령 실행에는 관리자 비밀번호 재확인이 필요하고, 장치의 호스트 키 지문을 고정합니다.
- 사용자 계정은 관리자 한 종류만 있으며, 다중 사용자와 권한 분리는 구현되어 있지 않습니다 (`IMPLEMENTATION_GAPS.md`).
- `NODE_ENV=development`를 운영 환경에 두지 마십시오. 개발 기본 비밀번호가 활성화됩니다.
- `.env`, `certs/`, `agent/data/`, `server/data/`는 Git에 커밋하지 않습니다 (`.gitignore`에 등록됨).

## 알려진 제약

- Docker 스택의 서버는 `BIND_HOST=127.0.0.1`에 바인딩되므로 같은 호스트의 에이전트만 연결할 수 있습니다. 다른 PC의 에이전트는 Docker 스택에 연결할 수 없습니다.
- Docker 웹의 nginx 프록시는 `web/nginx/dmw-locations.conf`에 `127.0.0.1:3001`·`3002`가 고정되어 있어, `SERVER_PORT`·`WS_PORT`를 바꿔도 Docker 웹 프록시에는 반영되지 않습니다.
- WOL 브로드캐스트 주소는 기본적으로 /24 대역을 가정합니다. 다른 대역이라면 `WOL_BROADCAST_ADDRESS`를 지정해야 합니다.
- 에이전트 자동 업데이트에는 롤백 기능이 없습니다 (`agent/README.md`).
- 미구현·미검증 항목(다중 사용자, 브라우저 E2E, SSH 실기기 검증 등)은 `IMPLEMENTATION_GAPS.md`에 정리되어 있습니다.

## 관련 문서

- `project.md`: 기능 명세와 계획. 마일스톤 표는 최신 상태가 아닙니다.
- `IMPLEMENTATION_GAPS.md`: 미구현 항목 목록
- `agent/README.md`: 에이전트 상세 사용법과 플랫폼별 수집 방식
