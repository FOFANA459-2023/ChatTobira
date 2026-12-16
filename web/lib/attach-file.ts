/** One file on its way into a chat, however it got there.
 *
 * The paperclip, a pasted screenshot and a file dropped on the window all end
 * here, so all three accept the same things, refuse the same things in the
 * same words, and survive the same bad wifi.
 */

import { createClient } from "@/lib/supabase/client";
import {
  contentTypeOf,
  formatBytes,
  isAcceptedType,
  MAX_UPLOAD_BYTES,
  type CourseLevel,
} from "@/lib/uploads";

export interface AttachedFile {
  id: number;
  filename: string;
  status: "uploading" | "reading" | "ready" | "failed";
  detail?: string;
  /** What to draw as the file's picture: an object URL of the bytes in hand.
   * Absent for a PDF, which has no picture. */
  preview?: string;
}

/** The most files one question can carry, which is what the route accepts. */
export const MAX_FILES = 4;

export const UNSUPPORTED = "Photos and PDFs only for now.";

/** Past this, a photo is made smaller before it is sent. The model reads every
 * image at about the same size however many pixels it is given, so a
 * 12-megapixel photo buys nothing but a slow upload on a phone. */
const SHRINK_OVER_BYTES = 3 * 1024 * 1024;
const LONGEST_SIDE = 3000;

/** Redraw an image as a JPEG. Null when this browser cannot decode it. */
async function toJpeg(file: File): Promise<File | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, LONGEST_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    // White first: transparency becomes black in a JPEG, and black text on
    // nothing — most screenshots of a document — would become black on black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9));
    return blob && blob.size > 0
      ? new File([blob], file.name.replace(/\.[^.]*$/, "") + ".jpg", { type: "image/jpeg" })
      : null;
  } catch {
    return null;
  }
}

/** The file as it will be sent, or the sentence saying why it cannot be. */
export async function prepareFile(original: File): Promise<File | string> {
  if (original.size === 0) return "That file is empty.";
  const type = contentTypeOf(original.name, original.type);
  const image = type.startsWith("image/");
  if (!image && !isAcceptedType(type)) return UNSUPPORTED;

  // The type is put right on the file itself: Windows gives a .heic no type at
  // all, and Storage records whatever the file claims.
  let file =
    original.type === type ? original : new File([original], original.name, { type });

  if (image && (!isAcceptedType(type) || file.size > SHRINK_OVER_BYTES)) {
    const jpeg = await toJpeg(file);
    if (jpeg && (jpeg.size < file.size || !isAcceptedType(type))) file = jpeg;
    if (!isAcceptedType(file.type)) return UNSUPPORTED;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return `That file is ${formatBytes(file.size)} — the limit is 10 MB.`;
  }
  return file;
}

/** Upload one file and have it read, reporting each step. Resolves to a
 * sentence when it could not even be started, null otherwise: once a file is
 * on the screen, what happens to it is told there. */
export async function attachFile(
  original: File,
  {
    level,
    onAttached,
    onUpdate,
  }: {
    level?: CourseLevel | null;
    onAttached: (file: AttachedFile) => void;
    onUpdate: (id: number, patch: Partial<AttachedFile>) => void;
  },
): Promise<string | null> {
  const file = await prepareFile(original);
  if (typeof file === "string") return file;

  // 1. Register the upload and get a signed URL to write to. Level rides
  //    along only as a hint from the student's profile; it is not asked for,
  //    and the admin sets it for real at review time.
  let created: Response;
  try {
    created = await fetch("/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // The route refuses a longer one outright; the end goes, not the file.
        filename: (file.name || "upload").slice(0, 255),
        contentType: file.type,
        size: file.size,
        level: level ?? undefined,
      }),
    });
  } catch {
    return "Could not reach the server. Check your connection and try again.";
  }
  const body = (await created.json().catch(() => ({}))) as {
    id?: number;
    bucket?: string;
    path?: string;
    token?: string;
    error?: string;
    message?: string;
  };
  if (!created.ok || !body.id || !body.bucket || !body.path || !body.token) {
    return (
      body.message ??
      (body.error === "not_signed_in"
        ? "Sign in to attach your own material."
        : "That upload could not be started.")
    );
  }

  const { id } = body;
  onAttached({
    id,
    filename: file.name,
    status: "uploading",
    preview:
      file.type.startsWith("image/") && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined,
  });

  // 2. Browser -> Storage directly.
  const interrupted = await createClient()
    .storage.from(body.bucket)
    .uploadToSignedUrl(body.path, body.token, file)
    .then(
      ({ error }) => Boolean(error),
      () => true,
    );

  // 3. The server reads it back once and extracts the text. Asked even when
  //    the upload broke off: the bytes may have landed and only the answer
  //    been lost, and if they did not, this is what gives the student back
  //    the upload it would otherwise have cost them.
  if (!interrupted) onUpdate(id, { status: "reading" });
  try {
    const response = await fetch("/api/upload", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const result = (await response.json().catch(() => ({}))) as {
      status?: string;
      unreadable?: boolean;
      reason?: string;
    };
    if (!response.ok || result.status === "failed") {
      onUpdate(id, {
        status: "failed",
        detail: interrupted
          ? "Upload interrupted. Please attach it again."
          : (result.reason ?? "That file could not be read."),
      });
      return null;
    }
    onUpdate(id, {
      status: "ready",
      detail: result.unreadable
        ? "Parts of this were too blurry to read — a clearer photo would help."
        : undefined,
    });
  } catch {
    onUpdate(id, { status: "failed", detail: "The connection dropped. Please attach it again." });
  }
  return null;
}

/** The files a paste carries, when a file is what was pasted.
 *
 * Copying from Word or a web page puts the words on the clipboard AND a
 * picture of them, and the student who pastes that wants the words. Copying a
 * file in the file manager puts the file there and its name as text, and the
 * student who pastes that wants the file. */
export function pastedFiles(data: DataTransfer | null, now = new Date()): File[] {
  const files = [...(data?.files ?? [])];
  if (files.length === 0) return [];
  const text = (data?.getData("text/plain") ?? "").trim();
  if (text && !files.some((file) => text.includes(file.name))) return [];

  // Every screenshot is called image.png. In a chat with three of them that
  // names nothing, to the student or to the tutor answering about one.
  const unnamed = files.filter((file) => /^image\.\w+$/i.test(file.name));
  return files.map((file) => {
    const index = unnamed.indexOf(file);
    if (index < 0) return file;
    const pad = (n: number) => String(n).padStart(2, "0");
    const when =
      `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
    const extension = file.name.split(".").at(-1);
    return new File(
      [file],
      `Screenshot ${when}${unnamed.length > 1 ? ` (${index + 1})` : ""}.${extension}`,
      { type: file.type },
    );
  });
}
