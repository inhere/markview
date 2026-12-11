declare global {
    interface Window {
        openImageModal: (src: string, alt?: string) => void;
        closeImageModal: () => void;
    }
}

let modalSetupCompleted = false;
let currentZoom = 1.0;

const minZoom = 0.3;
const maxZoom = 3.0;

export interface ImageSize {
    width: number;
    height: number;
}

// steppedZoom 在当前缩放上加减一档，保留 0.1 精度并夹在 [minZoom, maxZoom] 内。
export function steppedZoom(current: number, step: number): number {
    const next = Math.round((current + step) * 10) / 10;
    return Math.min(maxZoom, Math.max(minZoom, next));
}

// zoomedImageSize 给出给定缩放下的图片布局尺寸。旧实现把容器固定 95vw/90vh 再用
// transform 缩放，两者正好互相抵消，导致大图“放大”看不到变化；直接改图片自身的
// 尺寸才能真放大，超出部分由弹窗内容区滚动。
export function zoomedImageSize(base: ImageSize, zoom: number): ImageSize {
    return { width: Math.round(base.width * zoom), height: Math.round(base.height * zoom) };
}

export function enhanceImagesInContent(contentRoot: HTMLElement) {
    convertSVGLinksToImages(contentRoot);

    const images = contentRoot.querySelectorAll('img');
    
    for (const img of images) {
        if (img.closest('.image-container')) continue;
        
        const container = document.createElement('div');
        container.className = isSVGImage(img)
            ? 'image-container svg-image-container'
            : 'image-container';
        
        const actions = document.createElement('div');
        actions.className = 'image-actions';
        
        const fullscreenBtn = document.createElement('button');
        fullscreenBtn.className = 'image-fullscreen-btn';
        fullscreenBtn.title = '全屏查看';
        fullscreenBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
            </svg>
        `;
        
        fullscreenBtn.onclick = () => {
            openImageModal(img.src, img.alt);
        };
        
        actions.appendChild(fullscreenBtn);
        
        img.parentNode?.insertBefore(container, img);
        container.appendChild(img);
        container.appendChild(actions);
    }
}

function isSVGImage(img: HTMLImageElement): boolean {
    try {
        return new URL(img.getAttribute('src') || img.src, document.baseURI)
            .pathname
            .toLowerCase()
            .endsWith('.svg');
    } catch {
        return false;
    }
}

function convertSVGLinksToImages(contentRoot: HTMLElement) {
    const links = contentRoot.querySelectorAll<HTMLAnchorElement>('a[href]');

    for (const link of links) {
        if (link.hasAttribute('download') || link.querySelector('img')) {
            continue;
        }

        let url: URL;
        try {
            url = new URL(link.href, document.baseURI);
        } catch {
            continue;
        }

        if (!url.pathname.toLowerCase().endsWith('.svg')) {
            continue;
        }

        const image = document.createElement('img');
        image.src = url.toString();
        image.alt = link.textContent?.trim() || link.getAttribute('title') || '';
        const title = link.getAttribute('title');
        if (title) {
            image.title = title;
        }
        link.replaceWith(image);
    }
}

export function setupImageModal() {
    if (modalSetupCompleted) return;
    
    window.openImageModal = openImageModal;
    window.closeImageModal = closeImageModal;
    
    const modal = document.getElementById('image-modal');
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal || e.target === modal.querySelector('.image-modal-content')) {
                closeImageModal();
            }
        });
    }
    
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeImageModal();
        }
    });
    
    modalSetupCompleted = true;
}

function openImageModal(src: string, alt?: string) {
    const modal = document.getElementById('image-modal');
    const content = document.getElementById('image-modal-content');
    const closeBtn = document.getElementById('image-modal-close');
    
    if (!modal || !content) return;
    
    currentZoom = 1.0;
    
    content.innerHTML = '';
    
    const img = document.createElement('img');
    img.src = src;
    if (alt) img.alt = alt;

    content.appendChild(img);

    let baseSize: ImageSize | null = null;
    const zoomTo = (zoom: number) => {
        if (!baseSize) baseSize = fittedImageSize(img);
        applyImageZoom(img, zoom, baseSize);
    };
    
    let controls = document.getElementById('image-modal-controls');
    if (controls) controls.remove();
    
    controls = document.createElement('div');
    controls.id = 'image-modal-controls';
    controls.className = 'image-modal-controls';
    controls.innerHTML = `
        <button class="image-control-btn" id="image-zoom-out" title="缩小">−</button>
        <span class="image-zoom-level" id="image-zoom-level">100%</span>
        <button class="image-control-btn" id="image-zoom-in" title="放大">+</button>
        <span class="image-ctrl-divider"></span>
        <button class="image-control-btn" data-zoom="0.5" title="50%">50%</button>
        <button class="image-control-btn active" data-zoom="1" title="100%">100%</button>
        <button class="image-control-btn" data-zoom="1.5" title="150%">150%</button>
        <button class="image-control-btn" data-zoom="2" title="200%">200%</button>
    `;
    
    modal.appendChild(controls);
    
    controls.querySelectorAll('[data-zoom]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const zoom = parseFloat((btn as HTMLElement).dataset.zoom || '1');
            currentZoom = zoom;
            zoomTo(currentZoom);
            controls!.querySelectorAll('[data-zoom]').forEach(node => node.classList.remove('active'));
            btn.classList.add('active');
        });
    });
    
    const zoomInBtn = document.getElementById('image-zoom-in');
    const zoomOutBtn = document.getElementById('image-zoom-out');
    
    zoomInBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = steppedZoom(currentZoom, 0.1);
        if (next === currentZoom) return;
        currentZoom = next;
        zoomTo(currentZoom);
        syncZoomPresetButtons(controls!);
    });
    
    zoomOutBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = steppedZoom(currentZoom, -0.1);
        if (next === currentZoom) return;
        currentZoom = next;
        zoomTo(currentZoom);
        syncZoomPresetButtons(controls!);
    });
    
    closeBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        closeImageModal();
    });
    
    modal.classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeImageModal() {
    const modal = document.getElementById('image-modal');
    if (modal) {
        modal.classList.remove('active');
        document.body.style.overflow = '';
        
        const controls = document.getElementById('image-modal-controls');
        if (controls) controls.remove();
    }
}

// fittedImageSize 量出图片“适应视口”时的尺寸。量之前先清掉内联尺寸，因为放大后的
// 图片带着显式 px 宽高，不清掉量到的就是放大后的值。
function fittedImageSize(img: HTMLImageElement): ImageSize {
    const inlineWidth = img.style.width;
    const inlineHeight = img.style.height;
    img.style.width = '';
    img.style.height = '';
    const rect = img.getBoundingClientRect();
    img.style.width = inlineWidth;
    img.style.height = inlineHeight;

    if (rect.width > 0 && rect.height > 0) {
        return { width: rect.width, height: rect.height };
    }
    return { width: img.naturalWidth, height: img.naturalHeight };
}

// applyImageZoom 用显式 px 宽高表达缩放；100% 时清掉内联样式，回到 CSS 的适应视口尺寸。
function applyImageZoom(img: HTMLImageElement, zoom: number, base: ImageSize) {
    const label = document.getElementById('image-zoom-level');
    if (label) label.textContent = `${Math.round(zoom * 100)}%`;

    if (Math.abs(zoom - 1) < 0.001 || base.width <= 0 || base.height <= 0) {
        img.style.width = '';
        img.style.height = '';
        img.style.maxWidth = '';
        img.style.maxHeight = '';
        return;
    }

    const size = zoomedImageSize(base, zoom);
    // 放大时必须放开 CSS 的 max-width/max-height，否则 px 尺寸会被重新夹回视口内。
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
    img.style.width = `${size.width}px`;
    img.style.height = `${size.height}px`;
}

function syncZoomPresetButtons(controls: HTMLElement) {
    controls.querySelectorAll('[data-zoom]').forEach(btn => {
        const zoom = parseFloat((btn as HTMLElement).dataset.zoom || '1');
        btn.classList.toggle('active', Math.abs(zoom - currentZoom) < 0.05);
    });
}