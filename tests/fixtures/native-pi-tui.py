"""Exercise the real Pi CLI through a PTY; no LLM requests or TUI mocks."""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

node, cli, extension, project, trace, mode = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
child = subprocess.Popen(
    [node, cli, "--offline", "--tui-mode", mode, "-e", extension], cwd=project,
    stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
)
os.close(slave)
output = ""
ansi = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")


def pump():
    global output
    if select.select([master], [], [], 0.05)[0]:
        chunk = os.read(master, 65536)
        if b"\x1b[6n" in chunk:
            os.write(master, b"\x1b[1;1R")
        output += chunk.decode("utf8", errors="replace")
    if child.poll() is not None:
        raise RuntimeError("Pi exited: " + str(child.returncode))


def events():
    try:
        with open(trace) as file:
            return [json.loads(line) for line in file if line.endswith("\n")]
    except FileNotFoundError:
        return []


def wait(predicate):
    deadline = time.monotonic() + 15
    while not predicate():
        if time.monotonic() > deadline:
            raise RuntimeError("Timed out waiting for Pi TUI")
        pump()


def send(text):
    os.write(master, text.encode())


try:
    wait(lambda: "USER-PLUGIN-WIDGET" in ansi.sub("", output))
    send("/outside\r")
    wait(lambda: len(events()) == 1)
    send("/evoresearch start\r")
    wait(lambda: "[1 Agents]" in ansi.sub("", output))
    wait(lambda: "Researcher failed" in ansi.sub("", output))
    mark = len(output)
    # Mouse clicks work inside our full-terminal panel in both Pi modes.
    send("\x1b[<0;20;2M\x1b[<0;20;2m")
    wait(lambda: "[2 Population]" in ansi.sub("", output[mark:]))
    wait(lambda: "Baseline" in ansi.sub("", output[mark:]))
    mark = len(output)
    send("3")
    wait(lambda: "[3 Settings]" in ansi.sub("", output[mark:]))
    wait(lambda: "Task limits" in ansi.sub("", output[mark:]))
    mark = len(output)
    send("1")
    wait(lambda: "[1 Agents]" in ansi.sub("", output[mark:]))
    send("\r")  # Open Researcher from the Agents tree in browse mode.
    wait(lambda: "Researcher · browse history" in ansi.sub("", output))
    send("\r")  # Enter enables input without submitting.
    wait(lambda: "Researcher · input" in ansi.sub("", output))
    send("TUI_INPUT_1234567")
    wait(lambda: "TUI_INPUT_1234567" in ansi.sub("", output))
    mark = len(output)
    send("\x0e")  # Toggle back to browsing without losing the draft.
    wait(lambda: "Researcher · browse history" in ansi.sub("", output[mark:]))
    mark = len(output)
    send("\x0e")  # Return to native editing.
    wait(lambda: "Researcher · input" in ansi.sub("", output[mark:]))
    mark = len(output)
    send("\x1b")  # Return to browsing.
    wait(lambda: "Researcher · browse history" in ansi.sub("", output[mark:]))
    # Allow Escape-prefix disambiguation before the next Escape.
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        pump()
    send("\x1b")  # Return to the Agents tree.
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        pump()
    send("\x1b")  # Return to the ordinary Pi editor.
    # Wait past Pi's Escape-prefix disambiguation, while continuing to drain output.
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        pump()
    send("/outside\r")
    wait(lambda: len(events()) == 2)
    send("/evoresearch stop\r")
    wait(lambda: "Research stopped;" in ansi.sub("", output))
    send("/evoresearch view\r")
    mark = len(output)
    wait(lambda: "[1 Agents]" in ansi.sub("", output[mark:]))
    send("\r")
    wait(lambda: "Stopped research · read only" in ansi.sub("", output[mark:]))
    send("\x0e")
    wait(lambda: "This research is stopped" in ansi.sub("", output[mark:]))
    send("\x1b") # Back to Agents.
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        pump()
    send("\x1b")
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        pump()
    send("/outside\r")
    wait(lambda: len(events()) == 3)
    print(json.dumps({"events": events(), "population": True, "researcher": True}))
except Exception:
    sys.stderr.write(ansi.sub("", output)[-18000:])
    raise
finally:
    os.killpg(child.pid, signal.SIGTERM)
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()
    os.close(master)
