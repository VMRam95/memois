import array
import math
import threading
import types
import unittest
from unittest import mock

import capture


def tone(rate, channels, seconds, freq=440, amp=8000):
    n = int(rate * seconds)
    samples = array.array("h")
    for i in range(n):
        v = int(amp * math.sin(2 * math.pi * freq * i / rate))
        samples.extend([v] * channels)
    return samples.tobytes()


class FakeStream:
    def __init__(self, info, callback, chunk, feed):
        self.info, self.callback, self.chunk, self.feed = info, callback, chunk, feed
        self.active = self.closed = False
        self.thread = None

    def start_stream(self):
        self.active = True
        if self.feed:
            self.thread = threading.Thread(target=self._pump, daemon=True)
            self.thread.start()

    def _pump(self):
        while self.active and not self.closed:
            self.callback(self.chunk, 0, None, 0)
            threading.Event().wait(0.01)

    def is_active(self):
        return self.active

    def stop_stream(self):
        self.active = False

    def close(self):
        self.active = False
        self.closed = True


def fake_module(devices, loopback, feeds, fail_open=()):
    streams = []

    class PyAudio:
        terminated = False

        def get_host_api_info_by_type(self, _):
            return {"index": 0, "defaultInputDevice": 0 if devices else -1,
                    "defaultOutputDevice": 1 if loopback else -1}

        def get_device_count(self):
            return len(devices)

        def get_device_info_by_index(self, i):
            return devices[i]

        def get_default_wasapi_loopback(self):
            if loopback is None:
                raise OSError("sin salida")
            return loopback

        def open(self, **kw):
            info = next(d for d in devices + [loopback]
                        if d and d["index"] == kw["input_device_index"])
            if info["name"] in fail_open:
                raise OSError("dispositivo ocupado")
            rate, ch = kw["rate"], kw["channels"]
            s = FakeStream(info, kw["stream_callback"],
                           tone(rate, ch, 0.01, **feeds.get(info["name"], {})),
                           info["name"] in feeds)
            streams.append(s)
            return s

        def terminate(self):
            PyAudio.terminated = True

    mod = types.SimpleNamespace(PyAudio=PyAudio, paWASAPI=13, paInt16=8,
                                paInputOverflow=2, paContinue=0)
    return mod, streams


MIC = {"index": 0, "name": "Mic (USB)", "hostApi": 0, "maxInputChannels": 1,
       "defaultSampleRate": 48000.0}
LOOP = {"index": 1, "name": "Altavoces [Loopback]", "hostApi": 0,
        "maxInputChannels": 2, "defaultSampleRate": 44100.0, "isLoopbackDevice": True}
OTHER_API = {"index": 2, "name": "MME mic", "hostApi": 1, "maxInputChannels": 2,
             "defaultSampleRate": 44100.0}


def collect(mod, n, **kw):
    stop = threading.Event()
    blocks, warnings = [], []

    def on_block(pcm, ml, sl):
        blocks.append((pcm, ml, sl))
        if len(blocks) >= n:
            stop.set()

    with mock.patch.object(capture, "_pyaudio", return_value=mod):
        capture.run(kw.get("microphone", ""), kw.get("system", True), stop,
                    on_block, warnings.append)
    return blocks, warnings


class CaptureTests(unittest.TestCase):
    def test_microphones_lists_wasapi_inputs_without_loopback(self):
        mod, _ = fake_module([MIC, LOOP, OTHER_API], LOOP, {})
        with mock.patch.object(capture, "_pyaudio", return_value=mod):
            self.assertEqual(capture.devices(), (["Mic (USB)"], True))

    def test_device_check_when_no_endpoints_are_active(self):
        mod, _ = fake_module([], None, {})
        with mock.patch.object(capture, "_pyaudio", return_value=mod):
            self.assertEqual(capture.devices(), ([], False))
        with self.assertRaisesRegex(RuntimeError, "no hay micrófono.*no hay salida"):
            collect(mod, 1)

    def test_mixes_both_sources_into_16k_mono_blocks(self):
        mod, streams = fake_module([MIC, LOOP], LOOP,
                                   {"Mic (USB)": {"freq": 300}, "Altavoces [Loopback]": {"freq": 1000}})
        blocks, warnings = collect(mod, 5)
        self.assertEqual(len(blocks), 5)
        for pcm, ml, sl in blocks:
            self.assertEqual(len(pcm), capture.BLOCK_BYTES)
            self.assertGreater(ml, 0.1)
            self.assertGreater(sl, 0.1)
        self.assertTrue(all(s.closed for s in streams))
        self.assertTrue(mod.PyAudio.terminated)
        self.assertEqual(warnings, [])

    def test_silent_system_does_not_cut_or_shift_microphone(self):
        # loopback delivers nothing while nothing plays: mic keeps the clock
        mod, _ = fake_module([MIC, LOOP], LOOP, {"Mic (USB)": {}})
        blocks, warnings = collect(mod, 6)
        self.assertEqual(len(blocks), 6)
        self.assertTrue(all(len(p) == capture.BLOCK_BYTES for p, _, _ in blocks))
        self.assertTrue(all(sl == 0.0 for _, _, sl in blocks))
        self.assertGreater(min(ml for _, ml, _ in blocks[1:]), 0.1)
        self.assertEqual(warnings, [])

    def test_partial_open_failure_warns_and_continues(self):
        mod, _ = fake_module([MIC, LOOP], LOOP, {"Mic (USB)": {}},
                             fail_open={"Altavoces [Loopback]"})
        blocks, warnings = collect(mod, 3)
        self.assertEqual(len(blocks), 3)
        self.assertTrue(any("audio del sistema" in w for w in warnings))

    def test_no_source_opens_raises_clear_error(self):
        mod, _ = fake_module([MIC], None, {}, fail_open={"Mic (USB)"})
        with self.assertRaisesRegex(RuntimeError, "No se pudo abrir ninguna fuente"):
            collect(mod, 1)

    def test_unknown_microphone_name(self):
        mod, _ = fake_module([MIC], None, {})
        with self.assertRaisesRegex(RuntimeError, "no se encuentra el micrófono"):
            collect(mod, 1, microphone="Otro", system=False)

    def test_nothing_enabled_is_rejected(self):
        with self.assertRaises(ValueError):
            capture.run(None, False, threading.Event(), print, print)

    def test_disconnect_of_last_source_raises_and_closes(self):
        mod, streams = fake_module([MIC], None, {"Mic (USB)": {}})
        stop = threading.Event()
        count = []

        def on_block(*_):
            count.append(1)
            if len(count) == 2:
                streams[0].active = False  # device unplugged

        with mock.patch.object(capture, "_pyaudio", return_value=mod), \
                self.assertRaisesRegex(RuntimeError, "dejado de funcionar"):
            capture.run("", False, stop, on_block, lambda m: None)
        self.assertTrue(streams[0].closed)

    def test_disconnect_of_one_source_warns_and_keeps_other(self):
        mod, streams = fake_module([MIC, LOOP], LOOP, {"Mic (USB)": {}, "Altavoces [Loopback]": {}})
        stop = threading.Event()
        blocks, warnings = [], []

        def on_block(pcm, ml, sl):
            blocks.append((ml, sl))
            if len(blocks) == 2:
                streams[1].active = False
            if len(blocks) == 5:
                stop.set()

        with mock.patch.object(capture, "_pyaudio", return_value=mod):
            capture.run("", True, stop, on_block, warnings.append)
        self.assertTrue(any("desconectado" in w for w in warnings))
        self.assertEqual(blocks[-1][1], 0.0)
        self.assertGreater(blocks[-1][0], 0.1)

    def simulate_loss(self, index):
        mod, streams = fake_module([MIC, LOOP], LOOP, {MIC["name"]: {}, LOOP["name"]: {}})
        stop = threading.Event()
        blocks, warnings = [], []

        def consume(_, mic, system):
            blocks.append((mic, system))
            if len(blocks) == 2:
                streams[index].active = False
            if len(blocks) == 9:
                stop.set()

        with mock.patch.object(capture, "_pyaudio", return_value=mod), mock.patch.object(capture, "RETRY_SECONDS", 0), \
                mock.patch.object(mod.PyAudio, "get_default_wasapi_loopback",
                                  side_effect=[LOOP] + [dict(LOOP, name="Otra")] * 3) as default:
            capture.run(MIC["name"], True, stop, consume, warnings.append)
        self.assertTrue(all(s.closed for s in streams))
        self.assertEqual(blocks[2][index], 0)
        self.assertGreater(blocks[-1][1 - index], 0)
        return streams, blocks, warnings, default.call_count

    def test_disconnected_microphone_recovers_without_changing_device(self):
        streams, blocks, warnings, _ = self.simulate_loss(0)
        self.assertEqual(len(streams), 3)
        self.assertEqual(streams[-1].info["name"], MIC["name"])
        self.assertGreater(blocks[-1][0], 0)
        self.assertTrue(any("recuperado" in w for w in warnings))

    def test_retries_bounded_when_output_changes(self):
        streams, blocks, warnings, attempts = self.simulate_loss(1)
        self.assertEqual(attempts, 4)
        self.assertEqual(len(streams), 2)
        self.assertEqual(blocks[-1][1], 0)
        self.assertTrue(any("No se pudo recuperar" in w for w in warnings))

    def test_writer_error_propagates_and_closes_streams(self):
        mod, streams = fake_module([MIC], None, {"Mic (USB)": {}})

        def on_block(*_):
            raise OSError("disco lleno")

        with mock.patch.object(capture, "_pyaudio", return_value=mod), \
                self.assertRaisesRegex(OSError, "disco lleno"):
            capture.run("", False, threading.Event(), on_block, print)
        self.assertTrue(streams[0].closed)
        self.assertTrue(mod.PyAudio.terminated)

    def test_backlog_is_trimmed_with_warning(self):
        src = capture._Source("micrófono", MIC, types.SimpleNamespace())
        src.buf += b"\1\0" * (capture.BLOCK_BYTES * 4)  # 8 blocks queued
        block, dropped = src.take()
        self.assertEqual(len(block), capture.BLOCK_BYTES)
        self.assertEqual(dropped, capture.BLOCK_BYTES * 6)

    def test_stop_preserves_tail_and_closes(self):
        mod, streams = fake_module([MIC], None, {MIC["name"]: {}})
        stop = threading.Event()
        frames = []

        def stop_in_wait(seconds):
            streams[0].callback(tone(48000, 1, .1), 0, None, 0)
            stop.set()
            return True

        with mock.patch.object(capture, "_pyaudio", return_value=mod), \
                mock.patch.object(stop, "wait", side_effect=stop_in_wait), \
                mock.patch.object(capture.time, "monotonic", side_effect=[0, 0, 0, .1, .1, .1, .1]):
            capture.run("", False, stop, lambda p, *_: frames.append(p), self.fail)
        self.assertEqual(len(b"".join(frames)), capture.BLOCK_BYTES)
        self.assertTrue(streams[0].closed)

    def test_resample_and_downmix_keep_duration(self):
        src = capture._Source("audio del sistema", LOOP, types.SimpleNamespace())
        out = src.convert(tone(44100, 2, 1.0))
        self.assertAlmostEqual(len(out) / 2, capture.RATE, delta=5)
        self.assertEqual(len(capture._downmix(tone(48000, 6, 0.1), 6)), 4800 * 2)


if __name__ == "__main__":
    unittest.main()
