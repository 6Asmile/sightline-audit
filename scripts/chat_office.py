"""Extract declaration text from OOXML. Never execute workbook formulas or fetch external data."""
from datetime import datetime, timedelta
from decimal import Decimal, DecimalException, ROUND_HALF_UP
import csv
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


def read_office(raw, kind, catalog=False):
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

        def rows(sheet):
            for row in xml(sheet).iterfind(".//{*}row"):
                cells = []
                for c in row.iterfind("{*}c"):
                    value = c.findtext("{*}v", "")
                    if c.get("t") == "s" and value:
                        value = shared[int(value)]
                    elif c.get("t") == "inlineStr":
                        value = "".join(t.text or "" for t in c.iterfind(".//{*}t"))
                    elif value and c.get("t") in (None, "n"):
                        index = int(c.get("s", "0"))
                        if 0 <= index < len(formats):
                            displayed = excel_display(value, formats[index], custom, date_1904)
                            if displayed != value:
                                value = displayed if catalog else displayed + "（原值：" + value + "）"
                    if value:
                        cells.append((c.get("r", ""), value))
                if cells:
                    yield cells

        if catalog:
            def column(ref):
                return re.sub(r"\d+$", "", ref)

            return catalog_rows((dict((column(ref), value) for ref, value in row)
                                 for row in rows(sheets[0][0]))) if sheets else catalog_rows(())
        for sheet, name in sheets:
            lines.append(name)
            for row in rows(sheet):
                lines.append("\t".join(ref + "=" + value for ref, value in row))
        return "\n".join(lines)


def catalog_rows(source):
    rows = iter(source)
    header = next((row for row in rows if any(value.strip() for value in row.values())), {})
    fields = ("audit_unit_id", "sku", "product_name", "rule_id")
    names = [value.strip().lower() for value in header.values()]
    if not ({"audit_unit_id", "sku"} & set(names)) or any(names.count(field) > 1 for field in fields):
        raise ValueError("清单表头须包含 audit_unit_id 或 sku，识别列不可重名。")
    columns = {value.strip().lower(): column for column, value in header.items()}
    result = []
    for row in rows:
        record = {field: row.get(columns.get(field), "").strip() for field in fields}
        if not any(record.values()):
            continue
        if len(result) >= 500:
            raise ValueError("每次导入 1 至 500 件商品。")
        if not (record["sku"] or record["audit_unit_id"]) or any(len(value) > 240 for value in record.values()):
            raise ValueError("清单第 %d 条缺少商品编号或 SKU，或字段超过 240 字。" % (len(result) + 1))
        result.append(record)
    if not result:
        raise ValueError("清单至少需要一条商品。")
    return result


if __name__ == "__main__":
    kind, mode = sys.argv[1:3]
    raw = sys.stdin.buffer.read(8 * 1024 * 1024 + 1)
    try:
        if mode == "catalog":
            if len(raw) > 8 * 1024 * 1024:
                raise ValueError("请上传 8 MiB 以内的商品清单。")
            if kind == "csv":
                records = catalog_rows((dict(enumerate(row)) for row in csv.reader(io.StringIO(raw.decode("utf-8")), strict=True)))
            else:
                records = read_office(raw, kind, catalog=True)
            print(json.dumps({"rows": records}, ensure_ascii=False))
        else:
            text = read_office(raw, kind)
            start = int(mode)
            print(json.dumps({"text": text[start:start+6000], "next_offset": start+6000 if len(text) > start+6000 else None}))
    except Exception as error:
        message = str(error) if mode == "catalog" and isinstance(error, ValueError) and re.match("[\u4e00-\u9fff]", str(error)) else (
            "无法读取商品清单，请检查表格格式。" if mode == "catalog" else
            "无法读取 Office 正文，请检查文档是否损坏、加密或过大，也可导出 PDF。")
        print(json.dumps({"error": message}))
