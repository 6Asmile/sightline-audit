"""Extract declaration text from OOXML. Never execute workbook formulas or fetch external data."""
import io
import json
import re
import struct
import sys
import zipfile
import xml.etree.ElementTree as ET


def read_office(raw, kind):
    end = raw.rfind(b"PK\x05\x06", max(0, len(raw) - 65557))
    if end < 0 or len(raw) < end + 22 or struct.unpack_from("<I", raw, end + 12)[0] > 256 * 1024:
        raise ValueError("Office 文档目录无效或过大。")
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        if len(z.infolist()) > 512 or sum(i.file_size for i in z.infolist()) > 16 * 1024 * 1024:
            raise ValueError("Office 文档解压后超过限制，请按章节或工作表拆分。")

        def xml(name):
            data = z.read(name)
            if len(data) > 6 * 1024 * 1024 or b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
                raise ValueError("文档 XML 不支持或内容过多。")
            return ET.fromstring(data)

        if kind == "docx":
            return "\n".join("".join(t.text or "" for t in p.iterfind(".//{*}t")) for p in xml("word/document.xml").iterfind(".//{*}p"))
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            shared = ["".join(t.text or "" for t in cell.iterfind(".//{*}t")) for cell in xml("xl/sharedStrings.xml")]
        lines = []
        for sheet in sorted(n for n in z.namelist() if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n)):
            lines.append(sheet)
            for row in xml(sheet).iterfind(".//{*}row"):
                cells = []
                for c in row.iterfind("{*}c"):
                    value = c.findtext("{*}v", "")
                    if c.get("t") == "s":
                        value = shared[int(value)]
                    elif c.get("t") == "inlineStr":
                        value = "".join(t.text or "" for t in c.iterfind(".//{*}t"))
                    if value:
                        cells.append(c.get("r", "") + "=" + value)
                if cells:
                    lines.append("\t".join(cells))
        return "\n".join(lines)


if __name__ == "__main__":
    try:
        text = read_office(sys.stdin.buffer.read(8 * 1024 * 1024 + 1), sys.argv[1])
        start = int(sys.argv[2])
        print(json.dumps({"text": text[start:start+6000], "next_offset": start+6000 if len(text) > start+6000 else None}))
    except Exception:
        print(json.dumps({"error": "无法读取 Office 正文，请检查文档是否损坏、加密或过大，也可导出 PDF。"}))
