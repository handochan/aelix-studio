# 이전 버전으로 되돌리기

[English](rollback.md)

0.1.0-beta.1은 첫 공개 버전이라 되돌아갈 이전 공개 버전이 없습니다. 맞지 않으면 [제거](install.ko-KR.md#제거)하세요.
터미널의 `aelix`는 그대로 쓸 수 있습니다. Studio 설정에서 터미널 `aelix`의 확장을 설치하거나 지우거나 끈 적이 있으면 그
변경은 남습니다.

이 안내는 다음 두 경우에 필요합니다.

- 이 Beta 전에 내부 빌드를 시험한 경우
- 나중에 업데이트한 뒤 되돌아갈 수 있게 준비하려는 경우

## 이전 버전은 새 데이터를 열지 못합니다

새 버전이 데이터베이스를 바꿀 수 있습니다. 그 뒤에 이전 버전을 열면 **최신 버전의 Aelix Studio가 필요합니다**라는
안내가 나오고 대화가 열리지 않습니다. 데이터가 손상된 것은 아닙니다. 새 버전을 다시 설치하거나, 업데이트 전에
복사해 둔 데이터를 써야 합니다.

**0.1.0-beta.1은 데이터베이스를 바꿉니다.** 그 전의 내부 빌드로는 대부분 이 데이터를 열 수 없습니다. 되돌아갈 가능성이
있다면 Beta를 처음 실행하기 전에 데이터 폴더를 복사해 두세요.

## 데이터가 있는 곳

| 시스템               | 데이터 폴더                                                                            |
| -------------------- | -------------------------------------------------------------------------------------- |
| macOS                | `~/Library/Application Support/Aelix Studio`                                           |
| Windows              | `%APPDATA%\Aelix Studio`                                                               |
| Linux                | `~/.config/Aelix Studio`. `XDG_CONFIG_HOME`을 정했다면 `$XDG_CONFIG_HOME/Aelix Studio` |
| 브라우저 전용 패키지 | `~/.aelix-studio-web` 또는 `--data-dir`로 정한 폴더                                    |

데스크톱 폴더에서 `aionui/aionui-backend.db`는 대화가 든 데이터베이스, `config/`는 설정, `aelix-runtime/`은 설치한
확장입니다. 항상 폴더 전체를 복사하세요. 데이터베이스 옆에 있는 `-wal`, `-shm`으로 끝나는 파일도 데이터베이스의
일부입니다.

macOS의 `~/.aelix-studio`와 `~/.aelix-studio-config`는 이 폴더를 가리키는 링크일 뿐입니다. 이것만 복사하면 백업이
되지 않습니다.

`~/.aelix` 폴더(Windows는 `%USERPROFILE%\.aelix`)는 Aelix 에이전트의 것입니다. 로그인 정보와 세션이 들어 있고
Studio와 터미널의 `aelix`가 함께 씁니다. **이 폴더를 예전 복사본으로 바꾸지 마세요.** 그 뒤에 터미널에서 추가한
내용이 모두 없어집니다.

## 업데이트 전에 데이터 복사하기

1. Studio를 끝냅니다. 메뉴 막대나 알림 영역에 아이콘이 남아 있으면 거기서도 끝내세요.
2. 아래 명령으로 폴더를 복사합니다. 복사할 때마다 날짜와 시각이 붙은 새 폴더가 생기므로 예전 복사본과
   섞이지 않습니다.

macOS:

```bash
cp -Rp "$HOME/Library/Application Support/Aelix Studio" "$HOME/Aelix Studio backup $(date +%Y-%m-%d-%H%M%S)"
```

Windows PowerShell:

```powershell
Copy-Item "$env:APPDATA\Aelix Studio" "$HOME\Aelix Studio backup $(Get-Date -Format yyyy-MM-dd-HHmmss)" -Recurse
```

Linux:

```bash
cp -a "${XDG_CONFIG_HOME:-$HOME/.config}/Aelix Studio" "$HOME/Aelix Studio backup $(date +%Y-%m-%d-%H%M%S)"
```

브라우저 전용 패키지는 먼저 멈춘 뒤 다음을 실행합니다.

```bash
cp -a "$HOME/.aelix-studio-web" "$HOME/aelix-studio-web backup $(date +%Y-%m-%d-%H%M%S)"
```

## 되돌리기

1. Studio를 끝냅니다.
2. 지금 데이터 폴더의 이름을 바꿉니다. 예: `Aelix Studio newer`. 아직 지우지 마세요.
3. 날짜를 보고 업데이트하기 바로 전의 백업을 고릅니다. 데이터 폴더가 있던 자리에 `Aelix Studio`라는
   이름으로 복사합니다.
4. 이전 버전을 설치합니다. Linux에서는 `sudo apt install --allow-downgrades ./<이전 파일>.deb`를 씁니다.
5. Studio를 열고 대화를 확인합니다.

백업한 뒤 Studio에서 한 일은 이름을 바꾼 폴더에만 있습니다. 세션 자체는 `~/.aelix`에 그대로 있으므로 터미널의
`aelix`로 열 수 있습니다. 백업한 뒤 이어 간 대화는, 되돌린 Studio의 화면에 보이지 않아도 에이전트는
기억하고 있습니다.
