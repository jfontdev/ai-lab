import { imageSize } from 'image-size';
import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';

export const MAX_IMAGE_COUNT = 2;
export const MAX_IMAGE_BYTES = 1024 * 1024;
export const MAX_IMAGE_PIXELS = 4 * 1024 * 1024;
export const IMAGE_TOKEN_RESERVE = 1024;
// Initial conservative headroom for image decoding, projection and embedding buffers.
export const IMAGE_RAM_RESERVE = 256 * 1024 ** 2;
export const IMAGE_VRAM_RESERVE = 512 * 1024 ** 2;

/** Validate a local image data URL without fetching network or filesystem resources. */
const parseImage = (value: unknown): string => {
  if (!isRecord(value) || typeof value.url !== 'string'
      || Object.keys(value).some(key => key !== 'url' && key !== 'detail')) {
    throw new HttpError(400, 'Invalid image_url');
  }

  if (value.detail !== undefined && value.detail !== 'auto') {
    throw new HttpError(400, 'Only automatic image detail is supported');
  }

  // Bound the encoded length before decoding to avoid large binary allocations.
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value.url);
  const mime = match?.[1];
  const encoded = match?.[2];

  if (!mime || !encoded || encoded.length % 4 !== 0) {
    throw new HttpError(400, 'Images must be local PNG, JPEG or WebP base64 data URLs');
  }

  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
    throw new HttpError(413, 'Image is too large');
  }

  const bytes = Buffer.from(encoded, 'base64');

  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new HttpError(413, 'Image is too large');
  }

  // Node's decoder accepts malformed input permissively; require canonical base64.
  if (bytes.toString('base64') !== encoded) {
    throw new HttpError(400, 'Invalid image base64 encoding');
  }

  try {
    const dimensions = imageSize(bytes);
    const expectedType = mime === 'jpeg' ? 'jpg' : mime;

    // Check the actual header and dimensions, not only the caller's MIME label.
    if (dimensions.type !== expectedType || !dimensions.width || !dimensions.height) {
      throw new HttpError(400, 'Image format does not match its MIME type');
    }

    if (dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
      throw new HttpError(413, 'Image dimensions exceed the pixel budget');
    }

    // Reject obvious truncation before passing compressed data to the provider.
    const complete = mime === 'png'
      ? bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))
      : mime === 'jpeg'
        ? bytes.subarray(-2).equals(Buffer.from('ffd9', 'hex'))
        : bytes.length >= 12 && bytes.readUInt32LE(4) + 8 === bytes.length;

    if (!complete) {
      throw new HttpError(400, 'Incomplete image data');
    }
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }

    throw new HttpError(400, 'Invalid image data');
  }

  return encoded;
};

export { parseImage };
