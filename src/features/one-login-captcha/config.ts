// src/features/one-login-captcha/config.ts
import type { MaskOptions } from './apng-mask';

export const CAPTCHA_LENGTH = 5;
export const ONE_LOGIN_MODEL_PATH = '/models/one-login-ocr-v2.onnx';

// Thay bằng bảng ký tự đúng thứ tự lúc train/export ONNX v2
export const ONE_LOGIN_CHAR_DICT: readonly string[] = [
    '0',
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '8',
    '9',
    'a',
    'b',
    'c',
    'd',
    'e',
    'f',
    'g',
    'h',
    'i',
    'j',
    'k',
    'l',
    'm',
    'n',
    'o',
    'p',
    'q',
    'r',
    's',
    't',
    'u',
    'v',
    'w',
    'x',
    'y',
    'z',
];

export const DEFAULT_MASK_OPTIONS: MaskOptions = {
    threshold: 115,
    minArea: 35,
    closing: 3,
    background: 'black', // Tránh nền trong suốt làm lệch prepareInputTensor
};
