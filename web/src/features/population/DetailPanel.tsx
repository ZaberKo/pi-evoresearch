import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { IconButton } from "@/components/ui";

/** Window-edge drawer shared by the baseline and Worker details. */
export function DetailPanel({
  eyebrow,
  title,
  meta,
  description,
  tabs,
  context,
  footer,
  onClose,
  children,
}: {
  eyebrow: string;
  title: ReactNode;
  meta?: ReactNode;
  description?: ReactNode;
  tabs?: ReactNode;
  context?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);
  return (
    <aside className="side-drawer detail" aria-label={eyebrow}>
      <div className="detail-header">
        <div className="detail-heading">
          <p className="eyebrow">{eyebrow}</p>
          <h2>{title}</h2>
          {meta && <div className="detail-meta">{meta}</div>}
          {description && <p className="muted">{description}</p>}
        </div>
        <IconButton icon={X} label="Close details" onClick={onClose} />
      </div>
      {context && <div className="detail-context">{context}</div>}
      {tabs}
      <div className="detail-body">{children}</div>
      {footer && <div className="detail-footer">{footer}</div>}
    </aside>
  );
}

export function DetailSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="detail-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}
