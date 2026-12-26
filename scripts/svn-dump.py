#!/usr/bin/env python3
"""Transfer complete standard Subversion dumps to and from CF SVN Hub."""
import argparse
import base64
import hashlib
from functools import lru_cache
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

STANDARD = {"svn:date": "date", "svn:author": "author", "svn:log": "log"}


def records(stream):
    while True:
        line = stream.readline()
        while line in (b"\n", b"\r\n"):
            line = stream.readline()
        if not line:
            return
        headers = {}
        while line.strip():
            key, value = line.rstrip(b"\r\n").split(b": ", 1)
            headers[key.decode()] = value.decode()
            line = stream.readline()
            if not line:
                raise ValueError("Incomplete dump header")
        size = int(headers.get("Content-length", 0))
        data = stream.read(size)
        if len(data) != size:
            raise ValueError("Truncated dump record")
        yield headers, data


def properties(data, previous=None):
    if not data:
        return previous or {}
    from io import BytesIO
    stream = BytesIO(data)
    result = dict(previous or {})
    while (line := stream.readline()) != b"PROPS-END\n":
        operation, length = line.split()
        name = stream.read(int(length)).decode()
        if stream.read(1) != b"\n":
            raise ValueError("Invalid property name")
        if operation == b"D":
            result.pop(name, None)
        elif operation == b"K":
            tag, length = stream.readline().split()
            if tag != b"V":
                raise ValueError("Invalid property value")
            result[name] = stream.read(int(length))
            if stream.read(1) != b"\n":
                raise ValueError("Invalid property value")
        else:
            raise ValueError("Unknown property operation")
    return result


def encode_props(values):
    return [{"name": name, "value": base64.b64encode(value).decode(), "encoding": "base64"}
            for name, value in sorted(values.items())]


def decode_props(values):
    return {entry["name"]: base64.b64decode(entry["value"]) if entry.get("encoding")
            else entry["value"].encode() for entry in values}


def within(path, root):
    return not root or path == root or path.startswith(root + "/")


def relocate(path, source, target):
    return "/".join(part for part in (target, path[len(source):].lstrip("/")) if part)


def snapshots(stream):
    manifest = {"revisions": [], "objects": {}}
    revisions = manifest["revisions"]
    tree = {}
    revision = None
    for headers, body in records(stream):
        if "UUID" in headers:
            manifest["uuid"] = headers["UUID"]
        if "Revision-number" in headers:
            if revision is not None:
                revisions.append({**revision, "files": list(tree.values())})
            number = int(headers["Revision-number"])
            if number != len(revisions):
                raise ValueError("Expected complete history starting at r0")
            revprops = properties(body)
            revision = {key: revprops.get(name, b"").decode() for name, key in STANDARD.items()}
            revision["revprops"] = encode_props(revprops)
        if "Node-path" not in headers:
            continue
        path = headers["Node-path"]
        action = headers["Node-action"]
        if action in ("delete", "replace"):
            tree = {name: node for name, node in tree.items() if not within(name, path)}
        if action == "delete":
            continue
        if action in ("add", "replace"):
            if "Node-copyfrom-rev" in headers:
                source = headers["Node-copyfrom-path"]
                source_rev = int(headers["Node-copyfrom-rev"])
                for node in revisions[source_rev]["files"]:
                    if within(node["name"], source):
                        name = relocate(node["name"], source, path)
                        tree[name] = {**node, "name": name, "created": number,
                                      "copiedFrom": {"name": node["name"], "revision": source_rev,
                                                     "root": node["name"] == source, "created": number}}
                if path not in tree and not source:
                    tree[path] = {"name": path, "kind": "directory", "created": number,
                                  "copiedFrom": {"name": "", "revision": source_rev,
                                                 "root": True, "created": number}}
            else:
                tree[path] = {"name": path, "kind": "directory" if headers["Node-kind"] == "dir" else "file",
                              "created": number}
        if path not in tree and path == "":
            tree[path] = {"name": "", "kind": "directory"}
        node = dict(tree[path])
        property_length = int(headers.get("Prop-content-length", 0))
        if property_length:
            previous = decode_props(node.get("props", [])) if headers.get("Prop-delta") == "true" else None
            node["props"] = encode_props(properties(body[:property_length], previous))
        if "Text-content-length" in headers or (node["kind"] == "file" and "object" not in node):
            if headers.get("Text-delta") == "true":
                raise ValueError("Expected a normalized fulltext dump")
            content = body[property_length:]
            digest = hashlib.sha256(content).hexdigest()
            manifest["objects"].setdefault(digest, base64.b64encode(content).decode())
            node["object"] = digest
        tree[path] = node
    if revision is not None:
        revisions.append({**revision, "files": list(tree.values())})
    if not revisions or "uuid" not in manifest:
        raise ValueError("Missing repository UUID or revisions")
    return manifest


def property_block(values):
    result = bytearray()
    for name, value in sorted(values.items()):
        key = name.encode()
        result.extend(f"K {len(key)}\n".encode() + key + f"\nV {len(value)}\n".encode() + value + b"\n")
    return bytes(result) + b"PROPS-END\n"


def write_record(stream, headers, props=None, text=None):
    payload = b""
    if props is not None:
        payload = property_block(props)
        headers["Prop-content-length"] = len(payload)
    if text is not None:
        headers["Text-content-length"] = len(text)
        payload += text
    if props is not None or text is not None:
        headers["Content-length"] = len(payload)
    stream.write("".join(f"{key}: {value}\n" for key, value in headers.items()).encode() + b"\n")
    if payload:
        stream.write(payload + b"\n\n")


def write_dump(stream, manifest, get_object):
    revisions = manifest["revisions"]
    stream.write(f"SVN-fs-dump-format-version: 2\n\nUUID: {manifest['uuid']}\n\n".encode())
    before = {}
    for number, revision in enumerate(revisions):
        revprops = decode_props(revision["revprops"]) if "revprops" in revision else {
            name: revision[key].encode() for name, key in STANDARD.items() if revision.get(key)}
        write_record(stream, {"Revision-number": number}, revprops)
        after = {node["name"]: node for node in revision["files"]}
        paths = set(before) | set(after)
        for node in after.values():
            copy = node.get("copiedFrom")
            if copy and copy["root"] and copy["created"] == number:
                paths.update(relocate(source["name"], copy["name"], node["name"])
                             for source in revisions[copy["revision"]]["files"]
                             if within(source["name"], copy["name"]))
        for path in sorted(paths, key=lambda item: (item.count("/") + bool(item), item)):
            old = before.get(path)
            node = after.get(path)
            if node is None:
                if old is not None:
                    write_record(stream, {"Node-path": path, "Node-action": "delete"})
                    before = {name: entry for name, entry in before.items() if not within(name, path)}
                continue
            copy = node.get("copiedFrom", {})
            new_copy = copy.get("root") and copy["created"] == number
            replace = old is not None and path and (
                old.get("kind", "file") != node.get("kind", "file") or new_copy or node.get("created") == number)
            # Children installed by a directory copy already exist in its destination.
            if replace and copy and copy["created"] == number and not copy["root"]:
                replace = False
            action = "replace" if replace else "add" if old is None and path else "change"
            if replace:
                before = {name: entry for name, entry in before.items() if not within(name, path)}
                old = None
            kind = "dir" if node.get("kind") == "directory" else "file"
            headers = {"Node-path": path, "Node-kind": kind, "Node-action": action}
            if new_copy:
                headers.update({"Node-copyfrom-rev": copy["revision"], "Node-copyfrom-path": copy["name"]})
                for source in revisions[copy["revision"]]["files"]:
                    if within(source["name"], copy["name"]):
                        before[relocate(source["name"], copy["name"], path)] = source
                old = before.get(path)
            props = decode_props(node.get("props", []))
            old_props = decode_props((old or {}).get("props", []))
            body = None
            if kind == "file" and node["key"] != (old or {}).get("key"):
                body = get_object(node["key"])
            if action != "change" or body is not None or props != old_props:
                write_record(stream, headers, props if props != old_props else None, body)
        before = after


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["dump", "load"])
    parser.add_argument("origin")
    parser.add_argument("file", type=pathlib.Path)
    parser.add_argument("--import-id", type=uuid.UUID, help="Reuse a previous load session ID to resume")
    args = parser.parse_args()
    origin = args.origin.rstrip("/")
    url = urllib.parse.urlsplit(origin)
    if url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1")):
        parser.error("Use an HTTPS deployment URL or a local loopback URL")
    auth = os.environ.get("SVN_AUTH")
    if not auth:
        parser.error("Set SVN_AUTH to administrator username:token")
    authorization = "Basic " + base64.b64encode(auth.encode()).decode()

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    opener = urllib.request.build_opener(NoRedirect())

    def api(path, method="GET", body=None, content_type="application/json"):
        request = urllib.request.Request(origin + path, data=body, method=method, headers={
            "Authorization": authorization, "Content-Type": content_type, "User-Agent": "CF-SVN-Hub/1.0"})
        for attempt in range(3):
            try:
                return opener.open(request, timeout=120)
            except urllib.error.URLError as error:
                if attempt == 2 or (isinstance(error, urllib.error.HTTPError) and error.code not in
                                    (429, 500, 502, 503, 504)):
                    raise
                time.sleep(2 ** attempt)

    if args.command == "load":
        with args.file.open("rb") as stream:
            fingerprint = hashlib.file_digest(stream, "sha256").hexdigest()
            stream.seek(0)
            first = next((headers for headers, _ in records(stream) if "Revision-number" in headers), {})
        if first.get("Revision-number") != "0":
            parser.error("Expected a complete dump beginning at r0")
        with tempfile.TemporaryDirectory() as temporary:
            repo = pathlib.Path(temporary) / "repo"
            subprocess.run(["svnadmin", "create", str(repo)], check=True)
            with args.file.open("rb") as stream:
                subprocess.run(["svnadmin", "load", "-q", "--force-uuid", str(repo)], stdin=stream, check=True)
            with tempfile.TemporaryFile() as normalized:
                subprocess.run(["svnadmin", "dump", "-q", str(repo)], stdout=normalized, check=True)
                normalized.seek(0)
                manifest = snapshots(normalized)
        import_id = args.import_id or uuid.uuid4()
        endpoint = "/_import/" + str(import_id)
        print(f"Import ID: {import_id}", file=sys.stderr, flush=True)

        def put_json(action, payload):
            return api(endpoint + "/" + action, "PUT",
                       json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode())

        with put_json("start", {"uuid": manifest["uuid"], "fingerprint": fingerprint}) as response:
            resume_at = json.load(response)["sequence"]
        for digest, encoded in manifest["objects"].items():
            object_path = endpoint + "/object/" + digest
            if args.import_id:
                try:
                    with api(object_path, "HEAD"):
                        continue
                except urllib.error.HTTPError as error:
                    if error.code != 404:
                        raise
            with api(object_path, "PUT", base64.b64decode(encoded),
                     "application/octet-stream"):
                pass

        previous = {}
        sequence = 0
        for revision, snapshot in enumerate(manifest["revisions"]):
            current = {node["name"]: node for node in snapshot["files"]}
            changes = [{"name": name, "node": node} for name, node in current.items()
                       if node != previous.get(name)]
            changes.extend({"name": name, "node": None} for name in previous.keys() - current.keys())
            changes.sort(key=lambda change: change["name"])
            for index in range(0, max(1, len(changes)), 100):
                if sequence >= resume_at:
                    data = {"sequence": sequence, "revision": revision, "complete": index + 100 >= len(changes),
                            "changes": changes[index:index + 100]}
                    if index == 0:
                        data["metadata"] = {key: value for key, value in snapshot.items() if key != "files"}
                    with put_json("batch", data):
                        pass
                sequence += 1
            previous = current
        if resume_at > sequence:
            raise ValueError("Import session progress exceeds the input dump")
        with put_json("finish", {"latest": len(manifest["revisions"]) - 1}):
            print("Loaded repository")
    else:
        with api("/_dump") as response:
            manifest = json.load(response)

        @lru_cache(maxsize=1)
        def get_object(key):
            with api("/_dump/object?" + urllib.parse.urlencode({"key": key})) as response:
                return response.read()

        with tempfile.NamedTemporaryFile(dir=args.file.absolute().parent, delete=False) as output:
            try:
                write_dump(output, manifest, get_object)
                output.close()
                # Publish only a complete dump, without overwriting an existing file.
                os.link(output.name, args.file)
            finally:
                os.unlink(output.name)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
