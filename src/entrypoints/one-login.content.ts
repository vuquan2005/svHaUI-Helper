import { DarkModeFeature } from '@/features/dark-mode';
import '@/features/dark-mode/one-login.scss';

export default defineContentScript({
    matches: ['https://one.haui.edu.vn/loginapi/sv'],
    runAt: 'document_start',
    async main(ctx) {
        const darkMode = new DarkModeFeature();
        await darkMode.run();
        ctx.onInvalidated(() => darkMode.cleanup());
    },
});
