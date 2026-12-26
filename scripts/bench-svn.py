"""Local standard SVN checkout/update benchmark with an artificial round trip."""
import base64
import collections
import http.client
import http.server
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid

delay = int(os.getenv("SVN_BENCH_MS", "40")) / 1000
counts = collections.Counter()


class Proxy(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def relay(self):
        counts[self.command] += 1
        data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.headers.get("Transfer-Encoding") == "chunked":
            while True:
                n = int(self.rfile.readline(),16)
                data += self.rfile.read(n)
                self.rfile.read(2)
                if n == 0:
                    break
            del self.headers["Transfer-Encoding"]
        time.sleep(delay)
        conn = http.client.HTTPConnection(target.hostname, target.port)
        try:
            conn.request(self.command, self.path, data, dict(self.headers))
            res = conn.getresponse()
            body = res.read()
            self.send_response(res.status)
            for k, v in res.getheaders():
                if k.lower() not in ("connection", "transfer-encoding", "content-length"):
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        finally:
            conn.close()

    do_OPTIONS = do_PROPFIND = do_REPORT = do_GET = do_HEAD = relay


def run(size):
    global target
    state = tempfile.TemporaryDirectory()
    proc = subprocess.Popen(
        ["node", "scripts/serve-read-only.mjs"], stdout=subprocess.PIPE,
        env={**os.environ, "PORT": "0", "SVN_STATE_DIR": state.name,
             "SVN_AUTH": "bench:local-test", "SVN_MEMBERS": "", "SVN_REPOSITORIES": ""},
    )
    try:
        target = urllib.parse.urlsplit(proc.stdout.readline().decode().strip())
        files = [{"name":f"item-{i}.txt","content":base64.b64encode(f"sample {i}\n".encode()).decode()} for i in range(size)]
        rev = dict(author="bench",log="seed",date="2025-01-01T00:00:00.000000Z",files=[])
        conn = http.client.HTTPConnection(target.hostname, target.port)
        conn.request("PUT", "/_seed", json.dumps(dict(uuid=str(uuid.uuid4()),revisions=[rev,dict(rev,files=files)])),
                     {"Authorization":"Basic "+base64.b64encode(b"bench:local-test").decode()})
        res = conn.getresponse()
        assert res.status == 201, (res.status, res.read()[:300])
        conn.close()
        with tempfile.TemporaryDirectory() as d:
            url = f"http://127.0.0.1:{server.server_port}/svn/project"
            ops = [("info", [url]), ("checkout", [url, d+"/wc"]),
                   ("update", [d+"/wc"]), ("checkout", [url, d+"/again"])]
            for op, args in ops:
                counts.clear()
                start = time.monotonic()
                subprocess.run(
                    ["svn", op, *args, "--non-interactive", "--no-auth-cache",
                     "--config-dir", d+"/cfg", "--username", "bench", "--password", "local-test"],
                    check=True, stdout=subprocess.DEVNULL,
                )
                print(size, op, round(time.monotonic()-start,3), dict(counts),flush=True)
            for wc in ["wc","again"]:
                for i in range(size):
                    assert pathlib.Path(d,wc,f"item-{i}.txt").read_bytes()==f"sample {i}\n".encode()
    finally:
        proc.terminate()
        proc.wait()
        state.cleanup()

with http.server.ThreadingHTTPServer(("127.0.0.1",0),Proxy) as server:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    for size in os.getenv("SVN_BENCH_SIZES","100,500,1000").split(","):
        run(int(size))
