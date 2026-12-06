import { readFileSync } from 'node:fs';
export const fixtures=JSON.parse(readFileSync(new URL('../../../tests/fixtures/conformance.v1.json',import.meta.url),'utf8'));
export const request=(overrides={})=>structuredClone({...fixtures.base_request,...overrides});
export const model=(provider='openai',overrides={})=>({id:provider,provider,model:'fixture-model',capabilities:['tools','json_schema','streaming','reasoning'],context_window:32768,max_output_tokens:1024,allowed_classifications:['public','internal','confidential'],input_nanos_per_token:1000,output_nanos_per_token:3000,reasoning_levels:['low','medium','high'],...overrides});
export const policy=(models,overrides={})=>({allowed_providers:[...new Set(models.map(m=>m.provider))],routes:{'*':models.map(m=>m.id)},max_attempts:3,timeout_ms:1000,max_retry_delay_ms:0,...overrides});
export const openaiBody=(text='Hello',overrides={})=>({model:'reported-fixture',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:text}}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12},...overrides});
export const anthropicBody=(text='Hello',overrides={})=>({model:'reported-fixture',role:'assistant',content:[{type:'text',text}],stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:2},...overrides});
export const googleBody=(text='Hello',overrides={})=>({modelVersion:'reported-fixture',candidates:[{index:0,finishReason:'STOP',content:{role:'model',parts:[{text}]}}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:2,totalTokenCount:12},...overrides});
export const code=(expected)=>error=>error?.code===expected;
export const schema={type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false};
export const tool={name:'lookup',parameters:{type:'object',properties:{q:{type:'string'}},required:['q'],additionalProperties:false}};
export const sse=(events,terminal=true)=>events.map(e=>typeof e==='string'?e:`data: ${JSON.stringify(e)}\r\n\r\n`).join('')+(terminal?'data: [DONE]\r\n\r\n':'');
export const openaiEvents=(text='Hi 🌊')=>[{model:'reported-fixture',choices:[{index:0,delta:{content:text},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:'stop'}]},{choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}}];
export function streamResponse(text,{fragment=3,onCancel=()=>{}}={}){const bytes=Buffer.from(text);let offset=0;return new Response(new ReadableStream({pull(controller){if(offset>=bytes.length){controller.close();return;}controller.enqueue(bytes.subarray(offset,offset+=fragment));},cancel(){onCancel();}}),{headers:{'content-type':'text/event-stream'}});}
export async function* byteChunks(text,size=1){const bytes=Buffer.from(text);for(let i=0;i<bytes.length;i+=size)yield bytes.subarray(i,i+size);}
export const collect=async(iterable)=>{const out=[];for await(const x of iterable)out.push(x);return out;};
