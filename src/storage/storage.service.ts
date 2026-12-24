import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { v2 as cloudinary } from 'cloudinary';

const MAX_PROFILE_IMAGE_BYTES = 1 * 1024 * 1024;
const ALLOWED_PROFILE_IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

const MAX_ATTACHMENT_BYTES = 1 * 1024 * 1024;
const ALLOWED_ATTACHMENT_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
];

// Every upload in this service deterministically uses resource_type "image" (Cloudinary
// supports PDFs as an image-type asset, giving standard delivery/deletion semantics) with
// a public_id we choose ourselves - this keeps the resulting secure_url shape predictable
// enough to parse the public_id back out for deletion, given only the URL string stored in
// the database (matching this service's existing public signatures).
const CLOUDINARY_URL_PATTERN =
  /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/v\d+\/(.+)\.[a-zA-Z0-9]+$/;

// KanakkuKit receipts (v2). Unlike the v1 uploads above these are NOT public:
// type "authenticated" means Cloudinary serves them only through a signed,
// short-lived download link. resource_type "raw" keeps the exact bytes (no
// image processing) and treats PDFs like any other file. One folder per user;
// the user id always comes from the verified token.
const MAX_RECEIPT_BYTES = 1 * 1024 * 1024;
const RECEIPT_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
]);
/** The phone's own key for a receipt: attachments/<uuid>.<ext>. */
export const RECEIPT_PATH = /^attachments\/[0-9a-fA-F-]{36}\.[a-z0-9]{2,5}$/;
const RECEIPT_LINK_SECONDS = 10 * 60;

@Injectable()
export class StorageService {
  private configured = false;

  private configureCloudinary() {
    if (this.configured) return;

    const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
      throw new HttpException('File storage is not configured', HttpStatus.INTERNAL_SERVER_ERROR);
    }

    cloudinary.config({
      cloud_name: CLOUDINARY_CLOUD_NAME,
      api_key: CLOUDINARY_API_KEY,
      api_secret: CLOUDINARY_API_SECRET,
    });
    this.configured = true;
  }

  private async uploadFile(publicId: string, dataUri: string): Promise<string> {
    this.configureCloudinary();
    try {
      const result = await cloudinary.uploader.upload(dataUri, {
        public_id: publicId,
        resource_type: 'image',
        asset_folder: 'expensify-assets',
        overwrite: false,
      });
      return result.secure_url;
    } catch (e) {
      throw new HttpException('Failed to upload file', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  private async deleteFile(fileUrl: string): Promise<void> {
    const match = fileUrl.match(CLOUDINARY_URL_PATTERN);
    // Doesn't match a URL this service would have generated (e.g. a legacy URL from a
    // previous storage provider) - nothing we can clean up, so no-op rather than error.
    if (!match) return;

    this.configureCloudinary();
    const publicId = match[1];
    try {
      await cloudinary.uploader.destroy(publicId, { resource_type: 'image' });
    } catch (e) {
      throw new HttpException('Failed to delete file', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  async deleteProfileImage(imageUrl: string): Promise<void> {
    return this.deleteFile(imageUrl);
  }

  async deleteTransactionAttachment(fileUrl: string): Promise<void> {
    return this.deleteFile(fileUrl);
  }

  private receiptId(userId: string, path: string) {
    if (!RECEIPT_PATH.test(path)) {
      throw new HttpException('Bad receipt path', HttpStatus.BAD_REQUEST);
    }
    return `kk-receipts/${userId}/${path.slice('attachments/'.length)}`;
  }

  /**
   * Stores one receipt. Idempotent: the same path again (a retry, or a second
   * phone) keeps the first copy, since a path always names the same file.
   */
  async uploadReceipt(userId: string, path: string, mime: string, base64: string) {
    const publicId = this.receiptId(userId, path);
    const type = mime.toLowerCase();
    if (!RECEIPT_TYPES.has(type)) {
      throw new HttpException('Unsupported receipt type', HttpStatus.BAD_REQUEST);
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw new HttpException('Invalid receipt data', HttpStatus.BAD_REQUEST);
    }
    const bytes = Buffer.from(base64, 'base64').byteLength;
    if (!bytes || bytes > MAX_RECEIPT_BYTES) {
      throw new HttpException(
        'Receipt is too large. Maximum size is 1MB.',
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    this.configureCloudinary();
    try {
      await cloudinary.uploader.upload(`data:${type};base64,${base64}`, {
        public_id: publicId,
        resource_type: 'raw',
        type: 'authenticated',
        asset_folder: 'kk-receipts',
        overwrite: false,
      });
    } catch (e) {
      throw new HttpException('Failed to store receipt', HttpStatus.BAD_GATEWAY);
    }
    return { stored: true };
  }

  /**
   * Admin copy from Expensify: Cloudinary fetches the old (public) attachment
   * itself and stores it as this user's private receipt at `path`. Same
   * idempotence as uploadReceipt: an existing copy is kept.
   */
  async copyReceiptFromUrl(userId: string, path: string, url: string) {
    const publicId = this.receiptId(userId, path);
    if (!/^https:\/\//.test(url)) {
      throw new HttpException('Bad attachment url', HttpStatus.BAD_REQUEST);
    }
    this.configureCloudinary();
    await cloudinary.uploader.upload(url, {
      public_id: publicId,
      resource_type: 'raw',
      type: 'authenticated',
      asset_folder: 'kk-receipts',
      overwrite: false,
    });
  }

  /**
   * Short-lived signed download links (no API call: signed locally). A path
   * that was never uploaded gets a link that answers 404; the phone retries
   * later, once the phone that has the receipt has uploaded it.
   */
  receiptLinks(userId: string, paths: string[]) {
    this.configureCloudinary();
    const expiresAt = Math.floor(Date.now() / 1000) + RECEIPT_LINK_SECONDS;
    const links: Record<string, string> = {};
    for (const path of paths) {
      links[path] = cloudinary.utils.private_download_url(this.receiptId(userId, path), '', {
        resource_type: 'raw',
        type: 'authenticated',
        expires_at: expiresAt,
      });
    }
    return { links, expiresAt };
  }

  /** Receipts removed on the phone (deleted forever, or replaced). Missing ones are fine. */
  async deleteReceipts(userId: string, paths: string[]) {
    if (!paths.length) return { deleted: 0 };
    const ids = paths.map((p) => this.receiptId(userId, p));
    this.configureCloudinary();
    try {
      await cloudinary.api.delete_resources(ids, { resource_type: 'raw', type: 'authenticated' });
    } catch (e) {
      throw new HttpException('Failed to delete receipts', HttpStatus.BAD_GATEWAY);
    }
    return { deleted: ids.length };
  }

  /** Account deletion: every receipt of the user. */
  async deleteAllReceipts(userId: string) {
    if (!/^[0-9a-fA-F-]{36}$/.test(userId)) return;
    this.configureCloudinary();
    await cloudinary.api.delete_resources_by_prefix(`kk-receipts/${userId}/`, {
      resource_type: 'raw',
      type: 'authenticated',
    });
  }

  async uploadProfileImage(userId: string, imageBase64: string): Promise<string> {
    const match = imageBase64.match(/^data:(image\/[\w.+-]+);base64,(.+)$/);
    if (!match) {
      throw new HttpException('Invalid image data', HttpStatus.BAD_REQUEST);
    }
    const [, contentType, rawBase64] = match;
    if (!ALLOWED_PROFILE_IMAGE_TYPES.includes(contentType)) {
      throw new HttpException(
        'Unsupported file type. Use JPEG, PNG, or WEBP.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const buffer = Buffer.from(rawBase64, 'base64');
    if (buffer.byteLength > MAX_PROFILE_IMAGE_BYTES) {
      throw new HttpException('Image is too large. Maximum size is 1MB.', HttpStatus.BAD_REQUEST);
    }

    const publicId = `profile-images/${userId}-${Date.now()}`;
    return this.uploadFile(publicId, imageBase64);
  }

  async uploadTransactionAttachment(userId: string, fileBase64: string): Promise<string> {
    const match = fileBase64.match(/^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/);
    if (!match) {
      throw new HttpException('Invalid file data', HttpStatus.BAD_REQUEST);
    }
    const [, contentType, rawBase64] = match;
    if (!ALLOWED_ATTACHMENT_TYPES.includes(contentType)) {
      throw new HttpException(
        'Unsupported file type. Use JPEG, PNG, WEBP, or PDF.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const buffer = Buffer.from(rawBase64, 'base64');
    if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new HttpException('File is too large. Maximum size is 1MB.', HttpStatus.BAD_REQUEST);
    }

    const publicId = `transaction-attachments/${userId}-${Date.now()}`;
    return this.uploadFile(publicId, fileBase64);
  }
}
