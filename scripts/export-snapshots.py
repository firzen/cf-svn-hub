"""Export a small flat SVN repository as JSON for the one-time seed endpoint."""
import argparse
import base64
import json
import pathlib
import subprocess
import xml.etree.ElementTree as ET
from urllib.parse import quote

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("repository", type=pathlib.Path)
args = parser.parse_args()
url = args.repository.resolve().as_uri()


def svn(*command):
    return subprocess.check_output(["svn", *command])


info = ET.fromstring(svn("info", "--xml", url)).find("entry")
latest = int(info.attrib["revision"])
history = ET.fromstring(svn("log", "--xml", "-r", f"0:{latest}", url))
revisions = []
for number in range(latest + 1):
    revision = str(number)
    log = history.find(f"logentry[@revision='{revision}']")
    entries = ET.fromstring(svn("list", "--xml", "-r", revision, url)).findall("list/entry")
    props = ET.fromstring(svn("proplist", "--xml", "-R", "-r", revision, url))
    if props.findall(".//property"):
        parser.error(f"r{revision} has SVN properties, which the prototype cannot preserve")
    files = []
    for entry in entries:
        name = entry.findtext("name")
        if entry.attrib["kind"] != "file":
            parser.error(f"r{revision} contains a directory, which the prototype cannot preserve")
        data = svn("cat", "-r", revision, f"{url}/{quote(name, safe='')}@{revision}")
        files.append({"name": name, "content": base64.b64encode(data).decode("ascii")})
    revisions.append({
        "date": log.findtext("date", "") if log is not None else "1970-01-01T00:00:00.000000Z",
        "author": log.findtext("author", "") if log is not None else "",
        "log": log.findtext("msg", "") if log is not None else "",
        "files": files,
    })

print(json.dumps({"uuid": info.findtext("repository/uuid"), "revisions": revisions}))
