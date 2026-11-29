"""Find the four ruled lines surrounding a cell located by its printed headers."""
import base64
import io
import json
import sys

from PIL import Image


def locate(payload):
    im=Image.open(io.BytesIO(base64.b64decode(payload['image'],validate=True))).convert('L')
    im.thumbnail((1400,1400))
    w,h=im.size
    px=im.load()
    center_x,center_y=round(payload['x']*w),round(payload['y']*h)

    def sides(center, cross, axis, cross_axis, sample):
        radius=max(10,round(cross_axis*.18))
        low,high=max(0,cross-radius),min(cross_axis,cross+radius)
        if high-low<12:
            return None
        lines=[]
        search=max(8,round(axis*.24))
        for pos in range(max(0,center-search),min(axis,center+search)):
            if sum(sample(pos,k)<130 for k in range(low,high)) >= (high-low)*.63:
                lines.append(pos)
        before=next((pos for pos in reversed(lines) if pos<center-4),None)
        after=next((pos for pos in lines if pos>center+4),None)
        if before is None or after is None or after-before<axis*.016 or after-before>axis*.31:
            return None
        return before,after

    xs=sides(center_x,center_y,w,h,lambda x,y:px[x,y])
    ys=sides(center_y,center_x,h,w,lambda y,x:px[x,y])
    if xs and ys:
        return [xs[0]/w,ys[0]/h,xs[1]/w,ys[1]/h]
    return None


try:
    print(json.dumps(locate(json.load(sys.stdin))))
except (KeyError,TypeError,ValueError,OSError,IndexError):
    print('null')
