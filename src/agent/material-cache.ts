import { sha256 } from '../protocol.ts';
import type { Config } from '../config.ts';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { recognizeImage } from '../models.ts';

// In-memory, one instance per live user turn. Never carry evidence ids or verdicts across drafts.
export class MaterialCache {
  private readonly entries=new Map<string,unknown>();
  private readonly scope:string;
  hits=0;
  constructor(owner:string,turn:string) {this.scope=sha256(JSON.stringify([owner,turn]));}
  key(cfg:Pick<Config,'model'>,image:ImageContent,page:number,operation:string,options?:unknown) {
    return sha256(JSON.stringify([this.scope,sha256(image.data),image.mimeType,page,operation,options,sha256(JSON.stringify(cfg.model))]));
  }
  async render(id:string,digest:string,mime:string,page:number,load:()=>Promise<ImageContent>) {
    const key=sha256(JSON.stringify([this.scope,'render',id,digest,mime,page]));
    const hit=this.get<ImageContent>(key);
    if(hit) return hit;
    const image=await load();
    this.put(key,image);
    return image;
  }
  get<T>(key:string):T|undefined {
    if(!this.entries.has(key)) return;
    this.hits++;
    return structuredClone(this.entries.get(key)) as T;
  }
  put(key:string,value:unknown) {
    if(this.entries.size>=64) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key,structuredClone(value));
  }
  ocr(key:string) {
    const hit=this.get<Awaited<ReturnType<typeof recognizeImage>>>(key);
    if(hit) return {...hit,usage:undefined};
  }
}
