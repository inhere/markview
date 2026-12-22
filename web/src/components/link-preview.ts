// web/src/components/link-preview.ts

import { ensureHighlightLanguages, safeHighlightElement } from '../highlight';
import { enhanceImagesInContent } from './image-modal';
import { enhanceMermaidContent } from './mermaid';
import { enhanceCodeBlocks } from './code-copy';
import {
    parsePageSnapshot,
    type PageSnapshot,
} from '../page';
import {
    escapeHtml,
    isInlineNavigablePath,
    rewriteAttributeURLs,
} from '../util';
import {
    DEFAULT_APP_CONFIG,
    normalizeIframeHosts,
    normalizePreviewExts,
    readAppConfig,
} from '../app-config';

async function enhancePreviewContent(contentRoot: HTMLElement) {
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
}

// 图片直接显示在分屏预览面板中
const IMAGE_PREVIEW_EXTENSIONS = [
    '.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.avif',
];

// 静态资源扩展名
const STATIC_RESOURCE_EXTENSIONS = [
    '.mp4', '.webm', '.mp3', '.ogg', '.wav', '.pdf', '.zip', '.tar', '.gz'
];

let previewableContentExtensions = normalizePreviewExts(DEFAULT_APP_CONFIG.previewExts);
let allowedIframeHosts = normalizeIframeHosts(DEFAULT_APP_CONFIG.iframeHosts);

export function configureLinkPreview(options: { previewExts: unknown; iframeHosts?: unknown }): void {
    previewableContentExtensions = normalizePreviewExts(options.previewExts);
    allowedIframeHosts = normalizeIframeHosts(options.iframeHosts);
}

export function isPreviewableContentPath(pathname: string, previewExts = previewableContentExtensions): boolean {
    const lowerPath = pathname.split(/[?#]/, 1)[0].toLowerCase();
    return normalizePreviewExts(previewExts)
        // Markdown pages use the page/navigation preview path, not raw content rendering.
        .filter(ext => ext !== '.md')
        .some(ext => lowerPath.endsWith(ext));
}

export function detectPreviewFileLanguage(pathname: string): string | null {
    const lowerPath = pathname.toLowerCase();
    if (lowerPath.endsWith('.json') || lowerPath.endsWith('.jsonl')) {
        return 'json';
    }
    if (lowerPath.endsWith('.yaml') || lowerPath.endsWith('.yml')) {
        return 'yaml';
    }
    if (lowerPath.endsWith('.toml')) {
        return 'toml';
    }
    return null;
}

export function buildHighlightedFilePreview(content: string, language: string): string {
    return `<pre class="preview-file-code"><code class="language-${language}">${escapeHtml(content)}</code></pre>`;
}

export function isHTMLPreviewPath(pathname: string): boolean {
    return pathname.split(/[?#]/, 1)[0].toLowerCase().endsWith('.html');
}

export function isImagePreviewPath(pathname: string): boolean {
    const lowerPath = pathname.split(/[?#]/, 1)[0].toLowerCase();
    return IMAGE_PREVIEW_EXTENSIONS.some(ext => lowerPath.endsWith(ext));
}

export function buildImageFilePreview(url: string): string {
    return `<img class="preview-image" src="${escapeHtml(url)}" alt="">`;
}

export function buildHTMLFilePreview(url: string): string {
    return `<iframe class="preview-html-frame" src="${escapeHtml(url)}" title="HTML preview"></iframe>`;
}

export function isAllowedIframeURL(url: URL, iframeHosts = allowedIframeHosts): boolean {
    const host = url.host.toLowerCase();
    const hostname = url.hostname.toLowerCase();

    return normalizeIframeHosts(iframeHosts).some(rule => {
        if (rule.startsWith('*.')) {
            return hostname.endsWith(rule.slice(1));
        }
        if (rule.startsWith('.')) {
            return hostname.endsWith(rule);
        }
        return host === rule;
    });
}

function shouldShowPreviewButton(anchor: HTMLAnchorElement): boolean {
    const href = anchor.getAttribute('href');
    if (!href) return false;

    // 排除锚点链接
    if (href.startsWith('#')) return false;

    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin) {
        return isAllowedIframeURL(url);
    }

    const pathname = url.pathname;
    const lowerPathname = pathname.toLowerCase();

    // 排除 download 属性
    if (anchor.hasAttribute('download')) return false;

    // 图片链接（如 [图片](a.png) 或以 a 包裹 img）也可在分屏面板中预览
    if (isImagePreviewPath(pathname)) return true;

    // 排除其余静态资源
    for (const ext of STATIC_RESOURCE_EXTENSIONS) {
        if (lowerPathname.endsWith(ext)) return false;
    }

    // 站内路径：检查是否为 .md 或无扩展名
    const lastSegment = pathname.split('/').filter(Boolean).pop() || '';

    if (isPreviewableContentPath(pathname)) {
        return true;
    }

    if (lastSegment.includes('.')) {
        return lastSegment.toLowerCase().endsWith('.md');
    }

    return true;
}

export function setupLinkPreview(): void {
    if (window.innerWidth < 1024) {
        return; // 移动端不启用
    }

    // 监听 ESC 键关闭面板
    document.addEventListener('keydown', handleEscapeKey);

    // 增强当前内容区域的链接
    const content = document.querySelector('#content');
    if (content instanceof HTMLElement) {
        enhanceLinksInContent(content);
        console.log('Link preview: enhanced links');
    }
}

// 状态管理
let currentPreviewUrl: string | null = null;
let currentTriggerButton: HTMLElement | null = null;
let previewPanelOpen = false;

function createPreviewStateEvent(): Event {
    const CustomEventCtor = document.defaultView?.CustomEvent ?? CustomEvent;
    return new CustomEventCtor('markview:preview-state-changed', {
        detail: { open: previewPanelOpen },
    });
}

function emitPreviewStateChanged(): void {
    document.dispatchEvent(createPreviewStateEvent());
}

function handleEscapeKey(event: KeyboardEvent): void {
    if (event.key === 'Escape' && previewPanelOpen) {
        closePreviewPanel();
    }
}

export function enhanceLinksInContent(root: HTMLElement): void {
    const anchors = root.querySelectorAll('a[href]');

    for (const anchor of anchors) {
        if (!(anchor instanceof HTMLAnchorElement)) continue;
        if (!shouldShowPreviewButton(anchor)) continue;

        const existingWrapper = anchor.closest('.link-preview-wrapper');
        if (existingWrapper instanceof HTMLElement) {
            if (existingWrapper.querySelector('.link-preview-btn')) {
                continue;
            }

            existingWrapper.appendChild(createPreviewButton(anchor));
            continue;
        }

        // 为链接创建包装容器（用于定位按钮）
        const wrapper = document.createElement('span');
        wrapper.className = 'link-preview-wrapper';
        if (anchor.querySelector('img')) {
            wrapper.classList.add('link-preview-wrapper--image');
        }
        anchor.parentNode?.insertBefore(wrapper, anchor);
        wrapper.appendChild(anchor);

        // 创建预览按钮
        const btn = createPreviewButton(anchor);

        // hover 显示逻辑
        wrapper.addEventListener('mouseenter', () => {
            btn.classList.add('visible');
        });
        wrapper.addEventListener('mouseleave', () => {
            btn.classList.remove('visible');
        });

        wrapper.appendChild(btn);
    }
}

function createPreviewButton(anchor: HTMLAnchorElement): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = 'link-preview-btn';
    btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/></svg>`;
    btn.title = '分屏预览';
    btn.type = 'button';

    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openPreviewPanel(anchor.href, btn);
    });

    return btn;
}

export function openPreviewPanel(url: string, triggerButton?: HTMLElement | null): void {
    const panel = document.getElementById('preview-panel');
    if (!panel) return;

    // 若点击同一链接的按钮，关闭面板
    if (previewPanelOpen && currentPreviewUrl === url) {
        closePreviewPanel();
        return;
    }

    // 更新状态
    currentPreviewUrl = url;
    currentTriggerButton = triggerButton ?? null;
    previewPanelOpen = true;

    // 显示面板
    panel.style.display = 'flex';
    document.body.classList.add('preview-active');
    emitPreviewStateChanged();

    // 绑定关闭按钮
    const closeBtn = panel.querySelector('.preview-close');
    if (closeBtn) {
        closeBtn.onclick = closePreviewPanel;
    }

    // 重置面板状态
    resetPanelState();

    loadInternalContent(url);
}

function closePreviewPanel(): void {
    const panel = document.getElementById('preview-panel');
    if (!panel) return;

    // 隐藏面板
    panel.style.display = 'none';
    document.body.classList.remove('preview-active');

    currentPreviewUrl = null;
    currentTriggerButton = null;
    previewPanelOpen = false;
    emitPreviewStateChanged();

    resetPanelState();
}

function resetPanelState(): void {
    const panel = document.getElementById('preview-panel');
    if (!panel) return;

    const loading = panel.querySelector('.preview-loading');
    const body = panel.querySelector('.preview-body');
    const error = panel.querySelector('.preview-error');

    if (loading) loading.style.display = 'flex';
    if (body) body.innerHTML = '';
    if (error) error.classList.remove('visible');
}

function handlePreviewContentClick(event: MouseEvent): void {
    if (event.defaultPrevented || event.button !== 0) {
        return;
    }

    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
    }

    const view = document.defaultView ?? window;
    const target = event.target instanceof view.Element ? event.target : event.target instanceof view.Node ? event.target.parentElement : null;
    const anchor = target?.closest('a[href]');
    if (!(anchor instanceof view.HTMLAnchorElement)) {
        return;
    }

    if (anchor.target && anchor.target !== '_self') {
        return;
    }

    if (anchor.hasAttribute('download')) {
        return;
    }

    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin) {
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        return;
    }

    if (!isPreviewableContentPath(url.pathname) && !isInlineNavigablePath(url.pathname) && !isImagePreviewPath(url.pathname)) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    openPreviewPanel(url.toString(), anchor);
}

async function loadInternalContent(url: string): Promise<void> {
    const panel = document.getElementById('preview-panel');
    if (!panel) return;

    try {
        const targetUrl = new URL(url, window.location.href);
        const isExternalIframePreview = targetUrl.origin !== window.location.origin && isAllowedIframeURL(targetUrl);
        const isContentPreview = isPreviewableContentPath(targetUrl.pathname);
        const isHTMLPreview = isHTMLPreviewPath(targetUrl.pathname);
        const isImagePreview = isImagePreviewPath(targetUrl.pathname);
        if (!isContentPreview && !isExternalIframePreview && !isImagePreview) {
            targetUrl.searchParams.set('q', 'main');
        }

        let contentHTML: string;
        let docTitle = decodeURIComponent(targetUrl.pathname.split('/').filter(Boolean).pop() || url);
        let bodyPadding = '20px';

        if (isHTMLPreview || isExternalIframePreview) {
            contentHTML = buildHTMLFilePreview(targetUrl.toString());
            bodyPadding = '0';
        } else if (isImagePreview) {
            contentHTML = buildImageFilePreview(targetUrl.toString());
        } else {
            console.log('[link-preview] loading:', targetUrl.toString());
            const response = await fetch(targetUrl.toString(), {
                headers: { 'X-MarkView-Navigation': 'inline' },
            });

            if (!response.ok) {
                throw new Error(`Failed to fetch: ${response.status}`);
            }

            const contentType = response.headers.get('Content-Type') || '';
            if (isContentPreview) {
                const language = detectPreviewFileLanguage(targetUrl.pathname) || 'plaintext';
                contentHTML = buildHighlightedFilePreview(await response.text(), language);
            } else if (contentType.includes('application/json')) {
                const data = await response.json();
                contentHTML = data.contentHTML;
                docTitle = data.title || url;
            } else {
                const html = await response.text();
                const parser = new DOMParser();
                const doc = parser.parseFromString(html, 'text/html');
                const content = doc.querySelector('#content');

                if (!(content instanceof HTMLElement)) {
                    throw new Error('Missing #content in fetched page');
                }

                contentHTML = content.innerHTML;

                // 获取第一个 h1 标题作为文档标题
                const h1 = content.querySelector('h1');
                if (h1) {
                    docTitle = h1.textContent || docTitle;
                }
            }
        }

        const titleEl = document.getElementById('preview-title');
        if (titleEl) {
            titleEl.textContent = " 📖 " + docTitle;
        }

        const bodyEl = panel.querySelector('.preview-body');
        const loadingEl = panel.querySelector('.preview-loading');

        if (bodyEl) {
            bodyEl.innerHTML = contentHTML;
            bodyEl.style.padding = bodyPadding;
            if (!isHTMLPreview && !isExternalIframePreview) {
                const baseURL = new URL('.', targetUrl);
                const basePath = readAppConfig().basePath;
                rewriteAttributeURLs(bodyEl, 'a[href]', 'href', baseURL, basePath);
                rewriteAttributeURLs(bodyEl, 'img[src]', 'src', baseURL, basePath);
            }
            bodyEl.onclick = handlePreviewContentClick;
            await enhancePreviewContent(bodyEl);
        }
        if (loadingEl) loadingEl.style.display = 'none';

    } catch (error) {
        console.error('Internal content load failed:', error);
        showErrorState();
    }
}

function showErrorState(): void {
    const panel = document.getElementById('preview-panel');
    if (!panel) return;

    const loading = panel.querySelector('.preview-loading');
    const error = panel.querySelector('.preview-error');

    if (loading) loading.style.display = 'none';
    if (error) {
        error.classList.add('visible');
        setTimeout(closePreviewPanel, 3000);
    }
}
