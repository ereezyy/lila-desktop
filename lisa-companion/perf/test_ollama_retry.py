import json, threading, time, http.server, socketserver

import lisa_companion.conversation_runtime as cr

# --- mock Ollama: 500 on first request, then NDJSON stream on retry ---
STATE = {"calls": 0}

class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        STATE["calls"] += 1
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        if STATE["calls"] == 1:
            self.send_response(500)
            self.end_headers()
            self.wfile.write(b'{"error":"Generation failed"}')
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        lines = [
            {"message": {"role": "assistant", "content": "Hey"}, "done": False},
            {"message": {"role": "assistant", "content": " there"}, "done": False},
            {"done": True},
        ]
        for l in lines:
            self.wfile.write((json.dumps(l) + "\n").encode())
        self.wfile.flush()
    def log_message(self, *a):
        pass

srv = socketserver.TCPServer(("127.0.0.1", 0), Handler)
th = threading.Thread(target=srv.serve_forever, daemon=True)
th.start()
port = srv.server_address[1]

# point the module at the mock
orig = cr.OLLAMA
cr.OLLAMA = f"http://127.0.0.1:{port}"
try:
    payload = {"model": "lisa-uncensored:latest", "messages": [], "stream": True, "think": False, "keep_alive": "10m", "options": {"num_ctx": 4096, "num_predict": 128}}
    got = []
    for d in cr._ollama_chat_stream(payload):
        got.append(d)
    print("CALLS:", STATE["calls"])
    print("CHUNKS:", len(got), "CONTENT:", "".join(x.get("message", {}).get("content", "") for x in got))
    assert STATE["calls"] == 2, "expected exactly 2 attempts (500 then 200)"
    assert any(x.get("done") for x in got), "expected done"
    print("RETRY_OK")
finally:
    cr.OLLAMA = orig
    srv.shutdown()
