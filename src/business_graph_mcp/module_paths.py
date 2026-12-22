"""平鋪舊頁與入口／功能模組共用的路徑規則。"""
from __future__ import annotations

import re
import stat
from pathlib import Path

from business_graph_mcp.errors import GraphError

_SEGMENT = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_DEVICE = re.compile(r"con|prn|aux|nul|(?:com|lpt)[1-9]")


def _valid_module(module: str) -> bool:
    """限制為兩段可跨平台使用的模組名稱。"""
    parts = module.split("/")
    return len(parts) == 2 and all(
        _SEGMENT.fullmatch(part) and not _DEVICE.fullmatch(part) for part in parts
    )


def validate_module(module: str) -> None:
    """拒絕不符合入口／功能格式的模組參數。"""
    if not _valid_module(module):
        raise GraphError("module 需為入口/功能，例如 shop/cart，限小寫英數與段內連字號。")


def _checked_mode(path: Path) -> int:
    """不跟隨符號連結或 Windows 重新解析點，避免讀寫越出節點目錄。"""
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise GraphError("nodes 內不可使用符號連結或重新解析點。")
    return info.st_mode


def scan_nodes(root: Path) -> tuple[dict[str, Path], list[str]]:
    """依全域 slug 列出有效頁面與忽略清單，發現重名時中止同步。"""
    pages: dict[str, Path] = {}
    ignored: list[str] = []
    seen: set[str] = set()
    try:
        _checked_mode(root)
    except FileNotFoundError:
        return pages, ignored

    pending = [root]
    while pending:
        for path in sorted(pending.pop().iterdir()):
            mode = _checked_mode(path)
            if stat.S_ISDIR(mode):
                pending.append(path)
                continue
            if not stat.S_ISREG(mode) or not path.match("*.md"):
                continue
            relative = path.relative_to(root)
            if path.parent != root and not _valid_module(relative.parent.as_posix()):
                ignored.append(relative.as_posix())
                continue
            key = path.stem.casefold()
            if key in seen:
                raise GraphError(f"節點檔名重複：{path.stem}。請先統一全域唯一的檔名。")
            seen.add(key)
            pages[path.stem] = path
    return pages, ignored


def write_path(root: Path, slug: str, module: str | None) -> Path:
    """沿用既有節點所在目錄；只有新頁能指定新的歸屬。"""
    if module is not None:
        validate_module(module)
    pages, _ = scan_nodes(root)
    directory = root
    if module is not None:
        for part in module.split("/"):
            # Windows 可開啟大小寫不同的路徑，但掃描只接受實際小寫的目錄。
            if directory.is_dir() and any(
                p.name.casefold() == part and p.name != part for p in directory.iterdir()
            ):
                raise GraphError("模組與既存目錄大小寫不一致，請先統一目錄名稱。")
            directory /= part
    if slug in pages:
        if module is not None and pages[slug].parent != directory:
            raise GraphError("既有節點無法透過寫入變更模組。")
        return pages[slug]
    if any(name.casefold() == slug.casefold() for name in pages):
        raise GraphError("節點檔名大小寫與既有頁面衝突。")
    if module is None and any(path.parent != root for path in pages.values()):
        raise GraphError("知識庫已採用模組目錄，新增節點必須指定 module。")
    return directory / f"{slug}.md"
