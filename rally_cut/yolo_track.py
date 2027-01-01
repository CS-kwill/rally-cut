"""YOLO 근거리 선수 추적으로 속도 시계열을 만든다. (순수 헬퍼 + 통합)"""
import importlib.util
import os
import subprocess
import tempfile
from itertools import islice
from typing import Iterable, Iterator, List, Optional, Tuple
import numpy as np


def build_clip_cmd(video: str, start: float, dur: float, dst: str, fps: int = 6) -> List[str]:
    return [
        "ffmpeg", "-y",
        "-ss", str(start), "-t", str(dur),
        "-i", video,
        "-an", "-vf", f"fps={fps}",
        "-c:v", "libx264", "-preset", "ultrafast",
        dst,
    ]


def build_frames_cmd(video: str, fps: int = 3, imgsz: int = 640) -> List[str]:
    """전체 영상을 목표 fps·추론 해상도의 PPM 프레임열로 stdout에 흘린다(연속 추적용).

    긴 변을 imgsz에 맞춰 ffmpeg에서 바로 줄인다. 원본 해상도로 재인코딩했다가 다시
    디코딩하던 단계가 사라진다. PPM은 프레임마다 크기를 담고 있어, 회전 메타데이터가
    있는 영상도 ffprobe 없이 올바른 크기로 읽힌다.
    """
    vf = (f"fps={fps},scale={imgsz}:{imgsz}:force_original_aspect_ratio=decrease"
          ":force_divisible_by=2:flags=bilinear")
    return [
        "ffmpeg", "-v", "error", "-nostdin",
        "-i", video,
        "-an", "-vf", vf,
        "-f", "image2pipe", "-c:v", "ppm",
        "pipe:1",
    ]


def read_ppm(stream) -> Optional[np.ndarray]:
    """이진 스트림에서 P6 프레임 하나를 읽어 BGR (H,W,3)로 반환. 끝이면 None."""
    magic = stream.readline()
    if not magic:
        return None
    if magic.strip() != b"P6":
        raise RuntimeError(f"PPM 프레임이 아님: {magic[:20]!r}")
    w, h = (int(v) for v in stream.readline().split())
    stream.readline()  # 최대값(255)
    size = w * h * 3
    buf = stream.read(size)
    if len(buf) < size:
        return None  # 중간에 끊긴 프레임 — 종료 코드는 호출부가 확인
    rgb = np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 3)
    return np.ascontiguousarray(rgb[..., ::-1])


def iter_frames(video: str, fps: int = 3, imgsz: int = 640) -> Iterator[np.ndarray]:
    """영상을 fps로 샘플링한 BGR 프레임을 차례로 낸다. ffmpeg 실패는 RuntimeError."""
    # stderr는 파이프 대신 파일로 — 읽지 않는 파이프가 차서 멈추는 일을 막는다
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(build_frames_cmd(video, fps, imgsz),
                                stdout=subprocess.PIPE, stderr=err)
        try:
            while True:
                frame = read_ppm(proc.stdout)
                if frame is None:
                    break
                yield frame
            if proc.wait() != 0:
                err.seek(0)
                msg = err.read().decode("utf-8", errors="replace")
                raise RuntimeError(f"ffmpeg 프레임 추출 실패:\n{msg[-1500:]}")
        finally:
            proc.stdout.close()
            if proc.poll() is None:
                proc.kill()
                proc.wait()


def _batched(items: Iterable, n: int) -> Iterator[list]:
    it = iter(items)
    while True:
        chunk = list(islice(it, n))
        if not chunk:
            return
        yield chunk


def select_near_player(boxes_xyxy, img_h: float = None,
                       top_frac: float = 0.4) -> Optional[int]:
    """사람 박스(N,4 xyxy) 중 최대 면적(근거리 선수) 인덱스. 비면 None.

    img_h 지정 시 중심 y가 상단 top_frac 이내인 박스(심판/관중/원거리 선수)는
    제외 — 고정 카메라에서 근거리 선수는 항상 화면 하단. 점프성 가짜 속도 차단.
    """
    b = np.asarray(boxes_xyxy, dtype=float)
    if b.ndim != 2 or b.shape[0] == 0:
        return None
    idx = np.arange(b.shape[0])
    if img_h is not None:
        cy = (b[:, 1] + b[:, 3]) / 2.0
        idx = idx[cy >= top_frac * img_h]
        if idx.size == 0:
            return None
    areas = (b[idx, 2] - b[idx, 0]) * (b[idx, 3] - b[idx, 1])
    return int(idx[np.argmax(areas)])


def centroids_to_speed(cx, cy, smooth: int = 5) -> np.ndarray:
    """중심점 시퀀스 → 평활 속도. NaN은 선형보간, 전부 NaN이면 0."""
    cx = np.asarray(cx, dtype=float)
    cy = np.asarray(cy, dtype=float)
    n = len(cx)
    if n == 0:
        return np.zeros(0)
    idx = np.arange(n)
    valid = ~np.isnan(cx)
    if valid.sum() == 0:
        return np.zeros(n)
    cxi = np.interp(idx, idx[valid], cx[valid])
    cyi = np.interp(idx, idx[valid], cy[valid])
    sp = np.zeros(n)
    sp[1:] = np.hypot(np.diff(cxi), np.diff(cyi))
    if smooth > 1 and n >= smooth:
        sp = np.convolve(sp, np.ones(smooth) / smooth, mode="same")
    return sp


def _openvino_model(weights: str) -> Optional[str]:
    """가중치의 OpenVINO 변환본 경로. 없으면 한 번 변환하고, 쓸 수 없으면 None."""
    if importlib.util.find_spec("openvino") is None:
        return None
    import torch
    if torch.cuda.is_available():
        return None  # GPU가 있으면 PyTorch가 낫다
    from ultralytics import YOLO
    path = os.path.splitext(weights)[0] + "_openvino_model"
    meta = os.path.join(path, "metadata.yaml")
    if os.path.exists(path):
        # 입력 크기가 고정된 변환본(사용자가 따로 만든 것)은 덮어쓰지 않고 건너뛴다
        if not os.path.exists(meta):
            return None
        with open(meta, encoding="utf-8") as f:
            return path if "dynamic: true" in f.read() else None
    return str(YOLO(weights).export(format="openvino", dynamic=True, verbose=False))


def load_detector(weights: str = "yolov8n.pt", backend: str = "auto"):
    """YOLO 검출기. auto = CPU에서 openvino가 설치돼 있으면 OpenVINO, 아니면 PyTorch."""
    from ultralytics import YOLO
    if backend == "auto":
        try:
            path = _openvino_model(weights)
        except Exception as e:  # 가속은 선택 사항 — 변환 실패가 분석을 막으면 안 된다
            print(f"      OpenVINO 사용 불가({e}) — PyTorch로 진행")
            path = None
        if path:
            return YOLO(path, task="detect")
    return YOLO(weights)


def track_speed_continuous(
    video: str,
    fps: int = 3,
    imgsz: int = 640,
    conf: float = 0.2,
    batch: int = 8,
    backend: str = "auto",
) -> Tuple[np.ndarray, np.ndarray]:
    """전체 영상을 다운샘플해 프레임별 최대면적(근거리 선수) 연속 속도 시계열 생성.

    윈도우별 독립 추적(track_player_speed)과 달리 전 영상 연속 신호 + 평활이라
    dwell 검출에 적합. 선택전략 비교 측정(540p/720p)에서 프레임별 최대면적이
    트랙ID 기반 선택을 모두 이김(AUC 0.71~0.72, dwell 정합 14/17).
    사람 미검출 영상도 0 속도 반환.

    속도 단위는 추론 해상도(긴 변 imgsz)의 픽셀/프레임이다. dwell 임계가 백분위 기반이라
    해상도 배율에는 영향받지 않는다. 디코딩(ffmpeg)과 추론은 동시에 진행된다.
    """
    model = load_detector(backend=backend)
    cx: List[float] = []
    cy: List[float] = []
    for frames in _batched(iter_frames(video, fps, imgsz), batch):
        for r in model(frames, classes=[0], conf=conf, imgsz=imgsz, verbose=False):
            b = r.boxes
            j = None
            if b is not None and len(b):
                xyxy = b.xyxy.cpu().numpy()
                j = select_near_player(xyxy, img_h=r.orig_shape[0])
            if j is None:
                cx.append(np.nan); cy.append(np.nan); continue
            x0, y0, x1, y1 = xyxy[j]
            cx.append((x0 + x1) / 2.0); cy.append((y0 + y1) / 2.0)
    sp = centroids_to_speed(np.asarray(cx), np.asarray(cy))
    t = np.arange(len(sp)) / float(fps)
    return t, sp


def track_player_speed(
    video: str,
    windows,
    fps: int = 6,
    imgsz: int = 640,
    conf: float = 0.2,
    work_dir: str = "work_yolo",
) -> Tuple[np.ndarray, np.ndarray]:
    """각 window(원본 초)별로 클립 추출→YOLO person 근거리선수 추적→원본 시간축 속도.

    사람이 한 명도 안 잡혀도(합성영상 등) 크래시 없이 0 속도를 반환한다.
    """
    from ultralytics import YOLO
    os.makedirs(work_dir, exist_ok=True)
    model = YOLO("yolov8n.pt")
    all_t: List[float] = []
    all_s: List[float] = []
    for wi, (ws, we) in enumerate(windows):
        dur = float(we) - float(ws)
        if dur <= 0:
            continue
        clip = os.path.join(work_dir, f"clip_{wi}.mp4")
        subprocess.run(build_clip_cmd(video, float(ws), dur, clip, fps=fps),
                       check=True, capture_output=True)
        cx: List[float] = []
        cy: List[float] = []
        for r in model(clip, stream=True, classes=[0], conf=conf, imgsz=imgsz, verbose=False):
            b = r.boxes
            if b is None or len(b) == 0:
                cx.append(np.nan); cy.append(np.nan); continue
            xyxy = b.xyxy.cpu().numpy()
            j = select_near_player(xyxy, img_h=r.orig_shape[0])
            if j is None:
                cx.append(np.nan); cy.append(np.nan); continue
            x0, y0, x1, y1 = xyxy[j]
            cx.append((x0 + x1) / 2.0); cy.append((y0 + y1) / 2.0)
        sp = centroids_to_speed(cx, cy)
        t = float(ws) + np.arange(len(sp)) / float(fps)
        all_t.extend(t.tolist()); all_s.extend(sp.tolist())
    return np.asarray(all_t), np.asarray(all_s)
