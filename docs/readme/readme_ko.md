<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../packages/desktop/src/renderer/assets/logos/brand/lockup-dark.svg">
    <img src="../../packages/desktop/src/renderer/assets/logos/brand/lockup-light.svg" alt="Aelix" width="320">
  </picture>
</p>

# Aelix Studio

[English](../../readme.md) | **한국어**

Aelix Studio는 [Aelix](https://github.com/handochan/aelix-ai) 에이전트를 쓰는 데스크톱 앱입니다. 에이전트와
대화하고, 에이전트가 내 컴퓨터에서 하려는 일을 보고 허용하거나 거절합니다. macOS, Windows, Linux에서 동작하고
내 네트워크의 브라우저로도 접속할 수 있습니다.

에이전트는 앱에 들어 있습니다. 모델 제공업체는 API 키나 로그인으로 직접 연결합니다.

## 설치

첫 공개 Beta는 **0.1.0-beta.1**입니다. 설치 파일은
[릴리스 페이지](https://github.com/handochan/aelix-studio/releases)에 있습니다. 페이지가 비어 있으면 아직 공개
전입니다.

| 컴퓨터                          | 파일 이름의 끝     |
| ------------------------------- | ------------------ |
| Apple 칩 Mac (M1 이상)          | `-mac-arm64.dmg`   |
| Intel Mac                       | `-mac-x64.dmg`     |
| Windows 10·11, 64비트 Intel·AMD | `-win-x64.exe`     |
| Ubuntu·Debian, 64비트 Intel·AMD | `-linux-amd64.deb` |
| Ubuntu·Debian, 64비트 Arm       | `-linux-arm64.deb` |

이 Beta에는 **코드 서명이 없어서** macOS와 Windows가 직접 허용할 때까지 실행을 막습니다.
**[설치 안내](../guides/studio/install.ko-KR.md)**에 허용하는 방법과 받은 파일을 확인하는 방법이 있습니다.

## 할 수 있는 일

- 내장된 Aelix 에이전트와 대화하고, 모델과 추론 수준을 고릅니다.
- 에이전트가 쓰려는 도구를 하나씩 허용하거나 거절합니다. 묻지 않고 실행하게 할 수도 있습니다.
- 에이전트가 일하는 동안 메시지나 이미지를 보냅니다.
- Studio에서 하던 대화를 터미널의 `aelix`에서 이어 하고 다시 돌아옵니다.
- 확장을 추가합니다. 확장은 에이전트에게 도구를 더해 주는 Python 패키지입니다. 패키지 index, Git, 파일에서
  설치합니다.
- 에이전트가 일을 맡긴 다른 에이전트를 지켜보거나, 여러 에이전트를 팀으로 일하게 합니다.
- 내 네트워크의 브라우저나 휴대폰으로 Studio를 엽니다.
- 오프라인 모드로 앱이 스스로 하는 인터넷 요청을 막습니다.

쓰기 전에 [알려진 제한](../guides/studio/limitations.ko-KR.md)을 읽어 주세요.

## 구성 요소의 관계

| 구성 요소                                                       | 설명                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------- |
| [Aelix](https://github.com/handochan/aelix-ai)                  | 에이전트와 터미널 명령 `aelix`                          |
| **Aelix Studio**                                                | 이 앱입니다. 에이전트가 따로 들어 있습니다              |
| [Aelix Analytics](https://github.com/handochan/aelix-analytics) | 데이터 작업용 확장입니다. Studio에는 들어 있지 않습니다 |

Studio와 터미널의 `aelix`는 모델 제공업체 로그인 정보와 세션을 함께 씁니다.

## 도움말

- [설치, 업데이트, 제거](../guides/studio/install.ko-KR.md)
- [브라우저와 휴대폰에서 쓰기](../guides/studio/webui.ko-KR.md)
- [알려진 제한](../guides/studio/limitations.ko-KR.md)
- [이전 버전으로 되돌리기](../guides/studio/rollback.ko-KR.md)
- [문제 알리기](https://github.com/handochan/aelix-studio/issues)
- [보안 문제를 비공개로 알리기(영문)](../../SECURITY.md)

## 개발

[개발 안내(영문)](../contributing/development.md)와 [CONTRIBUTING.md](../../CONTRIBUTING.md)를 보세요.

## 출처와 라이선스

Aelix Studio는 iOfficeAI의 [AionUi](https://github.com/iOfficeAI/AionUi)를 수정한 앱입니다. 이 저장소의 일부 문서는
아직 AionUi를 설명합니다. 둘 다 [Apache License 2.0](../../LICENSE)을 따릅니다. 출처 표시는
[NOTICE](../../NOTICE)에 있습니다.
