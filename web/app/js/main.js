// rally-cut 웹앱 V0.6 — 분석(오디오 온셋·군집) + 검수(탭 점프·keep 토글)
// + cuts.csv 내보내기/불러오기 + 컷 영상 출력. 기존 파라미터 고정 = Python CLI(audio-only)와 동일.
import { extractAudio } from './audio.js?v=3';
import { detectHits } from './dsp.js?v=3';
import { buildSegments, writeCutsCsv, readCuts, shortTc } from './segments.js?v=3';
import { cutVideo } from './cut.js?v=3';

const BUILD = 'v3';

const PARAMS = { maxGap: 3.0, minHits: 3, padPre: 1.5, padPost: 2.0, minDuration: 3.0 };
const MIN_KEEP = 8.0; // CLI audio-only 경로의 --min-keep-duration 기본값과 동일

const $ = (id) => document.getElementById(id);
let videoFile = null;
let segments = []; // {start, end, keep}
let hits = [];
let playUntil = null;
let activeRow = -1;
let cutFile = null; // 만들어 둔 컷 영상 (구간이 바뀌면 버린다)

function status(msg) { $('status').textContent = msg; }

// ---------- 분석 ----------
async function analyze() {
  $('analyze').disabled = true;
  try {
    status('오디오 추출 중…');
    const x = await extractAudio(videoFile, {
      log: (m) => status(m),
      onProgress: (done, total) =>
        status(`오디오 추출 중… ${Math.round(100 * done / total)}%`),
    });
    status('타구음 검출 중…');
    await new Promise((r) => setTimeout(r, 30)); // UI 갱신 양보
    hits = detectHits(x);
    status(`타격 ${hits.length}개 — 구간 묶는 중…`);
    const segs = buildSegments(hits, PARAMS);
    segments = segs.map((s) => ({ ...s, keep: s.end - s.start >= MIN_KEEP }));
    showSegments();
    summarize(`타격 ${hits.length}개 → 구간 ${segments.length}개`);
    status('분석 완료. 행을 탭하면 해당 구간을 재생합니다.');
  } catch (e) {
    console.error(e);
    status('분석 실패: ' + e.message);
  } finally {
    $('analyze').disabled = false;
  }
}

function summarize(prefix) {
  const kept = segments.filter((s) => s.keep);
  const kd = kept.reduce((a, s) => a + s.end - s.start, 0);
  const dur = $('video').duration || 0;
  $('summary').textContent =
    `${prefix ? prefix + ' / ' : ''}keep ${kept.length}개 ${shortTc(kd)}`
    + (dur ? ` (원본 ${shortTc(dur)}, ${Math.round(100 * (1 - kd / dur))}% 제거)` : '');
}

// ---------- 목록 ----------
function showSegments() {
  activeRow = -1;
  playUntil = null;
  renderList();
  $('exportBar').hidden = false;
  $('cutBar').hidden = false;
  dropCut();
}

function renderList() {
  const ul = $('list');
  ul.innerHTML = '';
  segments.forEach((seg, i) => {
    const li = document.createElement('li');
    li.className = seg.keep ? 'keep' : 'drop';
    li.dataset.i = i;

    const play = document.createElement('div');
    play.className = 'cell';
    play.innerHTML = `<b>#${i + 1}</b> ${shortTc(seg.start)}–${shortTc(seg.end)}`
      + `<span class="dur">${Math.round(seg.end - seg.start)}s</span>`;
    play.addEventListener('click', () => jumpPlay(i));

    const btn = document.createElement('button');
    btn.textContent = seg.keep ? 'KEEP' : 'CUT';
    btn.className = 'toggle';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      seg.keep = !seg.keep;
      li.className = (seg.keep ? 'keep' : 'drop') + (i === activeRow ? ' active' : '');
      btn.textContent = seg.keep ? 'KEEP' : 'CUT';
      summarize('');
      dropCut();
    });

    li.append(play, btn);
    ul.appendChild(li);
  });
}

function jumpPlay(i) {
  const v = $('video');
  const seg = segments[i];
  if (activeRow >= 0) {
    const prev = $('list').children[activeRow];
    if (prev) prev.classList.remove('active');
  }
  activeRow = i;
  $('list').children[i].classList.add('active');
  v.currentTime = seg.start;
  playUntil = seg.end;
  v.play();
}

$('video').addEventListener('timeupdate', () => {
  const v = $('video');
  if (playUntil !== null && v.currentTime >= playUntil) {
    v.pause();
    playUntil = null;
  }
});

$('analyze').addEventListener('click', analyze);

// ---------- 내보내기 ----------
function csvBlob() {
  return new Blob([writeCutsCsv(segments)], { type: 'text/csv' });
}

function csvName() {
  return 'cuts_' + (videoFile.name.replace(/\.[^.]+$/, '') || 'video') + '.csv';
}

$('dl').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(csvBlob());
  a.download = csvName();
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
});

$('share').addEventListener('click', async () => {
  const f = new File([csvBlob()], csvName(), { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch { /* 사용자 취소 */ }
  } else {
    status('이 환경은 공유 미지원(HTTP LAN 등) — 다운로드/복사를 사용하세요.');
  }
});

$('copy').addEventListener('click', async () => {
  const text = writeCutsCsv(segments);
  try {
    await navigator.clipboard.writeText(text);
    status('cuts.csv 내용을 클립보드에 복사했습니다.');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    status('cuts.csv 내용을 클립보드에 복사했습니다(폴백).');
  }
});

// ---------- 구간 불러오기 ----------
$('load').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = ''; // 같은 파일을 고쳐서 다시 고를 수 있게
  if (!f) return;
  try {
    segments = readCuts(await f.text());
    showSegments();
    summarize(`${f.name}: 구간 ${segments.length}개`);
    status('구간을 불러왔습니다. 행을 탭하면 해당 구간을 재생합니다.');
  } catch (err) {
    status('구간 불러오기 실패: ' + err.message);
  }
});

// ---------- 컷 영상 ----------
function dropCut() {
  cutFile = null;
  $('cutSave').hidden = true;
  $('cutShare').hidden = true;
}

$('cut').addEventListener('click', async () => {
  const kept = segments.filter((s) => s.keep);
  if (!kept.length) { status('KEEP 구간이 없습니다.'); return; }
  const src = videoFile;
  dropCut();
  const lock = [$('cut'), $('analyze'), $('file'), $('load'), ...$('list').querySelectorAll('.toggle')];
  lock.forEach((el) => { el.disabled = true; });
  try {
    status('컷 영상 만드는 중…');
    const r = await cutVideo(src, kept, {
      onProgress: (p) => status(`컷 영상 만드는 중… ${Math.round(100 * p)}%`),
    });
    cutFile = new File([r.blob], src.name.replace(/\.[^.]+$/, '') + '_cut.mp4', { type: 'video/mp4' });
    $('cutSave').hidden = false;
    $('cutShare').hidden = !(navigator.canShare && navigator.canShare({ files: [cutFile] }));
    status(`컷 영상 완성: ${shortTc(r.duration)}, ${(cutFile.size / 1048576).toFixed(0)}MB`
      + (r.lead >= 0.5 ? `, KEEP보다 ${r.lead.toFixed(1)}초 김 (키프레임 단위로 잘림)` : '')
      + (r.audio === 'unsupported' ? ' (이 오디오 형식은 옮길 수 없어 소리가 빠졌습니다)' : ''));
  } catch (e) {
    console.error(e);
    status('컷 영상 실패: ' + e.message);
  } finally {
    lock.forEach((el) => { el.disabled = false; });
  }
});

$('cutSave').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(cutFile);
  a.download = cutFile.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
});

$('cutShare').addEventListener('click', async () => {
  try { await navigator.share({ files: [cutFile] }); } catch { /* 사용자 취소 */ }
});

// ---------- 파일 선택 ----------
$('file').addEventListener('change', (e) => {
  videoFile = e.target.files[0] || null;
  if (!videoFile) return;
  $('video').src = URL.createObjectURL(videoFile);
  $('video').hidden = false;
  $('analyze').disabled = false;
  $('loadBtn').hidden = false;
  segments = [];
  $('list').innerHTML = '';
  $('exportBar').hidden = true;
  $('cutBar').hidden = true;
  dropCut();
  $('summary').textContent = '';
  status(`${videoFile.name} (${(videoFile.size / 1048576).toFixed(0)}MB) — [분석]을 누르세요.`);
});

window.addEventListener('error', (e) => status('오류: ' + e.message));
window.addEventListener('unhandledrejection',
  (e) => status('오류: ' + (e.reason && e.reason.message || e.reason)));

{
  const sm = document.querySelector('h1 small');
  if (sm) sm.textContent += ` · ${BUILD}`;
}
status(`영상 파일을 선택하세요. (build ${BUILD})`);
