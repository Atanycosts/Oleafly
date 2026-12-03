"""Private fonts that can participate in a DOCX's authored layout."""

from io import BytesIO
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

from research_file_workbench.docx.models import DocxReadError
from research_file_workbench.docx.parsing.markup_compatibility import parse_docx_xml
from research_file_workbench.docx.parsing.package import package_part_names, read_relationships
from research_file_workbench.docx.xml_support import (
    DRAWING_MAIN_NAMESPACE,
    MATH_NAMESPACE,
    WORD_NAMESPACE,
    first_child,
    iter_selected,
    region_for_part,
    selected_children,
    string_attribute,
)

_MAIN = "word/document.xml"
_WORD = f"{{{WORD_NAMESPACE}}}"
_DRAW = f"{{{DRAWING_MAIN_NAMESPACE}}}"
_MATH = f"{{{MATH_NAMESPACE}}}"
_STORY_TYPES = {"header", "footer", "footnotes", "endnotes"}
_FORMAT_TYPES = {"styles", "numbering", "theme", "settings"}
_STYLE_REFERENCES = {f"{_WORD}{name}" for name in ("pStyle", "rStyle", "tblStyle", "numStyleLink")}
_FONT_SLOTS = ("ascii", "hAnsi", "eastAsia", "cs")
_THEME_SLOTS = ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme")


def authored_font_families(content: bytes) -> frozenset[str]:
    """Include active stories, used style chains, defaults and referenced numbering/theme fonts."""
    try:
        with ZipFile(BytesIO(content)) as archive:
            names = package_part_names(archive)
            roots = {
                name: parse_docx_xml(archive.read(name)) for name in names if name.endswith(".rels")
            }
            relations, _ = read_relationships(names, roots)
            connected = {
                relation.resolved_target: relation.relationship_type.rsplit("/", 1)[-1]
                for relation in relations
                if relation.source_part == _MAIN and relation.resolved_target is not None
            }
            # Conventional Word story names are also accepted by the owning reader.
            parts = {
                name: parse_docx_xml(archive.read(name))
                for name in names
                if region_for_part(name) is not None
                or connected.get(name) in _STORY_TYPES | _FORMAT_TYPES
                or name in {"word/styles.xml", "word/numbering.xml", "word/settings.xml"}
                or (name.startswith("word/theme/") and name.endswith(".xml"))
            }
    except (BadZipFile, ElementTree.ParseError, RuntimeError) as exc:
        raise DocxReadError(f"Cannot determine the authored DOCX fonts: {exc}") from exc

    if _MAIN not in parts or parts[_MAIN].tag != f"{_WORD}document":
        raise DocxReadError("Render font selection requires a DOCX working copy.")
    stories = [
        root
        for name, root in parts.items()
        if region_for_part(name) is not None or connected.get(name) in _STORY_TYPES
    ]
    styles = next((root for root in parts.values() if root.tag == f"{_WORD}styles"), None)
    numbering = next((root for root in parts.values() if root.tag == f"{_WORD}numbering"), None)
    theme = next((root for root in parts.values() if root.tag == f"{_DRAW}theme"), None)
    settings = next((root for root in parts.values() if root.tag == f"{_WORD}settings"), None)
    selected = list(stories)
    style_by_id = (
        {
            style_id: style
            for style in selected_children(styles)
            if style.tag == f"{_WORD}style"
            if (style_id := string_attribute(style, WORD_NAMESPACE, "styleId"))
        }
        if styles is not None
        else {}
    )
    defaults = first_child(styles, "docDefaults")
    if defaults is not None:
        selected.append(defaults)
    pending_styles = {
        style_id
        for style_id, style in style_by_id.items()
        if string_attribute(style, WORD_NAMESPACE, "default") in {"1", "on", "true"}
    }
    pending_numbers: set[str] = set()
    seen_styles: set[str] = set()
    seen_numbers: set[str] = set()
    numbers, abstract_numbers = _numbering_by_id(numbering)
    families: set[str] = set()
    theme_slots: set[str] = set()
    contains_equation = False
    while selected or pending_styles or pending_numbers:
        while selected:
            for element in iter_selected(selected.pop()):
                if element.tag == f"{_WORD}rFonts":
                    families.update(
                        value
                        for slot in _FONT_SLOTS
                        if (value := string_attribute(element, WORD_NAMESPACE, slot))
                    )
                    theme_slots.update(
                        value
                        for slot in _THEME_SLOTS
                        if (value := string_attribute(element, WORD_NAMESPACE, slot))
                    )
                elif element.tag in {f"{_WORD}sym", f"{_WORD}font"}:
                    if value := string_attribute(element, WORD_NAMESPACE, "font"):
                        families.add(value)
                elif element.tag in {f"{_DRAW}latin", f"{_DRAW}ea", f"{_DRAW}cs"}:
                    if typeface := element.get("typeface"):
                        if typeface.startswith(("+mj-", "+mn-")):
                            theme_slots.add("major" if typeface.startswith("+mj-") else "minor")
                        else:
                            families.add(typeface)
                elif element.tag in _STYLE_REFERENCES:
                    if style_id := string_attribute(element, WORD_NAMESPACE, "val"):
                        pending_styles.add(style_id)
                elif element.tag == f"{_WORD}numId":
                    if num_id := string_attribute(element, WORD_NAMESPACE, "val"):
                        pending_numbers.add(num_id)
                elif element.tag in {f"{_MATH}oMath", f"{_MATH}oMathPara"}:
                    contains_equation = True

        for style_id in pending_styles - seen_styles:
            style = style_by_id.get(style_id)
            if style is None:
                continue
            selected.append(style)
        seen_styles.update(pending_styles)
        pending_styles.clear()
        for number_id in pending_numbers - seen_numbers:
            number = numbers.get(number_id)
            if number is None:
                continue
            selected.append(number)
            abstract_id = string_attribute(
                first_child(number, "abstractNumId"), WORD_NAMESPACE, "val"
            )
            if abstract_id is not None and abstract_id in abstract_numbers:
                selected.append(abstract_numbers[abstract_id])
        seen_numbers.update(pending_numbers)
        pending_numbers.clear()
        for style in selected:
            if style.tag == f"{_WORD}style" and (
                base := string_attribute(first_child(style, "basedOn"), WORD_NAMESPACE, "val")
            ):
                pending_styles.add(base)

    font_scheme = first_child(first_child(theme, "themeElements"), "fontScheme")
    for role in ("major", "minor"):
        if any(slot.casefold().startswith(role) for slot in theme_slots):
            group = first_child(font_scheme, f"{role}Font")
            if group is not None:
                families.update(value for child in group if (value := child.get("typeface")))
    if contains_equation:
        math_font = first_child(first_child(settings, "mathPr"), "mathFont")
        if family := string_attribute(math_font, MATH_NAMESPACE, "val"):
            families.add(family)
    return frozenset(family.strip().casefold() for family in families if family.strip())


def _numbering_by_id(
    root: ElementTree.Element | None,
) -> tuple[dict[str, ElementTree.Element], dict[str, ElementTree.Element]]:
    numbers: dict[str, ElementTree.Element] = {}
    definitions: dict[str, ElementTree.Element] = {}
    if root is not None:
        for element in selected_children(root):
            if element.tag == f"{_WORD}num":
                if number_id := string_attribute(element, WORD_NAMESPACE, "numId"):
                    numbers[number_id] = element
            elif element.tag == f"{_WORD}abstractNum" and (
                definition_id := string_attribute(element, WORD_NAMESPACE, "abstractNumId")
            ):
                definitions[definition_id] = element
    return numbers, definitions
