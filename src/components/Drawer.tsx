"use client";
import { useRef, useEffect, type ReactNode } from "react";
import { X } from "lucide-react";

export function Drawer({ title, onDismiss, children }: { title: string; onDismiss: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  function dismiss() {
    dialog.current?.close();
    trigger.current?.focus({ preventScroll: true });
    onDismiss();
  }
  useEffect(() => {
    const el = dialog.current!;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      className="drawer"
      ref={dialog}
      aria-label={title}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div className="min-h-full p-5">
        <header className="mb-5 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button aria-label="Close" title="Close" className="rounded-lg p-2 hover:bg-panel2" onClick={dismiss}>
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
