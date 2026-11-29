import { Fragment, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { useFittedCount, type ToolbarControl } from "@/components/ui/toolbar-overflow";
import { cn } from "@/lib/utils";

export function AuthoringToolbar({
  label,
  children,
  className,
  "data-testid": testId,
}: Readonly<{
  label: string;
  children: ReactNode;
  className?: string;
  "data-testid"?: string;
}>) {
  return (
    <div
      role="toolbar"
      aria-label={label}
      data-testid={testId}
      className={cn("flex min-h-9 min-w-0 shrink-0 flex-wrap items-center gap-0.5 border-b bg-background px-2 py-0.5", className)}
    >
      {children}
    </div>
  );
}

export function AuthoringToolbarDivider() {
  return <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border" />;
}

export function AuthoringToolbarIconButton({
  label,
  tooltip = label,
  children,
  onClick,
  disabled,
  pressed,
  expanded,
  className,
  "data-tour": dataTour,
  "data-testid": testId,
}: Readonly<{
  label: string;
  tooltip?: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  className?: string;
  "data-tour"?: string;
  "data-testid"?: string;
}>) {
  return (
    <Tooltip label={tooltip}>
      <Button
        type="button"
        size="icon"
        variant={pressed || expanded ? "secondary" : "ghost"}
        aria-label={label}
        aria-pressed={pressed}
        aria-expanded={expanded}
        disabled={disabled}
        data-tour={dataTour}
        data-testid={testId}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
        className={cn("size-7 rounded", !pressed && !expanded && "text-muted-foreground", className)}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

export function AuthoringToolbarControls({
  controls,
  moreLabel,
}: Readonly<{ controls: readonly ToolbarControl[]; moreLabel: string }>) {
  const { containerRef, visibleCount } = useFittedCount(controls);
  return (
    <div ref={containerRef} className="flex min-w-8 flex-1 items-center gap-0.5 overflow-hidden">
      {controls.slice(0, visibleCount).map((control) => (
        <Fragment key={control.id}>{control.render()}</Fragment>
      ))}
      {visibleCount < controls.length && (
        <Popover
          ariaLabel={moreLabel}
          closeOnClick={false}
          className="max-h-96 w-56 overflow-y-auto p-1"
          trigger={<MoreHorizontal className="size-4" />}
        >
          {controls.slice(visibleCount).map((control) => (
            <Fragment key={control.id}>{control.renderMenu()}</Fragment>
          ))}
        </Popover>
      )}
    </div>
  );
}
