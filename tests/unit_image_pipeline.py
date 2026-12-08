"""图片预览/规整管线单测：

- fit_size 限边数学（不放大、硬上限）
- peek_image 元信息（jpg/png/webp/透明/损坏）
- normalize_image：大图缩到 <=1920、不透明->JPEG、透明->PNG 且 alpha 保留、
  webp 转通用格式、损坏/缺失抛错、重复保存幂等（单文件 + 哈希稳定 + reused）
- make_preview/ensure_preview：<=320 小图、透明保留、坏图返回 None、缓存复用
- process_image_batch：混合好/坏图片不中断整批
- gui_crawler 接线：Resource 新字段往返；build_resource_preview 走本地 HTTP
  （含坏图条目）；Downloader._normalize_saved_image 的落盘规整与重复保存幂等

独立进程运行：python tests/unit_image_pipeline.py
"""
import http.server
import os
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

# 存档/死链隔离（本套件不触发下载存档，但保持与其他 e2e 一致的环境隔离）
_TMP_STATE = tempfile.mkdtemp(prefix="ws_img_unit_")
os.environ.setdefault("RESOURCES_ARCHIVE_FILE", os.path.join(_TMP_STATE, "archive.json"))
os.environ.setdefault("RESOURCES_DEAD_FILE", os.path.join(_TMP_STATE, "dead.json"))
os.environ.setdefault("RESOURCES_MIN_SIZE", "0")
os.environ.setdefault("RESOURCES_PER_HOST_INTERVAL", "0")

import config

config.PROXY_ENABLED = False
config.DEFAULT_PROXY = ""

from PIL import Image

import image_pipeline as ip
from gui_crawler import (
    Discoverer, Downloader, Resource, build_resource_preview)
from gui_fetch import FetchSession

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if bool(cond):
        PASS += 1
        print(f"PASS {name}")
    else:
        FAIL += 1
        print(f"FAIL {name} {detail}")


def sha(p):
    return ip.sha256_file(p)


def make_opaque_jpg(path, w=3000, h=2000, color=(30, 120, 200)):
    img = Image.new("RGB", (w, h), color)
    # 画点内容，避免纯色 JPEG 过小/编码路径单一
    from PIL import ImageDraw
    d = ImageDraw.Draw(img)
    d.rectangle([w // 4, h // 4, 3 * w // 4, 3 * h // 4], fill=(220, 60, 60))
    d.line([0, 0, w, h], fill=(255, 255, 255), width=max(2, w // 200))
    img.save(path, "JPEG", quality=92)
    return path


def make_alpha_png(path, w=2400, h=1600):
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))  # 全透明底
    from PIL import ImageDraw
    d = ImageDraw.Draw(img)
    # 内容远离四角，便于缩放后断言角点仍透明
    d.ellipse([int(w * 0.2), int(h * 0.2), int(w * 0.8), int(h * 0.8)],
              fill=(20, 180, 90, 255))
    img.save(path, "PNG")
    return path


def make_alpha_webp(path, w=1000, h=1000):
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    from PIL import ImageDraw
    d = ImageDraw.Draw(img)
    d.rectangle([100, 100, 900, 900], fill=(10, 20, 30, 128))
    img.save(path, "WEBP", quality=90)
    return path


def make_opaque_webp(path, w=2500, h=1500):
    img = Image.new("RGB", (w, h), (12, 123, 200))
    from PIL import ImageDraw
    d = ImageDraw.Draw(img)
    d.ellipse([200, 200, w - 200, h - 200], fill=(255, 200, 0))
    img.save(path, "WEBP", quality=90)
    return path


WORK = tempfile.mkdtemp(prefix="ws_img_pipe_")
SRC = os.path.join(WORK, "src")
OUT = os.path.join(WORK, "out")
PREV = os.path.join(WORK, "previews")
os.makedirs(SRC, exist_ok=True)
os.makedirs(OUT, exist_ok=True)

# ---------- fit_size ----------
check("fit: 大图按最长边收敛", ip.fit_size(3000, 2000, 1920) == (1920, 1280),
      ip.fit_size(3000, 2000, 1920))
fw, fh = ip.fit_size(4000, 1200, 1920)
check("fit: 宽边优先且不超上限", max(fw, fh) <= 1920 and fw == 1920, (fw, fh))
check("fit: 小图不放大", ip.fit_size(120, 80, 1920) == (120, 80))
check("fit: 正方形", ip.fit_size(2000, 2000, 1920) == (1920, 1920))

# ---------- peek / 格式判定 ----------
jpg_big = make_opaque_jpg(os.path.join(SRC, "photo_big_3000x2000.jpg"))
png_alpha = make_alpha_png(os.path.join(SRC, "alpha_shape_2400x1600.png"))
webp_alpha = make_alpha_webp(os.path.join(SRC, "alpha_webp_1000.webp"))
webp_opaque = make_opaque_webp(os.path.join(SRC, "opaque_webp_2500x1500.webp"))
small_jpg = make_opaque_jpg(os.path.join(SRC, "small_120x80.jpg"), 120, 80)

info_jpg = ip.peek_image(jpg_big)
check("peek jpg", info_jpg and info_jpg["format"] == "JPEG" and info_jpg["width"] == 3000,
      info_jpg)
info_png = ip.peek_image(png_alpha)
check("peek alpha png has_alpha", info_png and info_png["has_alpha"] is True, info_png)
info_wa = ip.peek_image(webp_alpha)
check("peek alpha webp has_alpha", info_wa and info_wa["has_alpha"] is True, info_wa)
info_wo = ip.peek_image(webp_opaque)
check("peek opaque webp no alpha", info_wo and info_wo["has_alpha"] is False, info_wo)

corrupt = os.path.join(SRC, "corrupt_bad.jpg")
with open(corrupt, "wb") as f:
    f.write(b"\xff\xd8\xff\xe0" + b"this-is-not-a-real-jpeg" * 200)
check("peek corrupt -> None", ip.peek_image(corrupt) is None)
check("peek missing -> None", ip.peek_image(os.path.join(SRC, "nope.png")) is None)

check("canonical ext alpha -> png",
      ip.canonical_ext_for_info(info_png) == ".png")
check("canonical ext opaque -> jpg",
      ip.canonical_ext_for_info(info_jpg) == ".jpg")
check("canonical path swaps ext",
      os.path.basename(ip.canonical_output_path(webp_opaque, info_wo))
      == "opaque_webp_2500x1500.jpg")

# ---------- normalize: 大图 JPEG 限边 ----------
r_jpg = ip.normalize_image(jpg_big, max_edge=1920)
check("normalize jpg: ok", r_jpg["ok"] is True and r_jpg["reused"] is False, r_jpg)
check("normalize jpg: 输出 .jpg", os.path.splitext(r_jpg["path"])[1].lower() == ".jpg",
      r_jpg["path"])
with Image.open(r_jpg["path"]) as im:
    check("normalize jpg: 格式 JPEG", im.format == "JPEG", im.format)
    check("normalize jpg: 最长边 <=1920 且=1920", max(im.size) == 1920, im.size)
    check("normalize jpg: 比例保持 1920x1280", im.size == (1920, 1280), im.size)
jpg_hash_1 = sha(r_jpg["path"])

# ---------- normalize: 透明 PNG 保透明 ----------
r_png = ip.normalize_image(png_alpha, max_edge=1920)
check("normalize alpha png: 输出 .png", os.path.splitext(r_png["path"])[1].lower() == ".png",
      r_png["path"])
check("normalize alpha png: format PNG", r_png["format"] == "PNG", r_png)
check("normalize alpha png: 尺寸 <=1920", max(r_png["width"], r_png["height"]) <= 1920,
      (r_png["width"], r_png["height"]))
with Image.open(r_png["path"]) as im:
    check("alpha preserved: 模式含 alpha", im.mode in ("RGBA", "LA", "PA"), im.mode)
    rgba = im.convert("RGBA")
    corner = rgba.getpixel((2, 2))
    check("alpha preserved: 透明角仍透明(alpha=0)", corner[3] == 0, corner)
    # 圆心附近不透明内容仍在
    cx, cy = rgba.width // 2, rgba.height // 2
    center = rgba.getpixel((cx, cy))
    check("alpha preserved: 内容像素不透明", center[3] == 255, center)
png_hash_1 = sha(r_png["path"])

# ---------- normalize: alpha WebP -> PNG 透明不黑 ----------
r_wa = ip.normalize_image(webp_alpha, max_edge=1920)
check("alpha webp -> png", os.path.splitext(r_wa["path"])[1].lower() == ".png"
      and r_wa["format"] == "PNG", r_wa)
with Image.open(r_wa["path"]) as im:
    rgba = im.convert("RGBA")
    corner = rgba.getpixel((5, 5))
    check("alpha webp: 透明角 alpha=0（未变黑底）", corner[3] == 0, corner)
    mid = rgba.getpixel((500, 500))
    check("alpha webp: 半透明区域保留", 0 < mid[3] < 255, mid)

# ---------- normalize: 不透明 WebP -> JPEG ----------
r_wo = ip.normalize_image(webp_opaque, max_edge=1920)
check("opaque webp -> jpg", os.path.splitext(r_wo["path"])[1].lower() == ".jpg"
      and r_wo["format"] == "JPEG", r_wo)
with Image.open(r_wo["path"]) as im:
    check("opaque webp: 限边", max(im.size) <= 1920, im.size)

# ---------- 小图不放大、格式规整 ----------
r_small = ip.normalize_image(small_jpg, max_edge=1920)
with Image.open(r_small["path"]) as im:
    check("small jpg 不放大", im.size == (120, 80), im.size)

# ---------- 损坏/缺失 ----------
try:
    ip.normalize_image(corrupt)
    check("corrupt normalize raises", False)
except ip.ImageDecodeError:
    check("corrupt normalize raises ImageDecodeError", True)
try:
    ip.normalize_image(os.path.join(SRC, "missing.jpg"))
    check("missing normalize raises", False)
except ip.ImagePipelineError:
    check("missing normalize raises ImagePipelineError", True)

# ---------- 幂等：重复 normalize 同一源 ----------
files_after_first = sorted(os.listdir(SRC))
r_jpg_2 = ip.normalize_image(jpg_big, max_edge=1920)
check("repeat normalize: reused=True", r_jpg_2["reused"] is True, r_jpg_2)
check("repeat normalize: 路径不变", r_jpg_2["path"] == r_jpg["path"])
check("repeat normalize: 哈希稳定", sha(r_jpg_2["path"]) == jpg_hash_1)
files_after_second = sorted(os.listdir(SRC))
check("repeat normalize: 目录无新增/重复文件", files_after_first == files_after_second,
      (files_after_first, files_after_second))
# 重复保存不得产生 safe_filename 风格的 `xxx_1.jpg` 副本（stem 以 _1 结尾）
check("repeat normalize: 没有 _1 重复产物",
      not any(os.path.splitext(f)[0].endswith("_1") for f in files_after_second),
      files_after_second)

r_png_2 = ip.normalize_image(png_alpha, max_edge=1920)
check("repeat alpha normalize: reused + hash stable",
      r_png_2["reused"] is True and sha(r_png_2["path"]) == png_hash_1)

# 显式 out_path 重复调用幂等
explicit = os.path.join(OUT, "explicit.jpg")
e1 = ip.normalize_image(jpg_big, explicit, max_edge=1920)
e2 = ip.normalize_image(jpg_big, explicit, max_edge=1920)
check("explicit out: 首次生成", e1["reused"] is False and os.path.isfile(explicit))
check("explicit out: 二次复用同哈希", e2["reused"] is True and sha(explicit) == e1["sha256"])
check("explicit out: out 目录只有一个 explicit 产物",
      [f for f in os.listdir(OUT) if f.startswith("explicit")] == ["explicit.jpg"],
      os.listdir(OUT))

# ---------- 预览 ----------
pv_png = ip.make_preview(png_alpha, preview_dir=PREV, key="key-alpha")
check("preview alpha: 生成", pv_png is not None and os.path.isfile(pv_png["path"]), pv_png)
if pv_png:
    with Image.open(pv_png["path"]) as im:
        check("preview: 最长边 <=320", max(im.size) <= 320, im.size)
        check("preview alpha: PNG", im.format == "PNG", im.format)
        pv_corner = im.convert("RGBA").getpixel((2, 2))
        check("preview alpha: 透明保留", pv_corner[3] == 0, pv_corner)
    check("preview: 体积小 (<200KB)", os.path.getsize(pv_png["path"]) < 200 * 1024,
          os.path.getsize(pv_png["path"]))

pv_jpg = ip.make_preview(jpg_big, preview_dir=PREV, key="key-jpg")
check("preview jpg: 生成且 <=320", pv_jpg and max(pv_jpg["width"], pv_jpg["height"]) <= 320,
      pv_jpg)
if pv_jpg:
    check("preview jpg: 是 .jpg", pv_jpg["path"].lower().endswith(".jpg"), pv_jpg["path"])

pv_corrupt = ip.make_preview(corrupt, preview_dir=PREV, key="key-bad")
check("preview corrupt -> None（条目不依赖预览）", pv_corrupt is None)

# 预览缓存复用 + 同 key 单文件
pv_jpg_2 = ip.make_preview(jpg_big, preview_dir=PREV, key="key-jpg")
check("preview 二次: reused", pv_jpg_2 and pv_jpg_2["reused"] is True, pv_jpg_2)
stem_files = [f for f in os.listdir(PREV) if f.startswith("key-jpg.")]
check("preview 缓存: 同 key 仅一个文件", len(stem_files) == 1, stem_files)
check("preview key 稳定", len(ip.preview_key_for_url("http://x/a.jpg")) == 20
      and ip.preview_key_for_url("http://x/a.jpg") == ip.preview_key_for_url("http://x/a.jpg"))

# ---------- 批量不中断 ----------
batch_srcs = [jpg_big, png_alpha, corrupt, webp_alpha, small_jpg]
batch_res = ip.process_image_batch(batch_srcs, OUT, preview_dir=os.path.join(OUT, ".prevs"))
check("batch: 等长结果", len(batch_res) == len(batch_srcs), len(batch_res))
ok_items = [b for b in batch_res if b.get("ok")]
bad_items = [b for b in batch_res if not b.get("ok")]
check("batch: 4 张成功", len(ok_items) == 4, [(b["source"], b.get("error")) for b in batch_res])
check("batch: 坏图 1 条失败记录", len(bad_items) == 1 and "无法解码" in bad_items[0]["error"],
      bad_items)
check("batch: 成功项都有 saved 元信息", all(b.get("saved", {}).get("sha256") for b in ok_items))
check("batch: 预览目录已建", os.path.isdir(os.path.join(OUT, ".prevs")))

# ---------- gui_crawler Resource 字段往返 ----------
r = Resource("http://example.com/photo.webp", page_url="http://example.com/",
             preview_url="http://example.com/thumb.webp", name="photo.webp")
d = r.to_dict()
check("Resource.to_dict 含 preview_path/local_path",
      "preview_path" in d and "local_path" in d and "width" in d)
r2 = Resource(**d)
check("Resource(**to_dict) 往返", r2.url == r.url and r2.kind == "image"
      and r2.category == "images")
r3 = Resource("http://example.com/clip.mp4")
check("非图片 kind", r3.kind == "video" and r3.category == "videos")
r4 = Resource("http://example.com/doc.pdf")
check("文档 kind=file/category=docs", r4.kind == "file" and r4.category == "docs",
      (r4.kind, r4.category))

# ---------- 本地 HTTP：build_resource_preview 端到端（含坏图条目） ----------
def _read_bytes(p):
    with open(p, "rb") as f:
        return f.read()


PAGE_FILES = {
    "/img/ok.png": (_read_bytes(png_alpha), "image/png"),
    "/img/big.jpg": (_read_bytes(jpg_big), "image/jpeg"),
    "/img/bad.jpg": (_read_bytes(corrupt), "image/jpeg"),
    "/media/clip.mp4": (b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 200, "video/mp4"),
}


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        if path in PAGE_FILES:
            body, ctype = PAGE_FILES[path]
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{port}"
HTTP_PREV = os.path.join(WORK, "http_previews")
sess = FetchSession(proxy_enabled=False)
try:
    r_ok = Resource(f"{BASE}/img/ok.png", page_url=BASE + "/",
                   preview_url=f"{BASE}/img/ok.png", name="ok.png")
    p_ok = build_resource_preview(r_ok, HTTP_PREV, sess)
    check("http preview: 好图返回路径", bool(p_ok) and os.path.isfile(p_ok), p_ok)
    check("http preview: 写回 r.preview_path", r_ok.preview_path == p_ok)
    if p_ok:
        with Image.open(p_ok) as im:
            check("http preview: 尺寸 <=320", max(im.size) <= 320, im.size)

    r_bad = Resource(f"{BASE}/img/bad.jpg", page_url=BASE + "/",
                     preview_url=f"{BASE}/img/bad.jpg", name="bad.jpg")
    p_bad = build_resource_preview(r_bad, HTTP_PREV, sess)
    check("http preview: 坏图返回空串且不抛", p_bad == "" and r_bad.preview_path == "", p_bad)

    # Discoverer._attach_image_previews：混合资源逐条处理，坏图不影响好图与列表
    r_mp4 = Resource(f"{BASE}/media/clip.mp4", page_url=BASE + "/",
                     preview_url=f"{BASE}/media/clip.mp4", name="clip.mp4")
    r_mp4.kind, r_mp4.category = "video", "videos"
    disc = Discoverer(session=sess, generate_previews=True, preview_dir=HTTP_PREV)
    disc._attach_image_previews([r_ok, r_bad, r_mp4])
    check("attach: 好图有预览", bool(r_ok.preview_path) and os.path.isfile(r_ok.preview_path))
    check("attach: 坏图条目保留且无预览", r_bad.preview_path == "")
    check("attach: 视频不生成预览（保持原样）", r_mp4.preview_path == "")
finally:
    sess.close()
    srv.shutdown()
    srv.server_close()

# ---------- Downloader._normalize_saved_image：落盘规整 + 重复保存幂等 ----------
DL_DIR = os.path.join(WORK, "dl")
os.makedirs(DL_DIR, exist_ok=True)
dl = Downloader(outdir=DL_DIR, session=FetchSession(proxy_enabled=False), workers=1)
try:
    # 模拟下载器刚把 webp 原件落到 images/big.webp（template 目标路径）
    dest_webp = os.path.join(DL_DIR, "images", "big.webp")
    os.makedirs(os.path.dirname(dest_webp), exist_ok=True)
    import shutil
    shutil.copyfile(webp_opaque, dest_webp)
    r_dl = Resource("http://x/big.webp", name="big.webp")
    r_dl.kind, r_dl.category = "image", "images"
    info1 = dl._normalize_saved_image(r_dl, dest_webp)
    check("download hook: 规整返回 info", info1 is not None and info1["ok"], info1)
    final_jpg = os.path.join(DL_DIR, "images", "big.jpg")
    check("download hook: 产出 big.jpg", os.path.isfile(final_jpg), os.listdir(
        os.path.dirname(dest_webp)))
    check("download hook: 原始 webp 已移除", not os.path.exists(dest_webp))
    check("download hook: r.local_path 指向产物", r_dl.local_path == final_jpg)
    with Image.open(final_jpg) as im:
        check("download hook: 产物 <=1920", max(im.size) <= 1920, im.size)
    hash_dl_1 = sha(final_jpg)

    # 第二轮：同一资源重新下载得到新的 big.webp，而 big.jpg 已存在且合规
    shutil.copyfile(webp_opaque, dest_webp)
    info2 = dl._normalize_saved_image(r_dl, dest_webp)
    check("download hook 二轮: 复用既有产物 reused", info2 and info2["reused"] is True, info2)
    check("download hook 二轮: 哈希不变", sha(final_jpg) == hash_dl_1)
    check("download hook 二轮: 新下载的 webp 原件被清理", not os.path.exists(dest_webp))
    files_img = sorted(os.listdir(os.path.join(DL_DIR, "images")))
    check("download hook 二轮: images 目录仍只有 big.jpg", files_img == ["big.jpg"], files_img)
finally:
    dl.session.close()

print(f"DONE  PASS={PASS} FAIL={FAIL}")
# 同 e2e_image_pipeline：跳过重型原生扩展的解释器收尾，避免本机偶发 teardown 崩溃
# 掩盖真实断言结果；先 flush 保证输出落盘。
sys.stdout.flush()
sys.stderr.flush()
os._exit(1 if FAIL else 0)
