import { describe, expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { bindTOCScrollSpy, highlightTOC, setupSidebarCollapse } from './sidebar';
import { initSidebarResize } from './sidebar-resize';
import { SIDEBAR_WIDTH_STORAGE_KEY } from '../preferences';

describe('sidebar scroll behavior', () => {
    test('highlightTOC reads scroll position from content wrapper', () => {
        const dom = new JSDOM(`<!doctype html><body>
            <main class="content-wrapper">
                <div id="content">
                    <h1 id="intro">Intro</h1>
                    <h2 id="details">Details</h2>
                </div>
            </main>
            <div class="toc-container">
                <a class="toc-link" href="#intro">Intro</a>
                <a class="toc-link" href="#details">Details</a>
            </div>
        </body>`, {
            url: 'http://localhost/docs/page',
        });
        const { document, history } = dom.window;
        Object.defineProperty(dom.window, 'innerWidth', {
            value: 1280,
            configurable: true,
        });
        const contentWrapper = document.querySelector('.content-wrapper') as HTMLElement;
        const intro = document.getElementById('intro') as HTMLElement;
        const details = document.getElementById('details') as HTMLElement;

        Object.defineProperty(contentWrapper, 'scrollTop', {
            value: 180,
            writable: true,
            configurable: true,
        });
        Object.defineProperty(intro, 'offsetTop', {
            value: 40,
            configurable: true,
        });
        Object.defineProperty(details, 'offsetTop', {
            value: 220,
            configurable: true,
        });

        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        const previousHTMLElement = globalThis.HTMLElement;
        const previousHistory = globalThis.history;
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;
        // @ts-expect-error test env override
        globalThis.history = history;

        try {
            highlightTOC();
            expect(document.querySelector('.toc-link[href="#details"]')?.classList.contains('active')).toBe(true);
            expect(document.querySelector('.toc-link[href="#intro"]')?.classList.contains('active')).toBe(false);
            expect(dom.window.location.hash).toBe('#details');
        } finally {
            globalThis.window = previousWindow;
            globalThis.document = previousDocument;
            globalThis.HTMLElement = previousHTMLElement;
            globalThis.history = previousHistory;
        }
    });

    test('bindTOCScrollSpy listens to both window and content wrapper', () => {
        const dom = new JSDOM(`<!doctype html><body>
            <main class="content-wrapper"></main>
        </body>`);
        const { document } = dom.window;
        const contentWrapper = document.querySelector('.content-wrapper') as HTMLElement;

        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        const previousHTMLElement = globalThis.HTMLElement;
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;

        try {
            let calls = 0;
            bindTOCScrollSpy(() => {
                calls++;
            });

            contentWrapper.dispatchEvent(new dom.window.Event('scroll'));
            dom.window.dispatchEvent(new dom.window.Event('scroll'));

            expect(calls).toBe(2);
        } finally {
            globalThis.window = previousWindow;
            globalThis.document = previousDocument;
            globalThis.HTMLElement = previousHTMLElement;
        }
    });

    test('toc collapsed icon expands the files pane and restores body state', () => {
        const dom = new JSDOM(`<!doctype html><body class="sidebar-collapsed">
            <aside class="files-pane sidebar sidebar-collapsed">
                <button id="sidebar-collapse-btn"></button>
                <section id="files-panel"></section>
                <button class="sidebar-icon-btn" data-panel="toc"></button>
            </aside>
        </body>`, {
            url: 'http://localhost/docs/page',
        });
        const { document } = dom.window;
        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        const previousHTMLElement = globalThis.HTMLElement;
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;

        try {
            setupSidebarCollapse();
            (document.querySelector('[data-panel="toc"]') as HTMLButtonElement).click();

            expect(document.body.classList.contains('sidebar-collapsed')).toBe(false);
            expect(document.querySelector('.files-pane')?.classList.contains('sidebar-collapsed')).toBe(false);
            expect(document.getElementById('sidebar-collapse-btn')?.getAttribute('aria-label')).toBe('Collapse sidebar');
        } finally {
            globalThis.window = previousWindow;
            globalThis.document = previousDocument;
            globalThis.HTMLElement = previousHTMLElement;
        }
    });

    test('toc collapsed icon expands files pane even in toc-right layout', () => {
        const dom = new JSDOM(`<!doctype html>
            <html data-layout="toc-right">
                <body class="sidebar-collapsed">
                    <aside class="files-pane sidebar sidebar-collapsed">
                        <button id="sidebar-collapse-btn"></button>
                        <section id="files-panel"></section>
                        <button class="sidebar-icon-btn" data-panel="toc"></button>
                    </aside>
                </body>
            </html>`, {
            url: 'http://localhost/docs/page',
        });
        const { document } = dom.window;
        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        const previousHTMLElement = globalThis.HTMLElement;
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;

        try {
            setupSidebarCollapse();
            (document.querySelector('[data-panel="toc"]') as HTMLButtonElement).click();

            expect(document.body.classList.contains('sidebar-collapsed')).toBe(false);
            expect(document.querySelector('.files-pane')?.classList.contains('sidebar-collapsed')).toBe(false);
        } finally {
            globalThis.window = previousWindow;
            globalThis.document = previousDocument;
            globalThis.HTMLElement = previousHTMLElement;
        }
    });

    test('hovering the files icon in the collapsed rail opens the file list flyout', async () => {
        const dom = new JSDOM(`<!doctype html><body class="sidebar-collapsed">
            <aside class="files-pane sidebar sidebar-collapsed">
                <button id="sidebar-collapse-btn"></button>
                <div class="sidebar-panels">
                    <section class="sidebar-panel sidebar-panel-files" id="files-panel">
                        <div class="sidebar-scroll"></div>
                    </section>
                </div>
                <button class="sidebar-icon-btn" data-panel="files"></button>
                <button class="sidebar-icon-btn" data-panel="toc"></button>
            </aside>
        </body>`, {
            url: 'http://localhost/docs/page',
        });
        const { document } = dom.window;
        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        const previousHTMLElement = globalThis.HTMLElement;
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;

        try {
            setupSidebarCollapse();
            const filesBtn = document.querySelector('[data-panel="files"]') as HTMLButtonElement;
            const panels = document.querySelector('.sidebar-panels') as HTMLElement;

            filesBtn.dispatchEvent(new dom.window.MouseEvent('mouseenter'));
            expect(panels.classList.contains('flyout-open')).toBe(true);
            expect(filesBtn.getAttribute('aria-expanded')).toBe('true');

            // 从图标移进浮层时不应立刻关闭
            filesBtn.dispatchEvent(new dom.window.MouseEvent('mouseleave'));
            panels.dispatchEvent(new dom.window.MouseEvent('mouseenter'));
            await new Promise(resolve => setTimeout(resolve, 240));
            expect(panels.classList.contains('flyout-open')).toBe(true);

            panels.dispatchEvent(new dom.window.MouseEvent('mouseleave'));
            await new Promise(resolve => setTimeout(resolve, 240));
            expect(panels.classList.contains('flyout-open')).toBe(false);
            expect(filesBtn.getAttribute('aria-expanded')).toBe('false');

            // 点击图标仍然展开侧栏，并收掉浮层
            filesBtn.dispatchEvent(new dom.window.MouseEvent('mouseenter'));
            filesBtn.click();
            expect(document.querySelector('.files-pane')?.classList.contains('sidebar-collapsed')).toBe(false);
            expect(panels.classList.contains('flyout-open')).toBe(false);
        } finally {
            globalThis.window = previousWindow;
            globalThis.document = previousDocument;
            globalThis.HTMLElement = previousHTMLElement;
        }
    });

    test('sidebar resize drag updates css variable and persists final width', () => {
        const dom = new JSDOM(`<!doctype html><body>
            <aside class="files-pane sidebar">
                <div class="sidebar-resize-handle" id="sidebar-resize-handle"></div>
            </aside>
        </body>`, {
            url: 'http://localhost/docs/page',
            pretendToBeVisual: true,
        });
        const { document } = dom.window;
        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        const previousHTMLElement = globalThis.HTMLElement;
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;

        try {
            const sidebar = document.querySelector('.files-pane') as HTMLElement;
            const handle = document.getElementById('sidebar-resize-handle') as HTMLElement;
            sidebar.getBoundingClientRect = () => ({
                width: 280,
                height: 800,
                top: 0,
                right: 280,
                bottom: 800,
                left: 0,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            });

            initSidebarResize();
            handle.dispatchEvent(new dom.window.MouseEvent('mousedown', {
                bubbles: true,
                button: 0,
                clientX: 280,
            }));
            expect(document.body.classList.contains('sidebar-is-resizing')).toBe(true);
            document.dispatchEvent(new dom.window.MouseEvent('mousemove', {
                bubbles: true,
                clientX: 340,
            }));
            document.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true }));

            expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe('340px');
            expect(dom.window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('340');
            expect(handle.classList.contains('is-resizing')).toBe(false);
            expect(document.body.style.cursor).toBe('');
            expect(document.body.classList.contains('sidebar-is-resizing')).toBe(false);
        } finally {
            globalThis.window = previousWindow;
            globalThis.document = previousDocument;
            globalThis.HTMLElement = previousHTMLElement;
        }
    });
});
