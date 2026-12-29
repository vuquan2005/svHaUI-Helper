export {
    analyzeFrame,
    buildCaptchaMaskCanvas,
    decodeApngFrames,
    mountCaptchaContrast,
    renderMaskCanvas,
    type Candidate,
    type MaskBackground,
    type MaskOptions,
    type MountCaptchaContrastOptions,
    type Pixel,
} from './apng-mask';

export {
    CAPTCHA_LENGTH,
    DEFAULT_MASK_OPTIONS,
    ONE_LOGIN_CHAR_DICT,
    ONE_LOGIN_MODEL_PATH,
} from './config';

export { mountOneLoginCaptchaOcr, type MountOneLoginOcrOptions } from './ocr-runner';
