import { randomUUID } from 'node:crypto';
import { LLMError } from './errors.js';
import { isInteger, isString } from './validation.js';
import type { BudgetStore, BudgetReservation } from './types.js';
interface Account { limit:number;spent:number;reserved:number }
interface Reservation {token:BudgetReservation;state:'active'|'settled';cost?:number|null;executed?:boolean}
/** Atomic only inside this JavaScript process. Use a durable implementation for multiple workers. */
export class InMemoryBudgetStore implements BudgetStore {
  #accounts=new Map<string,Account>();#reservations=new Map<string,Reservation>();#keys=new Set<string>();#max:number;
  constructor(limits:Readonly<Record<string,number>>,options:{maxReservations?:number}={}){
    this.#max=options.maxReservations??100000;if(!isInteger(this.#max,1))throw new LLMError('configuration');
    for(const[id,limit]of Object.entries(limits)){if(!isString(id)||!isInteger(limit))throw new LLMError('configuration');this.#accounts.set(id,{limit,spent:0,reserved:0});}
  }
  async reserve(project_id:string,request_id:string,amount_nanos:number):Promise<BudgetReservation>{
    if(!isString(project_id)||!isString(request_id,512)||!isInteger(amount_nanos))throw new LLMError('configuration');
    const account=this.#accounts.get(project_id),key=JSON.stringify([project_id,request_id]);
    if(this.#keys.has(key))throw new LLMError('invalid_request');
    if(this.#reservations.size>=this.#max)throw new LLMError('budget_exceeded');
    if(!account||BigInt(account.spent)+BigInt(account.reserved)+BigInt(amount_nanos)>BigInt(account.limit))throw new LLMError('budget_exceeded');
    const token=Object.freeze({id:randomUUID(),project_id,amount_nanos});
    account.reserved+=amount_nanos;this.#keys.add(key);this.#reservations.set(token.id,{token,state:'active'});return token;
  }
  async settle(reservation:BudgetReservation,actual_cost_nanos:number|null,request_may_have_executed:boolean):Promise<void>{
    const stored=this.#reservations.get(reservation.id);
    if(!stored||stored.token!==reservation||!(actual_cost_nanos===null||isInteger(actual_cost_nanos))||typeof request_may_have_executed!=='boolean')throw new LLMError('configuration');
    if(stored.state==='settled'){
      if(stored.cost!==actual_cost_nanos||stored.executed!==request_may_have_executed)throw new LLMError('configuration');return;
    }
    const account=this.#accounts.get(reservation.project_id)!;
    const charged=actual_cost_nanos??(request_may_have_executed?reservation.amount_nanos:0);
    if(!Number.isSafeInteger(account.spent+charged)){
      account.spent=Number.MAX_SAFE_INTEGER;
    }else account.spent+=charged;
    account.reserved-=reservation.amount_nanos;stored.state='settled';stored.cost=actual_cost_nanos;stored.executed=request_may_have_executed;
  }
  snapshot(project_id:string):Readonly<{limit_nanos:number;spent_nanos:number;reserved_nanos:number;available_nanos:number}>{
    const a=this.#accounts.get(project_id);if(!a)throw new LLMError('configuration');
    return Object.freeze({limit_nanos:a.limit,spent_nanos:a.spent,reserved_nanos:a.reserved,available_nanos:Math.max(0,a.limit-a.spent-a.reserved)});
  }
}
