"""Locate long, parallel thin contours interrupted by the photograph boundary."""
import json
import io
import sys
from PIL import Image

frame = json.loads(sys.argv[1])
image = Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('L')
image.thumbnail((650, 650))
pixels = image.load()
width, height = image.size
for side, clipped in enumerate([frame[0] < .045, frame[1] < .045, frame[2] > .955, frame[3] > .955]):
    if not clipped:
        continue
    across, along = (width, height) if side % 2 == 0 else (height, width)
    if across < 100 or along < 100:
        continue
    strip = range(0, round(across * .27), max(1, across // 110))
    depth = max(4, along // 90)

    def sample(x, y):
        x = across - 1 - x if side >= 2 else x
        return pixels[x, y] if side % 2 == 0 else pixels[y, x]

    ends = [frame[1], frame[3]] if side % 2 == 0 else [frame[0], frame[2]]
    hits = []
    for bound in ends:
        for y in range(max(depth, round((bound-.055)*along)), min(along-depth, round((bound+.055)*along))):
            count = sum(min(sample(x, y-depth), sample(x, y+depth))-sample(x, y) > 28 for x in strip)
            touching = min(sample(0,y-depth),sample(0,y+depth))-sample(0,y) > 28
            if touching and count >= .78*len(strip):
                hits.append(y/along)
                break
    if len(hits)==2 and hits[1]-hits[0]>.17:
        start, end = round(hits[0]*1000)-8, round(hits[1]*1000)+8
        print(json.dumps([[0,start,125,end],[start,0,end,125],[875,start,1000,end],[start,875,end,1000]][side]))
        break
else:
    print('null')
