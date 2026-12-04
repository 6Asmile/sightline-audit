"""Find ruled frames that physically surround two observed text regions."""
import base64
import io
import json
import sys

from PIL import Image


def locate(payload):
    image = Image.open(io.BytesIO(base64.b64decode(payload['image'], validate=True))).convert('L')
    image.thumbnail((1600, 1600))
    width, height = image.size
    pixels = image.load()

    def frame(box):
        x0, y0, x1, y1 = [
            round(value * size) for value, size in zip(box, (width, height, width, height))
        ]
        margin = max(2, round(width * .01))
        span_start = min(width - 1, x0 + margin)
        span_end = min(width, max(x1 - margin, x0 + round(width * .09)))
        if not (0 < x0 < x1 < width and 0 < y0 < y1 < height) or span_end <= span_start:
            return None
        scan = max(6, height // 4)

        def horizontal(y):
            return sum(pixels[x, y] < 160 for x in range(span_start, span_end)) >= (span_end - span_start) * .92

        top = next((y for y in range(y0 - 1, max(-1, y0 - scan), -1) if horizontal(y)), None)
        bottom = next((y for y in range(y1, min(height, y1 + scan)) if horizontal(y)), None)
        if top is None or bottom is None or bottom - top < 8:
            return None

        def vertical(x):
            return sum(pixels[x, y] < 160 for y in range(top + 1, bottom)) >= (bottom - top - 1) * .90

        left = next((x for x in range(x0 - 1, -1, -1) if vertical(x)), None)
        right = next((x for x in range(x1, width) if vertical(x)), None)
        if left is None or right is None:
            return None
        return [left, top, right, bottom]

    frames = [frame(box) for box in payload['boxes']]
    if len(frames) != 2 or any(box is None for box in frames):
        return None
    upper, lower = sorted(frames, key=lambda box: box[1])
    left, right = sorted(frames, key=lambda box: box[0])
    vertical_gap = any(
        all(pixels[x, y] >= 160 for x in (upper[0], upper[2], lower[0], lower[2]))
        for y in range(upper[3] + 1, lower[1])
    )
    horizontal_gap = any(
        all(pixels[x, y] >= 160 for y in (left[1], left[3], right[1], right[3]))
        for x in range(left[2] + 1, right[0])
    )
    if not (vertical_gap or horizontal_gap):
        return None
    return [min(upper[0], lower[0]) / width, upper[1] / height,
            max(upper[2], lower[2]) / width, max(upper[3], lower[3]) / height]


try:
    print(json.dumps(locate(json.load(sys.stdin))))
except (KeyError, TypeError, ValueError, OSError, IndexError):
    print('null')
