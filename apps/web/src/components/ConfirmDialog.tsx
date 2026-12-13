import { useEffect, useId, useRef } from "react";

export type ConfirmDialogProps = {
  open: boolean;
  title: string;
  description: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
};

let supportsDisplayTransitionCache: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransitionCache !== undefined) return supportsDisplayTransitionCache;
  if (typeof window === "undefined" || !window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransitionCache = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransitionCache;
}

function supportsTopLayerExit(): boolean {
  return Boolean(typeof window !== "undefined" && window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay());
}

async function closeDialogSmoothly(dialog: HTMLDialogElement, returnValue: string): Promise<void> {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute("data-closing", "");
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]);
    }
    if (!dialog.hasAttribute("data-closing")) return;
    dialog.removeAttribute("data-closing");
  }
  if (dialog.open) {
    dialog.close(returnValue);
  }
}

export function ConfirmDialog({
  open,
  title,
  description,
  detail,
  confirmLabel,
  cancelLabel = "Keep as is",
  tone = "danger",
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.removeAttribute("data-closing");
      dialog.returnValue = "";
      dialog.showModal();
    } else if (!open && dialog.open) {
      void closeDialogSmoothly(dialog, "cancel");
    }
  }, [open]);

  // Fallback for browsers without native <dialog closedby="any"> light-dismiss,
  // and smooth exit animation routing for Esc / cancel requests.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      const choice = dialog.returnValue;
      // Reset returnValue so Esc / stale closes cannot leak previous values.
      dialog.returnValue = "";
      if (choice === "confirm") {
        onConfirm();
      } else {
        onCancel();
      }
    };

    const handleCancel = (event: Event) => {
      if (!supportsTopLayerExit()) {
        event.preventDefault();
        void closeDialogSmoothly(dialog, "");
      }
    };

    dialog.addEventListener("close", handleClose);
    dialog.addEventListener("cancel", handleCancel);

    let cleanupPointerFallback: (() => void) | undefined;
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
      };
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = isOutside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && isOutside(e)) {
          void closeDialogSmoothly(dialog, "");
        }
        pressedOutside = false;
      };
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
      cleanupPointerFallback = () => {
        dialog.removeEventListener("pointerdown", onPointerDown);
        dialog.removeEventListener("pointerup", onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.removeEventListener("cancel", handleCancel);
      cleanupPointerFallback?.();
    };
  }, [onCancel, onConfirm]);

  const handleActionClick = (value: "cancel" | "confirm") => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!supportsTopLayerExit()) {
      void closeDialogSmoothly(dialog, value);
    } else {
      dialog.close(value);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      {...({ closedby: "any" } as Record<string, string>)}
    >
      <div className="dialog-body">
        <div className="dialog-header">
          <h1 id={titleId}>{title}</h1>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close dialog"
            onClick={() => handleActionClick("cancel")}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>

        <p id={descId} className="dialog-desc">
          {description}
        </p>

        {detail && <p className="dialog-detail">{detail}</p>}

        <form method="dialog" className="dialog-actions" onSubmit={(e) => e.preventDefault()}>
          {/* Safe action receives initial focus for destructive confirmations */}
          <button
            type="button"
            className="btn secondary"
            autoFocus
            onClick={() => handleActionClick("cancel")}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={tone === "danger" ? "btn danger" : "btn"}
            onClick={() => handleActionClick("confirm")}
          >
            {confirmLabel}
          </button>
        </form>
      </div>
    </dialog>
  );
}
