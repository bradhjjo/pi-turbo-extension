# Pi Turbo Extension

Pi Coding Agent 1.8.0과 Node.js 22.19 이상에서 사용할 수 있는 확장이야. 배치 파일 도구와 JavaScript 실행 도구를 Pi에 등록해. 활성 배치 도구는 모델이 직접 호출하거나 Pi의 `codemode`에서 호출할 수 있어.

## 설치와 검증

이 디렉터리에서 실행해.

```sh
npm install
npm run check && npm test && npm run build
pi -e "$PWD/dist/index.js"
```

검증은 5개 Vitest 스위트에서 실행돼. 워커 성능 테스트는 `return 42`를 Warm과 Cold에서 각각 5회 실행하고, 호출부터 결과 수신까지 걸린 시간을 `.tmp/latency.json`에 기록해. Warm 측정은 워커가 준비된 시점 이후에 시작해.

## 도구

| 도구 | 동작 |
| --- | --- |
| `glob` | `pattern`과 선택적인 `path`, `limit`으로 파일을 최대 500개 찾아. `.git`과 `node_modules`는 건너뛰고, 빌드 디렉터리는 패턴이나 검색 경로에 명시하면 포함해. |
| `grep` | `pattern`, `path`, `flags`, `limit`으로 최대 1 MiB 텍스트 파일을 검색해. 최대 200개의 결과를 경로와 줄 번호 순서로 반환해. |
| `readMany` | `paths`의 파일을 최대 100개 읽어. `offset`은 1부터 시작하고 `limit`은 파일별 줄 수야. 거부 내역에는 도구 이름과 사유를 담아. |
| `editMany` | `items`에 담긴 최대 50개 파일의 `oldText`를 `newText`로 바꿔. 변경 전 전체를 검증하고, 각 `oldText`는 해당 파일에서 한 번만 일치해야 해. |
| `code_exec` | `code`를 일회용 QuickJS 워커에서 실행해. `timeoutSec` 기본값은 60초, 최대값은 120초야. 코드와 capability 호출은 각각 32 KiB, 50회로 제한해. |

`code_exec`에서는 `read`, `readMany`, `write`, `edit`, `editMany`, `glob`, `grep`, `bash`, `$`를 전역과 `tools`에서 모두 쓸 수 있어. `read`와 `readMany`는 파일당 최대 1 MiB의 UTF-8 텍스트를 읽어. `edit(path, oldText, newText)`는 한 파일의 정확한 일치를 요구해.

```js
const files = await glob("src/**/*.ts");
const batch = await readMany(files.slice(0, 20), { limit: 10 });
console.log("읽은 파일 수", batch.files.length);
const info = await $`printf '%s' '{"ok":true}'`.json();
return { files, info };
```

QuickJS WASM으로 실행을 격리해. `node:*` 모듈과 `process`, `Buffer`, `fetch`는 사용할 수 없어. 외부 작업에는 위 9개 capability만 쓸 수 있어. 정적 import와 문자열 리터럴을 사용하는 동적 import는 워크스페이스 상대경로 ESM 파일을 지원해. 템플릿 변수는 따옴표 밖에 넣으면 `$`가 POSIX 인자로 이스케이프해. `.text()`는 표준 출력, `.json()`은 파싱된 표준 출력, `.nothrow()`는 종료 코드가 포함된 객체를 반환해.

## 가드와 출력

- 파일 경로는 워크스페이스와 실제 심볼릭 링크 대상을 기준으로 검사해. 경로 탈출, 민감 경로, Windows 대체 데이터 스트림을 차단해.
- 셸은 `echo`, `printf`, `cat`, `ls`, `grep`, `head`, `tail`, `wc`, `sort`, `uniq`, `cut`, `tr`, `pwd`, `true`, `false`의 제한된 옵션을 허용해. 셸 확장, 명령 치환, 백그라운드 실행은 거부해. Windows에서는 POSIX Bash가 필요해.
- Pi 도구 훅은 인자와 결과에 가드를 적용해. JavaScript는 별도 QuickJS 워커에서 실행하고 파일과 셸에 capability를 통해 접근해. 워크스페이스는 같은 사용자 권한의 프로세스와 공유해.
- 출력은 토큰과 개인 키 패턴을 마스킹해. 8 KiB를 넘으면 유효한 JSON 미리보기와 스풀 경로를 반환해. 스풀은 OS 임시 디렉터리의 `pi-turbo-spool/`에 최대 1 MiB, 권한 `0600`으로 저장해. 새 스풀을 만들 때 한 시간이 지난 파일도 정리해.
- 준비 워커는 워크스페이스당 한 개, 프로세스당 최대 두 개야. 대기 시간이 30초를 넘거나 세션이 종료되면 정리해.

## 환경변수

기본값은 모두 활성화야. 해당 값을 `0`으로 설정하면 각 기능을 끌 수 있어.

| 변수 | 기능 |
| --- | --- |
| `PI_TURBO_BATCH_TOOLS` | 배치 도구 등록 |
| `PI_TURBO_CODE_EXEC` | `code_exec` 등록 |
| `PI_TURBO_GUARD` | Pi의 `tool_call` 가드 |
| `PI_TURBO_DLP` | Pi의 `tool_result` 자동 마스킹과 스풀 |
| `PI_TURBO_PROMPT` | 활성 도구에 맞춘 시스템 프롬프트 지침 |
| `PI_TURBO_WARM` | 준비 워커 재사용 |

배치 도구와 `code_exec`에는 자체 경로 검사가 적용돼. `code_exec` 응답에는 자체 DLP와 8 KiB 제한이 적용돼.
