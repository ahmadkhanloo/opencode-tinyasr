"""Explicit local microphone benchmark. No audio saved or transcribed."""
import argparse
import json
import math
import statistics
import subprocess
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("engine")
parser.add_argument("--repeat", type=int, default=50)
parser.add_argument("--cold", type=int, default=10)
parser.add_argument("--device", default="")
args = parser.parse_args()


def run(count):
    with subprocess.Popen([args.engine, "capture"], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True, encoding="utf8") as p:
        try:
            assert p.stdout.readline().strip() == "READY"
            for i in range(count):
                def send(op):
                    start = time.perf_counter()
                    print(json.dumps(dict(id=i, op=op, device=args.device)), file=p.stdin, flush=True)
                    return start

                def event():
                    msg = json.loads(p.stdout.readline())
                    assert msg["id"] == i and msg["event"] not in ("error", "fault"), msg["event"]
                    return msg

                t = send("start")
                assert event()["event"] == "started"
                start_ms = (time.perf_counter() - t) * 1000
                time.sleep(0.12)
                t = send("stop")
                stop_ms = size = None
                received = 0
                while size is None or stop_ms is None:
                    msg = event()
                    if msg["event"] == "pcm":
                        received += len(msg["data"]) // 2
                    if msg["event"] == "released":
                        stop_ms = (time.perf_counter() - t) * 1000
                    if msg["event"] == "end":
                        size = msg["bytes"]
                assert received == size and size > 0
                yield round(start_ms, 2), round(stop_ms, 2)
        finally:
            p.stdin.close()
            p.wait(timeout=5)


for _ in range(args.cold):
    print("fresh helper ms", list(run(1)), flush=True)
if args.repeat:
    pairs = list(run(args.repeat))
    print("first callback / release ms", pairs)
    for values in zip(*pairs):
        print("median/p95/max", statistics.median(values),
              sorted(values)[math.ceil(.95 * len(values))-1], max(values))
    print("within both limits", sum(a < 150 and b < 50 for a, b in pairs), "/", len(pairs))
