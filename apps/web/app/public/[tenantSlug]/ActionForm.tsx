"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";

// A native POST works before hydration and navigates to a clean URL through a 303.
export function ActionForm({
  action,
  label,
  children,
  disabled = false,
}: {
  action: string;
  label: string;
  children: ReactNode;
  disabled?: boolean;
}) {
  const submitted = useRef(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const reset = () => {
      submitted.current = false;
      setPending(false);
    };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  return (
    <form
      method="post"
      action={action}
      className="space-y-4"
      onSubmit={(event) => {
        if (submitted.current) {
          event.preventDefault();
          return;
        }
        submitted.current = true;
        setPending(true);
      }}
    >
      {children}
      <button
        type="submit"
        disabled={pending || disabled}
        aria-busy={pending}
        className="min-h-11 rounded-xl bg-slate-900 px-4 py-2 text-white disabled:opacity-60"
      >
        {pending ? "処理中です…" : label}
      </button>
    </form>
  );
}
