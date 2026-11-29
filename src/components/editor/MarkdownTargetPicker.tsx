import { useState } from "react";
import { Image, Link } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Popover } from "@/components/ui/popover";
import { currentMarkdownLinkHref, insertMarkdownImage, insertMarkdownLink } from "./markdown-commands";

export function MarkdownTargetPicker({ kind, menuRow }: Readonly<{ kind: "image" | "link"; menuRow: boolean }>) {
  const { t } = useTranslation(["editor"]);
  const [value, setValue] = useState("");
  const isLink = kind === "link";
  const Icon = isLink ? Link : Image;
  const label = isLink ? t(($) => $.editor.toolbar.linkUrl) : t(($) => $.editor.toolbar.imageFile);
  const placeholder = isLink ? t(($) => $.editor.toolbar.linkPlaceholder) : t(($) => $.editor.toolbar.imagePlaceholder);
  const apply = isLink ? insertMarkdownLink : insertMarkdownImage;
  return (
    <Popover
      ariaLabel={label}
      closeOnClick={false}
      className="w-72 p-2"
      onOpenChange={(open) => {
        if (open) setValue(isLink ? currentMarkdownLinkHref() ?? "" : "");
      }}
      trigger={<>
        <Icon className="size-4" aria-hidden />
        {menuRow && <span className="text-sm">{label}</span>}
      </>}
      triggerClassName={menuRow ? "w-full justify-start px-2 py-1.5" : undefined}
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          apply(value);
          event.currentTarget.closest("[data-radix-popper-content-wrapper]")
            ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        }}
      >
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          {label}
          <input
            ref={(node) => node?.focus()}
            aria-label={label}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={placeholder}
            className="h-8 rounded-md border bg-background px-2 text-sm font-normal text-foreground focus-visible:border-ring"
          />
        </label>
        <div className="flex justify-end gap-1">
          {isLink && (
            <button
              type="button"
              onClick={() => {
                setValue("");
                insertMarkdownLink("");
              }}
              className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {t(($) => $.editor.toolbar.removeLink)}
            </button>
          )}
          <button type="submit" className="rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90">
            {t(($) => $.editor.toolbar.apply)}
          </button>
        </div>
      </form>
    </Popover>
  );
}
