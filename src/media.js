/**
 * 媒体层：给图片算 CLIP 向量，存 `media.db`，按图找图。
 *
 * 为什么单独一层而不是塞进卡片层：卡片是文字，媒体是「这张图长什么样」，
 * 两边的检索方式完全不同（一个靠关键词，一个靠余弦距离），混在一起会互相拖累。
 *
 * 关键约束：
 *   1. **算向量不在这里做**。宿主进程是 Electron 的 node，加载不了 onnxruntime
 *      （签名 Team ID 冲突），所以向量由外部 Python 脚本算好、以 JSON 交进来。
 *      这一层只管存和查。
 *   2. 存的是**向量和指纹**，不是原图。原图要用 `keeps` 那层单独留。
 *   3. 检索失败一律降级成空结果，不抛。
 *
 * 表结构（media.db）：
 *   media(id INTEGER PK, path TEXT, sha256 TEXT UNIQUE, width INT, height INT,
 *         vec BLOB, source TEXT, note TEXT, at INT)
 *   向量固定 512 维 int8，512 字节一张。
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const VEC_DIMS = 512;
export const VEC_BYTES = VEC_DIMS;

export const MEDIA_DEFAULTS = Object.freeze({
  enabled: true,
  dbPath: '',
  /** 一次最多返回几张（按图搜的时候）。 */
  limit: 10,
  /** 余弦相似度低于这个就不算命中（0~1）。实测量化模型同图 1.000、同风格 0.90 上下。 */
  threshold: 0.86
});

/**
 * 把 config.json 里的 media 段收拾成最终形状。
 * 只认已知字段，打错的键直接丢掉——配置写错了不该把闸门开大或悄悄关掉。
 *
 * @param {object} raw     config.json 里的 media 段
 * @param {string} dataDir 数据目录（dbPath 留空时落这儿）
 */
export function resolveMediaConfig(raw = {}, dataDir = '') {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const dbPathRaw = typeof src.dbPath === 'string' ? src.dbPath.trim() : '';
  const limit = Number(src.limit);
  const threshold = Number(src.threshold);
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : MEDIA_DEFAULTS.enabled,
    dbPath: dbPathRaw !== '' ? dbPathRaw : join(dataDir === '' ? '' : dataDir, 'media.db'),
    limit: Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : MEDIA_DEFAULTS.limit,
    threshold: Number.isFinite(threshold)
      ? Math.max(0, Math.min(1, threshold))
      : MEDIA_DEFAULTS.threshold
  };
}

/** 把 float 数组压成 int8（-127..127）。CLIP 输出已经 L2 归一化，所以每维都在 -1..1。 */
export function packVector(values) {
  if (!Array.isArray(values) && !(values instanceof Float32Array)) return null;
  if (values.length !== VEC_DIMS) return null;
  const out = Buffer.alloc(VEC_BYTES);
  for (let i = 0; i < VEC_DIMS; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) return null;
    const q = Math.round(v * 127);
    out[i] = q > 127 ? 127 : q < -127 ? -127 : q;
  }
  return out;
}

/** int8 解开成 float。 */
export function unpackVector(blob) {
  if (!blob || blob.length !== VEC_BYTES) return null;
  const out = new Float32Array(VEC_DIMS);
  for (let i = 0; i < VEC_DIMS; i += 1) {
    const signed = blob[i] > 127 ? blob[i] - 256 : blob[i];
    out[i] = signed / 127;
  }
  return out;
}

/**
 * 余弦相似度。输入都当已归一化处理（CLIP 输出本来就是），所以直接点积。
 * 量化后不再是严格单位长度，这里顺手除一下模长，代价可以忽略。
 * @returns {number} -1..1，越大越像
 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** 把一批 (id, vec) 按与目标向量的相似度从高到低排，过滤掉低于阈值的。 */
export function rankBySimilarity(target, rows, { threshold = 0, limit = 10 } = {}) {
  if (!target) return [];
  const scored = [];
  for (const row of rows) {
    const vec = row.vec instanceof Float32Array ? row.vec : unpackVector(row.vec);
    if (!vec) continue;
    const score = cosine(target, vec);
    if (score < threshold) continue;
    scored.push({ ...row, vec: undefined, score: Number(score.toFixed(4)) });
  }
  scored.sort((x, y) => y.score - x.score);
  const cap = Math.max(1, Math.min(200, Number(limit) || 10));
  return scored.slice(0, cap);
}

/** node:sqlite 是 22.5+ 才有的。宿主 v24 够用，老 node 下整层降级。 */
async function openSqlite(path) {
  let mod;
  try {
    mod = await import('node:sqlite');
  } catch {
    return null;
  }
  if (typeof mod.DatabaseSync !== 'function') return null;
  try {
    // `new DatabaseSync(path, undefined)` 会抛 "options argument must be an object"
    return new mod.DatabaseSync(path, {});
  } catch {
    return null;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  vec BLOB NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_at ON media (at DESC);
`;

/**
 * 媒体层。
 *
 * @param {object} input
 * @param {string} input.dbPath  media.db 路径（空 = 用 config.dbPath）
 * @param {object} input.config  config.media 那段
 * @param {Function} input.log   (level, message) => void
 */
export function createMedia({ dbPath, config = MEDIA_DEFAULTS, log } = {}) {
  const cfg = { ...MEDIA_DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const path = typeof dbPath === 'string' && dbPath !== '' ? dbPath : cfg.dbPath;
  const warn = (message) => log?.('warn', `媒体层：${message}`);

  let db = null;

  return {
    get available() {
      return db !== null;
    },

    /** 打开库、建表。打不开就降级，别让整个插件起不来。 */
    async open() {
      if (!cfg.enabled) return false;
      if (path === '') {
        warn('没配 dbPath，整层跳过');
        return false;
      }
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        // 目录已经有了或者建不了，后面 open 会报
      }
      db = await openSqlite(path);
      if (db === null) {
        warn(`打不开 ${path}（node:sqlite 不可用或路径不对），媒体功能降级`);
        return false;
      }
      try {
        db.exec(SCHEMA);
      } catch (error) {
        warn(`建表失败 ${error instanceof Error ? error.message : String(error)}`);
        db = null;
        return false;
      }
      return true;
    },

    /** 这张图算过没有（sha256 命中就当算过，同一张图换了文件名也不会重复算）。 */
    has(sha256) {
      if (db === null || typeof sha256 !== 'string' || sha256 === '') return false;
      try {
        const row = db.prepare('SELECT id FROM media WHERE sha256 = ?').get(sha256);
        return Boolean(row);
      } catch {
        return false;
      }
    },

    /**
     * 存一张图。
     * @param {object} item {path, sha256, width, height, vector, source, note, at}
     * @returns {{ok:boolean, id?:number, code?:string}}
     */
    put(item = {}) {
      if (db === null) return { ok: false, code: 'unavailable' };
      const blob = packVector(item.vector);
      if (!blob) return { ok: false, code: 'bad_vector' };
      if (typeof item.sha256 !== 'string' || item.sha256 === '') return { ok: false, code: 'bad_sha256' };
      if (typeof item.path !== 'string' || item.path === '') return { ok: false, code: 'bad_path' };
      try {
        const existing = db.prepare('SELECT id FROM media WHERE sha256 = ?').get(item.sha256);
        if (existing) {
          db.prepare('UPDATE media SET path = ?, width = ?, height = ?, vec = ?, source = ?, note = ?, at = ? WHERE id = ?')
            .run(
              item.path,
              Number(item.width) || 0,
              Number(item.height) || 0,
              blob,
              typeof item.source === 'string' ? item.source : '',
              typeof item.note === 'string' ? item.note : '',
              Number(item.at) || Date.now(),
              existing.id
            );
          return { ok: true, id: Number(existing.id) };
        }
        const result = db.prepare('INSERT INTO media (path, sha256, width, height, vec, source, note, at) VALUES (?,?,?,?,?,?,?,?)')
          .run(
            item.path,
            item.sha256,
            Number(item.width) || 0,
            Number(item.height) || 0,
            blob,
            typeof item.source === 'string' ? item.source : '',
            typeof item.note === 'string' ? item.note : '',
            Number(item.at) || Date.now()
          );
        return { ok: true, id: Number(result.lastInsertRowid) };
      } catch (error) {
        return { ok: false, code: 'write_failed', message: error instanceof Error ? error.message : String(error) };
      }
    },

    /** 按目标向量找最像的几张。 */
    similar(vector, options = {}) {
      if (db === null) return [];
      const target = vector instanceof Float32Array ? vector : Float32Array.from(vector ?? []);
      if (target.length !== VEC_DIMS) return [];
      const limit = Number(options.limit) || cfg.limit;
      const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : cfg.threshold;
      let rows;
      try {
        rows = db.prepare('SELECT id, path, sha256, width, height, vec, source, note, at FROM media ORDER BY at DESC').all();
      } catch {
        return [];
      }
      return rankBySimilarity(target, rows, { threshold, limit });
    },

    /** 看一张：按 sha256 或 id。 */
    get(query = {}) {
      if (db === null) return null;
      const { sha256 = '', id = 0 } = query;
      try {
        const row = typeof sha256 === 'string' && sha256 !== ''
          ? db.prepare('SELECT id, path, sha256, width, height, source, note, at FROM media WHERE sha256 = ?').get(sha256)
          : db.prepare('SELECT id, path, sha256, width, height, source, note, at FROM media WHERE id = ?').get(Number(id) || 0);
        return row ?? null;
      } catch {
        return null;
      }
    },

    /** 删一张。找不到返回 false。 */
    forget(sha256) {
      if (db === null || typeof sha256 !== 'string' || sha256 === '') return false;
      try {
        const result = db.prepare('DELETE FROM media WHERE sha256 = ?').run(sha256);
        return Number(result.changes) > 0;
      } catch {
        return false;
      }
    },

    /** 现在有多少张、占多少字节、库文件多大。 */
    stat() {
      if (db === null) return { ok: false, code: 'unavailable' };
      try {
        const count = Number(db.prepare('SELECT COUNT(*) AS n FROM media').get()?.n ?? 0);
        const bytes = existsSync(path) ? Number(statSync(path).size) : 0;
        return { ok: true, count, bytes, vecBytes: count * VEC_BYTES, path };
      } catch {
        return { ok: false, code: 'stat_failed' };
      }
    },

    close() {
      try {
        db?.close();
      } catch {
        // 关不上就算了
      }
      db = null;
    }
  };
}
