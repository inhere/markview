import { describe, expect, test } from 'bun:test';
import {
    startLiveShare,
    type LiveShareChannel,
    type LiveShareConnection,
    type LiveShareHandlers,
    type LiveShareLeaderApi,
    type LiveShareLockManager,
    type LiveShareState,
} from './live-share';
import { setupLiveReloadStatus } from './live-status';

// Fake Web Locks: 同一 name 只有一个持有者，callback 返回的 Promise 结束（或 close 触发 release）后才交给下一个等待者。
class FakeLockManager implements LiveShareLockManager {
    private busy = new Set<string>();
    private waiters = new Map<string, Array<() => void>>();

    request(name: string, _options: { mode: 'exclusive' }, callback: () => Promise<void>): Promise<void> {
        return new Promise<void>(resolve => {
            const grant = () => {
                this.busy.add(name);
                void Promise.resolve(callback()).finally(() => {
                    this.busy.delete(name);
                    resolve();
                    const next = this.waiters.get(name)?.shift();
                    if (next) {
                        next();
                    }
                });
            };
            if (this.busy.has(name)) {
                this.waiters.set(name, [...(this.waiters.get(name) ?? []), grant]);
            } else {
                grant();
            }
        });
    }
}

class FakeChannelHub {
    private channels = new Map<string, Set<FakeChannel>>();

    create(name: string): LiveShareChannel {
        const channel = new FakeChannel(this, name);
        const set = this.channels.get(name) ?? new Set<FakeChannel>();
        set.add(channel);
        this.channels.set(name, set);
        return channel;
    }

    broadcast(from: FakeChannel, message: unknown): void {
        for (const channel of this.channels.get(from.name) ?? []) {
            if (channel !== from && channel.onmessage) {
                channel.onmessage({ data: message });
            }
        }
    }

    remove(channel: FakeChannel): void {
        this.channels.get(channel.name)?.delete(channel);
    }
}

class FakeChannel implements LiveShareChannel {
    onmessage: null | ((event: { data: unknown }) => void) = null;
    closed = false;
    constructor(private readonly hub: FakeChannelHub, public readonly name: string) {}

    postMessage(message: unknown): void {
        if (!this.closed) {
            this.hub.broadcast(this, message);
        }
    }

    close(): void {
        this.closed = true;
        this.hub.remove(this);
    }
}

interface FakeSource {
    onopen: null | (() => void);
    onerror: null | (() => void);
    onmessage: null | ((event: { data: string }) => void);
    closed: boolean;
    close(): void;
}

function createFakeSource(): FakeSource {
    return {
        onopen: null,
        onerror: null,
        onmessage: null,
        closed: false,
        close() {
            this.closed = true;
        },
    };
}

interface FakeTab {
    reloads: string[];
    states: LiveShareState[];
    resyncs: number;
    connects: number;
    api: LiveShareLeaderApi | null;
    close(): void;
}

function createTab(
    hub: FakeChannelHub,
    options: { locks?: LiveShareLockManager | null; createChannel?: ((name: string) => LiveShareChannel | null) | null; key?: string } = {},
): FakeTab {
    const tab: FakeTab = {
        reloads: [],
        states: [],
        resyncs: 0,
        connects: 0,
        api: null,
        close: () => {},
    };
    const handlers: LiveShareHandlers = {
        connect(api): LiveShareConnection {
            tab.connects++;
            tab.api = api;
            return { close: () => {} };
        },
        onReload: data => tab.reloads.push(data),
        onState: state => tab.states.push(state),
        onResync: () => {
            tab.resyncs++;
        },
    };
    tab.close = startLiveShare(options.key ?? 'project', handlers, {
        locks: options.locks === undefined ? locksFrom(hub) : options.locks,
        createChannel: options.createChannel === undefined ? name => hub.create(name) : options.createChannel,
    });
    return tab;
}

// 每个 hub 对应一个独立的锁管理器（让 createTab 不要求调用方重复传 locks）。
const lockManagers = new WeakMap<FakeChannelHub, FakeLockManager>();
function locksFrom(hub: FakeChannelHub): LiveShareLockManager {
    let locks = lockManagers.get(hub);
    if (!locks) {
        locks = new FakeLockManager();
        lockManagers.set(hub, locks);
    }
    return locks;
}

async function flush(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0));
}

describe('live-share', () => {
    test('keeps one connection in the leader tab and forwards events to followers', () => {
        const hub = new FakeChannelHub();
        const leader = createTab(hub);
        const follower = createTab(hub);

        expect(leader.connects).toBe(1);
        expect(follower.connects).toBe(0);
        expect(leader.api).not.toBeNull();

        leader.api!.publishReload('{"type":"reload","files":["a.md"]}');
        expect(leader.reloads).toEqual(['{"type":"reload","files":["a.md"]}']);
        expect(follower.reloads).toEqual(['{"type":"reload","files":["a.md"]}']);

        leader.api!.publishState('offline');
        expect(leader.states).toEqual(['offline']);
        // follower 建连时发过 hello，leader 回了一次 live，随后收到 offline 广播
        expect(follower.states).toEqual(['live', 'offline']);

        leader.api!.publishResync();
        expect(leader.resyncs).toBe(1);
        expect(follower.resyncs).toBe(1);
    });

    test('hands leadership to the next tab when the leader closes', async () => {
        const hub = new FakeChannelHub();
        const first = createTab(hub);
        const second = createTab(hub);

        expect(first.connects).toBe(1);
        expect(second.connects).toBe(0);

        first.close();
        await flush();

        expect(second.connects).toBe(1);
        expect(second.api).not.toBeNull();

        second.api!.publishReload('{"type":"reload","files":["b.md"]}');
        expect(second.reloads).toEqual(['{"type":"reload","files":["b.md"]}']);
        expect(first.reloads).toEqual([]);
    });

    test('tells a newly opened tab the last known state', () => {
        const hub = new FakeChannelHub();
        const leader = createTab(hub);
        leader.api!.publishState('offline');

        const late = createTab(hub);

        expect(late.connects).toBe(0);
        expect(late.states).toEqual(['offline']);
    });

    test('isolates projects by share key', () => {
        const hub = new FakeChannelHub();
        const projectA = createTab(hub, { key: '/p/aaaaaaaaaaaa' });
        const projectB = createTab(hub, { key: '/p/bbbbbbbbbbbb' });

        expect(projectA.connects).toBe(1);
        expect(projectB.connects).toBe(1);

        projectA.api!.publishReload('reload');
        expect(projectB.reloads).toEqual([]);
    });

    test('falls back to a direct connection without Web Locks or a channel', () => {
        const hub = new FakeChannelHub();
        const withoutLocksA = createTab(hub, { locks: null });
        const withoutLocksB = createTab(hub, { locks: null });
        expect(withoutLocksA.connects).toBe(1);
        expect(withoutLocksB.connects).toBe(1);

        const noChannel = createTab(hub, { createChannel: null });
        expect(noChannel.connects).toBe(1);
    });

    test('two tabs driven by setupLiveReloadStatus share one EventSource', async () => {
        const hub = new FakeChannelHub();
        const locks = new FakeLockManager();
        const sources: FakeSource[] = [];
        let refreshA = 0;
        let refreshB = 0;
        const previousDocument = globalThis.document;
        globalThis.document = { getElementById: () => null } as unknown as Document;

        try {
            const closeA = setupLiveReloadStatus(
                () => {
                    const source = createFakeSource();
                    sources.push(source);
                    return source as unknown as EventSource;
                },
                null,
                null,
                async () => {
                    refreshA++;
                },
                { shareKey: '/p/aaaaaaaaaaaa', deps: { locks, createChannel: name => hub.create(name) } },
            );
            const closeB = setupLiveReloadStatus(
                () => {
                    const source = createFakeSource();
                    sources.push(source);
                    return source as unknown as EventSource;
                },
                null,
                null,
                async () => {
                    refreshB++;
                },
                { shareKey: '/p/aaaaaaaaaaaa', deps: { locks, createChannel: name => hub.create(name) } },
            );

            expect(sources).toHaveLength(1);
            sources[0].onmessage?.({ data: 'reload' });
            await flush();
            expect(refreshA).toBe(1);
            expect(refreshB).toBe(1);

            // leader 关闭后 follower 接手并建立唯一的新连接
            closeA();
            await flush();
            expect(sources).toHaveLength(2);

            sources[1].onmessage?.({ data: 'reload' });
            await flush();
            expect(refreshA).toBe(1);
            expect(refreshB).toBe(2);

            closeB();
            expect(sources[1].closed).toBe(true);
        } finally {
            globalThis.document = previousDocument;
        }
    });
});
