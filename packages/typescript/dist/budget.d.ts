import type { BudgetStore, BudgetReservation } from './types.js';
/** Atomic only inside this JavaScript process. Use a durable implementation for multiple workers. */
export declare class InMemoryBudgetStore implements BudgetStore {
    #private;
    constructor(limits: Readonly<Record<string, number>>, options?: {
        maxReservations?: number;
    });
    reserve(project_id: string, request_id: string, amount_nanos: number): Promise<BudgetReservation>;
    settle(reservation: BudgetReservation, actual_cost_nanos: number | null, request_may_have_executed: boolean): Promise<void>;
    snapshot(project_id: string): Readonly<{
        limit_nanos: number;
        spent_nanos: number;
        reserved_nanos: number;
        available_nanos: number;
    }>;
}
