// 컷 출력·구간 불러오기의 순수 로직 점검. 사용: node web/app/test/cut.mjs
import assert from 'node:assert/strict';
import { BlobParts, craToBla, keptSeconds, snapSpans } from '../js/cut.js';
import { readCuts, writeCutsCsv } from '../js/segments.js';

// 2초 간격 키프레임: 시작은 앞으로만 당기고, 겹치면 합친다
const key = async (t) => Math.floor(t / 2) * 2;
assert.deepEqual(
  await snapSpans([{ start: 9, end: 12 }, { start: 1, end: 5 }, { start: 5.5, end: 7 }], key),
  [{ start: 0, end: 7 }, { start: 8, end: 12 }],
);
assert.equal(keptSeconds([{ start: 0, end: 4 }, { start: 3, end: 6 }, { start: 8, end: 20 }], 10), 8);

// 앞부분을 나중에 고쳐 써도 나머지 바이트는 그대로
const parts = new BlobParts();
parts.write(0, new Uint8Array([1, 2, 3, 4]));
parts.write(4, new Uint8Array([5, 6]));
parts.write(1, new Uint8Array([9, 9]));
assert.deepEqual([...new Uint8Array(await parts.toBlob('x/y').arrayBuffer())], [1, 9, 9, 4, 5, 6]);
assert.throws(() => parts.write(10, new Uint8Array(1)));

// CRA(21)만 BLA_N_LP(18)로, 다른 NAL은 그대로
const nal = (type) => [0, 0, 0, 3, type << 1, 1, 0xaa];
assert.deepEqual([...craToBla(new Uint8Array([...nal(39), ...nal(21)]), 4)], [...nal(39), ...nal(18)]);

// cuts.csv 왕복, JSON, 잘못된 입력
const segs = [{ start: 2.3, end: 5.7, keep: true }, { start: 65, end: 3661.25, keep: false }];
assert.deepEqual(readCuts('\uFEFF' + writeCutsCsv(segs).replace(/\n/g, '\r\n')), segs);
assert.deepEqual(readCuts('{"dur":9,"segments":[{"start":1,"end":2}]}'), [{ start: 1, end: 2, keep: true }]);
for (const bad of ['', 'a,b\n1,2', 'start,end,keep\n5,3,Y', 'start,end,keep\nx,3,Y', '{"segments":[]}']) {
  assert.throws(() => readCuts(bad));
}
console.log('ok');
