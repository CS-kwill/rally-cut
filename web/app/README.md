# rally-cut 웹앱 V0.6 — 분석 + 검수 + 컷 영상

브라우저에서: 파일 선택 → 오디오 추출 → 온셋·군집(타구음 검출) →
구간 목록(탭 점프 재생 + KEEP/CUT 토글) → 컷 영상(mp4)·`cuts.csv` 내보내기.
이미 만든 `cuts.csv`나 `segments`가 든 JSON은 [구간 불러오기]로 읽어 분석을 건너뛸 수 있다.

## 컷 영상

- 재인코딩 없이 압축 샘플을 옮긴다(mediabunny). 영상은 기기 밖으로 나가지 않는다.
- 키프레임에서만 시작할 수 있어 각 구간 앞이 길어진다. 포인트 앞은 잘리지 않는다.
  늘어난 총 시간은 완성 메시지에 표시된다. 정확한 지점에서 자르려면 CLI `render`를 쓴다.
- 결과는 저장하기 전까지 브라우저가 들고 있으므로, 결과 크기만큼 여유 공간이 필요하다.
- mediabunny는 CDN에서 받으므로 처음 한 번은 인터넷 연결이 필요하다.
- PC Chromium에서 H.264(B프레임·회전)와 HEVC로 확인했다. 아이폰 사파리는 아직 확인 전.

## 실행

- 로컬 PC: 저장소 루트에서
  `python -m http.server 8765 --directory web` → `http://localhost:8765/app/`
- 같은 Wi-Fi의 폰: `http://<PC IP>:8765/app/`
  (WebCodecs를 쓰지 않으므로 HTTP LAN으로 충분. 단 HTTP에서는 [공유] 버튼이
  비활성 — [다운로드]/[복사] 사용.)
- 공개 호스팅(HTTPS): GitHub Pages 등에 올리면 폰 단독으로 접속 가능.

## Python CLI와의 정합

- 알고리즘 계층은 Python CLI(audio-only 경로)와 **비트 수준으로 일치**하도록 포팅:
  scipy `butter(4, [1500,8000]@22050)` 계수를 상수로 임베드하고
  `sosfiltfilt`/RMS/MAD/피크/`build_segments`/타임코드를 그대로 옮겼다
  (Python의 짝수 반올림 포함).
- 재검: `node web/app/test/parity.mjs <audio.wav>` 출력을 Python 참조 결과와 대조.
- 브라우저 전체 경로(AAC 디코딩 → 22050 리샘플)는 디코더 차이로 수 ms급 오차가 날 수
  있어, 같은 영상으로 CLI `analyze` 결과와 한 번 대조해두면 안전하다.

## 구조

- `js/demux.js` — mp4box 래퍼(오디오 트랙만 추출, 대용량 파일 안전)
- `js/audio.js` — AAC→ADTS→`decodeAudioData`(22050 컨텍스트 리샘플)→채널 평균
- `js/dsp.js` — `detect.py` 포팅 (SOS 상수, 환경 무관 — Node에서도 동작)
- `js/segments.js` — `build_segments`/cutlist/timecode 포팅
- `js/cut.js` — 컷 영상: 키프레임 스냅, 샘플 복사, 오디오 이음매 정리
- `js/main.js` — UI: 목록·탭 점프(구간 끝 자동 정지)·토글·CSV·컷 영상(저장/공유)
- `test/cut.mjs` — 컷·구간 불러오기 로직 점검 (`node web/app/test/cut.mjs`)

## 파라미터 (CLI audio-only 경로와 동일, 고정)

max_gap 3.0 / min_hits 3 / pad_pre 1.5 / pad_post 2.0 / min_duration 3.0,
keep 기본값 = dur ≥ 8.0s (짧은 구간도 목록에 남아 토글로 살릴 수 있음).
