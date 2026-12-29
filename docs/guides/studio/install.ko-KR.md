# Aelix Studio 설치

첫 공개 Beta인 0.1.0-beta.1 버전 안내입니다. [English](install.md)

Aelix Studio는 [Aelix](https://github.com/handochan/aelix-ai) 에이전트를 쓰는 데스크톱 앱입니다.
에이전트가 앱에 들어 있어서 Python, Node.js, 터미널용 Aelix를 따로 설치할 필요가 없습니다. OpenAI, Anthropic,
OpenRouter 같은 모델 제공업체의 계정이나 API 키는 직접 준비해야 합니다.

- [1. 컴퓨터 확인](#1-컴퓨터-확인)
- [2. 내려받기](#2-내려받기)
- [3. 파일 확인](#3-파일-확인)
- [4. 설치](#4-설치): [macOS](#macos), [Windows](#windows), [Linux](#linux)
- [5. 첫 대화 시작](#5-첫-대화-시작)
- [컴퓨터 밖으로 나가는 것](#컴퓨터-밖으로-나가는-것)
- [업데이트](#업데이트)
- [제거](#제거)

## 1. 컴퓨터 확인

|         | 필요한 환경                                            | 시험한 환경                    |
| ------- | ------------------------------------------------------ | ------------------------------ |
| macOS   | macOS 13.5 이상, Apple 칩 또는 Intel                   | macOS 15, macOS 26(Apple 칩만) |
| Windows | Windows 10 이상, 64비트 Intel·AMD                      | Windows Server 2022            |
| Linux   | Ubuntu 20.04·Debian 11 이상, 64비트 Intel·AMD 또는 Arm | Ubuntu 24.04                   |

최소 버전은 앱에 들어 있는 구성 요소가 요구하는 버전입니다. 가장 오래된 버전에서 직접 시험하지는
않았습니다. Arm용 Windows 패키지와 Linux용 `.rpm`·AppImage는 없습니다.

디스크에 3GB를 비워 두세요. 설치한 앱은 약 1.4GB입니다.

Windows 11에서는 먼저 **Windows 보안 → 앱 및 브라우저 컨트롤 → 스마트 앱 컨트롤**을 확인하세요. **켜져** 있으면
Windows가 서명 없는 앱을 막고, 앱 하나만 허용하는 방법도 없습니다. 그 컴퓨터에서는 이 Beta를 쓸 수 없으니 서명된
버전을 기다려 주세요. Beta를 쓰려고 이 보호 기능을 끄는 것은 권하지 않습니다. 이 항목이 보이지 않으면 신경 쓰지
않아도 됩니다.

## 2. 내려받기

[릴리스 페이지](https://github.com/handochan/aelix-studio/releases/tag/v0.1.0-beta.1)에서 컴퓨터에 맞는
파일을 받으세요. 다른 곳에서는 받지 마세요.

| 컴퓨터                          | 파일 이름의 끝     |
| ------------------------------- | ------------------ |
| Apple 칩 Mac (M1 이상)          | `-mac-arm64.dmg`   |
| Intel Mac                       | `-mac-x64.dmg`     |
| Windows                         | `-win-x64.exe`     |
| Ubuntu·Debian, 64비트 Intel·AMD | `-linux-amd64.deb` |
| Ubuntu·Debian, 64비트 Arm       | `-linux-arm64.deb` |

Mac의 칩 종류는 **Apple 메뉴 → 이 Mac에 관하여**에서 볼 수 있습니다.

내려받은 사람이 아직 적은 파일이라 브라우저가 막을 수 있습니다. Microsoft Edge에서는 다운로드 항목 옆의
**…** 메뉴에서 **유지**(Keep)를 고르세요.

## 3. 파일 확인

이 Beta에는 **코드 서명이 없습니다.** 그래서 컴퓨터가 누가 만든 파일인지 알려 주지 못합니다. 맞는 파일인지는
아래 방법으로 직접 확인해야 합니다.

받은 파일의 SHA-256 값을 릴리스 페이지의 같은 파일 옆에 표시된 값과 비교하세요.

| 시스템             | 명령                                              |
| ------------------ | ------------------------------------------------- |
| macOS              | `shasum -a 256 ~/Downloads/aelix-studio-*.dmg`    |
| Windows PowerShell | `Get-FileHash $HOME\Downloads\aelix-studio-*.exe` |
| Linux              | `sha256sum ~/Downloads/aelix-studio-*.deb`        |

대문자와 소문자의 차이는 무시하세요. PowerShell은 대문자로, GitHub는 `sha256:` 뒤에 소문자로 보여 줍니다. 그
밖에 다른 곳이 있으면 설치하지 말고, 파일을 지운 뒤 다시 받으세요.

## 4. 설치

### macOS

App Store 밖에서 받은 앱은 개발자 서명과 Apple의 악성 코드 검사(공증)가 있어야 바로 열립니다. 이 Beta에는
둘 다 없어서 macOS가 처음 한 번 막습니다.

1. `.dmg` 파일을 열고 **Aelix Studio**를 **응용 프로그램**으로 끌어 놓습니다. 그다음 디스크 이미지를
   추출합니다.
2. 응용 프로그램에서 **Aelix Studio**를 엽니다. 악성 소프트웨어가 있는지 확인할 수 없다는 경고가 나옵니다.
   **휴지통으로 이동**이 아니라 **완료**를 누르세요.
3. **시스템 설정 → 개인정보 보호 및 보안**을 열고 **보안**까지 내려갑니다. Aelix Studio 안내 옆의
   **그래도 열기**를 누릅니다. 이 버튼은 앱을 열려고 한 뒤 약 1시간 동안 보입니다. 버튼이 없으면 2번을
   다시 하세요.
4. macOS가 물으면 로그인 암호를 넣고 한 번 더 확인합니다.

그다음부터는 다른 앱처럼 열립니다. macOS 15부터는 Control 키를 누른 채 클릭해도 이 단계를 건너뛸 수
없습니다. 이 앱 때문에 Gatekeeper를 끄지는 마세요.

<!-- PENDING:start. 여기 인용한 안내 문구는 #187에만 있으므로 #187을 먼저 병합하세요. 릴리스 전에 실제 Mac에서 브라우저로 받은 DMG로 위 단계를 따라 하고 메시지를 하나 보내 확인하세요. 에이전트가 답하면 이 블록을 지우세요. macOS가 앱 안의 프로그램을 막으면 Studio를 고치거나 이 안내를 남기고 PENDING 주석만 지우세요. -->

**macOS가 Aelix Studio의 일부를 막았을 수 있다는 안내가 나오거나, 화면이 비어 있거나, 에이전트가 시작되지 않으면:** macOS는 앱 안에 든 프로그램마다
내려받은 파일이라는 표시를 붙입니다. 4번을 마친 뒤에도 그 프로그램들을 막을 수 있습니다. 이 앱 하나에서만 표시를
지울 수 있습니다.

1. [SHA-256 값](#3-파일-확인)이 맞았는지 확인합니다.
2. Studio를 끝내고 터미널에서 이 명령을 실행합니다.

   ```bash
   xattr -dr com.apple.quarantine "/Applications/Aelix Studio.app"
   ```

3. Studio를 다시 엽니다.

**이 앱을 믿기로 하는 것은 사용자 본인의 결정입니다.** 이렇게 하면 누가 만들었는지, Apple이 검사했는지를 Gatekeeper가
확인하지 않고 앱이 열립니다. Apple의 사용자 안내에는 **그래도 열기**만 나와 있습니다. Apple
[개발자 지원(영문)](https://developer.apple.com/forums/thread/706442)은 이런 명령을 앱을 시험할 때 쓰는 방법으로
설명하며, 사용자용 절차로 안내하지 않습니다. 이 앱 하나에만 쓰고 폴더 전체에는 쓰지 마세요. 조직이 관리하는
컴퓨터에서는 하지 마세요.

<!-- PENDING:end -->

앱이 **손상되었다**는 안내가 나오면 받은 파일에 문제가 있는 것입니다. 지우고 다시 받아
[파일을 확인](#3-파일-확인)하세요. 값이 맞는데도 같은 안내가 나오면
[알려 주세요](https://github.com/handochan/aelix-studio/issues).

Apple 안내: [알 수 없는 개발자가 제공한 Mac 앱 열기](https://support.apple.com/ko-kr/guide/mac-help/mh40616/mac),
[Mac에서 앱을 안전하게 열기](https://support.apple.com/ko-kr/102445)

### Windows

1. `.exe` 파일을 실행합니다. **Windows의 PC 보호** 창이 나옵니다. **추가 정보**를 누르고 파일 이름이 맞는지 본
   뒤 **실행**을 누릅니다. 게시자는 알 수 없음으로 표시됩니다.
2. 설치 프로그램에서 **me 전용**(나만 사용)을 고릅니다. 저희가 시험한 방식입니다. 설치에는 몇 분이 걸립니다.
3. 마지막 화면에서 **Aelix Studio 실행**을 켜 둔 채 마칩니다.

**실행** 버튼이 없으면 조직에서 막아 둔 것입니다. 관리자에게 문의하세요.

Microsoft 안내:
[SmartScreen 평판](https://learn.microsoft.com/ko-kr/windows/apps/package-and-deploy/smartscreen-reputation),
[스마트 앱 컨트롤](https://support.microsoft.com/ko-kr/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003)

### Linux

파일이 있는 폴더에서 터미널을 엽니다. Intel·AMD 컴퓨터에서는 다음을 실행합니다.

```bash
sudo apt install ./aelix-studio-0.1.0-beta.1-linux-amd64.deb
```

Arm 컴퓨터에서는 `-linux-arm64.deb`로 끝나는 이름을 쓰세요. 앞의 `./`를 빼면 `apt`가 이 파일이 아니라 같은
이름의 패키지를 찾습니다.

`apt`는 이렇게 설치하는 파일을 누가 만들었는지 확인하지 않습니다. 그래서 3번의 파일 확인이 중요합니다.

응용 프로그램 메뉴에서 **Aelix Studio**를 열거나 `aelix-studio`를 입력해 시작합니다.

## 5. 첫 대화 시작

1. Studio에서 **설정 → 모델**을 엽니다. **Aelix native Provider**에서 모델 제공업체를 고릅니다.
2. 다른 Aelix 프로그램이 같은 설정을 바꾸고 있지 않다는 확인란을 켭니다. API 키를 붙여 넣고
   **Native API 키 저장**을 누릅니다. **OAuth 로그인**을 지원하는 제공업체도 있습니다.
3. **새 Aelix 대화 시작**을 누르고 메시지를 보냅니다.

터미널에서 이미 `aelix`를 쓰고 있다면 Studio가 같은 로그인 정보를 읽으므로 제공업체가 이미 등록돼 있습니다.

기본 설정에서는 에이전트가 어떤 도구든 쓰기 전에 매번 묻습니다. 예를 들어 명령을 실행하거나 파일을 바꾸기 전에 묻습니다.
내용을 읽고 한 번 허용하거나 거절하세요. 대화를 **전체 자동**으로 바꾸면 묻지 않습니다. 잃어도 되는
폴더에서만 쓰세요. Studio가 이 선택을 기억하므로 같은 어시스턴트와 새로 시작하는 대화도 **전체 자동**으로 시작합니다.
권한은 시작 화면에 보이고, 거기서 바꿀 수 있습니다.

더 해 볼 것:

- **설정 → 에이전트 확장**에서 Python 확장을 추가합니다.
- **설정 → 원격 연결**에서 내 네트워크의 [브라우저나 휴대폰](webui.ko-KR.md)으로 Studio를 엽니다. 인터넷에는 공개하지 마세요.
- **설정 → 정보 → 오프라인 모드**를 켜면 앱이 스스로 하는 인터넷 요청을 막습니다.
- [알려진 제한](limitations.ko-KR.md)에서 아직 안 되는 것을 확인하세요.

## 컴퓨터 밖으로 나가는 것

- **모델 제공업체**에는 내 메시지와, 에이전트가 그 일을 하면서 읽은 내용(파일, 명령 결과 등)이 전달됩니다.
- **MCP 서버, 확장, 웹사이트**에는 나나 에이전트가 그것을 쓸 때 보낸 내용이 전달됩니다. MCP 서버는 에이전트에게
  도구를 더해 주는 별도의 프로그램이나 서비스입니다.
- **Telegram, Slack 같은 메신저**에는 **설정 → 원격 연결 → 채널**에서 연결한 대화의 메시지가 전달됩니다.
- **저희는 아무것도 받지 않습니다.** Studio는 사용 기록이나 오류 보고를 보내지 않습니다.
  **설정 → 정보 → 문제 보고**에서 만든 보고서는 내 컴퓨터에만 저장됩니다.

내 컴퓨터에서 대화는 [데이터 폴더](rollback.ko-KR.md#데이터가-있는-곳)에, Aelix 에이전트의 세션, API 키, 로그인
정보는 `~/.aelix`에 있습니다.

## 업데이트

Studio는 스스로 업데이트하지 않고 새 버전도 확인하지 않습니다. 가끔
[릴리스 페이지](https://github.com/handochan/aelix-studio/releases)를 확인해 주세요. **설정 → 정보**의 버튼으로도
열 수 있습니다.

업데이트하려면 Studio를 끝내고 [데이터 폴더](rollback.ko-KR.md#데이터가-있는-곳)를 다른 곳에 복사한 뒤, 새 파일을
같은 방법으로 설치하세요. 서명 없는 버전은 새로 설치할 때마다 macOS와 Windows가 다시 경고합니다. 대화와
설정은 그대로 남습니다.

## 제거

| 시스템  | 방법                                                                    |
| ------- | ----------------------------------------------------------------------- |
| macOS   | Studio를 끝내고 응용 프로그램의 **Aelix Studio**를 휴지통으로 옮깁니다. |
| Windows | **설정 → 앱 → 설치된 앱 → Aelix Studio → 제거**                         |
| Linux   | `sudo apt remove aelix-studio`                                          |

제거해도 대화와 설정은 남습니다. 함께 지우려면 [데이터 폴더](rollback.ko-KR.md#데이터가-있는-곳)를 직접 지우세요.
Mac에서는 로그가 있는 `~/Library/Logs/Aelix Studio`와 링크 `~/.aelix-studio`, `~/.aelix-studio-config`도 지우세요.

`~/.aelix` 폴더는 Aelix 에이전트와 터미널의 `aelix`가 쓰는 것입니다. 그쪽의 로그인 정보와 세션까지 없애려는
경우에만 지우세요.

## 브라우저 버전만 설치하기

서버처럼 브라우저로만 접속할 컴퓨터를 위해 데스크톱 앱이 없는 패키지도 있습니다. macOS와 Linux에서
동작합니다. Aelix 에이전트는 들어 있지 않습니다. 같은 버전의 데스크톱 앱도 그 컴퓨터에 설치하고, 에이전트의 위치를
지정해야 합니다.
[독립 WebUI 설치 안내(영문)](../../studio-preview/identity.md#standalone-webui-installation)를 보세요.
