# pi-turbo-extension — Universal Code Mode & Zero-Trust Turbo Extension for Pi Agent (v1.8.0+)

## 1. 목적 및 범위
모든 Pi Agent 프로바이더(Anthropic, OpenAI, Google, Ollama, WebChat 등)에서 동작하는 범용 Extension 패키지를 구현한다.
Pi v1.8.0의 `ExtensionAPI` (`registerTool`, `on("before_agent_start")`, `on("tool_call")`, `on("tool_result")`, `on("session_shutdown")`)를 활용해:
1. **배치 파일 도구 4종 (`glob`, `grep`, `readMany`, `editMany`)**을 1급 도구로 등록 (직접 호출 + Pi 내장 `codemode` 중첩 호출 모두 자동 가속).
2. **고속 격리 REPL (`code_exec`)** 등록: Single-Use Pre-Warmed Standby 워커(32~83ms 실행), 9종 네이티브 capability(`read`, `readMany`, `write`, `edit`, `editMany`, `glob`, `grep`, `bash`, `$`), 상대경로 ESM `import` URL 치환.
3. **Zero-Trust 보안·DLP·진단 훅 (`tool_call`, `tool_result`)**: PathGuard, ShellGuard, DLP 선행 마스킹 + `0o600` 1MB 스풀링(8KB 유효 JSON 보장), `edit`/`editMany` 실패 시 DLP 마스킹 근접 라인 힌트 및 다중 매칭 라인 번호.
4. **동적 속도 지시문 (`before_agent_start`)**: 활성 도구(`glob`/`grep`/`readMany`/`editMany`/`code_exec`/`codemode`)에 맞춰 4줄 이내 간결한 배칭·체이닝 지시문 주입.

## 2. 모듈 아키텍처 (`src/`)
- `src/guards.ts`: PathGuard + ShellGuard
  - **PathGuard**: 워크스페이스 루트 탈출(`..`, 심볼릭링크 탈출, Windows ADS `:`) 차단. 민감 경로(`.env*`, `.ssh`, `.aws`, `.kube`, `.docker`, `credentials`, `.npmrc`, `.pypirc`, `.netrc`, `*.tfstate*`, `*secret*`, `*.pem`, `*.key`) 전면 차단.
  - **ShellGuard**: 위험 명령어(`rm -rf /`, `git push --force`, `curl|sh` 등) 차단. 복합 명령 분할 시 `2>&1`, `1>&2`, `>&2`, `&>` 리다이렉션은 보존하면서 단독 `&` 분할(`/(?<!>)&(?!&|>)/`) 적용. Windows에서 POSIX bash 미탐지 시 `cmd.exe` 폴백 금지(Fail-Closed).
- `src/dlp-spool.ts`: DLP 마스킹 + 안전 스풀링
  - `runDlpRedaction(text)`: Google API Key(`AIza...`), AWS Key(`AKIA...`), PEM Private Key, Bearer/JWT 토큰, GitHub/OpenAI 토큰 등 패턴 마스킹(`[REDACTED:<RULE>:<hash8>]`).
  - `spoolRedactedOutput(...)`: **반드시 DLP 선행 마스킹 후** `os.tmpdir()/pi-turbo-spool/out-<ts>-<rand>.log`에 `mode: 0o600`, 최대 1MB 캡으로 저장, 1시간 경과 파일 best-effort 자동 정리. 원문 시크릿 디스크 기록 절대 금지.
  - `formatCodeExecOutput(...)`: 8KB(`8192` bytes) 초과 시 `stdout`/`stderr`/`result` 전체를 DLP 마스킹 스풀링하고, 다단계 축소로 항상 `Buffer.byteLength <= 8192` 및 `JSON.parse()` 가능한 유효 JSON만 반환.
- `src/batch-tools.ts`: 1급 배치 도구 + 공용 핸들러
  - `glob(pattern, opts?)`: 정적 디렉토리 prefix 추출로 바로 진입(시작 prefix도 PathGuard 사전 차단), `node_modules`/`.git` 및 명시되지 않은 빌드 디렉토리(`dist`/`coverage`/`.next`/`build`/`out`) 기본 스킵, 최대 500건 하드클램핑(`internalMaxOverride`는 내부 3번째 인자로만 분리해 RPC 우회 차단).
  - `grep(pattern, opts?)`: `opts.path`가 디렉토리면 하위 파일 확장, `g`/`y` 플래그 제거로 `lastIndex` 오염 방지, 패턴 길이 200자 상한, 1MB 이하 텍스트 파일만 동시성 8 병렬 검색 + 결정적 정렬(`file`, `line`), 최대 200건 하드클램핑.
  - `readMany(paths, opts?)`: 최대 100건, 동시성 16 제한(EMFILE 방지), 경로별 PathGuard 강제(차단 시 `refusedCalls`에는 `{tool, reason}`만 기록, 원문 경로 미노출).
  - `edit` / `editMany(items)`: 최대 50파일, 정규화 경로 `Set` 중복 차단, 인메모리 Dry-run 사전 검증으로 1건 실패 시 전체 미수정(All-or-Nothing). 미발견 시 유사도 상위 1~2줄(최대 120자 + `runDlpRedaction` 마스킹) `Closest line(s)` 힌트, 다중 매칭 시 1-based `Matched at lines:`(최대 5개) 반환.
- `src/code-exec.ts`: 고속 격리 REPL + Single-Use Warm Standby
  - 9종 capability 바인딩(`globalThis.*` 및 `globalThis.tools.*`), `MAX_CAPABILITY_CALLS = 50`, `MAX_CODE_BYTES = 32768`, `DEFAULT_TIMEOUT_SEC = 60`, `MAX_TIMEOUT_SEC = 120`.
  - `$` 태그드 템플릿: 안전한 POSIX 셸 인자 이스케이프, `.text()`, `.json()`, `.nothrow()` 체이닝, 생성자 `this._p.catch(() => {})`로 UnhandledPromiseRejection 방지, ShellGuard 거부 시 `nothrow`는 `{ stdout: "", stderr, exitCode: 126 }` 반환.
  - **Single-Use Warm Standby**: `os.tmpdir()`에서 스폰(디렉토리 잠금 방지) → `run` 수신 시 워커 내 `process.chdir(workspaceRoot)`. `stdout`/`stderr` 동기 후킹 후 `done` IPC에 원자적 포함 + `setImmediate(() => process.exit(0))`. 호스트는 `done` 수신 즉시 `unref`/정리 후 resolve(정상 완료 시 `killProcessTree` 미호출). per-workspace 1개 / 전체 최대 2개 LRU, 30초 TTL(`timer.unref()`), `readyPromise` 대기 재사용, `disposeWarmWorkers()` export + `session_shutdown`/`process.once("exit")` 정리. `PI_TURBO_WARM=0` 비활성화 토글.
  - Warm 워커 `data:` URI 모듈 실행 전 상대경로 `./...`, `../...` import를 `file://` URL로 치환, 단일 라인 `import x from "y"; return x;` 세미콜론 분리.
- `src/hooks.ts`: Pi Extension 훅
  - `before_agent_start`: `PI_TURBO_PROMPT !== "0"`일 때 `event.systemPromptOptions.sections.pi_turbo_speed`에 4줄 이내 간결 지시문 주입.
  - `tool_call`: `PI_TURBO_GUARD !== "0"`일 때 `read`/`write`/`edit`/`bash` 등 직접·중첩(`parentToolCallId`) 호출에도 PathGuard/ShellGuard 적용.
  - `tool_result`: `PI_TURBO_DLP !== "0"`일 때 8KB 초과 도구 출력에 DLP 선행 마스킹 + 스풀링 적용.
  - `session_shutdown`: `disposeWarmWorkers()` 호출.
- `src/index.ts`: 진입점 (`export default function piTurboExtension(pi: ExtensionAPI)`), 환경변수 토글(`PI_TURBO_BATCH_TOOLS`, `PI_TURBO_CODE_EXEC`, `PI_TURBO_GUARD`, `PI_TURBO_DLP`, `PI_TURBO_PROMPT`, `PI_TURBO_WARM`) 지원.

## 3. 패키징 및 검증 게이트
- `package.json`: ESM(`"type": "module"`), `scripts`: `check` (`tsc --noEmit`), `test` (`vitest run`), `build` (`esbuild src/index.ts --bundle --platform=node --target=node22 --format=esm --outfile=dist/index.js --external:@earendil-works/* --external:@sinclair/typebox --external:typebox`).
- 단위/보안/성능 테스트 (`test/`):
  1. `test/guards.test.ts`: PathGuard(.env, .ssh, .., 심볼릭링크, ADS) + ShellGuard(단독 `&` 차단 vs `2>&1` 허용, 인젝션 차단).
  2. `test/dlp-spool.test.ts`: DLP 마스킹 + `0o600` 1MB 스풀링 + 8KB 초과 시 한글/대용량 result 유효 JSON 100% 보장.
  3. `test/batch-tools.test.ts`: `glob`(정적 prefix, 민감 prefix 차단, dist 스킵/명시 허용, 500 상한 우회 불가), `grep`(디렉토리 확장, `g` 플래그, 40파일 병렬 결정적 정렬), `readMany`(40파일 동시성 16, 혼합 차단), `editMany`(All-or-Nothing 롤백, 중복 경로 차단, DLP 근접 힌트, 다중 매칭 라인).
  4. `test/code-exec.test.ts`: 9종 capability, `$` 이스케이프/`.nothrow()`/`.json()`, Warm 워커 상태 무공유 격리(`__leakTest`), Warm 지연 `<100ms`, 상대경로·단일라인 `import`, `disposeWarmWorkers()` 및 Vitest 즉시 종료.
  5. `test/extension.test.ts`: `registerTool` 5종 등록, `before_agent_start`/`tool_call`/`tool_result`/`session_shutdown` 훅 동작 및 환경변수 토글 검증.
- 완료 조건: `npm run check && npm test && npm run build` 전부 0 errors / PASS.
