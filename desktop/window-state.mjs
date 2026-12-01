export function restoreWindow(saved, displays) {
  const fallback = { width:1260, height:850, maximized:false };
  if (!saved || !['x','y','width','height'].every(key=>Number.isFinite(saved[key])) ||
      saved.width<420 || saved.height<520) return fallback;
  const overlap = display => {
    const x = Math.max(0,Math.min(saved.x+saved.width,display.x+display.width)-Math.max(saved.x,display.x));
    const y = Math.max(0,Math.min(saved.y+saved.height,display.y+display.height)-Math.max(saved.y,display.y));
    return x>=160 && y>=80 ? x*y : 0;
  };
  const best = displays.map(display=>({ display, area:overlap(display) }))
    .sort((a,b)=>b.area-a.area)[0];
  if (!best?.area) return fallback;
  const { x, y, width, height } = best.display;
  const w = Math.min(saved.width,width);
  const h = Math.min(saved.height,height);
  return { x:Math.max(x,Math.min(saved.x,x+width-w)), y:Math.max(y,Math.min(saved.y,y+height-h)),
    width:w, height:h, maximized:saved.maximized===true };
}
