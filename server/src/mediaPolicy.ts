/**
 * What `/api/fs/media` serves from a host path, by extension: media only.
 * Known media renders inline; every other file is refused (415), so a
 * host-local HTML/script file can never execute in the helm origin and a
 * leaked session is not a general file reader. The helm's own refs
 * (`/hermes-media/…`, `/tiller-inline/…`) and the upload store are served by
 * their own branches.
 */
export const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.apng': 'image/apng',
  '.bmp': 'image/bmp',
  // Phones and Android decode HEIC; a browser that cannot shows the file card.
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  // Binary glTF is self-contained, so it remains seekable and cannot make the
  // browser guess sibling asset paths the way a loose .gltf scene can.
  '.glb': 'model/gltf-binary',
  // Embedded-data .gltf works inline. Scenes with sibling .bin/textures fall
  // back to the file card until a directory-aware artifact route exists.
  '.gltf': 'model/gltf+json',
};

/** The content type the media route serves a host path as, or null when it refuses the file. */
export function mediaContentType(file: string): string | null {
  const dot = file.lastIndexOf('.');
  return dot < 0 || dot < file.lastIndexOf('/') ? null : MEDIA_TYPES[file.slice(dot).toLowerCase()] ?? null;
}

/** Inline glTF may not fetch external buffers, images or extension resources.
 * A GLB can contain external URIs too: inspect its JSON chunk, not just magic.
 */
export function embeddedModelError(bytes: Buffer, extension: string): string | null {
  let json: unknown;
  try {
    if (extension === '.glb') {
      if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' ||
          bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length ||
          bytes.readUInt32LE(16) !== 0x4e4f534a) return 'Invalid glTF 2.0 binary header.';
      const length = bytes.readUInt32LE(12);
      if (length > bytes.length - 20 || length % 4) return 'Invalid GLB JSON chunk length.';
      json = JSON.parse(bytes.toString('utf8', 20, 20 + length).trim());
    } else json = JSON.parse(bytes.toString('utf8'));
  } catch { return 'The model JSON could not be decoded.'; }
  if (!json || typeof json !== 'object' || (json as any).asset?.version !== '2.0') {
    return 'Only glTF 2.0 models can be previewed.';
  }
  const stack: unknown[] = [json];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'uri' && (typeof child !== 'string' || !/^data:/i.test(child))) {
        return 'External glTF resources are blocked. Export a self-contained model or download the source file.';
      }
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return null;
}
