"""A registry proxy that sends its first large layers slowly: <port> <registry port> <how many> <bytes per second>."""
import http.client, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port, upstream, slow, rate = (int(value) for value in sys.argv[1:5])
LARGE = 20_000_000
start, lock, large = time.time(), threading.Lock(), 0


class Proxy(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        global large
        began = time.time()
        server = http.client.HTTPConnection("127.0.0.1", upstream)
        headers = {k: v for k, v in self.headers.items() if k.lower() != "connection"}
        server.request(self.command, self.path, headers=headers)
        answer = server.getresponse()
        size = int(answer.headers.get("content-length") or 0)
        limited = False
        if self.command == "GET" and size > LARGE:
            with lock:
                large += 1
                limited = large <= slow
        self.send_response(answer.status)
        for key, value in answer.getheaders():
            if key.lower() not in ("connection", "date", "server"):
                self.send_header(key, value)
        self.end_headers()
        sent, end = 0, "whole"
        try:
            while self.command == "GET" and (data := answer.read(16384 if limited else 262144)):
                self.wfile.write(data)
                sent += len(data)
                if limited:
                    time.sleep(len(data) / rate)
        except OSError:
            end, self.close_connection = "cut", True
        if "/blobs/" in self.path and self.command == "GET":
            name = self.path.rsplit(":", 1)[-1][:12]
            print(f"{began - start:6.1f}s to {time.time() - start:6.1f}s layer {name} {sent}/{size} {end}"
                  f"{' slow' if limited else ''} range={self.headers.get('Range')}", flush=True)


print("ready", flush=True)
ThreadingHTTPServer(("127.0.0.1", port), Proxy).serve_forever()
