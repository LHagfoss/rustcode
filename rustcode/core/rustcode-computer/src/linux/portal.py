"""One user-selected window, one frame, no persistent ScreenCast permission."""
import os
import signal
import sys
import uuid

DEST = "org.freedesktop.portal.Desktop"
PATH = "/org/freedesktop/portal/desktop"
CAST = "org.freedesktop.portal.ScreenCast"
WINDOW = 2


def request(bus, method, signature, args, options):
    token = "rc" + uuid.uuid4().hex
    options["handle_token"] = GLib.Variant("s", token)
    sender = bus.get_unique_name()[1:].replace(".", "_")
    path = f"{PATH}/request/{sender}/{token}"
    loop = GLib.MainLoop()
    response = []

    def received(connection, sender, object_path, interface, name, params):
        response.append(params.unpack())
        loop.quit()

    sub = bus.signal_subscribe(DEST, "org.freedesktop.portal.Request", "Response",
                               path, None, Gio.DBusSignalFlags.NONE, received)
    try:
        reply = bus.call_sync(DEST, PATH, CAST, method,
                              GLib.Variant(signature, (*args, options)), None,
                              Gio.DBusCallFlags.NONE, 3000, None)
        if reply.unpack()[0] != path:
            raise RuntimeError("Unexpected portal request handle")
        if not response:
            loop.run()
        code, result = response[0]
        if code:
            raise RuntimeError("Window sharing cancelled or denied")
        return result
    finally:
        bus.signal_unsubscribe(sub)


def window_node(streams):
    if len(streams) != 1 or streams[0][1].get("source_type") != WINDOW:
        raise RuntimeError("Select exactly one window in the system picker")
    return streams[0][0]


def frame(fd, node):
    pipeline = Gst.parse_launch(
        f"pipewiresrc fd={fd} path={node} ! videoconvert ! video/x-raw,format=RGB "
        "! pngenc snapshot=true ! appsink name=shot sync=false max-buffers=1"
    )
    try:
        pipeline.set_state(Gst.State.PLAYING)
        sample = pipeline.get_by_name("shot").emit("try-pull-sample", 5 * Gst.SECOND)
        if sample is None:
            raise RuntimeError("No PipeWire frame received")
        buf = sample.get_buffer()
        if buf.get_size() > 64 * 1024 * 1024:
            raise RuntimeError("Window frame too large")
        return buf.extract_dup(0, buf.get_size())
    finally:
        pipeline.set_state(Gst.State.NULL)


def capture(bus):
    session = request(bus, "CreateSession", "(a{sv})", (), {
        "session_handle_token": GLib.Variant("s", "rc" + uuid.uuid4().hex)
    })["session_handle"]
    try:
        request(bus, "SelectSources", "(oa{sv})", (session,), {
            "types": GLib.Variant("u", WINDOW),
            "multiple": GLib.Variant("b", False),
        })
        result = request(bus, "Start", "(osa{sv})", (session, ""), {})
        node = window_node(result["streams"])
        reply, fds = bus.call_with_unix_fd_list_sync(
            DEST, PATH, CAST, "OpenPipeWireRemote", GLib.Variant("(oa{sv})", (session, {})),
            None, Gio.DBusCallFlags.NONE, 3000, None, None)
        fd = fds.get(reply.unpack()[0])
        try:
            return frame(fd, node)
        finally:
            os.close(fd)
    finally:
        bus.call_sync(DEST, session, "org.freedesktop.portal.Session", "Close",
                      None, None, Gio.DBusCallFlags.NONE, 1000, None)


if __name__ == "__main__":
    import ctypes
    signal.alarm(16)
    if ctypes.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0) or os.getppid() != int(sys.argv[1]):
        sys.exit("Desktop worker stopped")
    try:
        import gi
        gi.require_version("Gst", "1.0")
        from gi.repository import Gio, GLib, Gst
        Gst.init(None)
        sys.stdout.buffer.write(capture(Gio.bus_get_sync(Gio.BusType.SESSION, None)))
    except Exception as error:
        sys.exit(f"Window sharing failed ({error}). Check the ScreenCast portal, PyGObject, GStreamer and its PipeWire plugin.")
