import {VerificationStore} from './verification-store.ts';
import { sha256 } from '../protocol.ts';
import type { Config } from '../config.ts';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { recognizeImage } from '../models.ts';

// In-memory, one instance per live user turn. Never carry evidence ids or verdicts across drafts.
export class MaterialCache extends VerificationStore {
  key(cfg:Pick<Config,'model'>,image:ImageContent,page:number,operation:string,options?:unknown) {
    return sha256(JSON.stringify([this.scope,sha256(image.data),image.mimeType,page,operation,options,sha256(JSON.stringify(cfg.model))]));
  }
  async render(id:string,digest:string,mime:string,page:number,load:()=>Promise<ImageContent>) {
    const key=this.identity('render',[id,digest,mime,page,'native-v1']);
    const hit=this.get<ImageContent>(key,'render');
    if(hit) return hit;
    const image=await load();
    this.put(key,image);
    return image;
  }
  ocr(key:string,refresh=false) {
    const hit=this.get<Awaited<ReturnType<typeof recognizeImage>>>(key,'ocr',refresh);
    if(hit) return {...hit,usage:undefined};
  }
}
