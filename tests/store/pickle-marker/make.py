import base64
import os
import pickle
import re
import subprocess
import sys

MARKER = "/tmp/dbos-ui-pickle-marker"


class WritesTheMarker:
    def __reduce__(self):
        return (os.system, (f"touch {MARKER}",))


def encoded() -> str:
    return base64.b64encode(pickle.dumps(WritesTheMarker(), protocol=4)).decode("ascii")


def verify() -> None:
    if os.path.exists(MARKER):
        os.remove(MARKER)
    stored = encoded()
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            "import base64, pickle, sys; pickle.loads(base64.b64decode(sys.argv[1]))",
            stored,
        ],
        check=True,
    )
    if not os.path.exists(MARKER):
        raise SystemExit("evaluating the pickle did not write the marker file")
    os.remove(MARKER)
    print("evaluating the pickle writes", MARKER)


def check(path: str) -> None:
    source = open(path).read()
    stored = re.search(r"markerPickle =\s*'([^']+)'", source)
    where = re.search(r"markerPath = '([^']+)'", source)
    if stored is None or where is None:
        raise SystemExit(f"{path} does not define markerPickle and markerPath")
    if where.group(1) != MARKER:
        raise SystemExit(f"{path} has markerPath {where.group(1)}, the pickle writes {MARKER}")
    if stored.group(1) != encoded():
        raise SystemExit(f"{path} holds a different pickle than make.py builds: {encoded()}")
    print(path, "matches what make.py builds")


if __name__ == "__main__":
    arguments = sys.argv[1:]
    if arguments == []:
        print(encoded())
    elif arguments == ["--verify"]:
        verify()
    elif len(arguments) == 3 and arguments[0] == "--verify" and arguments[1] == "--check":
        verify()
        check(arguments[2])
    else:
        raise SystemExit("usage: make.py [--verify [--check marker.ts]]")
