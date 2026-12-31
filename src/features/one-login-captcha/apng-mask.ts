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

export interface MergedMaskOptions {
    mergedHeight?: number;
    glyphGap?: number;
}

export interface BuildMaskOptions extends MaskOptions {
    signal?: AbortSignal;
    merged?: false | MergedMaskOptions;
    requireAllSlots?: boolean;
}

export interface MountCaptchaContrastOptions extends BuildMaskOptions {
    selector?: string;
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
const CHUNK_TYPE_ENCODER = new TextEncoder();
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

function crc32(bytes: Uint8Array): number {
    let c = 0xffffffff;
    for (const byte of bytes) {
        c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length, false);
    out.set(CHUNK_TYPE_ENCODER.encode(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, -4)), false);
    return out;
}

function createCanvasContext(
    width: number,
    height: number,
    settings?: CanvasRenderingContext2DSettings
): CanvasRenderingContext2D | null {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas.getContext('2d', settings);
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

    const parts = [
        PNG_SIG,
        makeChunk('IHDR', ihdrData),
        ...headerChunks,
        ...frame.dataChunks.map((d) => makeChunk('IDAT', d)),
        makeChunk('IEND', new Uint8Array(0)),
    ];
    const png = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        png.set(part, offset);
        offset += part.length;
    }
    return new Blob([png], { type: 'image/png' });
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
    const ctx = createCanvasContext(width, height, { willReadFrequently: true });
    if (!ctx) throw new Error('Missing 2D canvas context');

    // PNG tĩnh bình thường -> decode thẳng 1 frame
    if (!chunks.some((chunk) => chunk.type === 'acTL')) {
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        try {
            ctx.drawImage(bitmap, 0, 0);
        } finally {
            bitmap.close();
        }
        return { width, height, frames: [ctx.getImageData(0, 0, width, height)] };
    }

    // Giữ lại các chunk màu/palette trước IDAT/fcTL (PLTE, tRNS, gAMA, cHRM, sRGB, iCCP...)
    const headerChunks: Uint8Array[] = [];
    const framesMeta: ApngFrameMeta[] = [];
    let currentFrame: ApngFrameMeta | null = null;

    for (const chunk of chunks) {
        if (chunk.type === 'IHDR' || chunk.type === 'acTL' || chunk.type === 'IEND') continue;

        if (chunk.type === 'fcTL') {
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
            currentFrame?.dataChunks.push(chunk.data);
            continue;
        }

        if (chunk.type === 'fdAT') {
            if (currentFrame && chunk.data.length > 4) {
                // Bỏ 4 byte sequence_number đầu để biến thành dữ liệu IDAT
                currentFrame.dataChunks.push(chunk.data.subarray(4));
            }
            continue;
        }

        if (!currentFrame) {
            headerChunks.push(chunk.raw);
        }
    }

    const frames: ImageData[] = [];

    for (const meta of framesMeta) {
        if (signal?.aborted) break;
        if (meta.dataChunks.length === 0) continue;
        const prevSnapshot = meta.disposeOp === 2 ? ctx.getImageData(0, 0, width, height) : null;

        const { xOffset, yOffset, width: frameWidth, height: frameHeight } = meta;
        const bitmap = await createImageBitmap(buildFramePng(ihdr.data, headerChunks, meta));
        try {
            if (meta.blendOp === 0) ctx.clearRect(xOffset, yOffset, frameWidth, frameHeight);
            ctx.drawImage(bitmap, xOffset, yOffset, frameWidth, frameHeight);
        } finally {
            bitmap.close();
        }

        frames.push(ctx.getImageData(0, 0, width, height));

        if (meta.disposeOp === 1) {
            ctx.clearRect(xOffset, yOffset, frameWidth, frameHeight);
        } else if (prevSnapshot) {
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

    const slotWidth = width / SLOT_COUNT;
    const candidates = new Map<number, Candidate>();

    for (let start = 0; start < mask.length; start++) {
        if (!mask[start]) continue;

        const pixels: Pixel[] = [];
        const stack = [start];
        // Xóa điểm ảnh đã đưa vào stack để không duyệt lại.
        mask[start] = 0;
        let sumX = 0;

        while (stack.length > 0) {
            const idx = stack.pop()!;
            const x = idx % width;
            const y = (idx - x) / width;
            pixels.push([x, y]);
            sumX += x;

            for (const [dx, dy] of NEIGHBORS) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                const nIdx = ny * width + nx;
                if (mask[nIdx]) {
                    mask[nIdx] = 0;
                    stack.push(nIdx);
                }
            }
        }

        const area = pixels.length;
        if (area < minArea) continue;

        const centerX = sumX / area;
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
    const ctx = createCanvasContext(width, height);
    if (!ctx) return null;

    const out = ctx.createImageData(width, height);
    if (background === 'white') {
        out.data.fill(255);
    } else if (background === 'black') {
        for (let i = 3; i < out.data.length; i += 4) {
            out.data[i] = 255;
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
    return ctx.canvas;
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
            merged: options.merged,
            requireAllSlots: options.requireAllSlots,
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

export function renderMergedMaskCanvas(
    width: number,
    height: number,
    candidates: Map<number, Candidate>,
    options: MergedMaskOptions = {}
): HTMLCanvasElement | null {
    const mergedHeight = options.mergedHeight ?? 48;
    const glyphGap = options.glyphGap ?? 8;

    const glyphBoxes: Array<{
        minX: number;
        width: number;
        pixels: Pixel[];
    }> = [];

    let globalTop = Infinity;
    let globalBottom = -Infinity;

    for (const [, { pixels }] of [...candidates].sort(([a], [b]) => a - b)) {
        if (pixels.length === 0) continue;

        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        for (const [x, y] of pixels) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }
        if (maxX < minX || maxY < minY) continue;

        globalTop = Math.min(globalTop, minY);
        globalBottom = Math.max(globalBottom, maxY + 1);
        glyphBoxes.push({ minX, width: maxX - minX + 1, pixels });
    }

    if (glyphBoxes.length === 0 || globalBottom <= globalTop) return null;

    const glyphHeight = globalBottom - globalTop;
    const scale = mergedHeight / glyphHeight;
    const scaledGlyphs: Array<{ canvas: HTMLCanvasElement; targetWidth: number }> = [];

    for (const { minX, width: glyphWidth, pixels } of glyphBoxes) {
        const srcCtx = createCanvasContext(glyphWidth, glyphHeight);
        if (!srcCtx) return null;

        const imgData = srcCtx.createImageData(glyphWidth, glyphHeight);
        for (const [x, y] of pixels) {
            const lx = x - minX;
            const ly = y - globalTop;
            if (lx < 0 || lx >= glyphWidth || ly < 0 || ly >= glyphHeight) continue;
            const offset = (ly * glyphWidth + lx) * 4;
            imgData.data[offset] = 255;
            imgData.data[offset + 1] = 255;
            imgData.data[offset + 2] = 255;
            imgData.data[offset + 3] = 255;
        }
        srcCtx.putImageData(imgData, 0, 0);

        const targetWidth = Math.max(1, Math.round(glyphWidth * scale));
        const dstCtx = createCanvasContext(targetWidth, mergedHeight);
        if (!dstCtx) return null;

        dstCtx.imageSmoothingEnabled = false;
        dstCtx.drawImage(srcCtx.canvas, 0, 0, targetWidth, mergedHeight);
        scaledGlyphs.push({ canvas: dstCtx.canvas, targetWidth });
    }

    const totalWidth =
        scaledGlyphs.reduce((sum, glyph) => sum + glyph.targetWidth, 0) +
        glyphGap * (scaledGlyphs.length - 1);

    const outCtx = createCanvasContext(totalWidth, mergedHeight);
    if (!outCtx) return null;

    outCtx.fillStyle = '#000000';
    outCtx.fillRect(0, 0, totalWidth, mergedHeight);

    let cursorX = 0;
    for (const { canvas, targetWidth } of scaledGlyphs) {
        outCtx.drawImage(canvas, cursorX, 0);
        cursorX += targetWidth + glyphGap;
    }

    return outCtx.canvas;
}

export async function buildCaptchaMaskCanvas(
    image: HTMLImageElement,
    options: BuildMaskOptions = {}
): Promise<HTMLCanvasElement | null> {
    const threshold = options.threshold ?? 115;
    const minArea = options.minArea ?? 35;
    const closing = options.closing ?? 3;
    const background = options.background ?? 'transparent';
    const src = image.dataset.origSrc || image.currentSrc || image.src;
    if (!src) return null;

    const renderFrames = ({ width, height, frames }: DecodedFrames) => {
        const best = new Map<number, Candidate>();
        for (const frame of frames) {
            for (const [slot, candidate] of analyzeFrame(frame, threshold, minArea, closing)) {
                const current = best.get(slot);
                if (!current || candidate.score > current.score) {
                    best.set(slot, candidate);
                }
            }
        }
        if (options.merged) {
            if (options.requireAllSlots && best.size < SLOT_COUNT) return null;
            return renderMergedMaskCanvas(width, height, best, options.merged);
        }
        return renderMaskCanvas(width, height, best, background);
    };

    try {
        const decoded = await decodeApngFrames(src, options.signal);
        if (options.signal?.aborted || decoded.frames.length === 0) return null;
        return renderFrames(decoded);
    } catch {
        const { naturalWidth: width, naturalHeight: height } = image;
        if (options.signal?.aborted || !width || !height) return null;
        const ctx = createCanvasContext(width, height, { willReadFrequently: true });
        if (!ctx) return null;
        try {
            ctx.drawImage(image, 0, 0, width, height);
            return renderFrames({ width, height, frames: [ctx.getImageData(0, 0, width, height)] });
        } catch {
            return null;
        }
    }
}
