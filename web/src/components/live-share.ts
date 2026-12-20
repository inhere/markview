// 同源多标签页共享一条 SSE 连接。Chrome 对每个源只放 6 条 HTTP/1.1 并发连接，
// 每个标签页各开一条 EventSource 长连接会很快占满连接池，导致刷新和 API 请求一直 pending。
//
// 这里用 Web Locks 选出一个 leader 标签页（标签页关闭/刷新时锁会自动释放，排队中的下一个
// 标签页立刻接手并建立 EventSource）；leader 通过 BroadcastChannel 把 reload/状态/补刷树
// 消息广播给其他标签页。没有 Web Locks 或 BroadcastChannel 时退回单标签页直连。

export type LiveShareState = 'live' | 'offline';

export interface LiveShareConnection {
    close?(): void;
}

export interface LiveShareLeaderApi {
    publishReload(data: string): void;
    publishState(state: LiveShareState): void;
    publishResync(): void;
}

export interface LiveShareHandlers {
    connect(api: LiveShareLeaderApi): LiveShareConnection;
    onReload(data: string): void;
    onState(state: LiveShareState): void;
    onResync(): void;
}

export interface LiveShareLockManager {
    request(name: string, options: { mode: 'exclusive' }, callback: () => Promise<void>): Promise<void>;
}

export interface LiveShareChannel {
    onmessage: null | ((event: { data: unknown }) => void);
    postMessage(message: unknown): void;
    close(): void;
}

export interface LiveShareDeps {
    /** 默认取 navigator.locks；传 null 可强制单标签页模式。 */
    locks?: LiveShareLockManager | null;
    /** 默认用 BroadcastChannel；传 null 可强制单标签页模式。 */
    createChannel?: ((name: string) => LiveShareChannel | null) | null;
}

type ShareMessage =
    | { type: 'reload'; data: string }
    | { type: 'state'; state: LiveShareState }
    | { type: 'resync' }
    | { type: 'hello' };

function defaultLocks(): LiveShareLockManager | null {
    if (typeof navigator === 'undefined') {
        return null;
    }
    const locks = (navigator as Navigator & { locks?: LiveShareLockManager }).locks;
    return locks ?? null;
}

function defaultCreateChannel(name: string): LiveShareChannel | null {
    if (typeof BroadcastChannel === 'undefined') {
        return null;
    }
    return new BroadcastChannel(name) as unknown as LiveShareChannel;
}

function localLeaderApi(handlers: LiveShareHandlers): LiveShareLeaderApi {
    return {
        publishReload: data => handlers.onReload(data),
        publishState: state => handlers.onState(state),
        publishResync: () => handlers.onResync(),
    };
}

export function startLiveShare(key: string, handlers: LiveShareHandlers, deps: LiveShareDeps = {}): () => void {
    const locks = deps.locks === undefined ? defaultLocks() : deps.locks;
    const createChannel = deps.createChannel === undefined ? defaultCreateChannel : deps.createChannel;

    if (!locks || !createChannel) {
        const connection = handlers.connect(localLeaderApi(handlers));
        return () => connection.close?.();
    }
    const channel = createChannel(`markview-live:${key}`);
    if (!channel) {
        // 没有跨标签页通道时只让当前标签页直连，避免 follower 收不到任何事件。
        const connection = handlers.connect(localLeaderApi(handlers));
        return () => connection.close?.();
    }

    let closed = false;
    let leader = false;
    let release: null | (() => void) = null;
    let connection: LiveShareConnection | null = null;
    let lastState: LiveShareState = 'live';

    const post = (message: ShareMessage) => {
        if (!closed) {
            channel.postMessage(message);
        }
    };

    const api: LiveShareLeaderApi = {
        publishReload(data) {
            if (closed) {
                return;
            }
            handlers.onReload(data);
            channel.postMessage({ type: 'reload', data } satisfies ShareMessage);
        },
        publishState(state) {
            if (closed) {
                return;
            }
            lastState = state;
            handlers.onState(state);
            channel.postMessage({ type: 'state', state } satisfies ShareMessage);
        },
        publishResync() {
            if (closed) {
                return;
            }
            handlers.onResync();
            channel.postMessage({ type: 'resync' } satisfies ShareMessage);
        },
    };

    channel.onmessage = event => {
        if (closed) {
            return;
        }
        const message = event.data as ShareMessage | null;
        if (!message || typeof message !== 'object') {
            return;
        }
        if (message.type === 'reload') {
            handlers.onReload(message.data);
        } else if (message.type === 'state') {
            handlers.onState(message.state);
        } else if (message.type === 'resync') {
            handlers.onResync();
        } else if (message.type === 'hello' && leader) {
            // 新开的标签页先问一下当前状态，保证状态点在收到下一个事件前就是对的。
            post({ type: 'state', state: lastState });
        }
    };

    void locks
        .request(`markview-live:${key}`, { mode: 'exclusive' }, () => {
            if (closed) {
                return Promise.resolve();
            }
            return new Promise<void>(resolve => {
                leader = true;
                release = resolve;
                connection = handlers.connect(api);
            });
        })
        .catch(() => {
            // 拿不到锁时保持 follower 状态：宁可没有实时刷新，也不再多开一条 SSE。
        });

    post({ type: 'hello' });

    return () => {
        if (closed) {
            return;
        }
        closed = true;
        channel.onmessage = null;
        channel.close();
        connection?.close?.();
        release?.();
    };
}
