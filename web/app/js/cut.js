// KEEP 구간만 이어붙인 mp4를 만든다 — 재인코딩 없이 압축 샘플을 그대로 옮긴다.
// 필요한 부분만 골라 읽으므로 원본 크기가 아니라 남길 길이에 비례해 걸린다.
// 영상은 키프레임에서만 시작할 수 있어 각 구간 앞이 직전 키프레임까지 조금 길어진다
// (포인트 앞을 잘라먹지 않는 방향).

const MEDIABUNNY = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/+esm';

// 출력 파일 조각 모음. 메모리에 통짜 버퍼를 잡지 않도록 Blob 조각으로 쌓고,
// 먹서가 나중에 앞부분(mdat 크기)을 고쳐 쓰면 그 조각만 갈아끼운다.
export class BlobParts {
  constructor() { this.parts = []; this.size = 0; } // {pos, blob}, pos 오름차순·빈틈 없음

  write(position, data) {
    const end = position + data.byteLength;
    if (position > this.size) throw new Error('출력 기록 순서 오류');
    const next = [];
    for (const p of this.parts) {
      const pEnd = p.pos + p.blob.size;
      if (pEnd <= position || p.pos >= end) { next.push(p); continue; }
      if (p.pos < position) next.push({ pos: p.pos, blob: p.blob.slice(0, position - p.pos) });
      if (pEnd > end) next.push({ pos: end, blob: p.blob.slice(end - p.pos) });
    }
    next.push({ pos: position, blob: new Blob([data]) });
    next.sort((a, b) => a.pos - b.pos);
    this.parts = next;
    this.size = Math.max(this.size, end);
  }

  toBlob(type) { return new Blob(this.parts.map((p) => p.blob), { type }); }
}

// 구간 시작을 키프레임으로 당긴 뒤 겹치는 구간을 합친다 (같은 샘플을 두 번 쓰지 않도록).
export async function snapSpans(segments, keyTimeAt) {
  const spans = [];
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    if (!(s.end > s.start)) continue;
    const start = await keyTimeAt(s.start);
    const last = spans[spans.length - 1];
    if (last && start < last.end) last.end = Math.max(last.end, s.end);
    else spans.push({ start, end: s.end });
  }
  return spans;
}

// HEVC 키프레임이 CRA면 BLA(뒤따르는 선행 프레임 없음)로 표시를 바꾼다. 중간에 이어붙인
// CRA는 디코더가 앞 구간의 연속으로 보고 프레임 순서를 잘못 매기기 때문 — 이음매 전용 표시가 BLA다.
export function craToBla(data, lengthSize) {
  const out = data.slice();
  for (let i = 0; i + lengthSize < out.length;) {
    let size = 0;
    for (let k = 0; k < lengthSize; k++) size = size * 256 + out[i + k];
    i += lengthSize;
    if (((out[i] >> 1) & 0x3f) === 21) out[i] = (out[i] & 0x81) | (18 << 1);
    i += size;
  }
  return out;
}

// 구간들이 실제로 덮는 시간 (겹침은 한 번만, 영상 끝에서 자름)
export function keptSeconds(segments, videoEnd = Infinity) {
  let sum = 0;
  let at = 0;
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    const end = Math.min(s.end, videoEnd);
    sum += Math.max(0, end - Math.max(s.start, at));
    at = Math.max(at, end);
  }
  return sum;
}

// segments: [{start, end}] (초). lead = 키프레임 때문에 KEEP보다 길어진 초.
// 반환: {blob, duration, lead, audio: 'ok'|'none'|'unsupported'}
export async function cutVideo(file, segments, { onProgress, mediabunny } = {}) {
  const mb = mediabunny || await import(MEDIABUNNY);
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  const vTrack = await input.getPrimaryVideoTrack();
  if (!vTrack) throw new Error('비디오 트랙 없음');
  const aTrack = await input.getPrimaryAudioTrack();
  const format = new mb.Mp4OutputFormat({ fastStart: false });

  const vCodec = await vTrack.getCodec();
  if (!vCodec || !format.getSupportedCodecs().includes(vCodec)) {
    throw new Error('지원하지 않는 비디오 코덱');
  }
  const aCodec = aTrack && await aTrack.getCodec();
  const withAudio = !!aCodec && format.getSupportedCodecs().includes(aCodec);

  const vSink = new mb.EncodedPacketSink(vTrack);
  const aSink = withAudio ? new mb.EncodedPacketSink(aTrack) : null;
  const firstKey = await vSink.getFirstKeyPacket();
  if (!firstKey) throw new Error('키프레임 없음');
  const keyAt = async (t) => await vSink.getKeyPacket(t, { verifyKeyPackets: true }) || firstKey;
  const spans = await snapSpans(segments, async (t) => (await keyAt(t)).timestamp);
  if (!spans.length) throw new Error('KEEP 구간이 없습니다');

  const parts = new BlobParts();
  const output = new mb.Output({
    format,
    target: new mb.StreamTarget(new WritableStream({
      write(chunk) { parts.write(chunk.position, chunk.data); },
    }), { chunked: true }),
  });
  const vSrc = new mb.EncodedVideoPacketSource(vCodec);
  output.addVideoTrack(vSrc, { rotation: await vTrack.getRotation() });
  const aSrc = withAudio ? new mb.EncodedAudioPacketSource(aCodec) : null;
  if (aSrc) output.addAudioTrack(aSrc);
  await output.start();

  const vMeta = { decoderConfig: await vTrack.getDecoderConfig() };
  const hvcC = vCodec === 'hevc' && vMeta.decoderConfig.description;
  const nalLength = hvcC
    ? (new Uint8Array(hvcC.buffer || hvcC, hvcC.byteOffset || 0)[21] & 3) + 1 : 0;
  const aMeta = withAudio ? { decoderConfig: await aTrack.getDecoderConfig() } : null;
  const total = spans.reduce((a, s) => a + s.end - s.start, 0);
  let out = 0;      // 출력 타임라인에서 다음 구간이 시작할 시각
  let aEnd = 0;     // 마지막으로 쓴 오디오의 끝 — 이음매에서 겹치지 않게
  let vFirst = true;
  let aFirst = true;

  for (const span of spans) {
    const key = await keyAt(span.start);
    const shift = out - key.timestamp;
    let vEnd = out;
    let aIter = null;
    let aNext = null;
    if (aSink) {
      const first = await aSink.getPacket(key.timestamp) || await aSink.getFirstPacket();
      aIter = first && aSink.packets(first)[Symbol.asyncIterator]();
      aNext = aIter && (await aIter.next()).value;
    }
    // 영상 시각 limit까지의 오디오를 쓴다 (두 트랙을 번갈아 써야 파일이 잘 섞인다).
    // 이음매마다 오디오에 틈이 생기면 플레이어에 따라 싱크 오차가 쌓이므로, 가장 가까운
    // 패킷부터 시작해 빈틈없이 잇는다 (오차는 구간마다 오디오 패킷 반 개 안팎이고 쌓이지 않는다).
    let joined = false;
    const pumpAudio = async (limit) => {
      while (aNext && aNext.timestamp + shift < limit) {
        const ts = aNext.timestamp + shift;
        const d = aNext.duration;
        if (joined || ts >= aEnd - d / 2) {
          joined = true;
          const at = ts - aEnd < d ? aEnd : ts;
          await aSrc.add(aNext.clone({ timestamp: at }), aFirst ? aMeta : undefined);
          aFirst = false;
          aEnd = at + d;
        }
        aNext = (await aIter.next()).value;
      }
    };
    for await (const p of vSink.packets(key)) {
      if (p.timestamp >= span.end) break;
      // 열린 GOP의 선행 프레임은 잘려 나간 앞 GOP를 참조하므로 버린다
      if (p.timestamp < key.timestamp) continue;
      const ts = p.timestamp + shift;
      const patch = { timestamp: ts };
      if (nalLength && p.timestamp === key.timestamp) patch.data = craToBla(p.data, nalLength);
      await vSrc.add(p.clone(patch), vFirst ? vMeta : undefined);
      vFirst = false;
      vEnd = Math.max(vEnd, ts + p.duration);
      if (p.type === 'key') {
        await pumpAudio(ts);
        if (onProgress) onProgress(Math.min(ts / total, 1));
      }
    }
    await pumpAudio(vEnd);
    if (aIter && aIter.return) await aIter.return();
    out = vEnd;
  }
  if (vFirst) throw new Error('잘라낼 영상 샘플이 없습니다');
  await output.finalize();
  if (onProgress) onProgress(1);
  return {
    blob: parts.toBlob('video/mp4'),
    duration: out,
    lead: Math.max(0, out - keptSeconds(segments, await vTrack.computeDuration())),
    audio: !aTrack ? 'none' : withAudio && !aFirst ? 'ok' : 'unsupported',
  };
}
