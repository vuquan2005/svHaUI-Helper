import * as ort from 'onnxruntime-web';

export function prepareInputTensor(canvas: HTMLCanvasElement, targetH = 48): ort.Tensor {
    const targetW = Math.max(1, Math.round((targetH * canvas.width) / canvas.height));

    const resizedCanvas = document.createElement('canvas');
    resizedCanvas.width = targetW;
    resizedCanvas.height = targetH;
    const ctx = resizedCanvas.getContext('2d');
    if (!ctx) {
        throw new Error('Failed to get 2D context for ONNX input preparation');
    }

    ctx.drawImage(canvas, 0, 0, targetW, targetH);
    const imgData = ctx.getImageData(0, 0, targetW, targetH).data;

    const planeSize = targetH * targetW;
    const floatData = new Float32Array(3 * planeSize);

    for (let i = 0; i < planeSize; i++) {
        const r = imgData[i * 4];
        const normVal = (r / 255.0 - 0.5) / 0.5;

        floatData[i] = normVal;
        floatData[planeSize + i] = normVal;
        floatData[planeSize * 2 + i] = normVal;
    }

    return new ort.Tensor('float32', floatData, [1, 3, targetH, targetW]);
}

export function ctcDecode(
    logits: Float32Array,
    numFrames: number,
    numClasses: number,
    charDict: readonly string[]
): string {
    const decodedChars: string[] = [];
    let prevClass = 0;

    for (let t = 0; t < numFrames; t++) {
        const offset = t * numClasses;
        let maxIdx = 0;
        let maxVal = -Infinity;

        for (let c = 0; c < numClasses; c++) {
            const val = logits[offset + c];
            if (val > maxVal) {
                maxVal = val;
                maxIdx = c;
            }
        }

        if (maxIdx !== 0 && maxIdx !== prevClass) {
            if (maxIdx - 1 < charDict.length) {
                decodedChars.push(charDict[maxIdx - 1]);
            }
        }
        prevClass = maxIdx;
    }

    return decodedChars.join('');
}
