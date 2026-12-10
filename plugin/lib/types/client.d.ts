export interface RelayOptionInput {
    label: string;
    description?: string;
    questionId?: string;
}
export interface CreateThreadPayload {
    kind: 'question' | 'digest' | 'milestone' | 'alert' | 'info';
    source?: string | undefined;
    seat?: string | undefined;
    session_id?: string | undefined;
    title: string;
    body: string;
    recommendation?: string | undefined;
    options?: RelayOptionInput[] | undefined;
    questions?: unknown[] | undefined;
    blocking?: boolean | undefined;
    urgency?: 'normal' | 'high' | undefined;
    silent?: boolean | undefined;
}
export interface RelayThreadResponse {
    thread: {
        id: number;
        short_id: string;
        kind: string;
        status: string;
        seat: string | null;
        session_id: string | null;
        title: string;
    };
    short_id: string;
}
export interface RelayWaitResponse {
    status: 'answered' | 'resolved' | 'timeout' | 'closed';
    selected?: string | null;
    text?: string | null;
    source?: string | null;
}
export interface RelayHealthResponse {
    status: string;
    pending_count: number;
    settings: {
        loop_paused: boolean;
        pause_reason: string;
        steering_target: string;
        quiet_hours: string;
    };
    dsh: {
        reachable: boolean;
        sessionCount?: number;
        runningCount?: number;
    };
    telegram: {
        configured: boolean;
        polling: boolean;
        botUsername?: string | null;
    };
}
export declare class RelayHttpClient {
    private readonly getBaseUrl;
    constructor(getBaseUrl: () => string);
    private base;
    private signalWithTimeout;
    createThread(payload: CreateThreadPayload, timeoutMs?: number): Promise<RelayThreadResponse>;
    waitForThread(threadId: number, timeoutMs: number, signal?: AbortSignal): Promise<RelayWaitResponse>;
    resolveExternal(threadId: number, summary?: string): Promise<void>;
    getHealth(timeoutMs?: number): Promise<RelayHealthResponse>;
    listOpenThreads(sessionId?: string): Promise<Array<{
        id: number;
        short_id: string;
        title: string;
        status: string;
    }>>;
}
//# sourceMappingURL=client.d.ts.map