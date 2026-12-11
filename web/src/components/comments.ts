import { readAppConfig } from '../app-config';
import { ensureHighlightLanguages, safeHighlightElement } from '../highlight';
import { projectURL } from '../project-url';
import { readJSONScript } from '../util';

// 评论（批注）面板：右上角固定抽屉，把整段文本写进
// <源文件名>-mk-comments-<yymmddhhMM>.md，命名与内容规则由服务端 /api/comments 负责。
// 查看已有评论时显示服务端渲染后的 markdown，需要改动再切到编辑态。

export interface CommentFileEntry {
    file: string;
    name: string;
    created: string;
    updated: string;
}

interface CommentDraft {
    file: string;
    content: string;
}

const CURRENT_FILE_PATH_DATA_ID = 'current-file-path-data';
const DRAFT_PREFIX = 'markview:comment-draft:';
const EXPANDED_KEY = 'markview:comment-expanded';
const NEW_FILE_OPTION = '';
const COMMENT_ACTION_HEADER = 'X-MarkView-Action';
const COMMENT_ACTION_VALUE = 'comments';

// commentDraftKey 按源文件区分草稿，刷新或跳转回来都不丢未保存内容。
export function commentDraftKey(source: string): string {
    return `${DRAFT_PREFIX}${source}`;
}

// commentExpandedKey 记住面板是否处于放大态。
export function commentExpandedKey(): string {
    return EXPANDED_KEY;
}

// stripFrontMatter 去掉评论文件的 front matter，只把正文放进编辑框。
export function stripFrontMatter(text: string): string {
    const normalized = text.replace(/\r\n/g, '\n');
    if (!normalized.startsWith('---\n')) {
        return normalized;
    }
    const end = normalized.indexOf('\n---', 3);
    if (end < 0) {
        return normalized;
    }
    const afterDelimiter = normalized.indexOf('\n', end + 1);
    return afterDelimiter < 0 ? '' : normalized.slice(afterDelimiter + 1).replace(/^\n+/, '');
}

// buildQuoteBlock 把正文里选中的文字变成 markdown 引用块。
export function buildQuoteBlock(text: string): string {
    const lines = text.replace(/\r\n/g, '\n').trim().split('\n');
    const quoted = lines.map(line => (line.trim() ? `> ${line.trim()}` : '>'));
    return `${quoted.join('\n')}\n\n`;
}

// selectionInContent 只取文章正文（#content）里的选区，避免把工具栏文字也带进来。
export function selectionInContent(content: HTMLElement | null): string {
    if (!content) {
        return '';
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return '';
    }
    const range = selection.getRangeAt(0);
    const anchorInside = content.contains(range.startContainer) && content.contains(range.endContainer);
    return anchorInside ? selection.toString().trim() : '';
}

interface CommentPanelElements {
    panel: HTMLElement;
    select: HTMLSelectElement;
    textarea: HTMLTextAreaElement;
    preview: HTMLElement;
    status: HTMLElement;
    save: HTMLButtonElement;
    mode: HTMLButtonElement;
    expand: HTMLButtonElement;
    close: HTMLButtonElement;
    toggle: HTMLButtonElement;
}

let panelElements: CommentPanelElements | null = null;
let currentSource = '';
let currentFile = '';
let pendingQuote = '';
let draftTimer: ReturnType<typeof setTimeout> | undefined;

function currentSourcePath(): string {
    const value = readJSONScript<string>(CURRENT_FILE_PATH_DATA_ID);
    return typeof value === 'string' ? value.trim() : '';
}

function apiURL(query: string): string {
    return projectURL(`/api/comments${query}`, readAppConfig().basePath);
}

function readDraft(source: string): CommentDraft | null {
    try {
        const raw = window.localStorage.getItem(commentDraftKey(source));
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw) as Partial<CommentDraft>;
        return { file: typeof parsed.file === 'string' ? parsed.file : '', content: typeof parsed.content === 'string' ? parsed.content : '' };
    } catch {
        return null;
    }
}

function writeDraft(source: string, draft: CommentDraft) {
    try {
        window.localStorage.setItem(commentDraftKey(source), JSON.stringify(draft));
    } catch {
        // localStorage 不可用时只失去草稿，不影响保存
    }
}

function clearDraft(source: string) {
    try {
        window.localStorage.removeItem(commentDraftKey(source));
    } catch {
        // 忽略
    }
}

function readExpanded(): boolean {
    try {
        return window.localStorage.getItem(EXPANDED_KEY) === 'true';
    } catch {
        return false;
    }
}

function applyExpanded(elements: CommentPanelElements, expanded: boolean) {
    elements.panel.classList.toggle('comment-panel--expanded', expanded);
    elements.expand.setAttribute('aria-pressed', expanded ? 'true' : 'false');
    elements.expand.title = expanded ? '还原面板大小' : '放大面板';
    try {
        window.localStorage.setItem(EXPANDED_KEY, expanded ? 'true' : 'false');
    } catch {
        // 忽略
    }
}

function setStatus(elements: CommentPanelElements, message: string) {
    elements.status.textContent = message;
}

function buildPanel(): CommentPanelElements {
    const panel = document.createElement('aside');
    panel.className = 'comment-panel';
    panel.hidden = true;
    panel.innerHTML = `
        <header class="comment-panel-header">
            <span class="comment-panel-title">写评论</span>
            <span class="comment-panel-actions">
                <button class="comment-panel-expand" type="button" title="放大面板" aria-label="放大面板" aria-pressed="false">⤢</button>
                <button class="comment-panel-close" type="button" title="关闭评论面板" aria-label="关闭评论面板">×</button>
            </span>
        </header>
        <div class="comment-panel-body">
            <select class="comment-panel-select" id="comment-file-select" aria-label="评论文件"></select>
            <div class="comment-panel-preview" id="comment-preview" hidden></div>
            <textarea class="comment-panel-text" id="comment-text" placeholder="写下对这篇文章的评论，Ctrl/Cmd+Enter 保存"></textarea>
        </div>
        <footer class="comment-panel-footer">
            <button class="comment-panel-mode" id="comment-mode" type="button" hidden>编辑</button>
            <span class="comment-panel-status" id="comment-status"></span>
            <button class="comment-panel-save" id="comment-save" type="button">保存</button>
        </footer>
    `;
    document.body.appendChild(panel);

    return {
        panel,
        select: panel.querySelector('.comment-panel-select') as HTMLSelectElement,
        textarea: panel.querySelector('.comment-panel-text') as HTMLTextAreaElement,
        preview: panel.querySelector('.comment-panel-preview') as HTMLElement,
        status: panel.querySelector('.comment-panel-status') as HTMLElement,
        save: panel.querySelector('.comment-panel-save') as HTMLButtonElement,
        mode: panel.querySelector('.comment-panel-mode') as HTMLButtonElement,
        expand: panel.querySelector('.comment-panel-expand') as HTMLButtonElement,
        close: panel.querySelector('.comment-panel-close') as HTMLButtonElement,
        toggle: document.getElementById('comment-toggle') as HTMLButtonElement,
    };
}

function renderFileOptions(elements: CommentPanelElements, files: CommentFileEntry[], selected: string) {
    elements.select.innerHTML = '';
    const createOption = document.createElement('option');
    createOption.value = NEW_FILE_OPTION;
    createOption.textContent = '＋ 新建评论文件';
    elements.select.appendChild(createOption);

    files.forEach(entry => {
        const option = document.createElement('option');
        option.value = entry.file;
        option.textContent = `${entry.name}（${entry.updated || entry.created}）`;
        elements.select.appendChild(option);
    });
    elements.select.value = files.some(entry => entry.file === selected) ? selected : NEW_FILE_OPTION;
}

function showEditor(elements: CommentPanelElements, file: string) {
    elements.preview.hidden = true;
    elements.textarea.hidden = false;
    elements.mode.hidden = file === '';
    elements.mode.textContent = '预览';
    elements.textarea.focus();
}

async function showPreview(elements: CommentPanelElements, file: string) {
    if (!file) {
        showEditor(elements, '');
        return;
    }
    elements.preview.hidden = false;
    elements.textarea.hidden = true;
    elements.mode.hidden = false;
    elements.mode.textContent = '编辑';
    elements.preview.textContent = '加载中…';

    const response = await fetch(apiURL(`/preview?file=${encodeURIComponent(file)}`), { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`渲染评论失败（${response.status}）`);
    }
    // 服务端已经去掉 front matter 只渲染正文，不会把元信息渲染成表格。
    const html = (await response.text()).trim();
    elements.preview.innerHTML = html || '<p class="comment-panel-empty">这条评论还没有内容。</p>';
    elements.preview.querySelectorAll('pre code').forEach(block => {
        if (block instanceof HTMLElement) {
            ensureHighlightLanguages();
            safeHighlightElement(block);
        }
    });
}

async function loadFiles(source: string): Promise<CommentFileEntry[]> {
    const response = await fetch(apiURL(`?source=${encodeURIComponent(source)}`), { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`加载评论列表失败（${response.status}）`);
    }
    const data = (await response.json()) as { files?: CommentFileEntry[] };
    return Array.isArray(data.files) ? data.files : [];
}

async function loadCommentBody(file: string): Promise<string> {
    const response = await fetch(projectURL(`/${file}?q=raw`, readAppConfig().basePath), { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`读取评论文件失败（${response.status}）`);
    }
    return stripFrontMatter(await response.text());
}

async function saveComment(source: string, file: string, content: string): Promise<CommentFileEntry> {
    const response = await fetch(apiURL(''), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            [COMMENT_ACTION_HEADER]: COMMENT_ACTION_VALUE,
        },
        body: JSON.stringify({ source, file, content }),
    });
    const data = (await response.json().catch(() => ({}))) as Partial<CommentFileEntry> & { error?: string };
    if (!response.ok) {
        throw new Error(data.error || `保存失败（${response.status}）`);
    }
    return {
        file: data.file || '',
        name: data.name || '',
        created: data.created || '',
        updated: data.updated || '',
    };
}

async function selectExistingFile(elements: CommentPanelElements, file: string) {
    if (!file) {
        currentFile = '';
        elements.textarea.value = '';
        showEditor(elements, '');
        return;
    }
    currentFile = file;
    try {
        elements.textarea.value = await loadCommentBody(file);
        await showPreview(elements, file);
        setStatus(elements, '');
    } catch (error) {
        setStatus(elements, error instanceof Error ? error.message : '读取评论文件失败');
    }
}

async function openPanel(elements: CommentPanelElements) {
    const source = currentSourcePath();
    if (!source) {
        return;
    }
    currentSource = source;
    elements.panel.hidden = false;
    applyExpanded(elements, readExpanded());

    const draft = readDraft(source);
    // 点击按钮时浏览器可能已经收起选区，所以优先用 mousedown 时抓到的文本。
    const quoted = pendingQuote || selectionInContent(document.getElementById('content'));
    pendingQuote = '';
    setStatus(elements, '');

    try {
        const files = await loadFiles(source);
        renderFileOptions(elements, files, draft?.file ?? '');
    } catch (error) {
        setStatus(elements, error instanceof Error ? error.message : '加载评论失败');
    }

    const selected = elements.select.value;
    if (draft?.content) {
        currentFile = draft.file;
        elements.textarea.value = draft.content;
        showEditor(elements, draft.file);
        return;
    }
    if (selected) {
        await selectExistingFile(elements, selected);
        return;
    }

    currentFile = '';
    elements.textarea.value = quoted ? buildQuoteBlock(quoted) : '';
    showEditor(elements, '');
}

function closePanel(elements: CommentPanelElements) {
    elements.panel.hidden = true;
    currentSource = '';
    currentFile = '';
}

function scheduleDraftSave(elements: CommentPanelElements) {
    if (!currentSource) {
        return;
    }
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
        writeDraft(currentSource, { file: elements.select.value, content: elements.textarea.value });
    }, 250);
}

function syncToggleVisibility(toggle: HTMLButtonElement | null) {
    if (!toggle) {
        return;
    }
    toggle.hidden = currentSourcePath() === '';
}

export function setupComments() {
    if (panelElements) {
        return;
    }
    const elements = buildPanel();
    panelElements = elements;
    syncToggleVisibility(elements.toggle);
    applyExpanded(elements, readExpanded());

    elements.toggle?.addEventListener('mousedown', () => {
        pendingQuote = selectionInContent(document.getElementById('content'));
    });

    elements.toggle?.addEventListener('click', () => {
        if (elements.panel.hidden) {
            void openPanel(elements);
            return;
        }
        closePanel(elements);
    });

    elements.close.addEventListener('click', () => closePanel(elements));

    elements.expand.addEventListener('click', () => {
        applyExpanded(elements, !elements.panel.classList.contains('comment-panel--expanded'));
    });

    elements.mode.addEventListener('click', () => {
        if (elements.mode.textContent === '编辑') {
            showEditor(elements, currentFile);
            return;
        }
        if (currentFile) {
            void showPreview(elements, currentFile).catch(error => {
                setStatus(elements, error instanceof Error ? error.message : '渲染评论失败');
            });
        }
    });

    elements.select.addEventListener('change', () => {
        void selectExistingFile(elements, elements.select.value);
    });

    elements.textarea.addEventListener('input', () => scheduleDraftSave(elements));

    elements.textarea.addEventListener('keydown', event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            void handleSave(elements);
        }
    });

    elements.save.addEventListener('click', () => {
        void handleSave(elements);
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !elements.panel.hidden) {
            closePanel(elements);
        }
    });
}

async function handleSave(elements: CommentPanelElements) {
    if (!currentSource) {
        return;
    }
    elements.save.disabled = true;
    setStatus(elements, '保存中…');
    try {
        const saved = await saveComment(currentSource, elements.select.value, elements.textarea.value);
        clearDraft(currentSource);
        setStatus(elements, `已保存到 ${saved.name}`);
        const files = await loadFiles(currentSource);
        renderFileOptions(elements, files, saved.file);
        currentFile = saved.file;
        elements.textarea.value = await loadCommentBody(saved.file);
        writeDraft(currentSource, { file: saved.file, content: elements.textarea.value });
        await showPreview(elements, saved.file);
    } catch (error) {
        setStatus(elements, error instanceof Error ? error.message : '保存失败');
    } finally {
        elements.save.disabled = false;
    }
}

// resetCommentsForPage 在站内导航后同步：关闭面板、按新页面刷新按钮可见性，避免写错文章。
export function resetCommentsForPage() {
    if (panelElements) {
        closePanel(panelElements);
        syncToggleVisibility(panelElements.toggle);
    }
}
