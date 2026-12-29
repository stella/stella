"""A CONNECT proxy that treats its first connections badly: <port> <fault> <how many>."""
import socket, sys, threading, time

port, fault, bad = int(sys.argv[1]), sys.argv[2], int(sys.argv[3])
start, seen = time.time(), 0

def say(*words):
    print(f"{time.time() - start:6.1f}s", *words, flush=True)

def copy(source, target, rate=None):
    total = 0
    try:
        while data := source.recv(8192 if rate else 262144):
            target.sendall(data)
            total += len(data)
            if rate:
                time.sleep(len(data) / rate)
    except OSError:
        pass
    for end in (source, target):
        try:
            end.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    return total

def serve(client, number):
    kind = fault if number <= bad else "none"
    began = time.time()
    request = b""
    while b"\r\n\r\n" not in request:
        data = client.recv(4096)
        if not data:
            return
        request += data
    host, _, target_port = request.split()[1].decode().rpartition(":")
    total = 0
    if kind == "refused":
        client.sendall(b"HTTP/1.1 502 Refused\r\n\r\n")
    elif kind in ("no-connect", "silent-tls"):
        if kind == "silent-tls":
            client.sendall(b"HTTP/1.1 200 OK\r\n\r\n")
        while client.recv(4096):
            pass
    else:
        server = socket.create_connection((host, int(target_port)))
        client.sendall(b"HTTP/1.1 200 OK\r\n\r\n")
        threading.Thread(target=copy, args=(client, server), daemon=True).start()
        total = copy(server, client, 150_000 if kind == "crawl" else None)
    client.close()
    say(f"connection {number} {kind}: {time.time() - began:.1f}s, {total} bytes")

listener = socket.create_server(("127.0.0.1", port))
say("ready")
while True:
    client, _ = listener.accept()
    seen += 1
    threading.Thread(target=serve, args=(client, seen), daemon=True).start()
