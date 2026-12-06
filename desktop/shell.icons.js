const paths = new Map([
  ['sun','M10 13.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm0-11v1m0 13v1M2.5 10h1m13 0h1M4.7 4.7l.7.7m9.2 9.2.7.7m0-10.6-.7.7m-9.2 9.2-.7.7'],
  ['moon','M16.8 12.5A7 7 0 0 1 7.5 3.2a7 7 0 1 0 9.3 9.3Z'],
  ['refresh','M16 8a6 6 0 1 0 0 5m0-9v4h-4'],
  ['settings','M8.5 3h3l.5 2 1.2.7 2-.6 1.5 2.6-1.5 1.4v1.8l1.5 1.4-1.5 2.6-2-.6-1.2.7-.5 2h-3l-.5-2-1.2-.7-2 .6-1.5-2.6 1.5-1.4V9.1L3.3 7.7l1.5-2.6 2 .6L8 5Zm4 7a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z'],
  ['close','m5 5 10 10M15 5 5 15'],
]);
export function paintIcon(host, name) {
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');
  for (const [key,value] of Object.entries({viewBox:'0 0 20 20',width:'18',height:'18',fill:'none',stroke:'currentColor','stroke-width':'1.6','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'})) svg.setAttribute(key,value);
  const path=document.createElementNS(ns,'path');
  path.setAttribute('d',paths.get(name));
  svg.append(path);
  host.replaceChildren(svg);
}
