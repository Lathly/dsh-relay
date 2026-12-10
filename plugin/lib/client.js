export class RelayHttpClient {
    getBaseUrl;
    constructor(getBaseUrl) {
        this.getBaseUrl = getBaseUrl;
    }
    base() {
        return (this.getBaseUrl() || 'http://127.0.0.1:3095').replace(/\/+$/, '');
    }
    signalWithTimeout(timeoutMs, external) {
        const timer = AbortSignal.timeout(timeoutMs);
        return external ? AbortSignal.any([external, timer]) : timer;
    }
    async createThread(payload, timeoutMs = 8_000) {
        const res = await fetch(`${this.base()}/api/threads`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: this.signalWithTimeout(timeoutMs),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(`dsh-relay POST /api/threads failed (${res.status}): ${String(data.error || 'unknown error')}`);
        }
        return data;
    }
    async waitForThread(threadId, timeoutMs, signal) {
        const clamped = Math.max(1_000, Math.min(3_600_000, Math.floor(timeoutMs)));
        const res = await fetch(`${this.base()}/api/threads/${threadId}/wait?timeoutMs=${clamped}`, {
            method: 'GET',
            signal: this.signalWithTimeout(clamped + 10_000, signal),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(`dsh-relay GET /api/threads/${threadId}/wait failed (${res.status})`);
        }
        return data;
    }
    async resolveExternal(threadId, summary = 'Answered in DSH Web UI') {
        await fetch(`${this.base()}/api/threads/${threadId}/resolve-external`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ summary, source: 'dsh-web-ui' }),
            signal: this.signalWithTimeout(5_000),
        }).catch(() => { });
    }
    async getHealth(timeoutMs = 5_000) {
        const res = await fetch(`${this.base()}/api/health`, {
            method: 'GET',
            signal: this.signalWithTimeout(timeoutMs),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(`dsh-relay GET /api/health failed (${res.status})`);
        }
        return data;
    }
    async listOpenThreads(sessionId) {
        const query = sessionId
            ? `?status=open&kind=question&sessionId=${encodeURIComponent(sessionId)}`
            : '?status=open&kind=question';
        const res = await fetch(`${this.base()}/api/threads${query}`, {
            method: 'GET',
            signal: this.signalWithTimeout(5_000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok)
            return [];
        return (data.threads) ?? [];
    }
}
//# sourceMappingURL=client.js.map