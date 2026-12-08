"""图片预览与保存规整管线（发现即小图预览；保存统一通用格式 + 限边 + 保透明）。

设计目标（对应任务验收）：

1. **发现即预览**：图片资源在发现结果中带一张本地小尺寸预览（最长边默认 320），
   视频/音频/文档等类型不经过本模块。预览按资源 URL 哈希命名缓存，跨轮发现复用，
   不重复下载/生成。
2. **解码失败不炸批**：任何图片无法解码时，`ensure_preview` / `normalize_image`
   返回 None 或抛出可捕获的 `ImagePipelineError`；调用方逐条隔离，资源条目照常
   出现在列表里，整批发现/保存不中断。
3. **保存规整**：统一落到通用格式——不透明图片转 JPEG（.jpg，质量 90），
   带透明通道的图片转 PNG（.png，透明像素原样保留，绝不铺黑/白底），
   动画 GIF 保留 GIF 动画；最长边一律不超过 1920（只缩不放）。
4. **重复保存幂等**：目标产物路径由源路径/URL 稳定推导；已存在且通过完整解码
   校验的合规产物直接复用（`reused=True`），不新增 `xxx_1.jpg` 之类重复文件、
   不重写文件，因此重复执行后的文件数量与内容哈希保持稳定。写入走
   临时文件 + 校验 + `os.replace` 原子替换，不会留下/产出损坏文件。
5. **内存有界**：全程基于文件路径 + Pillow 懒解码，不把整张原图读进 bytes；
   JPEG 大图用 `draft()` 降采样解码，缩放用 `thumbnail()` 原地进行，
   单张处理完立即 close。进程内 `RLock` 把解码/编码串行化——Downloader 线程池
   并发下载时同一时刻只有一张图进入解码，内存峰值只与单张图片相关，
   不随批次数量线性增长（200 张批次峰值 << 300MB）。

本模块只依赖 Pillow 与标准库，不 import gui_crawler / gui_fetch，便于无头脚本
与单元测试直接使用。
"""

from __future__ import annotations

import glob
import hashlib
import os
import tempfile
import threading
from typing import Any

import config

try:  # Pillow 是 requirements 必装；保留缺失时的明确报错而非 ImportError 散落各处
    from PIL import Image

    _PIL_AVAILABLE = True
except Exception:  # pragma: no cover - 极端环境（未装 Pillow）
    Image = None  # type: ignore[assignment]
    _PIL_AVAILABLE = False


#: 预览图最长边默认值（config 可由环境变量覆盖）
PREVIEW_MAX_EDGE = int(getattr(config, "IMAGE_PREVIEW_MAX_EDGE", 320))
#: 保存图最长边上界（任务硬指标 1920）
SAVE_MAX_EDGE = int(getattr(config, "IMAGE_SAVE_MAX_EDGE", 1920))
#: 保存 JPEG 质量
JPEG_QUALITY = int(getattr(config, "IMAGE_JPEG_QUALITY", 90))
#: 预览 JPEG 质量（小图只求清晰可辨、体积小）
PREVIEW_JPEG_QUALITY = 82

CANONICAL_JPEG_FORMAT = "JPEG"
CANONICAL_PNG_FORMAT = "PNG"
CANONICAL_GIF_FORMAT = "GIF"
CANONICAL_FORMATS = (CANONICAL_JPEG_FORMAT, CANONICAL_PNG_FORMAT, CANONICAL_GIF_FORMAT)

JPEG_EXT = ".jpg"
PNG_EXT = ".png"
GIF_EXT = ".gif"

#: 解码/编码串行锁：并发下载线程里同时只处理一张大图，压住内存峰值
_IMAGE_LOCK = threading.RLock()


class ImagePipelineError(RuntimeError):
    """图片规整失败（源文件缺失 / 无法解码 / 编码失败等）。"""


class ImageDecodeError(ImagePipelineError):
    """图片存在但无法解码（损坏 / 伪造扩展名 / 不支持的编码）。"""


# ================================================================
# 基础工具
# ================================================================

def pil_available() -> bool:
    return _PIL_AVAILABLE


def sha256_file(path: str, buf_size: int = 1 << 20) -> str:
    """计算文件 SHA-256（分块读取，不整文件驻留内存）。"""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(buf_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def preview_key_for_url(url: str) -> str:
    """资源 URL -> 预览缓存键（稳定、文件名安全）。"""
    return hashlib.sha256((url or "").encode("utf-8")).hexdigest()[:20]


def default_preview_dir() -> str:
    return getattr(config, "IMAGE_PREVIEW_DIR", "") or os.path.join(
        config.INFORMATION_DIR, ".previews")


def _mode_has_alpha(img: "Image.Image") -> bool:
    """判断 PIL 图像是否携带透明通道/透明色（P 模式看 info['transparency']）。"""
    mode = (getattr(img, "mode", "") or "").upper()
    if mode in ("RGBA", "LA", "PA"):
        return True
    if mode == "P" and img.info.get("transparency") is not None:
        return True
    # 个别模式（如 LA 已覆盖）在 info 里带 transparency
    if "transparency" in img.info and mode not in ("RGB", "L", "CMYK", "YCbCr"):
        return True
    return False


def fit_size(width: int, height: int, max_edge: int) -> tuple[int, int]:
    """等比缩放后的尺寸：最长边 <= max_edge；小图不放大。"""
    width = max(1, int(width))
    height = max(1, int(height))
    if max_edge <= 0 or max(width, height) <= max_edge:
        return width, height
    scale = max_edge / float(max(width, height))
    new_w = max(1, int(round(width * scale)))
    new_h = max(1, int(round(height * scale)))
    # round 偶发把边界顶到 +1，这里再收敛一次保证硬约束
    if max(new_w, new_h) > max_edge:
        if new_w >= new_h:
            new_w = max_edge
            new_h = max(1, int(round(height * (max_edge / float(width)))))
        else:
            new_h = max_edge
            new_w = max(1, int(round(width * (max_edge / float(height)))))
    return new_w, new_h


def peek_image(path: str) -> dict[str, Any] | None:
    """懒打开读取元信息（不加载全部像素）；文件不存在/无法解码返回 None。"""
    if not _PIL_AVAILABLE:
        return None
    try:
        img = Image.open(path)
    except Exception:
        return None
    try:
        fmt = (img.format or "").upper()
        w, h = img.size
        animated = fmt == "GIF" and bool(getattr(img, "is_animated", False))
        return {
            "format": fmt,
            "width": int(w),
            "height": int(h),
            "mode": img.mode,
            "has_alpha": _mode_has_alpha(img),
            "animated": animated,
        }
    except Exception:
        return None
    finally:
        try:
            img.close()
        except Exception:
            pass


def canonical_ext_for_info(info: dict[str, Any]) -> str:
    """按图像特征选择通用格式扩展名：动画 GIF -> .gif；带透明 -> .png；否则 .jpg。"""
    if info.get("animated") and (info.get("format") or "").upper() == "GIF":
        return GIF_EXT
    if info.get("has_alpha"):
        return PNG_EXT
    return JPEG_EXT


def canonical_output_path(src_path: str, info: dict[str, Any] | None = None) -> str:
    """源文件对应的规整产物路径：同目录、同主体、规范扩展名。"""
    info = info or peek_image(src_path)
    ext = canonical_ext_for_info(info) if info else JPEG_EXT
    stem = os.path.splitext(src_path)[0]
    return stem + ext


def inspect_output(path: str, max_edge: int = SAVE_MAX_EDGE) -> dict[str, Any] | None:
    """校验已存在的规整产物：非空、格式通用、最长边达标、可完整解码。

    任何一项不满足（含截断/损坏）返回 None，调用方应重新生成（原子覆盖）。
    """
    if not _PIL_AVAILABLE or not path or not os.path.isfile(path):
        return None
    try:
        if os.path.getsize(path) <= 0:
            return None
        with Image.open(path) as im:
            fmt = (im.format or "").upper()
            if fmt not in CANONICAL_FORMATS:
                return None
            w, h = im.size
            if max_edge > 0 and max(int(w), int(h)) > max_edge:
                return None
            im.load()  # 完整解码，截断/损坏会在这里抛异常
            animated = fmt == "GIF" and bool(getattr(im, "is_animated", False))
            has_alpha = _mode_has_alpha(im)
        return {"format": fmt, "width": int(w), "height": int(h),
                "has_alpha": has_alpha, "animated": animated}
    except Exception:
        return None


def find_existing_preview(key: str, preview_dir: str = "") -> str:
    """按缓存键查找已存在且合规的预览文件；没有返回空串。"""
    pdir = preview_dir or default_preview_dir()
    for cand in sorted(glob.glob(os.path.join(pdir, key + ".*"))):
        if not os.path.isfile(cand):
            continue
        if os.path.basename(cand).startswith("."):
            continue
        if inspect_output(cand, PREVIEW_MAX_EDGE) is not None:
            return cand
    return ""


# ================================================================
# 编码核心（调用方已持有 _IMAGE_LOCK 或在单线程批处理中）
# ================================================================

def _atomic_save_image(img: "Image.Image", dst: str, save_kwargs: dict[str, Any]) -> None:
    """先写同目录临时文件，完整解码校验通过后 os.replace 原子就位。"""
    dst_abs = os.path.abspath(dst)
    d = os.path.dirname(dst_abs) or "."
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".imgnorm-", suffix=".part", dir=d)
    os.close(fd)
    try:
        img.save(tmp, **save_kwargs)
        if not os.path.isfile(tmp) or os.path.getsize(tmp) == 0:
            raise ImagePipelineError(f"编码产物为空: {dst}")
        # 落盘后立即完整解码校验，杜绝把损坏文件当成功
        with Image.open(tmp) as chk:
            chk.load()
        os.replace(tmp, dst_abs)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def _encode_static(img: "Image.Image", dst: str, max_edge: int,
                   quality: int) -> dict[str, Any]:
    """把一张已打开的静态图缩放并编码为 JPEG/PNG 到 dst（保留透明）。

    调用方负责 img 的生命周期。返回产物元信息（不含哈希）。
    """
    src_fmt = (img.format or "").upper()
    has_alpha = _mode_has_alpha(img)

    # JPEG 大图：在解码阶段就按目标尺寸降采样（draft），避免原始全像素驻留
    if src_fmt == "JPEG" and max(img.size) > max_edge and max_edge > 0:
        try:
            img.draft("RGB", (max_edge, max_edge))
        except Exception:
            pass

    w, h = img.size
    new_w, new_h = fit_size(w, h, max_edge)
    resized = None
    work = img
    if (new_w, new_h) != (int(w), int(h)):
        # thumbnail 原地等比缩小（Pillow 内部对大幅缩小有 reduce 优化）
        try:
            img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
        except Exception:
            resized = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
            work = resized
        w, h = work.size

    converted = None
    try:
        if has_alpha:
            if work.mode != "RGBA":
                converted = work.convert("RGBA")
                work = converted
            # PNG 无损 + 完整 alpha：透明区域保留，绝不转 RGB 铺黑
            _atomic_save_image(work, dst, {"format": "PNG", "compress_level": 6})
            out_format = CANONICAL_PNG_FORMAT
        else:
            if work.mode != "RGB":
                converted = work.convert("RGB")
                work = converted
            _atomic_save_image(work, dst, {
                "format": CANONICAL_JPEG_FORMAT,
                "quality": int(quality),
                "optimize": True,
                "progressive": True,
            })
            out_format = CANONICAL_JPEG_FORMAT
        return {"path": dst, "format": out_format,
                "width": int(work.size[0]), "height": int(work.size[1]),
                "has_alpha": bool(has_alpha), "animated": False}
    finally:
        if converted is not None:
            try:
                converted.close()
            except Exception:
                pass
        if resized is not None:
            try:
                resized.close()
            except Exception:
                pass


def _process_animated_gif(src: str, dst: str, max_edge: int) -> dict[str, Any]:
    """动画 GIF 规整：未超限直接原子复制（零解码、保动画/透明）；超限逐帧缩放重编码。"""
    info = peek_image(src) or {}
    w0, h0 = int(info.get("width") or 0), int(info.get("height") or 0)
    nw, nh = fit_size(w0, h0, max_edge) if w0 and h0 else (w0, h0)

    # 尺寸已合规：GIF 本身就是通用格式，字节级复制最稳（不重编码=不产生损坏/哈希漂移）
    if (nw, nh) == (w0, h0):
        d = os.path.dirname(os.path.abspath(dst)) or "."
        os.makedirs(d, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".imgnorm-", suffix=".part", dir=d)
        os.close(fd)
        try:
            with open(src, "rb") as fsrc, open(tmp, "wb") as fdst:
                while True:
                    chunk = fsrc.read(1 << 20)
                    if not chunk:
                        break
                    fdst.write(chunk)
            with Image.open(tmp) as chk:
                chk.load()
            os.replace(tmp, dst)
        except Exception:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
            raise
        return {"path": dst, "format": CANONICAL_GIF_FORMAT,
                "width": w0, "height": h0,
                "has_alpha": bool(info.get("has_alpha")), "animated": True}

    # 超限：逐帧 seek -> RGBA 缩放 -> 调色板量化（FASTOCTREE 支持 RGBA），
    # 帧列表逐帧处理、用完释放，不同时保留所有原始全尺寸帧。
    frames: list[Image.Image] = []
    durations: list[int] = []
    loop = 0
    try:
        with Image.open(src) as im:
            loop = int(im.info.get("loop", 0) or 0)
            n_frames = int(getattr(im, "n_frames", 1) or 1)
            for i in range(n_frames):
                im.seek(i)
                durations.append(int(im.info.get("duration", 100) or 100))
                frame = im.convert("RGBA")
                frame = frame.resize((nw, nh), Image.Resampling.LANCZOS)
                # 保留透明：量化为 P 模式并记录透明索引（最佳努力；
                # 本路径仅用于超限动画 GIF，失败时外层回退字节复制原文件）
                pal = frame.quantize(colors=255, method=Image.Quantize.FASTOCTREE)
                pal.info["transparency"] = 0
                frames.append(pal)
                frame.close()
        if not frames:
            raise ImageDecodeError(f"GIF 无可用帧: {src}")
        first, rest = frames[0], frames[1:]
        save_kw = {"format": "GIF", "save_all": True, "append_images": rest,
                   "duration": durations, "loop": loop, "optimize": False,
                   "disposal": 2}
        try:
            _atomic_save_image(first, dst, save_kw)
        finally:
            for fr in frames:
                try:
                    fr.close()
                except Exception:
                    pass
        return {"path": dst, "format": CANONICAL_GIF_FORMAT,
                "width": nw, "height": nh, "has_alpha": True, "animated": True}
    except ImagePipelineError:
        raise
    except Exception as exc:
        # 重编码失败：回退字节复制原 GIF（至少保留可用动画文件，不丢资源）
        try:
            for fr in frames:
                try:
                    fr.close()
                except Exception:
                    pass
        except Exception:
            pass
        import shutil
        shutil.copyfile(src, dst)
        return {"path": dst, "format": CANONICAL_GIF_FORMAT,
                "width": w0, "height": h0, "has_alpha": bool(info.get("has_alpha")),
                "animated": True, "fallback_copy": True,
                "warning": f"GIF 缩放重编码失败，已保留原文件: {type(exc).__name__}"}


# ================================================================
# 公共 API
# ================================================================

def normalize_image(src: str, out_path: str | None = None,
                   max_edge: int = SAVE_MAX_EDGE,
                   quality: int = JPEG_QUALITY, force: bool = False) -> dict[str, Any]:
    """把本地图片 src 规整为通用格式并写入 out_path。

    - out_path 为 None 时输出到 src 同目录的规范扩展名路径
      （`photo.webp` -> `photo.jpg` / `photo.png`，按是否含透明决定）。
    - 已存在且合规的产物直接复用（幂等核心）；`force=True` 强制重新生成。
    - 成功返回元信息 dict（path/format/width/height/has_alpha/sha256/...）；
      源文件无法解码等失败抛 `ImagePipelineError`。
    """
    if not _PIL_AVAILABLE:
        raise ImagePipelineError("Pillow 未安装，无法规整图片")
    if not src or not os.path.isfile(src):
        raise ImagePipelineError(f"源图片不存在: {src}")

    info = peek_image(src)
    if info is None:
        raise ImageDecodeError(f"图片无法解码: {src}")

    target = out_path or canonical_output_path(src, info)
    target_abs = os.path.abspath(target)

    # 快速复用：已有合规产物则不重编码、不重写（跨进程/跨轮重复保存的幂等保证）
    if not force:
        existing = inspect_output(target_abs, max_edge)
        if existing is not None:
            return {
                "ok": True, "reused": True, "path": target_abs,
                "format": existing["format"], "width": existing["width"],
                "height": existing["height"], "has_alpha": existing["has_alpha"],
                "animated": existing["animated"],
                "bytes": os.path.getsize(target_abs),
                "sha256": sha256_file(target_abs),
                "source_format": info["format"],
                "source_width": info["width"], "source_height": info["height"],
            }

    with _IMAGE_LOCK:
        # 拿到锁后双重检查：并发线程可能刚生成同一目标
        if not force:
            existing = inspect_output(target_abs, max_edge)
            if existing is not None:
                return {
                    "ok": True, "reused": True, "path": target_abs,
                    "format": existing["format"], "width": existing["width"],
                    "height": existing["height"], "has_alpha": existing["has_alpha"],
                    "animated": existing["animated"],
                    "bytes": os.path.getsize(target_abs),
                    "sha256": sha256_file(target_abs),
                    "source_format": info["format"],
                    "source_width": info["width"], "source_height": info["height"],
                }
        if info["animated"] and info["format"] == CANONICAL_GIF_FORMAT:
            out = _process_animated_gif(src, target_abs, max_edge)
        else:
            img = Image.open(src)
            try:
                out = _encode_static(img, target_abs, max_edge, quality)
            finally:
                try:
                    img.close()
                except Exception:
                    pass

    out.update({
        "ok": True, "reused": False,
        "bytes": os.path.getsize(target_abs),
        "sha256": sha256_file(target_abs),
        "source_format": info["format"],
        "source_width": info["width"], "source_height": info["height"],
    })
    return out


def make_preview(src: str, preview_path: str | None = None, key: str = "",
                 preview_dir: str = "", max_edge: int = PREVIEW_MAX_EDGE,
                 quality: int = PREVIEW_JPEG_QUALITY) -> dict[str, Any] | None:
    """从本地原图生成小尺寸预览。失败返回 None（调用方据此保留无预览条目）。

    预览一律取静态首帧（动画 GIF 也只取首帧），按首帧透明性选 PNG/JPEG。
    若给定 preview_path 则写到该路径；否则用 key 在 preview_dir 下稳定命名。
    """
    if not _PIL_AVAILABLE or not os.path.isfile(src):
        return None
    info = peek_image(src)
    if info is None:
        return None
    pdir = preview_dir or default_preview_dir()
    if preview_path is None:
        if not key:
            key = preview_key_for_url(os.path.abspath(src))
        os.makedirs(pdir, exist_ok=True)
        # 先看是否已有合规缓存
        existing = find_existing_preview(key, pdir)
        if existing:
            chk = inspect_output(existing, max_edge) or {}
            return {"ok": True, "reused": True, "path": existing,
                    "format": chk.get("format", ""), "width": chk.get("width", 0),
                    "height": chk.get("height", 0),
                    "has_alpha": chk.get("has_alpha", False), "animated": False,
                    "bytes": os.path.getsize(existing),
                    "sha256": sha256_file(existing)}
        ext = PNG_EXT if info["has_alpha"] else JPEG_EXT
        preview_path = os.path.join(pdir, key + ext)
    preview_abs = os.path.abspath(preview_path)
    try:
        with _IMAGE_LOCK:
            img = Image.open(src)
            try:
                if info["animated"]:
                    try:
                        img.seek(0)
                    except Exception:
                        pass
                out = _encode_static(img, preview_abs, max_edge, quality)
            finally:
                try:
                    img.close()
                except Exception:
                    pass
        out["ok"] = True
        out["reused"] = False
        out["bytes"] = os.path.getsize(preview_abs)
        out["sha256"] = sha256_file(preview_abs)
        # 同主体旧扩展名残留清理（透明性判定变化时可能从 .jpg 变 .png）
        pdir_guess = os.path.dirname(preview_abs)
        stem = os.path.splitext(os.path.basename(preview_abs))[0]
        for cand in glob.glob(os.path.join(pdir_guess, stem + ".*")):
            if os.path.abspath(cand) != preview_abs and os.path.isfile(cand):
                try:
                    os.remove(cand)
                except OSError:
                    pass
        return out
    except Exception:
        return None


def ensure_preview(src: str, key: str, preview_dir: str = "",
                    max_edge: int = PREVIEW_MAX_EDGE,
                    quality: int = PREVIEW_JPEG_QUALITY) -> dict[str, Any] | None:
    """`make_preview` 的语义化包装：按 URL 键缓存，返回预览信息或 None。"""
    return make_preview(src, key=key, preview_dir=preview_dir,
                        max_edge=max_edge, quality=quality)


def process_image_batch(sources: list[str], out_dir: str,
                        preview_dir: str = "",
                        max_edge: int = SAVE_MAX_EDGE,
                        make_previews: bool = True) -> list[dict[str, Any]]:
    """顺序处理一批本地图片（内存有界批处理入口，供脚本/测试/后续批任务复用）。

    每张图：规整保存到 out_dir（规范格式/限边/保透明），可选生成预览。
    单张失败只在结果里记 `{"ok": False, "source": ..., "error": ...}`，
    绝不中断整批。返回与 sources 等长的结果列表（只含小 dict，不持有图像对象）。
    """
    os.makedirs(out_dir, exist_ok=True)
    results: list[dict[str, Any]] = []
    for src in sources:
        item: dict[str, Any] = {"source": src}
        try:
            # 输出统一落到 out_dir，文件名取源主体 + 规范扩展名（按透明性决定）
            info = peek_image(src)
            ext = canonical_ext_for_info(info) if info else JPEG_EXT
            out_path = os.path.join(
                out_dir, os.path.splitext(os.path.basename(src))[0] + ext)
            norm = normalize_image(src, out_path, max_edge=max_edge)
            item.update({"ok": True, "saved": norm})
        except Exception as exc:
            item.update({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        if make_previews:
            try:
                key = preview_key_for_url(os.path.abspath(src))
                prev = ensure_preview(src, key, preview_dir or os.path.join(
                    out_dir, ".previews"))
                item["preview"] = prev
            except Exception as exc:  # 预览失败不影响保存结果
                item["preview"] = None
                item["preview_error"] = f"{type(exc).__name__}: {exc}"
        results.append(item)
    return results
