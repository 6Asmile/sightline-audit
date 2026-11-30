"""Extract declaration text from OOXML. Never execute workbook formulas or fetch external data."""
from datetime import datetime, timedelta
import io
import json
import re
from posixpath import normpath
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
        workbook = xml("xl/workbook.xml") if "xl/workbook.xml" in z.namelist() else ET.Element("workbook")
        properties = workbook.find("{*}workbookPr")
        date_1904 = properties is not None and properties.get("date1904") in ("1", "true")
        date_formats = set(range(14, 23)) | set(range(27, 37)) | {45, 46, 47, 50, 57}
        formats = []
        if "xl/styles.xml" in z.namelist():
            styles = xml("xl/styles.xml")
            for item in styles.iterfind(".//{*}numFmt"):
                code = re.sub(r'"[^"]*"|\\.|\\[[^\\]]*\\]', "", item.get("formatCode", "").lower())
                if re.search(r"[yd]", code) or re.search(r"[hs]", code) and "m" in code:
                    date_formats.add(int(item.get("numFmtId")))
            parent = styles.find("{*}cellXfs")
            formats = [int(x.get("numFmtId", "0")) for x in parent] if parent is not None else []

        relationships = {}
        if "xl/_rels/workbook.xml.rels" in z.namelist():
            relationships = {
                item.get("Id"): normpath("xl/" + item.get("Target", "")) if not item.get("Target", "").startswith("/") else item.get("Target")[1:]
                for item in xml("xl/_rels/workbook.xml.rels") if not item.get("TargetMode")
            }
        sheets = []
        for sheet in workbook.iterfind(".//{*}sheet"):
            rel_id = next((v for k, v in sheet.attrib.items() if k.endswith("}id")), None)
            path = relationships.get(rel_id)
            if path in z.namelist() and path.startswith("xl/worksheets/"):
                sheets.append((path, sheet.get("name", path)))
        if not sheets:
            sheets = [(path, path) for path in sorted(z.namelist()) if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", path)]

        lines = []
        for sheet, name in sheets:
            lines.append(name)
            for row in xml(sheet).iterfind(".//{*}row"):
                cells = []
                for c in row.iterfind("{*}c"):
                    value = c.findtext("{*}v", "")
                    if c.get("t") == "s":
                        value = shared[int(value)]
                    elif c.get("t") == "inlineStr":
                        value = "".join(t.text or "" for t in c.iterfind(".//{*}t"))
                    elif value and c.get("t") in (None, "n"):
                        index = int(c.get("s", "0"))
                        if 0 <= index < len(formats) and formats[index] in date_formats:
                            try:
                                serial = float(value)
                                if not date_1904 and int(serial) == 60:
                                    value = "1900-02-29"
                                elif formats[index] in {18, 19, 20, 21, 45, 46, 47}:
                                    value = (datetime(1900, 1, 1) + timedelta(days=serial % 1)).time().isoformat(timespec="seconds")
                                else:
                                    epoch = datetime(1904, 1, 1) if date_1904 else datetime(1899, 12, 30 if serial >= 60 else 31)
                                    point = epoch + timedelta(days=serial)
                                    value = point.isoformat(sep=" ", timespec="seconds") if serial % 1 else point.date().isoformat()
                            except (ValueError, OverflowError):
                                pass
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
