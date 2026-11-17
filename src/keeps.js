/**
 * 保留层：把「一件值得记住的事」连原件一起留下。
 *
 * 为什么平时不存原图：流水每天都在长，把每张图都抄一份等于给自己开了个网盘，
 * 而且真正要回看的，往往只有那么几件。所以这一层是**按事件手动触发的**，
 * 不接任何定时任务 —— 判断「这件事值不值得连原件留着」是判断，不写进代码。
 *
 * 为什么原件要跟卡片分开存：卡片是文字，recall 能查到就够；原件是大文件，
 * 得能按 id 直接摸到磁盘上那一份，还得能整条删掉。engram 里没有这种东西，
 * 也不该往里塞。
 *
 * 目录形状：
 *   <dir>/<keep-xxx>/keep.json     这件是什么、为什么留、里面有哪些文件
 *   <dir>/<keep-xxx>/<原文件名>     原件本体（重名自动加 -2）
 *
 * 清理只按 at 从旧到新删**未 pin** 的，pinned 是「这条不许自动动」。
 * 所有方法都不抛：读坏了当没有，写坏了返回 ok:false 并记一条 warn。
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { readJson, writeJsonAtomic } from './util.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

export const KEEPS_DEFAULTS = Object.freeze({
  enabled: true,
  /** 原件放哪儿。空 = `<dataDir>/keeps`。 */
  dir: '',
  /** 整个目录的字节上限，超了就从最旧的未 pin 条目开始删。 */
  maxBytes: 2 * GIB,
  /** 单次最多带多大的一个文件。 */
  maxItemBytes: 200 * MIB,
  /** 最多留几条。 */
  maxItems: 2000
});

function intOf(value, fallback, min, max) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

/** 夹取保留层配置。非对象输入走默认值，越界数值夹回区间。 */
export function resolveKeepsConfig(raw) {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : KEEPS_DEFAULTS.enabled,
    dir: typeof src.dir === 'string' ? src.dir : KEEPS_DEFAULTS.dir,
    maxBytes: intOf(src.maxBytes, KEEPS_DEFAULTS.maxBytes, 0, 50 * GIB),
    maxItemBytes: intOf(src.maxItemBytes, KEEPS_DEFAULTS.maxItemBytes, MIB, 2 * GIB),
    maxItems: intOf(src.maxItems, KEEPS_DEFAULTS.maxItems, 1, 100_000)
  };
}

/**
 * id 只允许是「我们自己生成的那一串」。
 * 目录名直接拿 id 拼路径，所以 `/`、`..` 一律挡在门外 —— 不然 forget 能删到别处去。
 */
function isSafeId(id) {
  return typeof id === 'string'
    && id !== ''
    && id !== '.'
    && id !== '..'
    && !id.includes('/')
    && !id.includes('\\')
    && !id.includes('..');
}

/** 递归量目录实际占多少字节（含 keep.json）。读不了的部分算 0。 */
function dirBytes(path) {
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      total += dirBytes(full);
    } else if (entry.isFile()) {
      try {
        total += statSync(full).size;
      } catch {
        // 量不到就当 0，别让一条坏文件毁了整次统计。
      }
    }
  }
  return total;
}

/** 流式算 sha256：单文件上限 200MiB，不整份读进内存。 */
async function sha256File(path) {
  const hash = createHash('sha256');
  const stream = createReadStream(path);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/** 重名时加 `-2`、`-3`……加在扩展名前面，`a.txt` → `a-2.txt`。 */
function uniqueName(dir, original, used) {
  const base = basename(original) === '' ? 'file' : basename(original);
  if (!used.has(base) && !existsSync(join(dir, base))) return base;
  const ext = extname(base);
  const stem = ext === '' ? base : base.slice(0, -ext.length);
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = `${stem}-${n}${ext}`;
    if (!used.has(candidate) && !existsSync(join(dir, candidate))) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/** 标题/为什么/标签里有一个命中就算。 */
function matchesQuery(item, query) {
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const hay = [item.title, item.why, ...tags]
    .filter((each) => typeof each === 'string')
    .join('\n')
    .toLowerCase();
  return hay.includes(query);
}

/**
 * 保留层。
 *
 * @param {object} input
 * @param {string} input.dir   原件根目录（空 = 用 config.dir）
 * @param {object} input.config config.keeps 那段
 * @param {Function} input.log  (level, message) => void
 */
export function createKeeps({ dir, config = KEEPS_DEFAULTS, log } = {}) {
  const cfg = resolveKeepsConfig(config);
  const root = typeof dir === 'string' && dir !== '' ? dir : cfg.dir;

  const warn = (message) => log?.('warn', `保留层：${message}`);

  /**
   * 扫一遍目录，只认读得出 keep.json 的条目。
   * 半写状态（目录建了、keep.json 还没落）在这里直接跳过 —— 那东西没有标题，
   * 列出来只会让人以为坏了。
   */
  function scanItems() {
    if (root === '') return [];
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const item = readJson(join(root, entry.name, 'keep.json'), null);
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string') continue;
      const at = Number(item.at);
      out.push({
        id: entry.name,
        item,
        at: Number.isFinite(at) ? at : 0,
        bytes: dirBytes(join(root, entry.name))
      });
    }
    return out;
  }

  /** 生成一个不撞车的 id。时间戳给了排序的直觉，随机尾巴防同一毫秒撞两次。 */
  function makeId() {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = `keep-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
      if (root === '' || !existsSync(join(root, id))) return id;
    }
    return `keep-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  }

  /** 删掉一个条目的整个目录；删不掉就记日志，返回值说明成没成。 */
  function removeDir(id) {
    try {
      rmSync(join(root, id), { recursive: true, force: true });
      return true;
    } catch (error) {
      warn(`删不掉 ${id}：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * 把总量压回限额内。
   *
   * 从最旧的开始删未 pin 的，删到不超为止。removed 是删了几条，bytes 是回收的字节数；
   * overflow 说明「删完了还是超」—— 那只能是 pinned 占满了，得人自己决定丢哪条。
   */
  function enforce() {
    try {
      const items = scanItems().sort((a, b) => a.at - b.at);
      let count = items.length;
      let total = items.reduce((sum, each) => sum + each.bytes, 0);
      let removed = 0;
      let freed = 0;
      for (const each of items) {
        if (count <= cfg.maxItems && total <= cfg.maxBytes) break;
        if (each.item.pinned === true) continue;
        if (!removeDir(each.id)) continue;
        count -= 1;
        total -= each.bytes;
        removed += 1;
        freed += each.bytes;
      }
      return {
        removed,
        bytes: freed,
        overflow: count > cfg.maxItems || total > cfg.maxBytes
      };
    } catch (error) {
      warn(`清理出错：${error instanceof Error ? error.message : String(error)}`);
      return { removed: 0, bytes: 0, overflow: false };
    }
  }

  /** 单个条目读一次；id 不安全、目录没有、keep.json 坏了都是 null。 */
  function getItem(id) {
    if (!isSafeId(id)) return null;
    try {
      const item = readJson(join(root, id, 'keep.json'), null);
      return item !== null && typeof item === 'object' ? item : null;
    } catch (error) {
      warn(`读不出来 ${id}：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  const api = {
    /** 根目录，工具描述里要告诉人原件落在哪。 */
    dir: root,

    stat() {
      const items = scanItems();
      return {
        dir: root,
        items: items.length,
        bytes: items.reduce((sum, each) => sum + each.bytes, 0),
        maxBytes: cfg.maxBytes,
        maxItems: cfg.maxItems
      };
    },

    list({ limit = 50, query = '' } = {}) {
      try {
        const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
        let items = scanItems().sort((a, b) => b.at - a.at);
        if (needle !== '') items = items.filter((each) => matchesQuery(each.item, needle));
        const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : 0;
        if (max > 0) items = items.slice(0, max);
        return items.map((each) => each.item);
      } catch (error) {
        warn(`列不出来：${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    },

    get(id) {
      return getItem(id);
    },

    forget(id) {
      if (!isSafeId(id)) return { ok: false, code: 'not_found' };
      if (getItem(id) === null) return { ok: false, code: 'not_found' };
      const bytes = dirBytes(join(root, id));
      if (!removeDir(id)) return { ok: false, code: 'remove_failed' };
      return { ok: true, removed: bytes };
    },

    /**
     * 收一条。
     *
     * 先把目录建出来、文件复制完，最后才写 keep.json —— 这样中途挂掉留下的是一个
     * 「没有 keep.json 的目录」，list/stat 会跳过它，不会当成一条坏条目挂在列表里。
     * 但复制失败的这次会主动把半截目录删掉，免得越积越多。
     */
    async put({ title, why, files = [], source = '', at = Date.now(), pinned = false, tags = [] } = {}) {
      const heading = typeof title === 'string' ? title.trim() : '';
      if (heading === '') return { ok: false, code: 'bad_title' };
      const wanted = Array.isArray(files)
        ? files.filter((each) => typeof each === 'string' && each.trim() !== '').map((each) => each.trim())
        : [];
      if (wanted.length === 0) return { ok: false, code: 'no_files' };
      if (root === '') return { ok: false, code: 'bad_dir' };

      const id = makeId();
      const target = join(root, id);
      const abort = (code, path) => {
        removeDir(id);
        return { ok: false, code, ...(typeof path === 'string' ? { path } : {}) };
      };

      try {
        mkdirSync(target, { recursive: true });
      } catch (error) {
        warn(`建目录失败 ${target}：${error instanceof Error ? error.message : String(error)}`);
        return { ok: false, code: 'write_failed' };
      }

      const saved = [];
      const used = new Set();
      let bytes = 0;
      for (const path of wanted) {
        let stat;
        try {
          stat = statSync(path);
        } catch {
          return abort('file_missing', path);
        }
        if (!stat.isFile()) return abort('file_missing', path);
        if (stat.size > cfg.maxItemBytes) return abort('file_too_big', path);
        const name = uniqueName(target, path, used);
        try {
          copyFileSync(path, join(target, name));
          saved.push({ name, originalPath: path, bytes: stat.size, sha256: await sha256File(join(target, name)) });
        } catch (error) {
          warn(`复制失败 ${path}：${error instanceof Error ? error.message : String(error)}`);
          return abort('copy_failed', path);
        }
        used.add(name);
        bytes += stat.size;
      }

      const item = {
        id,
        at: Number.isFinite(Number(at)) ? Number(at) : Date.now(),
        title: heading,
        why: typeof why === 'string' ? why.trim() : '',
        source: typeof source === 'string' ? source.trim() : '',
        pinned: pinned === true,
        tags: Array.isArray(tags)
          ? tags.filter((each) => typeof each === 'string').map((each) => each.trim()).filter((each) => each !== '')
          : [],
        files: saved,
        bytes
      };

      if (!writeJsonAtomic(join(target, 'keep.json'), item)) {
        warn(`写 keep.json 失败 ${id}`);
        return abort('write_failed');
      }

      enforce();
      return { ok: true, item };
    },

    enforce
  };

  return api;
}
