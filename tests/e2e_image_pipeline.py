"""图片预览 + 保存规整 端到端测试（本地 HTTP 混合批次，无外网/浏览器）。

覆盖任务验收的主链路：
- 同一批混合类型资源（9 图片含 2 张损坏 + 视频/音频/文档/压缩包 5 个）
  经 Discoverer 发现：条目数完整、好图带 <=320 本地预览、坏图条目保留且无预览、
  整批不中断；
- Downloader 保存：图片统一通用格式（JPEG/PNG/GIF）、最长边 <=1920、
  透明通道保留（不发黑）、WebP 转 JPEG/PNG；其他类型字节原样；
- 同一稳定服务连续第二轮 发现+保存：文件数量与 SHA-256 清单不变、无 _1 重复。

运行: python tests/e2e_image_pipeline.py
"""
import http.server
import os
import shutil
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

WORK = tempfile.mkdtemp(prefix="ws_e2e_image_")
os.environ["RESOURCES_ARCHIVE_FILE"] = os.path.join(WORK, "state", "archive.json")
os.environ["RESOURCES_DEAD_FILE"] = os.path.join(WORK, "state", "dead.json")
os.environ["RESOURCES_PREVIEW_DIR"] = os.path.join(WORK, "previews")
os.environ["RESOURCES_PER_HOST_INTERVAL"] = "0"
os.environ["RESOURCES_PROXY_ENABLED"] = "0"
os.environ["RESOURCES_PROXY"] = ""
os.environ["RESOURCES_IMAGE_PREVIEW"] = "1"
os.makedirs(os.path.join(WORK, "state"), exist_ok=True)

import config

config.PROXY_ENABLED = False
config.DEFAULT_PROXY = ""

from PIL import Image, ImageDraw

import gui_fetch
from gui_crawler import Discoverer, Downloader
from gui_fetch import FetchSession
import image_pipeline as ip

# 本地 HTTP 测试只验证发现/图片规整逻辑，不涉及 TLS 指纹。
# 在构造任何会话前关闭 curl_cffi 后端：FetchSession 会改走纯 Python requests，
# 避免原生 libcurl 句柄在线程池/反复建关场景下的偶发堆损坏（与被测逻辑无关）。
gui_fetch.CURL_CFFI_AVAILABLE = False

PASS = 0
FAIL = 0


def make_test_session() -> FetchSession:
    """构造一个纯 requests 后端、直连本地服务器的会话（生命周期由 run_round 关闭）。"""
    return FetchSession(proxy_enabled=False)


def check(name, cond, detail=""):
    global PASS, FAIL
    if bool(cond):
        PASS += 1
        print(f"PASS {name}")
    else:
        FAIL += 1
        print(f"FAIL {name} {detail}")


def sha256(path):
    return ip.sha256_file(path)


# ---------------- 构造混合批次 ----------------
FX = os.path.join(WORK, "fixtures")
MEDIA = os.path.join(FX, "media")
os.makedirs(MEDIA, exist_ok=True)

fixture_files: dict[str, str] = {}  # url path -> 本地文件


def emit(rel, data: bytes, ctype: str):
    p = os.path.join(MEDIA, rel)
    with open(p, "wb") as f:
        f.write(data)
    fixture_files[f"/media/{rel}"] = p
    return p


def jpg(rel, w, h, seed):
    img = Image.new("RGB", (w, h), (40 + seed * 17 % 80, 90, 160))
    d = ImageDraw.Draw(img)
    d.rectangle([w // 6, h // 6, 5 * w // 6, 5 * h // 6], fill=(220, 60, 60))
    d.ellipse([w // 3, h // 3, 2 * w // 3, 2 * h // 3], fill=(250, 220, 40))
    p = os.path.join(MEDIA, rel)
    img.save(p, "JPEG", quality=90)
    fixture_files[f"/media/{rel}"] = p


def alpha_png(rel, w, h):
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.ellipse([int(w * 0.15), int(h * 0.15), int(w * 0.85), int(h * 0.85)],
              fill=(20, 180, 90, 255))
    img.save(os.path.join(MEDIA, rel), "PNG")
    fixture_files[f"/media/{rel}"] = os.path.join(MEDIA, rel)


def alpha_webp(rel, w, h):
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([100, 100, w - 100, h - 100], radius=40,
                        fill=(10, 20, 30, 200))
    img.save(os.path.join(MEDIA, rel), "WEBP", quality=90)
    fixture_files[f"/media/{rel}"] = os.path.join(MEDIA, rel)


def opaque_webp(rel, w, h):
    img = Image.new("RGB", (w, h), (12, 123, 200))
    ImageDraw.Draw(img).polygon(
        [(w // 2, h // 10), (w - w // 10, h - h // 10), (w // 10, h - h // 10)],
        fill=(255, 200, 0))
    img.save(os.path.join(MEDIA, rel), "WEBP", quality=90)
    fixture_files[f"/media/{rel}"] = os.path.join(MEDIA, rel)


def animated_gif(rel):
    frames = []
    for i in range(4):
        fr = Image.new("P", (240, 160), i * 30 % 256)
        ImageDraw.Draw(fr).ellipse([20 + i * 15, 30, 220 - i * 15, 130], fill=(100, 200, 255))
        frames.append(fr)
    frames[0].save(os.path.join(MEDIA, rel), "GIF", save_all=True,
                   append_images=frames[1:], duration=120, loop=0)
    fixture_files[f"/media/{rel}"] = os.path.join(MEDIA, rel)


jpg("photo_large_3200x2133.jpg", 3200, 2133, 1)
wide_png = os.path.join(MEDIA, "photo_wide_4000x1200.png")
Image.new("RGB", (4000, 1200), (230, 235, 240)).save(wide_png, "PNG")
fixture_files["/media/photo_wide_4000x1200.png"] = wide_png
alpha_png("alpha_logo_1200x1200.png", 1200, 1200)
alpha_webp("alpha_photo_1800x1200.webp", 1800, 1200)
opaque_webp("big_webp_2600x1800.webp", 2600, 1800)
animated_gif("animated_240x160.gif")
jpg("tiny_160x120.jpg", 160, 120, 5)
emit("corrupt_undecodable.jpg",
     b"\xff\xd8\xff\xe0\x00\x10JFIF" + b"CORRUPT-JPEG-BODY-" * 120, "image/jpeg")
emit("broken_webp.webp",
     b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 32 + b"BROKEN-WEBP-" * 120,
     "image/webp")
emit("clip_video.mp4",
     b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 4000
     + b"FAKE-MP4-" * 120, "video/mp4")
emit("song_audio.mp3",
     b"ID3\x03\x00\x00\x00\x00\x00\x20" + b"\x00" * 64 + b"LAME" + b"FAKE-MP3-" * 200,
     "audio/mpeg")
emit("doc_report.pdf",
     b"%PDF-1.4\n1 0 obj<< /Type /Catalog >>endobj\n"
     + b"Fake PDF content line " * 200, "application/pdf")
emit("notes.txt", "这是纯文本文档，验证非图片原样保存。\n".encode("utf-8") * 200,
     "text/plain")
emit("archive_bundle.zip",
     b"PK\x03\x04\x14\x00\x00\x00\x08\x00" + b"\x00" * 30 + b"bundle.dat"
     + b"\x00" * 100 + b"FAKE-ZIP-PAYLOAD-" * 200,
     "application/zip")

image_rels = [p for p in fixture_files if any(
    p.endswith(ext) for ext in (".jpg", ".jpeg", ".png", ".webp", ".gif"))]
other_rels = [(p, fixture_files[p]) for p in fixture_files if p not in image_rels]

img_tags = "\n".join(f'  <img src="{p}" alt="img">' for p in image_rels)
media_tags = []
for p, _fx in other_rels:
    if p.endswith(".mp4"):
        media_tags.append(f'  <video src="{p}"></video>')
    elif p.endswith(".mp3"):
        media_tags.append(f'  <audio src="{p}"></audio>')
    else:
        media_tags.append(f'  <a href="{p}">{os.path.basename(p)}</a>')
with open(os.path.join(FX, "index.html"), "w", encoding="utf-8") as f:
    f.write(f'<!doctype html><html><body><h1>mixed</h1>{img_tags}\n'
            + "\n".join(media_tags) + "</body></html>")


# ---------------- 本地服务器 ----------------
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        from urllib.parse import urlparse
        path = urlparse(self.path).path
        if path == "/index.html":
            body = open(os.path.join(FX, "index.html"), "rb").read()
            ctype = "text/html; charset=utf-8"
        elif path in fixture_files:
            with open(fixture_files[path], "rb") as f:
                body = f.read()
            ctype = {
                ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
                ".gif": "image/gif", ".mp4": "video/mp4", ".mp3": "audio/mpeg",
                ".pdf": "application/pdf", ".txt": "text/plain",
                ".zip": "application/zip",
            }.get(os.path.splitext(path)[1].lower(), "application/octet-stream")
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{PORT}"
print(f"fixture server: {BASE}  (工作目录 {WORK})")

OUT1 = os.path.join(WORK, "out1")
OUT2 = os.path.join(WORK, "out2")


def run_round(out_dir: str, preview_dir: str):
    sess = make_test_session()
    try:
        d = Discoverer(session=sess, preview_dir=preview_dir)
        resources, _title = d.discover(BASE + "/index.html")
        dl = Downloader(outdir=out_dir, session=sess, workers=4)
        dl.start(resources)
        return resources, dl
    finally:
        sess.close()


def manifest(out_dir: str) -> dict[str, str]:
    sig = {}
    for base, _dirs, files in os.walk(out_dir):
        for fn in files:
            if fn in ("failures.json", "stats.json"):
                continue
            p = os.path.join(base, fn)
            sig[os.path.relpath(p, out_dir)] = sha256(p)
    return sig


# ---------------- 第一轮：发现 + 保存 ----------------
resources, dl = run_round(OUT1, os.path.join(WORK, "previews1"))
check("发现条目总数=14", len(resources) == 14, f"got {len(resources)}")
kinds = {}
for r in resources:
    kinds[r.kind] = kinds.get(r.kind, 0) + 1
check("图片条目=9", kinds.get("image") == 9, str(kinds))
check("非图片条目=5", sum(v for k, v in kinds.items() if k != "image") == 5, str(kinds))
check("下载统计 14 成功 0 失败",
      dl.stat.downloaded == 14 and dl.stat.failed == 0, (dl.stat.downloaded, dl.stat.failed, dl.failures))

img_res = [r for r in resources if r.kind == "image"]
with_prev = [r for r in img_res if r.preview_path and os.path.isfile(r.preview_path)]
check("7 张可解码图片均有本地预览", len(with_prev) == 7,
      [(r.name, r.preview_path) for r in img_res])
for r in with_prev:
    info = ip.peek_image(r.preview_path)
    check(f"预览尺寸<=320: {r.name}", info and max(info["width"], info["height"]) <= 320, info)
bad = {r.name: r.preview_path for r in img_res
       if r.name in ("corrupt_undecodable.jpg", "broken_webp.webp")}
check("2 张坏图条目保留且无预览", len(bad) == 2 and all(not v for v in bad.values()), bad)

# 保存产物核对
saved_imgs = []
for rel in manifest(OUT1):
    p = os.path.join(OUT1, rel)
    try:
        with Image.open(p) as im:
            meta = {"format": (im.format or "").upper(), "w": im.size[0], "h": im.size[1],
                    "alpha": im.mode in ("RGBA", "LA", "PA")
                    or (im.mode == "P" and im.info.get("transparency") is not None)}
            im.load()
        saved_imgs.append((rel, meta, p))
    except Exception:
        pass
check("保存后可解码规整图片=7", len(saved_imgs) == 7, [r for r, _, _ in saved_imgs])
check("所有保存图片最长边<=1920", all(max(m["w"], m["h"]) <= 1920 for _, m, _ in saved_imgs),
      [(r, m) for r, m, _ in saved_imgs])
fmts = {m["format"] for _, m, _ in saved_imgs}
check("格式均为通用 JPEG/PNG/GIF", fmts <= {"JPEG", "PNG", "GIF"}, fmts)
by_name = {os.path.basename(rel): (meta, p) for rel, meta, p in saved_imgs}
logo = by_name.get("alpha_logo_1200x1200.png")
check("透明PNG 保留 alpha", bool(logo and logo[0]["format"] == "PNG" and logo[0]["alpha"]),
      logo and logo[0])
if logo:
    with Image.open(logo[1]) as im:
        check("透明PNG 角点 alpha=0（未变黑）", im.convert("RGBA").getpixel((2, 2))[3] == 0)
aw = by_name.get("alpha_photo_1800x1200.png")
check("透明WebP -> PNG 且保留 alpha",
      bool(aw and aw[0]["format"] == "PNG" and aw[0]["alpha"]), aw and aw[0])
if aw:
    with Image.open(aw[1]) as im:
        check("透明WebP 角点 alpha=0", im.convert("RGBA").getpixel((2, 2))[3] == 0)
bw = by_name.get("big_webp_2600x1800.jpg")
check("不透明WebP -> JPEG 且最长边=1920",
      bool(bw and bw[0]["format"] == "JPEG" and max(bw[0]["w"], bw[0]["h"]) == 1920),
      bw and bw[0])
big = by_name.get("photo_large_3200x2133.jpg")
check("超大JPEG -> 1920x1280", bool(big and (big[0]["w"], big[0]["h"]) == (1920, 1280)),
      big and big[0])
check("动画GIF 保留 GIF", by_name.get("animated_240x160.gif", (None,))[0]
      and by_name["animated_240x160.gif"][0]["format"] == "GIF")
# 损坏图原始保留
kept_bad = [rel for rel in manifest(OUT1)
            if os.path.basename(rel) in ("corrupt_undecodable.jpg", "broken_webp.webp")]
check("2 张不可解码图片原始文件保留", len(kept_bad) == 2, kept_bad)
# 非图片字节一致
for rel_url, fx_path in other_rels:
    name = os.path.basename(rel_url)
    hits = [rel for rel in manifest(OUT1) if os.path.basename(rel) == name]
    check(f"非图片原样保存且字节一致: {name}",
          bool(hits) and sha256(os.path.join(OUT1, hits[0])) == sha256(fx_path), hits)

sig1 = manifest(OUT1)
prev1 = sorted(os.listdir(os.path.join(WORK, "previews1")))
check("预览目录 7 个文件", len([f for f in prev1 if not f.startswith(".")]) == 7, prev1)

# ---------------- 第二轮：同一稳定服务再跑一遍（同 out/preview/存档） ----------------
resources2, dl2 = run_round(OUT1, os.path.join(WORK, "previews1"))
check("第二轮发现条目数仍=14", len(resources2) == 14)
check("第二轮下载统计 14/0（存档/续载命中）",
      dl2.stat.downloaded == 14 and dl2.stat.failed == 0,
      (dl2.stat.downloaded, dl2.stat.failed))
sig2 = manifest(OUT1)
check("第二轮后文件清单与哈希完全一致", sig1 == sig2,
      f"counts {len(sig1)} vs {len(sig2)}; "
      f"diff={[k for k in set(sig1)|set(sig2) if sig1.get(k)!=sig2.get(k)][:8]}")
dup = [k for k in sig2 if os.path.splitext(os.path.basename(k))[0].endswith("_1")]
check("第二轮后无 _1 重复文件", not dup, dup)
prev2 = sorted(f for f in os.listdir(os.path.join(WORK, "previews1")) if not f.startswith("."))
check("第二轮预览文件数仍=7（缓存复用）", len(prev2) == 7, prev2)

srv.shutdown()
srv.server_close()

# 清理临时工作目录（保留失败现场时可设 KEEP_E2E_IMAGE=1）
if os.environ.get("KEEP_E2E_IMAGE") != "1":
    shutil.rmtree(WORK, ignore_errors=True)

print(f"DONE  PASS={PASS} FAIL={FAIL}")
# 本机环境加载了 curl_cffi/playwright(lxml/greenlet)/Pillow 等原生扩展，
# 解释器收尾阶段偶发原生堆崩溃（发生在全部断言与 DONE 之后）；
# 显式 flush 后用 os._exit 结束，跳过不可控的原生 teardown，保证退出码真实反映断言结果。
sys.stdout.flush()
sys.stderr.flush()
os._exit(1 if FAIL else 0)
