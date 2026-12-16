<p align="center">
  <img src="assets/promo/ko/01-hero.png" width="100%" alt="컴퓨터와 휴대폰에서 같은 예시 탭을 보여 주는 Ego Mobile">
</p>

<h1 align="center">Ego Mobile</h1>

<p align="center"><strong>에이전트가 멈춘 곳에서 같은 브라우저 탭을 휴대폰으로 이어 보세요.</strong></p>

<p align="center">
  <img alt="Ego Mobile 0.7.2" src="https://img.shields.io/badge/version-0.7.2-61E7FB?style=flat-square">
  <img alt="Paseo 0.20.3+" src="https://img.shields.io/badge/Paseo-0.20.3%2B-A7A5FF?style=flat-square">
  <img alt="Mobile, desktop and web" src="https://img.shields.io/badge/client-mobile%20%2F%20desktop%20%2F%20web-6BFACD?style=flat-square">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-82BFFF?style=flat-square"></a>
</p>

<p align="center"><a href="README.md">English</a> | <a href="README.ko.md">한국어</a></p>

## 빠른 시작

1. **Paseo 데몬을 실행하는 컴퓨터**(macOS·Linux·Windows)에 [ego lite](https://ego.app)를 설치하세요. Paseo **0.20.3 이상**에서 해당 호스트의 Ego Mobile 플러그인을 활성화합니다.
2. **설정 → 플러그인 → Ego Mobile 설정**에서 ‘ego lite 연결됨’을 확인하세요. 연결되지 않으면 호스트에서 ego lite를 실행한 뒤 다시 시도합니다.
3. 워크스페이스에서 `/ego-mobile`을 입력하거나 사이드바·명령 센터·워크스페이스 패널에서 **Ego Mobile**을 여세요. 기존 브라우저 공간을 선택하거나 새 공간을 만듭니다.
4. 사이트와 공간을 확인한 다음 필요한 작업을 진행하세요. 제어권을 넘길 때는 **완료**를 누릅니다. 화면만 닫으면 에이전트에 재개를 요청하지 않습니다.

## 화면별 사용법

아래 그림은 예시 데이터로 만든 화면입니다. 기본값과 제약은 [설정 및 개인정보 안내](OVERVIEW.ko.md)에서 확인하세요.

### 02 · 대기 중인 작업 이어받기

대화에 연결된 공간에서 확인이 필요하면 채팅 아래에 카드가 나타납니다. **빠른 입력(Quick Fill)**은 여러 언어의 지원 양식을 간단히 보여 줍니다. 이미지로 된 보안 문자가 표시되면 사용자가 직접 읽고 입력합니다. 페이지 전체나 통합 로그인, 상호작용이 필요한 인증은 **화면 보기(Live Screen)**에서 확인하세요.

![채팅 하단의 빠른 입력과 화면 보기](assets/promo/ko/02-inline-quick-fill.png)

### 03 · 탭에서 직접 입력하기

**화면 보기**에서 탭을 전환하고 스크롤하거나 확대하고, 모바일·데스크톱 화면을 바꿀 수 있습니다. **화면 직접 입력(Direct Screen Typing)**으로 선택한 칸에 쓰거나 Tab·Esc·붙여넣기를 사용하세요. 여러 단계로 이어지는 페이지에서도 직접 전환하기 전까지 화면 보기가 유지됩니다.

![예시 문서에 입력하는 모습과 빠른 키](assets/promo/ko/03-live-screen.png)

### 04 · 호스트별 기본값 정하기

**새 공간**에서 사용할 프로필, 화면 화질, 유휴 시 제어 반환 시간을 정하세요. 채팅 연결과 알림, 자동 재개를 따로 설정할 수 있습니다. 설정은 휴대폰 한 대가 아니라 호스트에 적용됩니다.

![화질·유휴 시간·기본 프로필을 정하는 호스트 설정](assets/promo/ko/04-settings-profiles.png)

## 제어권을 주고받는 흐름

```mermaid
flowchart LR
    A["Paseo 채팅 또는 워크스페이스"] <--> B["Ego Mobile 클라이언트"]
    B <--> C["호스트의 Paseo 데몬"]
    C <--> D["로컬 워커"]
    D <--> E["ego lite 브라우저 공간"]
    C -.->|선택적 재개| F["연결된 대기 에이전트"]
```

**완료**로 제어권을 정상 반환하거나 **채팅 내** 빠른 입력을 끝내면 자동 재개가 켜진 경우 연결된 대기 에이전트가 작업을 이어갈 수 있습니다. 입력 도중 종료하거나 화면을 닫거나 유휴 시간이 지나면 완료로 간주하지 않습니다.

> **개인정보:** 로컬 워커는 루프백에서만 연결을 받지만 화면과 입력은 Paseo 클라이언트와 호스트 사이를 오갑니다. 신뢰하는 기기와 사용 권한이 있는 공간에서만 사용하고, 민감한 값은 에이전트 채팅에 붙여넣지 마세요.

## 개발 및 검증

의존성 설치 후 `npm run check`로 타입 검사와 테스트를 함께 실행합니다. 브라우저 테스트는 모의 데이터를 쓰므로 실제 기기에서의 동작까지 보장하지는 않습니다.

[호스트 설정과 제약](OVERVIEW.ko.md) · [MIT 라이선스](LICENSE)
