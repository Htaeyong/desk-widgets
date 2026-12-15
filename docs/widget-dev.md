# 위젯 만들기

Desk Widgets 위젯은 **엔진과 따로 설치하는 패키지**입니다. 설치된 엔진(Electron) 하나가 모든 위젯을 불러와 실행하므로, 위젯 하나를 추가해도 메모리가 약 25MB만 늘어납니다(별도 Electron 앱이면 약 115MB).

가장 작은 예제는 시계 위젯([`widgets/clock`](../widgets/clock))이고(엔진 테마 호스트·알림 카드도 사용), 테마·추가 창·알림까지 쓰는 예제는 두레이 위젯([`widgets/dooray`](../widgets/dooray))입니다. 네트워크에서 데이터를 주기적으로 받고(자리 비움 중 멈춤, 캐시) 설정 창에서 목록을 편집하는 예제는 캘린더 위젯([`widgets/calendar`](../widgets/calendar))입니다. 위젯 자체 창 여러 개·파일 끌어다 놓기·문서 폴더 저장 예제는 스티키 노트 위젯([`widgets/memo`](../widgets/memo))입니다.

프로그램을 실행하는 위젯의 예제는 AI Widgets 위젯([`widgets/ai-chat`](../widgets/ai-chat))입니다: 셸 없는 자식 프로세스와 트리 종료, 허용 목록 환경, 자체 MCP 서버, 숨긴 창으로 페이지를 시험하는 방법(`test/page.test.js`).

## 1. 폴더 구조

```
my-widget/
  widget.json          위젯 정보 (아래)
  index.js             module.exports = { create(ctx) { ... } }
  settings/            (선택) 위젯 설정 창에 들어갈 화면: panel.html, panel.js
  renderer/ preload/   (선택) 위젯 창 화면
  package.json         (선택) npm run build 스크립트
```

설치하면 `C:\Program Files\chilgong88\widgets\<id>\`에 이 폴더가 그대로 복사됩니다(관리자만 쓸 수 있는 곳). 위젯 코드는 엔진의 메인 프로세스에서 앱과 같은 권한으로 실행되므로, 신뢰하는 위젯만 설치해야 합니다.

## 2. widget.json

```json
{
  "id": "clock",
  "name": "시계",
  "description": "바탕화면 시계",
  "version": "1.0.0",
  "engineApi": "1.0",
  "main": "index.js",
  "settings": { "html": "settings/panel.html", "script": "settings/panel.js" },
  "package": { "productName": "ClockWidget", "exclude": ["package.json", "test"] }
}
```

| 필드 | 필수 | 설명 |
|---|---|---|
| `id` | O | 소문자·숫자·`-`. 폴더 이름과 같아야 함. 설정 폴더 이름(`widgets\<id>`)으로도 쓰임 |
| `name` | O | 위젯 관리 창·설정 창 제목에 표시 |
| `engineApi` | O | 이 위젯이 쓰는 엔진 API 버전 (아래 4장). 없거나 맞지 않으면 실행되지 않고 위젯 관리 창에 이유가 표시됨 |
| `version`, `description` | | 위젯 관리 창에 표시 |
| `main` | | 기본 `index.js` |
| `settings` | | 위젯 설정 창 화면 (아래 5장). 없으면 설정 버튼이 없음 |
| `order` | | 위젯 관리 창 표시 순서 (작을수록 위) |
| `themes` | | (1.3) 테마 패키지를 쓰는 위젯: `{ "contract": "clock", "contractVersions": [1], "default": "dark-glass" }`. `ctx.useThemes` 옵션의 기본값 (4장 "위젯별 테마 호스트") |
| `defaultEnabled` | | `false`면 처음 발견됐을 때 꺼진 상태. 기본은 켜짐(설치하면 바로 사용) |
| `taskbar` | | (#149, 엔진 1.1.7부터) `true`면 사용자가 위젯 관리 창에서 정하기 전까지 이 위젯의 창이 작업표시줄에 나옴. 기본은 `false`. 예전 엔진은 무시함 |
| `icon` | | (#149) 위젯 폴더 안의 PNG 파일(예: `"icon.png"`, 256×256 권장). 위젯 창과 작업표시줄 단추의 아이콘. 없으면 엔진 아이콘 |
| `integrationCapabilities` | | (1.6) 다른 위젯이 상태로 확인하는 연동 역량 이름 목록, 예: `["notes-receive-external", "notes-calendar-share"]` (4장 "위젯 간 연동") |
| `frozen` | | (#111) 새 버전을 더 내지 않는 위젯: `{ "since": "1.1.0", "successor": "<후속 위젯 id>" }`. `since`는 `version`과 같아야 함. 릴리스 도구·CI 제품 목록이 건너뛰고, 다운로드 페이지·위젯 관리 창이 후속 위젯을 안내(`products.json`에는 `merged`로 실림, #117) (정책 "동결 위젯") |
| `package` | 빌드용 | `productName`(영문·숫자, 제어판 이름 `Desk Widgets-<productName>`과 설치 파일 이름에 사용), `exclude`(패키지에서 뺄 최상위 파일·폴더), `installerHooks`(설치 프로그램에 추가할 NSIS 매크로 파일). 설치되는 widget.json에서는 빠짐 |

## 3. index.js

```js
function create(ctx) {
  // 가볍게: 창이나 타이머를 여기서 만들지 않음 (꺼 둔 위젯도 create는 실행됨)
  const store = ctx.createStore({ file: require('path').join(ctx.dataDir, 'settings.json'), defaults: { showSeconds: false } });
  let win = null;
  return {
    start() {          // 켜질 때: 창 열기, IPC 등록, 작업 시작
      ctx.handle('clock:get', (event) => store.load());
      win = ctx.createWidgetWindow({ html: ..., preload: ..., size: { width: 220, height: 96 },
                                     getBounds: () => store.load().windowBounds,
                                     saveBounds: (b) => store.save({ windowBounds: b }) });
    },
    stop() {},         // 꺼질 때 (ctx.handle·ctx.onStop·ctx로 만든 창은 엔진이 정리)
    focus: () => { win?.focus(); return Boolean(win); },
    desktopWindows: () => (win ? [win] : []),     // Win+D에도 바탕화면에 남길 창
    setPaused: (reason) => {},                    // 잠금·절전·자리 비움이면 'locked'/'suspended'/'idle', 돌아오면 null
    needsSetup: () => false,                      // true면 켜지자마자 설정 창이 열림 (예: 토큰 없음)
    confirmQuit: () => true,                      // (선택, #129) 사용자가 앱을 끌 때 바로 답함. false면 종료 취소, 비동기로 묻고 나중에 ctx.quit(). 엔진이 설치 프로그램을 위해 끌 때와 Windows 종료 때는 안 불림
    settings: { get: () => store.load(), save: (values) => { store.save(values); return { ok: true }; }, handlers: {} },
  };
}
module.exports = { create };
```

**위젯 화면(HTML)도 자기 폴더의 파일만 불러옵니다.** `<link href>`, `<script src>`, `<img src>`가 엔진 파일이나 위젯 밖을 가리키면 설치된 위젯에서는 비어 보입니다(필요한 스타일은 위젯 안에 함께 둠). 테스트 `engine/test/widget-assets.test.js`가 확인합니다.

**위젯 코드는 엔진 파일을 `require`하지 않습니다.** 엔진과 다른 폴더에 설치되므로 필요한 기능은 모두 `ctx`로 받습니다. Node 기본 모듈과 `electron`은 쓸 수 있고, 다른 npm 패키지가 필요하면 위젯 폴더에 함께 넣습니다.

## 4. ctx API (엔진 API 1.12)

| 항목 | 설명 |
|---|---|
| `id`, `manifest`, `dir`, `dataDir` | 위젯 id, widget.json 내용, 설치 폴더, 설정·데이터 폴더(`%APPDATA%\chilgong88\desk-widgets\widgets\<id>`) |
| `engineApi` | 엔진의 API 버전 |
| `flags.mockData`, `flags.devtools` | `--mock-data`, `--devtools`로 실행했는지 |
| `app.version`, `app.isPackaged`, `app.locale()` | 엔진 버전 등 |
| `createStore({ file, defaults, sanitize?, upgrade?, seed?, secret? })` | JSON 설정 파일. `secret: { field, enc, plain }`이면 그 값은 Windows 암호화(DPAPI)로만 저장: 암호화를 쓸 수 없으면 새 값의 `save()`가 `code: 'secret-unavailable'` 오류를 던지고 아무것도 쓰지 않음(평문 저장 없음, `plain`은 예전 파일을 읽을 때만 씀). `secretAvailable()`로 미리 확인 가능. 1.8: `sync` 선언(아래 "동기화와 엔진 저장소"), `secret`과 함께 쓸 수 없음 |
| `files.open({ name, dir, include, idOf, beforeSync?, onRemoteChange?, maxFileBytes? })` | 1.8: 노트 같은 파일 폴더(파일 저장소). `dir()`은 이 PC의 로컬 폴더. 돌려받은 객체의 `dir()`·`list()`·`read(rel)`·`write(rel, data)`·`remove(rel)`·`changed()`·`onChange(fn)`. 엔진이 폴더를 감시하고 동기화 |
| `secrets.open(name = 'secrets')` | 1.8: 비밀 저장소. id → DPAPI 암호문(`<dataDir>\<name>.json`), `get`·`set`·`has`·`delete`·`prune`·`available`. 동기화되지 않음 |
| `system.createSampler({ intervalMs, historyMs })` | 1.5부터 Windows PC 측정 서비스. `read()`로 CPU·메모리·디스크·네트워크·GPU·배터리·가동 시간을 읽고, `reset()`으로 CPU 기준과 기록을 비우며, 위젯 중지 시 `close()`로 PDH 카운터를 해제. 지원하지 않는 값은 `null` ([시스템 모니터 규격](THEME_SPEC-system-monitor.md)) |
| `system.isWindowCovered(window)` | 1.5부터 Windows에서 위젯 창이 불투명한 다른 창들에 완전히 가려졌는지 확인. 판정할 수 없는 경우 측정을 계속하도록 `false`를 반환 |
| `handle(channel, fn)` | `ipcMain.handle`. 위젯이 꺼지면 엔진이 제거 |
| `onStop(fn)` | 위젯이 꺼질 때 실행할 정리. #109부터 돌려받은 함수를 부르면 그 정리를 취소(먼저 닫힌 창의 정리를 뺄 때) |
| `createWidgetWindow({ html, preload, size, getBounds, saveBounds, transparent? })` | 테두리 없는 바탕화면 위젯 창 (위치 저장, Win+D 고정 대상). 꺼지면 닫힘. 작업표시줄 단추는 엔진이 위젯 관리 창 설정(#149)대로 붙이고 뗌. 단추에는 창 제목(`document.title`)이 나오므로 창마다 알아볼 수 있는 제목을 둠 |
| `taskbar.shows()`, `taskbar.onChange(fn)` | (1.12, #149) 이 위젯의 창에 작업표시줄 단추가 있는지(위젯 관리 창 설정), 바뀌면 `fn(켜짐 여부)`. `onChange`는 해제 함수를 돌려주고 위젯이 꺼지면 저절로 해제됨. 창을 최소화하는 단추는 단추가 있을 때만 보이게 함(없으면 최소화한 창을 다시 찾을 곳이 없음). 예전 엔진에는 없으니 `ctx.taskbar?.shows?.()` |
| `createSharedWidgetWindow(같은 인자)` | #109부터. 같은 창을 **이 위젯의 공유 렌더러 프로세스**에 열고 창을 돌려주는 Promise(창이 조금 뒤에 생김). 한 위젯이 같은 페이지 창을 여러 개 띄울 때(스티키 노트) 창당 약 16 MB 대신 약 2 MB. 그 프로세스가 죽으면 모든 공유 창의 `webContents`에 `render-process-gone`이 오고 화면이 비므로, 위젯이 창을 닫고 다시 열어야 함. 없는 엔진도 있으니 `typeof ctx.createSharedWidgetWindow === 'function'`으로 확인하고 없으면 `createWidgetWindow`. 엔진 API 값은 아직 올리지 않음 |
| `openAppWindow({ html, preload, query?, title, width, height, minWidth?, minHeight? })` | 일반 앱 창 (예: 두레이 분류 관리). 꺼지면 닫힘 |
| `popupMenu(win, items?)` | 오른쪽 클릭 메뉴: 위젯 항목 + 설정 / 위젯 관리 / 이 위젯 끄기 / 종료. 항목에는 `type: 'checkbox'`·`radio`·`submenu`도 쓸 수 있음(시계의 항상 위·테마). 끌기 영역에서는 한 번 클릭에 `system-context-menu`와 DOM `contextmenu`가 둘 다 올 수 있어, 두 번 열리면 메뉴가 바로 닫히니 한 번만 열도록 걸러야 함 |
| `useThemes({ store, builtinDir, userDir, api })` | 테마로 모양을 바꾸는 위젯, 두레이 방식(`window.dooray`, [두레이 테마 규격](THEME_SPEC-dooray.md)). 이 방식은 한 위젯만. 자기 테마 규격을 가진 위젯은 아래 "위젯별 테마 호스트"(1.3). 1.3부터 테마별 **배경 불투명도**: `store`에 `themeOpacity: { 테마 id: 0~100 }`을 두면 엔진이 테마에 적용, `settingsHandlers().liveOpacity(themeId, 값 또는 null)`(저장 전 미리 보기), 저장 뒤 `host.applyBackground()` |
| `notify(events, { openUrl?, showWidget?, menu?, onAction?, onClose? })` | 알림 카드. `onClose(event)`는 1.11부터(#130): 일반 카드가 사라질 때 한 번. 어느 위젯이든 쓰는 **일반 카드**(`type: 'card'`, 1.2부터)는 아래 "일반 알림 카드", 그 밖의 이벤트는 두레이 업무 카드 모양. `menu`는 1.1부터(두레이 업무 카드), **1.4부터 일반 카드에도**, 아래 "카드 메뉴" |
| `openSettings()`, `openManager()`, `disable()`, `quit()` | 이 위젯 설정 창, 위젯 관리 창, 이 위젯 끄기, 앱 종료 |
| `beforeFocus(win)` | 위젯 창을 앞으로 가져오기 전에 호출 (Win+D 고정 해제) |
| `setTrayItems([{ id, label, click }], { settings })` | 1.9(#118): 트레이 아이콘 오른쪽 클릭 메뉴에 이 위젯의 항목을 넣음(아래 "트레이 메뉴 항목"). 없는 엔진도 있으니 `ctx.setTrayItems?.(...)` |
| `mcp.registerTools([{ name, title, description, inputSchema, write?, idempotent?, run }])` | 1.10(#120): 사용자의 AI 도우미 앱(MCP)에 이 위젯의 도구를 내보냄(아래 "MCP 도구"). 없는 엔진도 있으니 `ctx.mcp?.registerTools(...)` |
| `sendToSettings(name, payload)` | 열린 설정 창에 이벤트 보내기 |
| `confirm(win, options)`, `openExternal(url)` | 확인 대화상자, 브라우저로 열기 |
| `integrations` | 1.6부터 위젯 간 연동(아래 "위젯 간 연동"). 없는 엔진도 있으니 `ctx.integrations?.expose`처럼 확인 |

### 카드 메뉴 (엔진 API 1.1, 일반 카드는 1.4)

1.4(#71)부터 **일반 카드**(`type: 'card'`)에도 같은 메뉴가 붙습니다(예: 메일 위젯의 새 메일 카드 "분류"). 이때 `appliesTo`·`items`·`toggle`·`create.run`이 받는 `event`는 엔진이 정리한 카드(`{ type: 'card', title, body, icon, actions, sticky, sound, tag }`)이므로, 위젯은 **`tag`로 어느 카드인지** 알아봅니다(카드에 위젯만의 필드를 넣어도 엔진이 지움). 요약 카드에는 붙지 않고, 대기 중(#42)인 카드는 메뉴를 열 수 없으며, 확인할 때까지 남는(sticky) 카드는 메뉴를 닫아도 자동으로 닫히지 않습니다. 메뉴를 쓰는 일반 카드 위젯이 1.3 이하 엔진에서도 돌아야 하면 `"engineApi": "1.3"`으로 두면 됩니다(그 엔진에서는 메뉴가 그냥 안 보임). 두레이 업무 카드는 1.1 그대로입니다.

위젯이 알림 카드에 체크 목록 메뉴를 붙일 수 있습니다(예: 두레이의 "분류"). 위젯은 내용만 정하고, 엔진이 버튼·목록·입력 칸을 그리고 클릭을 위젯으로 돌려줍니다.

```js
ctx.notify(events, {
  openUrl, showWidget,
  menu: {
    label: '분류',                                   // 카드 버튼 이름
    appliesTo: (event) => Boolean(event.task?.id),   // 이 카드에 메뉴를 붙일지 (선택)
    items: (event) => [{ id, label, color, checked }],  // 목록 (color는 #rgb/#rrggbb, 선택)
    toggle: (event, id, checked) => items,           // 항목을 눌렀을 때 → 바뀐 목록
    create: { placeholder: '새 분류 이름', run: (event, text) => items },  // 새로 만들기 칸 (선택)
  },
});
```

- 버튼에는 체크된 항목(첫 항목 색·이름 + 나머지 개수)이 표시됩니다.
- 함수에서 오류를 던지면 그 메시지가 카드에 표시됩니다(예: "같은 이름의 분류가 이미 있습니다.").
- 메뉴가 열리면 카드가 위로 커지고(최대 260px) 입력을 위해 그 카드만 포커스를 받으며, 열려 있는 동안 그 카드의 자동 닫기 타이머만 멈춥니다. Esc나 카드 밖 클릭으로 닫힙니다. 메뉴가 없는 카드는 예전처럼 포커스를 받지 않습니다.
- 메뉴를 쓰는 위젯은 `"engineApi": "1.1"`이 필요합니다(1.0 엔진에서는 "호환 안 됨"으로 표시).

### 위젯별 테마 호스트 (엔진 API 1.3, #57)

두레이처럼 화면을 **격리된 테마 패키지**로 바꾸고 다른 사람이 테마를 만들 수 있게 하려면 `ctx.useThemes`에 `methods`를 줍니다. 위젯마다 테마 목록·주소(`widget-theme://<themeId>.<widgetId>/`)·세션(`widget-theme-<widgetId>`)이 따로 생기고, 테마는 `window.widget`만 받습니다. 테마 쪽 규칙은 [테마 규격](THEME_SPEC.md), 실제 사용 예는 시계([`widgets/clock/index.js`](../widgets/clock/index.js), [시계 테마 규격](THEME_SPEC-clock.md))와 캘린더([`widgets/calendar/index.js`](../widgets/calendar/index.js), [캘린더 테마 규격](THEME_SPEC-calendar.md)). 설계: [theme-host-design.md](theme-host-design.md).

**엔진 API 1.3 요약 (위젯 작성자용)**

| 옵션 | 뜻 |
|---|---|
| `store` | 위젯 설정 저장소. 호스트가 `themeId`, `alwaysOnTop`, `themeBounds`(창 위치·크기), `themeFrames`(추가 창), `themeOpacity`(배경 불투명도)를 읽고 씀 |
| `builtinDir` / `userDir` | 내장 테마(`<위젯 폴더>\themes`) / 받은 테마(`<dataDir>\themes`) |
| `kitDir` | (선택) 모든 테마가 불러올 수 있는 공용 파일 폴더(테마 → `extends` 기반 → kit 순으로 찾음). 메인과 테마가 같은 계산 코드를 쓰게 할 때(시계 `kit/timer-model.js`, 캘린더 `kit/model.js`) |
| `defaultTheme` | 기본 테마 id. 목록 맨 위, 고른 테마를 쓸 수 없을 때 대신 |
| `contractVersions` | 지원하는 테마 규격 버전(theme.json `contractVersion`). 보통 `[1]` |
| `frames` | 창 종류와 기본 크기 `{ main: { width, height, minWidth, minHeight, variants? } }`. 첫 번째가 주 창 |
| `variant()` | (선택) 지금 창 크기 변형 이름(시계: 스톱워치·타이머를 켜면 `'tools'` → `main+tools` 크기) |
| `methods` | 테마가 부를 수 있는 호출. `{ run(entry, ...args), preview: 'allow' \| 'noop' \| 'deny', gesture?: true }` 또는 함수 |
| `events` | 테마에 보낼 수 있는 이벤트 이름 |
| `menuItems(entry)` | (선택) 테마 창 오른쪽 클릭 메뉴의 위젯 항목 |

- **읽기는 `allow`, 버튼 누르기는 `noop`, 저장되는 변경은 `deny`**(미리보기 규칙), 서버나 사용자 데이터를 바꾸는 호출은 `gesture: true`가 기본 선택입니다(캘린더 쓰기).
- 테마가 넘기는 값은 메인에서 다시 검사하고, URL·경로처럼 그대로 쓰일 값을 받지 말고 id를 받으세요(캘린더 `events.openLink`).
- 비밀 값·계정은 테마에 보내지 마세요. 설정 창(위젯 설정 화면)에서만 다룹니다.
- 설정 화면의 테마 칸은 엔진 공용 칸(5장 "공용 테마 칸")을 씁니다.

```js
const host = ctx.useThemes({
  store,                                  // themeId, alwaysOnTop, themeBounds, themeFrames, themeOpacity(#55)를 저장
  builtinDir: path.join(ctx.dir, 'themes'),
  userDir: path.join(ctx.dataDir, 'themes'),
  kitDir: path.join(ctx.dir, 'kit'),      // (선택) 모든 테마가 불러올 수 있는 공용 파일
  defaultTheme: 'dark-glass',
  contractVersions: [1],                  // 지원하는 테마 규격 버전 (theme.json contractVersion)
  frames: { main: { width: 220, height: 96, minWidth: 140, minHeight: 64, variants: { tools: { width: 260, height: 200 } } } },
  variant: () => (store.load().tools ? 'tools' : null),   // (선택) 창 크기 변형
  methods: {
    getState: { run: (entry) => state(), preview: 'allow' },
    'timer.start': { run: (entry) => startTimer(), preview: 'noop' },
    'events.remove': { run: (entry, req) => remove(req), gesture: true },  // 클릭·키 입력 직후에만
  },
  events: ['settings', 'timers'],
  menuItems: (entry) => [{ label: '항상 위에 표시', type: 'checkbox', checked, click }],
});
host.emit('timers', timersView());        // 선언한 이벤트만 테마로 감
```

| 호스트 | 설명 |
|---|---|
| `open()` / `close()` / `focus()` / `desktopWindows()` | 두레이 방식과 같음 (`start`·`stop`·`focus`·`desktopWindows`에서 그대로 부름) |
| `emit(name, payload)` | `events`에 있는 이름만 모든 테마 창·미리보기에 보냄 |
| `reload()`, `applyTheme(id)` | 테마 창 다시 만들기, 테마 바꾸기 |
| `applyVariant()` | `variant()` 값이 바뀐 뒤: 지금 크기를 이전 키에 저장하고 새 키의 크기로 (가운데 기준) |
| `setPinned(on)` | 항상 위 (`alwaysOnTop` 저장) |
| `openFrame(frame, instanceId?)` | `frames`의 다른 창 열기 (기억했다가 다시 켤 때 함께 열림) |
| `applyBackground()`, `settingsHandlers()` | 배경 불투명도(#55), 설정 창용 호출(`themes`·`previewTheme`·`openThemeFolder`·`liveOpacity`) |

- `methods`의 함수는 첫 인자로 부른 창 `{ frame, instanceId, preview, theme }`를 받습니다. 선언하지 않은 이름, 64KB가 넘는 인자는 엔진이 `{ ok: false, message }`로 거절하고, 함수가 던진 오류도 `{ ok: false, message }`가 됩니다.
- `preview`: 미리보기에서 부를 때 `'deny'`(기본, 거절) / `'noop'`(아무것도 안 하고 `null`) / `'allow'`(실행, 읽기 함수).
- 테마의 theme.json에는 `"widget": "<위젯 id>"`가 필요합니다(없으면 두레이 테마로 봄). 창 크기는 `window.main`, 변형은 `window["main+tools"]`, 그리기 범위는 `features`.
- `widget.json`의 `"themes": { "contract", "contractVersions", "default" }`는 이 옵션들의 기본값입니다.
- 테마 창 오른쪽 클릭(끌기 영역)과 `window.widget.window.openMenu()`는 `menuItems` + 엔진 항목 메뉴를 띄웁니다(한 번 클릭에 두 번 열리지 않게 엔진이 거름).
- 창 위치·크기 저장 키: `main`, `main+tools`, `<레이아웃>/main` … (기본 테마와 그 색 테마는 같은 키).

테마 쪽 `window.widget`:

| 이름 | 설명 |
|---|---|
| `getContext()` | `{ widget: { id, name }, contract: { name, version }, frame, instanceId, preview, theme: { id, name, version }, background, locale }` |
| `api.<이름>(...)` / `call(name, ...)` | 위젯이 선언한 호출 (Promise) |
| `on(event, callback)` | 선언된 이벤트 구독, 해제 함수 반환 |
| `onBackground(callback)` | 배경 불투명도 변경(#55). CSS 변수 `--theme-bg-alpha`는 항상 들어감 |
| `openSettings()` | 위젯 설정 창 |
| `window.close()` / `togglePin()` / `getState()` / `setSize(w, h)` / `openMenu()` | 주 창 닫기 = 위젯 끄기, 미리보기에서는 미리보기에 적용 |
| `window.minimize()` / `onTaskbarChange(cb)` | (엔진 1.1.7부터, #149) 작업표시줄로 내리기와 작업표시줄 표시 설정 변경 알림. `getState()`의 `taskbar`가 `true`일 때만 내리기 단추를 보이게 함(없으면 내린 창을 되찾을 곳이 없음). 캘린더·메일·시스템 모니터는 위젯 `kit/minimize.js`(머리줄의 `[data-widget-minimize]` 단추를 연결)를 씀 |

### 일반 알림 카드 (엔진 API 1.2)

어느 위젯이든 보낼 수 있는 알림 카드입니다(예: 시계 타이머 종료). 카드에는 **보낸 위젯 이름**(widget.json의 `name`)이 표시되어 사용자가 어디서 온 알림인지 압니다.

```js
ctx.notify(
  [
    {
      type: 'card',                 // 일반 카드
      title: '타이머 종료',            // 필수 (최대 120자, 두 줄까지 보임)
      body: '25분 타이머가 끝났습니다.', // 선택 (최대 300자, 한 줄 + 마우스를 올리면 전체)
      icon: 'alarm',                // 선택: 아래 아이콘 이름, 이모지 하나, 또는 이미지 data URL
      actions: [{ id: 'snooze', label: '5분 뒤 다시' }],  // 선택: 버튼 최대 3개 (이름 최대 20자)
      sticky: true,                 // 선택: 확인할 때까지 남음 (엔진의 유지 시간 설정과 상관없이)
      sound: true,                  // 선택: 처음 화면에 뜰 때 짧은 알림음 한 번
      tag: 'timer',                 // 선택: 같은 위젯이 같은 tag로 다시 보내면 이전 카드를 바꿈
    },
  ],
  {
    onAction: (event, actionId) => {
      if (actionId === 'snooze') startTimer(5 * 60);
      // return { keepOpen: true }; 이면 카드를 닫지 않음
    },
    // 엔진 API 1.11(#130): 카드가 어떻게든 사라지면 한 번(버튼, 확인, X, 모두 확인, 자동 닫힘, 같은 tag의 새 카드).
    // 앱 종료 때는 오지 않음. 없는 엔진도 있으니 이것에만 기대지 말 것(시계: 소리 멈추기).
    onClose: (event) => stopSound(event.tag),
  }
);
```

| 필드 | 동작 |
|---|---|
| `title` | 없거나 비어 있으면 그 카드는 표시하지 않음 |
| `icon` | 이름: `bell` `alarm` `timer` `clock` `info` `warning` `error` `check` `calendar` `mail` `star`. 이모지(글자·숫자·`/`·`:` 없는 16자 이하)도 됨. 이미지는 `data:image/(png\|jpeg\|gif\|webp\|svg+xml);base64,...` 형식, **64KB 이하**만. 파일 경로·URL은 받지 않음(카드 화면은 엔진 것이라 위젯 파일을 불러오지 않음, #40). 위젯 폴더의 아이콘은 직접 읽어 data URL로: `'data:image/png;base64,' + fs.readFileSync(path.join(ctx.dir, 'icon.png')).toString('base64')` |
| `actions` | 카드 아래쪽 버튼(첫 번째가 강조). 누르면 `onAction(event, actionId)`가 불리고 카드가 닫힘. `{ keepOpen: true }`를 돌려주면 남고, 오류를 던지면 남은 채 메시지가 표시됨. **확인** 버튼은 항상 있음. `onAction`이 없으면 버튼은 닫기만 함. 위젯이 꺼지거나 다시 불러와진 뒤 누른 버튼은 위젯에 전달되지 않음 |
| `sticky` | `true`일 때만(다른 값은 무시) 자동 닫기 없이 남음. 없으면 엔진 설정(유지 시간)을 따름 |
| `sound` | `true`일 때만. 엔진이 만든 짧은 소리(파일·URL 없음)를 **처음 화면에 뜰 때 한 번**. 사용자가 자리 비움(잠금·절전·입력 없음)이면 돌아왔을 때 그 카드가 보이고 있으면 울림 |
| `tag` | 같은 위젯·같은 tag의 카드(화면에 있든 대기 중이든)를 닫고 새 카드를 띄움. 다른 위젯의 카드에는 영향 없음 |

- 일반 카드도 쌓기·최대 개수·대기·모두 확인 규칙(#42)을 똑같이 따릅니다. 많이 보내도 두레이처럼 "업무 변경 N건" 요약 카드로 묶이지 않습니다.
- 일반 카드에는 **열기** 버튼이 없습니다. 카드 메뉴는 1.3까지는 두레이 이벤트 카드에만, **1.4부터 일반 카드에도** 붙습니다(위 "카드 메뉴").
- 일반 카드를 쓰는 위젯은 `"engineApi": "1.2"`가 필요합니다(1.0·1.1 위젯은 그대로 동작).
- 위젯 없이 모양을 보려면 `--sample-card`로 실행합니다(아래 6장).

### 위젯 간 연동 (엔진 API 1.6, #94 / 1.7, #111)

위젯은 서로의 파일을 읽거나 모듈을 `require`하지 않습니다. 엔진이 **허용 표**(`engine/main/widgets.js`의 `INTEGRATION_CALLS`·`INTEGRATION_EVENTS`·`INTEGRATION_IMPORTS`)에 적힌 방향·메서드만 중개합니다. 표에 없는 호출은 `{ ok: false, code: 'route-denied' }`이고, 전달 값은 JSON 복사(2 MB까지), 응답은 10초 안에 와야 합니다.

| `ctx.integrations.` | 설명 |
|---|---|
| `expose(method, handler)` | 받는 쪽: 허용 표에 이 위젯이 받을 수 있는 메서드만 등록됨. `handler(input, { sourceId })` → `{ ok, result? , message? }` |
| `call(targetId, method, input)` | 부르는 쪽. 상대가 꺼져 있으면 `target-unavailable`, 메서드가 없으면 `method-unavailable` |
| `publish(event, payload)` / `onEvent(sourceId, event, fn)` | 변경 알림(예: `notes.changed` → 캘린더가 스냅샷을 다시 읽음) |
| `setEnabled(peerId, on)` / `status(peerId)` / `onStatus(peerId, fn)` | 사용자의 연동 설정(양쪽이 모두 켜야 동작), 상대의 설치·실행·역량·`peerEnabled` |
| `importLegacy(widgetId)` | 1.7: 허용 표(`INTEGRATION_IMPORTS`)에 적힌 위젯만, 할 일 목록의 데이터를 받는 쪽. 엔진이 상대의 `settings.json`을 **읽기 전용**으로 읽어 정리한 사본을 돌려줌(사용자가 누를 때만) |

1.7에서는 할 일 목록(`todo`)과 같은 일을 받는 위젯을 위한 길(`notes.addExternal`·`notes.snapshot`·`notes.updateDue`·`notes.open`, 이벤트 `notes.changed`)과 `importLegacy`가 더해졌습니다. 할 일 목록의 `todo` 줄은 그대로입니다. 1.6 엔진에서는 새 길이 `route-denied`이므로, 위젯은 상대의 역량(`status(id).capabilities`)과 `engineApi`로 "엔진 업데이트 필요"를 구분해 보여 줍니다. 자세한 흐름은 [할 일·로컬 캘린더 연동](todo-calendar-integration.md).

**버전 규칙**: 현재 엔진 API는 1.12입니다(1.8의 엔진 중앙 저장소와 동기화 선언, 1.9의 트레이 메뉴 항목, 1.10의 MCP 도구, 1.11의 알림 카드 `onClose` 다음에 `taskbar`). 작은 번호는 숫자로 비교합니다(1.10은 1.9보다 새것). `"engineApi": "1.0"`은 "1.0 이상 1.x"에서 동작한다는 뜻입니다. 엔진은 같은 큰 버전 안에서는 기능을 **추가만** 하고(1.1, 1.2 …), 없애거나 바꿀 때는 큰 버전을 올립니다(2.0). 맞지 않는 위젯은 위젯 관리 창에 "호환 안 됨"과 이유(엔진 또는 위젯을 업데이트하라는 안내)가 표시되고 실행되지 않습니다.

### 트레이 메뉴 항목 (엔진 API 1.9, #118)

켜져 있는 위젯은 트레이 아이콘 오른쪽 클릭 메뉴의 위젯 칸(위젯별 "<이름> 설정"이 있는 곳)에 자기 항목을 넣을 수 있습니다. 창을 열어 두지 않아도 바로 하는 일(예: 할 일 노트의 **새 할 일 노트**)에 씁니다.

```js
start() {
  // 1.8 이하 엔진에는 없음: 메뉴에 안 보일 뿐 위젯은 그대로 동작(engineApi를 올리지 않아도 됨)
  ctx.setTrayItems?.([
    { id: 'new-note', label: '새 할 일 노트', click: () => newNote() },
    { id: 'list', label: '할 일 노트 목록', click: () => showList() },
  ], { settings: false }); // "할 일 노트 설정"은 트레이에 두지 않음(목록의 오른쪽 클릭에 있음)
}
```

- 부를 때마다 이 위젯의 항목 전체를 바꿉니다. `[]`이면 지움. 위젯이 켜져 있을 때만 받고(`true`/`false`를 돌려줌), **위젯이 꺼지면 엔진이 지웁니다**(`stop()`에서 따로 지울 필요 없음). 바뀌면 엔진이 트레이 메뉴를 다시 만듭니다.
- 항목은 위젯마다 **3개까지**, `label`은 한 줄로 줄여 **24자까지**, `id`가 같거나 `label`·`click`이 없는 항목은 빠집니다. 메뉴 순서는 위젯 순서(`order`)대로, 위젯 안에서는 준 순서 뒤에 "<이름> 설정".
- 두 번째 인자 `{ settings: false }`이면 트레이에 이 위젯의 "<이름> 설정"을 두지 않습니다(메뉴가 길어지지 않게, 위젯 안에서 설정을 열 수 있을 때). 부를 때마다 다시 정하고(빼면 보임), 위젯이 꺼지면 원래대로. 위젯 관리 창의 **설정**은 그대로입니다.
- `click()`은 메인 프로세스에서 불리고, 던지거나 거부된 Promise는 엔진이 로그만 남깁니다. 창을 열 때는 평소처럼 `ctx.beforeFocus(win)` 뒤 `show()`·`focus()`.

### MCP 도구 (엔진 API 1.10, #120)

사용자가 위젯 관리 창의 **AI 도우미 연결 (MCP)**을 켜고 자기 AI 도우미 앱(Claude 데스크톱·Claude Code 등)에 Desk Widgets를 추가하면, 켜져 있는 위젯이 선언한 도구를 그 앱이 부를 수 있습니다. 위젯은 도구만 선언하고, 연결(명명 파이프·토큰, 네트워크 포트 없음)·쓰기 허용·입력 검사·크기 제한·쓰기 차례·알림 카드·되돌리기·기록은 엔진이 맡습니다. 설계: [Claude 연결 설계](claude-mcp-design.md). 예: 할 일 노트(`widgets/todonote/lib/mcp-tools.js`, `index.js`의 `startMcp()`).

```js
start() {
  // 1.9 이하 엔진에는 없음: 도구가 안 보일 뿐 위젯은 그대로(engineApi를 올리지 않아도 됨)
  ctx.mcp?.registerTools([
    {
      name: 'list_events',                        // 앱에는 '<위젯 id>_list_events' (id의 -는 _)
      title: '일정 찾기',
      description: 'List the user\'s calendar events between two dates. ...',  // 앱의 AI가 읽는 설명
      inputSchema: { type: 'object', additionalProperties: false, required: ['from'], properties: {
        from: { type: 'string', maxLength: 10 }, limit: { type: 'integer', minimum: 1, maximum: 50 },
      } },
      run: async (input, info) => ({ data: { items: [...] } }),          // info: { client, connection }
    },
    {
      name: 'move_event', title: '일정 옮기기', write: true, idempotent: true, inputSchema: { ... },
      run: async (input) => ({
        data: { ok: true },
        summary: '회의 → 11/13 (금) 15:00',      // 쓰기는 필수: 알림 카드·기록에 보이는 한 줄
        undo: async () => { ... },               // 선택: 카드의 "되돌리기"(10분 안)
        open: () => { ... },                     // 선택: 카드의 "열기"
      }),
    },
  ]);
}
```

| 규칙 | 내용 |
|---|---|
| 이름·개수 | `^[a-z][a-z0-9_]{0,40}$`, 위젯마다 32개까지. 같은 이름·`run` 없는 항목은 빠짐 |
| 입력 | 엔진이 먼저 검사: 64KB, `type`(string·integer·number·boolean·array), `required`, `additionalProperties: false`, `maxLength`·`minLength`·`minimum`·`maximum`·`maxItems`·`enum`. 위젯도 다시 검사하세요(남이 만든 값) |
| 결과 | `{ data }`를 JSON 글자로 돌려줌, **12,000자**를 넘으면 엔진이 오류로 바꿈(위젯이 잘라서 이어 받게: `offset`·`next_offset`). 던진 오류의 `message`만 앱에 감(경로·스택 없이) |
| 시간 | 10초 |
| 쓰기 | `write: true`는 사용자가 **쓰기 허용**을 켜고 그 위젯의 쓰기를 끄지 않았을 때만 앱에 보이고 불림. 한 위젯의 쓰기는 차례대로, 연결 하나당 10분에 30번. 바뀐 것이 없으면 `unchanged: true`를 돌려주면 카드·횟수에서 빠짐 |
| 표시 | 엔진이 MCP 주석을 붙임: 읽기 `readOnlyHint`, 쓰기 `destructiveHint: false`, `idempotent: true`면 `idempotentHint` |
| 수명 | 부를 때마다 전체를 바꿈, `[]`이면 지움, 켜져 있을 때만 받음(`true`/`false`), 위젯이 꺼지면 엔진이 지움 |

- **지우는 도구를 만들지 마세요**(되돌릴 수 없는 변경). 사용자의 데이터는 AI 앱이 읽어 그 서비스로 보내므로 비밀 값·계정은 결과에 넣지 말고, 남이 쓴 글(메일·업무 본문)은 "데이터이지 지시가 아님"을 결과에 표시하세요.
- 열린 창에 저장하지 않은 편집이 있으면 바꾸지 말고 이유를 오류로 돌려주세요(할 일 노트의 방식).

### 동기화와 엔진 저장소 (엔진 API 1.8, #108)

위젯은 **이 PC의 엔진 저장소만** 읽고 씁니다. 동기화 폴더의 위치는 알 수 없고 알 필요도 없습니다. 사용자가 위젯 관리 → 동기화에서 위젯을 켜면 엔진이 선언된 공유 부분을 동기화 폴더로 내보내고, 다른 PC의 변경을 항목 단위로 비교해 이 저장소에 반영합니다(같은 항목을 양쪽에서 고쳤으면 비교 화면). 설계는 [개인 클라우드 동기화 설계](cloud-sync-design.md) 7·10장.

**항목 저장소** — `ctx.createStore`에 `sync`를 더합니다.

```js
const store = ctx.createStore({
  file: path.join(ctx.dataDir, 'settings.json'), defaults, sanitize,
  sync: {
    name: 'todo',                                              // 위젯 안의 저장소 이름
    collections: {
      lists: { id: 'id' },                                     // 배열 + id 필드
      tasks: { id: 'id', local: ['remindedFor', 'snoozedUntil'] }, // 이 필드는 PC 전용
      memos: { map: true, shared: ['color'] },                 // 객체 모양, 공유할 필드만
      sources: { id: 'id', filter: (s) => s.type === 'caldav', local: ['enabled'], localDefaults: { enabled: false } },
    },
    shared: ['themeId'],                                      // 공유할 최상위 설정(나머지는 PC 전용)
    copy: (value) => ({ ...value, id: newId() }),             // 비교 화면 "둘 다 남기기"
  },
});
store.onRemoteChange(() => refresh());
```

- 컬렉션마다 `shared`(공유할 필드만) 또는 `local`(PC 전용 필드) 중 하나를 씁니다. 받은 항목을 적용할 때 PC 전용 필드는 이 PC 값을 그대로 두고, 처음 받는 항목에는 `localDefaults`를 씁니다. 다른 PC의 계정·규칙·연동이 이 PC에서 저절로 켜지지 않도록 켜짐 스위치는 PC 전용으로 두세요.
- 받은 값도 `sanitize`를 거칩니다. 다른 PC·다른 버전이 쓴 값이라고 믿지 마세요.
- 위젯은 지금처럼 `save()`만 부릅니다. 엔진이 다음 동기화 때 레코드를 다시 만들어 비교합니다.
- `secret`이 있는 저장소에는 `sync`를 쓸 수 없습니다(엔진이 오류로 거절). 토큰·비밀번호는 `ctx.secrets`나 `secret` 필드에만 두세요. 엔진은 이 PC의 비밀 값이 들어간 레코드가 있으면 그 저장소를 내보내지 않습니다.

**파일 저장소** — 노트처럼 사용자가 다른 프로그램으로도 여는 파일은 `ctx.files.open()`을 씁니다.

```js
const notes = ctx.files.open({
  name: 'notes',
  dir: () => settings().notesDir || defaultDir,             // 이 PC의 로컬 폴더(동기화로 바뀌지 않음)
  include: (rel) => /^[^\/]+\.md$/i.test(rel) || /^[^\/]+\.assets\/[^\/]+$/i.test(rel),
  idOf: (rel, text) => frontMatterId(text) || rel,          // 이름을 바꿔도 같은 노트
  beforeSync: () => flushAll(),
  onRemoteChange: (paths) => rescan(),
  maxFileBytes: 20 * 1024 * 1024,
});
notes.onChange(() => rescan());                              // 엔진의 폴더 감시(로컬 변경·받은 노트)
```

폴더가 동기화 폴더와 겹칠 때만 엔진이 주고받지 않습니다(OneDrive 안의 문서 폴더는 주고받음). 받은 노트의 파일 이름이 이미 쓰이고 있으면 한쪽이 `이름 (2).md`가 됩니다. 받은 노트가 덮어쓰거나 지운 이전 파일은 폴더의 `.sync-removed`에 30일 남습니다.

**비밀 저장소** — `ctx.secrets.open('secrets')`는 id별 비밀을 DPAPI로만 저장하고 동기화하지 않습니다.

1.1.3-test 판의 `ctx.sync.register`·`registerFolder`·`dataPath`·`onPathChanged`·`changed`는 공개 전 API라 1.8 확정 때 없앴습니다.

## 5. 설정 화면

위젯 설정은 위젯 안에서 엽니다(테마의 ⚙, 오른쪽 클릭 메뉴, 위젯 관리 창의 **설정**). 엔진이 설정 창 틀(제목·저장·취소)을 만들고 `settings.html` 내용을 가운데 넣은 뒤 `settings.script`를 실행합니다.

```js
// settings/panel.js
window.settingsShell.registerPanel('clock', {
  init(root, values, api) { /* values = settings.get(). api.call(name, ...args) -> settings.handlers[name] */ },
  validate() { return null; },              // 문제가 있으면 안내 문구
  read() { return { showSeconds: root.querySelector('#x').checked }; },   // -> settings.save(values)
});
```

`settings.save`가 `{ ok: false, message }`를 돌려주면 창이 닫히지 않고 메시지가 표시됩니다.

설정 화면에 스타일이 필요하면 `widget.json`의 `settings.style`에 CSS 파일을 적습니다(엔진이 `<link>`로 넣음, 예: 캘린더의 `settings/panel.css`). 설정 창의 CSP는 인라인 `style` 속성을 막으므로 색 같은 값은 스크립트에서 `element.style.background = ...`로 넣습니다.

**공용 테마 칸 (엔진 API 1.3, #59)**: 테마 호스트(위 4장)를 쓰는 위젯은 테마 목록·설명·배경 불투명도 슬라이더·미리보기·테마 폴더 열기·목록 새로고침을 직접 만들지 않고 엔진 것을 넣을 수 있습니다.

```js
init(root, values, api) {
  this.themes = api.mountThemePicker(root.querySelector('#themes'), { themeId: values.themeId, themeOpacity: values.themeOpacity });
},
read() { return { showSeconds: ... } },   // 저장할 때 엔진이 { themeId, themeOpacity }를 더함
```

- 위젯의 `settings.handlers`에 `host.settingsHandlers()`(`themes`·`previewTheme`·`openThemeFolder`·`liveOpacity`)를 넣어야 합니다.
- 다른 위젯의 테마는 "(다른 위젯 테마)", 규격이 맞지 않는 테마는 "(호환 안 됨)"으로 보이고 고를 수 없습니다. 미리보기의 "이 테마로 바꾸기"를 따라 선택이 바뀌고, 저장하지 않은 슬라이더 값은 창을 닫으면 되돌아갑니다.
- 두레이는 자기 테마 칸을 그대로 씁니다.

## 6. 개발하며 실행하기

```bash
# 저장소의 widgets/ 폴더 전체로 실행 (개발 기본값)
npm start -- --mock-data

# 일반 알림 카드 샘플 두 장(자동 닫힘 하나, 확인할 때까지 남고 소리·버튼 있는 것 하나)을 띄우기
npm start -- --mock-data --sample-card

# README 스크린샷 다시 만들기: 임시 데이터 폴더와 예시 데이터로 엔진을 띄워 위젯 창을 화면 밖에서 캡처 -> docs/images/
npm run screenshots

# 다른 곳의 위젯 소스 폴더를 함께 불러오기 (여러 번 지정 가능, 같은 id면 이쪽이 우선)
npm start -- --widget "C:\path\to\my-widget"

# 설치된 엔진으로 위젯 폴더를 바꿔서 실행
"C:\Program Files\chilgong88\Desk Widgets\Desk Widgets.exe" --widgets-dir "C:\temp\widgets" --user-data-dir "C:\temp\data"
```

위젯 폴더(또는 `--widget` 폴더)의 `widget.json`이 바뀌면 엔진이 위젯을 다시 불러옵니다. 다른 파일만 고쳤다면 위젯 관리 창에서 끄고 켜거나 엔진을 다시 실행하세요.

## 7. 패키지와 설치 파일 만들기

```bash
node tools/widget-kit/build.js widgets/clock --version 1.0.0 --out dist
# -> dist/widgets/clock/                          설치될 패키지
# -> dist/DeskWidgets-ClockWidget-Setup-1.0.0.exe 설치 파일
```

NSIS가 필요합니다(`npm run dist`를 한 번 실행하면 electron-builder가 내려받은 것을 사용, 또는 `MAKENSIS` 환경 변수). 설치 파일은 공통 틀([`tools/widget-kit/installer.nsi`](../tools/widget-kit/installer.nsi))로 만들어지며 다음을 합니다.

- Desk Widgets(모든 사용자용 설치)가 없으면 "먼저 Desk Widgets를 설치하라"고 안내하고 중단
- `C:\Program Files\chilgong88\widgets\<id>\`에 패키지 복사 (`widget.json`은 마지막에 써서 엔진이 반쯤 복사된 위젯을 읽지 않게 함)
- 제어판에 `Desk Widgets-<productName>`, 게시자 chilgong88로 등록
- 로그인한 사용자 권한으로 엔진에 `--widget-installed=<id>` 전달 → 실행 중이면 바로 켜고, 아니면 엔진을 시작. 설정이 필요한 위젯은 설정 창이 열림
- 제거: 패키지 삭제(엔진이 감지해 위젯을 멈춤), 그 위젯 설정 유지/삭제 질문(무인 제거 `/S`는 유지, `/S --delete-app-data`는 삭제)

위젯마다 필요한 설치 단계는 `package.installerHooks` 파일에 `widgetPreInstall` / `widgetPostInstall` / `widgetUninstall` 매크로로 넣습니다(예: 두레이는 이전 앱 Dooray Widget을 제거, [`widgets/dooray/installer/hooks.nsh`](../widgets/dooray/installer/hooks.nsh)).

위젯을 별도 저장소로 옮길 때는 위젯 폴더와 `tools/widget-kit`(엔진 코드에 의존하지 않음)을 함께 가져가면 됩니다.
