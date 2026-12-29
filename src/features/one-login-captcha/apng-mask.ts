export type Pixel = readonly [number, number];

export interface Candidate {
    pixels: Pixel[];
    score: number;
}

export type MaskBackground = 'transparent' | 'black' | 'white';

export interface MaskOptions {
    threshold?: number;
    minArea?: number;
    closing?: 1 | 3 | 5;
    background?: MaskBackground;
}

export interface MountCaptchaContrastOptions extends MaskOptions {
    selector?: string;
    signal?: AbortSignal;
}

interface ApngFrameMeta {
    width: number;
    height: number;
    xOffset: number;
    yOffset: number;
    disposeOp: number; // 0: NONE, 1: BACKGROUND, 2: PREVIOUS
    blendOp: number; // 0: SOURCE, 1: OVER
    dataChunks: Uint8Array[];
}

interface PngChunk {
    type: string;
    data: Uint8Array;
    raw: Uint8Array;
}

interface DecodedFrames {
    width: number;
    height: number;
    frames: ImageData[];
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SLOT_COUNT = 5;
const NEIGHBORS: ReadonlyArray<Pixel> = [
    [-1, -1],
    [0, -1],
    [1, -1],
    [-1, 0],
    [1, 0],
    [-1, 1],
    [0, 1],
    [1, 1],
];

// Bảng CRC32 để đóng gói lại từng frame thành PNG hợp lệ cho createImageBitmap
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[i] = c >>> 0;
}

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < typeBytes.length; i++) {
        c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
    }
    for (let i = 0; i < data.length; i++) {
        c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
    const typeBytes = new TextEncoder().encode(type);
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length, false);
    out.set(typeBytes, 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(typeBytes, data), false);
    return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
}

function readPngChunks(bytes: Uint8Array): PngChunk[] {
    const chunks: PngChunk[] = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7]
        );
        const end = offset + 12 + length;
        if (end > bytes.length) break;
        chunks.push({
            type,
            data: bytes.subarray(offset + 8, offset + 8 + length),
            raw: bytes.subarray(offset, end),
        });
        offset = end;
        if (type === 'IEND') break;
    }
    return chunks;
}

function buildFramePng(
    ihdrTemplate: Uint8Array,
    headerChunks: Uint8Array[],
    frame: ApngFrameMeta
): Blob {
    const ihdrData = ihdrTemplate.slice();
    const ihdrView = new DataView(ihdrData.buffer, ihdrData.byteOffset, ihdrData.byteLength);
    ihdrView.setUint32(0, frame.width, false);
    ihdrView.setUint32(4, frame.height, false);

    const parts: Uint8Array[] = [
        PNG_SIG,
        makeChunk('IHDR', ihdrData),
        ...headerChunks,
        ...frame.dataChunks.map((d) => makeChunk('IDAT', d)),
        makeChunk('IEND', new Uint8Array(0)),
    ];
    return new Blob([toArrayBuffer(concatBytes(parts))], { type: 'image/png' });
}

export async function decodeApngFrames(url: string, signal?: AbortSignal): Promise<DecodedFrames> {
    const res = await fetch(url, { mode: 'cors', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());

    for (let i = 0; i < PNG_SIG.length; i++) {
        if (bytes[i] !== PNG_SIG[i]) throw new Error('Not a PNG');
    }

    const chunks = readPngChunks(bytes);
    const ihdr = chunks.find((c) => c.type === 'IHDR');
    if (!ihdr) throw new Error('Missing IHDR');

    const ihdrView = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
    const width = ihdrView.getUint32(0, false);
    const height = ihdrView.getUint32(4, false);
    const hasActl = chunks.some((c) => c.type === 'acTL');

    // PNG tĩnh bình thường -> decode thẳng 1 frame
    if (!hasActl) {
        const bitmap = await createImageBitmap(
            new Blob([toArrayBuffer(bytes)], { type: 'image/png' })
        );
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
            bitmap.close();
            throw new Error('Missing 2D canvas context');
        }
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return { width, height, frames: [ctx.getImageData(0, 0, width, height)] };
    }

    // Giữ lại các chunk màu/palette trước IDAT/fcTL (PLTE, tRNS, gAMA, cHRM, sRGB, iCCP...)
    const headerChunks: Uint8Array[] = [];
    const framesMeta: ApngFrameMeta[] = [];
    let currentFrame: ApngFrameMeta | null = null;
    let seenFctl = false;

    for (const chunk of chunks) {
        if (chunk.type === 'IHDR' || chunk.type === 'acTL' || chunk.type === 'IEND') continue;

        if (chunk.type === 'fcTL') {
            seenFctl = true;
            const v = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
            currentFrame = {
                width: v.getUint32(4, false),
                height: v.getUint32(8, false),
                xOffset: v.getUint32(12, false),
                yOffset: v.getUint32(16, false),
                disposeOp: chunk.data[24],
                blendOp: chunk.data[25],
                dataChunks: [],
            };
            framesMeta.push(currentFrame);
            continue;
        }

        if (chunk.type === 'IDAT') {
            // Nếu IDAT xuất hiện trước fcTL đầu tiên -> đây là default_image (ảnh xem trước), bỏ qua giống Python --merge
            if (seenFctl && currentFrame) {
                currentFrame.dataChunks.push(chunk.data);
            }
            continue;
        }

        if (chunk.type === 'fdAT') {
            if (currentFrame && chunk.data.length > 4) {
                // Bỏ 4 byte sequence_number đầu để biến thành dữ liệu IDAT
                currentFrame.dataChunks.push(chunk.data.subarray(4));
            }
            continue;
        }

        if (!seenFctl) {
            headerChunks.push(chunk.raw);
        }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Missing 2D canvas context');

    const frames: ImageData[] = [];

    for (const meta of framesMeta) {
        if (signal?.aborted) break;
        if (meta.dataChunks.length === 0) continue;
        const prevSnapshot = meta.disposeOp === 2 ? ctx.getImageData(0, 0, width, height) : null;

        const blob = buildFramePng(ihdr.data, headerChunks, meta);
        const bitmap = await createImageBitmap(blob);

        if (meta.blendOp === 0) {
            ctx.clearRect(meta.xOffset, meta.yOffset, meta.width, meta.height);
        }
        ctx.drawImage(bitmap, meta.xOffset, meta.yOffset, meta.width, meta.height);
        bitmap.close();

        frames.push(ctx.getImageData(0, 0, width, height));

        if (meta.disposeOp === 1) {
            ctx.clearRect(meta.xOffset, meta.yOffset, meta.width, meta.height);
        } else if (meta.disposeOp === 2 && prevSnapshot) {
            ctx.putImageData(prevSnapshot, 0, 0);
        }
    }

    return { width, height, frames };
}

function rgbToSaturation(r: number, g: number, b: number): number {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max === 0 ? 0 : ((max - min) * 255) / max;
}

function morphFilter(
    src: Uint8Array,
    width: number,
    height: number,
    kernel: number,
    mode: 'max' | 'min'
): Uint8Array<ArrayBuffer> {
    const radius = Math.floor(kernel / 2);
    const out = new Uint8Array(src.length);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let acc = mode === 'max' ? 0 : 255;
            for (let dy = -radius; dy <= radius; dy++) {
                const ny = Math.min(height - 1, Math.max(0, y + dy));
                for (let dx = -radius; dx <= radius; dx++) {
                    const nx = Math.min(width - 1, Math.max(0, x + dx));
                    const v = src[ny * width + nx];
                    acc = mode === 'max' ? Math.max(acc, v) : Math.min(acc, v);
                }
            }
            out[y * width + x] = acc;
        }
    }
    return out;
}

export function analyzeFrame(
    imageData: ImageData,
    threshold: number,
    minArea: number,
    closing: number
): Map<number, Candidate> {
    const { width, height, data } = imageData;
    let mask = new Uint8Array(width * height);

    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        mask[p] = rgbToSaturation(data[i], data[i + 1], data[i + 2]) >= threshold ? 255 : 0;
    }

    if (closing > 1) {
        mask = morphFilter(mask, width, height, closing, 'max');
        mask = morphFilter(mask, width, height, closing, 'min');
    }

    const visited = new Uint8Array(width * height);
    const slotWidth = width / SLOT_COUNT;
    const candidates = new Map<number, Candidate>();

    for (let start = 0; start < mask.length; start++) {
        if (!mask[start] || visited[start]) continue;

        const pixels: Pixel[] = [];
        const stack = [start];
        visited[start] = 1;

        while (stack.length > 0) {
            const idx = stack.pop()!;
            const x = idx % width;
            const y = (idx - x) / width;
            pixels.push([x, y]);

            for (const [dx, dy] of NEIGHBORS) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                const nIdx = ny * width + nx;
                if (!visited[nIdx] && mask[nIdx]) {
                    visited[nIdx] = 1;
                    stack.push(nIdx);
                }
            }
        }

        const area = pixels.length;
        if (area < minArea) continue;

        const centerX = pixels.reduce((sum, [x]) => sum + x, 0) / area;
        const slot = Math.min(SLOT_COUNT - 1, Math.max(0, Math.floor(centerX / slotWidth)));
        const slotCenter = (slot + 0.5) * slotWidth;
        const distance = Math.abs(centerX - slotCenter) / slotWidth;
        const score = area / (1 + distance);

        const current = candidates.get(slot);
        if (!current || score > current.score) {
            candidates.set(slot, { pixels, score });
        }
    }

    return candidates;
}

export function renderMaskCanvas(
    width: number,
    height: number,
    candidates: Map<number, Candidate>,
    background: MaskBackground = 'transparent'
): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const out = ctx.createImageData(width, height);
    if (background === 'black' || background === 'white') {
        const fill = background === 'white' ? 255 : 0;
        for (let i = 0; i < out.data.length; i += 4) {
            out.data[i] = fill;
            out.data[i + 1] = fill;
            out.data[i + 2] = fill;
            out.data[i + 3] = 255;
        }
    }

    for (const candidate of candidates.values()) {
        for (const [x, y] of candidate.pixels) {
            const offset = (y * width + x) * 4;
            out.data[offset] = 255;
            out.data[offset + 1] = 255;
            out.data[offset + 2] = 255;
            out.data[offset + 3] = 255;
        }
    }

    ctx.putImageData(out, 0, 0);
    return canvas;
}

export async function buildCaptchaMaskCanvas(
    image: HTMLImageElement,
    options: MaskOptions & { signal?: AbortSignal } = {}
): Promise<HTMLCanvasElement | null> {
    const threshold = options.threshold ?? 115;
    const minArea = options.minArea ?? 35;
    const closing = options.closing ?? 3;
    const background = options.background ?? 'transparent';
    const src = image.dataset.origSrc || image.currentSrc || image.src;
    if (!src) return null;

    const mergeCandidates = (frames: ImageData[]) => {
        const best = new Map<number, Candidate>();
        for (const frame of frames) {
            const candidates = analyzeFrame(frame, threshold, minArea, closing);
            for (const [slot, candidate] of candidates) {
                const current = best.get(slot);
                if (!current || candidate.score > current.score) {
                    best.set(slot, candidate);
                }
            }
        }
        return best;
    };

    try {
        const { width, height, frames } = await decodeApngFrames(src, options.signal);
        if (options.signal?.aborted || frames.length === 0) return null;
        return renderMaskCanvas(width, height, mergeCandidates(frames), background);
    } catch {
        if (options.signal?.aborted || !image.naturalWidth || !image.naturalHeight) return null;
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        try {
            ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
            const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
            return renderMaskCanvas(
                canvas.width,
                canvas.height,
                mergeCandidates([frame]),
                background
            );
        } catch {
            return null;
        }
    }
}

export function mountCaptchaContrast(options: MountCaptchaContrastOptions = {}): () => void {
    const selector = options.selector ?? '.one-cap-top img';
    if (options.signal?.aborted) return () => {};

    let active: { image: HTMLImageElement; enhancedSrc?: string; cleanup: () => void } | undefined;

    const refresh = async (image: HTMLImageElement) => {
        const src = image.getAttribute('src');
        if (!image.complete || !image.naturalWidth) return;
        if (active?.image === image && active.enhancedSrc === src) return;

        active?.cleanup();

        const controller = new AbortController();
        const previousOrigSrc = image.dataset.origSrc;
        image.dataset.origSrc = image.currentSrc || image.src;

        const request: NonNullable<typeof active> = {
            image,
            cleanup() {
                controller.abort();
                if (previousOrigSrc === undefined) {
                    delete image.dataset.origSrc;
                } else {
                    image.dataset.origSrc = previousOrigSrc;
                }
                if (request.enhancedSrc && image.getAttribute('src') === request.enhancedSrc) {
                    if (src === null) {
                        image.removeAttribute('src');
                    } else {
                        image.setAttribute('src', src);
                    }
                }
            },
        };
        active = request;

        const maskCanvas = await buildCaptchaMaskCanvas(image, {
            threshold: options.threshold,
            minArea: options.minArea,
            closing: options.closing,
            background: options.background ?? 'black',
            signal: controller.signal,
        });
        if (
            !controller.signal.aborted &&
            image.isConnected &&
            image.complete &&
            image.getAttribute('src') === src &&
            maskCanvas
        ) {
            request.enhancedSrc = maskCanvas.toDataURL('image/png');
            image.src = request.enhancedSrc;
        }
    };

    const onLoad = (event: Event) => {
        const image = event.target;
        if (image instanceof HTMLImageElement && image.matches(selector)) {
            void refresh(image);
        }
    };

    // Capture image loads because they do not bubble, including when the page replaces the image.
    document.addEventListener('load', onLoad, true);
    const image = document.querySelector<HTMLImageElement>(selector);
    if (image) void refresh(image);

    const cleanup = () => {
        document.removeEventListener('load', onLoad, true);
        active?.cleanup();
        active = undefined;
        options.signal?.removeEventListener('abort', cleanup);
    };
    options.signal?.addEventListener('abort', cleanup, { once: true });
    return cleanup;
}
