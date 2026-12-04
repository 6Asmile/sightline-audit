"""Crop an original page, preserving the source mapping in the caller."""
import base64
import io
import json
import sys
from PIL import Image

payload = json.load(sys.stdin)
image = Image.open(io.BytesIO(base64.b64decode(payload['image'], validate=True)))
bbox = payload['bbox']
w, h = image.size
crop = image.crop((round(bbox[0]*w), round(bbox[1]*h), round(bbox[2]*w), round(bbox[3]*h)))
if min(crop.size) < 1:
    raise ValueError('Empty crop')
crop.thumbnail((2200, 2200))
if max(crop.size) < 1200:
    scale = 1200 / max(crop.size)
    crop = crop.resize((round(crop.width*scale), round(crop.height*scale)))
out = io.BytesIO()
crop.convert('RGB').save(out, format='PNG')
print(json.dumps(base64.b64encode(out.getvalue()).decode('ascii')))
