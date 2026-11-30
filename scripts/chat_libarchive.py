"""Read 7z and RAR members in memory using the system libarchive."""
import ctypes as c
import ctypes.util
import io
import os
import stat


def read_members(raw, kind, take, max_entries):
    dll = os.path.join(os.environ["SystemRoot"], "System32", "archiveint.dll") if os.name == "nt" else ctypes.util.find_library("archive")
    unavailable = "暂时无法打开这个材料包。可以改传 ZIP，或直接上传包里的照片和文件。"
    if not dll:
        raise ValueError(unavailable)
    try:
        lib = c.CDLL(dll)
    except OSError as error:
        raise ValueError(unavailable) from error

    def bind(name, result, *arguments):
        func = getattr(lib, name)
        func.restype = result
        func.argtypes = arguments
        return func

    ptr = c.c_void_p
    new = bind("archive_read_new", ptr)
    free = bind("archive_read_free", c.c_int, ptr)
    open_memory = bind("archive_read_open_memory", c.c_int, ptr, ptr, c.c_size_t)
    next_header = bind("archive_read_next_header", c.c_int, ptr, c.POINTER(ptr))
    path = bind("archive_entry_pathname_utf8", c.c_char_p, ptr)
    size = bind("archive_entry_size", c.c_int64, ptr)
    file_type = bind("archive_entry_filetype", c.c_uint, ptr)
    encrypted = bind("archive_entry_is_encrypted", c.c_int, ptr)
    hardlink = bind("archive_entry_hardlink", c.c_char_p, ptr)
    read = bind("archive_read_data", c.c_ssize_t, ptr, ptr, c.c_size_t)
    reader = new()
    if not reader:
        raise ValueError("无法初始化解包。")
    try:
        for fmt in (["7zip"] if kind == "7z" else ["rar", "rar5"]):
            bind("archive_read_support_format_" + fmt, c.c_int, ptr)(reader)
        if open_memory(reader, raw, len(raw)) != 0:
            raise ValueError("无法读取压缩包，请先解密并合并分卷。")

        def content():
            # take() validates the declared length before invoking this callback.
            length = size(entry)
            if length < 0:
                raise ValueError("文件大小未知。")
            buf = c.create_string_buffer(length + 1)
            offset = 0
            while offset <= length:
                count = read(reader, c.byref(buf, offset), length + 1 - offset)
                if count < 0:
                    raise ValueError("解包失败，请检查是否已加密或损坏。")
                if not count:
                    break
                offset += count
            return io.BytesIO(buf.raw[:offset])

        for index in range(max_entries + 1):
            entry = ptr()
            result = next_header(reader, c.byref(entry))
            if result == 1:
                return
            if result != 0 or index == max_entries:
                raise ValueError("压缩包目录无效或超过条目限制。")
            mode = file_type(entry)
            if encrypted(entry) or hardlink(entry) or mode not in (stat.S_IFDIR, stat.S_IFREG):
                raise ValueError("请移除加密文件、链接或特殊条目。")
            if mode == stat.S_IFREG:
                filename = path(entry)
                if not filename:
                    raise ValueError("压缩包内文件名无法解码。")
                take(filename.decode("utf-8"), size(entry), content)
    finally:
        free(reader)
