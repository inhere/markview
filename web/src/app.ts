// Mark as ES module so `declare global` works correctly
export {};

// 引入 highlight.css 和 app.css
import './style/highlight.css';
import './style/app.css';

import { ensureHighlightLanguages, safeHighlightElement } from './highlight';
import { setupLiveReloadStatus } from './components/live-status';
import { enhanceMermaidContent, setupMermaidModal } from './components/mermaid';
import { enhanceImagesInContent, setupImageModal } from './components/image-modal';
import { setupContentSearch } from './components/content-search';
import {
    applyPageSnapshot,
    parsePageSnapshot,
    type PageSnapshot,
} from './page';
import {
    DEFAULT_FONT_SIZE,
    MAX_FONT_SIZE,
    MIN_FONT_SIZE,
    persistFontSize,
    persistLayoutWidth,
    readStoredLayoutMode,
    readPreviewPreferences,
    readStoredPreferences,
    readSidebarPreferences,
    resolveLayoutMode,
    type LayoutWidth,
    type ColorScheme,
    type ThemePreset,
    DEFAULT_COLOR_SCHEME,
    DEFAULT_THEME,
    persistColorScheme,
    persistTheme,
    persistToolbarCollapsed,
} from './preferences';
import {
    bindTOCScrollSpy,
    generateTOC,
    highlightTOC,
    renderFileTree,
    setupSidebarCollapse,
} from './components/sidebar';
import {
    applyInitialSidebarWidth,
    initSidebarResize,
} from './components/sidebar-resize';
import {
    applyInitialPreviewWidth,
    initPreviewResize,
} from './components/preview-resize';
import {
    buildContentBaseURL,
    getContentScrollTop,
    isInlineNavigablePath,
    readJSONScript,
    rewriteAttributeURLs,
    scrollContentTo,
    scrollToHash,
} from './util';
import {
    configureLinkPreview,
    enhanceLinksInContent,
    isImagePreviewPath,
    isPreviewableContentPath,
    openPreviewPanel,
    setupLinkPreview,
} from './components/link-preview';
import { enhanceCodeBlocks } from './components/code-copy';
import { enhanceTablesInContent } from './components/table-overflow';
import { resetCommentsForPage, setupComments } from './components/comments';
import { readAppConfig } from './app-config';
import { projectURL } from './project-url';
import type { AppConfig, AppLayout } from './app-config';
import {
    applyLayoutMode,
    setupLayoutControls,
} from './components/layout-mode';
import { setupTocToggle } from './components/toc-toggle';

interface RenderPageOptions {
    hash?: string;
    preserveScrollY?: number | null;
}

interface NavigationTarget {
    kind: 'page' | 'hash' | 'preview';
    url: URL;
}

type HistoryMode = 'push' | 'replace' | 'none';

const CONTENT_SELECTOR = '#content';
const FILE_META_SELECTOR = '#file-meta';
const FILE_TREE_DATA_ID = 'file-tree-data';
const CURRENT_FILE_PATH_DATA_ID = 'current-file-path-data';
const PAGE_MOUNT_SELECTORS = {
    contentSelector: CONTENT_SELECTOR,
    fileMetaSelector: FILE_META_SELECTOR,
    fileTreeDataId: FILE_TREE_DATA_ID,
    currentFilePathDataId: CURRENT_FILE_PATH_DATA_ID,
} as const;

let navigationController: AbortController | null = null;
let navigationRequestId = 0;
let setupCompleted = false;
let renderedUrl = new URL(window.location.href);

async function enhancePageContent() {
    const contentRoot = document.querySelector(CONTENT_SELECTOR);
    if (!(contentRoot instanceof HTMLElement)) {
        return;
    }

    ensureHighlightLanguages();

    contentRoot.querySelectorAll('pre code').forEach(block => {
        if (!(block instanceof HTMLElement)) {
            return;
        }
        if (block.classList.contains('language-mermaid')) {
            return;
        }
        if (block.dataset.highlighted === 'yes') {
            return;
        }
        safeHighlightElement(block);
    });

    enhanceCodeBlocks(contentRoot);
    await enhanceMermaidContent(contentRoot);
    enhanceImagesInContent(contentRoot);
    enhanceTablesInContent(contentRoot);
    // 站内导航后重新判定右上角「写评论」按钮（目录页不能写）。
    resetCommentsForPage();
}

function setupToolbar(appConfig: AppConfig, initialLayout: AppLayout) {
    const toolbar = document.getElementById('toolbar');
    if (!toolbar) {
        return;
    }

    const storedPreferences = readStoredPreferences();
    const widthButtons = toolbar.querySelectorAll('[data-width]');
    const fontReset = document.getElementById('font-reset');
    const fontIncrease = document.getElementById('font-inc');
    const fontDecrease = document.getElementById('font-dec');
    const toolbarToggle = document.getElementById('toolbar-toggle');
    const colorSchemeSelect = document.getElementById('color-scheme-select') as HTMLSelectElement | null;
    const themeSelect = document.getElementById('theme-select') as HTMLSelectElement | null;

    let currentFontSize = storedPreferences.fontSize;

    if (storedPreferences.toolbarCollapsed !== false) {
        toolbar.classList.remove('expanded');
    } else {
        toolbar.classList.add('expanded');
    }

    applyLayoutWidth(widthButtons, storedPreferences.layoutWidth);
    applyFontSize(currentFontSize);
    applyColorScheme(storedPreferences.colorScheme);
    applyTheme(storedPreferences.theme);

    if (colorSchemeSelect) {
        colorSchemeSelect.value = storedPreferences.colorScheme;
        colorSchemeSelect.addEventListener('change', () => {
            const scheme = colorSchemeSelect.value as ColorScheme;
            applyColorScheme(scheme);
        });
    }

    if (themeSelect) {
        themeSelect.value = storedPreferences.theme;
        themeSelect.addEventListener('change', () => {
            const theme = themeSelect.value as ThemePreset;
            applyTheme(theme);
        });
    }

    toolbarToggle?.addEventListener('click', () => {
        const isExpanded = toolbar.classList.toggle('expanded');
        persistToolbarCollapsed(!isExpanded);
    });

    widthButtons.forEach(button => {
        button.addEventListener('click', () => {
            const width = (button as HTMLElement).dataset.width as LayoutWidth | undefined;
            if (!width) {
                return;
            }

            applyLayoutWidth(widthButtons, width);
        });
    });

    fontIncrease?.addEventListener('click', () => {
        if (currentFontSize < MAX_FONT_SIZE) {
            currentFontSize++;
            applyFontSize(currentFontSize);
        }
    });

    fontDecrease?.addEventListener('click', () => {
        if (currentFontSize > MIN_FONT_SIZE) {
            currentFontSize--;
            applyFontSize(currentFontSize);
        }
    });

    fontReset?.addEventListener('click', () => {
        currentFontSize = DEFAULT_FONT_SIZE;
        applyFontSize(currentFontSize);
    });

    setupLayoutControls({
        documentRef: document,
        configuredLayout: appConfig.layout,
        initialLayout,
    });
}

async function renderCurrentPage(options: RenderPageOptions = {}) {
    rewriteContentRelativeURLs();
    renderFileTree({
        treeRootId: 'file-tree',
        treeDataId: FILE_TREE_DATA_ID,
        currentFilePathDataId: CURRENT_FILE_PATH_DATA_ID,
    });
    generateTOC();
    await enhancePageContent();
    highlightTOC();

    // 增强链接预览
    const content = document.querySelector(CONTENT_SELECTOR);
    if (content instanceof HTMLElement && window.innerWidth >= 1024) {
        enhanceLinksInContent(content);
    }

    const applyScroll = () => {
        if (options.hash) {
            scrollToHash(options.hash);
            return;
        }

        if (typeof options.preserveScrollY === 'number') {
            scrollContentTo(options.preserveScrollY);
            return;
        }

        scrollContentTo(0);
    };

    requestAnimationFrame(() => {
        applyScroll();
        highlightTOC();
    });
}

async function fetchPageSnapshot(url: URL): Promise<PageSnapshot> {
    navigationController?.abort();

    const requestId = ++navigationRequestId;
    const controller = new AbortController();
    navigationController = controller;

    const fetchUrl = new URL(url.toString());
    fetchUrl.searchParams.set('q', 'main');

    console.log('[page-content] loading:', fetchUrl.toString());
    const response = await fetch(fetchUrl.toString(), {
        cache: 'no-store',
        headers: {
            'X-MarkView-Navigation': 'inline',
        },
        signal: controller.signal,
    });

    if (!response.ok) {
        throw new Error(`Navigation request failed with ${response.status}`);
    }

    const contentType = response.headers.get('Content-Type') || '';
    if (!contentType.includes('text/html')) {
        throw new Error(`Unexpected content-type: ${contentType}`);
    }

    const html = await response.text();
    if (requestId !== navigationRequestId) {
        throw new DOMException('Stale navigation response', 'AbortError');
    }

    return parsePageSnapshot(html, PAGE_MOUNT_SELECTORS);
}

async function navigateTo(url: URL, historyMode: HistoryMode, options: { preserveScroll?: boolean } = {}) {
    const preserveScrollY = options.preserveScroll ? getContentScrollTop() : null;

    try {
        const snapshot = await fetchPageSnapshot(url);
        applyPageSnapshot(snapshot, PAGE_MOUNT_SELECTORS);

        if (historyMode === 'push') {
            history.pushState({ markview: true }, '', url.toString());
        } else if (historyMode === 'replace') {
            history.replaceState({ markview: true }, '', url.toString());
        }

        renderedUrl = new URL(url.toString());
        await renderCurrentPage({
            hash: url.hash,
            preserveScrollY,
        });
    } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
            return;
        }

        console.error('Inline navigation failed, falling back to full page load', error);
        window.location.assign(url.toString());
    }
}

async function refreshCurrentPage() {
    await navigateTo(new URL(window.location.href), 'replace', { preserveScroll: true });
}

function setupInlineNavigation() {
    document.addEventListener('click', event => {
        const target = event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
        const anchor = target?.closest('a[href]');
        if (!(anchor instanceof HTMLAnchorElement)) {
            return;
        }

        const navigation = resolveNavigationTarget(anchor, event);
        if (!navigation) {
            return;
        }

        event.preventDefault();

        if (navigation.kind === 'hash') {
            history.pushState({ markview: true }, '', navigation.url.toString());
            renderedUrl = new URL(navigation.url.toString());
            scrollToHash(navigation.url.hash);
            highlightTOC();
            return;
        }

        if (navigation.kind === 'preview') {
            openPreviewPanel(navigation.url.toString(), anchor);
            return;
        }

        void navigateTo(navigation.url, 'push');
    });

    window.addEventListener('popstate', () => {
        const url = new URL(window.location.href);
        if (url.pathname === renderedUrl.pathname && url.search === renderedUrl.search && url.hash) {
            renderedUrl = new URL(url.toString());
            scrollToHash(url.hash);
            return;
        }

        void navigateTo(url, 'none');
    });

    history.replaceState({ markview: true }, '', window.location.href);
}

function resolveNavigationTarget(anchor: HTMLAnchorElement, event: MouseEvent): NavigationTarget | null {
    if (event.defaultPrevented || event.button !== 0) {
        return null;
    }

    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return null;
    }

    if (anchor.target && anchor.target !== '_self') {
        return null;
    }

    if (anchor.hasAttribute('download')) {
        return null;
    }

    const url = new URL(anchor.href, window.location.href);
    const currentUrl = new URL(window.location.href);

    if (url.origin !== currentUrl.origin) {
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        return null;
    }

    if (url.pathname === currentUrl.pathname && url.search === currentUrl.search && url.hash) {
        return { kind: 'hash', url };
    }

    if (isPreviewableContentPath(url.pathname) || isImagePreviewPath(url.pathname)) {
        return { kind: 'preview', url };
    }

    if (!isInlineNavigablePath(url.pathname)) {
        return null;
    }

    return { kind: 'page', url };
}

function rewriteContentRelativeURLs() {
    const content = document.querySelector(CONTENT_SELECTOR);
    const currentFilePath = readJSONScript<string>(CURRENT_FILE_PATH_DATA_ID);

    if (!(content instanceof HTMLElement) || !currentFilePath) {
        return;
    }

    const basePath = readAppConfig().basePath;
    const baseURL = buildContentBaseURL(currentFilePath, window.location.origin, basePath);
    rewriteAttributeURLs(content, 'a[href]', 'href', baseURL, basePath);
    rewriteAttributeURLs(content, 'img[src]', 'src', baseURL, basePath);
}

function setupOnce() {
    if (setupCompleted) {
        return;
    }

    const appConfig = readAppConfig();
    const initialLayout = resolveLayoutMode(readStoredLayoutMode(), appConfig.layout);
    applyLayoutMode(initialLayout);
    configureLinkPreview({
        previewExts: appConfig.previewExts,
        iframeHosts: appConfig.iframeHosts,
    });

    setupToolbar(appConfig, initialLayout);
    setupInlineNavigation();
    setupMermaidModal();
    setupImageModal();
    setupLinkPreview();
    setupContentSearch();
    setupComments();
    setupTocToggle({ documentRef: document });
    const sidebarPrefs = readSidebarPreferences();
    applyInitialSidebarWidth(sidebarPrefs.sidebarWidth);
    initSidebarResize();
    const previewPrefs = readPreviewPreferences();
    applyInitialPreviewWidth(previewPrefs.previewWidth);
    initPreviewResize();
    setupSidebarCollapse();
    bindTOCScrollSpy(() => {
        highlightTOC();
    });

    const liveDot = document.getElementById('live-dot');
    const statusText = document.getElementById('status-text');
    // 同源多标签页只让一个标签页建立 SSE（Web Locks 选 leader），其余标签页通过 BroadcastChannel 接收
    setupLiveReloadStatus(
        () => new EventSource(projectURL('/sse', appConfig.basePath)),
        liveDot,
        statusText,
        refreshCurrentPage,
        { shareKey: appConfig.basePath || '/' },
    );

    setupCompleted = true;
}

function applyLayoutWidth(widthButtons: NodeListOf<Element>, width: LayoutWidth) {
    document.documentElement.style.setProperty('--layout-max-width', width);
    persistLayoutWidth(width);
    widthButtons.forEach(node => {
        node.classList.toggle('active', (node as HTMLElement).dataset.width === width);
    });
}

function applyFontSize(fontSize: number) {
    document.documentElement.style.fontSize = `${fontSize}px`;
    persistFontSize(fontSize);
}

function applyColorScheme(scheme: ColorScheme) {
    document.documentElement.setAttribute('data-color-scheme', scheme);
    persistColorScheme(scheme);
}

function applyTheme(theme: ThemePreset) {
    document.documentElement.setAttribute('data-theme', theme);
    persistTheme(theme);
}

document.addEventListener('DOMContentLoaded', async () => {
    setupOnce();
    renderedUrl = new URL(window.location.href);
    await renderCurrentPage({ hash: window.location.hash });
});
