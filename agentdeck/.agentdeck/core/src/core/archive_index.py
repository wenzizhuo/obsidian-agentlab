"""Immutable one-level Markdown archive directories shared with Core history.ts."""
import hashlib
import re
from card_codes import native_file_path

PAGE = re.compile(r"(?m)^> - \[[^\n]*? × \d+\]\(<[^\n>]+/([a-f0-9]{64})\.index\.md>\)$")
VOLUME = re.compile(r"/([a-f0-9]{64})\.md>")


def verified(path, digest):
    file = native_file_path(path)
    if file.resolve() != file:
        raise ValueError("Unsafe archive path")
    data = file.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Archive checksum mismatch " + digest)
    return data.decode("utf8")


def expand(index, folder):
    if index.count(".index.md>") != len(PAGE.findall(index)):
        raise ValueError("Invalid history directory link")
    def load(match):
        key = match[1]
        body = verified(folder / (key + ".index.md"), key)
        if ".index.md>" in body or not VOLUME.search(body):
            raise ValueError("Invalid nested or empty history directory")
        return body.removesuffix("\n")
    return PAGE.sub(load, index)


def paginate(index, folder, label, write):
    # Keep the callout heading, existing pages and any incomplete tail inline.
    lines = index.split("\n")
    out, batch, count = [], [], 0
    for line in lines:
        if PAGE.search(line):
            if batch:
                return index
            out.append(line)
            continue
        if not batch and not VOLUME.search(line):
            out.append(line)
            continue
        batch.append(line)
        count += len(VOLUME.findall(line))
        if count >= 100:
            payload = "\n".join(batch) + "\n"
            key = hashlib.sha256(payload.encode()).hexdigest()
            path = folder / (key + ".index.md")
            if not native_file_path(path).exists():
                write(native_file_path(path), payload)
            verified(path, key)
            out.append(f"> - [{label} × {count}](<{path.absolute().as_uri()}>)")
            batch, count = [], 0
    return "\n".join(out + batch)
