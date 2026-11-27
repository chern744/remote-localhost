#!/usr/bin/env python3
"""Tests for the client's host parsing. Run: python -m unittest termux.test_client"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from client import split_host_port  # noqa: E402


class SplitHostPort(unittest.TestCase):
    def test_plain_host(self):
        self.assertEqual(split_host_port("192.168.1.105"), ("192.168.1.105", None))
        self.assertEqual(split_host_port("my-pc.lan"), ("my-pc.lan", None))

    def test_trailing_colon(self):
        # What a half-pasted "ip:port" leaves behind, and the reported failure.
        self.assertEqual(split_host_port("192.168.1.105:"), ("192.168.1.105", None))

    def test_host_with_port(self):
        self.assertEqual(split_host_port("192.168.1.105:8788"), ("192.168.1.105", 8788))

    def test_url(self):
        # http(s) is the dashboard, so its port is ignored and the tunnel port wins.
        self.assertEqual(split_host_port("http://192.168.1.105:8787/"), ("192.168.1.105", None))
        self.assertEqual(split_host_port("https://my-pc.lan"), ("my-pc.lan", None))
        # tcp:// names the tunnel itself, so keep the port.
        self.assertEqual(split_host_port("tcp://192.168.1.105:8788"), ("192.168.1.105", 8788))

    def test_whitespace(self):
        self.assertEqual(split_host_port("  10.0.0.5  "), ("10.0.0.5", None))

    def test_ipv6(self):
        self.assertEqual(split_host_port("[fd00::1]:8788"), ("fd00::1", 8788))
        self.assertEqual(split_host_port("[fd00::1]"), ("fd00::1", None))
        self.assertEqual(split_host_port("fd00::1"), ("fd00::1", None))

    def test_empty(self):
        self.assertEqual(split_host_port(""), ("", None))
        self.assertEqual(split_host_port(None), ("", None))

    def test_bad_port(self):
        for value in ("host:abc", "host:0", "host:70000"):
            with self.assertRaises(ValueError):
                split_host_port(value)

    def test_unclosed_bracket(self):
        with self.assertRaises(ValueError):
            split_host_port("[fd00::1")


if __name__ == "__main__":
    unittest.main()
