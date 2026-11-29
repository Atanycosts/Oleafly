import type { ReactNode } from "react";
import {
  ArrowRightToLine, Asterisk, Bold, BookmarkPlus, Braces, ChevronDown, Code, Divide, Hash,
  Highlighter, Image as ImageIcon, Images, Italic, Link, List, PenTool, Pencil, Quote, Rows3,
  SearchCode, Sigma, SquareCode, SquareSigma, Strikethrough, Subscript, Superscript, Table, Tag,
  Type, Underline, type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { AuthoringToolbarDivider, AuthoringToolbarIconButton } from "./AuthoringToolbar";
import { MarkdownTargetPicker } from "./MarkdownTargetPicker";
import { ProjectCitationPicker } from "./ProjectCitationPicker";
import { SymbolPicker } from "./SymbolPicker";
import { TableSizePicker } from "./TableSizePicker";
import { TypstLabelPicker } from "./TypstLabelPicker";
import { getEditorView } from "./cm/controller";
import * as latex from "./latex-commands";
import * as markdown from "./markdown-commands";
import * as typst from "./typst-commands";
import { MenuRow } from "@/components/ui/menu-row";
import { Popover, PopoverItem } from "@/components/ui/popover";
import { DIVIDER_WIDTH, DROPDOWN_TRIGGER_WIDTH, ICON_BUTTON_WIDTH, type ToolbarControl } from "@/components/ui/toolbar-overflow";
import { openDiagramComposer } from "@/features/open-tool";
import type { SourceLanguage } from "@/lib/document-engine";
import { findReferences, goToDefinition, showLookupResult, startRename } from "@/lib/index/nav";
import { shortcut } from "@/lib/utils";

type Placement = "bar" | "menu";
type ToolbarTranslate = ReturnType<typeof useTranslation<["editor"]>>["t"];

export function actionControl(
  id: string,
  Icon: LucideIcon,
  label: string,
  onClick: () => void,
  tooltip = label,
  testId?: string,
): ToolbarControl {
  return {
    id,
    width: ICON_BUTTON_WIDTH,
    render: () => <AuthoringToolbarIconButton label={tooltip} onClick={onClick} data-testid={testId}><Icon aria-hidden /></AuthoringToolbarIconButton>,
    renderMenu: () => <MenuRow icon={<Icon className="size-4" aria-hidden />} label={label} onClick={onClick} />,
  };
}

function picker(id: string, render: (placement: Placement) => ReactNode, width = ICON_BUTTON_WIDTH): ToolbarControl {
  return { id, width, render: () => render("bar"), renderMenu: () => render("menu") };
}

function separator(id: string): ToolbarControl {
  return { id: `divider-${id}`, width: DIVIDER_WIDTH, render: () => <AuthoringToolbarDivider />, renderMenu: () => null };
}

function group(id: string, Icon: LucideIcon, label: string, name: string, children: ReactNode) {
  return picker(id, (placement) => (
    <Popover
      ariaLabel={label}
      className="w-fit min-w-0 max-w-64"
      triggerClassName={placement === "bar" ? "h-7 gap-0.5 px-1.5" : "w-full justify-start gap-2 px-2 font-normal"}
      trigger={<>
        <Icon className="size-4" aria-hidden />
        {placement === "menu" && <span className="flex-1 text-left">{name}</span>}
        <ChevronDown className="size-3" aria-hidden />
      </>}
    >
      {children}
    </Popover>
  ), DROPDOWN_TRIGGER_WIDTH);
}

function headings<Level extends { hLabel: string; className: string; label: () => string }>(
  t: ToolbarTranslate,
  levels: readonly Level[],
  insert: (level: Level) => void,
) {
  return group("heading", Type, t(($) => $.editor.toolbar.headingLevel), t(($) => $.editor.toolbar.heading),
    levels.map((level) => (
      <PopoverItem key={level.hLabel} onClick={() => insert(level)}>
        <span className="w-6 shrink-0 text-[0.625rem] font-medium text-muted-foreground">{level.hLabel}</span>
        <span className={level.className}>{level.label()}</span>
      </PopoverItem>
    )),
  );
}

interface SourceToolbarOptions {
  profile: SourceLanguage;
  markdownVisual: boolean;
  diagram: boolean;
  citations: boolean;
  navigation: readonly ("definition" | "references" | "rename")[];
  transcription: ToolbarControl | null;
}

export function sourceToolbarControls(t: ToolbarTranslate, options: SourceToolbarOptions): ToolbarControl[] {
  const { profile, markdownVisual, diagram, citations, navigation, transcription } = options;
  const isLatex = profile === "latex";
  const isTypst = profile === "typst";
  const isMarkdown = profile === "markdown";
  const bullet = isLatex ? latex.insertItemize : isTypst ? typst.insertTypstBulletList : markdown.insertMarkdownBulletList;
  const ordered = isLatex ? latex.insertEnumerate : isTypst ? typst.insertTypstNumberedList : markdown.insertMarkdownOrderedList;
  const listLabel = isLatex ? t(($) => $.editor.toolbar.insertList) : t(($) => $.editor.toolbar.listType);
  const table = isTypst ? typst.insertTypstTable : latex.insertTable;

  const controls = [
    isLatex ? headings(t, latex.HEADING_LEVELS, latex.insertHeading)
      : isTypst ? headings(t, typst.TYPST_HEADING_LEVELS, typst.insertTypstHeading)
        : headings(t, markdown.MARKDOWN_HEADING_LEVELS, markdown.insertMarkdownHeading),
    actionControl("bold", Bold, t(($) => $.editor.toolbar.bold),
      isLatex ? latex.insertBold : isTypst ? typst.insertTypstBold : markdown.insertMarkdownBold,
      t(($) => $.editor.toolbar.boldWithShortcut, { shortcut: shortcut("⌘B") })),
    actionControl("italic", Italic, t(($) => $.editor.toolbar.italic),
      isLatex ? latex.insertItalic : isTypst ? typst.insertTypstItalic : markdown.insertMarkdownItalic,
      t(($) => $.editor.toolbar.italicWithShortcut, { shortcut: shortcut("⌘I") })),
  ];

  if (!markdownVisual) controls.push(actionControl("underline", Underline, t(($) => $.editor.toolbar.underline),
    isLatex ? latex.insertUnderline : isTypst ? typst.insertTypstUnderline : markdown.insertMarkdownUnderline));
  if (!isLatex) controls.push(actionControl("strikethrough", Strikethrough, t(($) => $.editor.toolbar.strikethrough),
    isTypst ? typst.insertTypstStrikethrough : markdown.insertMarkdownStrikethrough));
  if (isMarkdown && !markdownVisual) controls.push(
    actionControl("highlight", Highlighter, t(($) => $.editor.toolbar.highlight), markdown.insertMarkdownHighlight),
    actionControl("superscript", Superscript, t(($) => $.editor.toolbar.superscript), markdown.insertMarkdownSuperscript),
    actionControl("subscript", Subscript, t(($) => $.editor.toolbar.subscript), markdown.insertMarkdownSubscript),
  );

  controls.push(
    actionControl("inline-code", Code, t(($) => $.editor.toolbar.inlineCode),
      isLatex ? latex.insertCode : isTypst ? typst.insertTypstRawInline : markdown.insertMarkdownCode),
    separator("structure"),
    group("list", List, listLabel, t(($) => $.editor.toolbar.list), <>
      <PopoverItem onClick={bullet}>{t(($) => $.editor.toolbar.bulletedList)}</PopoverItem>
      <PopoverItem onClick={ordered}>{t(($) => $.editor.toolbar.numberedList)}</PopoverItem>
      {isMarkdown && <PopoverItem onClick={markdown.insertMarkdownTaskList}>{t(($) => $.editor.toolbar.taskList)}</PopoverItem>}
    </>),
    actionControl("quote", Quote, t(($) => $.editor.toolbar.insertBlockquote),
      isLatex ? latex.insertBlockquote : isTypst ? typst.insertTypstQuote : markdown.insertMarkdownBlockquote),
    separator("insert"),
    markdownVisual ? picker("link", (placement) => <MarkdownTargetPicker kind="link" menuRow={placement === "menu"} />)
      : actionControl("link", Link, t(($) => $.editor.toolbar.insertLink),
        isLatex ? latex.insertLink : isTypst ? typst.insertTypstLink : () => markdown.insertMarkdownLink()),
  );

  if (citations) controls.push(picker("cite", (placement) => <ProjectCitationPicker variant={placement} />));
  if (isLatex) controls.push(actionControl("reference", Tag, t(($) => $.editor.toolbar.insertCrossReference), latex.insertRef));
  if (isTypst) controls.push(
    picker("reference", (placement) => <TypstLabelPicker variant={placement} />),
    actionControl("add-label", BookmarkPlus, t(($) => $.editor.toolbar.addLabel), () => void typst.addTypstLabel()),
  );
  if (!isMarkdown) controls.push(actionControl("footnote", Asterisk, t(($) => $.editor.toolbar.insertFootnote),
    isLatex ? latex.insertFootnote : typst.insertTypstFootnote));

  controls.push(
    isMarkdown
      ? markdownVisual ? picker("image", (placement) => <MarkdownTargetPicker kind="image" menuRow={placement === "menu"} />)
        : actionControl("image", ImageIcon, t(($) => $.editor.toolbar.insertImage), () => markdown.insertMarkdownImage())
      : actionControl("figure", ImageIcon, t(($) => $.editor.toolbar.insertFigure),
        isLatex ? latex.insertFigure : () => void typst.insertTypstFigure()),
    isMarkdown
      ? actionControl("table", Table, t(($) => $.editor.toolbar.insertTable), () => markdown.insertMarkdownTable(2, 3))
      : picker("table", (placement) => <TableSizePicker menuRow={placement === "menu"} onPick={(rows, cols) => void table(rows, cols)} />),
  );
  if (isTypst) controls.push(actionControl("image", Images, t(($) => $.editor.toolbar.insertImage), typst.insertTypstImage));
  if (diagram) controls.push(actionControl("diagram", PenTool, t(($) => $.editor.toolbar.drawDiagram),
    () => void openDiagramComposer(isLatex ? "tikz" : isTypst ? "typst" : "mermaid")));
  if (transcription) controls.push(transcription);

  if (!isMarkdown) {
    controls.push(separator("math"));
    if (isLatex) controls.push(
      actionControl("equation", Sigma, t(($) => $.editor.toolbar.equationEnvironment), latex.insertEquation, t(($) => $.editor.toolbar.insertEquationEnvironment)),
      actionControl("align", Rows3, t(($) => $.editor.toolbar.alignEnvironment), latex.insertAlign, t(($) => $.editor.toolbar.insertAlignEnvironment)),
    );
    else controls.push(
      actionControl("math", Sigma, t(($) => $.editor.toolbar.math), typst.insertTypstMath),
      actionControl("display-math", SquareSigma, t(($) => $.editor.toolbar.displayMath), typst.insertTypstDisplayMath),
      actionControl("numbered-equation", Hash, t(($) => $.editor.toolbar.numberedEquation), () => void typst.insertTypstNumberedEquation()),
      actionControl("aligned-equations", Rows3, t(($) => $.editor.toolbar.alignedEquations), typst.insertTypstAlignedMath),
    );
    controls.push(
      actionControl("fraction", Divide, t(($) => $.editor.toolbar.fraction), isLatex ? latex.insertFraction : typst.insertTypstFraction, t(($) => $.editor.toolbar.insertFraction)),
      picker("symbols", (placement) => <SymbolPicker language={isLatex ? "latex" : "typst"} menuRow={placement === "menu"} />),
    );
  }
  if (isTypst) controls.push(actionControl("code-block", SquareCode, t(($) => $.editor.toolbar.codeBlock), typst.insertTypstCodeBlock));
  if (navigation.length > 0) controls.push(codeIntelligence(t, navigation));
  return controls;
}

export function codeIntelligence(t: ToolbarTranslate, accessible: SourceToolbarOptions["navigation"]) {
  const actions = {
    definition: { icon: ArrowRightToLine, label: t(($) => $.editor.toolbar.goToDefinition), key: "F12", run: goToDefinition },
    references: { icon: SearchCode, label: t(($) => $.editor.toolbar.findReferences), key: "⇧F12", run: findReferences },
    rename: { icon: Pencil, label: t(($) => $.editor.toolbar.renameSymbol), key: "F2", run: startRename },
  };
  return group("code-intelligence", Braces, t(($) => $.editor.toolbar.codeIntelligence), t(($) => $.editor.toolbar.code),
    accessible.map((name) => {
      const { icon: Icon, label, key, run } = actions[name];
      return (
        <PopoverItem key={name} onClick={() => {
          const view = getEditorView();
          if (view && !run(view)) showLookupResult(name === "rename"
            ? t(($) => $.editor.contextMenu.noRenamableSymbol)
            : t(($) => $.editor.contextMenu.noIndexedSymbol));
        }}>
          <Icon className="size-4" aria-hidden /> {label}
          <span className="ml-auto text-[0.625rem] text-muted-foreground">{shortcut(key)}</span>
        </PopoverItem>
      );
    }),
  );
}
