import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KEEPS_DEFAULTS, createKeeps, resolveKeepsConfig } from '../src/keeps.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'muri-memory-keeps-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 建一个保留层，根目录放在临时目录下的 keeps/。 */
function makeKeeps(dir, config = {}) {
  return createKeeps({ dir: join(dir, 'keeps'), config: resolveKeepsConfig(config) });
}

/** 写一个源文件，返回路径。 */
function sourceFile(dir, name, body = 'hello') {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

function sha256(body) {
  return createHash('sha256').update(body).digest('hex');
}

test('默认配置：开着、目录空、2GiB 总量、200MiB 单文件、两千条', () => {
  assert.deepEqual(resolveKeepsConfig({}), {
    enabled: true,
    dir: '',
    maxBytes: 2 * GIB,
    maxItemBytes: 200 * MIB,
    maxItems: 2000
  });
});

test('非对象输入走默认值', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    assert.deepEqual(resolveKeepsConfig(bad), resolveKeepsConfig({}));
  }
});

test('越界的数字被夹回区间，垃圾值回落默认', () => {
  assert.equal(resolveKeepsConfig({ maxBytes: -1 }).maxBytes, 0);
  assert.equal(resolveKeepsConfig({ maxBytes: 999 * GIB }).maxBytes, 50 * GIB);
  assert.equal(resolveKeepsConfig({ maxItemBytes: 1 }).maxItemBytes, MIB);
  assert.equal(resolveKeepsConfig({ maxItemBytes: 999 * GIB }).maxItemBytes, 2 * GIB);
  assert.equal(resolveKeepsConfig({ maxItems: 0 }).maxItems, 1);
  assert.equal(resolveKeepsConfig({ maxItems: 999999 }).maxItems, 100000);
  assert.equal(resolveKeepsConfig({ maxItems: 'abc' }).maxItems, KEEPS_DEFAULTS.maxItems);
});

test('enabled 只认布尔', () => {
  assert.equal(resolveKeepsConfig({ enabled: false }).enabled, false);
  assert.equal(resolveKeepsConfig({ enabled: 'false' }).enabled, true);
});

test('put 成功：目录形状对、keep.json 字段齐、sha256 跟源文件一致', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    const src = sourceFile(dir, 'song.txt', '一段歌词');
    const result = await keeps.put({
      title: '那天听到的歌',
      why: '她单曲循环了一晚上',
      files: [src],
      source: 'qq:c2c:abc',
      at: 1_700_000_000_000,
      tags: ['歌', '晚上']
    });

    assert.equal(result.ok, true);
    const item = result.item;
    assert.match(item.id, /^keep-[0-9a-z]+-[0-9a-f]{4}$/);
    assert.equal(item.title, '那天听到的歌');
    assert.equal(item.why, '她单曲循环了一晚上');
    assert.equal(item.source, 'qq:c2c:abc');
    assert.equal(item.at, 1_700_000_000_000);
    assert.equal(item.pinned, false);
    assert.deepEqual(item.tags, ['歌', '晚上']);
    assert.equal(item.files.length, 1);
    assert.equal(item.files[0].name, 'song.txt');
    assert.equal(item.files[0].originalPath, src);
    assert.equal(item.files[0].bytes, Buffer.byteLength('一段歌词'));
    assert.equal(item.files[0].sha256, sha256('一段歌词'));
    assert.equal(item.bytes, Buffer.byteLength('一段歌词'));

    // 目录结构：<dir>/<id>/keep.json + 原件
    const itemDir = join(dir, 'keeps', item.id);
    assert.ok(existsSync(join(itemDir, 'keep.json')));
    assert.ok(existsSync(join(itemDir, 'song.txt')));
    assert.equal(readFileSync(join(itemDir, 'song.txt'), 'utf8'), '一段歌词');
    assert.deepEqual(JSON.parse(readFileSync(join(itemDir, 'keep.json'), 'utf8')), item);

    // 原件是复制不是移动：源文件还在
    assert.ok(existsSync(src));
  });
});

test('put 失败：没标题', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    const src = sourceFile(dir, 'a.txt');
    assert.equal((await keeps.put({ title: '  ', files: [src] })).code, 'bad_title');
    assert.equal((await keeps.put({ files: [src] })).code, 'bad_title');
    // 校验没过的这次连目录都不该建
    assert.equal(existsSync(join(dir, 'keeps')), false);
  });
});

test('put 失败：没文件', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    assert.equal((await keeps.put({ title: '空的' })).code, 'no_files');
    assert.equal((await keeps.put({ title: '空的', files: [] })).code, 'no_files');
    assert.equal((await keeps.put({ title: '空的', files: ['  '] })).code, 'no_files');
  });
});

test('put 失败：文件不存在 / 太大，而且不留半截目录', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir, { maxItemBytes: 1 });
    const missing = await keeps.put({ title: 'x', files: [join(dir, 'there-is-no-such-file')] });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'file_missing');
    assert.match(missing.path, /there-is-no-such-file/);

    // maxItemBytes 的下限是 1MiB，所以「太大」得真造一个超过 1MiB 的文件
    const big = sourceFile(dir, 'big.txt', 'x'.repeat(MIB + 1));
    const tooBig = await keeps.put({ title: 'x', files: [big] });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.code, 'file_too_big');
    assert.equal(tooBig.path, big);

    // 失败的这次把自己建的目录删掉了
    assert.equal(readdirSync(join(dir, 'keeps')).length, 0);
  });
});

test('同名文件自动改名，不覆盖先来的', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    const one = sourceFile(join(dir, 'one'), 'same.txt', '第一份');
    const two = sourceFile(join(dir, 'two'), 'same.txt', '第二份');
    const result = await keeps.put({ title: '重名', files: [one, two] });
    assert.equal(result.ok, true);
    const names = result.item.files.map((file) => file.name);
    assert.deepEqual(names, ['same.txt', 'same-2.txt']);
    const itemDir = join(dir, 'keeps', result.item.id);
    assert.equal(readFileSync(join(itemDir, 'same.txt'), 'utf8'), '第一份');
    assert.equal(readFileSync(join(itemDir, 'same-2.txt'), 'utf8'), '第二份');
  });
});

test('list 按 at 倒序，query 能命中 title / why / tags', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    const src = sourceFile(dir, 'a.txt');
    await keeps.put({ title: '第一件', why: '旧事', files: [src], at: 1000, tags: ['alpha'] });
    await keeps.put({ title: '第二件', why: '新事', files: [src], at: 3000, tags: ['beta'] });
    await keeps.put({ title: '第三件', why: '中间', files: [src], at: 2000, tags: ['gamma'] });

    assert.deepEqual(keeps.list().map((item) => item.title), ['第二件', '第三件', '第一件']);
    assert.deepEqual(keeps.list({ limit: 1 }).map((item) => item.title), ['第二件']);

    // title
    assert.deepEqual(keeps.list({ query: '第三' }).map((item) => item.title), ['第三件']);
    // why
    assert.deepEqual(keeps.list({ query: '旧事' }).map((item) => item.title), ['第一件']);
    // tags
    assert.deepEqual(keeps.list({ query: 'BETA' }).map((item) => item.title), ['第二件']);
    assert.deepEqual(keeps.list({ query: '什么都没有' }), []);
  });
});

test('get / forget：查得到、删得掉', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    const src = sourceFile(dir, 'a.txt', 'abc');
    const item = (await keeps.put({ title: '留下的', files: [src] })).item;

    assert.equal(keeps.get(item.id).title, '留下的');

    const forgotten = keeps.forget(item.id);
    assert.equal(forgotten.ok, true);
    assert.ok(forgotten.removed >= Buffer.byteLength('abc'), 'removed 是回收的字节数');
    assert.equal(keeps.get(item.id), null);
    assert.equal(readdirSync(join(dir, 'keeps')).length, 0);

    assert.deepEqual(keeps.forget(item.id), { ok: false, code: 'not_found' });
  });
});

test('get 挡住目录穿越', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    // 保留目录旁边摆一份「别处的 keep.json」，穿出去就能读到它
    mkdirSync(join(dir, 'outside'), { recursive: true });
    writeFileSync(join(dir, 'outside', 'keep.json'), JSON.stringify({ id: 'outside', title: '不该读到' }));

    for (const bad of ['../outside', 'a/b', '..', '.', '', '..\\outside']) {
      assert.equal(keeps.get(bad), null, `${bad} 应该被挡住`);
      assert.deepEqual(keeps.forget(bad), { ok: false, code: 'not_found' });
    }
    assert.ok(existsSync(join(dir, 'outside', 'keep.json')), '别处那份没被删掉');
  });
});

test('enforce：超 maxItems 就删最旧的未 pin，pinned 不动', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir, { maxItems: 2 });
    const src = sourceFile(dir, 'a.txt');
    const oldest = (await keeps.put({ title: '最旧', files: [src], at: 1000 })).item;
    const pinned = (await keeps.put({ title: '钉住', files: [src], at: 2000, pinned: true })).item;
    const newest = (await keeps.put({ title: '最新', files: [src], at: 3000 })).item;

    // 第三次 put 之后自动清了一次：最旧那条被删，pinned 和最新的都在
    const ids = keeps.list().map((item) => item.id);
    assert.deepEqual(ids, [newest.id, pinned.id]);
    assert.equal(keeps.get(oldest.id), null);
    assert.equal(keeps.get(pinned.id).title, '钉住');
  });
});

test('enforce：只剩 pinned 还超，overflow=true', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir, { maxItems: 1 });
    const src = sourceFile(dir, 'a.txt');
    await keeps.put({ title: '钉一', files: [src], at: 1000, pinned: true });
    await keeps.put({ title: '钉二', files: [src], at: 2000, pinned: true });

    assert.equal(keeps.list().length, 2, 'pinned 不会被自动删');
    const result = keeps.enforce();
    assert.equal(result.removed, 0);
    assert.equal(result.overflow, true);
  });
});

test('enforce：超 maxBytes 也照样清，回到限额内就停', async () => {
  await withTempDir(async (dir) => {
    const src = sourceFile(dir, 'a.txt', 'x'.repeat(80));
    // 先按不限总量放三条，量出每条实际占多少（含 keep.json），再按「能装两条」设限额。
    const loose = makeKeeps(dir);
    await loose.put({ title: '一', files: [src], at: 1000 });
    await loose.put({ title: '二', files: [src], at: 2000 });
    await loose.put({ title: '三', files: [src], at: 3000 });
    const perItem = Math.ceil(loose.stat().bytes / 3);

    const keeps = makeKeeps(dir, { maxBytes: Math.floor(perItem * 2.5) });
    const result = keeps.enforce();
    assert.equal(result.removed, 1, '只删最旧的那条，够用就停');
    assert.ok(result.bytes > 0);
    assert.equal(result.overflow, false);
    assert.deepEqual(keeps.list().map((item) => item.title), ['三', '二']);
    assert.ok(keeps.stat().bytes <= Math.floor(perItem * 2.5));
  });
});

test('stat：条目数、总字节、限额都报出来', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir, { maxItems: 7, maxBytes: 123456 });
    const src = sourceFile(dir, 'a.txt', 'abcdef');
    await keeps.put({ title: '一', files: [src] });

    const stat = keeps.stat();
    assert.equal(stat.dir, join(dir, 'keeps'));
    assert.equal(stat.items, 1);
    assert.equal(stat.maxItems, 7);
    assert.equal(stat.maxBytes, 123456);
    assert.ok(stat.bytes >= 6, '至少算上原件的字节');
    assert.ok(stat.bytes > 6, 'keep.json 也算进去');
  });
});

test('半写状态（目录里没 keep.json 或坏掉）不炸，list/stat 跳过', async () => {
  await withTempDir(async (dir) => {
    const keeps = makeKeeps(dir);
    mkdirSync(join(dir, 'keeps', 'keep-half-done'), { recursive: true });
    writeFileSync(join(dir, 'keeps', 'keep-half-done', 'a.txt'), '写了一半');

    mkdirSync(join(dir, 'keeps', 'keep-broken'), { recursive: true });
    writeFileSync(join(dir, 'keeps', 'keep-broken', 'keep.json'), '{ 这不是 json');

    // 顶层还散着一个文件，也不该被当成条目
    writeFileSync(join(dir, 'keeps', 'stray.txt'), 'x');

    assert.deepEqual(keeps.list(), []);
    assert.equal(keeps.stat().items, 0);
    assert.equal(keeps.get('keep-half-done'), null);
    assert.deepEqual(keeps.forget('keep-half-done'), { ok: false, code: 'not_found' });
    // enforce 也不该抛
    assert.equal(keeps.enforce().removed, 0);
  });
});

test('目录还不存在时（一次都没 put 过）也能用', async () => {
  await withTempDir(async (dir) => {
    const keeps = createKeeps({ dir: join(dir, 'nope', 'keeps'), config: resolveKeepsConfig({}) });
    assert.deepEqual(keeps.list(), []);
    assert.equal(keeps.stat().items, 0);
    assert.equal(keeps.get('keep-x-y'), null);
    assert.equal(keeps.enforce().overflow, false);
    assert.equal(existsSync(join(dir, 'nope', 'keeps')), false, '只读不该顺手建目录');
  });
});

test('写不进去的时候不抛，返回 ok:false', async () => {
  await withTempDir(async (dir) => {
    // 把「保留目录」这个位置先占成一个普通文件，建目录必然失败
    writeFileSync(join(dir, 'keeps'), 'not a dir');
    const keeps = createKeeps({ dir: join(dir, 'keeps'), config: resolveKeepsConfig({}) });
    const src = sourceFile(dir, 'a.txt');
    const result = await keeps.put({ title: 'x', files: [src] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'write_failed');
    assert.equal(statSync(join(dir, 'keeps')).isFile(), true, '占位的文件没被弄坏');
  });
});
