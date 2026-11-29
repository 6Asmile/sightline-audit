"""Read bounded archive members to stdout. Member names are never filesystem paths."""
import base64
import bz2
import gzip
import io
import json
import lzma
import stat
import sys
import tarfile
import zipfile
from pathlib import Path, PurePosixPath
import struct

MB = 1024 * 1024
MEMBER_LIMIT = 8 * MB
TOTAL_LIMIT = 32 * MB
MAX_ENTRIES = 128


def bounded(stream, limit):
    data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("解包大小超限，请拆分材料包。")
    return data


def unpack(name, raw, validation=False):
    member_limit, total_limit = (12 * MB, 44 * MB) if validation else (MEMBER_LIMIT, TOTAL_LIMIT)
    max_entries, max_members = (2000, 2000) if validation else (MAX_ENTRIES, 24)
    source = io.BytesIO(raw)
    members = []
    skipped = []
    total = 0

    def take(path, size, read):
        nonlocal total
        path = path.replace("\\", "/")
        parts = PurePosixPath(path).parts
        if not parts or path.startswith("/") or ".." in parts or ":" in path or any(ord(c) < 32 for c in path) or len(path) > 240:
            raise ValueError("压缩包内含无效路径。")
        if PurePosixPath(path).suffix.lower() not in {".png", ".webp", ".bmp", ".jpg", ".jpeg", ".pdf", ".txt", ".md", ".csv", ".tsv", ".json", ".jsonl", ".xml", ".yaml", ".yml", ".docx", ".xlsx"}:
            skipped.append(path)
            return
        if size < 0 or size > member_limit or total + size > total_limit or len(members) >= max_members:
            raise ValueError(f"每包最多 {max_members} 份可用材料，单份 {member_limit // MB} MiB，展开合计 {total_limit // MB} MiB。")
        with read() as stream:
            data = bounded(stream, min(member_limit, total_limit - total))
        if len(data) != size:
            raise ValueError("压缩包内文件长度异常。")
        total += size
        members.append({"name": path, "data": base64.b64encode(data).decode("ascii")})

    if name.endswith((".7z", ".rar")):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from chat_libarchive import read_members
        read_members(raw, name.rsplit(".", 1)[-1], take, MAX_ENTRIES)
    elif name.endswith(".zip"):
        end = raw.rfind(b"PK\x05\x06", max(0, len(raw) - 65557))
        if end < 0 or end + 22 > len(raw) or struct.unpack_from("<H", raw, end + 10)[0] > max_entries or struct.unpack_from("<I", raw, end + 12)[0] > (1024 if validation else 128) * 1024:
            raise ValueError(f"ZIP 目录无效或超过 {max_entries} 项。")
        with zipfile.ZipFile(source) as z:
            if len(z.infolist()) > max_entries:
                raise ValueError(f"压缩包目录超过 {max_entries} 项。")
            for item in z.infolist():
                if item.flag_bits & 1 or stat.S_ISLNK(item.external_attr >> 16):
                    raise ValueError("请移除链接并解密压缩包后再上传。")
                if not item.is_dir():
                    take(item.filename, item.file_size, lambda: z.open(item))
    else:
        for suffix, opener in [(".gz", gzip.GzipFile), (".tgz", gzip.GzipFile), (".bz2", bz2.BZ2File), (".tbz2", bz2.BZ2File), (".xz", lzma.LZMAFile), (".txz", lzma.LZMAFile)]:
            if name.endswith(suffix):
                if opener is lzma.LZMAFile:
                    decoder = lzma.LZMADecompressor(memlimit=96 * MB)
                    raw = decoder.decompress(raw, max_length=TOTAL_LIMIT + MB + 1)
                    if not decoder.eof or decoder.unused_data or len(raw) > TOTAL_LIMIT + MB:
                        raise ValueError("XZ 包大小、分卷或压缩参数超限。")
                else:
                    with (opener(fileobj=source) if opener is gzip.GzipFile else opener(source)) as f:
                        raw = bounded(f, TOTAL_LIMIT + MB)
                if suffix in (".gz", ".bz2", ".xz") and not name[:-len(suffix)].endswith(".tar"):
                    take(name[:-len(suffix)], len(raw), lambda: io.BytesIO(raw))
                    return members, skipped
                break
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as tar:
            for index, item in enumerate(tar):
                if index >= MAX_ENTRIES or not (item.isdir() or item.isreg()) or item.issparse():
                    raise ValueError("TAR 包含过多条目或不支持的链接、特殊文件。")
                if item.isreg():
                    take(item.name, item.size, lambda: tar.extractfile(item))
    return members, skipped


if __name__ == "__main__":
    try:
        validation = sys.argv[2:] == ['--validation']
        members, skipped = unpack(sys.argv[1], bounded(sys.stdin.buffer, (44 if validation else 16) * MB), validation)
        if not members:
            raise ValueError("包内没有可读取的图片、PDF 或文本材料。")
        print(json.dumps({"members": members, "skipped": skipped}))
    except Exception as error:
        message = str(error) if isinstance(error, ValueError) and any(ord(c) > 127 for c in str(error)) else "压缩包损坏、已加密或格式不匹配。"
        print(json.dumps({"error": message}))
