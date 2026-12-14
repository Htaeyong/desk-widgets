## Desk Widgets-AiChatWidget 0.1.2 (AI Widgets 위젯)

끊긴 작업의 안내 문구를 고친 버전입니다.

> Anthropic과 제휴하거나 Anthropic이 보증한 제품이 아닙니다. Claude와 Claude Code는 Anthropic의 상표입니다.

### 바뀐 것

- **앱이 다시 시작되어 끊긴 작업의 안내**: 작업 중에 앱이 꺼졌다 다시 켜지면 그 대화에 "앱이 비정상으로 끝나 …"라고 나오던 것을 사실에 맞게 바꿨습니다.
  - 앱을 끄거나 앱 안 업데이트로 정상적으로 닫혔으면: "앱이 다시 시작되어 이 작업의 결과를 받지 못했습니다."
  - 닫힌 방식을 알 수 없으면(설치 프로그램이 앱을 닫은 경우, Windows 종료, 충돌): "앱이 다시 시작되었거나 예기치 않게 끝나 이 작업의 결과를 받지 못했습니다."
- 이미 남아 있는 대화 기록의 문구는 바꾸지 않습니다.

### 설치

- `DeskWidgets-AiChatWidget-Setup-0.1.2.exe` 실행 (관리자 권한). 이전 버전(0.1.1이나 내부 시험판 0.0.x) 위에 그대로 설치하면 되고, 대화·설정·저장한 API 키는 유지됩니다.
- 제어판: **Desk Widgets-AiChatWidget 0.1.2**
- 설치 순서: **엔진(Desk Widgets) 먼저**, 그다음 위젯.
- **코드 서명이 없습니다.** SmartScreen 경고("Windows의 PC 보호")가 뜰 수 있습니다: **추가 정보 → 실행**. 이 위젯은 프로그램을 실행하고 키를 다루므로, 설치 전에 받은 파일의 **SHA-256**을 릴리스 페이지의 값과 비교해 주세요(PowerShell: `Get-FileHash .\DeskWidgets-AiChatWidget-Setup-0.1.2.exe`).
