import clsx from "clsx";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Info,
  OctagonAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";
import { isLiveStatus, statusTone, type Tone } from "@/lib/status";
import "./ui.css";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "ghost" | "link";
  size?: "sm" | "md";
  icon?: LucideIcon;
  trailingIcon?: LucideIcon;
  block?: boolean;
  ref?: ComponentProps<"button">["ref"];
};

export function Button({
  variant = "default",
  size = "md",
  icon: Icon,
  trailingIcon: Trailing,
  block,
  className,
  children,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={clsx(
        "btn",
        variant !== "default" && "btn-" + variant,
        size === "sm" && "btn-sm",
        block && "btn-block",
        className,
      )}
      {...props}
    >
      {Icon && <Icon aria-hidden />}
      {children}
      {Trailing && <Trailing aria-hidden />}
    </button>
  );
}

/** Square button for a single icon; `label` becomes the accessible name. */
export function IconButton({
  icon: Icon,
  label,
  className,
  size = "md",
  variant = "ghost",
  ...props
}: Omit<ButtonProps, "children" | "icon"> & {
  icon: LucideIcon;
  label: string;
}) {
  return (
    <Button
      aria-label={label}
      title={label}
      variant={variant}
      size={size}
      className={clsx("btn-icon", className)}
      {...props}
    >
      <Icon aria-hidden />
    </Button>
  );
}

export function Select(props: ComponentProps<"select">) {
  return (
    <span className="select-control">
      <select {...props} />
      <ChevronDown className="select-chevron" aria-hidden />
    </span>
  );
}

export function DisclosureSummary({
  children,
  ...props
}: ComponentProps<"summary">) {
  return (
    <summary {...props}>
      <ChevronRight className="disclosure-chevron" aria-hidden />
      {children}
    </summary>
  );
}

export function StatusDot({ status }: { status: string }) {
  return (
    <span
      className="status-dot"
      data-tone={statusTone(status)}
      data-live={isLiveStatus(status) || undefined}
      aria-hidden
    />
  );
}

export function StatusBadge({
  status,
  label = status === "api_error" ? "API error" : status,
  large,
  className,
}: {
  status: string;
  label?: ReactNode;
  large?: boolean;
  className?: string;
}) {
  return (
    <span
      className={clsx("badge", large && "badge-lg", className)}
      data-tone={statusTone(status)}
    >
      <StatusDot status={status} />
      {label}
    </span>
  );
}

export function Badge({
  tone = "neutral",
  children,
  className,
  title,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={clsx("badge", className)} data-tone={tone} title={title}>
      {children}
    </span>
  );
}

export function SectionHeading({
  eyebrow,
  title,
  description,
  actions,
  level = 2,
}: {
  eyebrow?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  level?: 2 | 3;
}) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <div className="section-heading">
      <div>
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <Heading>{title}</Heading>
        {description && (
          <p className="muted section-description">{description}</p>
        )}
      </div>
      {actions && <div className="section-actions">{actions}</div>}
    </div>
  );
}

export function Card({
  title,
  description,
  icon: Icon,
  actions,
  className,
  children,
  ...props
}: {
  title?: ReactNode;
  description?: ReactNode;
  icon?: LucideIcon;
  actions?: ReactNode;
  className?: string;
  children?: ReactNode;
} & Omit<ComponentProps<"section">, "title">) {
  return (
    <section className={clsx("card", className)} {...props}>
      {(title || actions) && (
        <header className="card-header">
          <div>
            {title && (
              <h3 className="card-title">
                {Icon && (
                  <span className="card-icon" aria-hidden>
                    <Icon />
                  </span>
                )}
                {title}
              </h3>
            )}
            {description && <p className="muted">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

const noticeIcons = {
  warning: AlertTriangle,
  danger: OctagonAlert,
  info: Info,
};

export function Notice({
  tone = "warning",
  children,
  action,
  onDismiss,
  role,
}: {
  tone?: "warning" | "danger" | "info";
  children: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  role?: "alert" | "status";
}) {
  const Icon = noticeIcons[tone];
  return (
    <div className={clsx("notice", tone !== "warning" && tone)} role={role}>
      <Icon aria-hidden />
      <div className="notice-body">{children}</div>
      {action}
      {onDismiss && (
        <IconButton
          icon={X}
          size="sm"
          label="Dismiss error"
          onClick={onDismiss}
        />
      )}
    </div>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
  compact,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  children?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={clsx("empty", compact && "compact")}>
      {Icon && <Icon aria-hidden />}
      {title}
      {children && <span>{children}</span>}
    </div>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: readonly { value: T; label: ReactNode; icon?: LucideIcon }[];
  onChange: (value: T) => void;
  label?: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(({ value: option, label: text, icon: Icon }) => (
        <button
          key={option}
          type="button"
          className={value === option ? "active" : ""}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >
          {Icon && <Icon aria-hidden />}
          {text}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="switch">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {children}
    </label>
  );
}

export function MetricDirection({ direction }: { direction?: "min" | "max" }) {
  return direction ? (
    <small className="metric-direction">
      {direction === "min" ? "↓ minimize" : "↑ maximize"}
    </small>
  ) : null;
}
