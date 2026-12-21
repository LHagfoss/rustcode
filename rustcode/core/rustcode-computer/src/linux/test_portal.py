"""Simulate the ScreenCast picker with real GLib variants and no desktop."""
import os
import unittest
from unittest.mock import patch

from gi.repository import Gio, GLib

import portal
portal.GLib, portal.Gio = GLib, Gio


class Picker:
    def __init__(self, sources, response=0):
        self.sources = sources
        self.response = response
        self.closed = False

    def get_unique_name(self):
        return ":1.19"

    def signal_subscribe(self, dest, interface, signal, path, arg, flags, callback):
        self.callback = callback
        self.path = path
        return 1

    def signal_unsubscribe(self, sub):
        self.callback = None

    def call_sync(self, dest, path, interface, method, params, *rest):
        if method == "Close":
            self.closed = True
            return
        options = params.unpack()[-1]
        assert self.path.endswith("/1_19/" + options["handle_token"])
        result = {}
        if method == "CreateSession":
            result["session_handle"] = GLib.Variant("s", "/session")
        if method == "SelectSources":
            assert options["types"] == 2 and not options["multiple"]
            assert "restore_token" not in options
        if method == "Start":
            streams = [(42, {"source_type": GLib.Variant("u", t)}) for t in self.sources]
            result["streams"] = GLib.Variant("a(ua{sv})", streams)
        code = self.response if method == "Start" else 0
        args = GLib.Variant("(ua{sv})", (code, result))
        GLib.idle_add(self.callback, None, dest, self.path, interface, method, args)
        return GLib.Variant("(o)", (self.path,))

    def call_with_unix_fd_list_sync(self, *args):
        fds = Gio.UnixFDList.new()
        with open(os.devnull, "rb") as source:
            index = fds.append(source.fileno())
        return GLib.Variant("(h)", (index,)), fds


class TestPortal(unittest.TestCase):
    def test_one_window_and_cleanup(self):
        bus = Picker([2])
        with patch.object(portal, "frame", return_value=b"frame") as frame:
            self.assertEqual(portal.capture(bus), b"frame")
            self.assertEqual(frame.call_args.args[1], 42)
            self.assertTrue(bus.closed)

    def test_denial_monitor_empty_and_multiple_are_rejected(self):
        for bus in [Picker([2], 1), Picker([1]), Picker([]), Picker([2, 2])]:
            with patch.object(portal, "frame") as frame:
                with self.assertRaises(RuntimeError):
                    portal.capture(bus)
                frame.assert_not_called()
                self.assertTrue(bus.closed)


if __name__ == "__main__":
    unittest.main()
