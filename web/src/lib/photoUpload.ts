/**
 * Photos are scaled down before they leave the device. Hermes read full-size
 * phone photos (2.4–4.2 MB each) for minutes before the model said a word;
 * vision models work from about two megapixels anyway.
 */
export const PHOTO_MAX_EDGE = 2048;
export const PHOTO_QUALITY = 0.85;
/** A photo already within the edge and this small goes up as it is. */
export const PHOTO_KEEP_BYTES = 1_500_000;

/** The size a `width`×`height` photo is sent at: long edge at most `max`, aspect kept. */
export function photoTargetSize(width: number, height: number, max = PHOTO_MAX_EDGE): { width: number; height: number } {
  const long = Math.max(width, height);
  if (!(long > max)) return { width, height };
  const scale = max / long;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Camera photos (JPEG, HEIC). PNG, GIF and WebP keep their pixels: screenshots, transparency, animation. */
export function isResizablePhoto(name: string, type = ''): boolean {
  return /[.](jpe?g|heic|heif)$/i.test(name) || /^image\/(jpeg|heic|heif)$/i.test(type);
}

/** `IMG_1.HEIC` → `IMG_1.jpg`: the name says what the bytes now are. */
export function jpegName(name: string): string {
  const base = name.replace(/[.][^.]*$/, '') || 'photo';
  return base + '.jpg';
}

/**
 * The photo as it should be uploaded: at most 2048 px on the long edge, JPEG
 * at 0.85, EXIF orientation baked into the pixels (createImageBitmap's
 * default, `from-image`), its metadata — location included — left behind.
 * Anything this browser cannot decode (HEIC outside Safari) goes up
 * unchanged, as does a small photo that re-encoding would not shrink; this
 * never throws.
 */
export async function preparePhoto(file: File): Promise<File> {
  if (!isResizablePhoto(file.name, file.type) || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const target = photoTargetSize(bitmap.width, bitmap.height);
    const scaled = target.width !== bitmap.width || target.height !== bitmap.height;
    if (!scaled && file.size <= PHOTO_KEEP_BYTES) return file;
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const context = canvas.getContext('2d');
    if (!context) return file;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, target.width, target.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', PHOTO_QUALITY));
    // Re-encoding at the same size only pays when it is smaller.
    if (!blob || blob.size === 0 || (!scaled && blob.size >= file.size)) return file;
    return new File([blob], jpegName(file.name), { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}
