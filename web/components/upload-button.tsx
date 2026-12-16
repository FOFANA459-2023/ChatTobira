"use client";

import { useRef, useState } from "react";

import { attachFile, MAX_FILES, type AttachedFile } from "@/lib/attach-file";
import { ACCEPT_ATTRIBUTE, type CourseLevel } from "@/lib/uploads";

export type { AttachedFile };

/** Attach a photo or PDF of a handout and ask questions about it.
 *
 * One click opens the device's file picker, the way every chat app works.
 * The student is asked nothing else: which course and topic a file belongs
 * to only matters if it is ever promoted into the shared corpus, and that
 * decision is the admin's, made on the review screen where the metadata can
 * be set with the document actually in front of them. Asking a student to
 * classify a worksheet before they can ask a question about it is a form
 * to fill in, not a chat.
 *
 * The bytes go from the browser straight to Storage with a server-issued
 * signed URL — never through the Worker, which would have to hold 10 MB in
 * memory to accomplish nothing. The server then reads the file once and
 * extracts its text, which is what actually reaches the model.
 */
export function UploadButton({
  defaultLevel,
  disabled,
  room = MAX_FILES,
  onAttached,
  onUpdate,
}: {
  defaultLevel?: CourseLevel | null;
  disabled?: boolean;
  /** How many more files this question can carry. */
  room?: number;
  onAttached: (file: AttachedFile) => void;
  onUpdate: (id: number, patch: Partial<AttachedFile>) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState("");

  async function handleFiles(files: File[]) {
    setError("");
    const problems = await Promise.all(
      files
        .slice(0, Math.max(0, room))
        .map((file) => attachFile(file, { level: defaultLevel, onAttached, onUpdate })),
    );
    setError(
      problems.find(Boolean) ??
        (files.length > room ? `You can send up to ${MAX_FILES} files with one question.` : ""),
    );
  }

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT_ATTRIBUTE}
        multiple
        className="hidden"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = ""; // re-picking the same file must re-fire
          if (files.length > 0) void handleFiles(files);
        }}
      />

      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        aria-label="Attach a photo or PDF"
        title="Add photos, screenshots or PDFs. You can also paste a screenshot or drop a file here."
        className="relative shrink-0 rounded-xl border border-stone-300 bg-white px-3 py-2.5 text-stone-600 hover:bg-stone-100 disabled:opacity-50"
      >
        {/* paperclip */}
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>

        {error && (
          <span className="absolute bottom-full right-0 mb-2 w-56 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-left text-xs font-normal text-red-700">
            {error}
          </span>
        )}
      </button>
    </>
  );
}
