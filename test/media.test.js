import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VEC_DIMS,
  MEDIA_DEFAULTS,
  resolveMediaConfig,
  packVector,
  unpackVector,
  cosine,
  rankBySimilarity,
  createMedia
} from '../src/media.js';

/** node:sqlite 是 22.5+ 才有的，老 node 下整层降级，跟 cards 一样只在那时跑完整断言。 */
const sqliteAvailable = await (async () => {
  try {
    const mod = await import('node:sqlite');
    return typeof mod.DatabaseSync === 'function';
  } catch {
    return false;
  }
})();

/** 造一个只在第 i 维是 1 的单位向量，方便算相似度。 */
function unitAt(i) {
  const v = new Float32Array(VEC_DIMS);
  v[i] = 1;
  return v;
}

test('resolveMediaConfig：默认值、bad 值夹取、dbPath 落数据目录', () => {
  const base = resolveMediaConfig({}, '/tmp/data');
  assert.equal(base.enabled, true);
  assert.equal(base.dbPath, '/tmp/data/media.db');
  assert.equal(base.limit, 10);
  assert.equal(base.threshold, 0.86);

  const wild = resolveMediaConfig(
    { enabled: false, dbPath: '/x/y.db', limit: 9999, threshold: 7 },
    '/tmp/data'
  );
  assert.equal(wild.enabled, false);
  assert.equal(wild.dbPath, '/x/y.db');
  assert.equal(wild.limit, 200);
  assert.equal(wild.threshold, 1);

  // 未知键丢掉，不认识的字段不该漏进来
  const junk = resolveMediaConfig({ nope: 1 }, '/tmp/data');
  assert.equal(junk.nope, undefined);
  assert.equal(MEDIA_DEFAULTS.threshold, 0.86);
});

test('packVector / unpackVector：512 维 int8 往返，量化误差在 1/127 内', () => {
  const v = new Float32Array(VEC_DIMS);
  for (let i = 0; i < VEC_DIMS; i += 1) v[i] = Math.sin(i) * 0.9;
  const blob = packVector(v);
  assert.equal(blob.length, VEC_DIMS);

  const back = unpackVector(blob);
  assert.equal(back.length, VEC_DIMS);
  for (let i = 0; i < VEC_DIMS; i += 1) {
    assert.ok(Math.abs(back[i] - v[i]) <= 1 / 127 + 1e-9, `第 ${i} 维超差`);
  }
});

test('packVector：维度不对、含 NaN 都返回 null', () => {
  assert.equal(packVector(new Float32Array(10)), null);
  assert.equal(packVector(null), null);
  const bad = new Float32Array(VEC_DIMS);
  bad[3] = Number.NaN;
  assert.equal(packVector(bad), null);
});

test('cosine：同向 1、正交 0、反向 -1', () => {
  const a = unitAt(0);
  assert.equal(Number(cosine(a, a).toFixed(4)), 1);
  assert.equal(Number(cosine(a, unitAt(1)).toFixed(4)), 0);
  const neg = new Float32Array(VEC_DIMS);
  neg[0] = -1;
  assert.equal(Number(cosine(a, neg).toFixed(4)), -1);
  assert.equal(cosine(a, null), 0);
});

test('rankBySimilarity：按分数倒序、过滤掉低于阈值的', () => {
  const target = unitAt(0);
  const rows = [
    { id: 1, vec: packVector(unitAt(0)) },
    { id: 2, vec: packVector(unitAt(1)) },
    { id: 3, vec: packVector((() => {
      const v = new Float32Array(VEC_DIMS);
      v[0] = 0.8;
      v[1] = 0.6;
      return v;
    })()) }
  ];
  const hit = rankBySimilarity(target, rows, { threshold: 0.5 });
  assert.equal(hit.length, 2);
  assert.equal(hit[0].id, 1);
  assert.equal(hit[0].score, 1);
  assert.equal(hit[1].id, 3);
  assert.equal(hit[0].vec, undefined, '返回里不该带向量本体');
});

test('createMedia：能开库、存、按 sha256 查、覆盖写、按图搜、删', { skip: !sqliteAvailable }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
  const media = createMedia({ dbPath: join(dir, 'media.db'), config: MEDIA_DEFAULTS });
  const opened = await media.open();
  assert.equal(opened, true);
  assert.equal(media.available, true);

  const vec = unitAt(0);
  const put1 = media.put({
    path: '/tmp/a.jpg',
    sha256: 'aaa',
    width: 100,
    height: 200,
    vector: vec,
    source: 'test'
  });
  assert.equal(put1.ok, true);
  assert.ok(put1.id > 0);

  assert.equal(media.has('aaa'), true);
  assert.equal(media.has('nope'), false);

  const got = media.get({ sha256: 'aaa' });
  assert.equal(got.path, '/tmp/a.jpg');
  assert.equal(got.width, 100);

  // 同一个 sha256 再存一次是覆盖，不新增
  const put2 = media.put({ path: '/tmp/a2.jpg', sha256: 'aaa', vector: vec });
  assert.equal(put2.ok, true);
  assert.equal(put2.id, put1.id);
  assert.equal(media.stat().count, 1);

  // 再塞一张不同方向的，搜的时候应该排第二
  media.put({ path: '/tmp/b.jpg', sha256: 'bbb', vector: unitAt(1) });

  const near = media.similar(vec, { threshold: 0.5, limit: 5 });
  assert.equal(near.length, 1, '正交那张不该命中 0.5 门槛');
  assert.equal(near[0].sha256, 'aaa');

  const all = media.similar(vec, { threshold: 0, limit: 5 });
  assert.equal(all.length, 2);
  assert.equal(all[0].sha256, 'aaa');

  assert.equal(media.forget('aaa'), true);
  assert.equal(media.forget('aaa'), false);
  assert.equal(media.stat().count, 1);

  media.close();
  assert.equal(media.available, false);
  rmSync(dir, { recursive: true, force: true });
});

test('createMedia：坏输入不写库，也不抛', { skip: !sqliteAvailable }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
  const media = createMedia({ dbPath: join(dir, 'media.db'), config: MEDIA_DEFAULTS });
  await media.open();

  assert.equal(media.put({ path: '/tmp/a.jpg', sha256: 'x', vector: [1, 2] }).code, 'bad_vector');
  assert.equal(media.put({ path: '', sha256: 'x', vector: unitAt(0) }).code, 'bad_path');
  assert.equal(media.put({ path: '/tmp/a.jpg', sha256: '', vector: unitAt(0) }).code, 'bad_sha256');
  assert.deepEqual(media.similar([1, 2]), []);
  assert.equal(media.get({ id: 999 }), null);

  media.close();
  rmSync(dir, { recursive: true, force: true });
});

test('createMedia：enabled=false 时不建库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
  const media = createMedia({ dbPath: join(dir, 'media.db'), config: { ...MEDIA_DEFAULTS, enabled: false } });
  assert.equal(await media.open(), false);
  assert.equal(media.available, false);
  assert.deepEqual(media.similar(unitAt(0)), []);
  rmSync(dir, { recursive: true, force: true });
});
