import {sha256} from '../protocol.ts';
import {canonicalJson} from '../react-tool-registry.ts';

export type VerificationLayer='render'|'ocr'|'visual'|'geometry'|'calculation'|'support';
export type VerificationEvent={layer:VerificationLayer;hit:boolean;digest:string;invalidated?:boolean};

// The single bounded store underlying a live turn. No serialized credentials, decisions,
// approval grants, local evidence IDs or unverified negatives are eligible for reuse.
export class VerificationStore {
  private readonly entries=new Map<string,unknown>();
  protected readonly scope:string;
  readonly rejected=new Map<string,number>();
  readonly observe?:(event:VerificationEvent)=>void;
  hits=0;
  constructor(owner:string,turn:string,observe?:(event:VerificationEvent)=>void) {
    this.scope=sha256(JSON.stringify([owner,turn]));
    this.observe=observe;
  }
  identity(layer:VerificationLayer,values:unknown) {
    return sha256(canonicalJson([this.scope,'verification-v1',layer,values]));
  }
  has(key:string) {return this.entries.has(key);}
  get<T>(key:string,layer?:VerificationLayer,refresh=false):T|undefined {
    const invalidated=refresh&&this.entries.delete(key);
    const hit=this.entries.has(key);
    if(layer) this.observe?.({layer,hit,digest:key,invalidated});
    if(!hit) return;
    this.hits++;
    return structuredClone(this.entries.get(key)) as T;
  }
  put(key:string,value:unknown) {
    if(value===undefined) return;
    if(!this.entries.has(key)&&this.entries.size>=64) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key,structuredClone(value));
  }
}
