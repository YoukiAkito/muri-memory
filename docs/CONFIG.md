# 配置参考

配置文件：`<dataDir>/config.json`，`dataDir` 默认 `$DSH_HOME/memory`（没设 `DSH_HOME` 时是 `~/.dsh/memory`）。

模板见仓库根目录的 `config.example.json`，每一项都带着默认值：

```bash
mkdir -p ~/.dsh/memory && cp config.example.json ~/.dsh/memory/config.json
```

**优先级：`config.json` > 内置默认值。** 缺字段一律回落默认值，写错的字段会被夹回合法区间，不会让插件起不来。
这个插件**不回写** `config.json` —— 配置只有人改，工具只读。

---

## keeps：保留层

平时不存原图，只有「这件事值得记、而且原始文件本身有留存价值」时才连原件一起留一份。
不接定时任务：判断哪件事值得留是判断，写成定时就退化成每天瞎抄一遍。

| 字段 | 默认值 | 管什么 | 调了会怎样 |
|---|---|---|---|
| `enabled` | `true` | 保留层开不开 | `false` 时 `memory_keep` 照旧收，但状态里不计（这一层没有独立排程，关掉只影响 `stat()` 的口径） |
| `dir` | `""` | 原件放哪儿 | 空 = `<dataDir>/keeps`。指到别处（比如外置盘）就存那儿；换路径不会搬走已有条目 |
| `maxBytes` | `2147483648`（2GiB） | 整个目录的字节上限 | 调小更省盘，但会更快开始删旧的未 pin 条目；`0` 等于「一收就清」 |
| `maxItemBytes` | `209715200`（200MiB） | 单次最多带多大的一个文件 | 调小能挡住大视频，代价是那种文件整条收不进来（`file_too_big`）；夹取区间 1MiB~2GiB |
| `maxItems` | `2000` | 最多留几条 | 调小控制条目数，清理按 `at` 从旧到新删未 pin 的 |

清理发生在 `put` 之后（`enforce()`），不单独排程。`maxBytes` / `maxItems` 任一超标就开始删，
删到回限额内或只剩 `pinned` 为止 —— 所以极端情况下仍可能超标，那时 `memory_stat` 里的 `overflow` 会告诉你
「删完了还超」，剩下的得人自己决定丢哪条。

`maxItemBytes` 的下限是 1MiB：再小就几乎什么都收不进来，不如不开。

```json
{
  "keeps": { "enabled": true, "dir": "", "maxBytes": 2147483648, "maxItemBytes": 209715200, "maxItems": 2000 }
}
```

条目落在 `<dir>/<keep-id>/`：`keep.json` 记标题、为什么、来源、标签、每个文件的大小与 `sha256`，
原件就摆在同一层。想整条删就用 `memory_keep_forget`，删的是整个目录。

---

## media：媒体层

给图片存 CLIP 向量，按图找图。**不存原图**，只存 512 字节的指纹 —— 想连原件一起留是 `keeps` 的事。

算向量不在插件里做：宿主是 Electron 的 node，加载 onnxruntime 会报签名 Team ID 冲突，
所以真正干活的是 `scripts/embed.py`，插件只负责读写这张表。

| 字段 | 默认值 | 管什么 | 调了会怎样 |
|---|---|---|---|
| `enabled` | `true` | 媒体层开不开 | `false` 时不建库、四个 `memory_media_*` 工具照旧在但会报 `unavailable` |
| `dbPath` | `""` | 向量库放哪儿 | 空 = `<dataDir>/media.db`。换路径不会搬走已有向量 |
| `limit` | `10` | 一次最多返回几张 | 夹取区间 1~200。只影响 `memory_media_similar` 的默认条数 |
| `threshold` | `0.86` | 相似度门槛（0~1） | 调低能捞出更多"像的"，但会把同风格的猫全算成重复；实测同图 1.000、同一只猫不同画法 0.91~0.94 |

```json
{
  "media": { "enabled": true, "dbPath": "", "limit": 10, "threshold": 0.86 }
}
```

表结构一张：

```
media(id, path, sha256 UNIQUE, width, height, vec BLOB, source, note, at)
```

`vec` 固定 512 字节（512 维 int8）。`sha256` 唯一，同一个文件换个名字再入库不会重复算。

常用的三条命令（在仓库根目录跑）：

```
python scripts/embed.py setup          # 建 venv、下模型（85MB，走 hf-mirror 镜像）
python scripts/embed.py index <路径>    # 批量入库
python scripts/embed.py similar <图>    # 按图找最像的
```

环境变量：`DSH_MEDIA_DB` 覆盖库路径、`DSH_CLIP_DIR` 覆盖模型目录、`DSH_CLIP_VENV` 覆盖 venv 位置、
`DSH_CLIP_PYTHON` 指定用哪个 Python 跑脚本。
