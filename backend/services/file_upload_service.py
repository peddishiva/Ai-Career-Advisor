"""Shared safe upload helpers for bounded local file handling."""

import re
import stat
import zipfile
from pathlib import Path


MAX_DOCUMENT_UNCOMPRESSED_BYTES = 20 * 1024 * 1024
MAX_DOCUMENT_SINGLE_MEMBER_BYTES = 10 * 1024 * 1024
MAX_DOCUMENT_ZIP_MEMBERS = 500
_ZIP_READ_CHUNK_BYTES = 64 * 1024


class InvalidUploadContentError(ValueError):
    """Raised when a document's bytes do not match its declared extension."""


class UploadTooLargeError(ValueError):
    """Raised when a streamed upload exceeds its configured byte limit."""


def uploaded_file_size(file) -> int | None:
    """Return a best-effort size without consuming the upload stream."""
    size = getattr(file, "size", None)
    if isinstance(size, int) and size >= 0:
        return size

    try:
        current_position = file.file.tell()
        file.file.seek(0, 2)
        size = file.file.tell()
        file.file.seek(current_position)
        return size
    except (AttributeError, OSError):
        return None


def copy_upload_with_limit(file, destination, max_bytes: int, chunk_size: int) -> int:
    """Copy an upload in bounded chunks and return the number of bytes written."""
    try:
        file.file.seek(0)
    except (AttributeError, OSError):
        pass

    bytes_written = 0
    while True:
        chunk = file.file.read(chunk_size)
        if not chunk:
            break
        bytes_written += len(chunk)
        if bytes_written > max_bytes:
            raise UploadTooLargeError
        destination.write(chunk)
    return bytes_written


def ensure_text_size(text: str, max_bytes: int) -> None:
    """Apply the same byte limit to pasted text as to uploaded documents."""
    if len(text.encode("utf-8")) > max_bytes:
        raise UploadTooLargeError


def sanitize_upload_filename(filename: str, max_length: int = 180) -> str:
    """Return a display-only basename without path or control characters."""
    normalized = str(filename or "").replace("\\", "/")
    basename = Path(normalized).name
    basename = "".join(character for character in basename if character.isprintable() and character not in {"/", "\\"})
    basename = re.sub(r"\s+", " ", basename).strip()
    return basename[:max_length]


def validate_document_content(file_path: Path, suffix: str) -> None:
    """Validate lightweight file signatures and bounded archive structure."""
    suffix = suffix.casefold()
    try:
        with file_path.open("rb") as handle:
            header = handle.read(8)
    except OSError as exc:
        raise InvalidUploadContentError from exc

    if suffix == ".pdf":
        if not header.startswith(b"%PDF-"):
            raise InvalidUploadContentError("PDF signature is missing")
        return

    if suffix == ".doc":
        if header != b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
            raise InvalidUploadContentError("legacy document signature is missing")
        return

    if suffix != ".docx" or header[:4] != b"PK\x03\x04":
        raise InvalidUploadContentError("document signature does not match its extension")

    try:
        with zipfile.ZipFile(file_path) as archive:
            members = archive.infolist()
            if len(members) > MAX_DOCUMENT_ZIP_MEMBERS:
                raise InvalidUploadContentError("document contains too many archive members")
            total_uncompressed = 0
            names = set()
            for member in members:
                name = member.filename.replace("\\", "/")
                parts = Path(name).parts
                if name.startswith("/") or ".." in parts or name in names:
                    raise InvalidUploadContentError("document contains an unsafe archive path")
                if stat.S_ISLNK(member.external_attr >> 16):
                    raise InvalidUploadContentError("document contains an unsafe symbolic link")
                if name.casefold().endswith("/vbaproject.bin") or name.casefold() == "vbaproject.bin":
                    raise InvalidUploadContentError("macro-enabled documents are not accepted")
                names.add(name)
                if member.file_size > MAX_DOCUMENT_SINGLE_MEMBER_BYTES:
                    raise InvalidUploadContentError("document member expands beyond the safe limit")
                total_uncompressed += member.file_size
                if total_uncompressed > MAX_DOCUMENT_UNCOMPRESSED_BYTES:
                    raise InvalidUploadContentError("document expands beyond the safe limit")
            if "[Content_Types].xml" not in names or "word/document.xml" not in names:
                raise InvalidUploadContentError("DOCX package is incomplete")
            # Stream-read actual decompressed bytes to defeat spoofed ZIP headers
            # and verify CRC-32 checksums in a single bounded pass (without double
            # decompression or allocating unbounded memory in archive.testzip()).
            actual_total = 0
            for member in members:
                if member.is_dir():
                    continue
                member_bytes = 0
                with archive.open(member, "r") as stream:
                    while True:
                        remaining = min(
                            MAX_DOCUMENT_SINGLE_MEMBER_BYTES - member_bytes,
                            MAX_DOCUMENT_UNCOMPRESSED_BYTES - actual_total,
                        )
                        chunk = stream.read(min(_ZIP_READ_CHUNK_BYTES, remaining + 1))
                        if not chunk:
                            break
                        member_bytes += len(chunk)
                        actual_total += len(chunk)
                        if (
                            member_bytes > MAX_DOCUMENT_SINGLE_MEMBER_BYTES
                            or actual_total > MAX_DOCUMENT_UNCOMPRESSED_BYTES
                        ):
                            raise InvalidUploadContentError("document expands beyond the safe limit")
    except InvalidUploadContentError:
        raise
    except (OSError, zipfile.BadZipFile, zipfile.LargeZipFile) as exc:
        raise InvalidUploadContentError("document archive is invalid") from exc
