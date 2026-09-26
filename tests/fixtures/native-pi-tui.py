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
import shlex
import uuid

node, cli, extension, project, trace, mode, host = sys.argv[1:]
tmux_socket = "evo-ui-" + uuid.uuid4().hex[:16]
tmux_result = {}
command = [node, cli, "--offline", "--tui-mode", mode, "-e", extension]
env = dict(os.environ)
if host == "tmux":
    config = os.path.join(os.path.dirname(trace), "tmux-test.conf")
    with open(config, "w") as file:
        file.write('set -g status off\nset -g mouse on\nset -s escape-time 10\nset -s extended-keys on\n'
                   'set -g default-terminal tmux-256color\nset -s set-clipboard on\n'
                   'set -as terminal-features ",xterm-256color:RGB:clipboard"\n')
    command = ["tmux", "-L", tmux_socket, "-f", config, "new-session", "-s", "test", shlex.join(command)]
    env.pop("TMUX", None)
    # Exercise Pi's OSC 52 path, without writing to the machine's desktop clipboard.
    env.update(SSH_CONNECTION="test", DISPLAY="", WAYLAND_DISPLAY="")

def tmux(*args):
    return subprocess.check_output(["tmux", "-L", tmux_socket, *args], text=True).strip()

def mouse_flags():
    return tmux("display-message", "-p", "#{mouse_standard_flag}:#{mouse_button_flag}:#{mouse_all_flag}:#{mouse_sgr_flag}")

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
child = subprocess.Popen(
    command, cwd=project, env=env,
    stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
    preexec_fn=lambda: fcntl.ioctl(slave, termios.TIOCSCTTY, 0),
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
    original_mouse = mouse_flags() if host == "tmux" else None
    send("/evoresearch start\r")
    wait(lambda: "[1 Agents]" in ansi.sub("", output))
    wait(lambda: "Researcher failed" in ansi.sub("", output))
    mark = len(output)
    # Mouse clicks work inside our full-terminal panel in both Pi modes.
    send("\x1b[<0;20;2M\x1b[<0;20;2m")
    wait(lambda: "[2 Population]" in ansi.sub("", output[mark:]))
    wait(lambda: "Baseline" in ansi.sub("", output[mark:]))
    if host == "tmux":
        # Find the actual content row: error notices may occupy multiple header rows.
        screen = tmux("capture-pane", "-p").splitlines()
        y = next(i + 1 for i, line in enumerate(screen) if "Baseline · commit" in line)
        send(f"\x1b[<0;3;{y}M\x1b[<32;101;{y}M\x1b[<0;101;{y}m")
        def copied():
            result = subprocess.run(["tmux", "-L", tmux_socket, "show-buffer"], capture_output=True, text=True)
            return "Baseline · commit" in result.stdout and "│" not in result.stdout
        wait(copied)
        tmux_result["clipboard"] = True
        # Resize the outer terminal; tmux must give Pi its pane's new dimensions.
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 90, 0, 0))
        wait(lambda: tmux("display-message", "-p", "#{pane_width}x#{pane_height}") == "90x24")
        wait(lambda: "Details ·" in tmux("capture-pane", "-p") and "│" not in tmux("capture-pane", "-p"))
        tmux_result["resized"] = True
        screen = tmux("capture-pane", "-p")
        old_range = re.search(r"Details \d+–\d+/\d+", screen).group()
        detail_y = next(i + 3 for i, line in enumerate(screen.splitlines()) if "Details ·" in line)
        send(f"\x1b[<65;5;{detail_y}M")
        wait(lambda: old_range not in tmux("capture-pane", "-p"))
        assert tmux("display-message", "-p", "#{pane_in_mode}") == "0", "Wheel entered tmux copy mode"
        tmux_result["wheel"] = True
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
        wait(lambda: "│" in tmux("capture-pane", "-p"))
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
    if host == "tmux":
        assert mouse_flags() == original_mouse, (original_mouse, mouse_flags())
        tmux_result["mouse_restored"] = True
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
    print(json.dumps({"events": events(), "population": True, "researcher": True, "tmux": tmux_result}))
except Exception:
    sys.stderr.write(ansi.sub("", output)[-18000:])
    raise
finally:
    if host == "tmux":
        subprocess.run(["tmux", "-L", tmux_socket, "kill-server"], capture_output=True)
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()
    os.close(master)
