"""Opt-in Unix release check. In a Python 3 virtual environment:
    python -m pip install pyte
    python scripts/terminal-smoke.py dist/cli.js
"""

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

import pyte


class Board:
    """Drive the real CLI through a PTY and wait for visible changes."""

    def __init__(self, master, width, height):
        self.master = master
        self.screen = pyte.Screen(width, height)
        self.stream = pyte.ByteStream(self.screen)
        self.resize(width, height)

    def resize(self, width, height, proc=None):
        self.screen.resize(lines=height, columns=width)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))
        if proc is not None:
            proc.send_signal(signal.SIGWINCH)

    def send(self, keys):
        os.write(self.master, keys.encode())

    def expect(self, *visible, absent=(), selected=None):
        deadline = time.monotonic() + 5
        while True:
            frame = "\n".join(self.screen.display)
            pointers = re.findall(r"▸ +KAD-\d+ (\w+)", frame)
            if (all(s in frame for s in visible) and all(s not in frame for s in absent)
                    and (selected is None or pointers == [selected])):
                return
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self.master], [], [], left)[0]:
                raise AssertionError(f"Expected {visible}, {absent=} {selected=}\n{frame}")
            data = os.read(self.master, 65536)
            if not data:
                raise AssertionError(f"Unexpected EOF\n{frame}")
            self.stream.feed(data)

    def position(self, title):
        for y, line in enumerate(self.screen.display, 1):
            if title in line:
                return line.index(title) + 1, y
        raise AssertionError(f"Cannot locate {title}")

    def mouse_at(self, x, y, action):
        # xterm button press, motion with button held, button release
        code = {"down": 0, "drag": 32, "up": 3}[action]
        self.send("\x1b[M" + "".join(chr(32 + n) for n in (code, x, y)))
        time.sleep(0.05)  # blessed decodes a single mouse event per read

    def mouse(self, title, action):
        self.mouse_at(*self.position(title), action)

    def click(self, title, release=None):
        self.mouse(title, "down")
        self.mouse(release or title, "up")


def exercise_scrolled_board(board):
    board.send("lll")
    board.expect("Charlie", "blocked 0", absent=("backlog",))
    # Release at the original cell even if selecting Charlie shifted the columns.
    x, y = board.position("Charlie")
    board.mouse_at(x, y, "down")
    board.expect(selected="Charlie")
    board.mouse_at(x, y, "up")
    board.send("r")
    board.expect("Reloaded.", "backlog 2", "todo 1", selected="Charlie")

    # A reload between press and release invalidates the original target map.
    board.send("ll")
    board.expect("Charlie", "blocked 0", absent=("backlog",))
    board.mouse("Charlie", "down")
    board.expect(selected="Charlie")
    board.send("r")
    board.expect("backlog 2", selected="Charlie")
    board.mouse("Alpha", "up")

    # A deliberate drag should reach the column visible at press time.
    board.send("ll")
    board.expect("Charlie", "blocked 0", absent=("backlog",))
    target_x, _ = board.position("in_progress")
    board.mouse("Charlie", "down")
    board.expect("blocked 0", selected="Charlie")
    board.mouse_at(target_x, y, "drag")
    board.mouse_at(target_x, y, "up")
    board.expect("in_progress 1", "todo 0", selected="Charlie")
    board.send("[")
    board.expect("todo 1", selected="Charlie")
    board.send("h")
    board.expect(selected="Alpha")


def exercise(board, cli, proc):
    board.expect("Bravo", "Charlie", selected="Alpha")
    if board.screen.columns == 80:
        exercise_scrolled_board(board)
    for key, title in [("j", "Bravo"), ("k", "Alpha"), ("l", "Charlie"), ("h", "Alpha"),
                       ("\x1b[B", "Bravo"), ("\x1b[A", "Alpha"), ("\x1b[C", "Charlie"), ("\x1b[D", "Alpha")]:
        board.send(key)
        board.expect(selected=title)

    board.send("/")
    board.expect("Filter (")
    board.send("Bravo\r")
    board.expect('filter: "Bravo"', absent=("Alpha", "Charlie"), selected="Bravo")
    board.send("\x1b")
    board.expect("Filter cleared.", "Bravo", "Charlie", selected="Alpha")

    for key, note, title, hidden in [("R", "ready only", "Alpha", "Bravo"),
                                     ("b", "branch: topic", "Bravo", "Alpha")]:
        board.send(key)
        board.expect(note, absent=(hidden,), selected=title)
        board.send(key)
        board.expect("Bravo", "Charlie", absent=(note,), selected="Alpha")

    board.send("M")
    board.expect("Milestone (")
    board.send("MS-1\r")
    board.expect("milestone: MS-1", absent=("Alpha", "Charlie"), selected="Bravo")
    board.send("M")
    board.expect("Milestone (")
    board.send("\x7f" * 4 + "\r")
    board.expect("Bravo", "Charlie", absent=("milestone:",), selected="Alpha")

    board.send("C")
    board.expect("in_progress 1", "✓", selected="Alpha")
    board.send("C")
    board.expect("in_progress 1", absent=("✓",), selected="Alpha")
    board.send("m")
    board.expect("Move KAD-1")
    board.send("backlog\r")
    board.expect("backlog 2", selected="Alpha")

    board.mouse("Bravo", "down")
    board.expect(selected="Bravo")
    board.mouse("Charlie", "drag")
    board.mouse("Charlie", "up")
    board.expect("todo 2", selected="Bravo")

    cli("task", "move", "KAD-3", "in_progress")
    board.expect("KAD-3 → in_progress", "in_progress 1", selected="Bravo")
    # Queue r before the watcher can reload the external change itself.
    proc.send_signal(signal.SIGSTOP)
    try:
        cli("task", "move", "KAD-3", "backlog")
        board.send("r")
    finally:
        proc.send_signal(signal.SIGCONT)
    board.expect("Reloaded.", "backlog 2", selected="Bravo")
    board.mouse("Alpha", "down")
    board.expect(selected="Alpha")
    board.mouse("Alpha", "up")


def exercise_help(board, proc):
    board.send("?")
    board.expect(" Keys ", "Moving around", "Marks on a card", "esc closes")
    board.resize(80, 24, proc=proc)
    board.expect(" Keys ", "Moving around", "move between columns", absent=("Marks on a card",))
    board.send("\x1b[B")
    board.expect("move between columns", absent=("Moving around",))
    board.send("\x1b[A")
    board.expect("Moving around")
    board.send("\x1b[6~")
    board.expect("Board", "Marks on a card", "f Flow", "v Velocity")
    board.send("\x1b[F")
    board.expect("Mouse", "esc closes")
    board.resize(80, 48, proc=proc)
    board.expect(" Keys ", "move between columns", "esc closes")
    board.resize(220, 48, proc=proc)
    board.expect(" Keys ", "Moving around", "Marks on a card", "esc closes")
    board.send("\x1b")
    board.expect(absent=("Moving around",), selected="Alpha")


def exercise_report(board, proc):
    board.send("s")
    board.expect(" Sprint ", '"Test sprint"', "Goal: Step 1")
    board.send("\x1b[B")
    board.expect("Goal: Step 1", absent=('"Test sprint"',))
    board.send("\x1b[A")
    board.expect('"Test sprint"')
    board.send("\x1b[F")
    board.expect("Step 24", "esc close", absent=('"Test sprint"',))
    board.resize(80, 48, proc=proc)
    board.expect(" Sprint ", '"Test sprint"', "Step 24", "esc close")
    board.resize(80, 24, proc=proc)
    board.expect('"Test sprint"', absent=("Step 24",))
    board.send("\x1b")
    board.expect(absent=("Goal: Step 1",), selected="Alpha")


def exercise_sprint_menu(board, active):
    # Use the second card so a reset to the first on Esc cannot go unnoticed.
    board.send("fvj")
    board.expect(selected="Bravo")
    for key, title, body in [
        ("f", "Flow", ("30 calendar days", "In progress now:", "Cycle time:")),
        ("v", "Velocity", ("Velocity, oldest first.", "No closed sprint yet." if active else "{bold} Pilot")),
        ("b", "Burndown", ("has no tasks yet." if active else "No active sprint.",)),
    ]:
        board.send("s")
        board.expect(" Sprint ", "Goal: Step 1" if active else "No active sprint.")
        board.send("\x1b[F")
        board.expect("b burndown", "f Flow", "v Velocity", "n start next", "x close sprint", "esc close")
        board.send(key)
        board.expect(f" {title} ", *body, absent=("f Flow",))
        board.send("\x1b[F")
        board.expect(f" {title} ", "esc close", absent=("Flow,",) if key == "f" else ())
        board.send("\x1b")
        board.expect(absent=(f" {title} ",), selected="Bravo")

    if not active:
        # With no open or planned sprint these actions can be checked without writes.
        board.send("S")
        board.expect("No active sprint.", absent=(" Sprint ",), selected="Bravo")
        for key, message in [("n", "No planned sprints."), ("x", "No active sprint.")]:
            board.send("s")
            board.expect(" Sprint ", "No active sprint.")
            board.send(key)
            board.expect(message, absent=(" Sprint ",), selected="Bravo")
    board.send("k")
    board.expect(selected="Alpha")


def exercise_detail(board, proc):
    board.send("\r")
    board.expect("▸ title", "comments (1)", "Note 01")
    if board.screen.columns == 80:
        # Two rows of notes. Each page must reveal the next pair without gaps.
        board.send("\x1b[6~")
        board.expect("Note 02", "Note 03", absent=("Note 01",))
        board.send("\x1b[F")
        board.expect("Note 38", "Note 39")
        board.send("\x1b[5~")
        board.expect("Note 36", "Note 37", absent=("Note 39",))
        board.send("\x1b[F")
        board.expect("Note 38", "Note 39")
        board.resize(80, 48, proc=proc)
        board.expect("Note 19", "Note 39", absent=("Note 18",))
        board.resize(80, 24, proc=proc)
        board.expect("Note 19", "Note 20", absent=("Note 21",))
        board.send("\x1b[H")
        board.expect("comments (1)", "Note 01")

    board.send("\r")
    board.expect("Title:")
    board.send("Discard")
    board.expect("AlphaDiscard")
    board.send("\x1b")
    board.expect("▸ title", "Alpha", absent=("Title:", "Discard"))
    board.send("\r")
    board.expect("Title:")
    board.send("Edit\r")
    board.expect("▸ title", "AlphaEdit", absent=("Title:",))
    board.send("k")
    board.expect("▸   2.", "[ ] Second")
    if board.screen.columns == 80:
        board.resize(220, 48, proc=proc)
        board.expect("▸   2.", "scroll notes", "Note 10")
        board.resize(80, 24, proc=proc)
        board.expect("▸   2.", "esc close", "Note 01", absent=("scroll notes", "Note 10"))
    board.send(" ")
    board.expect("[x] Second")
    board.send("k")
    board.expect("▸   1.")
    board.send("\r")
    board.expect("[x] First", "[x] Second")
    board.send("k" * 8)
    board.expect("▸ status")
    board.send("\r")
    board.expect("Status (")
    board.send("\x7f" * len("backlog") + "todo\r")
    board.expect("▸ status       todo", absent=("Status (",))
    board.send("\x1b")
    board.expect("todo 2", absent=("▸ status",), selected="AlphaEdit")


def exercise_buttons(board):
    board.send("n")
    board.expect("New task title:")
    board.send("Discard sfv")
    board.expect("Discard sfv")
    board.click("Cancel")
    board.expect(absent=("New task title:", "Discard"), selected="Bravo")

    board.send("n")
    board.expect("New task title:")
    board.send("Delta")
    board.expect("Delta")
    # A small motion within Okay must still count as a click.
    board.mouse("Okay", "down")
    board.mouse("kay", "drag")
    board.mouse("kay", "up")
    board.expect("KAD-4 Delta", absent=("New task title:",), selected="Bravo")

    # Releasing off Okay must not confirm a deletion or take focus.
    board.send("d")
    board.expect("Delete KAD-3")
    board.send("yes")
    board.expect(" yes")
    board.click("Okay", release="Cancel")
    board.mouse("Cancel", "down")
    board.mouse("Okay", "drag")
    board.mouse("Okay", "up")
    board.send("x")
    board.expect("yesx")
    board.click("Cancel")
    board.expect(absent=("Delete KAD-3",), selected="Bravo")


def smoke(path, width, height):
    with tempfile.TemporaryDirectory() as root:
        env = dict(PATH=os.environ["PATH"], HOME=root, LANG="en_US.UTF-8", TERM="xterm-256color",
                   GIT_CONFIG_NOSYSTEM="1", KADENCE_SOURCE="agent", EDITOR="false")
        command = ["node", path]

        def run(*args):
            result = subprocess.run(args, cwd=root, env=env, text=True, timeout=10, capture_output=True)
            if result.returncode:
                raise RuntimeError(f"{args}: {result.stderr}{result.stdout}")
            return result.stdout

        def cli(*args):
            return run(*command, *args)

        run("git", "init", "-qb", "main")
        run("git", "config", "user.name", "Smoke")
        run("git", "config", "user.email", "smoke@example.org")
        cli("init", "--no-hooks")
        cli("task", "add", "Alpha", "--ac", "First", "--ac", "Second")
        cli("task", "comment", "KAD-1", "\n".join(f"Note {n:02}" for n in range(1, 40)))
        # This run opens the report after shrinking to 80 columns.
        if width == 220:
            cli("sprint", "create", "Test sprint", "--goal", "\n".join(f"Step {n}" for n in range(1, 25)))
        else:
            cli("sprint", "create", "{bold} Pilot")
            cli("sprint", "close")
        cli("task", "add", "Charlie")
        cli("task", "move", "KAD-2", "todo")
        run("git", "add", ".kadence")
        run("git", "commit", "-qm", "Base")
        run("git", "switch", "-qc", "topic")
        cli("task", "add", "Bravo")
        cli("task", "block", "KAD-3", "KAD-1")
        cli("milestone", "create", "Release")
        cli("milestone", "add", "KAD-3", "--milestone", "MS-1")
        run("git", "add", ".kadence")
        run("git", "commit", "-qm", "Topic")

        events = Path(root, ".kadence/events")
        before = set(events.rglob("*.json"))
        master, slave = pty.openpty()
        try:
            board = Board(master, width, height)
            proc = subprocess.Popen([*command, "ui"], cwd=root, env=env,
                                    stdin=slave, stdout=slave, stderr=slave)
            try:
                exercise(board, cli, proc)
                if width == 80:
                    exercise_sprint_menu(board, active=False)
                board.resize(*((220, 48) if width == 80 else (80, 24)), proc=proc)
                if width == 80:
                    board.expect("done 0", selected="Alpha")
                else:
                    board.expect("q quit", "backlog 2", absent=("done 0",), selected="Alpha")
                board.send("j")
                board.expect(selected="Bravo")
                board.send("k")
                board.expect(selected="Alpha")
                if board.screen.columns == 220:
                    exercise_help(board, proc)
                else:
                    exercise_report(board, proc)
                    exercise_sprint_menu(board, active=True)
                exercise_detail(board, proc)
                board.send("h")
                board.expect(selected="Bravo")
                exercise_buttons(board)
                board.send("q")
                # A wide repaint and blessed's teardown can fill the PTY.
                # Drain output until the child exits or the timeout expires.
                deadline = time.monotonic() + 5
                while proc.poll() is None and time.monotonic() < deadline:
                    if select.select([master], [], [], 0.05)[0]:
                        os.read(master, 65536)
                if proc.wait(timeout=0.1) != 0:
                    raise AssertionError("nonzero exit after q")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
        finally:
            os.close(slave)
            os.close(master)

        # Check the exact writes by stable ID, including the two external moves.
        tasks = json.loads(cli("task", "list", "--json"))["tasks"]
        if [t["title"] for t in tasks if t["label"] == "KAD-4"] != ["Delta"]:
            raise AssertionError(f"Unexpected created task: {tasks}")
        labels = {task["id"]: task["label"] for task in tasks}
        edited = json.loads(cli("task", "show", "KAD-1", "--json"))["task"]
        if (edited["title"] != "AlphaEdit" or edited["status"] != "todo"
                or [c["checked"] for c in edited["criteria"]] != [True, True]):
            raise AssertionError(f"Unexpected saved task: {edited}")
        changes = []
        for file in sorted(set(events.rglob("*.json")) - before):
            event = json.loads(file.read_text())
            changes.append((labels[event["entity"]], event["type"], event["data"].get("to")))
        scrolled_moves = [
            ("KAD-2", "task.moved", "in_progress"), ("KAD-2", "task.moved", "todo"),
        ] if width == 80 else []
        if changes != scrolled_moves + [
            ("KAD-1", "task.claimed", None), ("KAD-1", "task.moved", "in_progress"),
            ("KAD-1", "task.released", None), ("KAD-1", "task.moved", "backlog"),
            ("KAD-3", "task.moved", "todo"), ("KAD-3", "task.moved", "in_progress"),
            ("KAD-3", "task.moved", "backlog"),
            ("KAD-1", "task.updated", None),
            ("KAD-1", "task.criterion_checked", None), ("KAD-1", "task.criterion_checked", None),
            ("KAD-1", "task.moved", "todo"), ("KAD-4", "task.created", None),
        ]:
            raise AssertionError(f"Unexpected journal changes: {changes}")
        print(f"ok  {width}×{height} board and dialog controls")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python scripts/terminal-smoke.py <path/to/cli.js>")
    for size in [(80, 24), (220, 48)]:
        smoke(Path(sys.argv[1]).resolve(), *size)
