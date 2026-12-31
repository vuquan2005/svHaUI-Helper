import { DarkModeFeature } from '@/features/dark-mode';
import '@/features/dark-mode/one-login.scss';
import {
    DEFAULT_MASK_OPTIONS,
    mountCaptchaContrast,
    mountOneLoginCaptchaOcr,
} from '@/features/one-login-captcha';

const CAPTCHA_INPUT_SELECTOR = '.one-cap input, input[id*="captcha" i], input[name*="captcha" i]';

export default defineContentScript({
    matches: ['https://one.haui.edu.vn/loginapi/sv', 'https://one.haui.edu.vn/login'],
    runAt: 'document_start',
    async main(ctx) {
        let stopContrast: (() => void) | null = null;
        let stopOcr: (() => void) | null = null;
        let contrastMounted = false;

        const mountContrast = () => {
            if (contrastMounted || ctx.signal.aborted) return;
            contrastMounted = true;
            stopContrast = mountCaptchaContrast({
                ...DEFAULT_MASK_OPTIONS,
                selector: '.one-cap-top img',
                signal: ctx.signal,
            });
        };

        stopOcr = mountOneLoginCaptchaOcr({
            selector: '.one-cap-top img',
            maskOptions: DEFAULT_MASK_OPTIONS,
            signal: ctx.signal,
            onRecognized: (raw, normalized) => {
                if (!normalized) return;
                const input = document.querySelector<HTMLInputElement>(CAPTCHA_INPUT_SELECTOR);
                if (!input || document.activeElement === input) return;

                input.value = normalized;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                console.debug('[one-login-ocr]', { raw, normalized });
            },
            onError: (err) => {
                console.warn('[one-login-ocr] failed:', err);
            },
        });

        if (document.readyState === 'loading') {
            ctx.addEventListener(document, 'DOMContentLoaded', mountContrast, { once: true });
        } else {
            mountContrast();
        }

        const darkMode = new DarkModeFeature();
        await darkMode.run();

        ctx.onInvalidated(() => {
            stopOcr?.();
            stopOcr = null;
            stopContrast?.();
            stopContrast = null;
            contrastMounted = false;
            void darkMode.cleanup();
        });
    },
});
