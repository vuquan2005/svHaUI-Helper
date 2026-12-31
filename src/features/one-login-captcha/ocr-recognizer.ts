import * as ort from 'onnxruntime-web/wasm';
import { browser } from 'wxt/browser';
import { fetchArrayBuffer } from '@/utils';
import { ONE_LOGIN_MODEL_PATH, ONE_LOGIN_CHAR_DICT } from './config';
import { prepareInputTensor, ctcDecode } from './ocr-utils';

export interface OcrRecognizerOptions {
    log: {
        d: (...args: unknown[]) => void;
        e: (...args: unknown[]) => void;
    };
    modelUrl?: string;
    charDict?: readonly string[];
    inputHeight?: number;
}

export class OcrRecognizer {
    private session: ort.InferenceSession | null = null;
    private log: OcrRecognizerOptions['log'];
    private modelUrl: string;
    private readonly charDict: readonly string[];
    private readonly inputHeight: number;
    private initializing: Promise<void> | null = null;

    constructor(options: OcrRecognizerOptions) {
        this.log = options.log;
        this.modelUrl = options.modelUrl || ONE_LOGIN_MODEL_PATH;
        this.charDict = options.charDict ?? ONE_LOGIN_CHAR_DICT;
        this.inputHeight = options.inputHeight ?? 48;
    }

    private async ensureSession(): Promise<ort.InferenceSession> {
        if (this.session) return this.session;

        if (this.initializing) {
            await this.initializing;
            return this.session!;
        }

        this.initializing = (async () => {
            this.log.d('Initializing ONNX Runtime session...');

            ort.env.wasm.numThreads = 1;

            const wasmSimdUrl = browser.runtime.getURL('/wasm/ort-wasm-simd-threaded.wasm');
            const wasmMjsUrl = browser.runtime.getURL('/wasm/ort-wasm-simd-threaded.mjs');

            const wasmPaths = {
                'ort-wasm-simd-threaded.wasm': wasmSimdUrl,
                'ort-wasm-simd-threaded.mjs': wasmMjsUrl,
                wasm: wasmSimdUrl,
                mjs: wasmMjsUrl,
            };

            ort.env.wasm.wasmPaths = wasmPaths;
            this.log.d('Configured local WASM paths:', wasmPaths);

            const targetModelUrl =
                this.modelUrl.startsWith('http://') || this.modelUrl.startsWith('https://')
                    ? this.modelUrl
                    : browser.runtime.getURL(
                          this.modelUrl as Parameters<typeof browser.runtime.getURL>[0]
                      );

            this.log.d('Fetching ONNX model binary from:', targetModelUrl);
            const modelBuffer = await fetchArrayBuffer(targetModelUrl);

            this.session = await ort.InferenceSession.create(modelBuffer, {
                executionProviders: ['wasm'],
            });

            this.log.d('ONNX Runtime session initialized successfully');
        })();

        await this.initializing;
        return this.session!;
    }

    async recognize(canvas: HTMLCanvasElement): Promise<string> {
        let inputTensor: ort.Tensor | null = null;
        let outputTensor: ort.Tensor | null = null;
        try {
            const session = await this.ensureSession();
            const tensor = prepareInputTensor(canvas, this.inputHeight);
            inputTensor = tensor;

            const inputName = session.inputNames[0];
            const feeds: Record<string, ort.Tensor> = { [inputName]: tensor };

            const results = await session.run(feeds);
            outputTensor = results[session.outputNames[0]];

            const dims = outputTensor.dims;
            const numFrames = Number(dims[1]);
            const numClasses = Number(dims[2]);
            const logits = outputTensor.data as Float32Array;

            const text = ctcDecode(logits, numFrames, numClasses, this.charDict);
            this.log.d('Raw recognized text:', text);

            return text;
        } catch (error) {
            this.log.e('ONNX recognition failed:', error);
            return '';
        } finally {
            inputTensor?.dispose();
            outputTensor?.dispose();
        }
    }

    async terminate(): Promise<void> {
        if (this.session) {
            try {
                await this.session.release();
            } catch (error) {
                this.log.e('Failed to release ONNX session:', error);
            }
            this.session = null;
        }
        this.initializing = null;
        this.log.d('ONNX session released');
    }
}
