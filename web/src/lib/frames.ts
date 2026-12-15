export type DecodedFrame = ImageBitmap | HTMLImageElement;

export type FrameDecoder = (jpeg: Blob) => Promise<DecodedFrame>;

function isImage(f: DecodedFrame): f is HTMLImageElement {
  return 'naturalWidth' in f;
}
function frameWidth(f: DecodedFrame): number {
  return isImage(f) ? f.naturalWidth : f.width;
}
function frameHeight(f: DecodedFrame): number {
  return isImage(f) ? f.naturalHeight : f.height;
}

/** createImageBitmap where available (off the main thread), an <img> fallback elsewhere. */
export const decodeJpeg: FrameDecoder = async (jpeg) => {
  if (typeof createImageBitmap === 'function') return createImageBitmap(jpeg);
  const url = URL.createObjectURL(jpeg);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
};

export interface FrameSink {
  /** Queue a frame; while one is decoding only the newest waiting frame is kept (slow phones skip frames). */
  push(jpeg: Blob): void;
  dispose(): void;
}

/**
 * Decodes JPEG frames one at a time and draws the newest onto the canvas, resizing the canvas' backing store
 * to the frame size (the live view maps coordinates from it).
 */
export function createFrameSink(
  getCanvas: () => HTMLCanvasElement | null,
  onDrawn: (size: { width: number; height: number }) => void,
  decode: FrameDecoder = decodeJpeg,
): FrameSink {
  let pending: Blob | null = null;
  let busy = false;
  let disposed = false;

  const pump = async (): Promise<void> => {
    if (busy || disposed) return;
    busy = true;
    while (pending && !disposed) {
      const next = pending;
      pending = null;
      let frame: DecodedFrame | null = null;
      try {
        frame = await decode(next);
      } catch {
        continue; // a corrupt frame is skipped; the next one replaces it
      }
      const canvas = getCanvas();
      if (canvas && !disposed) {
        const w = frameWidth(frame);
        const h = frameHeight(frame);
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        canvas.getContext('2d')?.drawImage(frame, 0, 0, w, h);
        onDrawn({ width: w, height: h });
      }
      if (!isImage(frame)) frame.close();
    }
    busy = false;
  };

  return {
    push(jpeg) {
      if (disposed) return;
      pending = jpeg;
      void pump();
    },
    dispose() {
      disposed = true;
      pending = null;
    },
  };
}
