"""cuts.csv의 keep 구간을 720p로 잘라 이어붙인다."""
import os
import tempfile
from typing import List
from .cutlist import CutRow
from .ffmpeg_run import run_ffmpeg

# 한 ffmpeg 명령에 여는 입력(=구간) 수 상한. 구간마다 디코더가 하나씩 떠서 메모리를 쓴다
# (1080p60 실측: 8구간 약 0.7GB, 40구간 약 2.6GB) — 넘으면 묶음으로 나눠 렌더한다.
MAX_INPUTS = 8


def _kept(rows: List[CutRow]) -> List[CutRow]:
    kept = [r for r in rows if r.keep and r.end > r.start]
    if not kept:
        raise ValueError("no kept segments to render")
    return kept


def build_render_cmd(src: str, kept_rows: List[CutRow], dst: str,
                     height: int = 720, crf: int = 23,
                     audio_args: List[str] = None) -> List[str]:
    """구간마다 -ss로 탐색해 여는 입력을 concat — 버리는 구간은 디코딩하지 않는다."""
    rows = _kept(kept_rows)
    inputs: List[str] = []
    parts: List[str] = []
    labels: List[str] = []
    for i, r in enumerate(rows):
        inputs += ["-ss", f"{r.start:.3f}", "-t", f"{r.end - r.start:.3f}", "-i", src]
        parts.append(f"[{i}:v]setpts=PTS-STARTPTS,scale=-2:{height}[v{i}]")
        parts.append(f"[{i}:a]asetpts=PTS-STARTPTS[a{i}]")
        labels.append(f"[v{i}][a{i}]")
    concat = "".join(labels) + f"concat=n={len(rows)}:v=1:a=1[outv][outa]"
    return [
        "ffmpeg", "-y", *inputs,
        "-filter_complex", ";".join(parts + [concat]),
        "-map", "[outv]", "-map", "[outa]",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
        *(audio_args or ["-c:a", "aac", "-b:a", "128k"]),
        "-movflags", "+faststart",
        dst,
    ]


def build_join_cmd(list_path: str, dst: str) -> List[str]:
    """묶음 파일들을 잇는다 — 비디오는 복사, 오디오(PCM)만 여기서 한 번 AAC로 인코딩."""
    return [
        "ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", list_path,
        "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart",
        dst,
    ]


def render(src: str, rows: List[CutRow], dst: str,
           height: int = 720, crf: int = 23) -> str:
    kept = _kept(rows)
    if len(kept) <= MAX_INPUTS:
        run_ffmpeg(build_render_cmd(src, kept, dst, height=height, crf=crf))
        return dst
    out_dir = os.path.dirname(os.path.abspath(dst))
    with tempfile.TemporaryDirectory(prefix=".rally_cut_", dir=out_dir) as tmp:
        names = []
        for n, i in enumerate(range(0, len(kept), MAX_INPUTS)):
            # 묶음 오디오는 PCM: AAC로 나누면 이음매마다 인코더 지연이 끼어든다
            name = f"part{n:03d}.mov"
            run_ffmpeg(build_render_cmd(
                src, kept[i:i + MAX_INPUTS], os.path.join(tmp, name),
                height=height, crf=crf, audio_args=["-c:a", "pcm_s16le"]))
            names.append(name)
        list_path = os.path.join(tmp, "parts.txt")
        with open(list_path, "w", encoding="utf-8") as f:
            f.writelines(f"file '{name}'\n" for name in names)
        run_ffmpeg(build_join_cmd(list_path, dst))
    return dst
