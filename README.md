# freefall-agy-gui

**공식 Google Antigravity CLI(`agy`)를 위한 가장 안전한 로컬 듀얼 패널 GUI**

터미널에서 실행되는 공식 `agy` CLI의 **실제 대화형(Interactive) 세션은 단 1픽셀도 건드리지 않으면서**, 로컬에 이미 기록되는 `transcript.jsonl` 로그만 **읽기 전용(Read-Only)** 으로 렌더링해 리치 마크다운·인라인 이미지·폴더별 세션 트리·탐색기 연동·실시간 컨텍스트 미터를 제공하는 로컬 웹 GUI입니다.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshot-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/screenshot-light.png" />
    <img alt="freefall-agy-gui 인터페이스 미리보기 (가상 데모 세션 렌더링)" src="./docs/screenshot-dark.png" width="100%" />
  </picture>
</p>

<details>
<summary>다크 모드 · 라이트 모드 스크린샷 모두 보기 (실제 앱 빌드로 가상 데모 세션을 렌더링한 화면)</summary>

| Dark Mode (OKLCH Neutral) | Light Mode (OKLCH Neutral) |
| :---: | :---: |
| ![Dark Mode](./docs/screenshot-dark.png) | ![Light Mode](./docs/screenshot-light.png) |

</details>

---

## 왜 `freefall-agy-gui`가 현존 `agy` GUI 중 가장 안전한가요?

서드파티 `agy` GUI·래퍼·하네스 중 상당수는 Google OAuth 토큰을 추출해 자체 프록시로 요청을 중계하거나, `-p`(headless) / `--agent` 플래그로 비대화형 자동 호출을 감싸면서 **계정 정지(ToS 위반) 위험**이나 **4x 쿼터 과금**을 유발합니다.

`freefall-agy-gui`는 설계 단계부터 **“터미널 에뮬레이터(Windows Terminal / iTerm2) + 로컬 로그 뷰어”** 라는 가장 보수적이고 안전한 경계만을 지킵니다.

| 비교 항목 | **freefall-agy-gui (본 프로젝트)** | ACP / Headless (`-p`) 래퍼 | OAuth 프록시 / 멀티계정 하네스 |
| :--- | :--- | :--- | :--- |
| **`agy` 실행 방식** | 공식 대화형 `agy` / `agy --resume <id>` 그대로 실행 (Pure ConPTY) | 비대화형 `-p` / `--agent` / ACP 파이프 래핑 | OAuth 토큰 추출 후 내부 API 직접 호출 |
| **OAuth / 쿠키 / 내부 API 접근** | **없음 (0%)** — 자격 증명 파일 일절 미열람 | 일부 설정/세션 조작 가능 | 토큰 탈취·리프레시·계정 로테이션 수행 |
| **프록시 / 중계 서버 / 자동 루프** | **없음** — 사용자 키 입력만 그대로 PTY 전달 | 자동 프롬프트 주입·루프 가능 | 외부/로컬 프록시 중계 |
| **쿼터 배율 영향** | **공식 인터랙티브 1x 그대로 유지** | `--agent` 등 사용 시 추가 소모 가능 | 비정상 트래픽 탐지·차단 위험 |
| **대화·이미지·컨텍스트 표시** | 로컬 `transcript.jsonl` **읽기 전용** 감시 | 자체 파싱 / API 응답 가로채기 | API 응답 가로채기 |
| **로컬 네트워크 보안** | `127.0.0.1` 전용 + `Host`/`Origin`/`Sec-Fetch-Site` CSWSH 차단 | 환경별 상이 | 포트 노출 시 토큰 유출 위험 |

> [!IMPORTANT]
> **면책 및 이용 약관 안내 (Disclaimer)**  
> 본 프로젝트는 Google과 제휴하거나 공식적으로 승인된 소프트웨어가 아닌 **비공식 오픈소스 로컬 터미널 래퍼 & 읽기 전용 로그 뷰어**입니다.  
> 사용자는 반드시 공식 `agy` CLI에 본인 계정으로 직접 로그인해 사용해야 하며, 멀티 계정 로테이션·자동화 봇·할당량 우회 등 Google Antigravity 이용약관(ToS)에 위배되는 용도로 사용하지 마십시오.

---

## 주요 기능

### 1. 폴더별 세션 사이드바 & 멀티 워크스페이스 탭
- **Codex / Claude Code 스타일 세션 트리:** 로컬 `brain/`의 모든 `agy` 세션을 작업 폴더별로 자동 그룹화해 표시하고, 제목·경로로 즉시 검색할 수 있습니다. (서브에이전트 내부 로그는 자동 필터링)
- **멀티 폴더 탭 & 폴더 브라우저:** 상단 `+ 새 폴더` 팝오버에서 최근 작업 폴더를 선택하거나 하위 디렉터리를 탐색해 최대 8개의 독립 터미널 탭을 동시에 띄울 수 있습니다.
- **작업 상태 영구 저장:** 열려 있는 탭 목록, 활성 탭, 최근 폴더, 세션-폴더 매핑, 자동 Resume 설정을 `~/.freefall-agy-gui/workspace-state.json`에 저장해 재실행 시 그대로 복원합니다.

### 2. 자동 `agy --resume` & 원클릭 세션 재개
- 사이드바 하단의 **`시작 시 자동 Resume`** 옵션을 켜두면, 서버를 다시 열 때 각 탭이 마지막으로 작업하던 `agy --resume <conversation-id>` 세션으로 자동 복귀합니다.
- 사이드바에서 세션을 **클릭**하면 대화 내역만 읽기 전용으로 미리 보고, **더블클릭** 또는 **`▶` 버튼**을 누르면 해당 폴더의 터미널에서 공식 `agy --resume <id>`를 즉시 실행합니다.

### 3. 리치 마크다운 뷰어 · 인라인 이미지 · 라이트박스
- **72ch 에디토리얼 캔버스:** 사용자 프롬프트, 접이식 `작업 과정 N단계`(사고 과정 + 도구 호출 내역), 구문 강조 코드 블록, 표, 최종 답변을 깔끔하게 분리해 렌더링합니다.
- **인라인 이미지 & 전용 탭 (`대화` / `이미지` / `아티팩트`):** `agy`가 생성하거나 참조한 로컬 이미지를 대화 본문 인라인과 `이미지` 탭 갤러리에서 바로 확인할 수 있습니다.
- **풀스크린 이미지 라이트박스:** 이미지를 클릭하면 확대/축소, 로컬 경로 복사, 파일 탐색기에서 위치 열기를 한 번에 수행할 수 있습니다.

### 4. 클릭 한 번으로 로컬 파일·폴더 탐색기 열기
- 대화 본문의 `file:///` 또는 로컬 파일 링크를 클릭하면 브라우저 이동 대신 **OS 파일 탐색기에서 해당 파일이 선택된 상태로 바로 엽니다.** (Windows `explorer.exe /select`, macOS `open -R`, Linux `xdg-open`)
- 상단 탭 바의 현재 작업 경로, 사이드바 각 폴더의 폴더 아이콘, 이미지 라이트박스에서도 즉시 탐색기를 열 수 있습니다.

### 5. 터미널 이미지 드래그 앤 드롭 & `Ctrl+C` / `Ctrl+V` 클립보드
- **이미지 첨부:** 터미널 창으로 이미지를 드래그 앤 드롭하거나, 캡처한 이미지를 `Ctrl+V`로 붙여넣기(또는 툴바 `이미지`·`붙여넣기` 버튼 클릭)하면 OS 임시 폴더에 안전하게 저장한 뒤 따옴표로 감싼 파일 경로만 입력합니다. *(자동으로 Enter를 누르지 않으므로 사용자가 확인 후 전송할 수 있습니다.)*
- **텍스트 복사/붙여넣기:** 터미널에서 텍스트를 드래그한 뒤 `Ctrl+C`로 복사(선택 영역이 없으면 기존처럼 `^C` 인터럽트 전송), `Ctrl+V` / `Ctrl+Shift+V`로 텍스트 붙여넣기가 자연스럽게 동작합니다.
- **폰트 확대/축소 & 라이브 미러:** `A-` / `A+` 폰트 조절, Windows ConPTY 네이티브 렌더링(`windowsPty`), 응답 생성 중 `xterm.js` 버퍼를 250ms 간격으로 미리 보여주는 **실시간 스트리밍 프리뷰**를 지원합니다.

### 6. 실시간 컨텍스트 미터(`CTX`) & Apple HIG OKLCH 테마
- 상단 툴바의 **`CTX`** 미터가 현재 대화의 컨텍스트 토큰 사용량과 사용률(%)을 실시간 표시하며, `transcript.jsonl`은 **증분 바이트 오프셋(delta)** 방식으로 읽어 긴 대화에서도 빠르고 가볍습니다.
- **Apple HIG + OKLCH 다크/라이트 모드**를 완벽 지원하며(`?theme=dark` / `?theme=light` URL 파라미터 지원), 상단 세그먼트 컨트롤로 **`뷰어 | 분할 | 터미널`** 레이아웃을 즉시 전환할 수 있습니다.

---

## 빠른 시작 (Quick Start)

### 사전 요구 사항
- **Node.js 20+**
- 공식 **Google Antigravity CLI (`agy`)** 설치 및 로그인 완료 (`agy --version`이 터미널에서 동작해야 합니다)

### 설치 및 실행

```bash
# 1. 저장소 클론
git clone https://github.com/iljung1106/freefall-agy-gui.git
cd freefall-agy-gui

# 2. 의존성 설치 및 전역 실행 명령 등록
npm install
npm link

# 3. 어디서든 한 번에 실행 (미빌드 시 자동 빌드 + 서버 기동 + 브라우저 자동 열기)
agy-gui
```

> `npm link` 없이 저장소 폴더에서 바로 실행하려면 `npm run launch` (또는 수동 빌드 후 `npm run build && npm start`)를 사용할 수 있습니다.

#### 원커맨드 실행 옵션 (`agy-gui` / `freefall-agy-gui`)

```bash
agy-gui                     # 현재 폴더를 기본 워크스페이스로 서버 기동 + 브라우저 열기
agy-gui --app               # 주소창 없는 Chrome/Edge 앱 모드로 열기
agy-gui --cwd ~             # 기본 시작 폴더 지정
agy-gui --port 4174         # 포트 지정
agy-gui --no-open           # 브라우저를 열지 않고 서버만 실행
agy-gui --rebuild           # 강제 재빌드 후 실행
```

이미 `freefall-agy-gui` 서버가 해당 포트에서 실행 중이라면 중복 실행 대신 브라우저만 바로 엽니다.

### 개발 모드 (HMR)

```bash
npm run dev
```

- Vite 프론트엔드 개발 서버: `http://127.0.0.1:5173`
- Express + WebSocket 백엔드: `http://127.0.0.1:4173`

---

## 환경 변수 (선택)

별도 설정 없이 바로 동작하지만, 필요 시 아래 환경 변수로 경로와 포트를 조정할 수 있습니다.

| 변수명 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `PORT` | `4173` | 로컬 HTTP/WebSocket 서버 포트 (`127.0.0.1` 전용 바인딩) |
| `AGY_BRAIN_DIR` | `~/.gemini/antigravity-cli/brain` | `agy` 대화 로그(`transcript.jsonl`) 루트 디렉터리 |
| `AGY_CWD` / `AGY_DEFAULT_CWD` | 현재 실행 디렉터리 (`process.cwd()`) | 새 터미널 탭의 기본 시작 폴더 |
| `AGY_COMMAND` | `agy` | 실행할 공식 Antigravity CLI 명령어 |
| `AGY_AUTO_LAUNCH` | `true` | 새 탭 생성 시 `agy` 자동 실행 여부 (`false`로 설정 시 셸만 실행) |

---

## 아키텍처 & 보안 설계

```text
Browser (React + Vite + xterm.js)
  │  HTTP + WebSocket (127.0.0.1 only · Host/Origin/Sec-Fetch-Site CSWSH Guard)
  ▼
Local Server (Express + ws)
  ├── ptyManager.ts        → @lydell/node-pty ConPTY 셸에서 공식 `agy` / `agy --resume` 실행
  ├── transcriptWatcher.ts → ~/.gemini/antigravity-cli/brain/*/transcript.jsonl 읽기 전용 증분 감시
  ├── stateStore.ts        → ~/.freefall-agy-gui/workspace-state.json 탭/폴더/설정 영구 저장
  └── mediaHandler.ts      → 로컬 이미지(확장자 허용 목록) · brain 아티팩트 서빙 & 임시 이미지 업로드
```

- **CSWSH & DNS Rebinding 방어:** 모든 HTTP/WebSocket 요청에서 `Host`, `Origin`, `Sec-Fetch-Site` 헤더를 엄격히 검증해 `127.0.0.1` / `localhost` 외 외부 웹페이지의 로컬 접근을 `403 Forbidden`으로 차단합니다.
- **명령 인젝션 방지:** `--resume` 대화 ID는 정규식(`^[a-zA-Z0-9_-]{4,128}$`)으로 검증하며, 파일 탐색기 열기(`/api/fs/reveal`)는 `shell: false`로 실행합니다.
- **데이터 프라이버시:** 모든 대화 데이터, 이미지, 상태 파일은 100% 사용자 로컬 PC에만 머무르며 외부 서버로 전송되지 않습니다.

---

## 라이선스

[MIT License](./LICENSE)
