// src/features/one-login-captcha/ocr-runner.ts
import { buildCaptchaMaskCanvas, type MaskOptions } from './apng-mask';
import { OcrRecognizer } from './ocr-recognizer';
import { DEFAULT_MASK_OPTIONS, ONE_LOGIN_CHAR_DICT, ONE_LOGIN_MODEL_PATH } from './config';

export interface MountOneLoginOcrOptions {
    selector?: string;
    maskOptions?: MaskOptions;
    signal?: AbortSignal;
    onRecognized?: (rawText: string, normalized: string, img: HTMLImageElement) => void;
    onError?: (err: unknown) => void;
}

export function mountOneLoginCaptchaOcr(options: MountOneLoginOcrOptions = {}): () => void {
    const selector = options.selector ?? '.one-cap-top img';
    const recognizer = new OcrRecognizer({
        modelUrl: ONE_LOGIN_MODEL_PATH,
        charDict: ONE_LOGIN_CHAR_DICT,
        log: {
            d: (...args: unknown[]) => console.debug('[one-login-ocr]', ...args),
            e: (...args: unknown[]) => console.error('[one-login-ocr]', ...args),
        },
    });

    let disposed = false;
    let running = false;
    let lastSourceUrl = '';
    let boundImg: HTMLImageElement | null = null;

    const runForImage = async (img: HTMLImageElement) => {
        if (disposed || options.signal?.aborted) return;

        const currentSrc = img.currentSrc || img.src;
        if (!currentSrc || currentSrc.startsWith('data:image/png;base64,')) return;
        if (running || currentSrc === lastSourceUrl) return;

        running = true;
        lastSourceUrl = currentSrc;

        try {
            const maskCanvas = await buildCaptchaMaskCanvas(img, {
                ...DEFAULT_MASK_OPTIONS,
                ...options.maskOptions,
                signal: options.signal,
            });
            if (!maskCanvas || disposed || options.signal?.aborted) return;

            const rawText = await recognizer.recognize(maskCanvas);
            if (disposed || options.signal?.aborted) return;

            const normalized = rawText.toLowerCase().replace(/[^a-z0-9]/g, '');
            options.onRecognized?.(rawText, normalized, img);
        } catch (err) {
            if (!disposed && !options.signal?.aborted) {
                options.onError?.(err);
            }
        } finally {
            running = false;
        }
    };

    const onLoad = () => {
        if (boundImg) void runForImage(boundImg);
    };

    const attachImg = (img: HTMLImageElement | null) => {
        if (boundImg === img) return;
        if (boundImg) boundImg.removeEventListener('load', onLoad);
        boundImg = img;
        lastSourceUrl = '';
        if (!boundImg) return;

        boundImg.addEventListener('load', onLoad);
        if (boundImg.complete && boundImg.naturalWidth > 0) {
            void runForImage(boundImg);
        }
    };

    attachImg(document.querySelector<HTMLImageElement>(selector));

    const observer = new MutationObserver(() => {
        if (disposed) return;
        const found = document.querySelector<HTMLImageElement>(selector);
        attachImg(found);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    const cleanup = () => {
        if (disposed) return;
        disposed = true;
        observer.disconnect();
        if (boundImg) {
            boundImg.removeEventListener('load', onLoad);
            boundImg = null;
        }
        void recognizer.terminate();
    };

    options.signal?.addEventListener('abort', cleanup, { once: true });
    return cleanup;
}
