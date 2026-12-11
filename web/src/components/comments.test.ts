import { describe, expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import {
    buildQuoteBlock,
    commentDraftKey,
    commentExpandedKey,
    selectionInContent,
    setupComments,
    resetCommentsForPage,
    stripFrontMatter,
} from './comments';

async function withDOM(html: string, run: (window: JSDOM['window'], document: Document) => void | Promise<void>) {
    const dom = new JSDOM(html, {
        url: 'http://127.0.0.1/docs/guide.md',
        pretendToBeVisual: true,
    });
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const previousHTMLElement = globalThis.HTMLElement;
    const previousFetch = globalThis.fetch;

    try {
        // @ts-expect-error test env override
        globalThis.window = dom.window;
        // @ts-expect-error test env override
        globalThis.document = dom.window.document;
        // @ts-expect-error test env override
        globalThis.HTMLElement = dom.window.HTMLElement;
        // 必须等异步用例跑完再恢复全局，否则面板里的 fetch/document 会落回真实环境。
        await run(dom.window, dom.window.document);
    } finally {
        globalThis.window = previousWindow;
        globalThis.document = previousDocument;
        globalThis.HTMLElement = previousHTMLElement;
        globalThis.fetch = previousFetch;
    }
}

describe('comment helpers', () => {
    test('strips the comment front matter', () => {
        const content = '---\nmarkview: comments\nsource: docs/guide.md\ncreated: 2026-01-11 14:30\n---\n\n第一行\n第二行\n';

        expect(stripFrontMatter(content)).toBe('第一行\n第二行\n');
        expect(stripFrontMatter('没有 front matter')).toBe('没有 front matter');
        expect(stripFrontMatter('---\nno end')).toBe('---\nno end');
    });

    test('quotes selected text as a markdown block', () => {
        expect(buildQuoteBlock('需要调整的段落')).toBe('> 需要调整的段落\n\n');
        expect(buildQuoteBlock('第一行\n\n第二行')).toBe('> 第一行\n>\n> 第二行\n\n');
    });

    test('keys drafts per source file', () => {
        expect(commentDraftKey('docs/guide.md')).toBe('markview:comment-draft:docs/guide.md');
        expect(commentExpandedKey()).toBe('markview:comment-expanded');
    });

    test('reads the selection only inside the content area', async () => {
        await withDOM(`<!doctype html><body>
            <article id="content"><p>正文段落</p></article>
            <p id="outside">外面的文字</p>
        </body>`, (window: JSDOM['window'], document: Document) => {
            const content = document.getElementById('content') as HTMLElement;
            const selection = window.getSelection();
            expect(selection).not.toBeNull();
            if (!selection) {
                return;
            }

            const inside = document.createRange();
            inside.selectNodeContents(content);
            selection.removeAllRanges();
            selection.addRange(inside);
            expect(selectionInContent(content)).toBe('正文段落');

            const outside = document.createRange();
            outside.selectNodeContents(document.getElementById('outside') as HTMLElement);
            selection.removeAllRanges();
            selection.addRange(outside);
            expect(selectionInContent(content)).toBe('');
        });
    });
});

describe('comment panel', () => {
    test('renders saved comments, toggles editing and expands the panel', async () => {
        await withDOM(`<!doctype html><body>
            <button id="comment-toggle" hidden></button>
            <article id="content"><p>正文</p></article>
            <script id="current-file-path-data" type="application/json">"docs/guide.md"</script>
        </body>`, (async (window: JSDOM['window'], document: Document) => {
            const requests: Array<{ url: string; init?: RequestInit }> = [];
            globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input);
                requests.push({ url, init });
                if (url.includes('/api/comments/preview')) {
                    return new Response('<h2>结构建议</h2><p>渲染后的评论</p>', { status: 200, headers: { 'Content-Type': 'text/html' } });
                }
                if (url.startsWith('/api/comments') && (!init || init.method !== 'POST')) {
                    return new Response(JSON.stringify({ files: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                if (url.startsWith('/api/comments')) {
                    return new Response(JSON.stringify({ file: 'docs/guide-mk-comments-2601111430.md', name: 'guide-mk-comments-2601111430.md', created: '2026-01-11 14:30', updated: '2026-01-11 14:31' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return new Response('---\nmarkview: comments\n---\n\n已保存的正文\n', { status: 200 });
            }) as typeof fetch;

            setupComments();

            const toggle = document.getElementById('comment-toggle') as HTMLButtonElement;
            expect(toggle.hidden).toBe(false);

            toggle.click();
            await new Promise(resolve => setTimeout(resolve, 20));

            const panel = document.querySelector('.comment-panel') as HTMLElement;
            expect(panel.hidden).toBe(false);

            const textarea = document.getElementById('comment-text') as HTMLTextAreaElement;
            textarea.value = '这段建议改一下';
            textarea.dispatchEvent(new window.Event('input'));

            (document.getElementById('comment-save') as HTMLButtonElement).click();
            await new Promise(resolve => setTimeout(resolve, 40));

            const saveRequest = requests.find(request => request.init?.method === 'POST');
            expect(saveRequest).toBeDefined();
            const headers = (saveRequest?.init?.headers ?? {}) as Record<string, string>;
            expect(headers['X-MarkView-Action']).toBe('comments');
            expect(JSON.parse(String(saveRequest?.init?.body))).toEqual({
                source: 'docs/guide.md',
                file: '',
                content: '这段建议改一下',
            });
            expect((document.getElementById('comment-status') as HTMLElement).textContent).toContain('已保存到');
            expect(window.localStorage.getItem(commentDraftKey('docs/guide.md'))).toContain('已保存的正文');

            // 保存后默认用服务端渲染结果查看，而不是继续显示 textarea 文本
            const preview = document.getElementById('comment-preview') as HTMLElement;
            expect(preview.hidden).toBe(false);
            expect(textarea.hidden).toBe(true);
            expect(preview.textContent).toContain('渲染后的评论');
            expect(preview.querySelector('h2')).not.toBeNull();
            expect(requests.some(request => request.url.includes('/api/comments/preview'))).toBe(true);

            // 「编辑」回到 textarea 并把按钮换成「预览」
            const mode = document.getElementById('comment-mode') as HTMLButtonElement;
            expect(mode.hidden).toBe(false);
            expect(mode.textContent).toBe('编辑');
            mode.click();
            expect(textarea.hidden).toBe(false);
            expect(preview.hidden).toBe(true);
            expect(mode.textContent).toBe('预览');

            // 放大按钮：宽高加大并记住选择
            const expand = document.querySelector('.comment-panel-expand') as HTMLButtonElement;
            expect(panel.classList.contains('comment-panel--expanded')).toBe(false);
            expand.click();
            expect(panel.classList.contains('comment-panel--expanded')).toBe(true);
            expect(window.localStorage.getItem(commentExpandedKey())).toBe('true');
            expand.click();
            expect(panel.classList.contains('comment-panel--expanded')).toBe(false);

            resetCommentsForPage();
            expect(panel.hidden).toBe(true);
        }) as unknown as (window: JSDOM['window'], document: Document) => Promise<void>);
    });
});
