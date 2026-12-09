"""Relay one WSL socket connection to the Windows Qwen loopback listener."""

import msvcrt
import os
import socket
import sys
from threading import Thread


def send_to_upstream(upstream, input_fd):
    try:
        while chunk := os.read(input_fd, 65536):
            upstream.sendall(chunk)
        upstream.shutdown(socket.SHUT_WR)
    except OSError:
        # A disconnect can close either end while this thread is blocked in I/O.
        pass


def main():
    input_fd = sys.stdin.fileno()
    msvcrt.setmode(input_fd, os.O_BINARY)
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

    try:
        with socket.create_connection(('127.0.0.1', 18086), timeout=5) as upstream:
            upstream.settimeout(None)
            Thread(target=send_to_upstream, args=(upstream, input_fd), daemon=True).start()
            while chunk := upstream.recv(65536):
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
    except OSError:
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
