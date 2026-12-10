from collections import defaultdict
from os import walk
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
from urllib.parse import quote

import yaml
from markdown.extensions.toc import slugify_unicode

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / ".wiki-docs"
PROJECT_DIRS = {"scripts", "site", "web-assets", "discussion-worker", "_private"}
ATTACHMENTS = {".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".pdf"}
WIKI_LINK = re.compile(r"(?<!\\)(!?)\[\[([^\]\n]+)\]\]")
CODE = re.compile(
    r"(^[ \t]*(`{3,}|~{3,})[^\n]*\n.*?^[ \t]*\2[ \t]*(?:\n|$)|(`+)[^\n]*?\3)",
    re.MULTILINE | re.DOTALL,
)
HOME = Path("总览.md")
DISCUSSION_DIR = ROOT / "设计讨论"
DISCUSSION_BACKUPS = DISCUSSION_DIR / "_wiki-sync"
DISCUSSION_MARKER = re.compile(rb"<!-- npu-wiki-discussion:[0-9a-f-]{36} -->\r?\n")
FRONT_MATTER = re.compile(r"\A---[ \t]*\n(.*?)^(?:---|\.\.\.)[ \t]*(?:\n|$)", re.MULTILINE | re.DOTALL)


def is_private(source, content):
    front_matter = FRONT_MATTER.match(content)
    if not front_matter:
        return False
    try:
        properties = yaml.safe_load(front_matter[1])
    except yaml.YAMLError as error:
        raise ValueError(f"Invalid YAML properties in {source}") from error
    if not isinstance(properties, dict) or "private" not in properties:
        return False
    if not isinstance(properties["private"], bool):
        raise ValueError(f"The private property in {source} must be true or false")
    return properties["private"]


def is_synced_discussion(path):
    if path.parent != DISCUSSION_DIR or path.suffix.lower() != ".md":
        return False
    with path.open("rb") as source:
        return DISCUSSION_MARKER.fullmatch(source.readline(100)) is not None


def wiki_files():
    for directory, folders, names in walk(ROOT):
        parent = Path(directory)
        folders[:] = [
            name for name in folders
            if not name.startswith(".")
            and not (parent == ROOT and name in PROJECT_DIRS)
            and parent / name != DISCUSSION_BACKUPS
            and not (parent / name).is_symlink()
        ]
        for name in names:
            path = parent / name
            if name.startswith(".") or (parent == ROOT and name in {"README.md", "AGENTS.md"}) or path.is_symlink():
                continue
            if path.suffix.lower() in ATTACHMENTS | {".md"} and not is_synced_discussion(path):
                yield path.relative_to(ROOT)


def on_config(config):
    export()

    def navigation(directory):
        pages = []
        sections = []
        for path in sorted(directory.iterdir(), key=lambda path: path.name.casefold()):
            if path.is_dir():
                children = navigation(path)
                if children:
                    sections.append({path.name: children})
            elif path.suffix.lower() == ".md":
                relative = path.relative_to(DOCS)
                if relative == Path("设计讨论/共编目录.md"):
                    continue
                if relative == Path("index.md"):
                    pages.insert(0, {HOME.stem: relative.as_posix()})
                else:
                    pages.append({path.stem: relative.as_posix()})
        return pages + sections

    config.nav = navigation(DOCS)
    discussion_sources = (
        DISCUSSION_DIR / path.name
        for path in sorted((DOCS / DISCUSSION_DIR.name).glob("*.md"))
        if path.name not in {"index.md", "共编目录.md"}
    )
    config.extra["discussion_files"] = [
        {
            "title": path.stem,
            "url": quote(path.stem) + "/",
            "source_url": config.repo_url.rstrip("/") + "/blob/main/" + quote(path.relative_to(ROOT).as_posix()),
            "updated_at": subprocess.run(
                ["git", "log", "-1", "--format=%cI", "--", path.relative_to(ROOT).as_posix()],
                cwd=ROOT, capture_output=True, text=True, check=False,
            ).stdout.strip(),
        }
        for path in discussion_sources
    ]
    return config


def export():
    files = []
    markdown = {}
    for path in sorted(wiki_files()):
        if path.suffix.lower() == ".md":
            content = (ROOT / path).read_text(encoding="utf-8-sig")
            if is_private(path, content):
                continue
            markdown[path] = content
        files.append(path)
    by_name = defaultdict(list)
    for path in files:
        key = path.stem if path.suffix.lower() == ".md" else path.name
        by_name[key.casefold()].append(path)

    unresolved = set()
    if DOCS.exists():
        shutil.rmtree(DOCS)
    DOCS.mkdir()
    for asset, folder in (
        ("sidebar-icons.css", "stylesheets"),
        ("sidebar-icons.js", "javascripts"),
        ("discussions.js", "javascripts"),
    ):
        asset_dir = DOCS / folder
        asset_dir.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / "web-assets" / asset, asset_dir / asset)
    for source in files:
        destination = Path("index.md") if source == HOME else source
        output = DOCS / destination
        output.parent.mkdir(parents=True, exist_ok=True)
        if source.suffix.lower() != ".md":
            shutil.copyfile(ROOT / source, output)
            continue

        def convert(match):
            embed, body = match.groups()
            target, _, alias = body.partition("|")
            name, _, heading = target.partition("#")
            name = name.strip()
            label = alias or heading or name.rsplit("/", 1)[-1]
            if name:
                key = name.removesuffix(".md")
                candidates = by_name[key.rsplit("/", 1)[-1].casefold()]
                if "/" in key:
                    candidates = [
                        path for path in candidates
                        if ("/" + path.as_posix().removesuffix(".md")).casefold()
                        .endswith("/" + key.casefold())
                    ]
                candidates = sorted(
                    (len(Path(posixpath.relpath(path.as_posix(), source.parent.as_posix())).parts), path)
                    for path in candidates
                )
                if not candidates or (len(candidates) > 1 and candidates[0][0] == candidates[1][0]):
                    unresolved.add((source.as_posix(), target))
                    return label
                linked = candidates[0][1]
                linked = Path("index.md") if linked == HOME else linked
                url = quote(posixpath.relpath(linked.as_posix(), destination.parent.as_posix()))
            else:
                linked = destination
                url = ""
            if heading:
                url += "#" + slugify_unicode(heading, "-")
            if embed and linked.suffix.lower() in ATTACHMENTS - {".pdf"}:
                width = alias.split("x", 1)[0]
                if width.isdecimal():
                    return f'![{linked.stem}]({url}){{ width="{width}" }}'
                return f"![{label}]({url})"
            label = label.replace("[", "\\[").replace("]", "\\]")
            return f"[{label}]({url})"

        raw = markdown[source]
        chunks = []
        start = 0
        for code in CODE.finditer(raw):
            chunks.append(WIKI_LINK.sub(convert, raw[start:code.start()]))
            chunks.append(code.group())
            start = code.end()
        chunks.append(WIKI_LINK.sub(convert, raw[start:]))
        content = "".join(chunks)
        if source == HOME:
            front_matter = FRONT_MATTER.match(content)
            start = front_matter.end() if front_matter else 0
            content = content[:start] + "\n# 总览\n\n" + content[start:]
        output.write_text(content, encoding="utf-8")

    for source, target in sorted(unresolved):
        print(f"Unresolved Obsidian link in {source}: {target}")
    print(f"Exported {len(files)} files. Unresolved links: {len(unresolved)}")


if __name__ == "__main__":
    export()
