import { LLMError } from './errors.js';
export function abortError(signal?: AbortSignal, dispatched = true): LLMError {
  return signal?.reason instanceof LLMError ? new LLMError(signal.reason.code,{request_may_have_executed:dispatched})
    : new LLMError('cancelled',{request_may_have_executed:dispatched});
}
export function checkAbort(signal?: AbortSignal, dispatched = true): void { if(signal?.aborted)throw abortError(signal,dispatched); }
export async function withSignal<T>(work: Promise<T>, signal?: AbortSignal, dispatched = true): Promise<T> {
  checkAbort(signal,dispatched); if(!signal)return work;
  let listener:()=>void=()=>{};
  try {return await Promise.race([work,new Promise<never>((_,reject)=>{listener=()=>reject(abortError(signal,dispatched));signal.addEventListener('abort',listener,{once:true});if(signal.aborted)listener();})]);}
  finally {signal.removeEventListener('abort',listener);}
}
export function deadline(timeoutMs:number, external?:AbortSignal): { signal:AbortSignal; close():void } {
  const controller=new AbortController();
  const onAbort=()=>controller.abort(external?.reason instanceof LLMError?external.reason:new LLMError('cancelled'));
  external?.addEventListener('abort',onAbort,{once:true});if(external?.aborted)onAbort();
  const timer=setTimeout(()=>controller.abort(new LLMError('timeout')),timeoutMs);
  return {signal:controller.signal,close(){clearTimeout(timer);external?.removeEventListener('abort',onAbort);}};
}
export async function delay(ms:number,signal:AbortSignal):Promise<void>{
  checkAbort(signal,false);let timer:ReturnType<typeof setTimeout>|undefined;
  try{await withSignal(new Promise<void>(resolve=>{timer=setTimeout(resolve,ms);}),signal,false);}finally{clearTimeout(timer);}
}

/** Best-effort teardown cannot extend an expired deadline or hang on a faulty injected iterator. */
export async function boundedCleanup(work:()=>unknown|Promise<unknown>,signal?:AbortSignal):Promise<void>{
  let pending:Promise<unknown>;
  try{pending=Promise.resolve(work());}catch{return;}
  void pending.catch(()=>{});
  if(signal?.aborted)return;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{await withSignal(Promise.race([pending.catch(()=>{}),new Promise<void>(resolve=>{timer=setTimeout(resolve,100);})]),signal);}
  catch{/* Teardown failure does not replace the original result. */}
  finally{clearTimeout(timer);}
}
