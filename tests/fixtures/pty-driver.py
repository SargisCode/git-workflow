"""Drive a command inside a real pseudo-terminal, like a person at a keyboard.

Usage: python3 pty-driver.py <steps.json> -- <command> [args...]

steps.json: [[expect_regex, keys_to_send], ...]. Each step waits (max 20 s) until the
regex matches the output seen since the previous step, then types the keys.
The full transcript is written to stdout; the exit code is the command's exit code
(or 90 when an expected prompt never appeared).
"""
import json
import os
import pty
import re
import select
import sys
import time

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\r")


def main():
    steps = json.load(open(sys.argv[1]))
    command = sys.argv[sys.argv.index("--") + 1 :]
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(command[0], command)

    transcript = b""
    window = ""

    def pump(timeout):
        nonlocal transcript, window
        ready, _, _ = select.select([fd], [], [], timeout)
        if not ready:
            return True
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        transcript += chunk
        window += ANSI.sub("", chunk.decode("utf-8", "replace"))
        return True

    for pattern, keys in steps:
        deadline = time.time() + 20
        regex = re.compile(pattern)
        while not regex.search(window):
            if time.time() > deadline or not pump(0.2):
                sys.stdout.write(ANSI.sub("", transcript.decode("utf-8", "replace")))
                sys.stdout.write("\n[pty-driver] timed out waiting for: %s\n" % pattern)
                os.kill(pid, 9)
                sys.exit(90)
        window = ""
        time.sleep(0.15)  # let the prompt finish rendering before typing
        os.write(fd, keys.encode())

    while pump(0.5):
        pass
    _, status = os.waitpid(pid, 0)
    sys.stdout.write(ANSI.sub("", transcript.decode("utf-8", "replace")))
    sys.exit(os.waitstatus_to_exitcode(status))


main()
