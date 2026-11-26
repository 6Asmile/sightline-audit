"""Normalize a single uploaded product photo for the PNG-based evidence reader."""
import base64
import io
import json
import sys

try:
    from PIL import Image
    with Image.open(io.BytesIO(sys.stdin.buffer.read(8 * 1024 * 1024 + 1)), formats=[sys.argv[1]]) as photo:
        if photo.width * photo.height > 16_000_000 or getattr(photo, "n_frames", 1) != 1:
            raise ValueError("请提供单帧、1600 万像素以内的商品图片。")
        photo.thumbnail((2500, 2500))
        rendered = io.BytesIO()
        photo.convert("RGB").save(rendered, format="PNG")
        print(json.dumps({"data": base64.b64encode(rendered.getvalue()).decode("ascii")}))
except ImportError:
    print(json.dumps({"error": "WebP/BMP 转换需要 Pillow，可先上传 PNG 或 JPEG。"}))
except Exception:
    print(json.dumps({"error": "无法读取该图片，请提供完整的单帧图片，像素总数最多 1600 万。"}))
