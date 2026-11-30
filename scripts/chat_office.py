"""Extract declaration text from OOXML. Never execute workbook formulas or fetch external data."""
from datetime import datetime, timedelta
from decimal import Decimal, DecimalException, ROUND_HALF_UP
import io
import json
import re
from posixpath import normpath
import struct
import sys
import zipfile
import xml.etree.ElementTree as ET


# Excel built-ins for date, clock time, duration and combined date/time formats.
DATE_FORMATS = (set(range(14, 18)) | set(range(27, 37)) | {50, 57}) - {32, 33}
TIME_FORMATS = {18, 19, 20, 21, 32, 33, 45, 47}
BUILTIN_NUMERIC = {9: "0%", 10: "0.00%"}


def excel_display(raw, format_id, custom, date_1904):
    if format_id in custom:
        code = custom[format_id].lower()
        # Brackets also enclose color, conditions and locale markers; literals and escapes
        # have no bearing on a cell's type. Only recognize complete date/time patterns.
        section = re.sub(r'"[^"]*"|\\.|_.|\*.', "", code).split(";")[0]
        clean = re.sub(r"\[[^\]]*\]", "", section).strip()
        duration = bool(re.search(r"\[(?:h+|m+|s+)\]", section) and re.fullmatch(r"[hms .:]*", clean))
        is_date = bool(re.fullmatch(r"[ymdhsap/ .:\-]+", clean) and re.search(r"y{2,4}|d{1,4}", clean))
        is_time = bool(re.fullmatch(r"[hmsap/ .:\-]+", clean) and re.search(r"[hs]", clean))
    else:
        clean = BUILTIN_NUMERIC.get(format_id, "")
        duration = format_id == 46
        is_date = format_id in DATE_FORMATS or format_id == 22
        is_time = format_id in TIME_FORMATS or format_id == 22

    try:
        value = Decimal(raw)
        if not value.is_finite():
            return raw
        if duration:
            seconds = int((abs(value) * 86400).to_integral_value(rounding=ROUND_HALF_UP))
            return f"{'-' if value < 0 else ''}{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"
        if is_time and not is_date:
            seconds = int((value % 1 * 86400).to_integral_value(rounding=ROUND_HALF_UP)) % 86400
            return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"
        if is_date:
            if not date_1904 and int(value) == 60:
                return "1900-02-29"
            epoch = datetime(1904, 1, 1) if date_1904 else datetime(1899, 12, 30 if value >= 60 else 31)
            point = epoch + timedelta(days=float(value))
            return point.isoformat(sep=" ", timespec="seconds") if is_time else point.date().isoformat()
        percent = re.fullmatch(r"0(?:\.(0+))?%", clean)
        if percent:
            places = len(percent[1] or "")
            return f"{(value * 100).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP):.{places}f}%"
        if re.fullmatch(r"0{2,32}", clean) and value == value.to_integral_value() and abs(value) < Decimal("1e32"):
            return ("-" if value < 0 else "") + str(abs(int(value))).zfill(len(clean))
    except (DecimalException, ValueError, OverflowError):
        pass
    return raw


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
        custom = {}
        formats = []
        if "xl/styles.xml" in z.namelist():
            styles = xml("xl/styles.xml")
            custom = {int(item.get("numFmtId")): item.get("formatCode", "") for item in styles.iterfind(".//{*}numFmt")}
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
                        if 0 <= index < len(formats):
                            displayed = excel_display(value, formats[index], custom, date_1904)
                            if displayed != value:
                                value = displayed + "（原值：" + value + "）"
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
