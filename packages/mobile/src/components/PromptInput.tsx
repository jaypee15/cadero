"use client";

import { useEffect, useState } from "react";

export function PromptInput({
  disabled,
  onSend,
  notice = null,
  restore = null,
}: {
  disabled: boolean;
  onSend(prompt: string): void;
  /** One line under the input, e.g. why the last prompt was not sent. */
  notice?: string | null;
  /** Text to put back into the input (a refused prompt); each new `seq` puts it back once. */
  restore?: { text: string; seq: number } | null;
}) {
  const [value, setValue] = useState("");
  const restoreSeq = restore?.seq;
  const restoreText = restore?.text;
  useEffect(() => {
    if (restoreText === undefined) return;
    // Never overwrite what the user has typed since.
    setValue((current) => (current === "" ? restoreText : current));
  }, [restoreSeq, restoreText]);
  const submit = () => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    onSend(trimmed);
    setValue("");
  };
  return (
    <div className="border-t border-slate-700 bg-slate-800 p-3">
      <div className="flex items-center gap-2">
        <input
          type="text"
          placeholder="Prompt the agent…"
          disabled={disabled}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") submit();
          }}
          className="min-w-0 flex-1 rounded-xl bg-slate-950 px-4 py-3 text-base text-slate-100 disabled:opacity-40"
        />
        <button
          type="button"
          disabled={disabled}
          onClick={submit}
          className="rounded-xl bg-sky-600 px-4 py-3 font-semibold text-white disabled:opacity-40"
        >
          Send
        </button>
      </div>
      {notice && (
        <p role="status" className="mt-2 truncate text-sm text-amber-400">
          {notice}
        </p>
      )}
    </div>
  );
}
