import { DarkModeFeature } from '@/features/dark-mode';
import '@/features/dark-mode/one-login.scss';
import { mountCaptchaContrast } from '@/features/one-login-captcha';

export default defineContentScript({
    matches: ['https://one.haui.edu.vn/loginapi/sv', 'https://one.haui.edu.vn/login'],
    runAt: 'document_start',
    async main(ctx) {
        const mountContrast = () => ctx.onInvalidated(mountCaptchaContrast());
        if (document.readyState === 'loading') {
            ctx.addEventListener(document, 'DOMContentLoaded', mountContrast, { once: true });
        } else {
            mountContrast();
        }

        const darkMode = new DarkModeFeature();
        await darkMode.run();
        ctx.onInvalidated(() => darkMode.cleanup());
    },
});
