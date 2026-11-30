#!/usr/bin/env python3
"""Regenerate the gateway's seed fixture: the one IDR this stream does not have.

The S1 encoder never emits an IDR — its GOP is a 45-frame rolling intra refresh
(dji_robomaster_re NOTES/14 §1.4.2) — so a browser joining the stream has no
random-access point and refuses to start. The gateway supplies one: this fixture,
prefixed to the video stream (gateway/src/server.ts).

It has to come from a real encoder. A hand-written all-I_16x16 zero-residual IDR
is legal H.264 and libavcodec decodes it, but Chromium and Safari decode through
VideoToolbox, which answers it with kVTVideoDecoderBadDataErr (-12909). A native
probe isolates that: same parameter sets, same robot access units behind it, only
the IDR differs — hand-written 0 frames, libx264 41.

    python3 tools/make_seed.py [out.h264]

The result is pinned by sha256 in test/seed.test.ts, because every byte of it is
what every browser sees. If this script prints a different hash, the test has to
be updated deliberately, not silently.
"""
import hashlib
import sys

import av

# libx264 defaults to High @ 4.1 here; the robot encodes Main @ 4.1, so the
# gateway follows the seed with the stream's own parameter sets (server.ts).
X264 = 'level=41:bframes=0:keyint=1:scenecut=0:ref=1'
PINNED_SHA256 = 'f2d07bc4379c13cdcd3f1e453258905af29dd1ede211a6f0066ca0fed2590a2c'
SC = b'\x00\x00\x00\x01'


def seed_annexb(width=1280, height=720) -> bytes:
    """one black frame, encoded by libx264, as Annex-B"""
    enc = av.CodecContext.create('libx264', 'w')
    enc.width, enc.height = width, height
    enc.pix_fmt = 'yuv420p'
    enc.options = {'x264-params': X264}
    frame = av.VideoFrame(width, height, 'yuv420p')  # black
    buf = bytearray()
    for packet in enc.encode(frame) + enc.encode(None):
        buf += packet.buffer
    # make sure the NALs are start-coded before they go to the browser
    if not buf.startswith(SC):
        raise SystemExit('unexpected output: libx264 did not write Annex-B')
    return bytes(buf)


if __name__ == '__main__':
    out = sys.argv[1] if len(sys.argv) > 1 else 'seed_idr_720p.h264'
    data = seed_annexb()
    open(out, 'wb').write(data)
    digest = hashlib.sha256(data).hexdigest()
    print(f'{out}: {len(data)} B, sha256 {digest}')
    print('pinned:  ', PINNED_SHA256)
    print('MATCH' if digest == PINNED_SHA256 else 'DIFFERS — update test/seed.test.ts deliberately')
