# test_lipsync_emitter.py - Phase 3: verify the Python -> avatar lipsync protocol.
# Spins a mock TCP server (the avatar end), sends cues through LipsyncEmitter,
# and asserts the newline-delimited JSON arrives intact.
import json
import socket
import threading

from lisa_companion.lipsync_emitter import LipsyncEmitter, phrase_duration, energy_envelope

HOST, PORT = "127.0.0.1", 8798  # test port, distinct from the real 8799


def main():
    received = []

    def server():
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((HOST, PORT))
        srv.listen(1)
        conn, _ = srv.accept()
        buf = b""
        conn.settimeout(2.0)
        try:
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    received.append(json.loads(line.decode("utf-8")))
        except socket.timeout:
            pass
        finally:
            conn.close()
            srv.close()

    t = threading.Thread(target=server, daemon=True)
    t.start()

    em = LipsyncEmitter(host=HOST, port=PORT)
    ok1 = em.send("Hey there!", 2.3)
    ok2 = em.send("Test phrase", 1.0, [0.0, 0.5, 1.0], gen_id="gen-1", seq=2, offset=1.5)
    ok3 = em.stop()
    em.close()
    t.join(timeout=3.0)

    assert ok1 and ok2 and ok3, "emitter reported a send failure"
    assert len(received) == 3, f"expected 3 cues, got {len(received)}: {received}"
    assert received[0] == {"type": "speak", "text": "Hey there!", "duration": 2.3, "offset": 0.0}, received[0]
    assert received[1] == {"type": "speak", "text": "Test phrase", "duration": 1.0, "offset": 1.5,
                           "energy": [0.0, 0.5, 1.0], "gen_id": "gen-1", "seq": 2}, received[1]
    assert received[2] == {"type": "stop"}, received[2]

    # duration helper
    assert phrase_duration(24000, 24000) == 1.0
    assert phrase_duration(48000, 24000) == 2.0
    assert phrase_duration(0, 24000) == 0.0
    assert phrase_duration(100, 0) == 0.0

    # energy envelope: silent -> near 0, loud -> near 1, bounded 0..1
    env = energy_envelope([0.0] * 1000 + [1.0] * 1000, bins=10)
    assert len(env) == 10, env
    assert env[0] < 0.1, env
    assert env[-1] > 0.9, env
    assert all(0.0 <= v <= 1.0 for v in env), env
    assert energy_envelope([]) == []
    assert energy_envelope(None) == []

    print("received", len(received), "cues:", received)
    print("PASS lipsync emitter protocol")


if __name__ == "__main__":
    main()
