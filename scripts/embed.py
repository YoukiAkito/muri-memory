#!/usr/bin/env python3
"""给图片算 CLIP 向量，写进 media.db，或者按图找图。

为什么是 Python：宿主进程是 Electron 的 node，加载 onnxruntime 会报
`code signature ... different Team IDs`，sharp 也一样。这条路上真正能跑的只有
独立的 Python 解释器。

用法：
    python embed.py setup                     # 建 venv、下模型（只跑一次）
    python embed.py embed <图片路径>            # 算一张，打印 JSON 向量
    python embed.py index <目录或文件> [--limit N]   # 批量入库
    python embed.py similar <图片路径> [--limit N]   # 按图找最像的
    python embed.py stat                      # 库里有多少张

media.db 直接由这个脚本写（Python 自带 sqlite3），节点那边只读不写。
"""
import argparse
import hashlib
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

VEC_DIMS = 512
MODEL_REPO = "Xenova/clip-vit-base-patch32"
MIRROR = "https://hf-mirror.com"
HOME = Path.home()
DEFAULT_DB = HOME / ".dsh" / "memory" / "media.db"
DEFAULT_MODEL_DIR = HOME / ".dsh" / "memory" / "clip"
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"}

SCHEMA = """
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
"""


def db_path():
    return Path(os.environ.get("DSH_MEDIA_DB", DEFAULT_DB))


def model_dir():
    return Path(os.environ.get("DSH_CLIP_DIR", DEFAULT_MODEL_DIR))


def connect():
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.executescript(SCHEMA)
    return conn


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def pack(vector):
    """float -> int8。CLIP 输出已 L2 归一化，每维在 -1..1。"""
    out = bytearray(VEC_DIMS)
    for i, v in enumerate(vector):
        q = max(-127, min(127, round(float(v) * 127)))
        out[i] = q & 0xFF
    return bytes(out)


def unpack(blob):
    return [(b - 256 if b > 127 else b) / 127.0 for b in blob]


def cosine(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    na = sum(x * x for x in a) ** 0.5
    nb = sum(y * y for y in b) ** 0.5
    if na == 0 or nb == 0:
        return 0.0
    return float(dot / (na * nb))


# ---------------------------------------------------------------- setup

def cmd_setup(_args):
    """建 venv 并下模型。已经齐了就直接说一声。"""
    import subprocess

    venv = Path(os.environ.get("DSH_CLIP_VENV", str(HOME / ".dsh" / "memory" / "clipvenv")))
    py = venv / "bin" / "python"
    if not py.exists():
        print(f"建 venv：{venv}")
        subprocess.check_call([sys.executable, "-m", "venv", str(venv)])
        subprocess.check_call([str(py), "-m", "pip", "install", "-q", "onnxruntime", "pillow", "numpy"])
    mdir = model_dir()
    mdir.mkdir(parents=True, exist_ok=True)
    target = mdir / "vision_model_quantized.onnx"
    if not target.exists() or target.stat().st_size < 80_000_000:
        print(f"下模型到 {target}（约 85MB，走 hf-mirror）")
        url = f"{MIRROR}/{MODEL_REPO}/resolve/main/onnx/vision_model_quantized.onnx"
        subprocess.check_call(["curl", "-sL", "--retry", "3", "-o", str(target), url])
    for name in ("preprocessor_config.json", "config.json"):
        dest = mdir / name
        if not dest.exists():
            subprocess.check_call(["curl", "-sL", "-o", str(dest), f"{MIRROR}/{MODEL_REPO}/resolve/main/{name}"])
    print(json.dumps({"ok": True, "python": str(py), "model": str(target),
                      "bytes": target.stat().st_size}, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------- 模型

_SESSION = None
_PREPROC = None


def load_model():
    global _SESSION, _PREPROC
    if _SESSION is not None:
        return _SESSION, _PREPROC
    import onnxruntime as ort
    import json as _json

    mdir = model_dir()
    onnx_path = mdir / "vision_model_quantized.onnx"
    if not onnx_path.exists():
        raise SystemExit("模型不在，先跑：embed.py setup")
    pre = _json.loads((mdir / "preprocessor_config.json").read_text())
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4  # 实测 4 线程最快：0.081 秒/张
    _SESSION = ort.InferenceSession(str(onnx_path), opts, providers=["CPUExecutionProvider"])
    _PREPROC = pre
    return _SESSION, _PREPROC


def embed_one(path):
    from PIL import Image
    import numpy as np

    sess, pre = load_model()
    size = pre.get("crop_size", 224)
    if isinstance(size, dict):
        size = size.get("height", 224)
    mean = np.array(pre["image_mean"], dtype=np.float32)
    std = np.array(pre["image_std"], dtype=np.float32)

    im = Image.open(path).convert("RGB")
    w, h = im.size
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    im = im.crop((left, top, left + side, top + side)).resize((size, size), Image.BICUBIC)
    arr = np.asarray(im, dtype=np.float32) / 255.0
    arr = (arr - mean) / std
    arr = arr.transpose(2, 0, 1)[None, ...]

    out = sess.run(None, {sess.get_inputs()[0].name: arr})[0][0]
    norm = float(np.linalg.norm(out))
    if norm > 0:
        out = out / norm
    return [float(x) for x in out], w, h


# ---------------------------------------------------------------- 命令

def iter_images(target, limit=0):
    p = Path(target).expanduser()
    if p.is_file():
        yield p
        return
    n = 0
    for root, _dirs, files in os.walk(p):
        for name in sorted(files):
            if Path(name).suffix.lower() in IMAGE_EXTS:
                yield Path(root) / name
                n += 1
                if limit and n >= limit:
                    return


def cmd_embed(args):
    path = Path(args.target).expanduser()
    vec, w, h = embed_one(path)
    print(json.dumps({"ok": True, "path": str(path), "width": w, "height": h,
                      "sha256": sha256_of(path), "vector": [round(float(x), 5) for x in vec]},
                     ensure_ascii=False))
    return 0


def cmd_index(args):
    conn = connect()
    added = skipped = failed = 0
    for path in iter_images(args.target, args.limit):
        try:
            sha = sha256_of(path)
            row = conn.execute("SELECT id FROM media WHERE sha256 = ?", (sha,)).fetchone()
            if row:
                skipped += 1
                continue
            vec, w, h = embed_one(path)
            conn.execute(
                "INSERT INTO media (path, sha256, width, height, vec, source, note, at) VALUES (?,?,?,?,?,?,?,?)",
                (str(path), sha, w, h, pack(vec), args.source or "", "", int(time.time() * 1000)),
            )
            conn.commit()
            added += 1
            print(f"  + {path.name}", flush=True)
        except Exception as exc:  # 一张坏图不该中断整批
            failed += 1
            print(f"  ! {path.name}: {exc}", file=sys.stderr, flush=True)
    print(json.dumps({"ok": True, "added": added, "skipped": skipped, "failed": failed,
                      "db": str(db_path())}, ensure_ascii=False))
    return 0


def cmd_similar(args):
    conn = connect()
    vec, _w, _h = embed_one(Path(args.target).expanduser())
    rows = conn.execute("SELECT id, path, sha256, width, height, vec, source, note, at FROM media").fetchall()
    scored = []
    for r in rows:
        score = cosine(vec, unpack(r[5]))
        if score >= args.threshold:
            scored.append({"id": r[0], "path": r[1], "sha256": r[2], "width": r[3],
                           "height": r[4], "score": round(score, 4), "note": r[7]})
    scored.sort(key=lambda x: -x["score"])
    print(json.dumps({"ok": True, "count": len(scored[: args.limit]),
                      "items": scored[: args.limit]}, ensure_ascii=False))
    return 0


def cmd_stat(_args):
    path = db_path()
    if not path.exists():
        print(json.dumps({"ok": True, "count": 0, "bytes": 0, "db": str(path), "note": "还没建库"}))
        return 0
    conn = connect()
    n = conn.execute("SELECT COUNT(*) FROM media").fetchone()[0]
    print(json.dumps({"ok": True, "count": n, "bytes": path.stat().st_size,
                      "vecBytes": n * VEC_DIMS, "db": str(path)}, ensure_ascii=False))
    return 0


def main():
    ap = argparse.ArgumentParser(description="CLIP 媒体记忆")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("setup").set_defaults(fn=cmd_setup)

    p = sub.add_parser("embed")
    p.add_argument("target")
    p.set_defaults(fn=cmd_embed)

    p = sub.add_parser("index")
    p.add_argument("target")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--source", default="")
    p.set_defaults(fn=cmd_index)

    p = sub.add_parser("similar")
    p.add_argument("target")
    p.add_argument("--limit", type=int, default=10)
    p.add_argument("--threshold", type=float, default=0.86)
    p.set_defaults(fn=cmd_similar)

    sub.add_parser("stat").set_defaults(fn=cmd_stat)

    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
